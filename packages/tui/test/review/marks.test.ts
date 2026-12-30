import { describe, expect, test } from "bun:test"
import { ManualClock } from "@opentui/core/testing"
import {
  cellPoint,
  contains,
  cellBox,
  cover,
  gridStep,
  inCell,
  markAt,
  nudge,
  outline,
  paint,
  REDRAW_MS,
  throttle,
  toPicture,
  viewOf,
  ZOOM_MAX,
  type Point,
  type View,
} from "../../src/review/marks"

// The workspace's spec docs/specs/review-in-openforge.md, second version: marks on a picture in its own pixels, from
// cells (the mouse inside tmux, and everywhere openforge reads it) and from keys.

const PICTURE = { width: 1200, height: 800 }
// The owner's cell, 10 × 21 px; a picture beside its comparison at 127 columns has a room of about 60 × 34 cells.
const CELL = { width: 10, height: 21 }
const ROOM = { width: 600, height: 714 }

describe("a picture's view", () => {
  test("fitted at zoom 1, centred, never larger than its pixels", () => {
    const view = viewOf(PICTURE, ROOM, 1, { x: 0.5, y: 0.5 })
    expect(view.scale).toBe(0.5)
    expect(view.left).toBe(0)
    expect(view.top).toBe((714 - 400) / 2)
    expect(viewOf({ width: 100, height: 50 }, ROOM, 1, { x: 0, y: 0 }).scale).toBe(1)
  })

  test("zoomed, its place a share across each axis; the zoom kept from 1 to 16", () => {
    const view = viewOf(PICTURE, ROOM, 2, { x: 1, y: 0 })
    expect(view.scale).toBe(1)
    expect(view.left).toBe(600 - 1200)
    expect(Math.abs(view.top)).toBe(0)
    expect(viewOf(PICTURE, ROOM, 99, { x: 0, y: 0 }).scale).toBe(0.5 * ZOOM_MAX)
    expect(viewOf(PICTURE, ROOM, 0.1, { x: 0, y: 0 }).scale).toBe(0.5)
  })

  test("not zoomed, it stands in the room's middle, else right under the words over its top, and fits below them", () => {
    // 600 × 400 in 714 px: 157 px over it, enough for words of 100 px, not for 200.
    expect(viewOf(PICTURE, ROOM, 1, { x: 0.5, y: 0.5 }, 0).top).toBe(157)
    expect(viewOf(PICTURE, ROOM, 1, { x: 0.5, y: 0.5 }, 100).top).toBe(157)
    expect(viewOf(PICTURE, ROOM, 1, { x: 0.5, y: 0.5 }, 200).top).toBe(200)
    // Words of 400 px leave 314: the picture shrinks to fit there, right under them.
    const low = viewOf(PICTURE, ROOM, 1, { x: 0.5, y: 0.5 }, 400)
    expect(low.scale).toBe(314 / 800)
    expect(low.top).toBe(400)
    expect(low.top + low.height).toBeLessThanOrEqual(714)
    // Zoomed, it stays clear of them while it can, goes up to the room's end as it grows, and then the words don't count.
    expect(viewOf(PICTURE, ROOM, 1.5, { x: 0.5, y: 0.5 }, 100).top).toBe(100)
    expect(viewOf(PICTURE, ROOM, 1.75, { x: 0.5, y: 0.5 }, 100).top).toBeCloseTo(714 - 700)
    expect(Math.abs(viewOf(PICTURE, ROOM, 2, { x: 0.5, y: 0 }, 400).top)).toBe(0)
  })
})

const drag = (view: View, from: Point, to: Point) =>
  cover(cellBox(view, PICTURE, CELL, from), cellBox(view, PICTURE, CELL, to))

