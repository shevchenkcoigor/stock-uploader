// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'

import FIXTURE from './__fixtures__/uploads-page.html?raw'
import { fillSelected, type FillOptions, type Timing } from './fill'
import { selectFiles, type ModifierMemory } from './select'

const FAST: Timing = { settleMs: 60, fictionalMs: 120, pollMs: 5, stableMs: 30, panelMs: 400 }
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

describe('selectFiles', () => {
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

      it('names the files missing from the page and says only that page is searched', async () => {
        await expect(selectFiles(document, ['my photo (2).jpeg', 'gone.jpeg'], [], FAST)).rejects.toThrow(
          /только на ней.*gone\.jpeg/,
        )
      })

      it('with skipped given, selects the found files and reports the missing ones', async () => {
        const skipped: string[] = []
        const ids = await selectFiles(document, ['my photo (2).jpeg', 'gone.jpeg'], [], FAST, new Map(), {}, skipped)
        expect(ids).toEqual([IDS[1]])
        expect(skipped).toEqual(['gone.jpeg'])
        expect(selection()).toEqual([false, true])
      })

      it('with skipped given, still fails when none is found, naming them', async () => {
        const skipped: string[] = []
        await expect(selectFiles(document, ['gone.jpeg', 'also.jpeg'], [], FAST, new Map(), {}, skipped)).rejects.toThrow(
          /нет файлов.*gone\.jpeg, also\.jpeg/,
        )
        expect(skipped).toEqual([])
      })

      it('rejects a name shown by two tiles', async () => {
        names[IDS[1]] = 'sample_one.jpeg'
        await expect(selectFiles(document, ['sample_one.jpeg', 'x.jpeg'], [], FAST)).rejects.toThrow(/нет файлов/)
        await expect(selectFiles(document, ['sample_one.jpeg'], [], FAST)).resolves.toEqual([IDS[0]])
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
