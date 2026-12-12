// Fills the side panel for the CURRENT selection of the uploads page: category, the two AI checkboxes, «No» to
// «Recognizable people or property?» when asked and, on request, Save work. It never clicks Submit or anything that deletes; those elements are not reachable
// from here (locate.ts hands out no handle to them).
import { goToFirstPage, goToNextPage, type PageTiming } from './pages'
import { FILES_MISSING_TEXT, findOnPage, selectIds, type ModifierMemory, type NameCache } from './select'
import { sleep, throwIfCancelled, waitFor, type CancelFlag } from './wait'
import {
  footerFileIds,
  locatePaginator,
  locatePortal,
  preflightPanel,
  preflightPage,
  type CategoryControl,
  type ContentType,
  type ContentTypeControl,
} from './locate'

export interface FillOptions {
  readonly category: string
  /** The portal's File type; set before the category, as the category list may depend on it. */
  readonly contentType: ContentType
  readonly generativeAi: boolean
  readonly fictional: boolean
  readonly save: boolean
  /** Portal file names to select first; absent means the current selection is used. */
  readonly files?: readonly string[]
  /** With `files`: select the ones found and skip the rest (reported); fail only when none is found. */
  readonly skipMissing?: boolean
  /** Unique per group run; the page echoes it in its state so Rust knows whose state it reads. */
  readonly jobId: string
}

export interface Timing {
  /** How long a control may take to appear or show the new value. */
  readonly settleMs: number
  /** How long the fictional checkbox may take to appear after generative AI is ticked. */
  readonly fictionalMs: number
  readonly pollMs: number
  /** The panel must show the same values for this long before it counts as settled. */
  readonly stableMs: number
  /** How long the panel may take to show the selected files and settle, or Save work to finish. */
  readonly panelMs: number
  /** Stops the job at its next step or poll with the error «отменено». */
  readonly cancel?: CancelFlag
}

export const DEFAULT_TIMING: Timing = { settleMs: 1500, fictionalMs: 5000, pollMs: 50, stableMs: 600, panelMs: 10000 }

const OPTION_LIST = '[role="listbox"]:not([data-t="assets-content-grid"]) [role="option"]'

function selectCategory(doc: Document): CategoryControl {
  const category = locatePortal(doc).category
  if (!category) throw new Error('нет выбора категории')
  return category
}

function selectContentType(doc: Document): ContentTypeControl {
  const control = locatePortal(doc).contentType
  if (!control) throw new Error('нет выбора типа файла')
  return control
}

const label = (control: CategoryControl): string => control.button.textContent?.trim() ?? ''

function setSelectValue(select: HTMLSelectElement, value: string): void {
  // React tracks the value itself, so the native setter is used, then the events it listens to.
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
  if (!setter) throw new Error('нет нативного setter у select')
  setter.call(select, value)
  select.dispatchEvent(new Event('input', { bubbles: true }))
  select.dispatchEvent(new Event('change', { bubbles: true }))
}

function categoryTaken(control: CategoryControl, name: string, value: string): boolean {
  return control.select.value === value && label(control) === name
}

async function chooseByButton(doc: Document, button: HTMLButtonElement, name: string, what: string, timing: Timing): Promise<void> {
  button.click()
  const option = await waitFor(
    () => Array.from(doc.querySelectorAll<HTMLElement>(OPTION_LIST)).find((item) => item.textContent?.trim() === name),
    timing.settleMs,
    timing.pollMs,
    timing.cancel,
  )
  if (!option) throw new Error(`в списке ${what} нет «${name}»`)
  option.click()
}

async function setContentType(doc: Document, type: ContentType, timing: Timing, steps: string[]): Promise<void> {
  throwIfCancelled(timing.cancel)
  const control = selectContentType(doc)
  const wanted = CONTENT_TYPE_NAME[type]
  if (control.button) {
    // custom dropdown like the category one: open the list and click the option by its text
    if (!control.matches(type)) await chooseByButton(doc, control.button, wanted, 'типов файла', timing)
  } else if (control.select) {
    const value = control.valueFor(type)
    if (value === null) throw new Error(`типа файла «${wanted}» нет в списке портала`)
    if (control.select.value !== value) setSelectValue(control.select, value)
  }
  const taken = () => locatePortal(doc).contentType?.matches(type) === true
  if (!(await waitFor(taken, timing.settleMs, timing.pollMs, timing.cancel))) {
    throw new Error(`тип файла не установился: в портале «${locatePortal(doc).contentType?.currentLabel() ?? 'нет выбора'}»`)
  }
  steps.push(`тип файла: ${control.currentLabel()}`)
}

