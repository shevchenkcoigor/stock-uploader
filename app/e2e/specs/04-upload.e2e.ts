// The Upload page against the local SFTP server: progress bars, the per-file and select-all checkboxes, marking
// files as submitted, the «Портал» column and the summary of the portal fill that follows an upload and fails.
import { $$, browser, expect } from '@wdio/globals'
import { pictureNames } from '../environment.ts'
import { startSftpServer, type SftpServer } from '../sftp-server.ts'
import {
  button,
  cancelFill,
  expectNoPageErrors,
  expectText,
  field,
  openPage,
  pointAtServer,
  recordProgress,
  rowOf,
  scanCaptionApprove,
  screenshot,
  startFile,
  statuses,
  visiblePage,
  waitForApp,
} from '../support.ts'

const [FIRST, SECOND] = pictureNames
const MARK = (count: number) => `Отметить выбранные отправленными (${count})`
const headerBox = () => visiblePage().$('input[aria-label="Выбрать все файлы"]')
const fileBox = (name: string) => visiblePage().$(`input[aria-label="Выбрать ${name}"]`)
const portalCell = (name: string) => rowOf(name).$$('td')[4]

const headerIndeterminate = () =>
  browser.execute(() => {
    const box = document.querySelector<HTMLInputElement>('main > div:not([hidden]) thead input[type="checkbox"]')
    return box?.indeterminate ?? false
  })

describe('the Upload page', () => {
  let server: SftpServer

  before(async () => {
    server = await startSftpServer()
    await startFile()
    await scanCaptionApprove()
    pointAtServer(server)
    await openPage('3. Загрузка')
    await recordProgress()
  })

  after(() => server?.close())
  afterEach(expectNoPageErrors)

  it('lists the described files, with a «Портал» column and nothing to tick yet', async () => {
    await expect(visiblePage().$('//thead//th[normalize-space()="Портал"]')).toBeExisting()
    await expect(visiblePage().$$('tbody tr')).toBeElementsArrayOfSize(2)
    await expect(headerBox()).toBeDisabled()
    await expect(fileBox(FIRST)).not.toBeExisting()
    for (const name of pictureNames) await expect(portalCell(name)).toHaveText('')
  })

  it('moves every progress bar forward only, to the end', async () => {
    const labels = ['Общий прогресс', `Прогресс ${FIRST}`, `Прогресс ${SECOND}`]
    server.hold()
    await button('Загрузить').click()
    // the first file is on the wire and held: the bars are mid-run, nothing is finished yet
    await browser.waitUntil(() => server.opened.length === 1)
    await screenshot('upload-bars-running')
    expect(statuses()).toEqual(['pending', 'pending'])
    server.release()
    // the files are stored and the app has recorded them: the state the bars must end in
    await browser.waitUntil(() => statuses().join() === 'uploaded,uploaded')
    expect([...server.files.keys()].sort()).toHaveLength(pictureNames.length)
    // The run is over for the page: every bar shows its last value (they ease to it after the report), the report
    // is shown and the button is free, so the next case starts idle. The fill that follows the upload opens the
    // portal window at this moment, and an element search then gets no answer: one cheap script per poll.
    const series = await waitForApp(
      () => {
        const page = document.querySelector('main > div:not([hidden])')
        const bars = [...(page?.querySelectorAll('[role="progressbar"]') ?? [])]
        const pause = [...(page?.querySelectorAll('button') ?? [])].find((node) => node.textContent?.trim() === 'Пауза')
        const at100 = bars.filter((bar) => bar.getAttribute('aria-valuenow') === '100').length
        const watched = (window as unknown as { e2eBars?: Record<string, number[]> }).e2eBars ?? {}
        return {
          state: `bars=${at100}/${bars.length} report=${page?.textContent?.includes('Загружено: 2 из 2, ошибок: 0') ? 'yes' : 'no'} pause=${pause?.hasAttribute('disabled') ? 'disabled' : 'enabled'}`,
          series: watched,
        }
      },
      ({ state }) => /^bars=(\d+)\/\1 report=yes pause=disabled$/.test(state) && !state.startsWith('bars=0/'),
      'the bars did not reach 100 with the report shown and «Пауза» disabled',
    ).then((last) => last.series)
    expect(Object.keys(series)).toEqual(expect.arrayContaining(labels))
    for (const label of Object.keys(series)) {
      const values = series[label]
      expect({ label, values }).toEqual({ label, values: [...values].sort((a, b) => a - b) })
      expect({ label, last: values[values.length - 1] }).toEqual({ label, last: 100 })
    }
    // no portal lists the files in this spec: the fill that follows the upload only waits, so it is cancelled
    await cancelFill()
    expect(statuses()).toEqual(['uploaded', 'uploaded'])
  })

  it('offers a box for every uploaded file and one in the header', async () => {
    await expect(headerBox()).toBeEnabled()
    for (const name of pictureNames) await expect(fileBox(name)).toBeEnabled()
    await expect(button(MARK(0))).toBeDisabled()
  })

  it('counts the ticked files; the header box is half-ticked for some and ticks or clears all', async () => {
    await fileBox(FIRST).click()
    await expect(button(MARK(1))).toBeEnabled()
    expect(await headerIndeterminate()).toBe(true)

    await headerBox().click()
    await expect(button(MARK(2))).toBeEnabled()
    await expect(headerBox()).toBeSelected()
    expect(await headerIndeterminate()).toBe(false)

    await headerBox().click()
    await expect(button(MARK(0))).toBeDisabled()
    await expect(fileBox(FIRST)).not.toBeSelected()
  })

  it('has no portal ticks or fill button, and the cancelled fill marks no file', async () => {
    // the ticks are per file, in the Describe card; the fill runs by itself after an upload
    await expect(button('Заполнить')).not.toBeExisting()
    await expect(field('Generative AI')).not.toBeExisting()
    for (const name of pictureNames) await expect(portalCell(name)).not.toHaveText(expect.stringContaining('заполнен'))
    expect(statuses()).toEqual(['uploaded', 'uploaded'])
    await screenshot('upload-portal-error')
  })

  it('marks only the ticked files as submitted, one at a time', async () => {
    await fileBox(SECOND).click()
    await button(MARK(1)).click()
    await expectText('Отмечено отправленными: 1')
    expect(statuses()).toEqual(['uploaded', 'submitted'])
    // a submitted file has no box, and the header counts what is left
    await expect(fileBox(SECOND)).not.toBeExisting()
    await headerBox().click()
    await expect(button(MARK(1))).toBeEnabled()
    await button(MARK(1)).click()
    // the text of the first mark is still shown, so it proves nothing: the boxes go only after the second mark
    await expect($$('main > div:not([hidden]) tbody input[type="checkbox"]')).toBeElementsArrayOfSize(0)
    await expect(headerBox()).toBeDisabled()
    expect(statuses()).toEqual(['submitted', 'submitted'])
  })
})
