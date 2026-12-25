import { toRoom, type Shape, type Size, type View } from "./marks"

/** A rectangle in a pane's cells. */
export type Rect = {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
}

/** A pane's size in cells. */
export type PaneSize = {
  readonly columns: number
  readonly rows: number
}

/** A mark whose label is placed in the pane, in cells. */
export type LabelMark = {
  readonly id: string
  readonly box: Rect
  readonly anchor?: number
  readonly width: number
  readonly minWidth?: number
}

/** A label's place in the pane's cells. */
export type PlacedLabel = {
  readonly id: string
  readonly left: number
  readonly top: number
  readonly width: number
  readonly crowded: boolean
}

/** The cells a mark covers in the pane. */
export function markBox(view: View, cell: Size, shape: Shape): Rect {
  const [x0, y0] = toRoom(view, shape.x, shape.y)
  const [x1, y1] = toRoom(view, shape.x + shape.w, shape.y + shape.h)
  const left = Math.floor(x0 / cell.width)
  const top = Math.floor(y0 / cell.height)
  const right = Math.max(left + 1, Math.ceil(x1 / cell.width))
  const bottom = Math.max(top + 1, Math.ceil(y1 / cell.height))
  return { left, top, width: right - left, height: bottom - top }
}

/** Placeholder naive placement (matching old panes.tsx) for red-before-green verification. */
export function placeLabels(marks: readonly LabelMark[], pane: PaneSize, covered?: Rect): PlacedLabel[] {
  if (pane.columns <= 0 || pane.rows <= 0) return []
  return marks.flatMap((mark) => {
    const column = mark.anchor ?? mark.box.left
    const row = mark.box.top
    if (column < 0 || column >= pane.columns || row < 0 || row > pane.rows) return []
    const width = Math.max(1, Math.min(mark.width, pane.columns))
    const left = Math.max(0, Math.min(pane.columns - width, column))
    const above = Math.max(0, Math.min(pane.rows - 1, row - 1))
    const hidden = covered && above < covered.top + covered.height && left < covered.left + covered.width
    return [{ id: mark.id, left, top: hidden ? Math.min(pane.rows - 1, covered.top + covered.height) : above, width, crowded: false }]
  })
}

export function wholeLabel(
  placed: PlacedLabel,
  fullWidth: number,
  columns: number,
): { readonly left: number; readonly top: number; readonly width: number } {
  const width = Math.max(1, Math.min(fullWidth, columns))
  if (width <= placed.width) return { left: placed.left, top: placed.top, width: placed.width }
  return { left: Math.max(0, Math.min(placed.left, columns - width)), top: placed.top, width }
}