async function setCategory(doc: Document, name: string, timing: Timing, steps: string[]): Promise<void> {
  throwIfCancelled(timing.cancel)
  // after a type change the portal may still be reloading the category list
  const value = await waitFor(() => locatePortal(doc).category?.valueFor(name), timing.settleMs, timing.pollMs, timing.cancel)
  if (value === null) throw new Error(`категории «${name}» нет в списке портала`)
  const control = selectCategory(doc)
  const taken = () => {
    const now = locatePortal(doc).category
    return now !== null && categoryTaken(now, name, value)
  }
  setSelectValue(control.select, value)
  if (!(await waitFor(taken, timing.settleMs, timing.pollMs, timing.cancel))) {
    steps.push('select не принял значение, выбираю через список')
    await chooseByButton(doc, selectCategory(doc).button, name, 'категорий', timing)
    if (!(await waitFor(taken, timing.settleMs, timing.pollMs, timing.cancel))) {
      const now = selectCategory(doc)
      throw new Error(`категория не установилась: select=${now.select.value}, кнопка «${label(now)}»`)
    }
  }
  steps.push(`категория: ${name}`)
}

async function setChecked(
  box: () => HTMLInputElement | null,
  wanted: boolean,
  what: string,
  timing: Timing,
  steps: string[],
): Promise<void> {
  throwIfCancelled(timing.cancel)
  const current = box()
  if (!current) throw new Error(`нет флажка «${what}»`)
  if (current.checked === wanted) {
    steps.push(`${what}: ${wanted ? 'уже отмечено' : 'уже снято'}`)
    return
  }
  current.click()
  if (!(await waitFor(() => box()?.checked === wanted, timing.settleMs, timing.pollMs, timing.cancel))) {
    throw new Error(`флажок «${what}» не ${wanted ? 'отметился' : 'снялся'}`)
  }
  steps.push(`${what}: ${wanted ? 'отмечено' : 'снято'}`)
}

interface PanelState {
  readonly contentTypeLabel: string
  readonly categoryValue: string
  readonly categoryLabel: string
  readonly ai: boolean | null
  readonly fictional: boolean | null
  /** Whether «No» is chosen for the releases question; null when the portal does not ask it. */
  readonly noReleases: boolean | null
  readonly saveDisabled: boolean | null
  readonly ids: string
}

function panelState(doc: Document): PanelState {
  const found = locatePortal(doc)
  return {
    contentTypeLabel: found.contentType?.currentLabel() ?? '',
    categoryValue: found.category?.select.value ?? '',
    categoryLabel: found.category ? label(found.category) : '',
    ai: found.generativeAi?.checked ?? null,
    fictional: found.fictional?.checked ?? null,
    noReleases: found.noReleases?.checked ?? null,
    saveDisabled: found.saveWork?.disabled ?? null,
    ids: [...(footerFileIds(doc) ?? [])].sort().join(','),
  }
}

/**
 * Waits until the footer lists exactly the wanted files and the panel's values stop changing: right after a
 * selection the portal may still re-fill the panel from the server, which would overwrite what we set.
 */
async function waitSettled(doc: Document, wantedIds: readonly string[] | null, timing: Timing): Promise<void> {
  const wanted = wantedIds === null ? null : [...wantedIds].sort().join(',')
  const deadline = Date.now() + timing.panelMs
  let last = ''
  let since = Date.now()
  let confirmed = false
  let graced = false
  for (;;) {
    throwIfCancelled(timing.cancel)
    const state = panelState(doc)
    const now = JSON.stringify(state)
    if (now !== last) {
      last = now
      since = Date.now()
    }
    const idsMatch = wanted === null || state.ids === wanted
    const stable = idsMatch && Date.now() - since >= timing.stableMs
    if (stable && confirmed) return
    if (stable) {
      // time may have passed in a stall with the page's updates still queued: look again after they ran
      confirmed = true
      await sleep(0)
      continue
    }
    confirmed = false
    if (Date.now() >= deadline && !graced) {
      // the deadline may have been used up by a stall: one more look after the queued updates ran
      graced = true
      await sleep(0)
      continue
    }
    if (Date.now() >= deadline) {
      throw new Error(
        idsMatch
          ? 'панель портала не успокоилась: значения продолжают меняться'
          : `панель портала показывает другие файлы: «${state.ids}», ожидались «${wanted}»`,
      )
    }
    await sleep(timing.pollMs)
  }
}

