import { describe, expect, test, vi } from 'vitest'
import { MIN_PANEL_HEIGHT, SCROLL_MARGIN, cardMinHeight, maxPanelHeight, easeOut, stepHeight, defaultPanelHeight, MIN_TABLE_HEIGHT, boundsOf, clampPanelHeight, createBoundsSync, sameBounds } from './portalBounds'

describe('boundsOf', () => {
  test('rounds to whole px', () => {
    expect(boundsOf({ left: 10.4, top: 20.6, width: 300.5, height: 99.2 })).toEqual({ x: 10, y: 21, width: 301, height: 99 })
  })
  test('has nothing for an empty rect', () => {
    expect(boundsOf({ left: 0, top: 0, width: 0, height: 50 })).toBeNull()
    expect(boundsOf({ left: 0, top: 0, width: 50, height: 0.2 })).toBeNull()
  })
})

describe('boundsOf with a clip', () => {
  const clip = { left: 0, top: 0, width: 1000, height: 500 }
  test('cuts what is scrolled out of the visible area', () => {
    expect(boundsOf({ left: 10, top: 300, width: 400, height: 400 }, clip)).toEqual({ x: 10, y: 300, width: 400, height: 200 })
    expect(boundsOf({ left: 10, top: -100, width: 400, height: 300 }, clip)).toEqual({ x: 10, y: 0, width: 400, height: 200 })
  })
  test('has nothing when fully outside', () => {
    expect(boundsOf({ left: 10, top: 600, width: 400, height: 100 }, clip)).toBeNull()
  })
})

describe('animation steps', () => {
  test('easeOut runs 0 to 1, fast first', () => {
    expect(easeOut(0)).toBe(0)
    expect(easeOut(1)).toBe(1)
    expect(easeOut(0.5)).toBeGreaterThan(0.5)
    expect(easeOut(-1)).toBe(0)
    expect(easeOut(2)).toBe(1)
  })
  test('stepHeight rises, sinks and ends exactly on the target', () => {
    expect(stepHeight(0, 300, 0, 200)).toBe(0)
    const mid = stepHeight(0, 300, 100, 200)
    expect(mid).toBeGreaterThan(150)
    expect(mid).toBeLessThan(300)
    expect(stepHeight(0, 300, 200, 200)).toBe(300)
    expect(stepHeight(300, 0, 500, 200)).toBe(0)
    expect(stepHeight(300, 0, 100, 200)).toBeLessThan(150)
  })
  test('a zero duration jumps', () => {
    expect(stepHeight(0, 300, 0, 0)).toBe(300)
  })
})

describe('sameBounds', () => {
  const a = { x: 1, y: 2, width: 3, height: 4 }
  test('compares every field and null', () => {
    expect(sameBounds(a, { ...a })).toBe(true)
    expect(sameBounds(a, { ...a, height: 5 })).toBe(false)
    expect(sameBounds(a, null)).toBe(false)
    expect(sameBounds(null, null)).toBe(true)
  })
})

describe('panel height limits', () => {
  // a 600 px page with 80 px from the toggle row down to the card's end
  test('the most is what is left under the toggle row at the top of the page', () => {
    expect(maxPanelHeight(600, 80)).toBe(600 - 80 - 32 - SCROLL_MARGIN)
  })
  test('clamps between the panel minimum and that maximum', () => {
    expect(clampPanelHeight(10, 600, 80)).toBe(MIN_PANEL_HEIGHT)
    expect(clampPanelHeight(5000, 600, 80)).toBe(maxPanelHeight(600, 80))
    expect(clampPanelHeight(250.4, 600, 80)).toBe(250)
  })
  test('keeps the minimum in a tiny window', () => {
    expect(maxPanelHeight(200, 150)).toBe(MIN_PANEL_HEIGHT)
  })
  test('the default fills the visible height under the toggle row', () => {
    expect(defaultPanelHeight(1000, 80)).toBe(maxPanelHeight(1000, 80))
  })
  test('the card needs its content, the table minimum and the panel', () => {
    expect(cardMinHeight(300, 400)).toBe(300 + MIN_TABLE_HEIGHT + 400 + 32)
  })
})

describe('createBoundsSync', () => {
  function setup(measured: Array<{ x: number; y: number; width: number; height: number } | null>) {
    const frames: Array<() => void> = []
    const send = vi.fn()
    const empty = vi.fn()
    let index = 0
    const sync = createBoundsSync(
      () => measured[Math.min(index++, measured.length - 1)] ?? null,
      send,
      (callback) => frames.push(callback),
      (id) => void (frames[id - 1] = () => undefined),
      empty,
    )
    return { sync, send, empty, flush: () => frames.splice(0).forEach((frame) => frame()) }
  }
  const box = { x: 0, y: 0, width: 10, height: 10 }

  test('many requests in one frame send once', () => {
    const { sync, send, flush } = setup([box])
    sync.schedule()
    sync.schedule()
    sync.schedule()
    flush()
    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith(box)
  })
  test('sends again only when the bounds changed', () => {
    const { sync, send, flush } = setup([box, box, { ...box, height: 20 }])
    for (let i = 0; i < 3; i++) {
      sync.schedule()
      flush()
    }
    expect(send).toHaveBeenCalledTimes(2)
  })
  test('flush sends at once and drops the pending frame', () => {
    const { sync, send, flush } = setup([box, { ...box, height: 20 }])
    sync.schedule()
    sync.flush()
    expect(send).toHaveBeenCalledTimes(1)
    flush()
    expect(send).toHaveBeenCalledTimes(1)
  })
  test('tells once when the area leaves the view, and sends it again when it returns', () => {
    const { sync, send, empty, flush } = setup([box, null, null, box])
    for (let i = 0; i < 4; i++) {
      sync.schedule()
      flush()
    }
    expect(empty).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledTimes(2)
  })
  test('does not tell about an area that was never visible', () => {
    const { sync, empty, flush } = setup([null])
    sync.schedule()
    flush()
    expect(empty).not.toHaveBeenCalled()
  })
  test('forget makes the next frame send unchanged bounds again', () => {
    const { sync, send, flush } = setup([box])
    sync.schedule()
    flush()
    sync.forget()
    sync.schedule()
    flush()
    expect(send).toHaveBeenCalledTimes(2)
  })
  test('skips an unmeasurable frame and a cancelled one', () => {
    const { sync, send, flush } = setup([null])
    sync.schedule()
    flush()
    expect(send).not.toHaveBeenCalled()
    const second = setup([box])
    second.sync.schedule()
    second.sync.cancel()
    second.flush()
    expect(second.send).not.toHaveBeenCalled()
  })
})
