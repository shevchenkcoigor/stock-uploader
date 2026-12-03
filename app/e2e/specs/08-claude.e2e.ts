// The Claude section of the Settings page: the check, the install offer behind its confirmation, and the login.
// The stand-ins (environment.ts) never reach a real `claude` or installer; every case puts them back afterwards.
import { expect } from '@wdio/globals'
import { rmSync, writeFileSync } from 'node:fs'
import { claudeFlags, claudeProgram, restoreClaude } from '../environment.ts'
import { button, expectNoPageErrors, openPage, startFile, visiblePage } from '../support.ts'

const CHECK = 'Проверить Claude'
const INSTALL = 'Установить Claude'
const LOGIN = 'Войти в Claude'
const ACCEPT = 'Скачать и запустить'
/** The outcome shown under a button. */
const result = (label: string) => visiblePage().$(`//button[normalize-space()="${label}"]/../following-sibling::p[@role="status"]`)
const raise = (flag: string) => writeFileSync(flag, '')
const lower = (flag: string) => rmSync(flag, { force: true })
// the installer stand-in is not wired for Windows builds yet: install_claude refuses there before the test hook
const skipOnWindows = (test: Mocha.Context) => {
  if (process.platform === 'win32') test.skip()
}

/** Removes the stand-in `claude` and checks, so that the install offer is on screen. */
async function showInstallOffer() {
  rmSync(claudeProgram, { force: true })
  await button(CHECK).click()
  await expect(result(CHECK)).toHaveText(expect.stringContaining('не найден'))
  await expect(button(INSTALL)).toBeDisplayed()
}

describe('the Claude section of the Settings page', () => {
  before(async () => {
    await startFile()
    await openPage('Настройки')
  })

  afterEach(async () => {
    // a case that fails midway must not leave a stand-in missing or a flag raised for the next one
    restoreClaude()
    await expectNoPageErrors()
  })

  it('offers the install when claude is not found', async () => {
    await showInstallOffer()
    await expect(visiblePage().$('[role="group"]')).not.toExist()
  })

  it('runs nothing when the confirmation is cancelled', async function () {
    skipOnWindows(this)
    await showInstallOffer()
    await button(INSTALL).click()
    await expect(visiblePage().$('[role="group"]')).toBeDisplayed()
    await button('Отмена').click()
    await expect(visiblePage().$('[role="group"]')).not.toExist()
    await expect(button(INSTALL)).toBeDisplayed()
    await button(CHECK).click()
    await expect(result(CHECK)).toHaveText(expect.stringContaining('не найден'))
  })

  it('installs claude after the confirmation', async function () {
    skipOnWindows(this)
    await showInstallOffer()
    await button(INSTALL).click()
    await button(ACCEPT).click()
    await expect(result(CHECK)).toHaveText(expect.stringContaining('e2e installer ran'))
    await expect(result(CHECK)).toHaveText(expect.stringContaining('Claude найден: '))
    await expect(button(INSTALL)).not.toExist()
    await expect(visiblePage().$('[role="group"]')).not.toExist()
  })

  it('reports an installer that fails and keeps the offer', async function () {
    skipOnWindows(this)
    await showInstallOffer()
    raise(claudeFlags.installFails)
    await button(INSTALL).click()
    await button(ACCEPT).click()
    await expect(result(CHECK)).toHaveText(expect.stringContaining('Установка не удалась'))
    await expect(result(CHECK)).toHaveText(expect.stringContaining('download failed'))
    await expect(button(INSTALL)).toBeDisplayed()
  })

  it('signs in when logged out', async () => {
    raise(claudeFlags.loggedOut)
    await button(LOGIN).click()
    await expect(result(LOGIN)).toHaveText(expect.stringContaining('Вход выполнен: e2e@example.com'))
  })

  it('reports a login that fails', async () => {
    raise(claudeFlags.loggedOut)
    raise(claudeFlags.loginFails)
    await button(LOGIN).click()
    await expect(result(LOGIN)).toHaveText(expect.stringContaining('Вход не выполнен'))
    await expect(result(LOGIN)).toHaveText(expect.stringContaining('login failed'))
  })

  it('locks the other buttons while the installer runs', async function () {
    skipOnWindows(this)
    await showInstallOffer()
    raise(claudeFlags.installHold)
    await button(INSTALL).click()
    await button(ACCEPT).click()
    await expect(button('Устанавливаю…')).toBeDisabled()
    await expect(button(CHECK)).toBeDisabled()
    await expect(button(LOGIN)).toBeDisabled()
    lower(claudeFlags.installHold)
    await expect(result(CHECK)).toHaveText(expect.stringContaining('Claude найден: '))
    await expect(button(CHECK)).toBeEnabled()
    await expect(button(LOGIN)).toBeEnabled()
  })

  it('locks the other buttons while the login runs', async () => {
    raise(claudeFlags.loggedOut)
    raise(claudeFlags.loginHold)
    await button(LOGIN).click()
    await expect(button(CHECK)).toBeDisabled()
    await expect(button('Жду вход в браузере…')).toBeDisabled()
    lower(claudeFlags.loginHold)
    await expect(result(LOGIN)).toHaveText(expect.stringContaining('Вход выполнен'))
    await expect(button(CHECK)).toBeEnabled()
  })
})
