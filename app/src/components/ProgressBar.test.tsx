// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { ProgressBar } from './ProgressBar'

let frames = new Map<number, (time: number) => void>()
let nextId = 0

beforeEach(() => {
  frames = new Map()
  vi.stubGlobal('requestAnimationFrame', (callback: (time: number) => void) => {
    nextId += 1
    frames.set(nextId, callback)
    return nextId
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const flush = () =>
  act(() => {
    const pending = Array.from(frames.values())
    frames.clear()
    for (const frame of pending) frame(0)
  })
const width = () => screen.getByTestId('progress-fill').style.width

describe('ProgressBar', () => {
  test('shows the fraction after a frame, with a width transition that respects reduced motion', () => {
    render(<ProgressBar fraction={0.5} label="x" />)
    flush()
    expect(width()).toBe('50%')
    const fill = screen.getByTestId('progress-fill')
    expect(fill.className).toContain('transition-[width]')
    expect(fill.className).toContain('motion-reduce:transition-none')
    expect(screen.getByRole('progressbar', { name: 'x' }).getAttribute('aria-valuenow')).toBe('50')
  })

  test('a burst of updates is applied once, with the latest value', () => {
    const { rerender } = render(<ProgressBar fraction={0} />)
    flush()
    for (const value of [0.1, 0.2, 0.3]) rerender(<ProgressBar fraction={value} />)
    expect(width()).toBe('0%')
    flush()
    expect(width()).toBe('30%')
  })

  test('never goes backwards within a run, but a new run may restart', () => {
    const { rerender } = render(<ProgressBar fraction={0.8} runKey={1} />)
    flush()
    rerender(<ProgressBar fraction={0.3} runKey={1} />)
    flush()
    expect(width()).toBe('80%')
    rerender(<ProgressBar fraction={0.1} runKey={2} />)
    flush()
    expect(width()).toBe('10%')
  })

  test('an unknown total pulses when indeterminate', () => {
    render(<ProgressBar fraction={null} indeterminate />)
    flush()
    expect(screen.getByTestId('progress-fill').className).toContain('animate-pulse')
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBeNull()
  })
})