const CONTENT_TYPE_NAME: Readonly<Record<ContentType, string>> = { photo: 'Photos', illustration: 'Illustrations' }

function describeState(type: string, category: string, ai: boolean, fictional: boolean, noReleases: boolean | null): string {
  const releases = noReleases === null ? '' : `, releases «No» ${noReleases ? 'да' : 'нет'}`
  return `тип файла «${type}», категория «${category}», AI ${ai ? 'да' : 'нет'}, fictional ${fictional ? 'да' : 'нет'}${releases}`
}

/** Null when the panel shows what was requested; otherwise "expected vs actual" for the error. */
function mismatch(doc: Document, options: FillOptions, categoryValue: string): string | null {
  const state = panelState(doc)
  const fictional = options.generativeAi && options.fictional
  const typeText = CONTENT_TYPE_NAME[options.contentType]
  const same =
    locatePortal(doc).contentType?.matches(options.contentType) === true &&
    state.categoryValue === categoryValue &&
    state.categoryLabel === options.category &&
    (state.ai ?? false) === options.generativeAi &&
    (state.fictional ?? false) === fictional &&
    state.noReleases !== false
  if (same) return null
  const expected = describeState(
    typeText,
    options.category,
    options.generativeAi,
    fictional,
    state.noReleases === null ? null : true,
  )
  const actual = describeState(
    state.contentTypeLabel,
    state.categoryLabel,
    state.ai ?? false,
    state.fictional ?? false,
    state.noReleases,
  )
  return `ожидалось: ${expected}; в портале: ${actual}`
}

async function apply(doc: Document, options: FillOptions, timing: Timing, steps: string[]): Promise<void> {
  await setContentType(doc, options.contentType, timing, steps)
  await setCategory(doc, options.category, timing, steps)
  await setChecked(() => locatePortal(doc).generativeAi, options.generativeAi, 'Created using generative AI', timing, steps)
  if (options.generativeAi && options.fictional) {
    const appeared = await waitFor(() => locatePortal(doc).fictional, timing.fictionalMs, timing.pollMs, timing.cancel)
    if (!appeared) throw new Error('флажок «People and Property are fictional» не появился')
    await setChecked(() => locatePortal(doc).fictional, true, 'People and Property are fictional', timing, steps)
  } else if (locatePortal(doc).fictional?.checked) {
    await setChecked(() => locatePortal(doc).fictional, false, 'People and Property are fictional', timing, steps)
  }
  // after the AI ticks, as the question may come and go with them; one that shows up late fails the read-back
  if (locatePortal(doc).noReleases) {
    await setChecked(() => locatePortal(doc).noReleases, true, 'Recognizable people or property: No', timing, steps)
  }
}

/** Reads the panel back after it settles and compares it with the request; the caller decides what to do. */
async function readBack(doc: Document, options: FillOptions, ids: readonly string[], timing: Timing): Promise<string | null> {
  await waitSettled(doc, ids, timing)
  const value = selectCategory(doc).valueFor(options.category)
  return value === null ? `категории «${options.category}» нет в списке портала` : mismatch(doc, options, value)
}

/**
 * After Save work the portal may change the selection itself (for instance keep only the first file), so the
 * footer need not list all wanted files. Values are compared only while it shows a non-empty subset of them.
 */
async function recheckAfterSave(
  doc: Document,
  options: FillOptions,
  ids: readonly string[],
  timing: Timing,
  steps: string[],
): Promise<void> {
  await waitSettled(doc, null, timing)
  const shown = footerFileIds(doc) ?? []
  if (shown.length === 0 || !shown.every((id) => ids.includes(id))) {
    steps.push('после Save work выбор изменился, значения не перепроверены')
    return
  }
  const value = selectCategory(doc).valueFor(options.category)
  const wrong = value === null ? `категории «${options.category}» нет в списке портала` : mismatch(doc, options, value)
  if (wrong !== null) throw new Error(`после Save work портал показывает другое. ${wrong}`)
  if (shown.length < ids.length) steps.push('после Save work в панели осталась часть файлов, значения проверены')
}

