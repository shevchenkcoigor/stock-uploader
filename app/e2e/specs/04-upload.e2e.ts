// The Upload page against the local SFTP server: progress bars, the per-file and select-all checkboxes, marking
// files as submitted, the «Портал» column and the summary of a failed portal fill.
import { $$, browser, expect } from '@wdio/globals'
import { pictureNames, portalPort } from '../environment.ts'
import { portalControl } from '../fake-portal.ts'
import { startSftpServer, type SftpServer } from '../sftp-server.ts'
import {
  button,
  closePortalWindows,
  expectNoPageErrors,
  expectText,
  field,
  openPage,
  pointAtServer,
  portalHandles,
  progressSeries,
  recordProgress,
  rowOf,
  scanCaptionApprove,
  screenshot,
  startFile,
  statuses,
  visiblePage,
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
    server.hold()
    await button('Загрузить').click()
    await browser.waitUntil(() => server.opened.length === 1)
    await screenshot('upload-bars-running')
    server.release()
    await expectText('Загружено: 2 из 2, ошибок: 0')
    // the bars ease to their last value after the report
    await browser.waitUntil(async () => {
      const bars = await progressSeries()
      const labels = ['Общий прогресс', `Прогресс ${FIRST}`, `Прогресс ${SECOND}`]
      return labels.every((label) => bars[label]?.[bars[label].length - 1] === 100)
    })

    const series = await progressSeries()
    const labels = Object.keys(series)
    expect(labels).toEqual(expect.arrayContaining(['Общий прогресс', `Прогресс ${FIRST}`, `Прогресс ${SECOND}`]))
    for (const label of labels) {
      const values = series[label]
      expect({ label, values }).toEqual({ label, values: [...values].sort((a, b) => a - b) })
      expect({ label, last: values[values.length - 1] }).toEqual({ label, last: 100 })
    }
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

  it('keeps the Generative AI options of the portal fill consistent', async () => {
    // fresh lookups: a chain kept in a constant here resolved to the neighbouring checkbox on every platform
    const ai = () => field('Generative AI')
    const fictional = () => field('Вымышленные люди и объекты')
    await expect(ai()).toBeSelected()
    await expect(fictional()).toBeEnabled()
    await ai().click()
    await expect(fictional()).toBeDisabled()
    await ai().click()
    await expect(fictional()).toBeEnabled()
  })

  it('shows a summary of the errors when the portal is not signed in, leaves the portal open, and marks no file', async () => {
    // the fill opens the portal itself (in the test build as a window); the fake portal sends it to its sign-in page
    await closePortalWindows()
    const portal = portalControl(portalPort())
    await portal.signedOut(true)
    await visiblePage().$('[data-testid="fill-portal"]').click()
    // let the portal window open first: reading the app window while it opens hangs the Linux driver (07 waits too)
    await browser.waitUntil(async () => (await portalHandles()).length === 1, { timeout: 30_000 })
    // every group gets the sign-in error: the two files are in two categories
    await expectText('Ошибок: 2 группы')
    await expect(visiblePage().$('ul')).not.toBeExisting()
    await visiblePage().$('button=Показать').click()
    await expect(visiblePage().$('ul')).toHaveText(expect.stringContaining('не вошли в портал'))
    await visiblePage().$('button=Скрыть').click()
    await expect(visiblePage().$('ul')).not.toBeExisting()
    // each file shows the failure in its portal cell and none is marked filled
    for (const name of pictureNames) await expect(portalCell(name)).toHaveText(expect.stringContaining('не вошли в портал'))
    await expectText('Заполнено 0 из 2')
    // the portal stays open on its sign-in page for the user
    expect((await portalHandles()).length).toBe(1)
    await screenshot('upload-portal-error')
    await closePortalWindows()
    await portal.signedOut(false)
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
