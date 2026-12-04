// Shared by every spec file: selectors, the window hooks, reading the database past the window, and the
// per-file reset. The service starts the app once for the whole run, so a spec file begins with `startFile()`:
// it empties the database and the settings and reloads the page, which is as good as a fresh start but fast.
import { $, $$, browser, expect } from '@wdio/globals'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  database,
  hostKeysFile,
  pictureNames,
  pictures,
  portalPort,
  settingsFile,
  sftpLogin,
} from './environment.ts'
import { portalControl } from './fake-portal.ts'
import type { SftpServer } from './sftp-server.ts'

const screenshots = resolve(import.meta.dirname, 'artifacts/screenshots')

export const visiblePage = () => $('main > div:not([hidden])')
export const openPage = async (nav: string) => $('nav').$(`button=${nav}`).click()
export const screenshot = (name: string) => browser.saveScreenshot(join(screenshots, `${name}.png`))
export const button = (text: string) => visiblePage().$(`button=${text}`)
export const toolbarCaption = () => visiblePage().$('section').$('button=✦ Caption')
export const panel = () => visiblePage().$('aside')
export const field = (label: string) => visiblePage().$(`.//label[contains(., "${label}")]//input`)
export const expectText = (text: string) => expect(visiblePage()).toHaveText(expect.stringContaining(text))
export const expectNoText = (text: string) => expect(visiblePage()).not.toHaveText(expect.stringContaining(text))

/** The table row of a file on the Describe and Upload pages, found by the file name in it. */
export const rowOf = (name: string) =>
  $(`//main/div[not(@hidden)]//tbody/tr[.//span[contains(@class, "font-mono") and normalize-space()="${name}"]]`)
export const rowNames = () =>
  browser.execute(() =>
    [...document.querySelectorAll('main > div:not([hidden]) tbody tr')].map(
      (row) => row.querySelector('span.font-mono')?.textContent ?? '',
    ),
  )

// SHA-256 of nothing: well formed, and no server key has it
export const OTHER_FINGERPRINT = 'SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU'
export const writeHostKeys = (hosts: Record<string, string>) => replaceFile(hostKeysFile, JSON.stringify({ hosts }))
export const rememberedKeys = () => (JSON.parse(readFileSync(hostKeysFile, 'utf8')) as { hosts: Record<string, string> }).hosts

export const pictureHashes = () =>
  pictureNames.map((name) => createHash('sha256').update(readFileSync(join(pictures, name))).digest('hex'))

/** The database is opened for each call and never kept: the app writes to it between two calls. */
function withDatabase<T>(readOnly: boolean, read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(database, { readOnly })
  try {
    // the app writes between our calls and may hold the file for a moment
    db.exec('PRAGMA busy_timeout = 5000')
    return read(db)
  } finally {
    db.close()
  }
}

export interface LoggedEvent {
  message: string
  level: string
  command: string
}

export const loggedEvents = (): LoggedEvent[] =>
  withDatabase(true, (db) =>
    db
      .prepare('SELECT message, level, command FROM events ORDER BY id')
      .all()
      .map((row) => ({ message: String(row.message), level: String(row.level), command: String(row.command) })),
  )

/** What the app stored, read past the window; nothing before the first command created the database. */
export function storedFiles() {
  if (!existsSync(database)) return []
  return withDatabase(true, (db) =>
    db
      .prepare('SELECT filename, title, keywords, category, status, content_type, generative_ai, fictional FROM files ORDER BY filename')
      .all()
      .map((row) => ({
        filename: String(row.filename),
        title: String(row.title),
        category: String(row.category),
        status: String(row.status),
        contentType: String(row.content_type),
        generativeAi: Number(row.generative_ai) === 1,
        fictional: Number(row.fictional) === 1,
        keywords: JSON.parse(String(row.keywords)) as string[],
      })),
  )
}

/** Column names of the `files` table, read past the window. */
export const fileColumns = () =>
  withDatabase(true, (db) => db.prepare("SELECT name FROM pragma_table_info('files')").all().map((row) => String(row.name)))

/** Makes the file an old database: drops the columns that were added to `files` after the first release and resets the schema version, as 0.1.x/0.2.x files have none. */
export function dropAddedColumns(columns: string[]): void {
  withDatabase(false, (db) => {
    columns.forEach((column) => db.exec(`ALTER TABLE files DROP COLUMN ${column}`))
    db.exec('PRAGMA user_version = 0')
  })
}

