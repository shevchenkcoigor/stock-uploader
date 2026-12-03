// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'

import FIXTURE from './__fixtures__/uploads-page.html?raw'
import { fillSelected, type FillOptions, type Timing } from './fill'
import { findOnPage, selectIds, type ModifierMemory } from './select'

const FAST: Timing = { settleMs: 60, fictionalMs: 120, pollMs: 5, stableMs: 30, panelMs: 400 }
const PLAIN: FillOptions = { category: 'People', contentType: 'photo', generativeAi: false, fictional: false, save: false, jobId: 'job-1' }
const IDS = ['1000000001', '1000000002']
let names: Record<string, string> = {}

const grid = () => document.querySelector<HTMLElement>('[data-t="assets-content-grid"]') as HTMLElement
const tileEls = () => Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'))
const selection = () => tileEls().map((item) => item.getAttribute('aria-selected') === 'true')
const idOf = (item: Element) => /_F_(\d+)_/.exec(item.querySelector('img')?.getAttribute('src') ?? '')?.[1] ?? ''

interface Behaviour {
  /**
   * toggle: every click toggles one tile. replace: every click replaces the selection. meta-adds and
   * ctrl-adds: a plain click replaces, and only that modifier key adds or removes a tile.
   */
  mode: 'replace' | 'toggle' | 'meta-adds' | 'ctrl-adds' | 'shift-adds'
  /** The grid is rebuilt after each click, dropping the old elements. */
  rerender?: boolean
  /** The footer follows the selection after this many ms. */
  footerDelayMs?: number
}

/** Imitates the portal: tiles react to clicks, the footer lists the names of the selected files only. */
function wirePortal({ mode, rerender = false, footerDelayMs = 0 }: Behaviour): void {
  const html = grid().innerHTML
  const footer = () => document.querySelector<HTMLElement>('[data-t="asset-sidebar-footer-file-ids"]')
  const refreshFooter = () => {
    const chosen = tileEls().filter((item) => item.getAttribute('aria-selected') === 'true').map(idOf)
    const box = footer() as HTMLElement | null
    if (!box) return
    box.innerHTML = chosen.length
      ? `File ID(s): ${chosen.join(', ')}<span> - </span>Original name(s): ${chosen.map((id) => names[id]).join(', ')}`
      : ''
  }
  grid().addEventListener('click', (event) => {
    const clicked = (event.target as Element).closest('[role="option"]')
    if (!clicked) return
    const id = idOf(clicked)
    const was = new Set(tileEls().filter((item) => item.getAttribute('aria-selected') === 'true').map(idOf))
    const click = event as MouseEvent
    const adds =
      mode === 'toggle' ||
      (mode === 'meta-adds' && click.metaKey) ||
      (mode === 'ctrl-adds' && click.ctrlKey) ||
      (mode === 'shift-adds' && click.shiftKey)
    const next = adds ? new Set(was) : new Set(was.size === 1 && was.has(id) ? [] : [id])
    if (adds) {
      if (was.has(id)) next.delete(id)
      else next.add(id)
    }
    if (rerender) grid().innerHTML = html
    tileEls().forEach((item) => item.setAttribute('aria-selected', String(next.has(idOf(item)))))
    const box = footer()
    if (box) box.innerHTML = ''
    setTimeout(refreshFooter, footerDelayMs)
  })
  tileEls().forEach((item) => item.setAttribute('aria-selected', 'false'))
  refreshFooter()
}

const cases: Behaviour[] = [
  { mode: 'toggle' },
  { mode: 'replace' },
  { mode: 'toggle', rerender: true, footerDelayMs: 15 },
  { mode: 'replace', rerender: true, footerDelayMs: 15 },
  { mode: 'meta-adds' },
  { mode: 'ctrl-adds', rerender: true, footerDelayMs: 15 },
  { mode: 'shift-adds' },
]

