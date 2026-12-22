import { type ReactNode, type Ref, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react'
import type { Box, Pt } from '../core/geometry.ts'

export interface Canvas2dHandle {
  fit(): void
  /** Bring an area (drawing coordinates) into view with room around it. */
  focus(box: Box): void
}

interface View {
  scale: number
  x: number
  y: number
}

interface Props {
  ref?: Ref<Canvas2dHandle>
  /** Changing the id means another drawing: the view is fitted again. */
  id: string
  size: { width: number; height: number }
  svg: string | undefined
  /** Second drawing shown over the dimmed first one. */
  spotlight?: string
  mirror?: boolean
  background: string
  /** Vector marks drawn on top, in drawing coordinates. */
  children?: ReactNode
  onPick(at: Pt, tolerance: number): void
}

const REDRAW_DELAY = 140

function useSvgImage(svg: string | undefined): HTMLImageElement | undefined {
  const [image, setImage] = useState<HTMLImageElement>()
  useEffect(() => {
    if (!svg) return setImage(undefined)
    let live = true
    const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }))
    const next = new Image()
    next.src = url
    next
      .decode()
      .then(() => live && setImage(next))
      .catch((error) => console.error('Không dựng được bản vẽ', error))
    return () => {
      live = false
      URL.revokeObjectURL(url)
    }
  }, [svg])
  return image
}

/**
 * Pan/zoom viewer. The SVG is drawn to a canvas at the exact zoom, and while the
 * view moves that last picture is just transformed: large boards stay smooth.
 */
