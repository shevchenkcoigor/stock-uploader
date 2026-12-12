// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { FileRow } from '../../lib/api'
import { MetaPanel } from './MetaPanel'

vi.mock('../../lib/api', () => ({ filesApi: { thumbnail: () => Promise.resolve(null) } }))

afterEach(cleanup)

const FICTIONAL = 'Вымышленные люди и объекты'

const row: FileRow = {
  filename: 'a.jpg', path: '/a.jpg', size: 1, title: 'A', keywords: [], category: '1',
  contentType: 'photo', generativeAi: true, fictional: false, status: 'review', error: null, updatedAt: '',
}

function card(file: FileRow) {
  const onSave = vi.fn()
  const nothing = () => undefined
  render(
    <MetaPanel
      row={file}
      dims={{}}
      hasPrev={false}
      hasNext={false}
      onSave={onSave}
      onStatus={nothing}
      onApprove={nothing}
      onStep={nothing}
      caption={{ models: [], model: '', running: false, onModel: nothing, onRun: nothing }}
    />,
  )
  return onSave
}

const box = (label: string) => screen.getByRole('checkbox', { name: label }) as HTMLInputElement

describe('MetaPanel AI ticks', () => {
  test('shows the fictional box unticked under Generative AI and saves a tick', async () => {
    const onSave = card(row)
    expect(box('Generative AI').checked).toBe(true)
    expect(box(FICTIONAL).checked).toBe(false)
    await userEvent.setup().click(box(FICTIONAL))
    expect(onSave).toHaveBeenCalledWith('a.jpg', { ticks: { fictional: true } })
  })

  test('hides the fictional box without Generative AI', async () => {
    card({ ...row, generativeAi: false, fictional: true })
    expect(screen.queryByRole('checkbox', { name: FICTIONAL })).toBeNull()
    await userEvent.setup().click(box('Generative AI'))
    expect(box(FICTIONAL).checked).toBe(true)
  })
})
