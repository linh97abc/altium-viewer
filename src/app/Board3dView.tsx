import { useEffect, useRef, useState } from 'react'
import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import type { Board3d, Body3d } from '../core/board3d.ts'
import type { Pt } from '../core/geometry.ts'
import type { PcbModel } from '../core/pcb-model.ts'
import { modelMatrix } from '../core/placement.ts'
import { loadBoard3d, loadModel, pcbSvg } from './backend.ts'
import type { StepMesh } from './step.worker.ts'
import { counted } from './words.ts'

interface Props {
  index: number
  pcb: PcbModel
  selected: string | undefined
  onSelect(designator: string | undefined): void
}

const MM = 0.0254
/** Vias are drawn as dots: cutting a thousand of them out of the board only costs time. */
const SMALLEST_CUT_HOLE = 0.65

const shapeOf = (points: Pt[]) => new THREE.Shape(points.map((p) => new THREE.Vector2(p.x, p.y)))

function boardMesh(board: Board3d): THREE.Mesh {
  const shape = shapeOf(board.outline)
  for (const cutout of board.cutouts) shape.holes.push(new THREE.Path(cutout.map((p) => new THREE.Vector2(p.x, p.y))))
  for (const hole of board.holes) {
    if (hole.diameter < SMALLEST_CUT_HOLE) continue
    const path = new THREE.Path()
    path.absarc(hole.x, hole.y, hole.diameter / 2, 0, Math.PI * 2)
    shape.holes.push(path)
  }
  const geometry = new THREE.ExtrudeGeometry(shape, { depth: board.thickness, bevelEnabled: false, curveSegments: 10 })
  geometry.translate(0, 0, -board.thickness)
  return new THREE.Mesh(geometry, [
    new THREE.MeshStandardMaterial({ color: '#14573f', roughness: 0.55 }),
    new THREE.MeshStandardMaterial({ color: '#b9a878', roughness: 0.9 }),
  ])
}

function flatInstances(geometry: THREE.BufferGeometry, color: string, matrices: THREE.Matrix4[]): THREE.InstancedMesh {
  const material = new THREE.MeshStandardMaterial({ color, roughness: 0.4, metalness: 0.55, side: THREE.DoubleSide })
  const mesh = new THREE.InstancedMesh(geometry, material, matrices.length)
  matrices.forEach((matrix, i) => mesh.setMatrixAt(i, matrix))
  return mesh
}

function padMeshes(board: Board3d): THREE.Object3D[] {
  const square: THREE.Matrix4[] = []
  const round: THREE.Matrix4[] = []
  const vias: THREE.Matrix4[] = []
  const flat = (x: number, y: number, z: number, width: number, height: number, angle: number) =>
    new THREE.Matrix4().compose(
      new THREE.Vector3(x, y, z),
      new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), THREE.MathUtils.degToRad(angle)),
      new THREE.Vector3(width, height, 1),
    )
  // Pads with a hole keep the hole visible: only surface pads are drawn as full plates.
  const drilled = new Set(board.holes.map((h) => `${h.x.toFixed(2)},${h.y.toFixed(2)}`))
  for (const pad of board.pads) {
    if (drilled.has(`${pad.x.toFixed(2)},${pad.y.toFixed(2)}`)) continue
    const list = pad.round ? round : square
    if (pad.top) list.push(flat(pad.x, pad.y, 0.02, pad.width, pad.height, pad.rotation))
    if (pad.bottom) list.push(flat(pad.x, pad.y, -board.thickness - 0.02, pad.width, pad.height, pad.rotation))
  }
  for (const hole of board.holes) {
    if (hole.diameter >= SMALLEST_CUT_HOLE) continue
    vias.push(flat(hole.x, hole.y, 0.015, hole.diameter, hole.diameter, 0))
    vias.push(flat(hole.x, hole.y, -board.thickness - 0.015, hole.diameter, hole.diameter, 0))
  }
  return [
    flatInstances(new THREE.PlaneGeometry(1, 1), '#d9b45b', square),
    flatInstances(new THREE.CircleGeometry(0.5, 20), '#d9b45b', round),
    flatInstances(new THREE.CircleGeometry(0.5, 10), '#0b2b20', vias),
  ]
}

async function silkscreen(index: number, pcb: PcbModel, layer: string, z: number): Promise<THREE.Mesh | undefined> {
  if (!pcb.layers.some((l) => l.id === layer)) return undefined
  const { board } = pcb
  const svg = await pcbSvg(index, { layers: [layer], view: board, transparent: true })
  const image = new Image()
  const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }))
  try {
    image.src = url
    await image.decode()
    const width = board.maxX - board.minX
    const height = board.maxY - board.minY
    const scale = 4096 / Math.max(width, height)
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(width * scale)
    canvas.height = Math.round(height * scale)
    const context = canvas.getContext('2d')!
    context.drawImage(image, 0, 0, canvas.width, canvas.height)
    // Layer colours are for the 2D view; ink is white.
    context.globalCompositeOperation = 'source-in'
    context.fillStyle = '#f4f4ee'
    context.fillRect(0, 0, canvas.width, canvas.height)
    const texture = new THREE.CanvasTexture(canvas)
    texture.colorSpace = THREE.SRGBColorSpace
    texture.anisotropy = 8
    const mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(width * MM, height * MM),
      new THREE.MeshBasicMaterial({ map: texture, transparent: true, side: THREE.DoubleSide, depthWrite: false }),
    )
    mesh.position.set(((board.minX + board.maxX) / 2) * MM, ((board.minY + board.maxY) / 2) * MM, z)
    return mesh
  } finally {
    URL.revokeObjectURL(url)
  }
}

