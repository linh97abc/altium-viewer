import { type ReactNode, useEffect, useState } from 'react'
import { closeWindow, hasWindowControls, minimizeWindow, onFrameChange, toggleMaximized } from './backend.ts'

const windows = navigator.userAgent.includes('Windows')

function WindowControls() {
  const [maximized, setMaximized] = useState(false)
  useEffect(
    () =>
      onFrameChange((maximized, round) => {
        setMaximized(maximized)
        document.documentElement.classList.toggle('round', round)
      }),
    [],
  )
  const controls = [
    { label: 'Minimize', run: minimizeWindow, icon: 'M1 5.5h8' },
    maximized
      ? { label: 'Restore', run: toggleMaximized, icon: 'M1.5 3.5h5v5h-5zM3.5 3.5v-2h5v5h-2' }
      : { label: 'Maximize', run: toggleMaximized, icon: 'M1.5 1.5h7v7h-7z' },
    { label: 'Close', run: closeWindow, icon: 'M1.5 1.5l7 7M8.5 1.5l-7 7' },
  ]
  return (
    <div className={windows ? 'controls windows' : 'controls'}>
      {controls.map(({ label, run, icon }, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: "maximize" and "restore" are one button
        <button type="button" key={i} aria-label={label} title={label} onClick={run}>
          <svg viewBox="0 0 10 10" width="10" height="10" fill="none" stroke="currentColor" aria-hidden="true">
            <path d={icon} />
          </svg>
        </button>
      ))}
    </div>
  )
}

/** The window has no title bar of its own: this one moves it, and a double click maximizes it. */
export function TitleBar({ children }: { children?: ReactNode }) {
  return (
    <header data-tauri-drag-region="deep">
      {children}
      {hasWindowControls && <WindowControls />}
    </header>
  )
}
