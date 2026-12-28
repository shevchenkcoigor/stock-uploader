// Portal fill against the fake uploads page (`fake-portal.ts`), which the test build opens instead of Adobe's
// through STOCK_E2E_PORTAL_URL: file type and category per group, files the portal does not list, a group that
// has no file there yet and is tried again after a reload, files on the later pages of the paginated list, Save
// work, and the «Портал» column. The fill starts by itself after an upload, for the files on SFTP that are not filled
// yet, and with no portal open it opens one itself; a case that needs another fill puts the files back to `pending`
// (or `uploaded`) and presses «Загрузить» again.
//
// The test build always answers the embedded portal with the fallback: `portal_embed_open` returns "window" and the
// portal opens as a separate window, as before the panel existed. The window tests cannot drive a window that has
// a child webview (tauri-plugin-wdio-webdriver lists only windows with a single webview), so the embedded panel is
// covered by the unit tests (PortalPanel.test.tsx, UploadPage.test.tsx) and by the manual list in README.md.
import { browser, expect } from '@wdio/globals'
import { portalPort } from '../environment.ts'
import { portalControl } from '../fake-portal.ts'
import { startSftpServer, type SftpServer } from '../sftp-server.ts'
import {
  button,
  choose,
  closePortalWindows,
  expectNoPageErrors,
  expectNoText,
  field,
  expectText,
  openPage,
  pointAtServer,
  portalHandles,
  rowOf,
  scanCaptionApprove,
  screenshot,
  startFile,
  storedFiles,
  statuses,
  requeueFiles,
  seedFilledFiles,
  unfillFiles,
  pressCancel,
  waitForText,
  waitForApp,
} from '../support.ts'

const [FIRST, SECOND] = ['first.jpg', 'second.jpg']
let portal: ReturnType<typeof portalControl>
const WAIT_FOR_RETRY_MS = 90_000 // the app waits 20 s before it reloads the page and looks again

// the counter «Заполнено N из M» is shown while the fill runs and stays after it
const counterText = () =>
  browser.execute(() => {
    const found = [...document.querySelectorAll('main > div:not([hidden]) :is(span, p)')].find((node) => /^Заполнено \d+ из \d+$/.test(node.textContent?.trim() ?? ''))
    return found?.textContent?.trim() ?? ''
  })