export const statuses = () => storedFiles().map((file) => file.status)

/** Puts the files a portal fill marked `filled` back to `uploaded`, so the next fill takes them again. */
export function unfillFiles(): void {
  // the ticks go back to the defaults too, so a case that changed them does not leak into the next one
  withDatabase(false, (db) => db.exec("UPDATE files SET status = 'uploaded' WHERE status = 'filled'; UPDATE files SET generative_ai = 1, fictional = 1"))
}

/** Puts the uploaded and filled files back to `pending`, so the next upload sends them again and fills the portal for them. */
export function requeueFiles(): void {
  withDatabase(false, (db) =>
    db.exec("UPDATE files SET status = 'pending' WHERE status IN ('uploaded', 'filled'); UPDATE files SET generative_ai = 1, fictional = 1"),
  )
}

/** Marks every uploaded file `filled`, as a saved portal fill would, so a case need not run one first. */
export function seedFilledFiles(): void {
  withDatabase(false, (db) => db.exec("UPDATE files SET status = 'filled' WHERE status = 'uploaded'"))
}

/**
 * Replaces a file the app reads on each command in one step, as the app itself saves it (a temporary file, then
 * a rename): a plain write is empty for a moment, and an app that reads then fails on a broken file.
 */
function replaceFile(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.e2e-tmp`
  writeFileSync(temporary, text)
  renameSync(temporary, file)
}

/** Merges values into the settings file the way the Settings page saves them. */
export function writeSettings(values: Record<string, string>): void {
  const now = existsSync(settingsFile) ? (JSON.parse(readFileSync(settingsFile, 'utf8')) as Record<string, string>) : {}
  replaceFile(settingsFile, JSON.stringify({ ...now, ...values }))
}

export const readSettings = () => JSON.parse(readFileSync(settingsFile, 'utf8')) as Record<string, string>

/** Points the app at the local server without the Settings page (that page has its own spec). */
export const pointAtServer = (server: SftpServer) =>
  writeSettings({ sftp_host: '127.0.0.1', sftp_port: String(server.port), sftp_user: sftpLogin.user })

type WatchedWindow = Window & {
  e2eErrors?: string[]
  e2eDialog?: string
  e2eAnswer?: string
  e2eCalls?: Array<{ command: string; path: string }>
  e2eCopied?: string[]
  e2eBars?: Record<string, number[]>
}

/**
 * Hooks into the window once per page load:
 * - uncaught errors and console errors are collected (see `pageErrors`);
 * - the request of a native dialog is answered inside the window, as WebDriver cannot press it;
 * - opening and revealing a file and copying a path are recorded and answered with success, so that no
 *   viewer or file manager starts and no real clipboard is touched.
 */
export async function installHooks() {
  await browser.execute(() => {
    const watched = window as WatchedWindow
    if (watched.e2eErrors) return
    const errors: string[] = (watched.e2eErrors = [])
    window.addEventListener('error', (event) => errors.push(String(event.message)))
    window.addEventListener('unhandledrejection', (event) => errors.push(String(event.reason)))
    const original = console.error
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(' '))
      original(...args)
    }

    const calls: Array<{ command: string; path: string }> = (watched.e2eCalls = [])
    const nativeFetch = window.fetch.bind(window)
    const answer = (body: unknown) =>
      Promise.resolve(
        new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json', 'Tauri-Response': 'ok' } }),
      )
    window.fetch = (input, init) => {
      const url = String(input)
      if (url.includes('dialog%7Cmessage') && watched.e2eAnswer !== undefined) {
        const reply = watched.e2eAnswer
        watched.e2eAnswer = undefined
        watched.e2eDialog = String(init?.body)
        return answer(reply)
      }
      const command = ['open_path', 'reveal_path'].find((name) => url.endsWith(`/${name}`))
      if (command) {
        const { path } = JSON.parse(String(init?.body)) as { path: string }
        calls.push({ command, path })
        return answer(null)
      }
      return nativeFetch(input, init)
    }

    const copied: string[] = (watched.e2eCopied = [])
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: (text: string) => (copied.push(text), Promise.resolve()) },
    })
  })
}

/** The next native dialog gets this answer; `dialogShown` tells whether one was asked. */
export async function answerNextDialog(answer: 'Yes' | 'Принять ключ' | 'Не принимать') {
  await browser.execute((reply: string) => {
    const watched = window as WatchedWindow
    watched.e2eDialog = undefined
    watched.e2eAnswer = reply
  }, answer)
}

export const acceptNextKey = () => answerNextDialog('Принять ключ')

/** What the last answered dialog asked, as the window sent it to Rust. */
export async function dialogRequest() {
  const body = await browser.execute(() => (window as WatchedWindow).e2eDialog)
  return JSON.parse(body ?? '{}') as { message?: string; buttons?: unknown }
}

export const dialogText = async () => String((await dialogRequest()).message)
export const dialogShown = () => browser.execute(() => (window as WatchedWindow).e2eDialog !== undefined)

/** Files opened or revealed by the window since the page loaded (nothing is really opened). */
export const fileCalls = () => browser.execute(() => (window as WatchedWindow).e2eCalls ?? [])
export const copiedTexts = () => browser.execute(() => (window as WatchedWindow).e2eCopied ?? [])
export const pageErrors = () => browser.execute(() => (window as WatchedWindow).e2eErrors ?? [])

/**
 * Records the value of every progress bar each time it changes, by its label. A bar that moves backwards or
 * jumps shows in the series; read them with `progressSeries`.
 */
export async function recordProgress() {
  await browser.execute(() => {
    const watched = window as WatchedWindow
    const bars: Record<string, number[]> = (watched.e2eBars = {})
    const sample = (bar: Element) => {
      const label = bar.getAttribute('aria-label') ?? ''
      const value = Number(bar.getAttribute('aria-valuenow'))
      const series = (bars[label] ??= [])
      if (series[series.length - 1] !== value) series.push(value)
    }
    const watch = () => document.querySelectorAll('[role="progressbar"]').forEach(sample)
    new MutationObserver(watch).observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['aria-valuenow'],
    })
    watch()
  })
}

export const progressSeries = () => browser.execute(() => (window as WatchedWindow).e2eBars ?? {})

type Target = ReturnType<typeof $> | WebdriverIO.Element

/** Picks an option of a native select the way a person does: the value changes and the window gets `change`. */
export const choose = async (select: Target, value: string) =>
  browser.execute(
    (element: HTMLSelectElement, chosen: string) => {
      element.value = chosen
      element.dispatchEvent(new Event('change', { bubbles: true }))
    },
    (await select) as unknown as HTMLSelectElement,
    value,
  )

/** A right click on the element, as the window receives it. */
export const contextClick = async (target: Target) =>
  browser.execute((element: HTMLElement) => {
    const box = element.getBoundingClientRect()
    const at = { bubbles: true, cancelable: true, clientX: box.left + box.width / 2, clientY: box.top + box.height / 2 }
    element.dispatchEvent(new MouseEvent('contextmenu', { ...at, button: 2 }))
  }, (await target) as unknown as HTMLElement)

/** A double click on the element, as the window receives it. */
export const doubleClick = async (target: Target) =>
  browser.execute((element: HTMLElement) => {
    element.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, detail: 2 }))
  }, (await target) as unknown as HTMLElement)

/**
 * Reloads the page and returns once the NEW page is up. `refresh` may return while the old document is still
 * shown (the window is often hidden and slow): an element found, a hook installed or a click made then is lost
 * when the navigation commits. The old document carries a marker that the new one cannot have.
 */
export async function reloadPage() {
  // a script sent while the page navigates waits for the whole script timeout, so each probe is short
  await browser.setTimeout({ script: 2000 })
  await browser.execute(() => ((window as Window & { e2eOldPage?: boolean }).e2eOldPage = true))
  await browser.refresh()
  await browser.waitUntil(async () => {
    try {
      return await browser.execute(
        () =>
          (window as Window & { e2eOldPage?: boolean }).e2eOldPage === undefined &&
          document.readyState === 'complete' &&
          document.querySelector('nav') !== null,
      )
    } catch {
      return false // the page is still being replaced
    }
  })
}

/**
 * Makes the app's own window the current one. An earlier spec file may have opened the portal window (07), and
 * a new session can start with that one as the current window: reloading it never shows the app's `nav`.
 * Choosing the window ourselves also stops the service from asking the app for its windows before element
 * commands: that needs its frontend plugin and otherwise waits 5 s every time.
 */
export async function switchToAppWindow() {
  const portalOrigin = `http://127.0.0.1:${portalPort()}`
  const handles = await browser.getWindowHandles()
  for (const handle of handles) {
    await browser.switchToWindow(handle)
    // the portal window shows the fake page from our own server; every other window is the app
    if (!(await browser.getUrl()).startsWith(portalOrigin)) return
  }
  throw new Error(`no app window among ${handles.length} windows: all show the portal page`)
}

