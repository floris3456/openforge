import type { Clock, TimerHandle } from "@opentui/core"

// openforge (the workspace's spec `docs/specs/review-in-openforge.md`, second version, "Notes on pictures and texts"):
// the review screen's marks on a picture, as plain functions. A picture shows in a room of cells at a zoom and a place
// (the dashboard's: 1 fitted to 16, the place a share across each axis); a mark is kept in the picture's own pixels, as
// CLIProxyPacer keeps it, and drawn into the pixels the terminal gets. The mouse gives cells (inside tmux always, as
// tmux has no pixel mouse), so a dragged box takes whole cells and an outline's point a cell's middle; Shift+arrows
// then move a side by one screen pixel, and zoom makes cells finer.

export type Size = { readonly width: number; readonly height: number }
export type Point = readonly [number, number]
export type Box = { readonly x: number; readonly y: number; readonly w: number; readonly h: number }
/** A mark on a picture, in its pixels: a box, or an outline of 3 to 64 points. */
export type Shape = Box & { readonly points?: readonly Point[] }

/** The zoom's ends and a key's step: fitted to 16×, ten steps from end to end (the dashboard's wheel notch). */
export const ZOOM_MAX = 16
export const ZOOM_STEP = 16 ** (1 / 10)
/** An outline's points at most, as CLIProxyPacer takes them. */
export const POINTS_MAX = 64
/** The smallest box a key makes, in the picture's pixels (the dashboard's grid). */
export const GRID_MIN = 8
/** How often a picture goes to the terminal again while its marks change, at most. */
export const REDRAW_MS = 80

export const zoomed = (z: number) => Math.min(ZOOM_MAX, Math.max(1, z))

/**
 * How a picture of `picture` pixels shows in a room of `room` pixels: `scale` screen pixels per picture pixel, and
 * where its corner is in the room (`left`, `top`, negative when zoomed past the room). Fitted at zoom 1, never larger
 * than its pixels; each axis' `place` a share from its start (0) to its end (1), centred where it fits. Not zoomed,
 * it fits below the room's top `clear` pixels.
 */
export function viewOf(picture: Size, room: Size, zoom: number, place: { x: number; y: number }, words?: number) {
  // The picture stands in the room's middle, as the dashboard's does; at rest it keeps clear of the room's top `words`
  // pixels, the words over it.
  const clear = words ?? 0
  const rest = zoomed(zoom) === 1
  const fit = Math.min(1, room.width / picture.width, (room.height - (rest ? clear : 0)) / picture.height)
  const scale = fit * zoomed(zoom)
  const width = picture.width * scale
  const height = picture.height * scale
  const offset = (t: number, length: number, space: number) => (length > space ? t : 0.5) * (space - length)
  const top = offset(place.y, height, room.height)
  return {
    scale,
    left: offset(place.x, width, room.width),
    // Zoomed in, it goes over the words only as it needs their rows.
    top: height > room.height ? top : Math.max(top, Math.min(clear, room.height - height)),
    width,
    height,
  }
}

export type View = ReturnType<typeof viewOf>

/** The view in which the picture fills the room, what is wider or higher cut off on both sides alike. */
export function coverOf(picture: Size, room: Size): View {
  const scale = Math.max(room.width / picture.width, room.height / picture.height)
  const width = picture.width * scale
  const height = picture.height * scale
  return { scale, left: (room.width - width) / 2, top: (room.height - height) / 2, width, height }
}

/**
 * The view's place after zooming to `zoom` around the room's pixel `at` (the wheel's pointer): the picture's point under
 * it stays there, as far as the picture's ends allow; centred where it fits (the dashboard's).
 */
export function zoomAt(picture: Size, room: Size, view: View, zoom: number, at: Point) {
  const next = viewOf(picture, room, zoom, { x: 0.5, y: 0.5 })
  const axis = (pointer: number, start: number, length: number, nextLength: number, space: number) => {
    if (nextLength <= space) return 0.5
    const share = (pointer - start) / length
    return clamp((pointer - share * nextLength) / (space - nextLength), 0, 1)
  }
  return {
    x: axis(at[0], view.left, view.width, next.width, room.width),
    y: axis(at[1], view.top, view.height, next.height, room.height),
  }
}

