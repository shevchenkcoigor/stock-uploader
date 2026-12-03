// Portal fill against the fake uploads page (`fake-portal.ts`), which the test build opens instead of Adobe's
// through STOCK_E2E_PORTAL_URL: file type and category per group, files the portal does not list, a group that
// has no file there yet and is tried again after a reload, files on the later pages of the paginated list, Save
// work, and the «Портал» column. The portal is shown in a panel under the table (one webview in the main window).
import { browser, expect } from '@wdio/globals'
import { portalPort } from '../environment.ts'
import { portalControl } from '../fake-portal.ts'
import { startSftpServer, type SftpServer } from '../sftp-server.ts'
import {
  button,
  choose,
  expectNoPageErrors,
  expectNoText,
  expectText,
  openPage,
  pointAtServer,
  rowOf,
  scanCaptionApprove,
  screenshot,
  startFile,
  storedFiles,
  visiblePage,
} from '../support.ts'

const [FIRST, SECOND] = ['first.jpg', 'second.jpg']
let portal: ReturnType<typeof portalControl>
const WAIT_FOR_RETRY_MS = 90_000 // the app waits 20 s before it reloads the page and looks again

const portalArea = () => visiblePage().$('[data-testid="portal-area"]')
/** The panel rises over a fraction of a second: wait until its area has a height and keeps it. */
async function panelSettled() {
  let last = -1
  await browser.waitUntil(async () => {
    const height = (await portalArea().isExisting()) ? (await portalArea().getSize()).height : 0
    const settled = height > 0 && height === last
    last = height
    return settled
  })
}

const fillButton = () => visiblePage().$('//button[starts-with(normalize-space(), "Заполн")]')
const portalCell = (name: string) => rowOf(name).$$('td')[4]

/** Describe page: both selects of a file's row. */
async function setGroup(name: string, category: string, type: string) {
  await openPage('2. Описание')
  const stored = () => storedFiles().find((file) => file.filename === name)
  // one change at a time: the second one is saved from the row as the page shows it, so sent before the first
  // is stored and shown it puts the old value back (seen on the slower CI machines)
  await choose(rowOf(name).$('select[aria-label="Категория"]'), category)
  await browser.waitUntil(() => stored()?.category === category)
  await expect(rowOf(name).$('select[aria-label="Категория"]')).toHaveValue(category)
  await choose(rowOf(name).$('select[aria-label="Тип файла"]'), type)
  await browser.waitUntil(() => stored()?.category === category && stored()?.contentType === type)
  await openPage('3. Загрузка')
}

