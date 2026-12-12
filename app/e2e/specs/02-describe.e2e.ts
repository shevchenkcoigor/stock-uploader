// The Describe page: the table, the card, the bulk bar and the file menus, on two files that were captioned
// by the stand-in `claude` (first.jpg described, second.jpg held for review).
import { $, $$, browser, expect } from '@wdio/globals'
import { described, flagged } from '../environment.ts'
import {
  button,
  choose,
  contextClick,
  copiedTexts,
  doubleClick,
  expectNoPageErrors,
  expectText,
  field,
  fileCalls,
  panel,
  rowNames,
  rowOf,
  scanAndCaption,
  screenshot,
  startFile,
  storedFiles,
  visiblePage,
} from '../support.ts'

const [FIRST, SECOND] = ['first.jpg', 'second.jpg']
const BULK_TAG = 'bulktag'
const BULK_CATEGORY = '5'

const nameCell = (name: string) => rowOf(name).$('span.font-mono')
const titleCell = (name: string) => rowOf(name).$$('td')[1].$('span')
const typeSelect = (name: string) => rowOf(name).$('select[aria-label="Тип файла"]')
const categorySelect = (name: string) => rowOf(name).$('select[aria-label="Категория"]')
const markAll = () => visiblePage().$('thead input[aria-label="Отметить все"]')
const mark = (name: string) => rowOf(name).$('input[type="checkbox"]')
const bulkBar = () => visiblePage().$('//div[span[starts-with(normalize-space(), "Выбрано")]]')
const header = (title: string) => visiblePage().$(`//thead//th[.//button[starts-with(normalize-space(), "${title}")]]`)

/** The header checkbox is "indeterminate" while only some rows are marked. */
const markAllIndeterminate = () =>
  browser.execute(() => {
    const box = document.querySelector<HTMLInputElement>('main > div:not([hidden]) thead input[type="checkbox"]')
    return box?.indeterminate ?? false
  })

