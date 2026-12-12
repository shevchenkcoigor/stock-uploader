// Finds the portal's controls by role, label text and data-t attributes, never by styling classes.
// Selectors and expected UI texts (English portal) live here only, so a portal change is a one-file fix.
// Nothing here changes the page.

export interface Tile {
  readonly element: HTMLElement
  readonly fileId: string
  readonly selected: boolean
}

export interface CategoryControl {
  /** Hidden native select behind the visible button. */
  readonly select: HTMLSelectElement
  readonly button: HTMLButtonElement
  /** Portal value of the current choice. The `selected` attributes are stale, so only `select.value` counts. */
  currentValue: () => string | null
  valueFor: (name: string) => string | null
}

/** Our name of the portal's File type; the Rust side sends exactly these. */
export type ContentType = 'photo' | 'illustration'

export interface ContentTypeControl {
  /**
   * The real portal shows File type as a custom dropdown: a button with the current value that opens a list.
   * Then `button` is set and `select` is null. Otherwise (the old fixture) it is a plain native select.
   */
  readonly button: HTMLButtonElement | null
  readonly select: HTMLSelectElement | null
  /** Portal option value for our type, found by the option's text; null for a dropdown or a missing option. */
  valueFor: (type: ContentType) => string | null
  /** Visible text of the current choice (button text or chosen option), for messages. */
  currentLabel: () => string
  /** True when the control shows our type. */
  matches: (type: ContentType) => boolean
}

/** The side panel footer: which portal files the panel describes and what they were uploaded as. */
export interface FileIds {
  readonly ids: readonly string[]
  /** Same length and, presumably, same order as `ids`. */
  readonly originalNames: readonly string[]
  /**
   * True for several files: the comma-separated lists and their matching order are a guess that was
   * never checked against the real portal. Do not pair ids with names on this without verifying.
   */
  readonly unverifiedList: boolean
}

export interface PortalElements {
  /** Tiles of the current page only (up to 100). */
  readonly tiles: readonly Tile[]
  readonly pagination: HTMLElement | null
  readonly selectAll: HTMLInputElement | null
  readonly sidePanel: HTMLElement | null
  readonly category: CategoryControl | null
  readonly contentType: ContentTypeControl | null
  readonly generativeAi: HTMLInputElement | null
  /** "People and Property are fictional"; null unless `generativeAi` is checked. */
  readonly fictional: HTMLInputElement | null
  /** The «No» answer of «Recognizable people or property?»; null when the portal does not ask. «Yes» is not handled. */
  readonly noReleases: HTMLInputElement | null
  /** Disabled while nothing changed. */
  readonly saveWork: HTMLButtonElement | null
  readonly fileIds: FileIds | null
  /** Detection only. The button itself is not handed out: submitting for review stays manual. */
  readonly hasSubmit: boolean
}

export interface PreflightResult {
  readonly ok: boolean
  readonly missing: readonly string[]
}

const SELECTORS = {
  tiles: '[data-t="assets-content-grid"] [role="option"]',
  thumbnail: 'img[alt="thumbnail"]',
  pagination: '[data-t="core-pagination"]',
  // the controls are `<a>` without href (the portal handles the click); only the current page has these classes
  paginationLinks: '[data-t="core-pagination"] ul.the-paginator-list a',
  currentPage: 'a.blue.bleu-de-france-text',
  label: 'label',
  checkbox: 'input[type="checkbox"]',
  sidePanel: '[data-t="content-side-panel"]',
  contentTypeSelect: '[data-t="content-side-panel"] select[name="contentType"]',
  categorySelect: '[data-t="content-tagger-category-wrapper"] select[name="category"]',
  categoryButton: '[data-t="content-tagger-category-wrapper"] button[data-t="content-tagger-category-select"]',
  generativeAi: 'input#content-tagger-generative-ai-checkbox',
  fictional:
    '[data-t="content-tagger-generative-ai-property-release"] input#content-tagger-generative-ai-property-release-checkbox',
  noReleases: '[data-t="content-tagger-releases-area"] input[type="radio"][data-t="has-release-no"]',
  saveWork: 'button[data-t="save-work"]',
  fileIds: '[data-t="asset-sidebar-footer-file-ids"]',
  submit: 'button[data-t="submit-moderation-button"]',
} as const

