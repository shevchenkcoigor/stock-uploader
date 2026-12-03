// Moves between the pages of the uploads list (up to 100 tiles each). The list is rendered by React, so after
// a click the tiles are read only once they differ from those of the page we left.
import { locatePaginator, locatePortal } from './locate'
import { throwIfCancelled, waitFor, type CancelFlag } from './wait'

export interface PageTiming {
  /** How long the portal may take to show the tiles of the other page. */
  readonly pageMs: number
  readonly pollMs: number
  /** The tiles and the current page number must stay the same this long: React may render in chunks. */
  readonly stableMs: number
  readonly cancel?: CancelFlag
}

/** Far above any real number of pages (3 digits fit the portal's own "go to page" box); stops a runaway loop. */
const MAX_PAGE_STEPS = 1000

const tilesKey = (doc: Document): string =>
  locatePortal(doc)
    .tiles.map((tile) => tile.fileId)
    .join()

const currentPage = (doc: Document): number | null => locatePaginator(doc)?.current ?? null

async function clickAndWait(doc: Document, link: HTMLElement, timing: PageTiming): Promise<void> {
  throwIfCancelled(timing.cancel)
  const before = tilesKey(doc)
  const pageBefore = currentPage(doc)
  link.click()
  let last = ''
  let since = Date.now()
  const settled = (): boolean => {
    const key = tilesKey(doc)
    const page = currentPage(doc)
    // an empty list is the page while it renders; a number that did not move is the old paginator
    if (key === '' || key === before || (pageBefore !== null && page === pageBefore)) return false
    const signature = `${page}|${key}`
    if (signature !== last) {
      last = signature
      since = Date.now()
    }
    return Date.now() - since >= timing.stableMs
  }
  if (!(await waitFor(settled, timing.pageMs, timing.pollMs, timing.cancel))) {
    throw new Error('портал не показал другую страницу списка файлов')
  }
}

/** Opens the next page; false on the last page or without a paginator. */
export async function goToNextPage(doc: Document, timing: PageTiming): Promise<boolean> {
  const next = locatePaginator(doc)?.next
  if (!next) return false
  await clickAndWait(doc, next, timing)
  return true
}

/** Opens page 1 (nothing to do without a paginator or on the first page). */
export async function goToFirstPage(doc: Document, timing: PageTiming): Promise<void> {
  for (let step = 0; step < MAX_PAGE_STEPS; step++) {
    const paginator = locatePaginator(doc)
    if (!paginator || paginator.prev === null || paginator.current === 1) return
    // the number 1 is a jump; when the list does not show it, walk back with Prev
    await clickAndWait(doc, paginator.pageLink(1) ?? paginator.prev, timing)
  }
  throw new Error('не удалось вернуться на первую страницу портала')
}