/** The view's place moved by an arrow: half of what shows over, along the axis; where the picture fits, nothing. */
export function pan(place: { x: number; y: number }, view: View, room: Size, by: Point) {
  const axis = (t: number, length: number, space: number, step: number) =>
    length <= space || step === 0 ? t : clamp(t + (step * space) / 2 / (length - space), 0, 1)
  return { x: axis(place.x, view.width, room.width, by[0]), y: axis(place.y, view.height, room.height, by[1]) }
}

/** A room's pixel in the picture's pixels, kept inside it. */
export function toPicture(view: View, picture: Size, x: number, y: number): Point {
  return [
    Math.round(clamp((x - view.left) / view.scale, 0, picture.width)),
    Math.round(clamp((y - view.top) / view.scale, 0, picture.height)),
  ]
}

/** A picture's pixel in the room's pixels. */
export function toRoom(view: View, x: number, y: number): Point {
  return [view.left + x * view.scale, view.top + y * view.scale]
}

/** What a cell covers of the picture, in its pixels; of no size outside it. */
export function cellBox(view: View, picture: Size, cell: Size, at: Point): Box {
  const [x, y] = toPicture(view, picture, at[0] * cell.width, at[1] * cell.height)
  const [right, bottom] = toPicture(view, picture, (at[0] + 1) * cell.width, (at[1] + 1) * cell.height)
  return { x, y, w: right - x, h: bottom - y }
}

/** The box a drag from one cell to another covers, both cells whole; none outside the picture. */
export function cover(from: Box, to: Box): Box | undefined {
  const x = Math.min(from.x, to.x)
  const y = Math.min(from.y, to.y)
  const w = Math.max(from.x + from.w, to.x + to.w) - x
  const h = Math.max(from.y + from.h, to.y + to.h) - y
  return w < 1 || h < 1 ? undefined : { x, y, w, h }
}

/** A cell's middle in the picture's pixels: an outline's point. */
export function cellPoint(view: View, picture: Size, cell: Size, at: Point): Point {
  return toPicture(view, picture, (at[0] + 0.5) * cell.width, (at[1] + 0.5) * cell.height)
}

/** The cell of the room a picture's point is in. */
export function cellOf(view: View, cell: Size, point: Point): Point {
  const [x, y] = toRoom(view, point[0], point[1])
  return [Math.floor(x / cell.width), Math.floor(y / cell.height)]
}

/** Whether the picture's pixel is inside the room's cell. */
export function inCell(view: View, cell: Size, point: Point, at: Point) {
  const [column, row] = cellOf(view, cell, point)
  return column === at[0] && row === at[1]
}

/** An outline's box: its points' bounds. */
export function bounds(points: readonly Point[]): Box {
  const xs = points.map((point) => point[0])
  const ys = points.map((point) => point[1])
  const x = Math.min(...xs)
  const y = Math.min(...ys)
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y }
}

/** An outline closed from its points, or none for fewer than 3. */
export function outline(points: readonly Point[]): Shape | undefined {
  if (points.length < 3) return
  const kept = points.slice(0, POINTS_MAX)
  return { ...bounds(kept), points: kept }
}

/**
 * A mark moved or sized by a key, `by` screen pixels on each axis at the view's scale (at least one picture pixel), kept
 * inside the picture: `move` all of it, `size` its right and bottom sides (an outline scaled from its corner).
 */
export function nudge(shape: Shape, picture: Size, view: View, how: "move" | "size", by: Point): Shape {
  const step = (screen: number) =>
    screen === 0 ? 0 : Math.sign(screen) * Math.max(1, Math.round(Math.abs(screen) / view.scale))
  const dx = step(by[0])
  const dy = step(by[1])
  if (how === "move") {
    const x = clamp(shape.x + dx, 0, picture.width - shape.w)
    const y = clamp(shape.y + dy, 0, picture.height - shape.h)
    return {
      x,
      y,
      w: shape.w,
      h: shape.h,
      ...(shape.points
        ? { points: shape.points.map(([px, py]) => [px + x - shape.x, py + y - shape.y] as const) }
        : {}),
    }
  }
  const w = clamp(shape.w + dx, 1, picture.width - shape.x)
  const h = clamp(shape.h + dy, 1, picture.height - shape.y)
  if (!shape.points) return { x: shape.x, y: shape.y, w, h }
  const sx = shape.w === 0 ? 1 : w / shape.w
  const sy = shape.h === 0 ? 1 : h / shape.h
  const points = shape.points.map(
    ([px, py]) => [Math.round(shape.x + (px - shape.x) * sx), Math.round(shape.y + (py - shape.y) * sy)] as const,
  )
  return { ...bounds(points), points }
}