function solidOf(body: Body3d, thickness: number): THREE.Mesh | undefined {
  if (body.outline.length < 3 || body.to - body.from < 0.01) return undefined
  const geometry = new THREE.ExtrudeGeometry(shapeOf(body.outline), { depth: body.to - body.from, bevelEnabled: false })
  geometry.translate(0, 0, body.bottom ? -thickness - body.to : body.from)
  const material = new THREE.MeshStandardMaterial({
    color: body.color,
    roughness: 0.7,
    transparent: body.opacity < 1,
    opacity: body.opacity,
  })
  return new THREE.Mesh(geometry, material)
}

function stepGeometry(mesh: StepMesh): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.BufferAttribute(mesh.positions, 3))
  geometry.setAttribute('normal', new THREE.BufferAttribute(mesh.normals, 3))
  geometry.setAttribute('color', new THREE.BufferAttribute(mesh.colors, 3))
  geometry.setIndex(new THREE.BufferAttribute(mesh.indices, 1))
  return geometry
}

function dispose(root: THREE.Object3D) {
  root.traverse((object) => {
    if (!(object instanceof THREE.Mesh || object instanceof THREE.LineSegments)) return
    object.geometry.dispose()
    for (const material of [object.material].flat()) {
      material.map?.dispose()
      material.dispose()
    }
    if (object instanceof THREE.InstancedMesh) object.dispose()
  })
}

interface Scene {
  camera: THREE.PerspectiveCamera
  controls: OrbitControls
  bodies: THREE.Group
  marker: THREE.Box3Helper
  render(): void
  look(side: 'top' | 'bottom' | 'tilt'): void
}

/** Box around everything that belongs to a component, or undefined. */
function componentBox(bodies: THREE.Group, component: number): THREE.Box3 | undefined {
  const box = new THREE.Box3()
  const matrix = new THREE.Matrix4()
  for (const object of bodies.children) {
    if (!(object instanceof THREE.Mesh)) continue
    const owners = object.userData.components as number[]
    owners.forEach((owner, i) => {
      if (owner !== component) return
      object.geometry.computeBoundingBox()
      const own = object.geometry.boundingBox!.clone()
      if (object instanceof THREE.InstancedMesh) {
        object.getMatrixAt(i, matrix)
        own.applyMatrix4(matrix)
      }
      box.union(own)
    })
  }
  return box.isEmpty() ? undefined : box
}

