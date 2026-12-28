import { $, $$, browser, expect } from '@wdio/globals'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  database,
  described,
  flagged,
  hostKeysFile,
  pictureNames,
  pictures,
  settingsFile,
  sftpLogin,
} from '../environment.ts'
import { startSftpServer, type SftpServer } from '../sftp-server.ts'
import {
  OTHER_FINGERPRINT,
  acceptNextKey,
  answerNextDialog,
  cancelFill,
  button,
  dialogRequest,
  dialogShown,
  dialogText,
  expectNoPageErrors,
  expectText,
  field,
  loggedEvents,
  openPage,
  panel,
  pictureHashes,
  rememberedKeys,
  screenshot,
  startFile,
  statuses,
  storedFiles,
  toolbarCaption,
  visiblePage,
  writeHostKeys,
  waitForText,
} from '../support.ts'

const MIN_TEXT_COLUMN = 100 // px; narrower and a cell shows next to nothing

// Sidebar title and a text only that page shows.
const PAGES = [
  { id: 'scan', nav: '1. Скан', marker: 'Папка с изображениями' },
  { id: 'describe', nav: '2. Описание', marker: 'Метаданные' },
  { id: 'upload', nav: '3. Загрузка', marker: 'Очередь загрузки' },
  { id: 'log', nav: 'Журнал', marker: 'Сообщение' },
  { id: 'settings', nav: 'Настройки', marker: 'Adobe Stock SFTP' },
]

