// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { ContextMenu } from './ContextMenu'
import { useFileMenu } from './useFileMenu'

const invoke = vi.hoisted(() => vi.fn())
vi.mock('@tauri-apps/api/core', () => ({ invoke }))

afterEach(() => {
  cleanup()
  invoke.mockReset()
})

describe('ContextMenu', () => {
  test('runs the picked item and closes', async () => {
    const onClose = vi.fn()
    const onSelect = vi.fn()
    render(<ContextMenu x={10} y={10} items={[{ label: 'Один', onSelect }]} onClose={onClose} />)
    await userEvent.click(screen.getByRole('menuitem', { name: 'Один' }))
    expect(onSelect).toHaveBeenCalled()
    expect(onClose).toHaveBeenCalled()
  })

  test('focuses the first item and moves with arrows', async () => {
    const items = [
      { label: 'А', onSelect: vi.fn() },
      { label: 'Б', onSelect: vi.fn() },
    ]
    render(<ContextMenu x={0} y={0} items={items} onClose={vi.fn()} />)
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'А' }))
    await userEvent.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Б' }))
    await userEvent.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'А' }))
    await userEvent.keyboard('{ArrowUp}')
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Б' }))
  })

  test.each([
    ['Escape', () => userEvent.keyboard('{Escape}')],
    ['click outside', () => userEvent.click(document.body)],
    ['scroll', () => fireEvent.scroll(window)],
    ['blur', () => fireEvent.blur(window)],
  ])('closes on %s', async (_name, act) => {
    const onClose = vi.fn()
    render(<ContextMenu x={0} y={0} items={[{ label: 'А', onSelect: vi.fn() }]} onClose={onClose} />)
    await act()
    expect(onClose).toHaveBeenCalled()
  })
})

function Row({ path }: { path: string }) {
  const fileMenu = useFileMenu()
  return (
    <div>
      <p onContextMenu={fileMenu.open(path)}>строка</p>
      {fileMenu.menu}
    </div>
  )
}

describe('ContextMenu focus', () => {
  test('focus returns to the previous element on close, and Escape does not reach the page', async () => {
    const page = vi.fn()
    window.addEventListener('keydown', page)
    function Host() {
      const [shown, setShown] = useState(false)
      return (
        <div>
          <button type="button" onClick={() => setShown(true)}>
            открыть
          </button>
          {shown && <ContextMenu x={0} y={0} items={[{ label: 'А', onSelect: vi.fn() }]} onClose={() => setShown(false)} />}
        </div>
      )
    }
    render(<Host />)
    const trigger = screen.getByRole('button', { name: 'открыть' })
    await userEvent.click(trigger)
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'А' }))
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)
    expect(page).not.toHaveBeenCalled()
    window.removeEventListener('keydown', page)
  })
})

describe('useFileMenu', () => {
  beforeEach(() => {
    invoke.mockResolvedValue(undefined)
  })

  test('right click opens the menu and suppresses the native one', () => {
    render(<Row path="/r/a.jpg" />)
    const notCancelled = fireEvent.contextMenu(screen.getByText('строка'))
    expect(notCancelled).toBe(false)
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Открыть', 'Показать в папке', 'Скопировать путь'])
  })

  test('open and reveal call the commands with the path', async () => {
    render(<Row path="/r/a.jpg" />)
    fireEvent.contextMenu(screen.getByText('строка'))
    await userEvent.click(screen.getByRole('menuitem', { name: 'Открыть' }))
    expect(invoke).toHaveBeenCalledWith('open_path', { path: '/r/a.jpg' })
    fireEvent.contextMenu(screen.getByText('строка'))
    await userEvent.click(screen.getByRole('menuitem', { name: 'Показать в папке' }))
    expect(invoke).toHaveBeenCalledWith('reveal_path', { path: '/r/a.jpg' })
    expect(screen.queryByRole('menu')).toBeNull()
  })

  test('a failing command is reported through onError', async () => {
    const onError = vi.fn()
    invoke.mockRejectedValue('нет файла')
    function Bad() {
      const fileMenu = useFileMenu(onError)
      return (
        <div>
          <p onContextMenu={fileMenu.open('/r/x.jpg')}>строка</p>
          {fileMenu.menu}
        </div>
      )
    }
    render(<Bad />)
    fireEvent.contextMenu(screen.getByText('строка'))
    await userEvent.click(screen.getByRole('menuitem', { name: 'Показать в папке' }))
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith('нет файла'))
  })

  test('copies the path', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    render(<Row path="/r/a.jpg" />)
    fireEvent.contextMenu(screen.getByText('строка'))
    await userEvent.click(screen.getByRole('menuitem', { name: 'Скопировать путь' }))
    expect(writeText).toHaveBeenCalledWith('/r/a.jpg')
  })
})