const counterIs = (text: string) => async () => (await counterText()) === text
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
  })

  after(async () => {
    await portal.reset([FIRST]) // the next spec file gets the plain one-page list
    await server?.close()
  })
  afterEach(expectNoPageErrors)

  it('fills with the portal closed: the fill opens the portal itself and the file becomes «Заполнен»', async () => {
    await closePortalWindows() // an earlier spec may have left one
    await portal.reset([FIRST])
    // the fill starts while the portal's first page is still on its way, and waits for it
    await portal.slowPage(3000)
    expect(await portalHandles()).toHaveLength(0)
    await button('Загрузить').click()
    // the portal opened for the fill (in the test build it is a window, which the app does not close itself)
    await browser.waitUntil(async () => (await portal.state()).ready >= 1, { timeout: 30_000 })
    await browser.waitUntil(counterIs('Заполнено 1 из 2'), { timeout: 60_000 })
    await browser.waitUntil(() => statuses().join() === 'filled,uploaded')
    await expect(rowOf(FIRST)).toHaveText(expect.stringContaining('Заполнен'))
    expect(await portalHandles()).toHaveLength(1)
    const { saved } = await portal.state()
    expect(saved).toEqual([
      { names: [FIRST], type: 'Photos', category: 'Animals', generativeAi: true, fictional: false, releases: 'no' },
    ])
    // back to the uploaded state for the cases below
    unfillFiles()
    await openPage('2. Описание')
    await openPage('3. Загрузка')
    expect(statuses()).toEqual(['uploaded', 'uploaded'])
  })

  it('opens the portal window on the fake page and leaves no panel under the table', async () => {
    await portal.reset([FIRST])
    await button('Открыть портал').click()
    await browser.waitUntil(async () => (await portal.state()).ready >= 1)
    // the fallback answer hides the panel
    await expectNoText('Contributor Portal')
  })

  it('uploads, then fills the group by itself: sets type and category, presses Save work, skips the file the portal does not list', async () => {
    requeueFiles() // the first case already sent both files; this one uploads them again
    await openPage('2. Описание')
    await openPage('3. Загрузка')
    await button('Загрузить').click()
    await waitForText('Загружено: 2 из 2, ошибок: 0')
    await browser.waitUntil(counterIs('Заполнено 1 из 2'), { timeout: 60_000 })

    await expect(portalCell(FIRST)).toHaveText(expect.stringContaining('заполнен'))
    await expect(portalCell(SECOND)).toHaveText(expect.stringContaining('нет в портале'))
    await expectText('Пропущено в портале: 1')
    // the saved group is «Заполнен»; the file the portal did not list stays on SFTP
    await browser.waitUntil(() => statuses().join() === 'filled,uploaded')
    await expect(rowOf(FIRST)).toHaveText(expect.stringContaining('Заполнен'))
    await expect(rowOf(SECOND)).toHaveText(expect.stringContaining('На SFTP'))

    const { saved, loads } = await portal.state()
    expect(saved).toEqual([
      { names: [FIRST], type: 'Photos', category: 'Animals', generativeAi: true, fictional: false, releases: 'no' },
    ])
    expect(loads).toBe(1) // nothing was missing for the whole group, so no reload
    await screenshot('portal-skipped')
  })

  it('does not let a group without files block the others, and fills it after the page is loaded again', async function () {
    this.timeout(150_000)
    requeueFiles()
    await setGroup(SECOND, '2', 'illustration')
    await portal.reset([FIRST], [SECOND])
    await browser.waitUntil(async () => (await portal.state()).ready === 1)

    await button('Загрузить').click()
    // the group of the first file is done while the other one waits for its file
    await browser.waitUntil(async () => (await portalCell(FIRST).getText()).includes('заполнен'), { timeout: 60_000 })
    await expect(portalCell(SECOND)).toHaveText(expect.stringContaining('ждёт, нет в портале'))
    expect((await portal.state()).saved.map((group) => group.names)).toEqual([[FIRST]])
    await screenshot('portal-waiting')

    await browser.waitUntil(counterIs('Заполнено 2 из 2'), { timeout: WAIT_FOR_RETRY_MS })
    await expect(portalCell(FIRST)).toHaveText(expect.stringContaining('заполнен'))
    await expect(portalCell(SECOND)).toHaveText(expect.stringContaining('заполнен'))

    const { saved, loads } = await portal.state()
    expect(loads).toBe(2)
    expect(saved).toEqual([
      { names: [FIRST], type: 'Photos', category: 'Animals', generativeAi: true, fictional: false, releases: 'no' },
      { names: [SECOND], type: 'Illustrations', category: 'Buildings and Architecture', generativeAi: true, fictional: false, releases: 'no' },
    ])
    await screenshot('portal-filled')
  })

  it('finds the files on pages 2 and 3 of the list and fills each page on its own', async () => {
    requeueFiles()
    await setGroup(SECOND, '1', 'photo')
    // 2 tiles per page: three fillers, then our files: page 1 = fillers, page 2 = first.jpg, page 3 = second.jpg
    await portal.reset([FIRST, SECOND], [], { pageSize: 2, fillers: 3 })
    await browser.waitUntil(async () => (await portal.state()).ready === 1)

    await button('Загрузить').click()
    // the selection does not survive a page change, so the group is saved page by page
    await browser.waitUntil(async () => (await portal.state()).saved.length === 2, { timeout: 60_000 })
    await browser.waitUntil(counterIs('Заполнено 2 из 2'))
    await expect(portalCell(FIRST)).toHaveText(expect.stringContaining('заполнен'))
    await expect(portalCell(SECOND)).toHaveText(expect.stringContaining('заполнен'))

    const { saved, loads } = await portal.state()
    expect(loads).toBe(1) // both files were found by paging, no reload
    expect(saved).toEqual([
      { names: [FIRST], type: 'Photos', category: 'Animals', generativeAi: true, fictional: false, releases: 'no' },
      { names: [SECOND], type: 'Photos', category: 'Animals', generativeAi: true, fictional: false, releases: 'no' },
    ])
    await screenshot('portal-paged')
  })

  it('fills each file with its own ticks from the card', async () => {
    requeueFiles()
    await setGroup(SECOND, '1', 'photo')
    // first.jpg gets the fictional tick (off by default); second.jpg has no Generative AI, so no fictional either
    await openPage('2. Описание')
    await rowOf(FIRST).$('span.font-mono').click()
    await field('Вымышленные люди и объекты').click()
    await browser.waitUntil(() => storedFiles().find((file) => file.filename === FIRST)?.fictional === true)
    await rowOf(SECOND).$('span.font-mono').click()
    await field('Generative AI').click()
    await browser.waitUntil(() => storedFiles().find((file) => file.filename === SECOND)?.generativeAi === false)
    await openPage('3. Загрузка')
    await portal.reset([FIRST, SECOND])
    await browser.waitUntil(async () => (await portal.state()).ready === 1)

    await button('Загрузить').click()
    await browser.waitUntil(async () => (await portal.state()).saved.length === 2, { timeout: 60_000 })
    const { saved } = await portal.state()
    expect(saved).toEqual(
      expect.arrayContaining([
        { names: [FIRST], type: 'Photos', category: 'Animals', generativeAi: true, fictional: true, releases: 'no' },
        { names: [SECOND], type: 'Photos', category: 'Animals', generativeAi: false, fictional: false, releases: 'no' },
      ]),
    )
    await browser.waitUntil(counterIs('Заполнено 2 из 2'))
    await screenshot('portal-ticks')
  })

  it('retries a cancelled fill with «Загрузить» for the files already on SFTP, without sending them again', async function () {
    this.timeout(150_000)
    requeueFiles()
    await setGroup(SECOND, '1', 'photo')
    // the files show up in the portal only later, so the fill waits and is cancelled
    await portal.reset([], [FIRST, SECOND])
    await browser.waitUntil(async () => (await portal.state()).ready === 1)
    await button('Загрузить').click()
    await waitForText('Загружено: 2 из 2, ошибок: 0')
    await pressCancel(60_000)
    expect(statuses()).toEqual(['uploaded', 'uploaded'])

    // the portal lists the files now; nothing is pending, yet the button fills the files that are on SFTP
    await portal.reset([FIRST, SECOND])
    await browser.waitUntil(async () => (await portal.state()).ready === 1)
    await expect(button('Загрузить')).toBeEnabled()
    await button('Загрузить').click()
    await browser.waitUntil(counterIs('Заполнено 2 из 2'), { timeout: 60_000 })
    await browser.waitUntil(() => statuses().join() === 'filled,filled')
    await expectText('Загружено: 0 из 0')
  })

  it('brings the window back to the uploads page when it was left on another page of the portal', async () => {
    unfillFiles()
    await setGroup(SECOND, '2', 'illustration')
    await portal.reset([FIRST, SECOND])
    await browser.waitUntil(async () => (await portal.state()).ready === 1)
    // the user clicked around: the window is on a page of the same site that is not the uploads page
    await portal.goto(`http://127.0.0.1:${portalPort()}/somewhere-else`)
    await browser.waitUntil(async () => (await portal.state()).elsewhereReady === 1)

    await button('Загрузить').click()
    // the counter text still shows the previous case's result, so the files' status is the signal
    await browser.waitUntil(() => statuses().join() === 'filled,filled', { timeout: 60_000 })

    const { saved, loads } = await portal.state()
    expect(loads).toBe(2) // the first load is the reset, the second is the app navigating back
    expect(saved.map((group) => group.names)).toEqual([[FIRST], [SECOND]])
    await screenshot('portal-navigated-back')
  })

  it('leaves a window on another site alone, and fills once the user is back on the uploads page', async () => {
    unfillFiles()
    await setGroup(SECOND, '1', 'photo')
    await portal.reset([FIRST, SECOND])
    await browser.waitUntil(async () => (await portal.state()).ready === 1)
    // another port stands in for the Adobe login page
    const { otherPort } = await portal.state()
    await portal.goto(`http://127.0.0.1:${otherPort}/somewhere-else`)
    await browser.waitUntil(async () => (await portal.state()).elsewhereReady === 1)

    await button('Загрузить').click()
    await expect(portalCell(FIRST)).toHaveText(expect.stringContaining('заполняется'))
    // the app does not navigate, reload or fill a window on another site: the elsewhere page stays and is not loaded again
    await browser.pause(3000) // a quiet period: nothing may happen, so there is no signal to wait for
    expect(await portal.state()).toMatchObject({ saved: [], loads: 1, elsewhereReady: 1 })

    // the user is back on the page: the fill goes on without a new press
    await portal.goto(`http://127.0.0.1:${portalPort()}/uploads`)
    await browser.waitUntil(() => statuses().join() === 'filled,filled', { timeout: 30_000 })
    expect((await portal.state()).saved.map((group) => group.names)).toEqual([[FIRST, SECOND]])
  })

  it('ends the fill at once when the window is closed while it waits for the user to log in', async () => {
    unfillFiles()
    await setGroup(SECOND, '1', 'photo')
    await portal.reset([FIRST, SECOND])
    await button('Открыть портал').click()
    await browser.waitUntil(async () => (await portal.state()).ready >= 1)
    // the handles are taken now: once on another site, the window is no longer recognised as the portal's
    const [portalWindow] = await portalHandles()
    const appWindow = await browser.getWindowHandle()
    const closePortalWindow = async () => {
      if (!(await browser.getWindowHandles()).includes(portalWindow)) return
      await browser.switchToWindow(portalWindow)
      await browser.closeWindow()
      await browser.switchToWindow(appWindow)
    }
    try {
      const { otherPort } = await portal.state()
      await portal.goto(`http://127.0.0.1:${otherPort}/somewhere-else`)
      await browser.waitUntil(async () => (await portal.state()).elsewhereReady === 1)
      await button('Загрузить').click()
      await waitForText('жду вход в портал')

      await closePortalWindow()
      await browser.waitUntil(async () => !(await browser.getWindowHandles()).includes(portalWindow))

      await waitForApp(
        () => document.querySelector('main > div:not([hidden])')?.textContent ?? '',
        (shown) => shown.includes('окно портала закрыто, заполнение прервано'),
        'the fill did not report the closed portal window',
        10_000, // the fill has to stop at once, far sooner than its waiting budget
      )
      await expect(button('Отмена')).not.toBeExisting()
      expect(statuses()).toEqual(['uploaded', 'uploaded'])
    } finally {
      // a failed case leaves the fill running and the window on the other site: end both for the cases after it
      if (await button('Отмена').isExisting()) await pressCancel()
      await closePortalWindow()
    }
  })

  it('shows the filled files as «Заполнен» and marks them submitted', async () => {
    unfillFiles()
    seedFilledFiles()
    await openPage('2. Описание') // the page reads the queue again when it is opened
    await openPage('3. Загрузка')
    expect(statuses()).toEqual(['filled', 'filled'])
    for (const name of [FIRST, SECOND]) await expect(rowOf(name)).toHaveText(expect.stringContaining('Заполнен'))
    // a queue refresh can clear a tick made right before it (seen on Windows): tick what is missing until both stay
    await browser.waitUntil(async () => {
      for (const name of [FIRST, SECOND]) {
        const box = rowOf(name).$('input[type="checkbox"]')
        if (!(await box.isSelected())) await box.click()
      }
      await browser.pause(500) // a refresh, if one is coming, lands in this time
      return (await rowOf(FIRST).$('input[type="checkbox"]').isSelected()) && (await rowOf(SECOND).$('input[type="checkbox"]').isSelected())
    })
    await button('Отметить выбранные отправленными (2)').click()
    await expectText('Отмечено отправленными: 2')
    expect(statuses()).toEqual(['submitted', 'submitted'])
    await expect(rowOf(FIRST)).toHaveText(expect.stringContaining('Отправлен'))
    await screenshot('portal-marked')
  })
})