describe('the Describe page', () => {
  before(async () => {
    await startFile()
    await scanAndCaption()
  })

  afterEach(expectNoPageErrors)

  it('shows what claude wrote: the file type is a photo, the file on review comes first', async () => {
    expect(await rowNames()).toEqual([SECOND, FIRST])
    for (const name of [FIRST, SECOND]) await expect(typeSelect(name)).toHaveValue('photo')
    await expect(categorySelect(FIRST)).toHaveValue(described.category)
    await expect(categorySelect(SECOND)).toHaveValue(flagged.category)
    await screenshot('describe-table')
  })

  it('opens the card of a row that was clicked', async () => {
    await nameCell(FIRST).click()
    await expect(rowOf(FIRST)).toHaveAttribute('aria-selected', 'true')
    await expect(panel().$$('input')[0]).toHaveValue(`${described.title} Generative AI`)
    await expect(panel()).toHaveText(expect.stringContaining(FIRST))
  })

  it('opens the card also by a click on an editable cell of the row (#104), without editing it', async () => {
    await titleCell(SECOND).click()
    await expect(rowOf(SECOND)).toHaveAttribute('aria-selected', 'true')
    await expect(rowOf(FIRST)).toHaveAttribute('aria-selected', 'false')
    await expect(panel().$$('input')[0]).toHaveValue(`${flagged.title} Generative AI`)
    await expect(rowOf(SECOND).$('input[aria-label="Нет заголовка"]')).not.toBeExisting()
  })

  it('moves between the files with the card buttons', async () => {
    // the second file is first in the table
    await nameCell(SECOND).click()
    await expect(panel().$('button=← Пред')).toBeDisabled()
    await panel().$('button=След →').click()
    await expect(rowOf(FIRST)).toHaveAttribute('aria-selected', 'true')
    await expect(panel().$$('input')[0]).toHaveValue(`${described.title} Generative AI`)
    await expect(panel().$('button=След →')).toBeDisabled()
  })

  it('has per-file portal ticks in the card; fictional needs Generative AI, and the title label follows', async () => {
    await nameCell(FIRST).click()
    const ai = () => field('Generative AI')
    const fictional = () => field('Вымышленные люди и объекты')
    const stored = () => storedFiles().find((file) => file.filename === FIRST)
    await expect(ai()).toBeSelected()
    await expect(fictional()).not.toBeSelected()
    expect(stored()?.fictional).toBe(false)

    await ai().click()
    await expect(fictional()).not.toBeExisting()
    await browser.waitUntil(() => stored()?.generativeAi === false)
    // the label of the Settings is taken off the title, and the card shows the stored title
    await expect(panel().$$('input')[0]).toHaveValue(described.title)
    expect(stored()?.title).toBe(described.title)

    await ai().click()
    await expect(fictional()).not.toBeSelected()
    await browser.waitUntil(() => stored()?.generativeAi === true)
    await expect(panel().$$('input')[0]).toHaveValue(`${described.title} Generative AI`)

    await fictional().click()
    await browser.waitUntil(() => stored()?.fictional === true)
    await screenshot('describe-ticks')
    await fictional().click()
    await browser.waitUntil(() => stored()?.fictional === false)
  })

  it('a typed title does not outlive a tick: the card and the database show the retitled one, both ways', async () => {
    await nameCell(FIRST).click()
    const titleInput = () => panel().$$('input')[0]
    const stored = () => storedFiles().find((file) => file.filename === FIRST)
    const base = described.title
    await expect(field('Generative AI')).toBeSelected()

    await titleInput().setValue(`${base} typed`)
    await field('Generative AI').click() // off: no label
    await browser.waitUntil(() => stored()?.generativeAi === false)
    await expect(titleInput()).toHaveValue(`${base} typed`)
    expect(stored()?.title).toBe(`${base} typed`)

    await titleInput().setValue(`${base} again`)
    await field('Generative AI').click() // on: label added
    await browser.waitUntil(() => stored()?.generativeAi === true)
    await expect(titleInput()).toHaveValue(`${base} again Generative AI`)
    expect(stored()?.title).toBe(`${base} again Generative AI`)
    // the next autosave must not bring the stale typed text back
    await browser.pause(1_000)
    expect(stored()?.title).toBe(`${base} again Generative AI`)

    // back to the original title for the later cases
    await titleInput().setValue(`${base} Generative AI`)
    await field('Вымышленные люди и объекты').click()
    await browser.waitUntil(() => stored()?.fictional === true)
    await field('Вымышленные люди и объекты').click()
    await browser.waitUntil(() => stored()?.fictional === false)
    await browser.waitUntil(() => stored()?.title === `${base} Generative AI`)
  })

  it('two edits in a row, without waiting between them, both stay (#110)', async () => {
    const stored = () => storedFiles().find((file) => file.filename === SECOND)
    const change = async (category: string, type: string) => {
      await choose(categorySelect(SECOND), category)
      await choose(typeSelect(SECOND), type) // at once: the page still shows the old row
      await browser.waitUntil(() => stored()?.category === category && stored()?.contentType === type)
      await expect(categorySelect(SECOND)).toHaveValue(category)
      await expect(typeSelect(SECOND)).toHaveValue(type)
    }
    await change('5', 'illustration') // second.jpg starts in category 2: a different one, so a revert shows
    await change(flagged.category, 'photo') // back for the later cases
  })

  it('opens the image on a double click, but a double click on a cell edits it instead', async () => {
    const before = (await fileCalls()).length
    await doubleClick(nameCell(FIRST))
    await browser.waitUntil(async () => (await fileCalls()).length === before + 1)
    const [call] = (await fileCalls()).slice(-1)
    expect(call.command).toBe('open_path')
    expect(call.path.endsWith(FIRST)).toBe(true)

    await doubleClick(titleCell(FIRST))
    await expect(rowOf(FIRST).$('input[aria-label="Нет заголовка"]')).toBeExisting()
    await browser.keys('Escape')
    await expect(rowOf(FIRST).$('input[aria-label="Нет заголовка"]')).not.toBeExisting()
    expect(await fileCalls()).toHaveLength(before + 1)
  })

  it('has its own context menu with open, show in folder and copy path', async () => {
    await contextClick(nameCell(FIRST))
    const items = $$('[role="menuitem"]')
    await expect(items).toBeElementsArrayOfSize(3)
    expect(await Promise.all([0, 1, 2].map((index) => items[index].getText()))).toEqual([
      'Открыть',
      'Показать в папке',
      'Скопировать путь',
    ])
    await screenshot('describe-context-menu')

    await $('[role="menuitem"]=Скопировать путь').click()
    await expect($('[role="menu"]')).not.toBeExisting()
    expect((await copiedTexts()).slice(-1)[0].endsWith(FIRST)).toBe(true)

    await contextClick(nameCell(SECOND))
    await $('[role="menuitem"]=Показать в папке').click()
    await contextClick(nameCell(SECOND))
    await $('[role="menuitem"]=Открыть').click()
    const calls = (await fileCalls()).slice(-2)
    expect(calls.map((call) => call.command)).toEqual(['reveal_path', 'open_path'])
    for (const call of calls) expect(call.path.endsWith(SECOND)).toBe(true)

    // Escape closes the menu without doing anything
    await contextClick(nameCell(FIRST))
    await expect($('[role="menu"]')).toBeExisting()
    await browser.keys('Escape')
    await expect($('[role="menu"]')).not.toBeExisting()
  })

  it('marks rows one by one and all at once from the header checkbox', async () => {
    await expect(bulkBar()).toHaveText(expect.stringContaining('Выбрано 0'))
    await mark(FIRST).click()
    await expect(bulkBar()).toHaveText(expect.stringContaining('Выбрано 1'))
    expect(await markAllIndeterminate()).toBe(true)
    // one file is edited in the card: the bulk fields wait for two
    await expect(button('Пометить')).toBeDisabled()

    await markAll().click()
    await expect(bulkBar()).toHaveText(expect.stringContaining('Выбрано 2'))
    await expect(markAll()).toBeSelected()
    await expect(mark(SECOND)).toBeSelected()
    await expect(button('Пометить')).toBeEnabled()

    await markAll().click()
    await expect(bulkBar()).toHaveText(expect.stringContaining('Выбрано 0'))
    await expect(mark(FIRST)).not.toBeSelected()
  })

  it('edits the file type, the category and the keywords of the marked files at once', async () => {
    await markAll().click()
    const [category, type] = await bulkBar().$$('select')
    await choose(category, BULK_CATEGORY)
    await choose(type, 'illustration')
    await bulkBar().$('input').setValue(BULK_TAG)
    await button('Пометить').click()
    await expectText('Изменено файлов: 2 из 2')
    await screenshot('describe-bulk-edited')

    for (const file of storedFiles()) {
      expect(file.contentType).toBe('illustration')
      expect(file.category).toBe(BULK_CATEGORY)
      expect(file.keywords).toContain(BULK_TAG)
    }
    // the old keywords stay: a tag is added, not replaced
    expect(storedFiles()[0].keywords).toEqual(expect.arrayContaining(described.keywords))
    for (const name of [FIRST, SECOND]) {
      await expect(typeSelect(name)).toHaveValue('illustration')
      await expect(categorySelect(name)).toHaveValue(BULK_CATEGORY)
    }
  })

  it('turns the AI ticks of the marked files off and on at once, with the title labels', async () => {
    // both files are still marked by the previous case
    await expect(bulkBar()).toHaveText(expect.stringContaining('Выбрано 2'))
    const [, , , generativeAi] = await bulkBar().$$('select')
    const fictional = () => bulkBar().$('select[aria-label="Вымышленные люди и объекты"]')
    // chosen, then hidden by Generative AI off: the value is not applied
    await choose(fictional(), 'on')
    await choose(generativeAi, 'off')
    await expect(fictional()).not.toBeExisting()
    await button('Пометить').click()
    await expectText('Изменено файлов: 2 из 2')
    await browser.waitUntil(() => storedFiles().every((file) => !file.generativeAi && !file.fictional))
    for (const file of storedFiles()) expect(file.title).not.toContain('Generative AI')

    await choose(generativeAi, 'on')
    await choose(fictional(), 'on')
    await button('Пометить').click()
    await browser.waitUntil(() => storedFiles().every((file) => file.generativeAi && file.fictional))
    for (const file of storedFiles()) expect(file.title.endsWith('Generative AI')).toBe(true)

    // back to the default for the later cases
    await choose(fictional(), 'off')
    await button('Пометить').click()
    await browser.waitUntil(() => storedFiles().every((file) => !file.fictional))
    await markAll().click() // clear the marks again
  })

  it('saves the file type of one file from its row and from its card', async () => {
    await choose(typeSelect(FIRST), 'photo')
    await browser.waitUntil(() => storedFiles()[0].contentType === 'photo')
    expect(storedFiles()[1].contentType).toBe('illustration')

    await nameCell(SECOND).click()
    const cardType = panel().$$('select')[2]
    await expect(cardType).toHaveValue('illustration')
    await choose(cardType, 'photo')
    await browser.waitUntil(() => storedFiles()[1].contentType === 'photo')
    await expect(typeSelect(SECOND)).toHaveValue('photo')
  })

  it('sorts by a column header, and back', async () => {
    await header('Имя').$('button').click()
    await expect(header('Имя')).toHaveAttribute('aria-sort', 'ascending')
    expect(await rowNames()).toEqual([FIRST, SECOND])
    await header('Имя').$('button').click()
    await expect(header('Имя')).toHaveAttribute('aria-sort', 'descending')
    expect(await rowNames()).toEqual([SECOND, FIRST])

    // by title: «A bronze…» (second) before «A red fox…» (first)
    await header('Заголовок').$('button').click()
    await expect(header('Заголовок')).toHaveAttribute('aria-sort', 'ascending')
    await expect(header('Имя')).toHaveAttribute('aria-sort', 'none')
    expect(await rowNames()).toEqual([SECOND, FIRST])
    await header('Заголовок').$('button').click()
    expect(await rowNames()).toEqual([FIRST, SECOND])
  })

  it('keeps every bulk-bar control inside the bar when its container is narrow', async () => {
    // The window is not resized (WebKitGTK ignores it): the container is narrowed from inside the page. The five
    // selects, the tag input (min 12rem) and the button need well over 700px in one row, so only wrapping fits.
    const NARROW = 700
    const bar = await bulkBar()
    await bulkBar().waitForDisplayed()
    try {
      await browser.execute(
        (element: HTMLElement, width: number) => {
          const parent = element.parentElement as HTMLElement
          parent.style.width = `${width}px`
          parent.style.maxWidth = `${width}px`
        },
        bar,
        NARROW,
      )
      await browser.execute(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
      await screenshot('describe-bulk-narrow')
      const result = await browser.execute((element: HTMLElement) => {
        const parent = element.parentElement as HTMLElement
        const within = (inner: DOMRect, outer: DOMRect) =>
          inner.left >= outer.left - 0.5 && inner.right <= outer.right + 0.5 && inner.top >= outer.top - 0.5 && inner.bottom <= outer.bottom + 0.5
        const outer = element.getBoundingClientRect()
        const controls = [...element.querySelectorAll('input, select, button')].map((control) => ({
          name: control.getAttribute('aria-label') ?? control.textContent ?? control.getAttribute('placeholder') ?? '',
          inside: within(control.getBoundingClientRect(), outer),
        }))
        return {
          controls,
          containerWidth: parent.getBoundingClientRect().width,
          barInContainer: within(outer, parent.getBoundingClientRect()),
          barScrolls: element.scrollWidth > element.clientWidth,
          containerScrolls: parent.scrollWidth > parent.clientWidth,
        }
      }, bar)
      expect(result.containerWidth).toBeLessThanOrEqual(NARROW)
      // the select-all checkbox is there only in tile view: the tag input, five selects and the button are always
      expect(result.controls.filter((control) => control.name !== 'Отметить все')).toHaveLength(7)
      expect(result.controls.filter((control) => !control.inside)).toEqual([])
      expect(result.barInContainer).toBe(true)
      expect(result.barScrolls).toBe(false)
      expect(result.containerScrolls).toBe(false)
    } finally {
      await browser.execute((element: HTMLElement) => {
        const parent = element.parentElement as HTMLElement
        parent.style.width = ''
        parent.style.maxWidth = ''
      }, bar)
    }
  })

  it('filters by status', async () => {
    const filter = visiblePage().$('select[aria-label="Фильтр по статусу"]')
    await choose(filter, 'review')
    expect(await rowNames()).toEqual([SECOND])
    await choose(filter, 'pending')
    expect(await rowNames()).toEqual([FIRST])
    await choose(filter, 'uploaded')
    expect(await rowNames()).toEqual([])
    await expectText('Нет файлов для описания')
    await choose(filter, 'all')
    expect(await rowNames()).toHaveLength(2)
  })

  it('approves the file on review from its card', async () => {
    await nameCell(SECOND).click()
    await panel().$('button=Одобрить файл').click()
    await expectText('Одобрено: 1')
    expect(storedFiles().map((file) => file.status)).toEqual(['pending', 'pending'])
  })
})
