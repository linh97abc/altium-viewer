import { useEffect, useRef } from 'react'
import type { Pt } from '../core/geometry.ts'

export interface CopyItem {
  label: string
  /** Shown next to the label, so it is clear what will be copied. */
  preview?: string
  run(): void
}

/** Context menu of copy commands. The browser closes it on Escape and on outside clicks. */
export function CopyMenu({ at, items, onClose }: { at: Pt; items: CopyItem[]; onClose(): void }) {
  const menu = useRef<HTMLDivElement>(null)
  const close = useRef(onClose)
  close.current = onClose

  // biome-ignore lint/correctness/useExhaustiveDependencies: placed again for every new right click
  useEffect(() => {
    const element = menu.current!
    element.showPopover()
    const { width, height } = element.getBoundingClientRect()
    element.style.left = `${Math.max(4, Math.min(at.x, window.innerWidth - width - 4))}px`
    element.style.top = `${Math.max(4, Math.min(at.y, window.innerHeight - height - 4))}px`
    element.querySelector('button')?.focus()
    const toggled = (event: Event) => {
      if ((event as ToggleEvent).newState === 'closed') close.current()
    }
    element.addEventListener('toggle', toggled)
    return () => element.removeEventListener('toggle', toggled)
  }, [at])

  return (
    <div
      ref={menu}
      popover="auto"
      role="menu"
      className="menu"
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
        if (!step) return
        event.preventDefault()
        const buttons = [...event.currentTarget.querySelectorAll('button')]
        const now = buttons.indexOf(document.activeElement as HTMLButtonElement)
        buttons[(now + step + buttons.length) % buttons.length]?.focus()
      }}
    >
      {items.map((item) => (
        <button
          type="button"
          role="menuitem"
          key={item.label}
          onClick={() => {
            item.run()
            menu.current?.hidePopover()
          }}
        >
          {item.label}
          {item.preview && <small>{item.preview}</small>}
        </button>
      ))}
    </div>
  )
}
