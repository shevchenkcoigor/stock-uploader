// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { FileRow } from '../../lib/api'
import { FilesTable } from './FilesTable'
import { TilesGrid } from './TilesGrid'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn().mockResolvedValue(null) }))

afterEach(cleanup)

const row: FileRow = {
  filename: 'a.jpg',
  path: '/r/a.jpg',
  size: 1000,
  title: 'Заголовок',
  keywords: ['k'],
  category: '',
  contentType: 'photo',
  status: 'review',
  error: null,
  updatedAt: '',
}

function table() {
  const handlers = { onSelect: vi.fn(), onToggleMark: vi.fn(), onToggleAll: vi.fn(), onSort: vi.fn(), onSave: vi.fn(), onStatus: vi.fn(), onOpen: vi.fn(), onError: vi.fn() }
  render(
    <FilesTable
      rows={[row]}
      selected=""
      marked={new Set()}
      allState="none"
      dims={{}}
      thumbSide={40}
      sort={{ field: 'name', descending: false }}
      {...handlers}
    />,
  )
  return handlers
}

describe('FilesTable row', () => {
  test('a click on the file name cell selects the row', async () => {
    const handlers = table()
    await userEvent.click(screen.getByText('a.jpg'))
    expect(handlers.onSelect).toHaveBeenCalledWith('a.jpg', { meta: false, shift: false })
  })

  test('a double click opens the image', async () => {
    const handlers = table()
    await userEvent.dblClick(screen.getByText('a.jpg'))
    expect(handlers.onOpen).toHaveBeenCalledWith('/r/a.jpg')
  })

  test('editable cells and the checkbox do not select or open', async () => {
    const handlers = table()
    await userEvent.click(screen.getByLabelText('Категория'))
    await userEvent.dblClick(screen.getByLabelText('Тип файла'))
    await userEvent.click(screen.getByLabelText('Отметить a.jpg'))
    expect(handlers.onSelect).not.toHaveBeenCalled()
    expect(handlers.onOpen).not.toHaveBeenCalled()
    expect(handlers.onToggleMark).toHaveBeenCalledWith('a.jpg')
  })

  test('right click shows our menu, not on editable cells', () => {
    table()
    expect(fireEvent.contextMenu(screen.getByText('a.jpg'))).toBe(false)
    expect(screen.getByRole('menu')).toBeTruthy()
    cleanup()
    table()
    fireEvent.contextMenu(screen.getByLabelText('Категория'))
    expect(screen.queryByRole('menu')).toBeNull()
  })
})

describe('TilesGrid tile', () => {
  function grid() {
    const handlers = { onSelect: vi.fn(), onToggleMark: vi.fn(), onOpen: vi.fn(), onError: vi.fn() }
    render(<TilesGrid rows={[row]} selected="" marked={new Set()} tileSide={100} {...handlers} />)
    return handlers
  }

  test('click selects, double click opens, right click shows the menu', async () => {
    const handlers = grid()
    await userEvent.click(screen.getByText('a.jpg'))
    expect(handlers.onSelect).toHaveBeenCalled()
    await userEvent.dblClick(screen.getByText('a.jpg'))
    expect(handlers.onOpen).toHaveBeenCalledWith('/r/a.jpg')
    expect(fireEvent.contextMenu(screen.getByText('a.jpg'))).toBe(false)
    expect(screen.getByRole('menu')).toBeTruthy()
  })

  test('the checkbox does not select', async () => {
    const handlers = grid()
    await userEvent.click(screen.getByLabelText('Отметить a.jpg'))
    expect(handlers.onSelect).not.toHaveBeenCalled()
    expect(handlers.onToggleMark).toHaveBeenCalled()
  })
})
