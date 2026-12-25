import { describe, expect, test } from "bun:test"
import { markBox, placeLabels, wholeLabel, type LabelMark, type PaneSize, type PlacedLabel, type Rect } from "../../src/review/labels"
import { viewOf } from "../../src/review/marks"

const overlaps = (a: Rect, b: Rect) =>
  a.left < b.left + b.width &&
  b.left < a.left + a.width &&
  a.top < b.top + b.height &&
  b.top < a.top + a.height

const rectOf = (label: PlacedLabel): Rect => ({ left: label.left, top: label.top, width: label.width, height: 1 })

const inside = (label: PlacedLabel, pane: PaneSize) =>
  label.left >= 0 && label.left + label.width <= pane.columns && label.top >= 0 && label.top < pane.rows && label.width >= 1

/** Checks the invariants that must hold whenever space allows: inside pane, no label-label overlap, no own-mark overlap, no covered overlap. */
function expectClean(
  placed: readonly PlacedLabel[],
  marks: readonly LabelMark[],
  pane: PaneSize,
  covered?: Rect,
) {
  expect(placed).toHaveLength(marks.length)
  for (const label of placed) {
    expect(inside(label, pane), `${label.id} inside pane`).toBe(true)
    const rect = rectOf(label)
    const own = marks.find((mark) => mark.id === label.id)!
    expect(overlaps(rect, own.box), `${label.id} must not cover its own mark`).toBe(false)
    if (covered) expect(overlaps(rect, covered), `${label.id} must not cover words over pane`).toBe(false)
  }
  for (let i = 0; i < placed.length; i++)
    for (let j = i + 1; j < placed.length; j++)
      expect(
        overlaps(rectOf(placed[i]!), rectOf(placed[j]!)),
        `${placed[i]!.id} and ${placed[j]!.id} must not overlap`,
      ).toBe(false)
}