export function Canvas2d(props: Props) {
  const { id, size, mirror = false, onPick } = props
  const frame = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const marks = useRef<SVGGElement>(null)
  const view = useRef<View>({ scale: 1, x: 0, y: 0 })
  const drawn = useRef<View>({ scale: 1, x: 0, y: 0 })
  const timer = useRef(0)
  const base = useSvgImage(props.svg)
  const spotlight = useSvgImage(props.spotlight)
  const images = useRef({ base, spotlight })
  images.current = { base, spotlight: props.spotlight ? spotlight : undefined }

  const redraw = useCallback(() => {
    const target = canvas.current
    const box = frame.current
    if (!target || !box) return
    const ratio = window.devicePixelRatio || 1
    const width = Math.round(box.clientWidth * ratio)
    const height = Math.round(box.clientHeight * ratio)
    if (!width || !height) return
    if (target.width !== width || target.height !== height) {
      target.width = width
      target.height = height
    }
    const context = target.getContext('2d')!
    const { scale, x, y } = view.current
    context.setTransform(1, 0, 0, 1, 0, 0)
    context.clearRect(0, 0, width, height)
    const place = () => {
      context.setTransform(scale * ratio, 0, 0, scale * ratio, x * ratio, y * ratio)
      if (mirror) context.transform(-1, 0, 0, 1, size.width, 0)
    }
    place()
    if (images.current.base) context.drawImage(images.current.base, 0, 0, size.width, size.height)
    if (images.current.spotlight) {
      context.setTransform(1, 0, 0, 1, 0, 0)
      context.fillStyle = 'rgba(0,0,0,0.62)'
      context.fillRect(0, 0, width, height)
      place()
      context.drawImage(images.current.spotlight, 0, 0, size.width, size.height)
    }
    drawn.current = { ...view.current }
    target.style.transform = 'none'
  }, [mirror, size.width, size.height])

  const moved = useCallback(() => {
    const { scale, x, y } = view.current
    const old = drawn.current
    const ratio = scale / old.scale
    if (canvas.current) {
      canvas.current.style.transform = `translate(${x - old.x * ratio}px, ${y - old.y * ratio}px) scale(${ratio})`
    }
    marks.current?.setAttribute(
      'transform',
      `translate(${x} ${y}) scale(${scale})${mirror ? ` translate(${size.width} 0) scale(-1 1)` : ''}`,
    )
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(redraw, REDRAW_DELAY)
  }, [mirror, redraw, size.width])

  const show = useCallback(
    (box: Box, margin: number) => {
      const area = frame.current
      if (!area?.clientWidth) return
      const left = mirror ? size.width - box.maxX : box.minX
      const width = Math.max(box.maxX - box.minX, 1)
      const height = Math.max(box.maxY - box.minY, 1)
      const scale = Math.min((area.clientWidth * margin) / width, (area.clientHeight * margin) / height)
      view.current = {
        scale,
        x: area.clientWidth / 2 - (left + width / 2) * scale,
        y: area.clientHeight / 2 - (box.minY + height / 2) * scale,
      }
      moved()
    },
    [mirror, moved, size.width],
  )
  const fit = useCallback(
    () => show({ minX: 0, minY: 0, maxX: size.width, maxY: size.height }, 0.98),
    [show, size.width, size.height],
  )

  useImperativeHandle(
    props.ref,
    () => ({
      fit,
      focus(box) {
        const least = Math.max(size.width, size.height) * 0.22
        const growX = Math.max(0, least - (box.maxX - box.minX)) / 2
        const growY = Math.max(0, least * 0.6 - (box.maxY - box.minY)) / 2
        show({ minX: box.minX - growX, maxX: box.maxX + growX, minY: box.minY - growY, maxY: box.maxY + growY }, 0.8)
      },
    }),
    [fit, show, size.width, size.height],
  )

  // Runs before a parent's effect asks for focus, so opening on an item still lands on it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: refit only for another drawing
  useLayoutEffect(() => fit(), [id])
  // biome-ignore lint/correctness/useExhaustiveDependencies: the images are read through a ref
  useEffect(() => redraw(), [redraw, base, spotlight, props.spotlight])
  useEffect(() => moved(), [moved])
  useEffect(() => {
    const observer = new ResizeObserver(() => redraw())
    observer.observe(frame.current!)
    return () => observer.disconnect()
  }, [redraw])

  useEffect(() => {
    const element = frame.current!
    const wheel = (event: WheelEvent) => {
      event.preventDefault()
      const area = element.getBoundingClientRect()
      const x = event.clientX - area.left
      const y = event.clientY - area.top
      const old = view.current
      const step = event.deltaMode === 1 ? event.deltaY * 30 : event.deltaY
      const scale = Math.min(60, Math.max(0.02, old.scale * Math.exp(-Math.max(-240, Math.min(240, step)) * 0.0016)))
      const ratio = scale / old.scale
      view.current = { scale, x: x - (x - old.x) * ratio, y: y - (y - old.y) * ratio }
      moved()
    }
    element.addEventListener('wheel', wheel, { passive: false })
    return () => element.removeEventListener('wheel', wheel)
  }, [moved])

  const drag = useRef<{ x: number; y: number; far: boolean }>(undefined)
  return (
    <div
      ref={frame}
      className="canvas2d"
      style={{ background: props.background }}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId)
        drag.current = { x: event.clientX, y: event.clientY, far: false }
      }}
      onPointerMove={(event) => {
        const from = drag.current
        if (!from) return
        const dx = event.clientX - from.x
        const dy = event.clientY - from.y
        if (!from.far && Math.hypot(dx, dy) < 4) return
        view.current = { ...view.current, x: view.current.x + dx, y: view.current.y + dy }
        drag.current = { x: event.clientX, y: event.clientY, far: true }
        moved()
      }}
      onPointerUp={(event) => {
        const from = drag.current
        drag.current = undefined
        if (!from || from.far || event.button !== 0) return
        const area = event.currentTarget.getBoundingClientRect()
        const { scale, x, y } = view.current
        const at = { x: (event.clientX - area.left - x) / scale, y: (event.clientY - area.top - y) / scale }
        onPick(mirror ? { x: size.width - at.x, y: at.y } : at, 7 / scale)
      }}
      onPointerCancel={() => {
        drag.current = undefined
      }}
    >
      <canvas ref={canvas} />
      <svg aria-hidden="true">
        <g ref={marks}>{props.children}</g>
      </svg>
    </div>
  )
}
