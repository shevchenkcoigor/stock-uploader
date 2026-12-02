// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { LogPage } from './LogPage'

const invoke = vi.hoisted(() => vi.fn())
vi.mock('@tauri-apps/api/core', () => ({ invoke }))

const row = (id: number, message: string, filename: string | null = null) => ({
  id,
  at: '2026-12-01T10:00:00Z',
  command: 'portal_fill',
  level: 'info',
  filename,
  message,
})

beforeEach(() => {
  invoke.mockReset()
})
afterEach(cleanup)

function backend(rows: ReturnType<typeof row>[]) {
  invoke.mockImplementation(async (command: string) =>
    command === 'search_events' ? { rows, total: rows.length } : ['portal_fill'],
  )
}

describe('Log page', () => {
  test('shows a one-line event as plain text', async () => {
    backend([row(1, 'готово')])
    render(<LogPage active navigate={() => undefined} />)
    expect(await screen.findByText('готово')).toBeTruthy()
    expect(document.querySelector('details')).toBeNull()
  })

  test('collapses the steps of a multi-line portal event under its first line, in a scrolling block', async () => {
    backend([row(1, 'Портал: People, файлов 2: готово\nкатегория: People\nAI: отмечено\nSave work нажата')])
    render(<LogPage active navigate={() => undefined} />)
    const summary = await screen.findByText('Портал: People, файлов 2: готово')
    const details = summary.closest('details') as HTMLDetailsElement
    expect(details.open).toBe(false)
    const steps = details.querySelector('div') as HTMLElement
    expect(steps.textContent).toBe('категория: People\nAI: отмечено\nSave work нажата')
    expect(steps.className).toContain('max-h-64')
    expect(steps.className).toContain('overflow-y-auto')
    expect(steps.className).toContain('whitespace-pre-wrap')
  })
})
