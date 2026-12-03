// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { PortalPanel } from './PortalPanel'

const invoke = vi.hoisted(() => vi.fn())
vi.mock('@tauri-apps/api/core', () => ({ invoke }))

// the bounds follow every open; the lifecycle is what these tests are about
const commands = () => invoke.mock.calls.map(([command]) => command).filter((command) => command !== 'portal_embed_set_bounds')
const allCommands = () => invoke.mock.calls.map(([command]) => command)
const watch = { current: null }
const clip = { current: null }
const panel = (hidden = false) => (
  <PortalPanel height={300} hidden={hidden} watch={watch} clip={clip} chrome={0} anchor={clip} onFallback={() => undefined} closing={false} onClose={() => undefined} onClosed={() => undefined} onFail={() => undefined} />
)

beforeEach(() => {
  invoke.mockReset()
  invoke.mockResolvedValue('embedded')
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 600, 300))
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('PortalPanel', () => {
  test('a close right after the mount waits for the open to finish', async () => {
    let finishOpen: (mode: string) => void = () => undefined
    invoke.mockImplementation((command: string) => (command === 'portal_embed_open' ? new Promise((resolve) => (finishOpen = resolve)) : Promise.resolve()))
    const view = render(panel())
    await waitFor(() => expect(commands()).toEqual(['portal_embed_open']))
    view.unmount()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(commands()).toEqual(['portal_embed_open'])
    finishOpen('embedded')
    await waitFor(() => expect(commands()).toEqual(['portal_embed_open', 'portal_embed_close']))
  })

  test('StrictMode mount, unmount, mount ends with the portal open', async () => {
    render(<StrictMode>{panel()}</StrictMode>)
    await waitFor(() => expect(commands()).toEqual(['portal_embed_open', 'portal_embed_close', 'portal_embed_open']))
  })

  test('does not close a fallback window on unmount', async () => {
    invoke.mockResolvedValue('window')
    const view = render(panel())
    await waitFor(() => expect(commands()).toEqual(['portal_embed_open']))
    view.unmount()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(commands()).toEqual(['portal_embed_open'])
  })

  test('sends the bounds once the open is done', async () => {
    render(panel())
    await waitFor(() => expect(allCommands()).toContain('portal_embed_set_bounds'))
  })

  test('still closes on unmount after a bounds update failed', async () => {
    invoke.mockImplementation((command: string) =>
      command === 'portal_embed_set_bounds' ? Promise.reject(new Error('gone')) : Promise.resolve('embedded'),
    )
    const view = render(panel())
    await waitFor(() => expect(allCommands()).toContain('portal_embed_set_bounds'))
    view.unmount()
    await waitFor(() => expect(commands().at(-1)).toBe('portal_embed_close'))
  })

  test('hides the view when the area scrolls out of sight and shows it again on return', async () => {
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    const inView = new DOMRect(0, 100, 600, 300)
    rect.mockReturnValue(inView)
    const scroller = document.createElement('div')
    const view = render(<PortalPanel height={300} hidden={false} watch={watch} clip={{ current: scroller }} chrome={0} anchor={clip} closing={false} onFallback={() => undefined} onClose={() => undefined} onClosed={() => undefined} onFail={() => undefined} />)
    await waitFor(() => expect(commands()).toEqual(['portal_embed_open']))
    // the scroller shows a strip above the panel only
    rect.mockImplementation(function (this: HTMLElement) {
      return this === scroller ? new DOMRect(0, 0, 600, 50) : inView
    })
    act(() => void scroller.dispatchEvent(new Event('scroll')))
    await waitFor(() => expect(commands()).toContain('portal_embed_hide'))
    rect.mockReturnValue(inView)
    act(() => void scroller.dispatchEvent(new Event('scroll')))
    await waitFor(() => expect(commands().filter((name) => name === 'portal_embed_open')).toHaveLength(2))
    view.unmount()
  })

  test('tries to open again when the first measurement had no size', async () => {
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    rect.mockReturnValue(new DOMRect(0, 0, 0, 0))
    const scroller = document.createElement('div')
    render(<PortalPanel height={300} hidden={false} watch={watch} clip={{ current: scroller }} chrome={0} anchor={clip} closing={false} onFallback={() => undefined} onClose={() => undefined} onClosed={() => undefined} onFail={() => undefined} />)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(commands()).toEqual([])
    rect.mockReturnValue(new DOMRect(0, 100, 600, 300))
    act(() => void scroller.dispatchEvent(new Event('scroll')))
    await waitFor(() => expect(commands()).toEqual(['portal_embed_open']))
  })

  describe('with motion', () => {
    beforeEach(() => {
      vi.stubGlobal('matchMedia', () => ({ matches: false }))
      vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'] })
    })
    afterEach(() => {
      vi.useRealTimers()
      vi.unstubAllGlobals()
    })

    test('rises from nothing to the target, and sinks before it reports closed', async () => {
      const onClosed = vi.fn()
      const props = { height: 300, hidden: false, watch, clip, chrome: 0, anchor: clip, onFallback: () => undefined, onClose: () => undefined, onClosed, onFail: () => undefined }
      const view = render(<PortalPanel {...props} closing={false} />)
      const box = () => view.container.firstElementChild as HTMLElement
      expect(box().style.height).toBe('0px')
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100)
      })
      const mid = parseInt(box().style.height)
      expect(mid).toBeGreaterThan(0)
      expect(mid).toBeLessThan(300)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300)
      })
      expect(box().style.height).toBe('300px')
      expect(onClosed).not.toHaveBeenCalled()

      view.rerender(<PortalPanel {...props} closing />)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100)
      })
      expect(onClosed).not.toHaveBeenCalled()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300)
      })
      expect(box().style.height).toBe('0px')
      expect(onClosed).toHaveBeenCalledTimes(1)
    })
  })
})
