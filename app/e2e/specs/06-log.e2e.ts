// The log page shows what the commands wrote to the `events` table: scan, caption, approve, prepare, upload,
// submitted. The run is the whole pipeline on two files, done once for the file.
import { $$, browser, expect } from '@wdio/globals'
import { pictureNames, portalPort } from '../environment.ts'
import { portalControl } from '../fake-portal.ts'
import { startSftpServer, type SftpServer } from '../sftp-server.ts'
import {
  button,
  closePortalWindows,
  choose,
  expectNoPageErrors,
  expectText,
  loggedEvents,
  openPage,
  pointAtServer,
  scanCaptionApprove,
  startFile,
  statuses,
  visiblePage,
  waitForText,
} from '../support.ts'

const levelFilter = () => visiblePage().$$('select')[0]
const sectionFilter = () => visiblePage().$$('select')[1]
const search = () => visiblePage().$('input[type="search"]')
const rowTexts = () =>
  browser.execute(() =>
    [...document.querySelectorAll('main > div:not([hidden]) tbody tr')].map((row) =>
      [...row.querySelectorAll('td')].map((cell) => cell.textContent ?? ''),
    ),
  )

describe('the log', () => {
  let server: SftpServer

  before(async () => {
    server = await startSftpServer()
    await startFile()
    await scanCaptionApprove()
    pointAtServer(server)
    // the fake portal lists both files, so the fill that follows the upload ends by itself
    await portalControl(portalPort()).reset([...pictureNames])
    await openPage('3. Загрузка')
    await button('Загрузить').click()
    await waitForText('Загружено: 2 из 2, ошибок: 0')
    await browser.waitUntil(() => statuses().every((status) => status === 'filled'), { timeout: 60_000 })
    await closePortalWindows()
    // the files turn `filled` in the database before the page ends the fill: until then the header box is disabled
    // and a click on it does nothing, so wait for the page itself to be idle
    const headerBox = visiblePage().$('input[aria-label="Выбрать все файлы"]')
    await expect(headerBox).toBeEnabled()
    await headerBox.click()
    await expect(headerBox).toBeSelected()
    const mark = button('Отметить выбранные отправленными (2)')
    await expect(mark).toBeEnabled()
    await mark.click()
    await expectText('Отмечено отправленными: 2')
    await openPage('Журнал')
  })

  after(() => server?.close())
  afterEach(expectNoPageErrors)

  it('lists every event the actions wrote, the newest first', async () => {
    const events = loggedEvents()
    const commands = new Set(events.map((event) => event.command))
    expect([...commands]).toEqual(expect.arrayContaining(['scan', 'caption', 'approve', 'prepare', 'upload']))
    await expectText(`Показано ${events.length} из ${events.length}`)
    const shown = await rowTexts()
    expect(shown).toHaveLength(events.length)
    const newest = events[events.length - 1]
    expect(shown[0][2]).toBe(newest.command)
    expect(shown[0][3]).toContain(newest.message.split('\n')[0])
    // the sections to filter by are the ones that wrote something
    const options = await browser.execute(() =>
      [...document.querySelectorAll('main > div:not([hidden]) select')[1].querySelectorAll('option')].map((option) => option.value),
    )
    expect(options.filter(Boolean).sort()).toEqual([...commands].sort())
  })

  it('names the steps of the run in order', async () => {
    const shown = (await rowTexts()).map((cells) => cells[3])
    const at = (text: string) => shown.findIndex((message) => message.includes(text))
    // newest first: submitted, then the upload, then the copies, then approve, caption and scan
    expect(at('started, 2 files')).toBeGreaterThan(-1)
    expect(at('approved 1 files')).toBeGreaterThan(at('remembered host key'))
    expect(at('captioned 1 of 2')).toBeGreaterThan(at('approved 1 files'))
  })

  it('shows the level in words and filters by it', async () => {
    await choose(levelFilter(), 'warning')
    await browser.waitUntil(async () => (await rowTexts()).length === 1)
    const [[, level, section, message]] = await rowTexts()
    expect([level, section, message]).toEqual(['Предупреждение', 'caption', 'second.jpg: resembles a real person'])

    await choose(levelFilter(), 'error')
    await expectText('Событий нет')
    await choose(levelFilter(), '')
    await browser.waitUntil(async () => (await rowTexts()).length === loggedEvents().length)
  })

  it('filters by section', async () => {
    await choose(sectionFilter(), 'upload')
    const expected = loggedEvents().filter((event) => event.command === 'upload').length
    await browser.waitUntil(async () => (await rowTexts()).length === expected)
    for (const cells of await rowTexts()) expect(cells[2]).toBe('upload')
    await choose(sectionFilter(), '')
  })

  it('searches the message and the file name', async () => {
    await search().setValue('second.jpg')
    await browser.waitUntil(async () => {
      const shown = await rowTexts()
      return shown.length > 0 && shown.every((cells) => cells[3].includes('second.jpg'))
    })
    await search().setValue('no such text in the log')
    await expectText('Событий нет')
    await search().setValue('')
    await expect($$('main > div:not([hidden]) tbody tr')).toBeElementsArrayOfSize(loggedEvents().length)
  })
})
