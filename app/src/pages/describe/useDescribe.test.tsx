// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import type { FileRow } from '../../lib/api'
import { useDescribe } from './useDescribe'

const invoke = vi.hoisted(() => vi.fn())
vi.mock('@tauri-apps/api/core', () => ({ invoke }))
vi.mock('../../lib/theme', () => ({}))

const LATENCY_MS = 20
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

let stored: FileRow | null
let saveResult: boolean[] = []
const saveCalls: string[] = []
beforeEach(() => {
  saveResult = []
  saveCalls.length = 0
  stored = {
    filename: 'a.jpg',
    path: '/r/a.jpg',
    size: 1,
    title: 'Title',
    keywords: ['k'],
    category: '1',
    contentType: 'photo',
    generativeAi: true,
    fictional: true,
    status: 'review',
    error: null,
    updatedAt: '',
  }
  // like the backend: a slow store that writes the whole row it is given
  invoke.mockImplementation(async (command: string, args: Record<string, unknown>) => {
    if (command === 'describe_files') return stored ? [{ ...stored }] : []
    if (command === 'save_metadata') {
      saveCalls.push(`${args.category}/${args.contentType}`)
      await sleep(LATENCY_MS)
      if (!stored) return false
      const verdict = saveResult.shift()
      if (verdict === false) return false
      stored = {
        ...stored,
        title: args.title as string,
        keywords: args.keywords as string[],
        category: args.category as string,
        contentType: (args.contentType as FileRow['contentType'] | null) ?? stored.contentType,
      }
      return true
    }
    if (command === 'image_sizes') return []
    return null
  })
})

describe('useDescribe save', () => {
  test('two edits back to back both stay: the second is not built from the stale row', async () => {
    const { result } = renderHook(() => useDescribe(true))
    await act(async () => {
      await sleep(0)
    })
    await act(async () => {
      await Promise.all([
        result.current.actions.save('a.jpg', { category: '2' }),
        result.current.actions.save('a.jpg', { contentType: 'illustration' }),
      ])
    })
    expect(stored?.category).toBe('2')
    expect(stored?.contentType).toBe('illustration')
  })

  test('a refused or failed save does not block the next one', async () => {
    const { result } = renderHook(() => useDescribe(true))
    await act(async () => {
      await sleep(0)
    })
    saveResult = [false]
    await act(async () => {
      await Promise.all([
        result.current.actions.save('a.jpg', { category: '2' }),
        result.current.actions.save('a.jpg', { category: '3' }),
      ])
    })
    expect(stored?.category).toBe('3')
    expect(result.current.notice?.error).toBe(false)
  })

  test('three saves run in the order they were made', async () => {
    const { result } = renderHook(() => useDescribe(true))
    await act(async () => {
      await sleep(0)
    })
    await act(async () => {
      await Promise.all(['2', '3', '4'].map((category) => result.current.actions.save('a.jpg', { category })))
    })
    expect(saveCalls).toEqual(['2/null', '3/null', '4/null'])
    expect(stored?.category).toBe('4')
  })

  test('a file that is gone is reported, and the next save still runs', async () => {
    const { result } = renderHook(() => useDescribe(true))
    await act(async () => {
      await sleep(0)
    })
    const kept = stored
    stored = null
    await act(async () => {
      await result.current.actions.save('a.jpg', { category: '2' })
    })
    expect(result.current.notice?.error).toBe(true)
    expect(result.current.notice?.text).toContain('файла больше нет в списке')
    stored = kept
    await act(async () => {
      await result.current.actions.save('a.jpg', { category: '5' })
    })
    expect(stored?.category).toBe('5')
  })
})