/**
 * True while a run of the app is going on: a stop button is enabled (upload, fill, scan, caption), or files wait in
 * the queue while «Загрузить» is disabled. The second rule covers the time a host-key dialog is open, when the
 * pause button is disabled too, and the moment between a command and its stop button.
 */
async function appIsBusy(): Promise<boolean> {
  const stopButtonOn = await browser.execute(() =>
    [...document.querySelectorAll('main button')].some(
      (node) => ['Пауза', 'Отмена', 'Остановить'].includes(node.textContent?.trim() ?? '') && !(node as HTMLButtonElement).disabled,
    ),
  )
  if (stopButtonOn) return true
  const upload = await browser.execute(() => {
    const found = [...document.querySelectorAll('main button')].find((node) => node.textContent?.trim() === 'Загрузить')
    return found ? (found as HTMLButtonElement).disabled : false
  })
  return upload && storedFiles().some((file) => file.status === 'pending')
}

/**
 * The start of every spec file. Empties what an earlier file left (rows, log, settings, remembered server
 * keys, prepared copies) and reloads the page; the original pictures stay. The files are changed only once no
 * run is going on in the app: the app reads them again on each command, and a file that disappears between
 * the app's check and its read fails that command with «No such file or directory». The settings are not
 * deleted but replaced by an empty set in one step, so the app never finds them missing or half written.
 */
