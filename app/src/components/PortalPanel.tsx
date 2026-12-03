import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import { uploadApi, type PortalBounds, type PortalEmbedMode } from '../lib/api'
import { MIN_PANEL_HEIGHT, PANEL_ANIMATION_MS, SCROLL_MARGIN, boundsOf, cardMinHeight, createBoundsSync, stepHeight } from '../lib/portalBounds'

interface Props {
  height: number
  /** True while the page is left or something drawn by the page (a dialog, a menu) must show above the native view. */
  hidden: boolean
  /** The surrounding block: its size changes move the area even when the area itself keeps its size. */
  watch: RefObject<HTMLElement | null>
  /** The scrolling block that shows the panel: the native view is cut to its rect. */
  clip: RefObject<HTMLElement | null>
  /** Called when the backend opened a separate window instead of embedding the portal. */
  onFallback: () => void
  /** The card's height without the table and panel: with them it sets how tall the card must be. */
  chrome: number
  /** The toggle row: the page scrolls to put it at the top of the view when the panel opens. */
  anchor: RefObject<HTMLElement | null>
  /** The user asked to close; the page answers with `closing`. */
  onClose: () => void
  /** True while the panel sinks; `onClosed` follows when it is gone. */
  closing: boolean
  onClosed: () => void
  onFail: (reason: string) => void
}

/**
 * The area the portal's native view is laid over: a placeholder that is measured and whose bounds are sent to the
 * backend. Mounting opens the portal, unmounting closes it; `hidden` hides and re-shows it. Every command goes
 * through one queue, so a close never overtakes a pending open.
 */
