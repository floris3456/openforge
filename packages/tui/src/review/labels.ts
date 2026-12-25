import { toRoom, type Shape, type Size, type View } from "./marks"

// openforge (workspace task nx3exdf85g10): places a picture pane's note labels as a pure function of boxes and sizes,
// independent of selection or pointer hover so nothing jumps when cycling notes. Each label prefers above its mark,
// else below, else beside, inside the pane and off the words over it, avoiding other labels and its own mark. When
// space genuinely runs out, labels shorten into free gaps before overlapping, and none ever disappears silently.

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
  /** The mark's bounding box in pane cells (may extend outside the pane when zoomed). */
  readonly box: Rect
  /** Preferred column to align to (an outline's top point, else the box's left). */
  readonly anchor?: number
  /** Full label width in columns (at least 1). */
  readonly width: number
  /** Shortest readable width in columns (its number badge, e.g. ` 1 `); defaults to min(width, 3). */
  readonly minWidth?: number
}

/** A label's place in the pane's cells. */
export type PlacedLabel = {
  readonly id: string
  readonly left: number
  readonly top: number
  /** Allocated width in columns: equals the clamped full width unless shortened to fit. */
  readonly width: number
  /** True when even shortened no free spot existed, so it overlaps another label or its mark. */
  readonly crowded: boolean
}

