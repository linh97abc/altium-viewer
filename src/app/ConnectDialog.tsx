import { useEffect, useRef, useState } from 'react'
import { mcpServerPath } from './backend.ts'

function Copyable({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <div className="copyable">
      <pre>{text}</pre>
      <button
        type="button"
        onClick={() =>
          navigator.clipboard.writeText(text).then(() => {
            setCopied(true)
            setTimeout(() => setCopied(false), 1500)
          })
        }
      >
        {copied ? 'Đã chép' : 'Chép'}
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
    <dialog ref={dialog} onClose={onClose}>
      <h2>Kết nối Claude Code</h2>
      <p>
        Claude Code đọc được sheet, linh kiện, net, BOM và hình vẽ của {project ? 'project đang mở' : 'project Altium'}. Chỉ đọc,
        không sửa file. Cần có Node.js 20 trở lên.
      </p>
      <h3>Chạy lệnh này trong terminal</h3>
      <Copyable text={`claude mcp add altium -- node ${args.map((a) => `"${a}"`).join(' ')}`} />
      <h3>Hoặc lưu thành .mcp.json ở thư mục làm việc</h3>
      <Copyable text={JSON.stringify(config, null, 2)} />
      <form method="dialog">
        <button type="submit" className="primary">
          Đóng
        </button>
      </form>
    </dialog>
  )
}