/** Test-only: select the named files of the current page (what `fillSelected` does before filling a page). */
async function selectFiles(
  doc: Document,
  names: readonly string[],
  steps: string[],
  timing = { settleMs: 1500, pollMs: 50 },
  cache = new Map<string, string>(),
  modifiers: ModifierMemory = {},
): Promise<string[]> {
  const { idsByName } = await findOnPage(doc, names, steps, timing, cache)
  const ids = [...new Set(idsByName.values())]
  await selectIds(doc, ids, steps, timing, modifiers)
  return ids
}

describe('selecting tiles', () => {
  beforeEach(() => {
    document.body.innerHTML = FIXTURE
    names = { [IDS[0]]: 'sample_one.jpeg', [IDS[1]]: 'my photo (2).jpeg' }
  })

  for (const behaviour of cases) {
    describe(JSON.stringify(behaviour), () => {
      beforeEach(() => wirePortal(behaviour))

      it('finds names (with spaces) through the footer and selects exactly those files', async () => {
        await selectFiles(document, ['my photo (2).jpeg'], [], FAST)
        expect(selection()).toEqual([false, true])
        const both = selectFiles(document, ['sample_one.jpeg', 'my photo (2).jpeg'], [], FAST)
        if (behaviour.mode === 'replace') {
          // no modifier adds a tile: it fails readably instead of filling the wrong ones
          await expect(both).rejects.toThrow(/пробовал: Cmd, Ctrl, Shift/)
          return
        }
        await both
        expect(selection()).toEqual([true, true])
        await selectFiles(document, ['sample_one.jpeg'], [], FAST)
        expect(selection()).toEqual([true, false])
      })

      it('drops unwanted selected tiles and keeps the modifier that worked', async () => {
        const memory: ModifierMemory = {}
        const cache = new Map<string, string>()
        if (behaviour.mode === 'replace') return
        await selectFiles(document, ['sample_one.jpeg', 'my photo (2).jpeg'], [], FAST, cache, memory)
        expect(selection()).toEqual([true, true])
        const expectedKey = { 'meta-adds': 'metaKey', 'ctrl-adds': 'ctrlKey', 'shift-adds': 'shiftKey' }[behaviour.mode as string]
        if (expectedKey) expect(memory.working).toBe(expectedKey)
        await selectFiles(document, ['my photo (2).jpeg'], [], FAST, cache, memory)
        expect(selection()).toEqual([false, true])
        await selectFiles(document, ['sample_one.jpeg', 'my photo (2).jpeg'], [], FAST, cache, memory)
        expect(selection()).toEqual([true, true])
      })

      it('fillSelected names the files missing from the page and says only that page is searched', async () => {
        await expect(fillSelected(document, { ...PLAIN, files: ['gone.jpeg', 'also.jpeg'] }, [], FAST)).rejects.toThrow(
          /^в портале нет файлов \(ищу только на текущей странице\): gone\.jpeg, also\.jpeg$/,
        )
      })

      it('fillSelected rejects a name shown by two tiles on a page', async () => {
        names[IDS[1]] = 'sample_one.jpeg'
        await expect(fillSelected(document, { ...PLAIN, files: ['sample_one.jpeg', 'x.jpeg'] }, [], FAST)).rejects.toThrow(
          /несколько файлов с именем: sample_one\.jpeg/,
        )
      })

      it('reports a step per probe and per click', async () => {
        const steps: string[] = []
        await selectFiles(document, ['my photo (2).jpeg'], steps, FAST)
        expect(steps.filter((step) => step.startsWith('проверен файл'))).toHaveLength(2)
        expect(steps.at(-1)).toBe('выбрано файлов: 1')
      })

      it('does not probe again with a warm name cache', async () => {
        const cache = new Map<string, string>()
        await selectFiles(document, ['my photo (2).jpeg'], [], FAST, cache)
        expect(cache.size).toBe(2)
        let clicks = 0
        grid().addEventListener('click', () => clicks++, true)
        const steps: string[] = []
        await selectFiles(document, ['sample_one.jpeg'], steps, FAST, cache)
        expect(steps.some((step) => step.startsWith('проверен файл'))).toBe(false)
        expect(selection()).toEqual([true, false])
        // only the clicks that change the selection, no probing of other tiles
        expect(clicks).toBeLessThanOrEqual(2)
      })

      it('ignores a cached id whose tile is gone', async () => {
        const cache = new Map([['999', 'my photo (2).jpeg']])
        await selectFiles(document, ['my photo (2).jpeg'], [], FAST, cache)
        expect(selection()).toEqual([false, true])
      })

      it('never clicks Submit or Delete', async () => {
        let clicks = 0
        for (const sel of ['[data-t="submit-moderation-button"]', '[data-t="delete-selected"]']) {
          document.querySelector(sel)?.addEventListener('click', () => clicks++)
        }
        await selectFiles(document, ['my photo (2).jpeg'], [], FAST)
        expect(clicks).toBe(0)
      })

      it('fillSelected with skipMissing fills the found files and lists the skipped ones', async () => {
        const options: FillOptions = { category: 'People', contentType: 'photo', generativeAi: false, fictional: false, save: false, jobId: 'job-1' }
        const select = document.querySelector<HTMLSelectElement>('select[name="category"]')
        select?.addEventListener('change', () => {
          const button = document.querySelector('button[data-t="content-tagger-category-select"]')
          if (button) button.textContent = select.selectedOptions[0]?.text ?? ''
        })
        const files = ['my photo (2).jpeg', 'gone.jpeg']
        const steps: string[] = []
        const skipped: string[] = []
        await fillSelected(document, { ...options, files, skipMissing: true }, steps, FAST, new Map(), {}, skipped)
        expect(selection()).toEqual([false, true])
        expect(skipped).toEqual(['gone.jpeg'])
        expect(steps).toContain('пропущено 1: нет в портале')
        // without skipMissing the same request fails as before
        await expect(fillSelected(document, { ...options, files }, [], FAST)).rejects.toThrow(/нет файлов/)
      })

      it('fillSelected with skipMissing fails when no wanted file is found', async () => {
        const options: FillOptions = { category: 'People', contentType: 'photo', generativeAi: false, fictional: false, save: false, jobId: 'job-1' }
        await expect(
          fillSelected(document, { ...options, files: ['gone.jpeg'], skipMissing: true }, [], FAST, new Map(), {}, []),
        ).rejects.toThrow(/нет файлов.*gone\.jpeg/)
      })

      it('is used by fillSelected only when files are given', async () => {
        const options: FillOptions = { category: 'People', contentType: 'photo', generativeAi: false, fictional: false, save: false, jobId: 'job-1' }
        const select = document.querySelector<HTMLSelectElement>('select[name="category"]')
        select?.addEventListener('change', () => {
          const button = document.querySelector('button[data-t="content-tagger-category-select"]')
          if (button) button.textContent = select.selectedOptions[0]?.text ?? ''
        })
        await fillSelected(document, { ...options, files: ['my photo (2).jpeg'] }, [], FAST)
        expect(selection()).toEqual([false, true])
      })
    })
  }

  it('fails when clicks do not change the selection', async () => {
    await expect(selectFiles(document, ['my photo (2).jpeg'], [], FAST)).rejects.toThrow(/переключить/)
  })

  it('fails when the footer never shows the file', async () => {
    wirePortal({ mode: 'toggle' })
    document.querySelector('[data-t="asset-sidebar-footer-file-ids"]')?.remove()
    await expect(selectFiles(document, ['my photo (2).jpeg'], [], FAST)).rejects.toThrow(/панель портала/)
  })
})

