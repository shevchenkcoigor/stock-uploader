// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'

import { goToFirstPage, goToNextPage, type PageTiming } from './pages'

const TIMING: PageTiming = { pageMs: 600, pollMs: 5, stableMs: 40 }
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

const tile = (id: string) =>
  `<div role="option" aria-selected="false"><div><img alt="thumbnail" src="https://x.test/220_F_${id}_aaaaBBBBcccc.jpg"></div></div>`
const paginator = (page: number) =>
  '<form><ul class="the-paginator-list">' +
  (page > 1 ? '<li><a class="grey dove-text">Prev</a></li>' : '') +
  [1, 2].map((n) => `<li><a class="${n === page ? 'blue bleu-de-france-text' : 'grey dove-text'}">${n}</a></li>`).join('') +
  (page < 2 ? '<li><a class="grey dove-text">Next</a></li>' : '') +
  '</ul></form>'

const grid = () => document.querySelector('[data-t="assets-content-grid"]') as HTMLElement
const pagination = () => document.querySelector('[data-t="core-pagination"]') as HTMLElement
const tileIds = () => Array.from(grid().querySelectorAll('img')).map((img) => /_F_(\d+)_/.exec(img.getAttribute('src') ?? '')?.[1])

/** Two pages of two tiles. After a click the tiles come in two chunks and the paginator is updated last. */
function wire(): { renders: () => number } {
  const pages = [['1', '2'], ['3', '4']]
  let renders = 0
  const open = (page: number) => {
    grid().innerHTML = ''
    setTimeout(() => {
      grid().innerHTML = tile(pages[page - 1][0])
      renders++
    }, 10)
    setTimeout(() => {
      grid().innerHTML += tile(pages[page - 1][1])
      renders++
    }, 30)
    setTimeout(() => (pagination().innerHTML = paginator(page)), 50)
  }
  pagination().addEventListener('click', (event) => {
    const text = (event.target as Element).closest('a')?.textContent?.trim()
    if (text === 'Next') open(2)
    else if (text === 'Prev' || text === '1') open(1)
  })
  grid().innerHTML = tile('1') + tile('2')
  pagination().innerHTML = paginator(1)
  return { renders: () => renders }
}

describe('page navigation', () => {
  beforeEach(() => {
    document.body.innerHTML = '<div data-t="assets-content-grid" role="listbox"></div><div data-t="core-pagination"></div>'
  })

  it('reads the new page only after its tiles and paginator have stopped changing', async () => {
    const portal = wire()
    expect(await goToNextPage(document, TIMING)).toBe(true)
    expect(portal.renders()).toBe(2)
    expect(tileIds()).toEqual(['3', '4'])
    expect(pagination().querySelector('a.blue')?.textContent).toBe('2')
  })

  it('has no next page on the last one, and goes back to page 1', async () => {
    wire()
    await goToNextPage(document, TIMING)
    expect(await goToNextPage(document, TIMING)).toBe(false)
    await goToFirstPage(document, TIMING)
    expect(tileIds()).toEqual(['1', '2'])
    await sleep(0)
  })

  it('fails when the other page never appears', async () => {
    grid().innerHTML = tile('1')
    pagination().innerHTML = paginator(1)
    await expect(goToNextPage(document, { ...TIMING, pageMs: 80 })).rejects.toThrow('портал не показал другую страницу')
  })
})
