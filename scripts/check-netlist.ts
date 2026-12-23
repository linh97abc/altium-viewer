/**
 * Compare the netlist built from the schematics with the nets stored on the
 * pads of the project's own PCB. Usage: node scripts/check-netlist.ts <project.PrjPcb> [-v]
 */
import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import { AltiumProject } from '../src/core/project.ts'

const [path, flag] = process.argv.slice(2)
if (!path) throw new Error('Give the path of a .PrjPcb')
const project = await AltiumProject.open(path, async (p) => new Uint8Array(await readFile(p)))
const info = project.info()
console.log(
  `\n## ${basename(path)}: scope=${info.scope} sheets=${info.sheets.length} comps=${info.components} nets=${info.nets}`,
)
for (const warning of info.warnings) console.log(`   ! ${warning}`)

const schematic = new Map<string, string>()
project.nets.forEach((net, i) => {
  for (const pin of net.pins) schematic.set(`${pin.designator}.${pin.pin}`, `${i}:${net.name}`)
})

for (const [index, pcbPath] of project.pcbPaths.entries()) {
  const pcb = await project.pcb(index).catch((error) => {
    console.log(`   PCB ${basename(pcbPath)}: ${error.message}`)
  })
  if (!pcb) continue
  const board = new Map<string, string>()
  for (const pad of pcb.pads) {
    const designator = pcb.components[pad.component]?.designator
    if (!designator || !pad.number) continue
    const key = `${designator}.${pad.number}`
    if (!schematic.has(key)) continue
    // Several pads may share a number (thermal vias, paste windows) and only some carry the net.
    if (pad.net >= 0) board.set(key, pcb.nets[pad.net]!.replaceAll('\\', ''))
    else if (!board.has(key)) board.set(key, `none:${key}`)
  }
  const group = (source: Map<string, string>) => {
    const groups = new Map<string, string[]>()
    for (const key of [...board.keys()].sort()) {
      const net = source.get(key)!
      groups.set(net, [...(groups.get(net) ?? []), key])
    }
    return groups
  }
  const left = group(schematic)
  const right = group(board)
  let same = 0
  let named = 0
  const problems = new Map<string, string>()
  for (const [key, net] of board) {
    const mine = schematic.get(key)!
    if (left.get(mine)!.join() === right.get(net)!.join()) {
      same++
      if (net.startsWith('none:') || mine.slice(mine.indexOf(':') + 1).toUpperCase() === net.toUpperCase()) named++
      else problems.set(`name ${mine} ≠ ${net}`, key)
    } else problems.set(`split ${mine} (${left.get(mine)!.length}) ≠ ${net} (${right.get(net)!.length})`, key)
  }
  const percent = (n: number) => ((100 * n) / Math.max(board.size, 1)).toFixed(1)
  console.log(`   ${basename(pcbPath)}: pads=${board.size} same-net=${percent(same)}% same-name=${percent(named)}%`)
  if (flag) for (const [problem, key] of [...problems].slice(0, 25)) console.log(`     ${problem}  e.g. ${key}`)
}