/** Fills the panel for the files `ids` selected on the current page; with `options.save` also saves them. */
async function fillIds(doc: Document, options: FillOptions, ids: readonly string[], steps: string[], timing: Timing): Promise<void> {
  if (ids.length === 0) throw new Error('в портале не выбран ни один файл')
  await waitSettled(doc, ids, timing)
  const panel = preflightPanel(doc)
  if (!panel.ok) throw new Error(`нет элементов панели: ${panel.missing.join(', ')}`)

  await apply(doc, options, timing, steps)
  let wrong = await readBack(doc, options, ids, timing)
  if (wrong !== null) {
    steps.push(`проверка не прошла (${wrong}), заполняю ещё раз`)
    await waitSettled(doc, ids, timing)
    await apply(doc, options, timing, steps)
    wrong = await readBack(doc, options, ids, timing)
    if (wrong !== null) throw new Error(`портал не принял значения. ${wrong}`)
  }
  steps.push('значения проверены после заполнения')

  if (options.save) {
    throwIfCancelled(timing.cancel)
    const save = locatePortal(doc).saveWork
    if (!save || save.disabled) {
      steps.push('Save work недоступна, не нажата')
      return
    }
    // a cancelled job must never save
    throwIfCancelled(timing.cancel)
    save.click()
    // a vanished button counts as finished: the portal may clear the selection or hide the panel after saving
    const finished = (): true | null => {
      const button = locatePortal(doc).saveWork
      return !button || button.disabled ? true : null
    }
    if (!(await waitFor(finished, timing.panelMs, timing.pollMs, timing.cancel))) {
      throw new Error('Save work не завершилась: кнопка осталась активной')
    }
    steps.push('Save work нажата, сохранено')
    await recheckAfterSave(doc, options, ids, timing, steps)
  }
}

/**
 * Fills the named files wherever they are in the paginated list. The search starts on page 1 and goes on with
 * `Next` until every file is found or the last page is done. A selection may not survive a page change, so the
 * files of each page are selected, filled and saved before the next page is opened. Ends on the last page visited.
 */
async function fillAcrossPages(
  doc: Document,
  options: FillOptions & { readonly files: readonly string[] },
  steps: string[],
  timing: Timing,
  cache: NameCache,
  modifiers: ModifierMemory,
  skipped: string[],
): Promise<void> {
  const selectTiming = { settleMs: timing.settleMs, pollMs: timing.pollMs, cancel: timing.cancel }
  const pageTiming: PageTiming = { pageMs: timing.panelMs, pollMs: timing.pollMs, stableMs: timing.stableMs, cancel: timing.cancel }
  const paged = locatePaginator(doc) !== null
  let remaining = [...options.files]
  let filled = 0
  let pages = 0
  await goToFirstPage(doc, pageTiming)
  for (;;) {
    pages++
    const { idsByName, ambiguous } = await findOnPage(doc, remaining, steps, selectTiming, cache)
    if (ambiguous.size > 0) throw new Error(`на странице портала несколько файлов с именем: ${[...ambiguous].join(', ')}`)
    if (idsByName.size > 0) {
      const ids = [...new Set(idsByName.values())]
      if (paged) steps.push(`страница портала ${pages}: найдено файлов ${idsByName.size}`)
      await selectIds(doc, ids, steps, selectTiming, modifiers)
      await fillIds(doc, options, ids, steps, timing)
      filled += idsByName.size
      remaining = remaining.filter((name) => !idsByName.has(name))
    }
    if (remaining.length === 0 || !(await goToNextPage(doc, pageTiming))) break
  }
  if (remaining.length === 0) return
  // with nothing found at all it stays an error, so the caller reloads the page and looks again
  if (!options.skipMissing || filled === 0) {
    const where = paged ? `просмотрено страниц: ${pages}` : 'ищу только на текущей странице'
    throw new Error(`${FILES_MISSING_TEXT} (${where}): ${remaining.join(', ')}`)
  }
  skipped.push(...remaining)
  steps.push(`пропущено ${skipped.length}: нет в портале`)
}

/**
 * Runs the whole job; resolves when done and rejects with a readable Error. `steps` is appended as it goes.
 * `skipped` receives the names left out when `skipMissing` is set.
 * `cache` keeps the names learned while selecting files, so a later group does not probe again.
 */
export async function fillSelected(
  doc: Document,
  options: FillOptions,
  steps: string[],
  timing: Timing = DEFAULT_TIMING,
  cache: NameCache = new Map(),
  modifiers: ModifierMemory = {},
  skipped: string[] = [],
): Promise<void> {
  throwIfCancelled(timing.cancel)
  const page = preflightPage(doc)
  if (!page.ok) throw new Error(`не та страница портала, не найдено: ${page.missing.join(', ')}`)
  const files = options.files
  if (files) {
    await fillAcrossPages(doc, { ...options, files }, steps, timing, cache, modifiers, skipped)
    return
  }
  const ids = locatePortal(doc)
    .tiles.filter((tile) => tile.selected)
    .map((tile) => tile.fileId)
  await fillIds(doc, options, ids, steps, timing)
}
