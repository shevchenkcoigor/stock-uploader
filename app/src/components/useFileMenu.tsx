import { useCallback, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react'
import { filesApi } from '../lib/api'
import { ContextMenu, type MenuItem } from './ContextMenu'

/** Where a menu opens for a mouse event, or for the element itself when the key opened it. */
export function menuPoint(event: { clientX: number; clientY: number; currentTarget: Element }, byKey = false) {
  if (!byKey) return { x: event.clientX, y: event.clientY }
  const box = event.currentTarget.getBoundingClientRect()
  return { x: box.left + box.width / 2, y: box.top + box.height / 2 }
}

interface FileMenuState {
  x: number
  y: number
  path: string
}

/** Opens the file in the default viewer; a failure goes to `onError`. */
export function openFile(path: string, onError?: (reason: string) => void) {
  void filesApi.open(path).catch((reason) => onError?.(String(reason)))
}

/** The file menu items: open, show in the folder, copy the path. Failures go to `onError` when given. */
export function fileMenuItems(path: string, onError?: (reason: string) => void): MenuItem[] {
  const fail = (reason: unknown) => onError?.(String(reason))
  return [
    { label: 'Открыть', onSelect: () => openFile(path, onError) },
    { label: 'Показать в папке', onSelect: () => void filesApi.reveal(path).catch(fail) },
    { label: 'Скопировать путь', onSelect: () => void navigator.clipboard.writeText(path).catch(fail) },
  ]
}

/** State and rendering of the file menu for a list: spread `open(path)` on a row, render `menu` once. */
export function useFileMenu(onError?: (reason: string) => void) {
  const [state, setState] = useState<FileMenuState | null>(null)
  const close = useCallback(() => setState(null), [])
  const open = (path: string) => (event: ReactMouseEvent) => {
    event.preventDefault()
    event.stopPropagation()
    setState({ ...menuPoint(event), path })
  }
  /** The same for the keyboard: the ContextMenu key or Shift+F10 on a focused item. */
  const openByKey = (path: string) => (event: ReactKeyboardEvent) => {
    if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
    event.preventDefault()
    setState({ ...menuPoint({ clientX: 0, clientY: 0, currentTarget: event.currentTarget }, true), path })
  }
  const menu = state && <ContextMenu x={state.x} y={state.y} items={fileMenuItems(state.path, onError)} onClose={close} />
  return { open, openByKey, menu }
}