interface PagedPortal {
  /** Ids shown now. */
  shown: () => string[]
  /** Pages visited by clicks, in order. */
  visited: number[]
}

/**
 * A portal with several pages of tiles and the paginator markup of the real one: `<a>` links without href, `Prev`
 * absent on the first page, `Next` on the last, the current page marked by classes, only some numbers listed.
 * A page change empties the grid, renders the new tiles after `delayMs` and drops the selection.
 */
function wirePagedPortal(pages: string[][], delayMs = 10, listNumbers = true): PagedPortal {
  const state: PagedPortal = { shown: () => tileEls().map(idOf), visited: [] }
  const footer = document.querySelector<HTMLElement>('[data-t="asset-sidebar-footer-file-ids"]') as HTMLElement
  const pagination = document.querySelector<HTMLElement>('[data-t="core-pagination"]') as HTMLElement
  let page = 1
  let chosen: string[] = []
  const refresh = () => {
    tileEls().forEach((item) => item.setAttribute('aria-selected', String(chosen.includes(idOf(item)))))
    footer.innerHTML = chosen.length
      ? `File ID(s): ${chosen.join(', ')}<span> - </span>Original name(s): ${chosen.map((id) => names[id]).join(', ')}`
      : ''
  }
  const link = (text: string, current = false) =>
    `<li><a class="${current ? 'blue bleu-de-france-text' : 'grey dove-text'}">${text}</a></li>`
  const renderPaginator = () => {
    const numbers = pages.map((_, index) => index + 1).filter((number) => listNumbers || number === page)
    pagination.innerHTML =
      '<form><ul class="the-paginator-list"><li>Go to Page</li><li><input name="searchPage"></li><li>|</li>' +
      (page > 1 ? link('Prev') : '') +
      numbers.map((number) => link(String(number), number === page)).join('') +
      (page < pages.length ? link('Next') : '') +
      '</ul></form>'
  }
  const renderTiles = () => {
    grid().innerHTML = pages[page - 1]
      .map(
        (id) =>
          `<div role="option" aria-selected="false"><div><img alt="thumbnail" src="https://x.test/220_F_${id}_aaaaBBBBcccc.jpg"></div></div>`,
      )
      .join('')
    refresh()
  }
  const open = (target: number) => {
    page = target
    state.visited.push(target)
    chosen = []
    grid().innerHTML = ''
    refresh()
    renderPaginator()
    setTimeout(renderTiles, delayMs)
  }
  pagination.addEventListener('click', (event) => {
    const text = (event.target as Element).closest('a')?.textContent?.trim()
    if (text === 'Next') open(page + 1)
    else if (text === 'Prev') open(page - 1)
    else if (text && /^\d+$/.test(text)) open(Number(text))
  })
  grid().addEventListener('click', (event) => {
    const id = idOf((event.target as Element).closest('[role="option"]') as Element)
    const click = event as MouseEvent
    if (click.metaKey) chosen = chosen.includes(id) ? chosen.filter((item) => item !== id) : [...chosen, id]
    else chosen = chosen.length === 1 && chosen[0] === id ? [] : [id]
    refresh()
  })
  renderPaginator()
  renderTiles()
  return state
}

