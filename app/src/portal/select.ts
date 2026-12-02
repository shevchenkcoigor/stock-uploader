// Makes the portal selection exactly the requested files, by clicking tiles. Tiles are matched by name, which
// only the side panel footer shows (for the selected file), so each tile is probed by selecting it alone.
// The end state is checked, so a wrong guess about click behaviour fails loudly.
import { locatePortal, type Tile } from './locate'

export interface SelectTiming {
  readonly settleMs: number
  readonly pollMs: number
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

const selectedIds = (doc: Document): string[] =>
  locatePortal(doc)
    .tiles.filter((tile) => tile.selected)
    .map((tile) => tile.fileId)
    .sort()

async function waitUntil(test: () => boolean, timing: SelectTiming): Promise<boolean> {
  const deadline = Date.now() + timing.settleMs
  for (;;) {
    if (test()) return true
    if (Date.now() >= deadline) return false
    await sleep(timing.pollMs)
  }
}

const tileById = (doc: Document, fileId: string): Tile | undefined =>
  locatePortal(doc).tiles.find((tile) => tile.fileId === fileId)

async function click(doc: Document, fileId: string, timing: SelectTiming): Promise<void> {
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
 * Never touches Submit or Delete.
 */
export async function selectFiles(
  doc: Document,
  names: readonly string[],
  steps: string[],
  timing: SelectTiming = { settleMs: 1500, pollMs: 50 },
): Promise<void> {
  const tiles = locatePortal(doc).tiles
  const idsByName = new Map<string, string>()
  const ambiguous = new Set<string>()
  const wantedNames = new Set(names)
  for (const tile of tiles) {
    if ([...wantedNames].every((name) => idsByName.has(name))) break
    await isolate(doc, tile.fileId, tiles.length, timing)
    const name = await nameOf(doc, tile.fileId, timing)
    steps.push(`проверен файл ${tile.fileId}: ${name}`)
    if (!wantedNames.has(name)) continue
    if (idsByName.has(name)) ambiguous.add(name)
    else idsByName.set(name, tile.fileId)
  }
  const missing = names.filter((name) => !idsByName.has(name))
  if (missing.length > 0) {
    throw new Error(`на текущей странице портала нет файлов (ищу только на ней): ${missing.join(', ')}`)
  }
  if (ambiguous.size > 0) throw new Error(`на странице портала несколько файлов с именем: ${[...ambiguous].join(', ')}`)

  const wanted = new Set(idsByName.values())
  const mismatch = (): Tile | undefined =>
    locatePortal(doc).tiles.find((tile) => tile.selected !== wanted.has(tile.fileId))
  // every click may change several tiles, so the next step is always computed from the actual state
  for (let clicks = 0; ; clicks++) {
    const next = mismatch()
    if (!next) break
    if (clicks >= tiles.length * 2) throw new Error('выбор файлов в портале не совпал с запрошенным')
    await click(doc, next.fileId, timing)
    steps.push(`выбор файла ${next.fileId}: ${wanted.has(next.fileId) ? 'выбран' : 'снят'}`)
  }
  steps.push(`выбрано файлов: ${wanted.size}`)
}
