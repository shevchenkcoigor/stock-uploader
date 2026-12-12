// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'

import FIXTURE from './__fixtures__/uploads-page.html?raw'
import { locatePaginator, locatePortal, preflightPage, preflightPanel } from './locate'

function element(selector: string): Element {
  const found = document.querySelector(selector)
  if (!found) throw new Error(`fixture has no ${selector}`)
  return found
}

function setFooter(text: string): void {
  element('[data-t="asset-sidebar-footer-file-ids"]').textContent = text
}

describe('portal locators', () => {
  beforeEach(() => {
    document.body.innerHTML = FIXTURE
  })

  it('reads each tile file id from the thumbnail file name, with its selection', () => {
    const { tiles } = locatePortal(document)
    expect(tiles.map((tile) => [tile.fileId, tile.selected])).toEqual([
      ['1000000001', true],
      ['1000000002', false],
    ])
  })

  it('finds Select All by its label text, and the pagination', () => {
    const { selectAll, pagination } = locatePortal(document)
    expect(selectAll?.type).toBe('checkbox')
    expect(pagination).not.toBeNull()
  })

  it('finds the category select, not the content type one', () => {
    const { category } = locatePortal(document)
    expect(category?.select.name).toBe('category')
    expect(category?.valueFor('People')).toBe('10683')
    expect(category?.valueFor('Nope')).toBeNull()
  })

  it('finds the File type select and maps our types to its options by their text', () => {
    const { contentType } = locatePortal(document)
    expect(contentType?.select?.name).toBe('contentType')
    expect(contentType?.valueFor('photo')).toBe('1')
    expect(contentType?.valueFor('illustration')).toBe('2')
    document.querySelectorAll('select[name="contentType"] option').forEach((option) => ((option as HTMLOptionElement).value = `v-${option.textContent}`))
    expect(locatePortal(document).contentType?.valueFor('illustration')).toBe('v-Illustrations')
  })

  it('finds a custom File type dropdown by its button text and prefers it over a select', () => {
    document.querySelector('select[name="contentType"]')?.remove()
    const button = document.createElement('button')
    button.textContent = 'Illustrations'
    element('[data-t="content-side-panel"]').prepend(button)
    const { contentType } = locatePortal(document)
    expect(contentType?.button).toBe(button)
    expect(contentType?.select).toBeNull()
    expect(contentType?.matches('illustration')).toBe(true)
    expect(contentType?.matches('photo')).toBe(false)
    expect(preflightPanel(document).ok).toBe(true)
  })

  it('does not mistake the category button for the File type button', () => {
    document.querySelector('select[name="contentType"]')?.remove()
    expect(locatePortal(document).contentType).toBeNull()
  })

  it('reads the current category from the select value, not the stale selected attribute', () => {
    const { category } = locatePortal(document)
    if (!category) throw new Error('no category control')
    category.select.value = '10683'
    expect(category.currentValue()).toBe('10683')
    category.select.value = ''
    expect(category.currentValue()).toBeNull()
  })

  it('finds both AI checkboxes while generative AI is checked', () => {
    const { generativeAi, fictional } = locatePortal(document)
    expect(generativeAi?.id).toBe('content-tagger-generative-ai-checkbox')
    expect(fictional?.id).toBe('content-tagger-generative-ai-property-release-checkbox')
  })

  it('ignores the fictional checkbox while generative AI is unchecked', () => {
    element('#content-tagger-generative-ai-checkbox').toggleAttribute('checked', false)
    expect(locatePortal(document).fictional).toBeNull()
  })

  it('finds the «No» answer of the releases question, and nothing when it is not asked', () => {
    expect(locatePortal(document).noReleases?.value).toBe('no')
    element('[data-t="content-tagger-releases-area"]').remove()
    expect(locatePortal(document).noReleases).toBeNull()
    expect(preflightPanel(document).ok).toBe(true)
  })

  it('finds the save button and only reports whether submit exists', () => {
    const found = locatePortal(document)
    expect(found.saveWork?.disabled).toBe(true)
    expect(found.hasSubmit).toBe(true)
  })

  it('parses one file id and its original name, keeping commas in the name', () => {
    expect(locatePortal(document).fileIds).toEqual({
      ids: ['1000000001'],
      originalNames: ['sample_one.jpeg'],
      unverifiedList: false,
    })
    setFooter('File ID(s): 1000000001 - Original name(s): one, two - three.jpeg')
    expect(locatePortal(document).fileIds?.originalNames).toEqual(['one, two - three.jpeg'])
  })

  // The format for several files is assumed, not taken from the real portal.
  it('marks lists for several files as unverified', () => {
    setFooter('File ID(s): 1000000001, 1000000002 - Original name(s): a.jpeg, b.jpeg')
    expect(locatePortal(document).fileIds).toEqual({
      ids: ['1000000001', '1000000002'],
      originalNames: ['a.jpeg', 'b.jpeg'],
      unverifiedList: true,
    })
  })

  it('gives no file ids when the text is unknown or names cannot be paired with ids', () => {
    setFooter('File ID(s): 1000000001, 1000000002 - Original name(s): a,b.jpeg, c.jpeg')
    expect(locatePortal(document).fileIds).toBeNull()
    setFooter('Something else')
    expect(locatePortal(document).fileIds).toBeNull()
  })

  it('passes both preflights on the known page', () => {
    expect(preflightPage(document)).toEqual({ ok: true, missing: [] })
    expect(preflightPanel(document)).toEqual({ ok: true, missing: [] })
  })

  it('passes the page preflight when no tile is selected and there is no panel', () => {
    element('[data-t="content-side-panel"]').remove()
    expect(preflightPage(document).ok).toBe(true)
    expect(preflightPanel(document).missing).toEqual([
      'sidePanel',
      'contentType',
      'category',
      'generativeAi',
      'saveWork',
      'fileIds',
    ])
  })

  it('requires the fictional checkbox only while generative AI is checked', () => {
    element('[data-t="content-tagger-generative-ai-property-release"]').remove()
    expect(preflightPanel(document).missing).toEqual(['fictional'])
    element('#content-tagger-generative-ai-checkbox').toggleAttribute('checked', false)
    expect(preflightPanel(document).ok).toBe(true)
  })

  it('lists missing page elements and does not throw', () => {
    document.body.innerHTML = '<div></div>'
    expect(preflightPage(document)).toEqual({ ok: false, missing: ['tiles', 'selectAll'] })
  })
})

