// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { FileRow } from '../../lib/api'
import { DATA_CHANGED_EVENT } from '../../lib/events'
import { MetaPanel } from './MetaPanel'
import { useDescribe } from './useDescribe'

const invoke = vi.hoisted(() => vi.fn())
vi.mock('@tauri-apps/api/core', () => ({ invoke }))
vi.mock('../../lib/theme', () => ({}))

const LATENCY_MS = 20
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

let stored: FileRow | null
let saveResult: boolean[] = []
const saveCalls: string[] = []
// set by a test that steps through the saves itself: each save waits for its release
let held: Array<() => void> | null = null
// set by a test to answer the next list read later, with the row as it was when the read was asked for
let holdNextRead = false
let releaseRead: () => void = () => undefined
beforeEach(() => {
  saveResult = []
  saveCalls.length = 0
  held = null
  holdNextRead = false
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
    if (command === 'describe_files') {
      const found = stored ? [{ ...stored }] : []
      if (holdNextRead) {
        holdNextRead = false
        await new Promise<void>((resolve) => (releaseRead = resolve))
      }
      return found
    }
    if (command === 'save_metadata') {
      saveCalls.push(`${args.category}/${args.contentType}`)
      await (held ? new Promise<void>((resolve) => held?.push(resolve)) : sleep(LATENCY_MS))
      if (!stored) return false
      const verdict = saveResult.shift()
      if (verdict === false) return false
      const generativeAi = (args.generativeAi as boolean | null) ?? stored.generativeAi
      let title = args.title as string
      // like the backend: a change of the tick adds or takes off the title label
      if (generativeAi !== stored.generativeAi) title = generativeAi ? `${title} AI` : title.replace(/ AI$/, '')
      stored = {
        ...stored,
        title,
        generativeAi,
        keywords: args.keywords as string[],
        category: args.category as string,
        contentType: (args.contentType as FileRow['contentType'] | null) ?? stored.contentType,
        fictional: (args.fictional as boolean | null) ?? stored.fictional,
      }
      return true
    }
    if (command === 'image_sizes') return []
    return null
  })
})

afterEach(cleanup)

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

const none = () => undefined

/** The card wired to the hook as the Describe page does it. */
function Card() {
  const { rows, actions } = useDescribe(true)
  return (
    <MetaPanel
      row={rows[0] ?? null}
      dims={{}}
      hasPrev={false}
      hasNext={false}
      onSave={actions.save}
      onStatus={none}
      onApprove={none}
      onStep={none}
      caption={{ models: [], model: '', running: false, onModel: none, onRun: none }}
    />
  )
}

const settle = () => act(() => sleep(0))
const titleInput = () => screen.getAllByRole<HTMLInputElement>('textbox')[0]
const box = (name: string) => screen.getByRole<HTMLInputElement>('checkbox', { name })
const fictional = () => box('Вымышленные люди и объекты')

/** The card on screen, with every save from here on waiting until the returned function releases the next one. */
async function renderHeldCard(row: Partial<FileRow>) {
  stored = stored && { ...stored, ...row }
  const saves: Array<() => void> = (held = [])
  render(<Card />)
  await settle()
  return async () => {
    saves.shift()?.()
    await settle()
  }
}

/** Types a title and leaves the field, which saves it. */
async function typeAndLeave(title: string) {
  fireEvent.change(titleInput(), { target: { value: title } })
  fireEvent.focusOut(titleInput())
  await settle()
}

/** A list read asked for now and answered when the returned function is called. */
function heldRead() {
  holdNextRead = true
  act(() => {
    window.dispatchEvent(new Event(DATA_CHANGED_EVENT))
  })
  return async () => {
    releaseRead()
    await settle()
  }
}

describe('useDescribe with the card', () => {
  test('a tick made while an earlier save runs is not shown unticked, so the next click takes it off', async () => {
    const releaseSave = await renderHeldCard({ fictional: false })

    // a first save is under way when the box is ticked, so its refresh brings the row from before the tick
    await typeAndLeave('Typed')
    fireEvent.click(fictional())
    await releaseSave() // the first save is stored and refreshed, the tick's save still runs
    expect(stored?.title).toBe('Typed')
    expect(stored?.fictional).toBe(false)
    expect(fictional().checked).toBe(true)

    fireEvent.click(fictional())
    await releaseSave()
    await releaseSave()
    expect(stored?.fictional).toBe(false)
    expect(fictional().checked).toBe(false)
  })

  test('the typed title stays until the last save, then the stored one shows; a later tick keeps its label', async () => {
    const releaseSave = await renderHeldCard({ generativeAi: false, fictional: false })

    await typeAndLeave('Typed')
    fireEvent.click(box('Generative AI'))
    expect(titleInput().value).toBe('Typed')
    await releaseSave()
    expect(titleInput().value).toBe('Typed')
    fireEvent.click(fictional()) // before the stored title arrived: the typed one must not go out again
    await releaseSave()
    await releaseSave()
    expect(stored?.title).toBe('Typed AI')
    expect(titleInput().value).toBe('Typed AI')
  })

  test('a failed last save brings back the stored row', async () => {
    const releaseSave = await renderHeldCard({ fictional: false })

    saveResult = [false]
    fireEvent.click(fictional())
    await settle()
    stored = stored && { ...stored, title: 'Elsewhere' }
    await releaseSave()
    expect(fictional().checked).toBe(false)
    expect(titleInput().value).toBe('Elsewhere')
  })

  test('a read asked for before a save and answered after it is dropped', async () => {
    const releaseSave = await renderHeldCard({ fictional: false })

    const answerRead = heldRead()
    fireEvent.click(fictional())
    await settle()
    await releaseSave()
    await answerRead()
    expect(fictional().checked).toBe(true)
  })

  test('a read asked for while a save runs and answered after it is dropped', async () => {
    const releaseSave = await renderHeldCard({ fictional: false })

    fireEvent.click(fictional())
    await settle()
    const answerRead = heldRead()
    await releaseSave()
    await answerRead()
    expect(fictional().checked).toBe(true)
  })
})
