// Fills the side panel for the CURRENT selection of the uploads page: category, the two AI checkboxes and,
// on request, Save work. It never clicks Submit or anything that deletes; those elements are not reachable
// from here (locate.ts hands out no handle to them).
import { selectFiles } from './select'
import { locatePortal, preflightPanel, preflightPage, type CategoryControl } from './locate'

export interface FillOptions {
  readonly category: string
  readonly generativeAi: boolean
  readonly fictional: boolean
  readonly save: boolean
  /** Portal file names to select first; absent means the current selection is used. */
  readonly files?: readonly string[]
}

export interface Timing {
  /** How long a control may take to appear or show the new value. */
  readonly settleMs: number
  /** How long the fictional checkbox may take to appear after generative AI is ticked. */
  readonly fictionalMs: number
  readonly pollMs: number
}

export const DEFAULT_TIMING: Timing = { settleMs: 1500, fictionalMs: 5000, pollMs: 50 }

const OPTION_LIST = '[role="listbox"]:not([data-t="assets-content-grid"]) [role="option"]'

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor<T>(find: () => T | null | undefined | false, timeoutMs: number, pollMs: number): Promise<T | null> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const found = find()
    if (found) return found
    if (Date.now() >= deadline) return null
    await sleep(pollMs)
  }
}

function selectCategory(doc: Document): CategoryControl {
  const category = locatePortal(doc).category
  if (!category) throw new Error('нет выбора категории')
  return category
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

async function chooseByButton(doc: Document, control: CategoryControl, name: string): Promise<void> {
  control.button.click()
  const option = await waitFor(
    () => Array.from(doc.querySelectorAll<HTMLElement>(OPTION_LIST)).find((item) => item.textContent?.trim() === name),
    DEFAULT_TIMING.settleMs,
    DEFAULT_TIMING.pollMs,
  )
  if (!option) throw new Error(`в списке категорий нет «${name}»`)
  option.click()
}

async function setCategory(doc: Document, name: string, timing: Timing, steps: string[]): Promise<void> {
  const control = selectCategory(doc)
  const value = control.valueFor(name)
  if (value === null) throw new Error(`категории «${name}» нет в списке портала`)
  const taken = () => categoryTaken(selectCategory(doc), name, value)
  setSelectValue(control.select, value)
  if (!(await waitFor(taken, timing.settleMs, timing.pollMs))) {
    steps.push('select не принял значение, выбираю через список')
    await chooseByButton(doc, selectCategory(doc), name)
    if (!(await waitFor(taken, timing.settleMs, timing.pollMs))) {
      const now = selectCategory(doc)
      throw new Error(`категория не установилась: select=${now.select.value}, кнопка «${label(now)}»`)
    }
  }
  steps.push(`категория: ${name}`)
}

async function tick(box: () => HTMLInputElement | null, what: string, timing: Timing, steps: string[]): Promise<void> {
  const current = box()
  if (!current) throw new Error(`нет флажка «${what}»`)
  if (current.checked) {
    steps.push(`${what}: уже отмечено`)
    return
  }
  current.click()
  if (!(await waitFor(() => box()?.checked, timing.settleMs, timing.pollMs))) {
    throw new Error(`флажок «${what}» не отметился`)
  }
  steps.push(`${what}: отмечено`)
}

/** Runs the whole job; resolves when done and rejects with a readable Error. `steps` is appended as it goes. */
export async function fillSelected(
  doc: Document,
  options: FillOptions,
  steps: string[],
  timing: Timing = DEFAULT_TIMING,
): Promise<void> {
  const page = preflightPage(doc)
  if (!page.ok) throw new Error(`не та страница портала, не найдено: ${page.missing.join(', ')}`)
  if (options.files) await selectFiles(doc, options.files, steps, { settleMs: timing.settleMs, pollMs: timing.pollMs })
  if (!locatePortal(doc).tiles.some((tile) => tile.selected)) throw new Error('в портале не выбран ни один файл')
  const panel = preflightPanel(doc)
  if (!panel.ok) throw new Error(`нет элементов панели: ${panel.missing.join(', ')}`)

  await setCategory(doc, options.category, timing, steps)

  if (options.generativeAi) {
    await tick(() => locatePortal(doc).generativeAi, 'Created using generative AI', timing, steps)
  }
  if (options.fictional) {
    if (!locatePortal(doc).generativeAi?.checked) throw new Error('«fictional» требует отмеченного generative AI')
    const appeared = await waitFor(() => locatePortal(doc).fictional, timing.fictionalMs, timing.pollMs)
    if (!appeared) throw new Error('флажок «People and Property are fictional» не появился')
    await tick(() => locatePortal(doc).fictional, 'People and Property are fictional', timing, steps)
  }
  if (options.save) {
    const save = locatePortal(doc).saveWork
    if (!save || save.disabled) {
      steps.push('Save work недоступна, не нажата')
    } else {
      save.click()
      steps.push('Save work нажата')
    }
  }
}
