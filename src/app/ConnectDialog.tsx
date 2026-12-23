import { useEffect, useRef, useState } from 'react'
import { copyText, mcpServerPath } from './backend.ts'

function Copyable({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <div className="copyable">
      <pre>{text}</pre>
      <button
        type="button"
        onClick={() =>
          copyText(text).then(() => {
            setCopied(true)
            setTimeout(() => setCopied(false), 1500)
          })
        }
      >
        {copied ? 'Copied' : 'Copy'}
      </button>
    </div>
  )
}

export function ConnectDialog({ project, onClose }: { project: string | undefined; onClose(): void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [server, setServer] = useState('altium-mcp.mjs')
  useEffect(() => {
    dialog.current?.showModal()
    mcpServerPath().then(setServer, () => {})
  }, [])
  const args = project ? [server, project] : [server]
  const config = { mcpServers: { altium: { command: 'node', args } } }
  return (
    <dialog
      ref={dialog}
      onClose={onClose}
      onPointerDown={(event) => {
        // The title bar is out of reach while the dialog is open, so a click outside must at least close it.
        const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect()
        const { clientX: x, clientY: y } = event
        if (x < left || x > right || y < top || y > bottom) event.currentTarget.close()
      }}
    >
      <h2>Connect Claude Code</h2>
      <p>
        Claude Code can read the sheets, components, nets, BOM and drawings of {project ? 'the open project' : 'Altium projects'}.
        It never changes your files. Requires Node.js 20 or later.
      </p>
      <h3>Run this command in a terminal</h3>
      <Copyable text={`claude mcp add altium -- node ${args.map((a) => `"${a}"`).join(' ')}`} />
      <h3>Or save this as .mcp.json in your working folder</h3>
      <Copyable text={JSON.stringify(config, null, 2)} />
      <form method="dialog">
        <button type="submit" className="primary">
          Close
        </button>
      </form>
    </dialog>
  )
}
