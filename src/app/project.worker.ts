import { modelBytes, readBoard3d } from '../core/board3d.ts'
import type { PcbRenderOptions } from '../core/pcb-model.ts'
import { AltiumProject } from '../core/project.ts'
import { connect } from './rpc.ts'

let current: AltiumProject | undefined
const project = () => {
  if (!current) throw new Error('No project is open')
  return current
}

const call = connect(self as never, {
  async open(path: string) {
    current = await AltiumProject.open(path, (file) => call<Uint8Array>('read', file))
    return { info: current.info(), sheets: current.sheets, components: current.components, nets: current.nets }
  },
  sheetSvg: (index: number) => project().sheetSvg(index),
  check: () => project().check(),
  pcb: (index: number) => project().pcb(index),
  pcbSvg: (index: number, options: PcbRenderOptions) => project().pcbSvg(index, options),
  board3d: async (index: number) => readBoard3d(await project().pcbDocument(index), await project().pcb(index)),
  model: async (index: number, id: string) => modelBytes(await project().pcbDocument(index), id),
})