/**
 * The keyboard's note on a picture (the dashboard's N): its box after a key, in the picture's pixels, `GRID_MIN` at
 * least each way: a digit 1–9 its third (1 top left, 9 bottom right), an arrow a quarter of it over, with Shift a fifth
 * larger or smaller; none for a key it doesn't take.
 */
export function gridStep(box: Box, picture: Size, key: string, shift: boolean): Box | undefined {
  const keep = (next: Box): Box => {
    const w = clamp(next.w, Math.min(GRID_MIN, picture.width), picture.width)
    const h = clamp(next.h, Math.min(GRID_MIN, picture.height), picture.height)
    return { x: clamp(next.x, 0, picture.width - w), y: clamp(next.y, 0, picture.height - h), w, h }
  }
  const digit = Number(key)
  if (Number.isInteger(digit) && digit >= 1 && digit <= 9) {
    const column = (digit - 1) % 3
    const row = Math.floor((digit - 1) / 3)
    return keep({ x: box.x + (column * box.w) / 3, y: box.y + (row * box.h) / 3, w: box.w / 3, h: box.h / 3 })
  }
  const dx = key === "left" ? -1 : key === "right" ? 1 : 0
  const dy = key === "up" ? -1 : key === "down" ? 1 : 0
  if (dx === 0 && dy === 0) return
  if (shift) return keep({ ...box, w: box.w * (1 + dx * 0.2), h: box.h * (1 + dy * 0.2) })
  return keep({ ...box, x: box.x + dx * box.w * 0.25, y: box.y + dy * box.h * 0.25 })
}

/** A box in whole pixels. */
export function wholePixels(box: Box): Box {
  const x = Math.round(box.x)
  const y = Math.round(box.y)
  return { x, y, w: Math.max(1, Math.round(box.x + box.w) - x), h: Math.max(1, Math.round(box.y + box.h) - y) }
}

/** Whether a picture's pixel is on a mark: inside its box, or inside its outline. */
export function contains(shape: Shape, point: Point) {
  const [x, y] = point
  if (x < shape.x || y < shape.y || x > shape.x + shape.w || y > shape.y + shape.h) return false
  if (!shape.points) return true
  // Even-odd: a ray to the right crosses the outline an odd number of times from inside.
  return shape.points.reduce((inside, [ax, ay], at, all) => {
    const [bx, by] = all[(at + 1) % all.length]!
    const crosses = ay > y !== by > y && x < ((bx - ax) * (y - ay)) / (by - ay) + ax
    return crosses ? !inside : inside
  }, false)
}

/** The mark a picture's pixel is on, the smallest of those it is in. */
export function markAt<T extends { readonly shape: Shape }>(marks: readonly T[], point: Point) {
  return marks
    .filter((mark) => contains(mark.shape, point))
    .toSorted((a, b) => a.shape.w * a.shape.h - b.shape.w * b.shape.h)[0]
}

export type Rgb = readonly [number, number, number]

/** A line drawn into a picture: its points in the room's pixels, closed or open, its colour, and its points' dots. */
export type Stroke = {
  readonly points: readonly Point[]
  readonly closed: boolean
  readonly color: Rgb
  /** Points shown as dots (an outline being drawn); `first` the first one lit. */
  readonly dots?: "points" | "first"
}

/** The stroke's width in screen pixels, and its dark edge's on each side, so it reads on light and dark pictures. */
export const LINE = 3
export const EDGE = 1

