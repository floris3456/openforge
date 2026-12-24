import { describe, expect, test } from "bun:test"
import type { PacerReviewItem } from "@opencode/client"
import { taskMentions, taskWords } from "../../src/review/ids"
import { linesFrom, reviewLayout, reviewLayouts, type LayoutInput } from "../../src/review/layout"
import { viewOf } from "../../src/review/marks"
import { textColumns, textRows, wordsSize } from "../../src/review/words"

// The workspace's spec docs/specs/review-in-openforge.md: which words may be tasks (section 2), and the screen's room at
// the owner's size and others ("The size it is made for", "Other window sizes").

describe("task mentions", () => {
  test("a 12-character word of the id alphabet, bare or in brackets", () => {
    expect(taskMentions("see m08pfywx4es4 and [ekc3k89yxff9].")).toEqual([
      { id: "m08pfywx4es4", start: 4, end: 16 },
      { id: "ekc3k89yxff9", start: 22, end: 34 },
    ])
  })

  test("never inside a longer word, a hash or a path's word with other letters, nor with i, l, o or u", () => {
    expect(taskMentions("a".repeat(64))).toEqual([])
    expect(taskMentions("xm08pfywx4es4 m08pfywx4es4x m08pfywx4es4_x")).toEqual([])
    expect(taskMentions("m08pfywx4esi m08pfywx4esl m08pfywx4eso m08pfywx4esu")).toEqual([])
    expect(taskMentions("M08PFYWX4ES4")).toEqual([])
  })

  test("a round before or after makes one phrase with it", () => {
    const text = "round 2 of m08pfywx4es4; Task ekc3k89yxff9's round 3; pa3asva5snyq, round 1 and 1qec3z1x1vjy round 12"
    expect(taskMentions(text).map((m) => [text.slice(m.start, m.end), m.id, m.round])).toEqual([
      ["round 2 of m08pfywx4es4", "m08pfywx4es4", 2],
      ["ekc3k89yxff9's round 3", "ekc3k89yxff9", 3],
      ["pa3asva5snyq, round 1", "pa3asva5snyq", 1],
      ["1qec3z1x1vjy round 12", "1qec3z1x1vjy", 12],
    ])
    expect(taskMentions("round 0 of m08pfywx4es4")).toEqual([])
  })

  test("a chat of 1,000 messages is searched within the spec's 20 ms", () => {
    const message =
      "Handed in [m08pfywx4es4] round 2 of ekc3k89yxff9; the build passed on strengthened checks. ".repeat(8)
    const texts = Array.from({ length: 1_000 }, () => message)
    // The quickest round is the search's own time: a busy machine only adds to one, and the first runs code not yet
    // compiled.
    const rounds = Array.from({ length: 20 }, () => {
      const start = performance.now()
      texts.forEach((text) => taskMentions(text))
      taskWords(texts)
      return performance.now() - start
    })
    expect(Math.min(...rounds)).toBeLessThan(20)
  })

  test("the words of many texts, each once", () => {
    expect(taskWords(["m08pfywx4es4 strengthened", "m08pfywx4es4"])).toEqual(["m08pfywx4es4", "strengthened"])
  })
})

const CELL = { width: 10, height: 21 }
type Shown = { width?: number; height?: number; compare?: boolean | "text"; kind?: PacerReviewItem["kind"] }

/** A round of items: pictures of a size, beside a comparison of it or not, texts and decisions. */
const roundOf = (...shown: Shown[]) =>
  shown.map(({ width = 1350, height = 900, compare = false, kind = "picture" }, at): PacerReviewItem => {
    const picture = { sha256: "a".repeat(64), mime: "image/png", width, height }
    const text = { sha256: "b".repeat(64), mime: "text/markdown", lines: 9 }
    if (kind === "decision")
      return {
        n: at + 1,
        kind,
        name: "Which?",
        question: "Which size?",
        comment: "Large.",
        options: ["Large", "Small"],
      }
    if (kind === "text") return { n: at + 1, kind, name: "a.md", file: text }
    return {
      n: at + 1,
      kind,
      name: `view-${at + 1}.png`,
      comment: "The kerb now runs higher along the quay.",
      file: picture,
      ...(compare ? { compare: compare === "text" ? text : picture } : {}),
    }
  })
const words = (item: PacerReviewItem) => ({ title: item.name, lines: item.comment ? [item.comment] : [] })
const laid = (width: number, height: number, items: PacerReviewItem[], more: LayoutInput = {}) =>
  reviewLayout(width, height, { items, cell: CELL, words, ...more })
const times = (count: number, one: Shown) => Array.from({ length: count }, () => one)