describe('locatePaginator', () => {
  const list = (items: string): string => `<ul class="the-paginator-list"><li>Go to Page</li><li><input name="searchPage"></li><li>|</li>${items}</ul>`
  const link = (text: string, current = false): string =>
    `<li><a class="${current ? 'blue bleu-de-france-text' : 'grey dove-text'}">${text}</a></li>`
  const show = (items: string): void => {
    document.body.innerHTML = `<div data-t="core-pagination"><form>${list(items)}</form></div>`
  }

  it('is null without a paginator (a single page)', () => {
    document.body.innerHTML = FIXTURE
    expect(locatePaginator(document)).toBeNull()
    document.body.innerHTML = '<div data-t="core-pagination"></div>'
    expect(locatePaginator(document)).toBeNull()
  })

  it('first page: no Prev, has Next', () => {
    show(link('1', true) + link('2') + link('3') + link('Next'))
    const paginator = locatePaginator(document)
    expect(paginator?.current).toBe(1)
    expect(paginator?.prev).toBeNull()
    expect(paginator?.next?.textContent).toBe('Next')
  })

  it('middle page: both Prev and Next', () => {
    show(link('Prev') + link('1') + link('2', true) + link('3') + link('Next'))
    const paginator = locatePaginator(document)
    expect(paginator?.current).toBe(2)
    expect(paginator?.prev?.textContent).toBe('Prev')
    expect(paginator?.next).not.toBeNull()
  })

  it('last page: no Next', () => {
    show(link('Prev') + link('1') + link('2') + link('3', true))
    const paginator = locatePaginator(document)
    expect(paginator?.current).toBe(3)
    expect(paginator?.next).toBeNull()
  })

  it('finds a page link by its number, and none for a number that is not listed', () => {
    show(link('Prev') + link('1') + link('7', true) + link('8') + link('Next'))
    const paginator = locatePaginator(document)
    expect(paginator?.pageLink(1)?.textContent).toBe('1')
    expect(paginator?.pageLink(2)).toBeNull()
  })

  it('has no current page when the list marks none', () => {
    show(link('1') + link('Next'))
    expect(locatePaginator(document)?.current).toBeNull()
  })
})
