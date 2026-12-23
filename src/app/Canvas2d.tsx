import { type PointerEvent, type ReactNode, type Ref, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react'
import { type Box, boxOf, type Pt } from '../core/geometry.ts'

export interface Canvas2dHandle {
  fit(): void
  /** Bring an area (drawing coordinates) into view with room around it. */
  focus(box: Box): void
  /** PNG of an area (drawing coordinates), or of everything, with its highlights. */
  capture(box?: Box): Promise<Uint8Array>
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
  /** Right click; `screen` is where a menu belongs. */
  onMenu(at: Pt, tolerance: number, screen: Pt): void
  /** An area was framed with Shift + drag. */
  onRegion(box: Box): void
}

const REDRAW_DELAY = 140
/** Room left beside a picked item when the side panel opens over it. */
const PICK_MARGIN = 60
/** Laid over the board so that highlighted items stand out. */
const DIM = 'rgba(0,0,0,0.62)'
/** Captures are redrawn from the vectors, so a small area still gives a sharp picture. */
const CAPTURE_SIZE = { least: 1600, most: 4000 }

/** An SVG as an image. The URL must outlive decoding, not the image. */
async function decodeSvg(svg: string): Promise<HTMLImageElement> {
  const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }))
  try {
    const image = new Image()
    image.src = url
    await image.decode()
    return image
  } finally {
    URL.revokeObjectURL(url)
  }
}

function useSvgImage(svg: string | undefined): HTMLImageElement | undefined {
  const [image, setImage] = useState<HTMLImageElement>()
  useEffect(() => {
    if (!svg) return setImage(undefined)
    let live = true
    decodeSvg(svg)
      .then((next) => live && setImage(next))
      .catch((error) => console.error('Could not load the drawing', error))
    return () => {
      live = false
    }
  }, [svg])
  return image
}

/**
 * Pan/zoom viewer. The SVG is drawn to a canvas at the exact zoom, and while the
 * view moves that last picture is just transformed: large boards stay smooth.
 */
