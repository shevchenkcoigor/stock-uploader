// Makes the portal selection exactly the requested files, by clicking tiles. Tiles are matched by name, which
// only the side panel footer shows (for the selected file), so each tile is probed by selecting it alone.
// The end state is checked, so a wrong guess about click behaviour fails loudly.
import { locatePortal, type Tile } from './locate'
import { throwIfCancelled, waitFor, type CancelFlag } from './wait'

/** File id -> original name, learned from the footer. Valid while the page is not reloaded. */
export type NameCache = Map<string, string>

export interface SelectTiming {
  readonly settleMs: number
  readonly pollMs: number
  readonly cancel?: CancelFlag
}

const selectedIds = (doc: Document): string[] =>
  locatePortal(doc)
    .tiles.filter((tile) => tile.selected)
    .map((tile) => tile.fileId)
    .sort()

const waitUntil = async (test: () => boolean, timing: SelectTiming): Promise<boolean> =>
  (await waitFor(() => test() || null, timing.settleMs, timing.pollMs, timing.cancel)) !== null

const tileById = (doc: Document, fileId: string): Tile | undefined =>
  locatePortal(doc).tiles.find((tile) => tile.fileId === fileId)

async function click(doc: Document, fileId: string, timing: SelectTiming): Promise<void> {
  throwIfCancelled(timing.cancel)
  // the tile is found again by its id: the portal may have re-rendered the elements
  const tile = tileById(doc, fileId)
  if (!tile) throw new Error(`плитка файла ${fileId} пропала со страницы портала`)
  const before = selectedIds(doc).join()
  tile.element.click()
  if (!(await waitUntil(() => selectedIds(doc).join() !== before, timing))) {
    throw new Error(`не удалось переключить выбор файла ${fileId}`)
  }
}

/** Gets to a state where exactly this tile is selected, whatever a click does (replace or add). */
async function isolate(doc: Document, fileId: string, tiles: number, timing: SelectTiming): Promise<void> {
  for (let attempts = 0; attempts <= tiles + 1; attempts++) {
    const now = selectedIds(doc)
    if (now.length === 1 && now[0] === fileId) return
    await click(doc, now.includes(fileId) ? (now.find((id) => id !== fileId) as string) : fileId, timing)
  }
  throw new Error(`не удалось выбрать только файл ${fileId}`)
}

/** The only trustworthy name source: the side panel footer while exactly this one file is selected. */
async function nameOf(doc: Document, fileId: string, timing: SelectTiming): Promise<string> {
  let name: string | null = null
  const shown = await waitUntil(() => {
    const ids = locatePortal(doc).fileIds
    if (ids?.ids.length !== 1 || ids.ids[0] !== fileId) return false
    name = ids.originalNames[0]
    return true
  }, timing)
  if (!shown || name === null) throw new Error(`панель портала не показала имя файла ${fileId}`)
  return name
}

/**
 * Selects exactly `names` on the current portal page only; rejects with a readable Error.
 * Tiles show no file name, so names are found by selecting tiles one by one and reading the footer.
 * Names already in `cache` are not probed again; a cached id counts only while its tile is on the page.
 * `modifiers` remembers which modifier key adds a tile, so the next group does not search again.
 * With `skipped` given, names not found on the page are pushed into it instead of failing, unless none is
 * found at all (then the same error as without it, so a wrong page is still retried).
 * Resolves to the ids of the selected files. Never touches Submit or Delete.
 */
export async function selectFiles(
  doc: Document,
  names: readonly string[],
  steps: string[],
  timing: SelectTiming = { settleMs: 1500, pollMs: 50 },
  cache: NameCache = new Map(),
  modifiers: ModifierMemory = {},
  skipped: string[] | null = null,
): Promise<string[]> {
  const tiles = locatePortal(doc).tiles
  const idsByName = new Map<string, string>()
  const ambiguous = new Set<string>()
  const wantedNames = new Set(names)
  for (const tile of tiles) {
    throwIfCancelled(timing.cancel)
    if ([...wantedNames].every((name) => idsByName.has(name))) break
    let name = cache.get(tile.fileId)
    if (name === undefined) {
      await isolate(doc, tile.fileId, tiles.length, timing)
      name = await nameOf(doc, tile.fileId, timing)
      cache.set(tile.fileId, name)
      steps.push(`проверен файл ${tile.fileId}: ${name}`)
    }
    if (!wantedNames.has(name)) continue
    if (idsByName.has(name)) ambiguous.add(name)
    else idsByName.set(name, tile.fileId)
  }
  const missing = names.filter((name) => !idsByName.has(name))
  if (missing.length > 0 && (skipped === null || idsByName.size === 0)) {
    throw new Error(`на текущей странице портала нет файлов (ищу только на ней): ${missing.join(', ')}`)
  }
  if (ambiguous.size > 0) throw new Error(`на странице портала несколько файлов с именем: ${[...ambiguous].join(', ')}`)
  if (skipped !== null) skipped.push(...missing)

  const wanted = new Set(idsByName.values())
  await applySelection(doc, [...wanted], steps, timing, modifiers)
  steps.push(`выбрано файлов: ${wanted.size}`)
  return [...wanted]
}