export async function startFile() {
  await switchToAppWindow()
  await browser.waitUntil(async () => !(await appIsBusy()), { timeoutMsg: 'a run of the previous spec file is still going on' })
  if (existsSync(database)) withDatabase(false, (db) => db.exec('DELETE FROM files; DELETE FROM events;'))
  replaceFile(settingsFile, '{}')
  rmSync(hostKeysFile, { force: true })
  rmSync(join(dirname(database), 'export'), { recursive: true, force: true })
  // the fake portal page forgets what an earlier file filled in
  await portalControl(portalPort()).reset([])
  await reloadPage()
  await installHooks()
}

/** Checks, after each case, that the window logged no error. */
export async function expectNoPageErrors() {
  expect(await pageErrors()).toEqual([])
}

/** Scans `folder` and describes its two pictures with the stand-in `claude`: first.jpg described, second.jpg to review. */
export async function scanAndCaption(folder = pictures) {
  await openPage('1. Скан')
  await visiblePage().$('input[placeholder="/путь/к/папке с JPEG"]').setValue(folder)
  await button('Сканировать').click()
  await expectText('Готово · 2 файлов')
  await openPage('2. Описание')
  await expect($$('main > div:not([hidden]) tbody tr')).toBeElementsArrayOfSize(pictureNames.length)
  await toolbarCaption().click()
  await expectText('Подписано: 1 из 2 · на проверке: 1')
}

/** The same, and the file on review approved: both are ready for the upload. */
export async function scanCaptionApprove() {
  await scanAndCaption()
  await button('Approve (1)').click()
  await expectText('Одобрено: 1')
  await expect(button('Approve (1)')).not.toBeExisting()
}

/** Handles of the windows that show the fake portal (the visible portal window, or a background one). */
export async function portalHandles(): Promise<string[]> {
  const portalOrigin = `http://127.0.0.1:${portalPort()}`
  const found: string[] = []
  for (const handle of await browser.getWindowHandles()) {
    await browser.switchToWindow(handle)
    if ((await browser.getUrl()).startsWith(portalOrigin)) found.push(handle)
  }
  await switchToAppWindow()
  return found
}

/** Closes every portal window an earlier spec left open, so a fill starts with no portal. */
export async function closePortalWindows(): Promise<void> {
  for (const handle of await portalHandles()) {
    await browser.switchToWindow(handle)
    await browser.closeWindow()
  }
  await switchToAppWindow()
}

/**
 * The most a script may run before WebDriver gives up on it. `reloadPage` sets the same for the whole session, so
 * this is the standing value of every spec; the polls below set it again so they do not depend on that.
 */
const SCRIPT_TIMEOUT_MS = 2000
const POLL_INTERVAL_MS = 250
/** Overall limits of the polls; both are shorter than the case timeout, so their own message is shown. */
const APP_WAIT_MS = 30_000
const FILL_WAIT_MS = 45_000

