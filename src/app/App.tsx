import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Issue } from '../core/checks/issue.ts'
import { type Box, boxOf, type Pt, SHEET_MARGIN } from '../core/geometry.ts'
import { focusBox, sheetOverlay } from '../core/highlight.ts'
import { defaultLayersOf, type PcbModel } from '../core/pcb-model.ts'
import {
  checkProject,
  copyImage,
  copyText,
  loadPcb,
  type OpenProject,
  onFileDrop,
  openProject,
  pcbSvg,
  pickProject,
  setTitle,
  sheetSvg,
  startupPath,
} from './backend.ts'
import { Board3dView } from './Board3dView.tsx'
import { Canvas2d, type Canvas2dHandle } from './Canvas2d.tsx'
import { ChecksPanel } from './ChecksPanel.tsx'
import { type Assistant, ConnectDialog } from './ConnectDialog.tsx'
import { type CopyItem, CopyMenu } from './CopyMenu.tsx'
import { componentPins, componentText, type Measure, netPins, textAt } from './copy.ts'
import type { Net } from '../core/netlist.ts'
import type { Component } from '../core/project.ts'
import { ComponentPanel, NetPanel } from './Inspector.tsx'
import { componentAt, netAt, pickOnPcb, pickOnSheet, type Selection } from './pick.ts'
import { TitleBar } from './TitleBar.tsx'
import { counted } from './words.ts'

type View = { kind: 'sheet' | 'pcb' | '3d'; index: number }
type Tab = 'documents' | 'components' | 'nets' | 'checks'

const RECENT_KEY = 'recent-projects'
const baseName = (path: string) => path.split(/[\\/]/).pop()!
const shorten = (text: string) => {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > 42 ? `${line.slice(0, 40)}…` : line
}

let ruler: CanvasRenderingContext2D | null | undefined
const measureText: Measure = (text, { family, size, bold, italic }) => {
  ruler ??= document.createElement('canvas').getContext('2d')
  if (!ruler) return text.length * size * 0.5
  ruler.font = `${italic ? 'italic ' : ''}${bold ? 'bold ' : ''}${size}px "${family.replaceAll('"', '')}", serif`
  return ruler.measureText(text).width
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

function readRecent(): string[] {
  try {
    const list = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]')
    return Array.isArray(list) ? list.filter((p) => typeof p === 'string') : []
  } catch {
    return []
  }
}

/**
 * Result of the latest call only; earlier ones that finish late are dropped.
 * A change in `subject` clears the value at once, a change in `details` keeps
 * showing the old one until the new one is there.
 */
function useLatest<T>(
  load: (() => Promise<T>) | undefined,
  subject: unknown[],
  details: unknown[],
  onError: (message: string) => void,
): T | undefined {
  const [state, setState] = useState<{ subject: unknown[]; value: T }>()
  // biome-ignore lint/correctness/useExhaustiveDependencies: the caller lists what the load depends on
  useEffect(() => {
    if (!load) return setState(undefined)
    let live = true
    load().then(
      (value) => live && setState({ subject, value }),
      (error) => live && onError(messageOf(error)),
    )
    return () => {
      live = false
    }
  }, [...subject, ...details])
  return state?.subject.every((part, i) => part === subject[i]) ? state.value : undefined
}

