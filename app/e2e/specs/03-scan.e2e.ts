// The Scan page: folder errors, recursion, the counters, the list of problem files and its row actions.
import { $, $$, browser, expect } from '@wdio/globals'
import { emptyFolder, missingFolder, tree } from '../environment.ts'
import {
  button,
  contextClick,
  doubleClick,
  expectNoPageErrors,
  expectText,
  fileCalls,
  openPage,
  reloadPage,
  readSettings,
  screenshot,
  startFile,
  storedFiles,
  visiblePage,
} from '../support.ts'

const folderInput = () => visiblePage().$('input[placeholder="/путь/к/папке с JPEG"]')
const recursive = () => visiblePage().$('.//label[contains(., "Включая вложенные папки")]//input')
const tile = (title: string) => visiblePage().$(`//div[div[text()="${title}"]]/div[2]`)
const problemRow = (name: string) => $(`//main/div[not(@hidden)]//tbody//tr[.//span[contains(@title, "${name}")]]`)

async function scan(folder: string) {
  await folderInput().setValue(folder)
  await button('Сканировать').click()
  await browser.waitUntil(async () => (await button('Сканировать').isEnabled()) && !(await button('Остановить').isEnabled()))
}

describe('the Scan page', () => {
  before(startFile)
  afterEach(expectNoPageErrors)

  it('says so when the folder does not exist, and adds nothing', async () => {
    await scan(missingFolder)
    await expectText('Папка не найдена')
    expect(storedFiles()).toEqual([])
  })

  it('says so when the folder holds no pictures', async () => {
    await scan(emptyFolder)
    await expectText('JPEG-файлы не найдены.')
    await expectText('Нет файлов')
  })

  it('scans only the top folder when subfolders are switched off', async () => {
    await expect(recursive()).toBeSelected() // on by default
    await recursive().click()
    await scan(tree)
    await expectText('Готово · 2 файлов')
    await expect(tile('Найдено')).toHaveText('2')
    await expect(tile('Новых')).toHaveText('1') // the one Adobe would refuse is counted as a problem only
    await expect(tile('Уже в базе')).toHaveText('0')
    await expect(tile('С проблемами')).toHaveText('1')
    expect(storedFiles().map((file) => file.filename).sort()).toEqual(['small.jpg', 'top.jpg'])
    await screenshot('scan-top-folder')
  })

  it('lists the picture Adobe would refuse, with the reason', async () => {
    await expect(problemRow('small.jpg')).toBeExisting()
    await expect(problemRow('small.jpg')).toHaveText(expect.stringContaining('Меньше минимального размера'))
    await expect(visiblePage()).not.toHaveText(expect.stringContaining('Проблемных файлов нет'))
  })

  it('opens, reveals and copies the path of a problem file', async () => {
    await doubleClick(problemRow('small.jpg'))
    await problemRow('small.jpg').$('button=Показать').click()
    await contextClick(problemRow('small.jpg'))
    await expect($$('[role="menuitem"]')).toBeElementsArrayOfSize(3)
    await browser.keys('Escape')
    const calls = await fileCalls()
    expect(calls.map((call) => call.command)).toEqual(['open_path', 'reveal_path'])
    for (const call of calls) expect(call.path.endsWith('small.jpg')).toBe(true)
  })

  it('scans the subfolders too once they are switched on, and knows what it has seen', async () => {
    await recursive().click()
    await scan(tree)
    await expectText('Готово · 3 файлов')
    await expect(tile('Найдено')).toHaveText('3')
    await expect(tile('Новых')).toHaveText('1')
    await expect(tile('Уже в базе')).toHaveText('1')
    expect(storedFiles().map((file) => file.filename).sort()).toEqual(['deep.jpg', 'small.jpg', 'top.jpg'])
  })

  it('remembers the folder and the switch between runs', async () => {
    const saved = readSettings()
    expect(saved.image_folder).toContain('tree')
    await reloadPage()
    await expect(folderInput()).toHaveValue(saved.image_folder)
    await expect(recursive()).toBeSelected()
  })

  it('leads to the Describe page', async () => {
    await button('К описанию →').click()
    await expect($('nav').$('button=2. Описание')).toBeExisting()
    await expectText('Метаданные')
    await openPage('1. Скан')
  })
})