describe('the pipeline, from scan to «submitted»', () => {
  const editedTitle = 'A bronze statue near a fountain'
  let originals: string[] = []
  let server: SftpServer
  const address = () => `127.0.0.1:${server.port}`

  before(async () => {
    server = await startSftpServer()
    originals = pictureHashes()
    await startFile()
  })

  after(() => server?.close())

  afterEach(expectNoPageErrors)

  it('starts on the scan page and reads the empty database through Rust', async () => {
    await expect(visiblePage()).toHaveText(expect.stringContaining('Папка с изображениями'))
    // the footer text comes from the `status_summary` command
    await expect($('footer')).toHaveText(expect.stringContaining('База пуста'))
    await screenshot('start')
  })

  it('offers no action while there is nothing to act on', async () => {
    await expect(button('Сканировать')).toBeDisabled()
    await expect(button('Остановить')).toBeDisabled()
    await expect(button('Выбрать папку…')).toBeEnabled()

    await openPage('2. Описание')
    await expect(panel().$('button=✦ Caption')).toBeDisabled()
    await expect(panel().$('button=← Пред')).toBeDisabled()
    await expect(panel().$('button=След →')).toBeDisabled()

    await openPage('3. Загрузка')
    for (const text of ['Повторить ошибки', 'Пауза', 'Загрузить']) {
      await expect(button(text)).toBeDisabled()
    }
    await screenshot('upload-empty')
  })

  it('opens every page', async () => {
    for (const { id, nav, marker } of PAGES) {
      await openPage(nav)
      await expect(visiblePage()).toHaveText(expect.stringContaining(marker))
      await screenshot(`page-${id}`)
    }
  })

  it('scans a folder with two pictures and lists them', async () => {
    await openPage('1. Скан')
    await visiblePage().$('input[placeholder="/путь/к/папке с JPEG"]').setValue(pictures)
    await expect(button('Сканировать')).toBeEnabled()
    await button('Сканировать').click()
    await expect(visiblePage()).toHaveText(expect.stringContaining('Готово · 2 файлов'))
    await expect(visiblePage()).toHaveText(expect.stringContaining('Проблемных файлов нет'))
    await screenshot('scan-done')

    await openPage('2. Описание')
    for (const name of pictureNames) {
      await expect($(`input[aria-label="Отметить ${name}"]`)).toBeExisting()
    }
    await expect($$('main > div:not([hidden]) tbody tr')).toBeElementsArrayOfSize(pictureNames.length)
    await screenshot('describe-two-files')
  })

  it('describes the files with claude and holds the doubtful one for review', async () => {
    await openPage('2. Описание')
    await toolbarCaption().click()
    await expect(visiblePage()).toHaveText(expect.stringContaining('Подписано: 1 из 2 · на проверке: 1'))
    await expect(button('Approve (1)')).toBeEnabled()
    await screenshot('describe-captioned')

    expect(storedFiles()).toMatchObject([
      {
        filename: pictureNames[0],
        title: `${described.title} Generative AI`,
        keywords: described.keywords,
        category: described.category,
        status: 'pending',
      },
      {
        filename: pictureNames[1],
        title: `${flagged.title} Generative AI`,
        keywords: flagged.keywords,
        category: flagged.category,
        status: 'review',
      },
    ])
  })

  it('keeps an edit and releases the file once it is approved', async () => {
    const name = pictureNames[1]
    // by the name in its row: the stored path is resolved and on macOS differs from `pictures`
    await $(`//tr[.//input[@aria-label="Отметить ${name}"]]//span[text()="${name}"]`).click()
    await expect(panel()).toHaveText(expect.stringContaining(flagged.reason))
    // the title is the first field of the card
    await panel().$$('input')[0].setValue(editedTitle)
    await expect(visiblePage()).toHaveText(expect.stringContaining(`Сохранено: ${name}`))
    // Clearing the field saves an empty title at once, so that message can be older than the typed title: wait for the
    // title itself, or its later save replaces the message of the approval.
    await browser.waitUntil(() => storedFiles()[1].title === editedTitle)

    await panel().$('button=Одобрить файл').click()
    await expect(visiblePage()).toHaveText(expect.stringContaining('Одобрено: 1'))
    await expect(panel().$('button=Одобрить файл')).not.toBeExisting()
    await expect(button('Approve (1)')).not.toBeExisting()
    await screenshot('describe-approved')

    expect(storedFiles()[1]).toMatchObject({ title: editedTitle, keywords: flagged.keywords, status: 'pending' })
  })

  it('offers the upload once files are described, but not «submitted»', async () => {
    await openPage('3. Загрузка')
    await expect(button('Загрузить')).toBeEnabled()
    await expect(visiblePage().$('input[aria-label="Выбрать все файлы"]')).toBeDisabled()
    await expect(button('Пауза')).toBeDisabled()
    await screenshot('upload-ready')
  })

  it('points the app at the local SFTP server', async () => {
    await openPage('Настройки')
    await field('Хост').setValue('127.0.0.1')
    await field('Порт').setValue(String(server.port))
    await field('Логин').setValue(sftpLogin.user)
    // nothing may be uploaded before the app has saved these: the default host is Adobe's
    await browser.waitUntil(() => {
      const saved = JSON.parse(readFileSync(settingsFile, 'utf8'))
      return saved.sftp_host === '127.0.0.1' && saved.sftp_port === String(server.port) && saved.sftp_user === sftpLogin.user
    })
  })

  it('remembers the key of a server seen for the first time on «Проверить SFTP», without a dialog', async () => {
    expect(existsSync(hostKeysFile)).toBe(false)
    // armed only to notice a dialog: none is expected
    await answerNextDialog('Не принимать')
    await button('Проверить SFTP').click()
    await expectText(`Вход выполнен: ${sftpLogin.user}@${address()}`)
    await expectText(`Ключ сервера ${address()} запомнен: ${server.fingerprint}`)

    expect(await dialogShown()).toBe(false)
    expect(rememberedKeys()).toEqual({ [address()]: server.fingerprint })
    await screenshot('settings-key-remembered')
  })

  it('stops at a changed server key, and sends nothing when it is declined', async () => {
    writeHostKeys({ [address()]: OTHER_FINGERPRINT })
    const stored = readFileSync(hostKeysFile, 'utf8')
    const passwords = server.passwords()

    await openPage('3. Загрузка')
    await answerNextDialog('Не принимать')
    await button('Загрузить').click()
    await expectText('Ничего не отправлено: полученный ключ сервера не принят, ожидаемый ключ не изменён.')

    // the refusal comes first (the default button), accepting is never what Esc or closing reports
    expect((await dialogRequest()).buttons).toEqual({
      YesNoCancelCustom: ['Не принимать', 'Принять ключ', 'Отмена'],
    })
    const asked = await dialogText()
    expect(asked).toContain(address())
    expect(asked).toContain(`Ожидался: ${OTHER_FINGERPRINT}`)
    expect(asked).toContain(`Получен: ${server.fingerprint}`)
    expect(server.passwords()).toBe(passwords)
    expect(server.opened).toHaveLength(0)
    expect(statuses()).toEqual(['pending', 'pending'])
    expect(readFileSync(hostKeysFile, 'utf8')).toBe(stored)
    await expect(button('Загрузить')).toBeEnabled()
    await expect(button('Пауза')).toBeDisabled()
    await screenshot('upload-key-declined')
  })

  it('uploads once the changed key is accepted; a running upload can be paused, and not doubled', async () => {
    server.hold()
    await openPage('3. Загрузка')
    // the declined key was not stored, so it is asked about again
    await acceptNextKey()
    await button('Загрузить').click()
    await browser.waitUntil(() => server.opened.length === 1)
    expect(await dialogText()).toContain(`Получен: ${server.fingerprint}`)
    expect(rememberedKeys()).toEqual({ [address()]: server.fingerprint })
    await expect(button('Пауза')).toBeEnabled()
    for (const text of ['Повторить ошибки', 'Загрузить']) {
      await expect(button(text)).toBeDisabled()
    }
    await screenshot('upload-running')

    // the file being sent is finished, the next one is not started
    await button('Пауза').click()
    server.release()
    await expectText('Загружено: 1 из 2, ошибок: 0 · приостановлено')
    expect(server.opened).toHaveLength(1)
    expect(statuses().sort()).toEqual(['pending', 'uploaded'])
    await expect(button('Загрузить')).toBeEnabled()
    await expect(button('Пауза')).toBeDisabled()
    await screenshot('upload-paused')
  })

  it('uploads the rest to a server seen for the first time without a dialog, as copies with the metadata', async () => {
    // as if this server had never been connected to
    writeHostKeys({})
    await answerNextDialog('Не принимать')
    await button('Загрузить').click()
    await waitForText('Загружено: 1 из 1, ошибок: 0')
    await cancelFill() // no portal lists the files here, the fill that follows the upload only waits
    expect(await dialogShown()).toBe(false)
    expect(rememberedKeys()).toEqual({ [address()]: server.fingerprint })
    expect(loggedEvents()).toContainEqual(
      expect.objectContaining({ message: `remembered host key of ${address()}: ${server.fingerprint}`, level: 'info' }),
    )
    expect(statuses()).toEqual(['uploaded', 'uploaded'])
    // each file went out once: the one sent before the pause was not sent again
    expect([...server.opened].sort()).toEqual(pictureNames)

    for (const file of storedFiles()) {
      const received = server.files.get(file.filename)!
      expect(received.equals(readFileSync(join(dirname(database), 'export', file.filename)))).toBe(true)
      const text = received.toString('utf8')
      expect(text).toContain(`<rdf:li xml:lang="x-default">${file.title}</rdf:li>`)
      for (const keyword of file.keywords) expect(text).toContain(`<rdf:li>${keyword}</rdf:li>`)
    }
    // the files wait for the portal fill (none is open here), and the button stays on to retry it
    await expect(button('Загрузить')).toBeEnabled()
    await expect(visiblePage().$('input[aria-label="Выбрать все файлы"]')).toBeEnabled()
    await screenshot('upload-done')
  })

  it('checks the SFTP login without asking about the remembered key', async () => {
    await openPage('Настройки')
    await answerNextDialog('Не принимать')
    await button('Проверить SFTP').click()
    await expectText(`Вход выполнен: ${sftpLogin.user}@${address()}`)
    // the line about a newly remembered key was for the first check only
    await expect(visiblePage()).not.toHaveText(expect.stringContaining('запомнен'))
    expect(await dialogShown()).toBe(false)
    await openPage('3. Загрузка')
  })

  it('marks the uploaded files as submitted', async () => {
    await visiblePage().$('input[aria-label="Выбрать все файлы"]').click()
    await button('Отметить выбранные отправленными (2)').click()
    await expectText('Отмечено отправленными: 2')
    expect(statuses()).toEqual(['submitted', 'submitted'])
    await expect(visiblePage().$('input[aria-label="Выбрать все файлы"]')).toBeDisabled()
    await expect(button('Загрузить')).toBeDisabled()
    await screenshot('upload-submitted')
  })

  it('left the original pictures untouched', () => {
    expect(pictureHashes()).toEqual(originals)
  })

  it('leaves room for the title and the keywords in the table', async () => {
    await openPage('2. Описание')
    for (const size of ['S', 'M', 'L']) {
      await visiblePage().$(`button=${size}`).click()
      const widths = await browser.execute(() =>
        [...document.querySelectorAll('main > div:not([hidden]) thead th')]
          .filter((cell) => /^(Заголовок|Ключевые слова)/.test(cell.textContent ?? ''))
          .map((cell) => cell.getBoundingClientRect().width),
      )
      await screenshot(`describe-columns-${size}`)
      expect(widths).toHaveLength(2)
      expect(Math.min(...widths)).toBeGreaterThanOrEqual(MIN_TEXT_COLUMN)
    }
    await visiblePage().$('button=M').click()
  })

  it('kept its settings and database inside the temporary folder', () => {
    expect(existsSync(database)).toBe(true)
    expect(JSON.parse(readFileSync(settingsFile, 'utf8')).image_folder).toContain('stock-e2e-')
  })
})