describe("marks from cells", () => {
  const view = viewOf(PICTURE, ROOM, 1, { x: 0.5, y: 0.5 })

  test("a drag takes both end cells whole, in the picture's pixels, whichever way it went", () => {
    // Rows from the picture's top: (714 − 400) / 2 = 157 px, so row 8 starts at 168 px, 22 picture pixels down.
    const box = drag(view, [10, 8], [19, 11])
    expect(box).toEqual({ x: 200, y: 22, w: 200, h: 168 })
    expect(drag(view, [19, 11], [10, 8])).toEqual(box)
  })

  test("a drag outside the picture is kept to its edges, and one wholly outside makes nothing", () => {
    expect(drag(view, [50, 20], [70, 40])).toEqual({ x: 1000, y: 526, w: 200, h: 274 })
    expect(drag(view, [0, 0], [5, 3])).toBeUndefined()
  })

  test("a click is its cell's middle; at 16× the same cell is 16 times finer", () => {
    expect(cellPoint(view, PICTURE, CELL, [30, 17])).toEqual([610, 421])
    const close = viewOf(PICTURE, ROOM, 16, { x: 0, y: 0 })
    expect(cellPoint(close, PICTURE, CELL, [30, 17])).toEqual([38, 46])
    expect(inCell(view, CELL, [610, 421], [30, 17])).toBe(true)
    expect(inCell(view, CELL, [610, 421], [31, 17])).toBe(false)
  })

  test("an outline needs 3 points, its box their bounds, at most 64 kept", () => {
    expect(
      outline([
        [1, 1],
        [5, 5],
      ]),
    ).toBeUndefined()
    expect(
      outline([
        [10, 20],
        [40, 20],
        [25, 60],
      ]),
    ).toEqual({
      x: 10,
      y: 20,
      w: 30,
      h: 40,
      points: [
        [10, 20],
        [40, 20],
        [25, 60],
      ],
    })
    const many = Array.from({ length: 70 }, (_, at) => [at, at % 2] as const)
    expect(outline(many)?.points).toHaveLength(64)
  })

  test("a point picks the mark it is in, the smallest first; an outline by its inside, not its box", () => {
    const marks = [
      { id: "big", shape: { x: 0, y: 0, w: 500, h: 500 } },
      { id: "small", shape: { x: 100, y: 100, w: 50, h: 50 } },
      {
        id: "tri",
        shape: {
          x: 600,
          y: 0,
          w: 100,
          h: 100,
          points: [
            [600, 0],
            [700, 0],
            [600, 100],
          ] as const,
        },
      },
    ]
    expect(markAt(marks, [120, 120])?.id).toBe("small")
    expect(markAt(marks, [300, 300])?.id).toBe("big")
    expect(markAt(marks, [610, 10])?.id).toBe("tri")
    expect(markAt(marks, [690, 90])).toBeUndefined()
    expect(contains(marks[2]!.shape, [690, 90])).toBe(false)
  })
})

describe("marks by key", () => {
  test("Shift+arrows size a mark by one screen pixel: two picture pixels at half size, one at 16×", () => {
    const box = { x: 100, y: 100, w: 50, h: 50 }
    const half = viewOf(PICTURE, ROOM, 1, { x: 0.5, y: 0.5 })
    expect(nudge(box, PICTURE, half, "size", [1, 0])).toEqual({ x: 100, y: 100, w: 52, h: 50 })
    expect(nudge(box, PICTURE, half, "move", [0, -1])).toEqual({ x: 100, y: 98, w: 50, h: 50 })
    const close = viewOf(PICTURE, ROOM, 16, { x: 0, y: 0 })
    expect(nudge(box, PICTURE, close, "size", [-1, 0])).toEqual({ x: 100, y: 100, w: 49, h: 50 })
    // Kept inside the picture.
    expect(nudge({ x: 0, y: 0, w: 10, h: 10 }, PICTURE, half, "move", [-1, -1])).toEqual({ x: 0, y: 0, w: 10, h: 10 })
  })

  test("an outline moves with its points", () => {
    const tri = outline([
      [10, 20],
      [40, 20],
      [25, 60],
    ])!
    const view = viewOf(PICTURE, ROOM, 2, { x: 0, y: 0 })
    expect(nudge(tri, PICTURE, view, "move", [1, 1])).toEqual({
      x: 11,
      y: 21,
      w: 30,
      h: 40,
      points: [
        [11, 21],
        [41, 21],
        [26, 61],
      ],
    })
  })

  test("N's grid: a digit narrows to its third, an arrow moves a quarter, Shift sizes a fifth, 8 px at least", () => {
    const all = { x: 0, y: 0, w: 1200, h: 800 }
    const top = gridStep(all, PICTURE, "3", false)!
    expect(top).toEqual({ x: 800, y: 0, w: 400, h: 800 / 3 })
    expect(gridStep(top, PICTURE, "left", false)).toEqual({ x: 700, y: 0, w: 400, h: 800 / 3 })
    expect(gridStep(top, PICTURE, "right", true)).toEqual({ x: 720, y: 0, w: 480, h: 800 / 3 })
    expect(gridStep({ x: 0, y: 0, w: 9, h: 9 }, PICTURE, "5", false)).toEqual({ x: 3, y: 3, w: 8, h: 8 })
    expect(gridStep(all, PICTURE, "a", false)).toBeUndefined()
  })
})