export function App() {
  const [project, setProject] = useState<OpenProject>()
  const [view, setView] = useState<View>()
  const [selection, setSelection] = useState<Selection>()
  const [focus, setFocus] = useState(0)
  /** The problem being looked at, while nothing is selected. */
  const [issue, setIssue] = useState<Issue>()
  const [tab, setTab] = useState<Tab>('documents')
  /** The checks take a moment on a large project, so they wait until they are asked for. */
  const [checking, setChecking] = useState(false)
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [recent, setRecent] = useState(readRecent)
  const [connecting, setConnecting] = useState<Assistant>()
  const [notice, setNotice] = useState<{ text: string; failed?: boolean }>()
  const [menu, setMenu] = useState<{ at: Pt; items: CopyItem[] }>()
  const [layers, setLayers] = useState<string[]>([])
  const [flipped, setFlipped] = useState(false)
  const canvas = useRef<Canvas2dHandle>(null)
  const search = useRef<HTMLInputElement>(null)
  const opening = useRef(0)

  const open = useCallback(async (path: string, keepView = false) => {
    const turn = ++opening.current
    setBusy(`Opening ${baseName(path)}…`)
    setError('')
    try {
      const next = await openProject(path)
      if (turn !== opening.current) return
      setProject(next)
      // After a reload the problem may be gone, or elsewhere.
      setIssue(undefined)
      setTitle(`${next.info.name} – Altium Viewer`)
      setView((old) => {
        const count = { sheet: next.info.sheets.length, pcb: next.info.pcbs.length, '3d': next.info.pcbs.length }
        if (keepView && old && old.index < count[old.kind]) return { ...old }
        return next.info.sheets.length ? { kind: 'sheet', index: 0 } : { kind: 'pcb', index: 0 }
      })
      if (!keepView) {
        setSelection(undefined)
        setQuery('')
        setTab('documents')
        setChecking(false)
      }
      setRecent((old) => {
        const list = [path, ...old.filter((p) => p !== path)].slice(0, 8)
        localStorage.setItem(RECENT_KEY, JSON.stringify(list))
        return list
      })
    } catch (reason) {
      if (turn === opening.current) setError(`Could not open ${baseName(path)}: ${messageOf(reason)}`)
    } finally {
      if (turn === opening.current) setBusy('')
    }
  }, [])
  const pick = useCallback(async () => {
    const path = await pickProject()
    if (path) await open(path)
  }, [open])

  useEffect(() => {
    void startupPath().then((path) => {
      if (path) return open(path)
    })
    return onFileDrop(open)
  }, [open])

  const issues = useLatest(project && checking ? checkProject : undefined, [project, checking], [], setError)

  const onBoard = view?.kind === 'pcb' || view?.kind === '3d'
  const pcb = useLatest<PcbModel>(onBoard ? () => loadPcb(view.index) : undefined, [project, onBoard, view?.index], [], setError)
  // biome-ignore lint/correctness/useExhaustiveDependencies: each board starts with its own default layers
  useEffect(() => setLayers(pcb ? defaultLayersOf(pcb.layers) : []), [pcb])

  const sheetIndex = view?.kind === 'sheet' ? view.index : -1
  const sheet = project?.sheets[sheetIndex]
  const sheetDrawing = useLatest(sheet ? () => sheetSvg(sheetIndex) : undefined, [project, sheetIndex], [], setError)
  const showsPcb = view?.kind === 'pcb' && pcb !== undefined && layers.length > 0
  const side = flipped ? 'bottom' : 'top'
  const pcbDrawing = useLatest(
    showsPcb ? () => pcbSvg(view.index, { layers, side }) : undefined,
    [pcb, showsPcb],
    [layers, side],
    setError,
  )

  const component = useMemo(
    () => (selection?.kind === 'component' ? project?.components.find((c) => c.designator === selection.name) : undefined),
    [project, selection],
  )
  const nets = useMemo(() => {
    if (selection?.kind !== 'net' || !project) return []
    const key = selection.name.toUpperCase()
    return project.nets.filter((net) => net.name.toUpperCase() === key)
  }, [project, selection])

  const spotlightOptions = useMemo(() => {
    if (!pcb || !selection) return undefined
    const key = selection.name.toUpperCase()
    if (selection.kind === 'net') {
      const index = pcb.nets.findIndex((name) => name.toUpperCase() === key)
      return index < 0 ? undefined : { onlyNets: [index] }
    }
    const part = pcb.components.find((c) => c.designator.toUpperCase() === key)
    return part && { onlyComponents: [part.index] }
  }, [pcb, selection])
  const spotlight = useLatest(
    showsPcb && spotlightOptions ? () => pcbSvg(view.index, { layers, side, ...spotlightOptions }) : undefined,
    [pcb, showsPcb, spotlightOptions],
    [layers, side],
    setError,
  )

  /** Select from a list or a link: show where it is, not only that it is selected. */
  const go = useCallback(
    (next: Selection) => {
      select(next)
      setFocus((n) => n + 1)
      if (!project || view?.kind !== 'sheet') return
      const key = next.name.toUpperCase()
      const on =
        next.kind === 'component'
          ? project.components.find((c) => c.designator.toUpperCase() === key)?.places.map((p) => p.sheet)
          : project.nets.filter((n) => n.name.toUpperCase() === key).flatMap((n) => n.geometry.map((g) => g.sheet))
      if (on?.length && !on.includes(view.index)) setView({ kind: 'sheet', index: on[0]! })
    },
    [project, view],
  )

  const select = useCallback((next?: Selection) => {
    setIssue(undefined)
    setSelection(next)
  }, [])
  const showIssue = useCallback((next: Issue) => {
    setSelection(undefined)
    setIssue(next)
    if (next.sheet === undefined) return
    setView({ kind: 'sheet', index: next.sheet })
    setFocus((n) => n + 1)
  }, [])
  const spot = issue?.sheet === sheetIndex ? issue.at : undefined

  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when a focus is requested or its target appears
  useEffect(() => {
    if (!focus || !(selection || spot)) return
    if (sheet) {
      const box = focusBox(sheetIndex, component ? { components: [component] } : { nets, spot })
      if (box) {
        canvas.current?.focus({
          minX: box.minX + SHEET_MARGIN,
          maxX: box.maxX + SHEET_MARGIN,
          minY: sheet.height - box.maxY + SHEET_MARGIN,
          maxY: sheet.height - box.minY + SHEET_MARGIN,
        })
      }
    } else if (view?.kind === 'pcb' && pcb && selection) {
      const box = boxOnPcb(pcb, selection)
      if (box) {
        canvas.current?.focus({
          minX: box.minX - pcb.view.minX,
          maxX: box.maxX - pcb.view.minX,
          minY: pcb.view.maxY - box.maxY,
          maxY: pcb.view.maxY - box.minY,
        })
      }
    }
  }, [focus, sheetIndex, pcb, view?.kind])

  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(undefined), notice.failed ? 8000 : 2500)
    return () => clearTimeout(timer)
  }, [notice])

  const copy = useCallback((what: string, write: () => Promise<void>) => {
    write().then(
      () => setNotice({ text: `Copied ${what}` }),
      (reason) => setNotice({ text: `Could not copy: ${messageOf(reason)}`, failed: true }),
    )
  }, [])
  const copyWords = useCallback(
    (text: string, what = `“${shorten(text)}”`) => copy(what, () => copyText(text)),
    [copy],
  )
  const copyPicture = useCallback(
    (area?: Box) =>
      copy(area ? 'an image of the selected area' : 'an image of the drawing', async () => {
        // Encoding takes about a second; pasting before that would give the old clipboard.
        setNotice({ text: 'Creating the image…' })
        await copyImage(await canvas.current!.capture(area))
      }),
    [copy],
  )
  const valueOf = useCallback(
    (designator: string) => project?.components.find((c) => c.designator === designator)?.value ?? '',
    [project],
  )

  /** Offer everything under the pointer: a line of text, a net and a component can overlap. */
  const openMenu = (screen: Pt, found: { text?: string; net?: Net; component?: Component; name?: string }) => {
    const { text, net, component: part, name } = found
    const items: CopyItem[] = []
    const word = (label: string, value: string) => {
      if (value && !items.some((item) => item.preview === shorten(value))) {
        items.push({ label, preview: shorten(value), run: () => copyWords(value) })
      }
    }
    if (part) {
      word('Copy designator', part.designator)
      word('Copy value', part.value)
      word('Copy part number', part.partNumber)
      items.push({
        label: 'Copy pins and their nets',
        preview: `${part.designator}, ${counted(part.pins.length, 'pin')}`,
        run: () => copyWords(componentPins(part), `${counted(part.pins.length, 'pin')} of ${part.designator}`),
      })
    }
    if (net) {
      word('Copy net name', net.name)
      items.push({
        label: 'Copy pins on this net',
        preview: `${net.name}, ${counted(net.pins.length, 'pin')}`,
        run: () => copyWords(netPins(net, valueOf), `${counted(net.pins.length, 'pin')} on net ${net.name}`),
      })
    }
    if (name) word('Copy name', name)
    if (text) word('Copy this text', text)
    items.push({ label: 'Copy the whole drawing as an image', run: () => copyPicture() })
    const stage = document.querySelector('.stage')!.getBoundingClientRect()
    setMenu({ at: { x: screen.x + stage.left, y: screen.y + stage.top }, items })
  }

  const documents = useMemo<{ view: View; name: string; note: string }[]>(
    () =>
      project
        ? [
            ...project.info.sheets.map((s, index) => ({
              view: { kind: 'sheet' as const, index },
              name: s.name,
              note: s.components ? String(s.components) : '',
            })),
            ...project.info.pcbs.flatMap((p, index) => [
              { view: { kind: 'pcb' as const, index }, name: p.fileName.replace(/\.pcbdoc$/i, ''), note: 'PCB' },
              { view: { kind: '3d' as const, index }, name: p.fileName.replace(/\.pcbdoc$/i, ''), note: '3D' },
            ]),
          ]
        : [],
    [project],
  )

  const show = useCallback((next: View) => {
    // Choosing a document shows all of it, not the last item that was zoomed to.
    setFocus(0)
    setView(next)
  }, [])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const control = event.ctrlKey || event.metaKey
      const typing = event.target instanceof HTMLInputElement && event.target.type !== 'checkbox'
      const step = (by: number) => {
        const at = documents.findIndex((d) => d.view.kind === view?.kind && d.view.index === view.index)
        const next = documents[at + by]
        if (next) show(next.view)
      }
      // The menu and the dialog handle their own keys.
      if (menu || connecting) return
      if (control && event.key.toLowerCase() === 'c') {
        const field = event.target instanceof HTMLInputElement ? event.target : undefined
        const marked = field ? field.selectionStart !== field.selectionEnd : window.getSelection()?.toString()
        if (marked || !selection) return
        copyWords(component ? componentText(component) : selection.name)
      } else if (control && event.key.toLowerCase() === 'o') void pick()
      else if (control && event.key.toLowerCase() === 'f') search.current?.select()
      else if (event.key === 'F5' || (control && event.key.toLowerCase() === 'r')) {
        if (project) void open(project.info.path, true)
      } else if (event.key === 'Escape') select()
      else if (event.key === 'PageDown') step(1)
      else if (event.key === 'PageUp') step(-1)
      else if (!typing && !control && event.key.toLowerCase() === 'f') canvas.current?.fit()
      else return
      event.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [component, connecting, copyWords, documents, menu, open, pick, project, select, selection, show, view])

  const key = query.trim().toLowerCase()
  const listed = useMemo(() => {
    if (!project) return { components: [], nets: [] }
    const matches = (fields: string[]) => !key || fields.some((f) => f.toLowerCase().includes(key))
    return {
      components: project.components.filter((c) => matches([c.designator, c.value, c.footprint, c.description, c.libReference])),
      nets: project.nets.filter((n) => matches([n.name, ...n.aliases])),
    }
  }, [project, key])

  if (!project) {
    return (
      <>
        <TitleBar />
        <main className="welcome">
          <h1>Altium Viewer</h1>
          <p>Open a .PrjPcb file to view its schematics, PCB and 3D board. You can also drop a file on this window.</p>
          <button type="button" className="primary" onClick={pick} disabled={busy !== ''}>
            Open project…
          </button>
          {busy && <p role="status">{busy}</p>}
          {error && (
            <p role="alert" className="error">
              {error}
            </p>
          )}
          {recent.length > 0 && (
            <>
              <h2>Recent</h2>
              <ul>
                {recent.map((path) => (
                  <li key={path}>
                    <button type="button" className="row" onClick={() => open(path)}>
                      <strong>{baseName(path)}</strong>
                      <small>{path}</small>
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </main>
      </>
    )
  }

  const { info } = project
  const sheetNames = info.sheets.map((s) => s.name)
  const isSelected = (kind: Selection['kind'], name: string) => selection?.kind === kind && selection.name === name
  /** The board whose layers can be switched; without it the side panel is there only for a selection. */
  const layersOf = view?.kind === 'pcb' ? pcb : undefined
  const loading =
    busy ||
    (sheet && !sheetDrawing && 'Drawing the sheet…') ||
    (onBoard && !pcb && !error && 'Reading the PCB…') ||
    (showsPcb && !pcbDrawing && 'Drawing the PCB…')

  return (
    <div className="app">
      <TitleBar>
        <button type="button" onClick={pick} title="Ctrl+O">
          Open…
        </button>
        <button type="button" onClick={() => open(info.path, true)} title="Read the files from disk again (F5)">
          Reload
        </button>
        <h1 title={info.path}>{info.name}</h1>
        {view?.kind !== '3d' && (
          <button type="button" onClick={() => canvas.current?.fit()} title="F">
            Fit
          </button>
        )}
        <button type="button" onClick={() => setConnecting('claude')}>
          Connect Claude Code
        </button>
        <button type="button" onClick={() => setConnecting('gemini')} title="For Gemini in Google Antigravity">
          Connect Gemini
        </button>
      </TitleBar>

      <nav>
        <input
          ref={search}
          type="search"
          placeholder="Find components, nets (Ctrl+F)"
          aria-label="Find components, nets"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value)
            if (event.target.value && (tab === 'documents' || tab === 'checks')) setTab('components')
          }}
        />
        <div className="tabs" role="tablist">
          {(
            [
              ['documents', 'Files', documents.length],
              ['components', 'Components', listed.components.length],
              ['nets', 'Nets', listed.nets.length],
              ['checks', 'Checks', issues?.length],
            ] as const
          ).map(([name, label, count]) => (
            <button type="button" role="tab" key={name} aria-selected={tab === name} onClick={() => {
                setTab(name)
                if (name === 'checks') setChecking(true)
              }}
            >
              {label} {count !== undefined && <small>{count}</small>}
            </button>
          ))}
        </div>
        <ul>
          {tab === 'documents' &&
            documents.map((d) => (
              <li key={`${d.view.kind}${d.view.index}`}>
                <button
                  type="button"
                  className="row"
                  aria-current={view?.kind === d.view.kind && view.index === d.view.index}
                  onClick={() => show(d.view)}
                >
                  <span>{d.name}</span>
                  <small>{d.note}</small>
                </button>
              </li>
            ))}
          {tab === 'components' &&
            listed.components.map((c) => (
              <li key={c.designator}>
                <button
                  type="button"
                  className="row"
                  aria-current={isSelected('component', c.designator)}
                  onClick={() => go({ kind: 'component', name: c.designator })}
                >
                  <strong>{c.designator}</strong>
                  <span>{c.value}</span>
                </button>
              </li>
            ))}
          {tab === 'nets' &&
            listed.nets.map((n, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: separate nets may share a name
              <li key={i}>
                <button
                  type="button"
                  className="row"
                  aria-current={isSelected('net', n.name)}
                  onClick={() => go({ kind: 'net', name: n.name })}
                >
                  <span>{n.name}</span>
                  <small>{n.pins.length}</small>
                </button>
              </li>
            ))}
          {tab === 'checks' && <ChecksPanel issues={issues} current={issue} sheetNames={sheetNames} onShow={showIssue} />}
          {(tab === 'components' || tab === 'nets') && !listed[tab].length && <li className="empty">No results for “{query}”.</li>}
        </ul>
        {info.warnings.length > 0 && (
          <details className="warnings">
            <summary>{counted(info.warnings.length, 'warning')} about this project</summary>
            {info.warnings.map((warning) => (
              <p key={warning}>{warning}</p>
            ))}
          </details>
        )}
      </nav>

      <main className="stage">
        {sheet && (
          <Canvas2d
            ref={canvas}
            id={`${info.path}#sheet${sheetIndex}`}
            size={{ width: sheet.width + 2 * SHEET_MARGIN, height: sheet.height + 2 * SHEET_MARGIN }}
            svg={sheetDrawing}
            background="var(--desk)"
            onRegion={copyPicture}
            onMenu={(at, tolerance, screen) => {
              const point = { x: at.x - SHEET_MARGIN, y: sheet.height - at.y + SHEET_MARGIN }
              const note = sheet.notes.find(
                ({ box }) => point.x >= box.minX && point.x <= box.maxX && point.y >= box.minY && point.y <= box.maxY,
              )
              openMenu(screen, {
                text: note?.text ?? (sheetDrawing && textAt(sheetDrawing, at, measureText)),
                net: netAt(point, tolerance, sheetIndex, project.nets),
                component: componentAt(point, tolerance, sheetIndex, project.components),
              })
            }}
            onPick={(at, tolerance) =>
              select(
                pickOnSheet(
                  { x: at.x - SHEET_MARGIN, y: sheet.height - at.y + SHEET_MARGIN },
                  tolerance,
                  sheetIndex,
                  project.nets,
                  project.components,
                ),
              )
            }
          >
            <g
              // The overlay is built from numbers only, never from text in the file.
              // biome-ignore lint/security/noDangerouslySetInnerHtml: see above
              dangerouslySetInnerHTML={{
                __html: sheetOverlay(sheet, sheetIndex, component ? { components: [component] } : { nets, spot }),
              }}
            />
          </Canvas2d>
        )}
        {view?.kind === 'pcb' && pcb && (
          <Canvas2d
            ref={canvas}
            id={`${pcb.path}${flipped}`}
            size={{ width: pcb.view.maxX - pcb.view.minX, height: pcb.view.maxY - pcb.view.minY }}
            svg={pcbDrawing}
            spotlight={spotlightOptions && spotlight}
            mirror={flipped}
            background="#071a16"
            onRegion={copyPicture}
            onMenu={(at, tolerance, screen) => {
              const point = { x: at.x + pcb.view.minX, y: pcb.view.maxY - at.y }
              const found = pickOnPcb(point, tolerance, pcb, new Set(layers))
              const key = found?.name.toUpperCase()
              const net = found?.kind === 'net' ? project.nets.find((n) => n.name.toUpperCase() === key) : undefined
              const part =
                found?.kind === 'component' ? project.components.find((c) => c.designator.toUpperCase() === key) : undefined
              // Items that exist only on the board still have a name to copy.
              openMenu(screen, { net, component: part, name: net || part ? undefined : found?.name })
            }}
            onPick={(at, tolerance) =>
              select(pickOnPcb({ x: at.x + pcb.view.minX, y: pcb.view.maxY - at.y }, tolerance, pcb, new Set(layers)))
            }
          />
        )}
        {view?.kind === '3d' && pcb && (
          <Board3dView
            index={view.index}
            pcb={pcb}
            selected={selection?.kind === 'component' ? selection.name : undefined}
            onSelect={(name) => select(name ? { kind: 'component', name } : undefined)}
          />
        )}
        {loading && (
          <p className="status" role="status">
            {loading}
          </p>
        )}
        {notice && (
          <p className={notice.failed ? 'notice failed' : 'notice'} role="status">
            {notice.text}
          </p>
        )}
        {error && (
          <p className="status error" role="alert">
            {error}
            <button type="button" onClick={() => setError('')}>
              Dismiss
            </button>
          </p>
        )}
      </main>

      {(selection || layersOf) && (
        <aside>
          {layersOf && (
            <details className="layers" open={!selection}>
              <summary>Layers</summary>
              <label className="check">
                <input type="checkbox" checked={flipped} onChange={(event) => setFlipped(event.target.checked)} />
                View from the bottom
              </label>
              {layersOf.layers.map((layer) => (
                <label className="check" key={layer.id}>
                  <input
                    type="checkbox"
                    checked={layers.includes(layer.id)}
                    onChange={(event) =>
                      setLayers((old) => (event.target.checked ? [...old, layer.id] : old.filter((id) => id !== layer.id)))
                    }
                  />
                  {layer.name}
                </label>
              ))}
            </details>
          )}
          {component && <ComponentPanel component={component} sheetNames={sheetNames} onGo={go} />}
          {selection?.kind === 'component' && !component && (
            <section>
              <h2>{selection.name}</h2>
              <p>This component is only on the PCB, not in the schematic.</p>
            </section>
          )}
          {selection?.kind === 'net' && (
            <NetPanel
              name={selection.name}
              nets={nets}
              sheetNames={sheetNames}
              valueOf={valueOf}
              onGo={go}
              onSheet={(index) => {
                setView({ kind: 'sheet', index })
                setFocus((n) => n + 1)
              }}
            />
          )}
        </aside>
      )}
      {menu && <CopyMenu at={menu.at} items={menu.items} onClose={() => setMenu(undefined)} />}
      {connecting && <ConnectDialog assistant={connecting} project={info.path} onClose={() => setConnecting(undefined)} />}
    </div>
  )
}

function boxOnPcb(pcb: PcbModel, selection: Selection): Box | undefined {
  const key = selection.name.toUpperCase()
  if (selection.kind === 'component') return pcb.components.find((c) => c.designator.toUpperCase() === key)?.box
  const net = pcb.nets.findIndex((name) => name.toUpperCase() === key)
  if (net < 0) return undefined
  return boxOf([
    ...pcb.pads.filter((p) => p.net === net),
    ...pcb.vias.filter((v) => v.net === net),
    ...pcb.tracks.filter((t) => t.net === net).flatMap((t) => [t.from, t.to]),
  ])
}
