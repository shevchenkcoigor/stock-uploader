import type { PortalBounds } from './api'

/** The smallest and the default height of the embedded portal panel, in logical px. */
export const MIN_PANEL_HEIGHT = 160
/** The table keeps at least this much room, though it is scrolled out of view while the panel is open. */
export const MIN_TABLE_HEIGHT = 120

interface Rect {
  left: number
  top: number
  width: number
  height: number
}

/**
 * The placeholder's rect as whole logical px relative to the window content. The native view ignores the page's
 * clipping, so the rect is cut to `clip` (the visible scroll area) first; a rect with no area is `null`.
 */
export function boundsOf(rect: Rect, clip?: Rect): PortalBounds | null {
  let left = rect.left
  let top = rect.top
  let right = rect.left + rect.width
  let bottom = rect.top + rect.height
  if (clip) {
    left = Math.max(left, clip.left)
    top = Math.max(top, clip.top)
    right = Math.min(right, clip.left + clip.width)
    bottom = Math.min(bottom, clip.top + clip.height)
  }
  const width = Math.round(right - left)
  const height = Math.round(bottom - top)
  if (width <= 0 || height <= 0) return null
  return { x: Math.round(left), y: Math.round(top), width, height }
}

export function sameBounds(a: PortalBounds | null, b: PortalBounds | null): boolean {
  if (a === null || b === null) return a === b
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

/** The splitter and the gaps around the panel that the card's other content does not count. */
const PANEL_GAPS = 32

/** The gap kept above the toggle row when the page scrolls to it, px. */
export const SCROLL_MARGIN = 24

/**
 * The tallest the panel may be: the page scrolls so that the toggle row is at the top of the visible area, and
 * the panel takes the rest, so it is the visible height minus `below` (the toggle row down to the card's end), the
 * splitter and gaps, and the margin. The table is above the fold then. Never under the panel minimum.
 */
export function maxPanelHeight(visible: number, below: number): number {
  return Math.max(MIN_PANEL_HEIGHT, Math.round(visible - below - PANEL_GAPS - SCROLL_MARGIN))
}

/** Keeps the panel between its minimum and the most that fits below the toggle row. */
export function clampPanelHeight(height: number, visible: number, below: number): number {
  return Math.min(maxPanelHeight(visible, below), Math.max(MIN_PANEL_HEIGHT, Math.round(height)))
}

/** The panel's first height: all the visible height under the toggle row. */
export function defaultPanelHeight(visible: number, below: number): number {
  return maxPanelHeight(visible, below)
}

/** The least height the card needs while the panel has `panel` px: its other content, the table minimum, the panel. */
export function cardMinHeight(chrome: number, panel: number): number {
  return chrome + MIN_TABLE_HEIGHT + panel + PANEL_GAPS
}

/** How long the panel takes to rise and to sink, in ms. */
export const PANEL_ANIMATION_MS = 220

/** Ease-out cubic: fast at first, slow at the end. `t` is clamped to 0..1. */
export function easeOut(t: number): number {
  const clamped = Math.min(1, Math.max(0, t))
  return 1 - (1 - clamped) ** 3
}

/** The panel's height `elapsed` ms into an animation from `from` to `to`; whole px, exactly `to` at the end. */
export function stepHeight(from: number, to: number, elapsed: number, duration: number = PANEL_ANIMATION_MS): number {
  if (duration <= 0 || elapsed >= duration) return to
  return Math.round(from + (to - from) * easeOut(elapsed / duration))
}

export interface BoundsSync {
  /** Asks for a measurement on the next frame; any number of calls before it make one. */
  schedule(): void
  cancel(): void
  /** Measures and sends right now (when changed), for an animation frame that must not lag a frame behind. */
  flush(): void
  /** Forgets what was sent, so the next frame sends even unchanged bounds. */
  forget(): void
}

/**
 * Measures on the next animation frame and sends the bounds only when they changed since the last send.
 * `onEmpty` is called once when the area stops being visible after bounds were sent. `raf` and `caf` are injectable
 * for tests.
 */
export function createBoundsSync(
  measure: () => PortalBounds | null,
  send: (bounds: PortalBounds) => void,
  raf: (callback: () => void) => number = (callback) => requestAnimationFrame(callback),
  caf: (id: number) => void = (id) => cancelAnimationFrame(id),
  onEmpty: () => void = () => undefined,
): BoundsSync {
  let pending: number | null = null
  let last: PortalBounds | null = null
  const sendIfChanged = () => {
    const bounds = measure()
    if (bounds === null) {
      // nothing of the area is visible any more: tell once, the next visible measurement is sent as new
      if (last !== null) {
        last = null
        onEmpty()
      }
      return
    }
    if (sameBounds(bounds, last)) return
    last = bounds
    send(bounds)
  }
  return {
    schedule() {
      if (pending !== null) return
      pending = raf(() => {
        pending = null
        sendIfChanged()
      })
    },
    flush() {
      if (pending !== null) caf(pending)
      pending = null
      sendIfChanged()
    },
    cancel() {
      if (pending !== null) caf(pending)
      pending = null
    },
    forget() {
      last = null
    },
  }
}