/**
 * Option texts of the File type select (English portal). Options are found by text, not by value: the values
 * (`1`, `2` in the fixture) were never checked against the real portal.
 */
const CONTENT_TYPE_TEXT: Readonly<Record<ContentType, string>> = { photo: 'Photos', illustration: 'Illustrations' }

const NEXT_PAGE_TEXT = 'Next'
const PREV_PAGE_TEXT = 'Prev'
const PAGE_NUMBER = /^\d+$/

const SELECT_ALL_TEXT = 'Select All'
/** Thumbnail file names look like `220_F_<file id>_<hash>.jpg`. */
const THUMBNAIL_ID = /\/\d+_F_(\d+)_[^/?]+\.jpg(?:\?|$)/
const FILE_IDS_TEXT = /^File ID\(s\):\s*(\d+(?:\s*,\s*\d+)*)\s*-\s*Original name\(s\):\s*(.+)$/

const FOOTER_IDS_TEXT = /^File ID\(s\):\s*(\d+(?:\s*,\s*\d+)*)/

function tileOf(element: HTMLElement): Tile | null {
  const src = element.querySelector(SELECTORS.thumbnail)?.getAttribute('src') ?? ''
  const fileId = THUMBNAIL_ID.exec(src)?.[1]
  if (fileId === undefined) return null
  return { element, fileId, selected: element.getAttribute('aria-selected') === 'true' }
}

function selectAllOf(doc: Document): HTMLInputElement | null {
  const label = Array.from(doc.querySelectorAll(SELECTORS.label)).find(
    (item) => item.textContent?.trim() === SELECT_ALL_TEXT,
  )
  return label?.querySelector<HTMLInputElement>(SELECTORS.checkbox) ?? null
}

function categoryOf(doc: Document): CategoryControl | null {
  const select = doc.querySelector<HTMLSelectElement>(SELECTORS.categorySelect)
  const button = doc.querySelector<HTMLButtonElement>(SELECTORS.categoryButton)
  if (!select || !button) return null
  return {
    select,
    button,
    currentValue: () => select.value || null,
    valueFor: (name) => {
      const option = Array.from(select.options).find((item) => item.text.trim() === name)
      return option?.value || null
    },
  }
}

const CONTENT_TYPE_TEXTS: readonly string[] = Object.values(CONTENT_TYPE_TEXT)

/**
 * The File type dropdown button: its data-t was not captured from the real portal, so it is the button in the
 * side panel (outside the category wrapper) whose text is one of the two type names.
 */
function contentTypeButtonOf(doc: Document): HTMLButtonElement | null {
  const panel = doc.querySelector(SELECTORS.sidePanel)
  const buttons = Array.from(panel?.querySelectorAll<HTMLButtonElement>('button') ?? [])
  return (
    buttons.find(
      (button) =>
        CONTENT_TYPE_TEXTS.includes(button.textContent?.trim() ?? '') &&
        button.closest('[data-t="content-tagger-category-wrapper"]') === null,
    ) ?? null
  )
}

function contentTypeOf(doc: Document): ContentTypeControl | null {
  const button = contentTypeButtonOf(doc)
  if (button) {
    const currentLabel = () => button.textContent?.trim() ?? ''
    return {
      button,
      select: null,
      valueFor: () => null,
      currentLabel,
      matches: (type) => currentLabel() === CONTENT_TYPE_TEXT[type],
    }
  }
  const select = doc.querySelector<HTMLSelectElement>(SELECTORS.contentTypeSelect)
  if (!select) return null
  const valueFor = (type: ContentType): string | null => {
    const option = Array.from(select.options).find((item) => item.text.trim() === CONTENT_TYPE_TEXT[type])
    return option ? option.value : null
  }
  return {
    button: null,
    select,
    valueFor,
    currentLabel: () => select.selectedOptions[0]?.text.trim() ?? '',
    matches: (type) => {
      const value = valueFor(type)
      return value !== null && select.value === value
    },
  }
}

