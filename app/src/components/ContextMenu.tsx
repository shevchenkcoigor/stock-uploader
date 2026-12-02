import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'

export interface MenuItem {
  label: string
  onSelect: () => void
}

interface Props {
  x: number
  y: number
  items: MenuItem[]
  onClose: () => void
}

const EDGE = 4

/** A menu at the cursor. Closes on a pick, Escape, a click outside, scrolling, resizing and window blur.
 *  Arrow keys, Home and End move between items; focus goes to the first item when it opens. */
export function ContextMenu({ x, y, items, onClose }: Props) {
  const list = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState({ left: x, top: y })

  // Focus goes back to where it was when the menu closes (a pick, Escape or an outside click).
  // Declared first: it must read the focus before the layout effect below moves it into the menu.
  useLayoutEffect(() => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null
    return () => {
      if (before?.isConnected) before.focus()
    }
  }, [])

  // Keep the menu inside the window: measure it, then shift it back from the right and bottom edges.
  useLayoutEffect(() => {
    const box = list.current?.getBoundingClientRect()
    if (!box) return
    setPosition({
      left: Math.max(EDGE, Math.min(x, window.innerWidth - box.width - EDGE)),
      top: Math.max(EDGE, Math.min(y, window.innerHeight - box.height - EDGE)),
    })
    list.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus()
  }, [x, y])

  useEffect(() => {
    const outside = (event: MouseEvent) => {
      if (!list.current?.contains(event.target as Node)) onClose()
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      onClose()
    }
    document.addEventListener('mousedown', outside)
    document.addEventListener('contextmenu', outside)
    document.addEventListener('keydown', escape)
    window.addEventListener('scroll', onClose, true)
    window.addEventListener('wheel', onClose, { passive: true })
    window.addEventListener('resize', onClose)
    window.addEventListener('blur', onClose)
    return () => {
      document.removeEventListener('mousedown', outside)
      document.removeEventListener('contextmenu', outside)
      document.removeEventListener('keydown', escape)
      window.removeEventListener('scroll', onClose, true)
      window.removeEventListener('wheel', onClose)
      window.removeEventListener('resize', onClose)
      window.removeEventListener('blur', onClose)
    }
  }, [onClose])

  const move = (event: ReactKeyboardEvent) => {
    const buttons = Array.from(list.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])
    const at = buttons.indexOf(document.activeElement as HTMLElement)
    const target = {
      ArrowDown: (at + 1) % buttons.length,
      ArrowUp: (at - 1 + buttons.length) % buttons.length,
      Home: 0,
      End: buttons.length - 1,
    }[event.key]
    if (target === undefined) return
    event.preventDefault()
    buttons[target]?.focus()
  }

  return (
    <div
      ref={list}
      role="menu"
      onKeyDown={move}
      onContextMenu={(event) => event.preventDefault()}
      style={position}
      className="fixed z-50 min-w-48 rounded-md border border-line bg-surface py-1 shadow-lg"
    >
      {items.map((item) => (
        <button
          key={item.label}
          type="button"
          role="menuitem"
          onClick={() => {
            onClose()
            item.onSelect()
          }}
          className="flex w-full items-center px-3 py-1.5 text-left text-sm outline-none hover:bg-sunken focus-visible:bg-sunken"
        >
          {item.label}
        </button>
      ))}
    </div>
  )
}