describe("drawing into the pixels", () => {
  test("a stroke in its colour over a dark edge, inside the pixels only", () => {
    const width = 20
    const rgba = new Uint8Array(width * width * 4).fill(255)
    paint(rgba, width, width, [
      {
        points: [
          [5, 5],
          [15, 5],
          [15, 15],
          [5, 15],
        ],
        closed: true,
        color: [0, 128, 255],
      },
      {
        points: [
          [-50, -50],
          [-40, -40],
        ],
        closed: false,
        color: [255, 0, 0],
      },
    ])
    const at = (x: number, y: number) => Array.from(rgba.slice((y * width + x) * 4, (y * width + x) * 4 + 4))
    expect(at(10, 5)).toEqual([0, 128, 255, 255])
    expect(at(5, 10)).toEqual([0, 128, 255, 255])
    // The edge: darkened, not the colour.
    expect(at(10, 7)[0]).toBeLessThan(255)
    expect(at(10, 7)).not.toEqual([0, 128, 255, 255])
    expect(at(10, 10)).toEqual([255, 255, 255, 255])
  })
})

describe("sending a picture again while a mark is dragged", () => {
  test("at most once every REDRAW_MS, the first at once and the last never lost", () => {
    const clock = new ManualClock()
    clock.setTime(1_000)
    const sent: number[] = []
    const send = throttle(clock, REDRAW_MS, (value: number) => sent.push(value))
    // A drag: a move every 10 ms for 400 ms.
    for (let at = 0; at <= 40; at++) {
      send(at)
      clock.advance(10)
    }
    expect(sent[0]).toBe(0)
    expect(sent.length).toBeLessThanOrEqual(Math.ceil(400 / REDRAW_MS) + 1)
    clock.advance(REDRAW_MS)
    expect(sent.at(-1)).toBe(40)
    // Each send at least REDRAW_MS after the one before: none closer than the clock allows.
    const again = throttle(clock, REDRAW_MS, () => sent.push(clock.now()))
    sent.length = 0
    for (let at = 0; at < 20; at++) {
      again()
      clock.advance(7)
    }
    clock.advance(REDRAW_MS)
    sent.slice(1).forEach((time, at) => expect(time - sent[at]!).toBeGreaterThanOrEqual(REDRAW_MS))
  })

  test("flush sends what waits at once, cancel drops it", () => {
    const clock = new ManualClock()
    const sent: string[] = []
    const send = throttle(clock, REDRAW_MS, (value: string) => sent.push(value))
    send("a")
    send("b")
    send.flush()
    expect(sent).toEqual(["a", "b"])
    send("c")
    send.cancel()
    clock.advance(REDRAW_MS * 2)
    expect(sent).toEqual(["a", "b"])
  })
})

test("a picture's pixel from the room is kept inside the picture", () => {
  const view = viewOf(PICTURE, ROOM, 1, { x: 0.5, y: 0.5 })
  expect(toPicture(view, PICTURE, -10, 0)).toEqual([0, 0])
  expect(toPicture(view, PICTURE, 9999, 9999)).toEqual([1200, 800])
})