/**
 * Runs `script` in the app window. WebKit answers «script timeout» when the page does not respond within the script
 * timeout (the window is busy opening the portal); that gives `undefined`, so a poll asks again, and the error goes
 * to `lastError` for the failure message. Any other error is rethrown.
 */
async function pollApp<T>(script: () => T, lastError: { error?: Error }): Promise<T | undefined> {
  try {
    return (await browser.execute(script)) as T
  } catch (error) {
    if (error instanceof Error && /script timeout/i.test(error.message)) {
      lastError.error = error
      return undefined
    }
    throw error
  }
}

/**
 * Polls `script` in the app window until `settled` accepts its value, and returns that value. For the moment right
 * after an upload, while the app is busy opening the portal window for the fill that follows: an element search
 * (`expectText`, `isEnabled`) or a bare `execute` that lands then never gets an answer, and `pollApp` turns that
 * «script timeout» into "ask again". The script returns a state (a string or JSON-able value) that says what is
 * still missing; the last one is in the failure message. The script timeout stays at `SCRIPT_TIMEOUT_MS`, the value
 * `reloadPage` already sets for every spec.
 */
export async function waitForApp<T>(script: () => T, settled: (state: T) => boolean, what: string, timeout = APP_WAIT_MS): Promise<T> {
  await browser.setTimeout({ script: SCRIPT_TIMEOUT_MS })
  const lastError: { error?: Error } = {}
  let last: T | undefined
  await browser.waitUntil(
    async () => {
      const state = await pollApp(script, lastError)
      if (state === undefined) return false
      last = state
      return settled(state)
    },
    {
      timeout,
      interval: POLL_INTERVAL_MS,
      timeoutMsg: () => `${what}; last state: ${JSON.stringify(last)}; last WebDriver error: ${lastError.error?.message ?? 'none'}`,
    },
  )
  return last as T
}

/** Waits for `text` on the visible page without an element search, so a window busy opening the portal does not hang it. */
export async function waitForText(text: string): Promise<void> {
  await waitForApp(
    () => document.querySelector('main > div:not([hidden])')?.textContent ?? '',
    (shown) => shown.includes(text),
    `the page did not show «${text}»`,
  )
}

/**
 * Ends the portal fill that follows an upload when the spec has no fake portal listing the files: the fill opens a
 * portal and waits for it to be ready, so it is cancelled (what a user would do), and the portal window it opened is closed.
 */
export async function cancelFill(): Promise<void> {
  await pressCancel()
  await closePortalWindows()
}

/** Presses «Отмена» of the running fill and waits until it is gone; the portal window stays as it is. */
export async function pressCancel(timeout = FILL_WAIT_MS): Promise<void> {
  // One cheap script per poll instead of an xpath search: the app is busy opening the portal window while the
  // fill starts, and a search that lands in that moment ends with «script timeout», which only means "not yet".
  // The button is pressed once. After a press, or after it was seen, its absence is the end of the fill: a reply
  // lost to a timeout cannot turn a cancel that worked into a failure. Only the visible page is searched: the
  // hidden pages stay mounted and may show their own «Отмена».
  await browser.setTimeout({ script: SCRIPT_TIMEOUT_MS })
  const lastError: { error?: Error } = {}
  let seen = false
  let pressed = false
  await browser.waitUntil(
    async () => {
      const state = await pollApp(() => {
        const found = [...document.querySelectorAll('main > div:not([hidden]) button')].find(
          (node) => node.textContent?.trim() === 'Отмена',
        ) as HTMLButtonElement | undefined
        return found ? (found.disabled ? 'disabled' : 'enabled') : 'absent'
      }, lastError)
      if (state === 'enabled' || state === 'disabled') seen = true
      if (state === 'enabled' && !pressed) {
        // set before the call: a reply lost after the click still counts as a press
        pressed = true
        await pollApp(() => {
          const found = [...document.querySelectorAll('main > div:not([hidden]) button')].find(
            (node) => node.textContent?.trim() === 'Отмена',
          ) as HTMLButtonElement | undefined
          found?.click()
          return 'clicked'
        }, lastError)
        return false
      }
      return (seen || pressed) && state === 'absent'
    },
    {
      timeout,
      interval: POLL_INTERVAL_MS,
      timeoutMsg: () => `the portal fill did not start, or did not stop after «Отмена» (last WebDriver error: ${lastError.error?.message ?? 'none'})`,
    },
  )
}