/** Draws strokes into RGBA pixels `width` × `height`: each a dark edge under a line in its colour. */
export function paint(rgba: Uint8Array, width: number, height: number, strokes: readonly Stroke[]) {
  const dot = (cx: number, cy: number, radius: number, color: Rgb, alpha: number) => {
    const x0 = Math.max(0, Math.floor(cx - radius))
    const x1 = Math.min(width - 1, Math.ceil(cx + radius))
    const y0 = Math.max(0, Math.floor(cy - radius))
    const y1 = Math.min(height - 1, Math.ceil(cy + radius))
    for (let y = y0; y <= y1; y++)
      for (let x = x0; x <= x1; x++) {
        if (Math.abs(x + 0.5 - cx) > radius || Math.abs(y + 0.5 - cy) > radius) continue
        const at = (y * width + x) * 4
        rgba[at] = Math.round(rgba[at]! * (1 - alpha) + color[0] * alpha)
        rgba[at + 1] = Math.round(rgba[at + 1]! * (1 - alpha) + color[1] * alpha)
        rgba[at + 2] = Math.round(rgba[at + 2]! * (1 - alpha) + color[2] * alpha)
        rgba[at + 3] = 255
      }
  }
  const segment = (a: Point, b: Point, radius: number, color: Rgb, alpha: number) => {
    const steps = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1])))
    for (let step = 0; step <= steps; step++)
      dot(a[0] + ((b[0] - a[0]) * step) / steps, a[1] + ((b[1] - a[1]) * step) / steps, radius, color, alpha)
  }
  const pairs = (stroke: Stroke) =>
    stroke.points.flatMap((point, at, all) =>
      at + 1 < all.length
        ? [[point, all[at + 1]!] as const]
        : stroke.closed && all.length > 2
          ? [[point, all[0]!] as const]
          : [],
    )
  const DARK: Rgb = [0, 0, 0]
  strokes.forEach((stroke) => {
    pairs(stroke).forEach(([a, b]) => segment(a, b, LINE / 2 + EDGE, DARK, 0.6))
    if (stroke.points.length === 1) dot(stroke.points[0]![0], stroke.points[0]![1], LINE / 2 + EDGE, DARK, 0.6)
  })
  strokes.forEach((stroke) => {
    pairs(stroke).forEach(([a, b]) => segment(a, b, LINE / 2, stroke.color, 1))
    if (!stroke.dots) return
    stroke.points.forEach(([x, y], at) => {
      const lit = at === 0 && stroke.dots === "first"
      dot(x, y, lit ? 5 : 3.5, DARK, 0.7)
      dot(x, y, lit ? 4 : 2.5, lit ? stroke.color : [255, 255, 255], 1)
    })
  })
}

/** A box's corners as a closed stroke's points, in the room's pixels, on the line's middle inside the box. */
export function boxPoints(view: View, box: Box): Point[] {
  const [x0, y0] = toRoom(view, box.x, box.y)
  const [x1, y1] = toRoom(view, box.x + box.w, box.y + box.h)
  const inset = LINE / 2
  return [
    [x0 + inset, y0 + inset],
    [x1 - inset, y0 + inset],
    [x1 - inset, y1 - inset],
    [x0 + inset, y1 - inset],
  ]
}

/** A mark's stroke points in the room's pixels. */
export function shapePoints(view: View, shape: Shape): Point[] {
  return shape.points ? shape.points.map(([x, y]) => toRoom(view, x, y)) : boxPoints(view, shape)
}

/**
 * Calls `run` at most once every `ms` on the clock: the first call at once, those in between as one call at the end of
 * the wait, with the last arguments; `flush` runs a waiting call now, `cancel` drops it.
 */
export function throttle<A extends unknown[]>(clock: Clock, ms: number, run: (...args: A) => void) {
  let last = -Infinity
  let timer: TimerHandle | undefined
  let waiting: A | undefined
  const fire = () => {
    timer = undefined
    if (!waiting) return
    const args = waiting
    waiting = undefined
    last = clock.now()
    run(...args)
  }
  return Object.assign(
    (...args: A) => {
      waiting = args
      if (timer !== undefined) return
      const wait = last + ms - clock.now()
      if (wait <= 0) return fire()
      timer = clock.setTimeout(fire, wait)
    },
    {
      flush() {
        if (timer !== undefined) clock.clearTimeout(timer)
        fire()
      },
      cancel() {
        if (timer !== undefined) clock.clearTimeout(timer)
        timer = undefined
        waiting = undefined
      },
    },
  )
}

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(Math.max(min, max), value))
}