describe("label placement on pictures", () => {
  test("a lone mark with room above keeps its label right above it, as today", () => {
    const pane = { columns: 61, rows: 38 }
    const marks: LabelMark[] = [{ id: "m1", box: { left: 10, top: 10, width: 6, height: 3 }, width: 24 }]
    const placed = placeLabels(marks, pane)
    expectClean(placed, marks, pane)
    expect(placed[0]).toMatchObject({ id: "m1", left: 10, top: 9, width: 24, crowded: false })
  })

  test("marks at every edge and corner stay inside the pane and never cover their own mark", () => {
    const pane = { columns: 76, rows: 14 }
    const covered: Rect = { left: 0, top: 0, width: 75, height: 2 }
    const cases: Array<{ name: string; box: Rect; covered?: Rect; expectedSide: "above" | "below" | "beside" }> = [
      { name: "top edge without words", box: { left: 20, top: 0, width: 4, height: 2 }, expectedSide: "below" },
      { name: "top edge under words (80x24 case)", box: { left: 20, top: 2, width: 4, height: 2 }, covered, expectedSide: "below" },
      { name: "top-left corner under words", box: { left: 0, top: 2, width: 4, height: 2 }, covered, expectedSide: "below" },
      { name: "top-right corner under words", box: { left: 72, top: 2, width: 4, height: 2 }, covered, expectedSide: "below" },
      { name: "bottom edge", box: { left: 20, top: 12, width: 4, height: 2 }, covered, expectedSide: "above" },
      { name: "bottom-left corner", box: { left: 0, top: 12, width: 4, height: 2 }, covered, expectedSide: "above" },
      { name: "bottom-right corner", box: { left: 72, top: 12, width: 4, height: 2 }, covered, expectedSide: "above" },
      { name: "left edge middle", box: { left: 0, top: 6, width: 4, height: 2 }, covered, expectedSide: "above" },
      { name: "right edge middle", box: { left: 72, top: 6, width: 4, height: 2 }, covered, expectedSide: "above" },
      { name: "full-height on left (no above or below)", box: { left: 0, top: 2, width: 4, height: 12 }, covered, expectedSide: "beside" },
      { name: "full-height on right (no above or below)", box: { left: 72, top: 2, width: 4, height: 12 }, covered, expectedSide: "beside" },
    ]
    for (const one of cases) {
      const marks: LabelMark[] = [{ id: one.name, box: one.box, width: 32 }]
      const placed = placeLabels(marks, pane, one.covered)
      expectClean(placed, marks, pane, one.covered)
      const label = placed[0]!
      expect(label.width, one.name).toBe(32)
      if (one.expectedSide === "above") expect(label.top, one.name).toBe(one.box.top - 1)
      if (one.expectedSide === "below") expect(label.top, one.name).toBe(one.box.top + one.box.height)
      if (one.expectedSide === "beside") {
        expect(label.top, one.name).toBeGreaterThanOrEqual(one.box.top)
        expect(label.top, one.name).toBeLessThan(one.box.top + one.box.height)
      }
    }
  })

  test("two close marks side by side (191x48 case): first above, second below, both whole and readable", () => {
    const pane = { columns: 93, rows: 38 }
    const covered: Rect = { left: 0, top: 0, width: 77, height: 2 }
    const marks: LabelMark[] = [
      { id: "m1", box: { left: 4, top: 6, width: 6, height: 3 }, width: 32 },
      { id: "m2", box: { left: 10, top: 6, width: 6, height: 3 }, width: 32 },
    ]
    const placed = placeLabels(marks, pane, covered)
    expectClean(placed, marks, pane, covered)
    expect(placed[0]).toMatchObject({ id: "m1", left: 4, top: 5, width: 32, crowded: false })
    expect(placed[1]).toMatchObject({ id: "m2", left: 10, top: 9, width: 32, crowded: false })
  })

  test("two close marks at top edge under words (80x24): first below, second beside, neither covers either mark", () => {
    const pane = { columns: 76, rows: 14 }
    const covered: Rect = { left: 0, top: 0, width: 75, height: 2 }
    const marks: LabelMark[] = [
      { id: "m1", box: { left: 20, top: 2, width: 4, height: 2 }, width: 32 },
      { id: "m2", box: { left: 23, top: 2, width: 3, height: 2 }, width: 32 },
    ]
    const placed = placeLabels(marks, pane, covered)
    expectClean(placed, marks, pane, covered)
    expect(placed[0]).toMatchObject({ id: "m1", top: 4, width: 32 })
    expect(placed[1]).toMatchObject({ id: "m2", top: 2, left: 26, width: 32 })
    // Neither covers the other's mark either.
    expect(overlaps(rectOf(placed[0]!), marks[1]!.box)).toBe(false)
    expect(overlaps(rectOf(placed[1]!), marks[0]!.box)).toBe(false)

    // Reversed order (right box first, left box second — as seen in Views twelve at 80x24): still covers neither mark.
    const reversed: LabelMark[] = [
      { id: "m1", box: { left: 23, top: 2, width: 3, height: 2 }, width: 32 },
      { id: "m2", box: { left: 20, top: 2, width: 4, height: 2 }, width: 32 },
    ]
    const placedRev = placeLabels(reversed, pane, covered)
    expectClean(placedRev, reversed, pane, covered)
    expect(overlaps(rectOf(placedRev[0]!), reversed[1]!.box)).toBe(false)
    expect(overlaps(rectOf(placedRev[1]!), reversed[0]!.box)).toBe(false)
  })

  test("two marks stacked vertically: first above, second below rather than covering the first mark", () => {
    const pane = { columns: 61, rows: 38 }
    const marks: LabelMark[] = [
      { id: "m1", box: { left: 10, top: 6, width: 6, height: 2 }, width: 24 },
      { id: "m2", box: { left: 10, top: 8, width: 6, height: 2 }, width: 24 },
    ]
    const placed = placeLabels(marks, pane)
    expectClean(placed, marks, pane)
    expect(placed[0]!.top).toBe(5)
    expect(placed[1]!.top).toBe(10)
    expect(overlaps(rectOf(placed[1]!), marks[0]!.box)).toBe(false)
  })

  test("five marks close together in a row, column, cluster and corner: all whole, none overlap labels or own mark", () => {
    const pane = { columns: 61, rows: 38 }
    const covered: Rect = { left: 0, top: 0, width: 55, height: 2 }
    const layouts: Record<string, LabelMark[]> = {
      row: Array.from({ length: 5 }, (_, i) => ({
        id: `r${i}`,
        box: { left: 4 + i * 6, top: 10, width: 5, height: 3 },
        width: 28,
      })),
      column: Array.from({ length: 5 }, (_, i) => ({
        id: `c${i}`,
        box: { left: 10, top: 4 + i * 3, width: 6, height: 3 },
        width: 28,
      })),
      cluster: [
        { id: "k1", box: { left: 10, top: 10, width: 5, height: 3 }, width: 28 },
        { id: "k2", box: { left: 15, top: 10, width: 5, height: 3 }, width: 28 },
        { id: "k3", box: { left: 10, top: 13, width: 5, height: 3 }, width: 28 },
        { id: "k4", box: { left: 15, top: 13, width: 5, height: 3 }, width: 28 },
        { id: "k5", box: { left: 12, top: 11, width: 5, height: 3 }, width: 28 },
      ],
      corner: Array.from({ length: 5 }, (_, i) => ({
        id: `t${i}`,
        box: { left: i * 2, top: 2, width: 4, height: 2 },
        width: 28,
      })),
    }
    for (const [name, marks] of Object.entries(layouts)) {
      const placed = placeLabels(marks, pane, covered)
      expectClean(placed, marks, pane, covered)
      for (const label of placed) expect(label.width, `${name}/${label.id}`).toBe(28)
    }
  })

  test("overlapping marks: identical boxes spread above/below/beside; a small mark inside a big mark stays near itself", () => {
    const pane = { columns: 61, rows: 38 }
    const same: LabelMark[] = Array.from({ length: 5 }, (_, i) => ({
      id: `s${i}`,
      box: { left: 10, top: 10, width: 6, height: 3 },
      width: 24,
    }))
    const placedSame = placeLabels(same, pane)
    expectClean(placedSame, same, pane)
    expect(placedSame[0]!.top).toBe(9)
    expect(placedSame[1]!.top).toBe(13)
    expect(placedSame[2]).toMatchObject({ left: 16, top: 10 })

    const nested: LabelMark[] = [
      { id: "big", box: { left: 2, top: 4, width: 44, height: 22 }, width: 24 },
      { id: "small", box: { left: 18, top: 14, width: 6, height: 3 }, width: 20 },
    ]
    const placedNested = placeLabels(nested, pane)
    expectClean(placedNested, nested, pane)
    expect(placedNested[0]!.top).toBe(3)
    // Inner mark's label sits right above the inner mark, not flung 12 rows outside the big box.
    expect(placedNested[1]).toMatchObject({ id: "small", left: 18, top: 13, width: 20 })
  })

  test("long texts never overflow the pane and stay readable", () => {
    const pane = { columns: 40, rows: 12 }
    const marks: LabelMark[] = [
      { id: "m1", box: { left: 30, top: 5, width: 6, height: 2 }, width: 120 },
      { id: "m2", box: { left: 2, top: 5, width: 6, height: 2 }, width: 80 },
    ]
    const placed = placeLabels(marks, pane)
    expectClean(placed, marks, pane)
    expect(placed[0]!.width).toBe(40)
    expect(placed[1]!.width).toBe(40)
  })

  test("tiny windows: shortens into free gaps before overlapping, never drops a mark, and wholeLabel expands cleanly", () => {
    // 35 × 3 pane with 5 marks on row 1: only 2 full 32-col labels fit on rows 0 and 2; the rest fit shortened on row 1.
    const pane = { columns: 35, rows: 3 }
    const marks: LabelMark[] = Array.from({ length: 5 }, (_, i) => ({
      id: `m${i + 1}`,
      box: { left: 2 + i * 6, top: 1, width: 3, height: 1 },
      width: 32,
      minWidth: 3,
    }))
    const placed = placeLabels(marks, pane)
    expectClean(placed, marks, pane)
    expect(placed[0]!.width).toBe(32)
    expect(placed[1]!.width).toBe(32)
    for (const label of placed.slice(2)) {
      expect(label.width).toBeGreaterThanOrEqual(3)
      const expanded = wholeLabel(label, 32, pane.columns)
      expect(expanded.top).toBe(label.top)
      expect(expanded.width).toBe(32)
      expect(expanded.left).toBeGreaterThanOrEqual(0)
      expect(expanded.left + expanded.width).toBeLessThanOrEqual(pane.columns)
      // Expanded label always covers its original span so hovering it cannot flicker.
      expect(expanded.left).toBeLessThanOrEqual(label.left)
      expect(expanded.left + expanded.width).toBeGreaterThanOrEqual(label.left + label.width)
    }

    // Extreme overflow: 10 marks in a 20 × 2 pane — every mark still gets a label inside the pane (nothing disappears silently).
    const tiny = { columns: 20, rows: 2 }
    const many: LabelMark[] = Array.from({ length: 10 }, (_, i) => ({
      id: `x${i + 1}`,
      box: { left: i * 2, top: 1, width: 1, height: 1 },
      width: 18,
      minWidth: 3,
    }))
    const placedMany = placeLabels(many, tiny)
    expect(placedMany).toHaveLength(10)
    for (const label of placedMany) expect(inside(label, tiny)).toBe(true)

    // Full-pane mark: still places the label inside the pane rather than dropping it.
    const full: LabelMark[] = [{ id: "all", box: { left: 0, top: 0, width: 20, height: 2 }, width: 12 }]
    const placedFull = placeLabels(full, tiny)
    expect(placedFull).toHaveLength(1)
    expect(inside(placedFull[0]!, tiny)).toBe(true)
  })

  test("marks zoomed out of view produce no label; partially visible marks still do", () => {
    const pane = { columns: 61, rows: 38 }
    const marks: LabelMark[] = [
      { id: "gone", box: { left: -20, top: -10, width: 10, height: 5 }, width: 20 },
      { id: "partial", box: { left: -4, top: 10, width: 10, height: 4 }, width: 20 },
    ]
    const placed = placeLabels(marks, pane)
    expect(placed.map((label) => label.id)).toEqual(["partial"])
    expect(inside(placed[0]!, pane)).toBe(true)
    expect(overlaps(rectOf(placed[0]!), { left: 0, top: 10, width: 6, height: 4 })).toBe(false)
  })

  test("markBox converts picture coordinates to the exact pane cells a mark covers", () => {
    // 80 × 24 case (14.png): 1350 × 900 picture in 76 × 14 pane (760 × 294 px), 2 rows of words (42 px).
    const cell = { width: 10, height: 21 }
    const view = viewOf({ width: 1350, height: 900 }, { width: 76 * cell.width, height: 14 * cell.height }, 1, { x: 0.5, y: 0.5 }, 2 * cell.height)
    const box = markBox(view, cell, { x: 60, y: 60, w: 80, h: 60 })
    expect(box).toEqual({ left: 20, top: 2, width: 4, height: 2 })
  })
})