describe('fillSelected over several pages', () => {
  const OPTIONS: FillOptions = { category: 'People', contentType: 'photo', generativeAi: false, fictional: false, save: false, jobId: 'job-1' }
  const PAGES = [['11', '12'], ['21', '22'], ['31', '32']]
  const savedGroups: string[][] = []
  let portal: PagedPortal

  beforeEach(() => {
    document.body.innerHTML = FIXTURE
    names = { '11': 'a.jpg', '12': 'b.jpg', '21': 'c.jpg', '22': 'd.jpg', '31': 'e.jpg', '32': 'f.jpg' }
    savedGroups.length = 0
    const category = document.querySelector<HTMLSelectElement>('select[name="category"]')
    const save = document.querySelector<HTMLButtonElement>('button[data-t="save-work"]')
    category?.addEventListener('change', () => {
      const button = document.querySelector('button[data-t="content-tagger-category-select"]')
      if (button) button.textContent = category.selectedOptions[0]?.text ?? ''
      // like the portal: a changed value enables Save work, a click on it saves and disables it again
      if (save) save.disabled = false
    })
    save?.addEventListener('click', () => {
      const text = document.querySelector('[data-t="asset-sidebar-footer-file-ids"]')?.textContent ?? ''
      savedGroups.push(text.replace(/^.*Original name\(s\):\s*/, '').split(', '))
      save.disabled = true
    })
  })

  const run = (files: string[], extra: Partial<FillOptions> = {}, skipped: string[] = [], steps: string[] = []) =>
    fillSelected(document, { ...OPTIONS, files, ...extra }, steps, FAST, new Map(), {}, skipped)

  it('finds a file on page 2 and on the last page, filling each page on its own', async () => {
    portal = wirePagedPortal(PAGES)
    const steps: string[] = []
    await run(['c.jpg', 'f.jpg'], { save: true }, [], steps)
    expect(portal.visited).toEqual([2, 3])
    expect(savedGroups).toEqual([['c.jpg'], ['f.jpg']])
    expect(steps).toContain('страница портала 2: найдено файлов 1')
    expect(steps).toContain('страница портала 3: найдено файлов 1')
  })

  it('does not leave page 1 when everything is on it', async () => {
    portal = wirePagedPortal(PAGES)
    await run(['a.jpg', 'b.jpg'], { save: true })
    expect(portal.visited).toEqual([])
    expect(savedGroups).toEqual([['a.jpg', 'b.jpg']])
  })

  it('walks with Next when the list shows only the current page number', async () => {
    portal = wirePagedPortal(PAGES, 10, false)
    await run(['e.jpg'])
    expect(portal.visited).toEqual([2, 3])
  })

  it('starts from page 1 even when the portal is on a later page', async () => {
    portal = wirePagedPortal(PAGES)
    const next = Array.from(document.querySelectorAll<HTMLElement>('[data-t="core-pagination"] a')).find((item) => item.textContent === 'Next')
    next?.click()
    await new Promise((done) => setTimeout(done, 40))
    portal.visited.length = 0
    await run(['a.jpg'])
    expect(portal.visited).toEqual([1])
    expect(savedGroups).toEqual([])
  })

  it('goes back to page 1 with Prev when the list does not show the number 1', async () => {
    portal = wirePagedPortal(PAGES, 10, false)
    const click = (text: string) =>
      Array.from(document.querySelectorAll<HTMLElement>('[data-t="core-pagination"] a')).find((item) => item.textContent === text)?.click()
    click('Next')
    await new Promise((done) => setTimeout(done, 40))
    click('Next')
    await new Promise((done) => setTimeout(done, 40))
    portal.visited.length = 0
    await run(['a.jpg'])
    expect(portal.visited).toEqual([2, 1])
  })

  it('names the files found on no page and how many pages were looked at', async () => {
    portal = wirePagedPortal(PAGES)
    await expect(run(['zzz.jpg'])).rejects.toThrow(/в портале нет файлов \(просмотрено страниц: 3\): zzz\.jpg/)
  })

  it('with skipMissing fills what it found on any page and reports the rest', async () => {
    portal = wirePagedPortal(PAGES)
    const skipped: string[] = []
    await run(['d.jpg', 'zzz.jpg'], { skipMissing: true, save: true }, skipped)
    expect(savedGroups).toEqual([['d.jpg']])
    expect(skipped).toEqual(['zzz.jpg'])
  })

  it('with skipMissing still fails when none is found on any page', async () => {
    portal = wirePagedPortal(PAGES)
    await expect(run(['zzz.jpg'], { skipMissing: true })).rejects.toThrow(/нет файлов/)
  })

  it('works with a single page and its paginator', async () => {
    portal = wirePagedPortal([['11', '12']])
    await run(['b.jpg'], { save: true })
    expect(savedGroups).toEqual([['b.jpg']])
    await expect(run(['zzz.jpg'])).rejects.toThrow(/просмотрено страниц: 1/)
  })

  it('stops between pages when cancelled', async () => {
    portal = wirePagedPortal(PAGES)
    const cancel = { cancelled: false }
    const options = { ...OPTIONS, files: ['c.jpg', 'f.jpg'], save: true }
    const job = fillSelected(document, options, [], { ...FAST, cancel }, new Map(), {}, [])
    document.querySelector('button[data-t="save-work"]')?.addEventListener('click', () => (cancel.cancelled = true))
    await expect(job).rejects.toThrow('отменено')
    expect(savedGroups).toEqual([['c.jpg']])
    expect(portal.visited).toEqual([2])
  })

  it('fails readably when the next page never shows other tiles', async () => {
    portal = wirePagedPortal(PAGES, 10_000)
    await expect(run(['f.jpg'])).rejects.toThrow('портал не показал другую страницу')
  })
})
