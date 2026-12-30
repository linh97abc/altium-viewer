import { useEffect, useRef, useState } from 'react'
import { copyText, mcpServerPath, schematicEditorPath } from './backend.ts'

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

export type Assistant = 'claude' | 'gemini'

interface Props {
  assistant: Assistant
  project: string | undefined
  onClose(): void
}

export function ConnectDialog({ assistant, project, onClose }: Props) {
  const name = assistant === 'gemini' ? 'Gemini' : 'Claude Code'
  const dialog = useRef<HTMLDialogElement>(null)
  const [server, setServer] = useState('altium-mcp.mjs')
  const [editor, setEditor] = useState<string | null>(null)
  useEffect(() => {
    dialog.current?.showModal()
    mcpServerPath().then(setServer, () => {})
    schematicEditorPath().then(setEditor, () => {})
  }, [])
  const args = project ? [server, project] : [server]
  const config = {
    mcpServers: {
      altium: { command: 'node', args },
      ...(editor ? { 'altium-edit': { command: editor, args: project ? [project] : [] } } : {}),
    },
  }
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
      <h2>Connect {name}{assistant === 'gemini' && ' in Antigravity'}</h2>
      <p>
        {name} can read the sheets, components, nets, BOM and drawings of {project ? 'the open project' : 'Altium projects'}.
        It never changes your files. Requires Node.js 20 or later.
      </p>
      {editor && (
        <p>
          The schematic editor is installed too. With it, {name} can change a copy of a schematic, and write the changes to the original
          once you agree.
        </p>
      )}
      {assistant === 'gemini' ? (
        <>
          <h3>Add this to the configuration of Antigravity</h3>
          <ol>
            <li>
              In the agent panel of Antigravity, open <b>…</b> › <b>MCP Servers</b> › <b>Manage MCP Servers</b> › <b>View raw config</b>. The
              file is <code>.gemini/config/mcp_config.json</code> in your user folder.
            </li>
            <li>If the file is empty, paste all of this. If it lists other servers already, add only the entries inside "mcpServers".</li>
            <li>Save the file, then close Antigravity completely and open it again.</li>
          </ol>
          <Copyable text={JSON.stringify(config, null, 2)} />
        </>
      ) : (
        <>
          <h3>{editor ? 'Run these commands in a terminal' : 'Run this command in a terminal'}</h3>
          <Copyable text={`claude mcp add altium -- node ${args.map((a) => `"${a}"`).join(' ')}`} />
          {editor && <Copyable text={`claude mcp add altium-edit ${[editor, ...(project ? [project] : [])].map((a) => `"${a}"`).join(' ')}`} />}
          <h3>Or save this as .mcp.json in your working folder</h3>
          <Copyable text={JSON.stringify(config, null, 2)} />
        </>
      )}
      <form method="dialog">
        <button type="submit" className="primary">
          Close
        </button>
      </form>
    </dialog>
  )
}