export function Canvas2d(props: Props) {
  const { id, size, mirror = false, onPick, onMenu, onRegion } = props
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
      context.fillStyle = DIM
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

  const capture = useCallback(
    async (area?: Box) => {
      const { base: drawing, spotlight: lit } = images.current
      if (!drawing) throw new Error('the drawing is not ready yet')
      const box = {
        minX: Math.max(area?.minX ?? 0, 0),
        minY: Math.max(area?.minY ?? 0, 0),
        maxX: Math.min(area?.maxX ?? size.width, size.width),
        maxY: Math.min(area?.maxY ?? size.height, size.height),
      }
      const width = box.maxX - box.minX
      const height = box.maxY - box.minY
      if (width <= 0 || height <= 0) throw new Error('the selected area is outside the drawing')
      const longest = Math.max(width, height)
      const shown = longest * view.current.scale * (window.devicePixelRatio || 1)
      const scale = Math.min(CAPTURE_SIZE.most, Math.max(CAPTURE_SIZE.least, shown)) / longest
      const marked =
        marks.current?.childElementCount &&
        (await decodeSvg(
          `<svg xmlns="http://www.w3.org/2000/svg" width="${size.width}" height="${size.height}" viewBox="0 0 ${size.width} ${size.height}">${marks.current.innerHTML}</svg>`,
        ))
      const target = document.createElement('canvas')
      target.width = Math.max(1, Math.round(width * scale))
      target.height = Math.max(1, Math.round(height * scale))
      const context = target.getContext('2d')!
      // The last row or column may be covered only in part; do not let it show through.
      context.fillStyle = '#fff'
      context.fillRect(0, 0, target.width, target.height)
      const place = () => {
        const left = mirror ? size.width - box.maxX : box.minX
        context.setTransform(scale, 0, 0, scale, -left * scale, -box.minY * scale)
        if (mirror) context.transform(-1, 0, 0, 1, size.width, 0)
      }
      place()
      context.drawImage(drawing, 0, 0, size.width, size.height)
      if (lit) {
        context.setTransform(1, 0, 0, 1, 0, 0)
        context.fillStyle = DIM
        context.fillRect(0, 0, target.width, target.height)
        place()
        context.drawImage(lit, 0, 0, size.width, size.height)
      }
      if (marked) context.drawImage(marked, 0, 0, size.width, size.height)
      const png = await new Promise<Blob | null>((resolve) => target.toBlob(resolve, 'image/png'))
      if (!png) throw new Error('the image could not be created')
      return new Uint8Array(await png.arrayBuffer())
    },
    [mirror, size.width, size.height],
  )

  useImperativeHandle(
    props.ref,
    () => ({
      fit,
      capture,
      focus(box) {
        const least = Math.max(size.width, size.height) * 0.22
        const growX = Math.max(0, least - (box.maxX - box.minX)) / 2
        const growY = Math.max(0, least * 0.6 - (box.maxY - box.minY)) / 2
        show({ minX: box.minX - growX, maxX: box.maxX + growX, minY: box.minY - growY, maxY: box.maxY + growY }, 0.8)
      },
    }),
    [capture, fit, show, size.width, size.height],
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

  const drag = useRef<{ x: number; y: number; far: boolean; frame: boolean }>(undefined)
  const [band, setBand] = useState<Box>()

  const locate = (event: PointerEvent) => {
    const area = frame.current!.getBoundingClientRect()
    const screen = { x: event.clientX - area.left, y: event.clientY - area.top }
    const { scale, x, y } = view.current
    const at = { x: (screen.x - x) / scale, y: (screen.y - y) / scale }
    return { screen, at: mirror ? { x: size.width - at.x, y: at.y } : at }
  }

  return (
    <div
      ref={frame}
      className="canvas2d"
      style={{ background: props.background }}
      // Right click opens our menu on release, so that right drag can still pan as in Altium.
      onContextMenu={(event) => event.preventDefault()}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId)
        // Text left selected in a side panel would otherwise be what Ctrl+C copies.
        window.getSelection()?.removeAllRanges()
        drag.current = { x: event.clientX, y: event.clientY, far: false, frame: event.shiftKey && event.button === 0 }
      }}
      onPointerMove={(event) => {
        const from = drag.current
        if (!from) return
        const dx = event.clientX - from.x
        const dy = event.clientY - from.y
        if (!from.far && Math.hypot(dx, dy) < 4) return
        from.far = true
        if (from.frame) {
          const { screen } = locate(event)
          setBand(boxOf([screen, { x: screen.x - dx, y: screen.y - dy }]))
          return
        }
        view.current = { ...view.current, x: view.current.x + dx, y: view.current.y + dy }
        from.x = event.clientX
        from.y = event.clientY
        moved()
      }}
      onPointerUp={(event) => {
        const from = drag.current
        drag.current = undefined
        setBand(undefined)
        if (!from) return
        const { screen, at } = locate(event)
        const { scale } = view.current
        if (from.far) {
          if (!from.frame) return
          const across = (event.clientX - from.x) / scale
          const start = { x: at.x - (mirror ? -across : across), y: at.y - (event.clientY - from.y) / scale }
          onRegion(boxOf([start, at])!)
        } else if (event.button === 0) {
          const area = event.currentTarget
          const before = area.clientWidth
          onPick(at, 7 / scale)
          // Picking may open the side panel: keep what was clicked out from under it.
          requestAnimationFrame(() => {
            const hidden = screen.x - (area.clientWidth - PICK_MARGIN)
            if (area.clientWidth >= before || hidden <= 0) return
            view.current = { ...view.current, x: view.current.x - hidden }
            moved()
          })
        } else if (event.button === 2) onMenu(at, 7 / scale, screen)
      }}
      onPointerCancel={() => {
        drag.current = undefined
        setBand(undefined)
      }}
    >
      <canvas ref={canvas} />
      <svg aria-hidden="true">
        <g ref={marks}>{props.children}</g>
      </svg>
      {band && (
        <div
          className="band"
          style={{ left: band.minX, top: band.minY, width: band.maxX - band.minX, height: band.maxY - band.minY }}
        />
      )}
    </div>
  )
}