type Span = readonly [number, number]
type PlacedInternal = PlacedLabel & { readonly minWidth: number }
type VisibleMark = {
  readonly id: string
  readonly box: Rect
  readonly anchor: number
  readonly width: number
  readonly minWidth: number
}
type Candidate = {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly score: number
}
type CrowdedCandidate = {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly badgeHits: number
  readonly overlapCells: number
  readonly score: number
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

/** Places labels for every visible mark inside `pane`, avoiding `covered` (words over the pane), each mark's own box, and each other. */
export function placeLabels(marks: readonly LabelMark[], pane: PaneSize, covered?: Rect): PlacedLabel[] {
  if (pane.columns <= 0 || pane.rows <= 0 || marks.length === 0) return []
  const visible = marks.flatMap((mark): VisibleMark[] => {
    const box = clipRect(mark.box, pane)
    if (!box) return []
    const width = Math.max(1, Math.min(mark.width, pane.columns))
    const minWidth = Math.max(1, Math.min(mark.minWidth ?? Math.min(width, 3), width))
    const anchor = clamp(mark.anchor ?? box.left, 0, pane.columns - 1)
    return [{ id: mark.id, box, anchor, width, minWidth }]
  })
  const placed: PlacedInternal[] = []
  for (let index = 0; index < visible.length; index++) {
    const mark = visible[index]!
    const others = visible.filter((_, at) => at !== index).map((one) => one.box)
    const chosen = placeOne(mark, others, placed, pane, covered)
    placed.push({ ...chosen, minWidth: mark.minWidth })
  }
  return placed.map(({ id, left, top, width, crowded }) => ({ id, left, top, width, crowded }))
}

/** A label shown whole (when selected or under the pointer): same row, pulled left only if needed to stay inside the pane. */
export function wholeLabel(
  placed: PlacedLabel,
  fullWidth: number,
  columns: number,
): { readonly left: number; readonly top: number; readonly width: number } {
  const width = Math.max(1, Math.min(fullWidth, columns))
  if (width <= placed.width) return { left: placed.left, top: placed.top, width: placed.width }
  return { left: Math.max(0, Math.min(placed.left, columns - width)), top: placed.top, width }
}

function placeOne(
  mark: VisibleMark,
  others: readonly Rect[],
  placed: readonly PlacedInternal[],
  pane: PaneSize,
  covered?: Rect,
): PlacedLabel {
  // Tier 1: full width, no overlap with words, own mark, or placed labels.
  const full = bestFree(mark, others, placed, pane, covered, mark.width, mark.width)
  if (full) return { id: mark.id, left: full.left, top: full.top, width: full.width, crowded: false }

  // Tier 2: shortened into a free gap (at least minWidth), still no overlap with words, own mark, or placed labels.
  const narrowed = bestFree(mark, others, placed, pane, covered, mark.minWidth, mark.width - 1)
  if (narrowed) return { id: mark.id, left: narrowed.left, top: narrowed.top, width: narrowed.width, crowded: false }

  // Tier 3a: allow overlapping placed labels, still avoiding words and own mark.
  const overLabels = bestCrowded(mark, others, placed, pane, covered, true)
  if (overLabels)
    return { id: mark.id, left: overLabels.left, top: overLabels.top, width: overLabels.width, crowded: true }

  // Tier 3b: own mark + words leave no room anywhere (e.g. a full-pane mark); stay inside pane, avoid words if possible.
  const overBox = bestCrowded(mark, others, placed, pane, covered, false) ?? bestCrowded(mark, others, placed, pane, undefined, false)!
  return { id: mark.id, left: overBox.left, top: overBox.top, width: overBox.width, crowded: true }
}

function bestFree(
  mark: VisibleMark,
  others: readonly Rect[],
  placed: readonly PlacedInternal[],
  pane: PaneSize,
  covered: Rect | undefined,
  minWidth: number,
  maxWidth: number,
): Candidate | undefined {
  if (maxWidth < minWidth) return
  let best: Candidate | undefined
  for (let top = 0; top < pane.rows; top++) {
    const onRow = placed.filter((one) => one.top === top)
    const blocked: Span[] = [
      ...spanOf(covered, top),
      ...spanOf(mark.box, top),
      ...onRow.map((one): Span => [one.left, one.left + one.width]),
    ]
    const runs = freeRuns(pane.columns, blocked)
    for (const [start, end] of runs) {
      const length = end - start
      if (length < minWidth) continue
      const width = Math.min(maxWidth, length)
      const missing = (mark.width - width) * 8
      for (const left of runCandidates(mark, others, top, start, end, width, pane.columns)) {
        const score = missing + positionCost(mark, others, onRow, left, top, width, pane.columns)
        if (!best || score < best.score) best = { left, top, width, score }
      }
    }
  }
  return best
}

function bestCrowded(
  mark: VisibleMark,
  others: readonly Rect[],
  placed: readonly PlacedInternal[],
  pane: PaneSize,
  covered: Rect | undefined,
  avoidOwn: boolean,
): CrowdedCandidate | undefined {
  let best: CrowdedCandidate | undefined
  for (let top = 0; top < pane.rows; top++) {
    const onRow = placed.filter((one) => one.top === top)
    const blocked: Span[] = [...spanOf(covered, top), ...(avoidOwn ? spanOf(mark.box, top) : [])]
    const runs = freeRuns(pane.columns, blocked)
    for (const [start, end] of runs) {
      const length = end - start
      if (length < mark.minWidth) continue
      const width = Math.min(mark.width, length)
      const minL = start
      const maxL = end - width
      const ideal = clamp(mark.anchor, 0, pane.columns - width)
      const lefts = unique([
        clamp(ideal, minL, maxL),
        minL,
        maxL,
        ...onRow.flatMap((one) => [
          clamp(one.left + one.minWidth, minL, maxL),
          clamp(one.left + one.width, minL, maxL),
          clamp(one.left - width, minL, maxL),
        ]),
      ])
      for (const left of lefts) {
        const right = left + width
        let badgeHits = 0
        let overlapCells = 0
        for (const one of onRow) {
          const hit = Math.min(right, one.left + one.width) - Math.max(left, one.left)
          if (hit > 0) overlapCells += hit
          if (left < one.left + one.minWidth && one.left < right) badgeHits++
        }
        const score = (mark.width - width) * 8 + positionCost(mark, others, onRow, left, top, width, pane.columns)
        if (
          !best ||
          badgeHits < best.badgeHits ||
          (badgeHits === best.badgeHits && overlapCells < best.overlapCells) ||
          (badgeHits === best.badgeHits && overlapCells === best.overlapCells && score < best.score)
        )
          best = { left, top, width, badgeHits, overlapCells, score }
      }
    }
  }
  return best
}

function runCandidates(
  mark: VisibleMark,
  others: readonly Rect[],
  top: number,
  start: number,
  end: number,
  width: number,
  columns: number,
): number[] {
  const minL = start
  const maxL = end - width
  const ideal = clamp(mark.anchor, 0, columns - width)
  const box = mark.box
  const points = [
    clamp(ideal, minL, maxL),
    clamp(box.left + box.width, minL, maxL),
    clamp(box.left - width, minL, maxL),
  ]
  if (minL + 1 <= maxL) points.push(minL + 1)
  if (maxL - 1 >= minL) points.push(maxL - 1)
  if (minL + 1 <= maxL - 1) points.push(clamp(ideal, minL + 1, maxL - 1))
  for (const other of others) {
    if (top < other.top || top >= other.top + other.height) continue
    points.push(clamp(other.left - width, minL, maxL), clamp(other.left + other.width, minL, maxL))
  }
  return unique(points)
}

function positionCost(
  mark: VisibleMark,
  others: readonly Rect[],
  onRow: readonly PlacedInternal[],
  left: number,
  top: number,
  width: number,
  columns: number,
): number {
  const box = mark.box
  const bLeft = box.left
  const bTop = box.top
  const bRight = box.left + box.width
  const bBottom = box.top + box.height
  const right = left + width
  const dy = top < bTop ? bTop - 1 - top : top >= bBottom ? top - bBottom : 0
  const dx = right <= bLeft ? bLeft - right : left >= bRight ? left - bRight : 0
  const sideRank = top < bTop ? 0 : top >= bBottom ? 1 : left >= bRight ? 2 : right <= bLeft ? 3 : 4
  const ideal = clamp(mark.anchor, 0, columns - width)
  const align = sideRank <= 1 ? Math.abs(left - ideal) : sideRank <= 3 ? top - bTop : Math.abs(left - ideal) + Math.abs(top - bTop)
  // A 1-column gap keeps same-colour pills visually separate on the same row.
  const touch = onRow.some((one) => one.left + one.width === left || one.left === right) ? 5 : 0
  let otherPenalty = 0
  for (const other of others) {
    if (top < other.top || top >= other.top + other.height || left >= other.left + other.width || other.left >= right)
      continue
    const onBorder =
      top === other.top ||
      top === other.top + other.height - 1 ||
      left <= other.left ||
      right >= other.left + other.width
    otherPenalty += onBorder ? 16 : 2
  }
  return (dy * 2 + dx) * 10 + sideRank * 4 + Math.min(align, 20) + touch + otherPenalty
}

function freeRuns(columns: number, blocked: readonly Span[]): Span[] {
  const sorted = blocked
    .map(([a, b]): Span => [Math.max(0, a), Math.min(columns, b)])
    .filter(([a, b]) => b > a)
    .toSorted((a, b) => a[0] - b[0])
  const runs: Span[] = []
  let cursor = 0
  for (const [start, end] of sorted) {
    if (start > cursor) runs.push([cursor, start])
    cursor = Math.max(cursor, end)
  }
  if (cursor < columns) runs.push([cursor, columns])
  return runs
}

function spanOf(rect: Rect | undefined, row: number): Span[] {
  if (!rect || row < rect.top || row >= rect.top + rect.height) return []
  return [[rect.left, rect.left + rect.width]]
}

function clipRect(rect: Rect, pane: PaneSize): Rect | undefined {
  const left = Math.max(0, rect.left)
  const top = Math.max(0, rect.top)
  const right = Math.min(pane.columns, rect.left + rect.width)
  const bottom = Math.min(pane.rows, rect.top + rect.height)
  if (right <= left || bottom <= top) return
  return { left, top, width: right - left, height: bottom - top }
}

function unique(values: readonly number[]): number[] {
  return [...new Set(values)]
}

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(Math.max(min, max), value))
}
