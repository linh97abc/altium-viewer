import { invoke, isTauri } from '@tauri-apps/api/core'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { open } from '@tauri-apps/plugin-dialog'
import type { Board3d } from '../core/board3d.ts'
import type { Issue } from '../core/checks/issue.ts'
import type { Net } from '../core/netlist.ts'
import type { PcbModel, PcbRenderOptions } from '../core/pcb-model.ts'
import type { Component, ProjectInfo } from '../core/project.ts'
import type { Sheet } from '../core/sheet.ts'
import ProjectWorker from './project.worker.ts?worker'
import { connect } from './rpc.ts'
import type { StepMesh } from './step.worker.ts'
import StepWorker from './step.worker.ts?worker'

export interface OpenProject {
  info: ProjectInfo
  sheets: Sheet[]
  components: Component[]
  nets: Net[]
}

async function readDocument(path: string): Promise<Uint8Array> {
  if (isTauri()) return new Uint8Array(await invoke<ArrayBuffer>('read_document', { path }))
  throw new Error('files can only be read inside the app')
}

const call = connect(new ProjectWorker(), { read: readDocument })

export const openProject = (path: string) => call<OpenProject>('open', path)
export const sheetSvg = (index: number) => call<string>('sheetSvg', index)
export const checkProject = () => call<Issue[]>('check')
export const loadPcb = (index: number) => call<PcbModel>('pcb', index)
export const pcbSvg = (index: number, options: PcbRenderOptions) => call<string>('pcbSvg', index, options)
export const loadBoard3d = (index: number) => call<Board3d>('board3d', index)

let steps: ReturnType<typeof connect> | undefined
export async function loadModel(pcb: number, id: string): Promise<StepMesh> {
  // The STEP converter is 7 MB of WebAssembly: start it only once a 3D view needs it.
  steps ??= connect(new StepWorker(), {})
  return steps<StepMesh>('convert', await call<Uint8Array>('model', pcb, id))
}

export const startupPath = () => (isTauri() ? invoke<string | null>('startup_path') : Promise.resolve(null))
export const mcpServerPath = () => invoke<string>('mcp_server_path')
export const schematicEditorPath = () => invoke<string | null>('schematic_editor_path')

export const copyText = (text: string) => invoke<void>('copy_text', { text })
export const copyImage = (png: Uint8Array) => invoke<void>('copy_image', png)

export const pickProject = () =>
  open({
    title: 'Open Altium project',
    filters: [{ name: 'Altium', extensions: ['PrjPcb', 'PRJPCB', 'PrjPCB', 'prjpcb', 'SchDoc', 'SCHDOC', 'schdoc', 'PcbDoc', 'PCBDOC', 'pcbdoc'] }],
  })

export function onFileDrop(handler: (path: string) => void): () => void {
  if (!isTauri()) return () => {}
  const stop = getCurrentWebview().onDragDropEvent(({ payload }) => {
    if (payload.type !== 'drop') return
    const path = payload.paths.find((p) => /\.prjpcb$/i.test(p)) ?? payload.paths.find((p) => /\.(schdoc|pcbdoc)$/i.test(p))
    if (path) handler(path)
  })
  return () => void stop.then((unlisten) => unlisten())
}

/** Not seen in the window itself, but in the task bar and the window switcher. */
export const setTitle = (title: string) => {
  if (isTauri()) void getCurrentWindow().setTitle(title)
}

export const hasWindowControls = isTauri()
export const minimizeWindow = () => void getCurrentWindow().minimize()
export const toggleMaximized = () => void getCurrentWindow().toggleMaximize()
export const closeWindow = () => void getCurrentWindow().close()

/** Maximizing and tiling are only seen as a change of size. */
export function onFrameChange(handler: (maximized: boolean, round: boolean) => void): () => void {
  const current = getCurrentWindow()
  const report = () =>
    void Promise.all([current.isMaximized(), invoke<boolean>('has_round_corners')]).then((frame) => handler(...frame))
  report()
  const stop = current.onResized(report)
  return () => void stop.then((unlisten) => unlisten())
}
