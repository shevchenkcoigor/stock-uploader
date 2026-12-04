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
  generativeAi: true,
  fictional: true,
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

  test('a click in any editable cell selects the row', async () => {
    const handlers = table()
    const cells = [screen.getByText('Заголовок', { selector: 'span' }), screen.getByText('k', { selector: 'span' }), screen.getByLabelText('Категория'), screen.getByLabelText('Тип файла')]
    for (const cell of cells) {
      await userEvent.click(cell)
    }
    // the padding of the cell, not only its content
    await userEvent.click(screen.getByText('Заголовок', { selector: 'span' }).closest('td') as HTMLElement)
    expect(handlers.onSelect).toHaveBeenCalledTimes(cells.length + 1)
    expect(handlers.onSelect).toHaveBeenCalledWith('a.jpg', { meta: false, shift: false })
    expect(handlers.onOpen).not.toHaveBeenCalled()
  })

  test('a double click on a cell edits and does not open the image', async () => {
    const handlers = table()
    await userEvent.dblClick(screen.getByText('Заголовок', { selector: 'span' }))
    const input = screen.getByLabelText('Нет заголовка')
    expect(document.activeElement).toBe(input)
    await userEvent.dblClick(input)
    expect(handlers.onOpen).not.toHaveBeenCalled()
    await userEvent.dblClick(screen.getByLabelText('Тип файла'))
    expect(handlers.onOpen).not.toHaveBeenCalled()
  })

  test('selecting the row by a click keeps the editor open and focused', async () => {
    const handlers = table()
    await userEvent.dblClick(screen.getByText('Заголовок', { selector: 'span' }))
    const input = screen.getByLabelText('Нет заголовка')
    await userEvent.click(input)
    expect(handlers.onSelect).toHaveBeenCalled()
    expect(document.activeElement).toBe(input)
    await userEvent.clear(input)
    await userEvent.type(input, 'Новый{Enter}')
    expect(handlers.onSave).toHaveBeenCalledWith('a.jpg', 'Новый', ['k'], '')
  })

  test('changing a select still saves', async () => {
    const handlers = table()
    await userEvent.selectOptions(screen.getByLabelText('Тип файла'), 'illustration')
    expect(handlers.onSave).toHaveBeenCalledWith('a.jpg', 'Заголовок', ['k'], '', 'illustration')
    expect(handlers.onSelect).toHaveBeenCalled()
  })

  test('Shift and Cmd clicks in an open input or a select do not select with a modifier', async () => {
    const handlers = table()
    await userEvent.dblClick(screen.getByText('Заголовок', { selector: 'span' }))
    const input = screen.getByLabelText('Нет заголовка')
    const select = screen.getByLabelText('Категория')
    handlers.onSelect.mockClear()
    for (const target of [input, select]) {
      fireEvent.click(target, { shiftKey: true })
      fireEvent.click(target, { metaKey: true })
      fireEvent.click(target, { ctrlKey: true })
    }
    expect(handlers.onSelect).not.toHaveBeenCalled()
    fireEvent.click(select)
    expect(handlers.onSelect).toHaveBeenCalledWith('a.jpg', { meta: false, shift: false })
  })

  test('the status menu: open and pick call onStatus and do not select; the cell padding selects', async () => {
    const handlers = table()
    await userEvent.click(document.querySelector('[aria-haspopup="listbox"]') as HTMLElement)
    await userEvent.click(screen.getAllByRole('option').at(-1)!.querySelector('button') as HTMLElement)
    expect(handlers.onStatus).toHaveBeenCalled()
    expect(handlers.onSelect).not.toHaveBeenCalled()
    await userEvent.click(screen.getByLabelText('Категория').closest('tr')!.lastElementChild as HTMLElement)
    expect(handlers.onSelect).toHaveBeenCalledTimes(1)
  })

  test('the checkbox does not select or open', async () => {
    const handlers = table()
    await userEvent.dblClick(screen.getByLabelText('Отметить a.jpg'))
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