export function PortalPanel({ height, hidden, watch, clip, chrome, anchor, closing, onFallback, onClose, onClosed, onFail }: Props) {
  const area = useRef<HTMLDivElement>(null)
  const box = useRef<HTMLDivElement>(null)
  const latest = useRef({ onFallback, onFail, onClosed, hidden })
  // the displayed height: it rises from 0 to `height` and sinks back, driven here because the native view only
  // follows the placeholder through bounds messages, which a CSS transition would not produce
  const [shown, setShown] = useState(() => (reducedMotion() ? height : 0))
  const shownNow = useRef(shown)
  const frame = useRef<number | null>(null)
  const animating = useRef(false)
  const chromeNow = useRef(chrome)
  // where the page was scrolled to before the panel rose, to go back there when it sinks
  const savedScroll = useRef(0)
  const queue = useRef<Promise<unknown>>(Promise.resolve())
  // what the last open answered; nothing is sent to the backend unless the view is embedded
  const mode = useRef<PortalEmbedMode | null>(null)
  const sync = useRef<ReturnType<typeof createBoundsSync> | null>(null)
  // the view was hidden because the area scrolled out of sight; the next visible bounds show it again
  const emptyHidden = useRef(false)
  // the last open found nothing to measure; it is tried again when the area has a size
  const needsOpen = useRef(false)
  const openAgain = useRef<(() => void) | null>(null)

  useEffect(() => {
    latest.current = { onFallback, onFail, onClosed, hidden }
  })

  const enqueue = useCallback((task: () => Promise<unknown>) => {
    queue.current = queue.current.then(task).catch((reason) => latest.current.onFail(String(reason)))
  }, [])

  // a failed open leaves nothing known to be embedded
  const opened = useCallback(async (at: PortalBounds) => {
    try {
      return await uploadApi.openEmbeddedPortal(at)
    } catch (reason) {
      mode.current = null
      throw reason
    }
  }, [])

  useEffect(() => {
    const measure = () => (area.current ? boundsOf(area.current.getBoundingClientRect(), clip.current?.getBoundingClientRect()) : null)
    const bounds = createBoundsSync(
      measure,
      (next) => {
        if (needsOpen.current) {
          openAgain.current?.()
          return
        }
        enqueue(async () => {
          if (mode.current !== 'embedded' || latest.current.hidden) return
          if (emptyHidden.current) {
            emptyHidden.current = false
            mode.current = await opened(next) // opening again shows and places the view
          } else {
            await uploadApi.setEmbeddedPortalBounds(next)
          }
        })
      },
      undefined,
      undefined,
      () =>
        // the native view ignores the page's clipping: with nothing of the area in view it must not float on top
        enqueue(async () => {
          if (mode.current !== 'embedded' || emptyHidden.current) return
          emptyHidden.current = true
          await uploadApi.hideEmbeddedPortal()
        }),
    )
    sync.current = bounds
    // the first frame of the rise: the view starts as a sliver instead of flashing at full size
    const tinyBounds = (): PortalBounds | null => {
      const rect = area.current?.getBoundingClientRect()
      return rect && rect.width > 0 ? { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: 1 } : null
    }
    const open = () =>
      enqueue(async () => {
        const first = measure() ?? tinyBounds()
        if (!first) {
          needsOpen.current = true
          return
        }
        needsOpen.current = false
        mode.current = await opened(first)
        if (mode.current === 'window') {
          latest.current.onFallback()
          return
        }
        // the area may have moved while the open was pending
        bounds.forget()
        bounds.schedule()
      })
    openAgain.current = open
    open()
    const onScroll = () => bounds.schedule()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => bounds.schedule())
    if (area.current) observer?.observe(area.current)
    if (watch.current) observer?.observe(watch.current)
    if (clip.current) observer?.observe(clip.current)
    const scroller = clip.current
    scroller?.addEventListener('scroll', onScroll)
    const onResize = () => bounds.schedule()
    window.addEventListener('resize', onResize)
    return () => {
      bounds.cancel()
      observer?.disconnect()
      window.removeEventListener('resize', onResize)
      scroller?.removeEventListener('scroll', onScroll)
      enqueue(async () => {
        // a separate window is not ours to close; otherwise always close, which does nothing when no view is
        // embedded, so a failed bounds update or hide can not leave an orphan view on screen
        const inWindow = mode.current === 'window'
        mode.current = null
        if (!inWindow) await uploadApi.closeEmbeddedPortal()
      })
    }
  }, [watch, clip, enqueue, opened])

  // hide while something must show above the native view; opening again re-shows and repositions it
  const wasHidden = useRef(false)
  useEffect(() => {
    if (hidden === wasHidden.current) return
    wasHidden.current = hidden
    if (hidden) {
      sync.current?.cancel()
      enqueue(async () => {
        if (mode.current === 'embedded') await uploadApi.hideEmbeddedPortal()
      })
    } else {
      enqueue(async () => {
        const bounds = area.current ? boundsOf(area.current.getBoundingClientRect(), clip.current?.getBoundingClientRect()) : null
        if (mode.current === null && needsOpen.current) {
          openAgain.current?.()
          return
        }
        if (mode.current !== 'embedded' || !bounds) return
        emptyHidden.current = false
        mode.current = await opened(bounds)
        sync.current?.forget()
        sync.current?.schedule()
      })
    }
  }, [hidden, clip, enqueue, opened])

  // the card may be taller than the window while the panel is open: the page then scrolls
  const sizeCard = useCallback(
    (panel: number) => {
      watch.current?.style.setProperty('min-height', `${cardMinHeight(chromeNow.current, panel)}px`)
    },
    [watch],
  )
  useEffect(() => {
    chromeNow.current = chrome
    sizeCard(shownNow.current)
  }, [chrome, sizeCard])
  useEffect(
    () => () => {
      watch.current?.style.removeProperty('min-height')
    },
    [watch],
  )

  const goTo = useCallback(
    (next: number) => {
      shownNow.current = next
      sizeCard(next)
      // flushed now so the bounds sent below are those of this frame
      flushSync(() => setShown(next))
      sync.current?.flush()
    },
    [sizeCard],
  )

  const target = closing ? 0 : height
  useEffect(() => {
    const from = shownNow.current
    const wasAnimating = animating.current
    if (frame.current !== null) cancelAnimationFrame(frame.current)
    frame.current = null
    animating.current = false
    const finish = () => {
      if (target === 0) latest.current.onClosed()
    }
    // the page scrolls together with the rise: the toggle row goes to the top of the view, and back on the sink
    const scroller = clip.current
    const scrolls = scroller !== null && (from === 0 || target === 0)
    if (scroller && from === 0 && target > 0) savedScroll.current = scroller.scrollTop
    const scrollFrom = scroller?.scrollTop ?? 0
    let scrollTo = savedScroll.current
    if (scroller && anchor.current && target > 0) {
      const top = anchor.current.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop
      scrollTo = Math.max(0, Math.round(top - SCROLL_MARGIN))
    }
    // only the rise and the sink are animated: a splitter drag follows the pointer at once
    const animated = !reducedMotion() && (target === 0 || from === 0 || wasAnimating)
    if (!animated || from === target) {
      shownNow.current = target
      sizeCard(target)
      setShown(target)
      // the layout follows on the next frame: scroll once it has
      if (scrolls) requestAnimationFrame(() => scroller.scrollTo?.({ top: scrollTo }))
      if (from !== target || target === 0) finish()
      return
    }
    const start = performance.now()
    animating.current = true
    const tick = (now: number) => {
      const next = stepHeight(from, target, now - start, PANEL_ANIMATION_MS)
      goTo(next)
      if (scrolls) scroller.scrollTop = stepHeight(scrollFrom, scrollTo, now - start, PANEL_ANIMATION_MS)
      if (next === target) {
        frame.current = null
        animating.current = false
        finish()
      } else {
        frame.current = requestAnimationFrame(tick)
      }
    }
    frame.current = requestAnimationFrame(tick)
  }, [target, goTo, sizeCard, clip, anchor])
  useEffect(
    () => () => {
      if (frame.current !== null) cancelAnimationFrame(frame.current)
    },
    [],
  )

  // layout above the area changes with notices, progress and pages without resizing the area itself
  useEffect(() => {
    if (!hidden) sync.current?.schedule()
  })

  return (
    <div ref={box} className="flex flex-col overflow-hidden rounded-md border border-line" style={{ height: shown, minHeight: shown < height ? 0 : MIN_PANEL_HEIGHT }}>
      <div className="flex h-8 shrink-0 items-center justify-between bg-sunken px-3 text-sm">
        <span className="font-medium">Contributor Portal</span>
        <button
          type="button"
          aria-label="Закрыть панель"
          title="Закрыть панель"
          onClick={onClose}
          className="rounded px-2 outline-none hover:bg-surface focus-visible:ring-2 focus-visible:ring-accent"
        >
          ✕
        </button>
      </div>
      <div ref={area} data-testid="portal-area" className="min-h-0 flex-1" />
    </div>
  )
}

/** Reduced motion, or no way to ask (then nothing is animated). */
function reducedMotion(): boolean {
  return typeof window.matchMedia !== 'function' || window.matchMedia('(prefers-reduced-motion: reduce)').matches
}
