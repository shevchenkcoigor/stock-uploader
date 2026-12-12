// A database made by an older release: the columns added later are missing. The first read must upgrade it
// instead of failing with «no such column».
import { browser, expect } from '@wdio/globals'
import { chmodSync, existsSync, readdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { database, pictureNames, pictures } from '../environment.ts'
import {
  button,
  dropAddedColumns,
  expectNoPageErrors,
  expectNoText,
  expectText,
  fileColumns,
  installHooks,
  loggedEvents,
  openPage,
  reloadPage,
  rowNames,
  startFile,
  storedFiles,
  visiblePage,
} from '../support.ts'

const ADDED = ['mtime_ns', 'root', 'people_visible', 'content_type', 'generative_ai', 'fictional', 'export_path', 'embedded_hash']

describe('a database from an older release', () => {
  before(async () => {
    await startFile()
    await openPage('1. Скан')
    await visiblePage().$('input[placeholder="/путь/к/папке с JPEG"]').setValue(pictures)
    await button('Сканировать').click()
    await expectText('Готово · 2 файлов')
  })

  // the file is current again for the cases of the next spec file (a failed case must not leave it old)
  after(async () => {
    // the upgrade backed the database up; the copies are read-only, so they are made writable before removal
    const backups = join(dirname(database), 'state_backups')
    for (const name of existsSync(backups) ? readdirSync(backups) : []) chmodSync(join(backups, name), 0o644)
    rmSync(backups, { recursive: true, force: true })
    await startFile()
    await openPage('1. Скан')
  })

  it('is upgraded on the first read: the rows show and nothing is logged', async () => {
    dropAddedColumns(ADDED)
    expect(fileColumns()).not.toContain('generative_ai')

    await reloadPage()
    await installHooks()
    await openPage('2. Описание')
    await browser.waitUntil(async () => (await rowNames()).length === pictureNames.length)
    expect((await rowNames()).sort()).toEqual([...pictureNames].sort())
    // the first load ran before any hook could be installed: a failed read would show as text, not rows
    await expectNoText('no such column')
    await expectNoPageErrors()

    // other read paths: the Scan summary and the Upload list
    await openPage('1. Скан')
    await expectNoText('no such column')
    await openPage('3. Загрузка')
    await expectNoText('no such column')
    await expectNoPageErrors()
    expect(loggedEvents().filter((event) => event.level === 'error')).toEqual([])

    expect(fileColumns()).toEqual(expect.arrayContaining(ADDED))
    expect(storedFiles().map((file) => file.generativeAi)).toEqual([true, true])
    // the column comes back with its old default of 1; the upgrade to version 2 turns the tick off
    expect(storedFiles().map((file) => file.fictional)).toEqual([false, false])
  })
})