type Modifier = 'metaKey' | 'ctrlKey' | 'shiftKey'
const MODIFIER_ORDER: readonly Modifier[] = ['metaKey', 'ctrlKey', 'shiftKey']
const MODIFIER_NAMES: Record<Modifier, string> = { metaKey: 'Cmd', ctrlKey: 'Ctrl', shiftKey: 'Shift' }

/** Which modifier adds a tile to the selection in this page; found by trying, then remembered. */
export interface ModifierMemory {
  working?: Modifier
}

async function modifierClick(doc: Document, fileId: string, modifier: Modifier, timing: SelectTiming): Promise<void> {
  throwIfCancelled(timing.cancel)
  const tile = tileById(doc, fileId)
  if (!tile) throw new Error(`плитка файла ${fileId} пропала со страницы портала`)
  const before = selectedIds(doc).join()
  tile.element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, [modifier]: true }))
  await waitUntil(() => selectedIds(doc).join() !== before, timing)
}

const sameSet = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((id) => b.includes(id))

/**
 * Brings the selection to exactly `ids`. A plain click on the first wanted tile replaces the whole selection
 * in the real portal (dropping unwanted tiles); every other tile is added with a modifier click, whichever of
 * Cmd, Ctrl or Shift the page honours. Nothing loops: a click that gives an unexpected selection is an error.
 */
async function applySelection(
  doc: Document,
  ids: readonly string[],
  steps: string[],
  timing: SelectTiming,
  memory: ModifierMemory,
): Promise<void> {
  if (sameSet(selectedIds(doc), ids)) return
  const first = ids[0]
  const plainFirst = async (): Promise<void> => {
    // at most two plain clicks: the second only when the first one toggled the tile off
    for (let attempt = 0; attempt < 2 && !selectedIds(doc).includes(first); attempt++) await click(doc, first, timing)
    if (!selectedIds(doc).includes(first)) throw new Error(`не удалось выбрать файл ${first}`)
  }
  if (!(selectedIds(doc).length === 1 && selectedIds(doc)[0] === first)) {
    if (selectedIds(doc).includes(first)) {
      await click(doc, first, timing)
      if (!selectedIds(doc).includes(first)) await plainFirst()
    } else {
      await plainFirst()
    }
    steps.push(`выбор файла ${first}: выбран обычным кликом`)
  }
  const toggled = (before: readonly string[], id: string): string[] =>
    before.includes(id) ? before.filter((item) => item !== id) : [...before, id]

  for (let round = 0; round <= doc.querySelectorAll('[role="option"]').length; round++) {
    const next = locatePortal(doc).tiles.find((tile) => tile.selected !== ids.includes(tile.fileId))
    if (!next) {
      if (sameSet(selectedIds(doc), ids)) return
      break
    }
    const before = selectedIds(doc)
    const expected = toggled(before, next.fileId)
    const order = memory.working ? [memory.working] : MODIFIER_ORDER
    let done = false
    for (const modifier of order) {
      await modifierClick(doc, next.fileId, modifier, timing)
      if (sameSet(selectedIds(doc), expected)) {
        memory.working = modifier
        steps.push(`выбор файла ${next.fileId}: ${ids.includes(next.fileId) ? 'добавлен' : 'снят'} (${MODIFIER_NAMES[modifier]}+клик)`)
        done = true
        break
      }
      // a wrong modifier may have replaced the selection: go back to the base state before the next try
      if (!sameSet(selectedIds(doc), before)) {
        if (!(before.length === 1 && before[0] === first)) break
        await plainFirst()
        if (!sameSet(selectedIds(doc), before)) break
      }
    }
    if (!done) {
      const tried = order.map((modifier) => MODIFIER_NAMES[modifier]).join(', ')
      throw new Error(`не удалось изменить выбор файла ${next.fileId} (пробовал: ${tried})`)
    }
  }
  throw new Error('выбор файлов в портале не совпал с запрошенным')
}