describe('the portal fill', () => {
  let server: SftpServer

  before(async () => {
    portal = portalControl(portalPort())
    // the page starts from a known state whichever file ran before
    await portal.reset([FIRST])
    server = await startSftpServer()
    await startFile()
    await scanCaptionApprove()
    // both files in one group (Animals, photo) for the first case
    await setGroup(SECOND, '1', 'photo')
    pointAtServer(server)
    await button('Загрузить').click()
    await expectText('Загружено: 2 из 2, ошибок: 0')
  })

  after(async () => {
    await portal.reset([FIRST]) // the next spec file gets the plain one-page list
    await server?.close()
  })
  afterEach(expectNoPageErrors)

  it('opens the portal in a panel under the table, on the fake page', async () => {
    await portal.reset([FIRST])
    await button('Открыть портал').click()
    await expectText('Contributor Portal')
    await panelSettled()
    await browser.waitUntil(async () => (await portal.state()).ready >= 1)
    await screenshot('portal-panel')
  })

  it('sets the type and category of the group, presses Save work, and skips the file the portal does not list', async () => {
    await fillButton().click()
    await browser.waitUntil(async () => (await fillButton().getText()) === 'Заполнено 1 из 2', { timeout: 60_000 })

    await expect(portalCell(FIRST)).toHaveText(expect.stringContaining('заполнен'))
    await expect(portalCell(SECOND)).toHaveText(expect.stringContaining('нет в портале'))
    await expectText('Пропущено в портале: 1')

    const { saved, loads } = await portal.state()
    expect(saved).toEqual([
      { names: [FIRST], type: 'Photos', category: 'Animals', generativeAi: true, fictional: true },
    ])
    expect(loads).toBe(1) // nothing was missing for the whole group, so no reload
    await screenshot('portal-skipped')
  })

  it('does not let a group without files block the others, and fills it after the page is loaded again', async function () {
    this.timeout(150_000)
    await setGroup(SECOND, '2', 'illustration')
    await portal.reset([FIRST], [SECOND])
    await browser.waitUntil(async () => (await portal.state()).ready === 1)

    await fillButton().click()
    // the group of the first file is done while the other one waits for its file
    await browser.waitUntil(async () => (await portalCell(FIRST).getText()).includes('заполнен'), { timeout: 60_000 })
    await expect(portalCell(SECOND)).toHaveText(expect.stringContaining('ждёт, нет в портале'))
    expect((await portal.state()).saved.map((group) => group.names)).toEqual([[FIRST]])
    await screenshot('portal-waiting')

    await browser.waitUntil(async () => (await fillButton().getText()) === 'Заполнено 2 из 2', {
      timeout: WAIT_FOR_RETRY_MS,
    })
    await expect(portalCell(FIRST)).toHaveText(expect.stringContaining('заполнен'))
    await expect(portalCell(SECOND)).toHaveText(expect.stringContaining('заполнен'))

    const { saved, loads } = await portal.state()
    expect(loads).toBe(2)
    expect(saved).toEqual([
      { names: [FIRST], type: 'Photos', category: 'Animals', generativeAi: true, fictional: true },
      { names: [SECOND], type: 'Illustrations', category: 'Buildings and Architecture', generativeAi: true, fictional: true },
    ])
    await screenshot('portal-filled')
  })

  it('finds the files on pages 2 and 3 of the list and fills each page on its own', async () => {
    await setGroup(SECOND, '1', 'photo')
    // 2 tiles per page: three fillers, then our files: page 1 = fillers, page 2 = first.jpg, page 3 = second.jpg
    await portal.reset([FIRST, SECOND], [], { pageSize: 2, fillers: 3 })
    await browser.waitUntil(async () => (await portal.state()).ready === 1)

    await fillButton().click()
    // the selection does not survive a page change, so the group is saved page by page
    await browser.waitUntil(async () => (await portal.state()).saved.length === 2, { timeout: 60_000 })
    await browser.waitUntil(async () => (await fillButton().getText()) === 'Заполнено 2 из 2')
    await expect(portalCell(FIRST)).toHaveText(expect.stringContaining('заполнен'))
    await expect(portalCell(SECOND)).toHaveText(expect.stringContaining('заполнен'))

    const { saved, loads } = await portal.state()
    expect(loads).toBe(1) // both files were found by paging, no reload
    expect(saved).toEqual([
      { names: [FIRST], type: 'Photos', category: 'Animals', generativeAi: true, fictional: true },
      { names: [SECOND], type: 'Photos', category: 'Animals', generativeAi: true, fictional: true },
    ])
    await screenshot('portal-paged')
  })

  it('moves the splitter with the arrow keys', async () => {
    const area = portalArea()
    await panelSettled()
    const before = (await area.getSize()).height
    await visiblePage().$('[role="separator"]').click()
    // the panel opens as tall as the screen allows, so the key that makes it shorter is the one that always works
    await browser.keys('ArrowDown')
    await browser.waitUntil(async () => (await area.getSize()).height < before)
  })

  it('keeps the same portal when the page is left and shown again', async () => {
    const { ready } = await portal.state()
    await openPage('2. Описание')
    await openPage('3. Загрузка')
    await panelSettled()
    await expectText('Contributor Portal')
    // hidden and shown again, not closed and loaded anew
    expect((await portal.state()).ready).toBe(ready)
  })

  it('closes the panel with the cross or the toggle button and opens it again', async () => {
    await visiblePage().$('button[aria-label="Закрыть панель"]').click()
    await expectNoText('Contributor Portal')
    await expect(visiblePage().$('[data-testid="portal-area"]')).not.toExist()
    await button('Открыть портал').click()
    await expectText('Contributor Portal')
    await button('Закрыть портал').click()
    await expectNoText('Contributor Portal')
    await button('Открыть портал').click()
    await expectText('Contributor Portal')
  })
})