describe("the review screen's room", () => {
  test("his 127 × 48 with three pictures beside their comparisons: the panel as high as they are, the rest for the bar", () => {
    const layout = laid(127, 48, roundOf(...times(3, { compare: true })))
    // Two rows of words and 407 px of picture, 20 rows, in the frame.
    expect(layout).toMatchObject({ width: 125, beside: true, panel: 24, inner: { width: 123, height: 22 }, gap: 0 })
    // Every row is somebody's: the header, the panel, the bar and the keys.
    expect(1 + layout.panel + layout.bar.rows + 1).toBe(47)
    expect(layout.bar.tiles).toMatchObject({
      height: 11,
      widths: [30, 30, 30],
      lines: [[0, 1, 2]],
      shown: 1,
      width: 92,
    })
    expect(layout.bar.count).toEqual({ left: 93, top: 1, flat: false })
    expect(layout.bar.comment).toEqual({ left: 0, top: 12, width: 125, height: 8, indent: 0 })
  })

  test("a text and a decision take the rows they need too, no less than half of the window without a picture", () => {
    const lines = (count: number) =>
      Array.from({ length: count }, () => "a line of nine short words that fits its pane")
    const text = (count: number) => ({ text: () => lines(count) })
    // A decision, and a text of a few lines, alone: 24 of the 47 rows. A long text: every row, and it scrolls.
    expect(laid(127, 48, roundOf({ kind: "decision" })).panel).toBe(24)
    expect(laid(127, 48, roundOf({ kind: "text" }), text(7)).panel).toBe(24)
    expect(laid(127, 48, roundOf({ kind: "text" }), text(30)).panel).toBe(1 + 1 + 30 + 2)
    expect(laid(127, 48, roundOf({ kind: "text" }), text(300))).toMatchObject({ panel: 38, gap: 1, bar: { rows: 6 } })
    expect(laid(80, 24, roundOf({ kind: "text" }), text(300)).panel).toBe(15)
    // Beside a picture, each its own: the picture's 24 rows for a short text, the text's for a longer one.
    expect(laid(127, 48, roundOf({ compare: "text" }), text(7)).panel).toBe(24)
    // Half as wide, each of its lines wraps to two rows.
    expect(laid(127, 48, roundOf({ compare: "text" }), text(14)).panel).toBe(2 + 1 + 28 + 2)
    expect(laid(127, 48, roundOf({ compare: true }, { kind: "decision" })).panel).toBe(24)
    // Until it is read, the lines it is said to have stand for it; of a round without items nothing says anything.
    expect(laid(127, 48, roundOf({ kind: "text" })).panel).toBe(24)
    expect(laid(127, 48, [])).toMatchObject({ panel: 38, gap: 1 })
  })

  test("a text's lines take the rows its pane wraps them to", () => {
    // 60 columns: a number, a bar and a space before 24 of a note's label leave 32.
    expect(textColumns(60, 7)).toEqual({ gutter: 2, labels: 24, text: 32 })
    expect(textRows([""], 60, 99)).toBe(1)
    expect(textRows(["x".repeat(32)], 60, 99)).toBe(1)
    expect(textRows([`${"x".repeat(30)} yy`], 60, 99)).toBe(2)
    expect(textRows(["x".repeat(65)], 60, 99)).toBe(3)
    expect(textRows(["ab", "図".repeat(17)], 60, 99)).toBe(3)
    // A text of any length is counted no further than the rows there are.
    expect(textRows(Array(100_000).fill("x"), 60, 40)).toBe(41)
  })

  test("two pictures side by side start under the longer words, and the panel has the rows for it", () => {
    const uneven = (item: PacerReviewItem, pane: "result" | "compare") => ({
      title: item.name,
      lines: pane === "compare" ? ["One row of words.", "And a second."] : ["One row of words."],
    })
    expect(laid(127, 48, roundOf({ compare: true }), { words: uneven }).panel).toBe(1 + 2 + 20 + 2)
  })

  describe("an item far higher than the usual ones has a height of its own", () => {
    const wide: Shown = { compare: true }
    const upright: Shown = { width: 675, height: 900, compare: true }
    const phone: Shown = { width: 1080, height: 2340, compare: true }
    const panels = (items: PacerReviewItem[], more: LayoutInput = {}) => {
      const at = reviewLayouts(127, 48, { items, cell: CELL, words, ...more })
      return items.map((_, index) => at(index).panel)
    }

    test("one among many, half and half, only such ones", () => {
      expect(panels(roundOf(wide, wide, phone, wide, wide))).toEqual([24, 24, 38, 24, 24])
      expect(panels(roundOf(wide, upright, wide, upright))).toEqual([24, 38, 24, 38])
      expect(panels(roundOf(upright, phone, upright))).toEqual([38, 38, 38])
    })

    test("the others keep one height, whatever their words, and what needs less has it too", () => {
      const items = roundOf(wide, { width: 1920, height: 1080, compare: true }, { kind: "decision" }, wide, phone)
      const long = "The kerb now runs higher along the quay, from the ferry to the crossing. ".repeat(4)
      items[3] = { ...items[3]!, comment: long }
      // Four lines of words over the fourth picture, one over the others.
      expect(panels(items)).toEqual([27, 27, 27, 27, 38])
    })

    test("so has a long text among pictures or among decisions", () => {
      const text = { text: () => Array.from({ length: 300 }, () => "a line") }
      expect(panels(roundOf(wide, { kind: "text" }, wide), text)).toEqual([24, 38, 24])
      expect(panels(roundOf({ kind: "decision" }, { kind: "text" }), text)).toEqual([24, 38])
    })

    test("items of one height have the very same layout, so that a step among them draws nothing anew", () => {
      const at = reviewLayouts(127, 48, { items: roundOf(wide, wide, phone), cell: CELL, words })
      expect(at(1)).toBe(at(0))
      expect(at(2)).not.toBe(at(0))
    })
  })

  test("a small box of words is no higher than they are, and the comment box takes the rest over the whole width", () => {
    const named = (count: number) =>
      roundOf(...times(count, { kind: "decision" })).map((item) => ({
        ...item,
        name: "Which light should stand for a low tyre?",
      }))
    // Its frame, the sign, and the name in three rows of 15.
    const one = laid(127, 48, named(1))
    expect(one.bar.tiles).toMatchObject({ widths: [17], height: 6, shown: 1 })
    expect(one.bar.comment).toEqual({ left: 0, top: 7, width: 125, height: 13, indent: 0 })
    // So many that three rows of a name don't fit: narrower and higher, and all of them in view.
    const ten = laid(80, 48, named(10)).bar.tiles
    expect(ten.lines.length).toBe(ten.shown)
  })

  test("with F, and zoomed in, the panel takes the rows a larger picture can use", () => {
    const items = roundOf(...times(3, { compare: true }))
    expect(laid(127, 48, items, { single: true }).panel).toBe(38)
    expect(laid(127, 48, items, { zoomed: true }).panel).toBe(38)
  })

  // What the pictures had until 0.0.165: every row the header, the bar's 6, the keys and the empty row left.
  const before = (height: number) => height - 1 - 1 - 6 - 1 - (height - 1 >= 40 ? 1 : 0) - 2
  const SHAPES = {
    wide: [1800, 600],
    window: [1270, 1008],
    square: [1000, 1000],
    tall: [1080, 2340],
    small: [300, 200],
  }

  test("no picture gets smaller than it was, at any size and shape; every part keeps inside the bar, none on another", () => {
    // Said together at the end: an expect for each of them, half a million, takes a machine's memory.
    const wrong: string[] = []
    for (let width = 80; width <= 240; width += 5)
      for (let height = 24; height <= 80; height += 4)
        for (const [name, [w, h]] of Object.entries(SHAPES))
          for (const compare of [false, true])
            for (const count of [1, 3, 12]) {
              const holds = (what: string, holds: boolean) => {
                if (!holds) wrong.push(`${what}: ${at}`)
              }
              const at = `${name} ${count} ${compare} at ${width} × ${height}`
              const items = roundOf(...times(count, { width: w, height: h, compare }))
              const layout = laid(width, height, items)
              const columns = compare && layout.beside ? Math.floor((layout.inner.width - 1) / 2) : layout.inner.width
              const scale = (rows: number) => {
                const over = wordsSize(words(items[0]!), columns, layout.words).height * CELL.height
                const room = { width: columns * CELL.width, height: rows * CELL.height }
                return viewOf({ width: w!, height: h! }, room, 1, { x: 0.5, y: 0.5 }, over).scale
              }
              holds("a smaller picture", scale(layout.inner.height) >= scale(before(height)))
              const { bar } = layout
              holds("not every row used", 1 + layout.panel + layout.gap + bar.rows + 1 === height - 1)
              const tiles = { left: 0, top: 1, right: bar.tiles.width, bottom: 1 + bar.tiles.shown * bar.tiles.height }
              const comment = {
                left: bar.comment.left,
                top: bar.comment.top,
                right: bar.comment.left + bar.comment.width,
                bottom: bar.comment.top + 1 + bar.comment.height,
              }
              const digits = String(count).length
              // Its words beside the figures, or under them.
              const [wide, high] = bar.count.flat ? [digits * 4 + 1, 3] : [0, 5]
              const counted = {
                left: bar.count.left,
                top: bar.count.top,
                right: bar.count.left + wide + `${count} answered · ${count} to go`.length,
                bottom: bar.count.top + high,
              }
              const boxes = [tiles, { ...comment, top: comment.top + 1 }, counted]
              // The comment's title and the strip's words on one line, or each on its own.
              holds(
                "the strip's words on the comment's title",
                comment.top > 0 || bar.line < comment.left + bar.comment.indent,
              )
              for (const box of boxes)
                holds("outside the bar", box.left >= 0 && box.right <= layout.width && box.bottom <= bar.rows)
              boxes.forEach((a, one) =>
                boxes.slice(one + 1).forEach((b) => {
                  holds(
                    "one on another",
                    a.right < b.left || b.right < a.left || a.bottom <= b.top || b.bottom <= a.top,
                  )
                }),
              )
              // The comment box and the small pictures are never smaller than they were either.
              holds("a small comment box", comment.right - comment.left >= 28 && bar.comment.height >= 5)
              holds("small tiles", bar.tiles.height >= 5)
              // The one on show is in view, whichever it is.
              items.forEach((_, index) => {
                const from = linesFrom(bar.tiles, index)
                holds(
                  `item ${index + 1} out of view`,
                  bar.tiles.lines.slice(from, from + bar.tiles.shown).some((line) => line.includes(index)),
                )
              })
            }
    expect(wrong).toEqual([])
  })

  test("at his widths no hole is left beside or under the small pictures as large as one of them", () => {
    for (const [width, height] of [
      [127, 48],
      [136, 48],
      [191, 48],
    ] as const)
      for (const [w, h] of [
        [1350, 900],
        [1920, 1080],
        [1270, 1008],
      ] as const)
        for (const count of [1, 3, 12]) {
          const { width: columns, bar } = laid(
            width,
            height,
            roundOf(...times(count, { width: w, height: h, compare: true })),
          )
          const below = bar.count.left === 1 ? bar.count.top - 1 : bar.rows - 1
          const under = bar.comment.left === 0 ? 0 : below - bar.tiles.shown * bar.tiles.height
          const last = bar.tiles.lines.at(-1)!.reduce((sum, item) => sum + bar.tiles.widths[item]! + 1, -1)
          const at = `${count} of ${w} × ${h} at ${width}`
          expect(under, at).toBeLessThan(bar.tiles.height)
          expect(bar.tiles.width - last, at).toBeLessThan(bar.tiles.widths[0]!)
          // Under the comment's own line the bar's columns are all taken, or the count stands at their end.
          if (bar.comment.left === 0) expect(columns - bar.count.left, at).toBeLessThan(24 + bar.tiles.widths[0]!)
        }
  })

  // CLIProxyPacer's words on a blind round, 98 columns.
  const BLIND = "Blind: a job has judged this round already. Give your verdict first; its answer shows after yours."

  test("what a round says stands in the panel's frame line where it fits, and takes no room from the pictures", () => {
    for (const [width, height] of [
      [127, 48],
      [191, 48],
      [106, 24],
    ] as const)
      expect(reviewLayout(width, height, { notice: BLIND })).toEqual({
        ...reviewLayout(width, height),
        notice: { frame: ` ${BLIND} ` },
      })
    expect(reviewLayout(127, 48, { notice: " \n" })).toEqual(reviewLayout(127, 48))
  })

  test("where it doesn't fit it wraps into rows above the panel, whole, the empty row's place first", () => {
    const low = reviewLayout(80, 24, { notice: BLIND })
    expect(low.notice).toEqual({
      rows: ["Blind: a job has judged this round already. Give your verdict first; its", "answer shows after yours."],
    })
    expect(low.panel).toBe(reviewLayout(80, 24).panel - 2)
    const high = reviewLayout(105, 48, { notice: BLIND })
    expect(high.notice).toEqual({ rows: [BLIND] })
    expect(high).toMatchObject({ gap: 0, panel: reviewLayout(105, 48).panel })
    // Every row fits, whatever the words: a long one goes on in the next row.
    const long = reviewLayout(80, 48, { notice: `see ${"x".repeat(100)} 図面を先に見てください` })
    const rows = long.notice && "rows" in long.notice ? long.notice.rows : []
    expect(rows.join("").replaceAll(" ", "")).toBe(`see${"x".repeat(100)}図面を先に見てください`)
    for (const row of rows) expect(Bun.stringWidth(row)).toBeLessThanOrEqual(78)
  })

  test("narrower than 100: one pane at a time, the buttons short", () => {
    expect(reviewLayout(99, 60)).toMatchObject({ beside: false, shortButtons: true })
  })

  test("80 × 24 is the smallest that works: a panel of 13 rows inside; below it, too small", () => {
    expect(reviewLayout(80, 24)).toMatchObject({
      small: false,
      beside: false,
      gap: 0,
      inner: { width: 76, height: 13 },
    })
    expect(reviewLayout(79, 24).small).toBe(true)
    expect(reviewLayout(80, 23).small).toBe(true)
  })
})