export function Board3dView({ index, pcb, selected, onSelect }: Props) {
  const frame = useRef<HTMLDivElement>(null)
  const scene = useRef<Scene>(undefined)
  const [status, setStatus] = useState('Building the board…')
  const [ready, setReady] = useState(0)
  const select = useRef(onSelect)
  select.current = onSelect

  useEffect(() => {
    const element = frame.current!
    let live = true
    let renderer: THREE.WebGLRenderer
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true })
    } catch {
      setStatus('The 3D view needs WebGL, which is not available on this computer.')
      return
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    element.prepend(renderer.domElement)
    const world = new THREE.Scene()
    world.background = new THREE.Color('#c9d1d0')
    world.add(new THREE.HemisphereLight('#ffffff', '#8a9490', 2.2))
    const camera = new THREE.PerspectiveCamera(35, 1, 0.5, 5000)
    camera.up.set(0, 0, 1)
    // The light travels with the viewer, so the underside is lit as well.
    const lamp = new THREE.DirectionalLight('#ffffff', 2)
    lamp.position.set(40, 60, 100)
    camera.add(lamp)
    world.add(camera)
    const bodies = new THREE.Group()
    const marker = new THREE.Box3Helper(new THREE.Box3(), new THREE.Color('#e6007a'))
    marker.visible = false
    world.add(bodies, marker)

    const controls = new OrbitControls(camera, renderer.domElement)
    let queued = false
    const render = () => {
      if (queued) return
      queued = true
      requestAnimationFrame(() => {
        queued = false
        if (live) renderer.render(world, camera)
      })
    }
    controls.addEventListener('change', render)

    const { board } = pcb
    const center = new THREE.Vector3(((board.minX + board.maxX) / 2) * MM, ((board.minY + board.maxY) / 2) * MM, 0)
    const reach = Math.max(board.maxX - board.minX, board.maxY - board.minY) * MM * 1.75
    const look: Scene['look'] = (side) => {
      controls.target.copy(center)
      const offset = { top: [0, -0.001, 1], bottom: [0, 0.001, -1], tilt: [0, -0.75, 0.8] }[side] as [number, number, number]
      camera.position.copy(center).add(new THREE.Vector3(...offset).multiplyScalar(reach))
      controls.update()
      render()
    }
    scene.current = { camera, controls, bodies, marker, render, look }

    const resize = () => {
      const { clientWidth, clientHeight } = element
      if (!clientWidth || !clientHeight) return
      renderer.setSize(clientWidth, clientHeight)
      camera.aspect = clientWidth / clientHeight
      camera.updateProjectionMatrix()
      render()
    }
    const observer = new ResizeObserver(resize)
    observer.observe(element)
    resize()
    look('tilt')

    let pressed: Pt | undefined
    const down = (event: PointerEvent) => {
      pressed = { x: event.clientX, y: event.clientY }
    }
    const up = (event: PointerEvent) => {
      if (!pressed || Math.hypot(event.clientX - pressed.x, event.clientY - pressed.y) > 4) return
      const area = renderer.domElement.getBoundingClientRect()
      const ray = new THREE.Raycaster()
      ray.setFromCamera(
        new THREE.Vector2(((event.clientX - area.left) / area.width) * 2 - 1, 1 - ((event.clientY - area.top) / area.height) * 2),
        camera,
      )
      const hit = ray.intersectObjects(bodies.children, false)[0]
      const owner = hit && (hit.object.userData.components as number[])[hit.instanceId ?? 0]
      select.current(owner === undefined ? undefined : pcb.components[owner]?.designator)
    }
    renderer.domElement.addEventListener('pointerdown', down)
    renderer.domElement.addEventListener('pointerup', up)

    const build = async () => {
      const data = await loadBoard3d(index)
      if (!live) return
      if (data.outline.length >= 3) world.add(boardMesh(data))
      world.add(...padMeshes(data))
      const addSolid = (body: Body3d) => {
        const solid = solidOf(body, data.thickness)
        if (!solid) return
        solid.userData.components = [body.component]
        bodies.add(solid)
      }
      const byModel = new Map<string, Body3d[]>()
      for (const body of data.bodies) {
        if (!body.model) addSolid(body)
        else byModel.set(body.model, [...(byModel.get(body.model) ?? []), body])
      }
      render()
      setReady((n) => n + 1)
      for (const [layer, z] of [
        ['TOPOVERLAY', 0.03],
        ['BOTTOMOVERLAY', -data.thickness - 0.03],
      ] as const) {
        const ink = await silkscreen(index, pcb, layer, z)
        if (!live) return
        if (ink) world.add(ink)
        render()
      }

      let done = 0
      let failed = 0
      // The parts used most fill the board soonest.
      const queue = [...byModel].sort((a, b) => b[1].length - a[1].length)
      for (const [id, placed] of queue) {
        setStatus(`Loading 3D models ${++done}/${queue.length}…`)
        try {
          const geometry = stepGeometry(await loadModel(index, id))
          if (!live) return geometry.dispose()
          const material = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.6, metalness: 0.15, side: THREE.DoubleSide })
          const mesh = new THREE.InstancedMesh(geometry, material, placed.length)
          placed.forEach((body, i) => mesh.setMatrixAt(i, modelMatrix(body, data.thickness)))
          mesh.userData.components = placed.map((body) => body.component)
          mesh.computeBoundingSphere()
          bodies.add(mesh)
          setReady((n) => n + 1)
        } catch (error) {
          if (!live) return
          console.warn('Bad 3D model', id, error)
          failed++
          placed.forEach(addSolid)
        }
        render()
      }
      setStatus(failed ? `Could not read ${counted(failed, '3D model')}; showing plain blocks instead.` : '')
      setReady((n) => n + 1)
    }
    build().catch((error) => live && setStatus(`Could not build the 3D view: ${error.message}`))

    return () => {
      live = false
      scene.current = undefined
      observer.disconnect()
      controls.dispose()
      dispose(world)
      renderer.dispose()
      renderer.domElement.remove()
    }
  }, [index, pcb])

  // biome-ignore lint/correctness/useExhaustiveDependencies: `ready` marks new bodies in the scene
  useEffect(() => {
    const current = scene.current
    if (!current) return
    const component = pcb.components.find((c) => c.designator === selected)
    const box = component && componentBox(current.bodies, component.index)
    current.marker.visible = box !== undefined
    if (box) current.marker.box.copy(box).expandByScalar(0.3)
    current.render()
  }, [selected, pcb, ready])

  return (
    <div className="board3d" ref={frame}>
      <div className="floating">
        <button type="button" onClick={() => scene.current?.look('top')}>
          Top
        </button>
        <button type="button" onClick={() => scene.current?.look('bottom')}>
          Bottom
        </button>
        <button type="button" onClick={() => scene.current?.look('tilt')}>
          Tilted
        </button>
      </div>
      {status && <p className="status">{status}</p>}
    </div>
  )
}