// Returns null when the text does not parse or ids and names cannot be paired one to one.
function fileIdsOf(doc: Document): FileIds | null {
  const text = doc.querySelector(SELECTORS.fileIds)?.textContent?.trim() ?? ''
  const match = FILE_IDS_TEXT.exec(text)
  if (!match) return null
  const ids = match[1].split(',').map((id) => id.trim())
  // A single name is taken whole, as a file name may contain a comma.
  if (ids.length === 1) return { ids, originalNames: [match[2]], unverifiedList: false }
  const originalNames = match[2].split(',').map((name) => name.trim())
  if (originalNames.length !== ids.length || originalNames.includes('')) return null
  return { ids, originalNames, unverifiedList: true }
}

/**
 * File ids the side panel footer lists, whatever the names look like; null when the footer shows none.
 * Only the ids are read, so this works for several files without pairing them with names.
 */
export function footerFileIds(doc: Document): string[] | null {
  const text = doc.querySelector(SELECTORS.fileIds)?.textContent?.trim() ?? ''
  const match = FOOTER_IDS_TEXT.exec(text)
  return match ? match[1].split(',').map((id) => id.trim()) : null
}

/**
 * The paginator of the uploads page. `Prev` is absent on the first page and `Next` on the last, so a missing
 * link means there is no such page. Not every page number is always listed, hence `next` rather than numbers.
 */
export interface Paginator {
  /** Number of the current page; null when the list marks none. */
  readonly current: number | null
  readonly next: HTMLElement | null
  readonly prev: HTMLElement | null
  /** The link of page `page`, when the list shows it. */
  pageLink: (page: number) => HTMLElement | null
}

/** Null when the page has no paginator at all: then the files are on a single page. */
export function locatePaginator(doc: Document): Paginator | null {
  const links = Array.from(doc.querySelectorAll<HTMLElement>(SELECTORS.paginationLinks))
  if (links.length === 0) return null
  const textOf = (link: HTMLElement): string => link.textContent?.trim() ?? ''
  const byText = (text: string): HTMLElement | null => links.find((link) => textOf(link) === text) ?? null
  const currentText = links.find((link) => link.matches(SELECTORS.currentPage))?.textContent?.trim() ?? ''
  return {
    current: PAGE_NUMBER.test(currentText) ? Number(currentText) : null,
    next: byText(NEXT_PAGE_TEXT),
    prev: byText(PREV_PAGE_TEXT),
    pageLink: (page) => byText(String(page)),
  }
}

export function locatePortal(doc: Document): PortalElements {
  const tiles = Array.from(doc.querySelectorAll<HTMLElement>(SELECTORS.tiles))
    .map(tileOf)
    .filter((tile) => tile !== null)
  const generativeAi = doc.querySelector<HTMLInputElement>(SELECTORS.generativeAi)
  return {
    tiles,
    pagination: doc.querySelector<HTMLElement>(SELECTORS.pagination),
    selectAll: selectAllOf(doc),
    sidePanel: doc.querySelector<HTMLElement>(SELECTORS.sidePanel),
    category: categoryOf(doc),
    contentType: contentTypeOf(doc),
    generativeAi,
    fictional: generativeAi?.checked ? doc.querySelector<HTMLInputElement>(SELECTORS.fictional) : null,
    noReleases: doc.querySelector<HTMLInputElement>(SELECTORS.noReleases),
    saveWork: doc.querySelector<HTMLButtonElement>(SELECTORS.saveWork),
    fileIds: fileIdsOf(doc),
    hasSubmit: doc.querySelector(SELECTORS.submit) !== null,
  }
}

function preflightResult(present: Readonly<Record<string, boolean>>): PreflightResult {
  const missing = Object.keys(present).filter((name) => !present[name])
  return { ok: missing.length === 0, missing }
}

/** What the uploads page must have before any tile is selected. */
export function preflightPage(doc: Document): PreflightResult {
  const found = locatePortal(doc)
  return preflightResult({
    tiles: found.tiles.length > 0,
    selectAll: found.selectAll !== null,
  })
}

/**
 * What the side panel must have once a tile is selected. The fictional checkbox is required only
 * while the generative AI one is checked, so run this again after checking it.
 */
export function preflightPanel(doc: Document): PreflightResult {
  const found = locatePortal(doc)
  return preflightResult({
    sidePanel: found.sidePanel !== null,
    contentType: found.contentType !== null,
    category: found.category !== null,
    generativeAi: found.generativeAi !== null,
    fictional: !found.generativeAi?.checked || found.fictional !== null,
    saveWork: found.saveWork !== null,
    fileIds: found.fileIds !== null,
  })
}
