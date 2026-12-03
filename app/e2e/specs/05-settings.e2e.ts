// The Settings page: defaults, saving by itself, a rejected value, the theme, what survives a reload, and the
// two connection checks.
import { browser, expect } from '@wdio/globals'
import { sftpLogin } from '../environment.ts'
import { startSftpServer, type SftpServer } from '../sftp-server.ts'
import {
  button,
  expectNoPageErrors,
  field,
  openPage,
  reloadPage,
  readSettings,
  screenshot,
  startFile,
  visiblePage,
} from '../support.ts'

const DEFAULT_HOST = 'sftp.contributor.adobestock.com'
const theme = () => browser.execute(() => document.documentElement.dataset.theme)
const saved = () => visiblePage().$('header span[aria-live]')
/** The outcome shown under a check button. */
const result = (label: string) => visiblePage().$(`//button[normalize-space()="${label}"]/../following-sibling::p[@role="status"]`)

/** A number input: the framework's `setValue` clears it first, and the page saves after a pause. */
const writeNumber = (label: string, value: number) => field(label).setValue(String(value))

describe('the Settings page', () => {
  let server: SftpServer

  before(async () => {
    server = await startSftpServer()
    await startFile()
    await openPage('Настройки')
  })

  after(() => server?.close())
  afterEach(expectNoPageErrors)

  it('starts with the defaults while nothing is saved', async () => {
    await expect(field('Хост')).toHaveValue(DEFAULT_HOST)
    await expect(field('Логин')).toHaveValue('')
    await expect(field('Метка в конце заголовка')).toHaveValue('Generative AI')
    await expect(saved()).toHaveText('')
  })

  it('saves a change by itself and says so', async () => {
    await field('Метка в конце заголовка').setValue('Made with AI')
    await expect(saved()).toHaveText('Сохранено')
    await writeNumber('Файлов за один', 7)
    await browser.waitUntil(() => readSettings().caption_limit === '7')
    expect(readSettings().ai_title_label).toBe('Made with AI')
    await screenshot('settings-saved')
  })

  it('refuses a value out of range and keeps the stored one', async () => {
    await writeNumber('Порт', 0)
    await expect(saved()).toHaveText(expect.stringContaining('от 1 до'))
    expect(readSettings().sftp_port).not.toBe('0')
    await writeNumber('Порт', server.port)
    await expect(saved()).toHaveText('Сохранено')
    expect(readSettings().sftp_port).toBe(String(server.port))
  })

  it('switches the theme at once and stores it', async () => {
    await visiblePage().$('[role="radio"]=Тёмная').click()
    await browser.waitUntil(async () => (await theme()) === 'dark')
    await browser.waitUntil(() => readSettings().theme === 'dark')
    await visiblePage().$('[role="radio"]=Светлая').click()
    await browser.waitUntil(async () => (await theme()) === 'light')
    await screenshot('settings-light')
    await visiblePage().$('[role="radio"]=Тёмная').click()
    await browser.waitUntil(() => readSettings().theme === 'dark')
  })

  it('shows the stored values again after a reload', async () => {
    await field('Хост').setValue('127.0.0.1')
    await field('Логин').setValue(sftpLogin.user)
    await browser.waitUntil(() => readSettings().sftp_user === sftpLogin.user)
    await reloadPage()
    await openPage('Настройки')
    await expect(field('Хост')).toHaveValue('127.0.0.1')
    await expect(field('Порт')).toHaveValue(String(server.port))
    await expect(field('Логин')).toHaveValue(sftpLogin.user)
    await expect(field('Метка в конце заголовка')).toHaveValue('Made with AI')
    await expect(field('Файлов за один')).toHaveValue('7')
    await expect(visiblePage().$('[role="radio"][aria-checked="true"]')).toHaveText('Тёмная')
    expect(await theme()).toBe('dark')
  })

  it('reports a login the server refuses', async () => {
    await field('Логин').setValue('somebody-else')
    await button('Проверить SFTP').click()
    await expect(result('Проверить SFTP')).toHaveText(expect.stringContaining('Вход не выполнен'))
    await expect(result('Проверить SFTP')).toHaveText(expect.stringContaining('Authentication failed'))
    await field('Логин').setValue(sftpLogin.user)
  })

  it('checks the claude program', async () => {
    await button('Проверить Claude').click()
    // the program named by STOCK_CLAUDE_PATH is the stand-in, never a real `claude`
    await expect(result('Проверить Claude')).toHaveText(expect.stringContaining('Claude найден: '))
    await expect(result('Проверить Claude')).toHaveText(expect.stringContaining('fake-claude'))
    // found: no install offer (the not-found flow is covered by a component test)
    await expect(button('Установить Claude')).not.toExist()
    await expect(visiblePage().$('[role="group"]')).not.toExist()
  })

  it('signs in to claude', async () => {
    await button('Войти в Claude').click()
    await expect(result('Войти в Claude')).toHaveText(expect.stringContaining('Уже выполнен вход: e2e@example.com'))
  })
})
