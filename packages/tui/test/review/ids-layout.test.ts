import { describe, expect, test } from "bun:test"
import type { PacerReviewItem } from "@opencode/client"
import { taskMentions, taskWords } from "../../src/review/ids"
import { reviewLayout, rowFrom, type LayoutInput } from "../../src/review/layout"
import { viewOf } from "../../src/review/marks"
import { wordsSize } from "../../src/review/words"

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
    // Three of the four places the row has, the count right of them, the comment below over the whole width.
    expect(layout.bar.row).toEqual({ height: 11, width: 30, places: 3, columns: 92 })
    expect(layout.bar.count).toEqual({ left: 93, top: 1, flat: false, figure: 8 })
    expect(layout.bar.comment).toEqual({ left: 0, top: 12, width: 125, height: 8, indent: 0 })
    // With more, the four places take the whole width and the count stands under them, beside the comment.
    const many = laid(127, 48, roundOf(...times(12, { compare: true }))).bar
    expect(many.row).toEqual({ height: 11, width: 30, places: 4, columns: 123 })
    expect(many.count).toEqual({ left: 1, top: 13, flat: true, figure: 8 })
    expect(many.comment).toMatchObject({ top: 12, height: 8 })
    // With one, the box stands right of it over the bar's whole height, the count under it.
    const one = laid(127, 48, roundOf({ compare: true })).bar
    expect(one.row).toEqual({ height: 11, width: 30, places: 1, columns: 30 })
    expect(one.comment).toMatchObject({ top: 1, height: 19 })
  })

  test("a text and a decision take the rows they need too, no less than half of the window without a picture", () => {
    const text = (lines: number): PacerReviewItem => ({
      n: 1,
      kind: "text",
      name: "a.md",
      file: { sha256: "b".repeat(64), mime: "text/markdown", lines },
    })
    // A decision, and a text of a few lines, alone: 24 of the 47 rows. A long text: every row, and it scrolls.
    expect(laid(127, 48, roundOf({ kind: "decision" })).panel).toBe(24)
    expect(laid(127, 48, [text(7)]).panel).toBe(24)
    // Two rows a line, as nothing says how long they are; its name and an empty row over them.
    expect(laid(127, 48, [text(14)]).panel).toBe(1 + 1 + 28 + 2)
    expect(laid(127, 48, [text(300)])).toMatchObject({ panel: 38, gap: 1, bar: { rows: 6 } })
    expect(laid(80, 24, [text(300)]).panel).toBe(15)
    // Of a round without items nothing says anything.
    expect(laid(127, 48, [])).toMatchObject({ panel: 38, gap: 1 })
  })

  test("two pictures side by side start under the longer words, and the panel has the rows for it", () => {
    const uneven = (item: PacerReviewItem, pane: "result" | "compare") => ({
      title: item.name,
      lines: pane === "compare" ? ["One row of words.", "And a second."] : ["One row of words."],
    })
    expect(laid(127, 48, roundOf({ compare: true }), { words: uneven }).panel).toBe(1 + 2 + 20 + 2)
  })

  describe("a round of mixed shapes", () => {
    const wide: Shown = { compare: true }
    const upright: Shown = { width: 675, height: 900, compare: true }

    test("the panel suits the share of its pictures the number says, and the others are fitted in", () => {
      const panel = (suits: number | undefined, ...shown: Shown[]) => laid(127, 48, roundOf(...shown), { suits }).panel
      const mixed = [wide, upright, wide, upright, wide]
      expect(panel(undefined, ...mixed)).toBe(24)
      expect(panel(1, ...mixed)).toBe(38)
      expect(panel(0.7, ...mixed)).toBe(38)
      expect(panel(undefined, upright, upright, wide)).toBe(38)
      // Decided on 24 Dec 2026: with as many wide as upright ones the wide decide, as the row then has its large places.
      for (const [wides, uprights, rows] of [
        [6, 6, 24],
        [1, 1, 24],
        [3, 2, 24],
        [2, 3, 38],
      ] as const)
        expect(panel(undefined, ...times(uprights, upright), ...times(wides, wide))).toBe(rows)
      // What isn't a picture has no say beside pictures; one whose size isn't known has none either.
      expect(panel(undefined, wide, { kind: "decision" }, { kind: "text" }, { kind: "text" })).toBe(24)
      const unknown = roundOf(wide, upright, upright).map((item, at) =>
        at === 0 ? item : { ...item, file: { ...item.file!, width: undefined }, compare: undefined },
      )
      expect(laid(127, 48, unknown).panel).toBe(24)
    })

    test("a place's size is the window's alone: the same for every kind, shape and number of items", () => {
      for (const [width, height] of [
        [127, 48],
        [136, 48],
        [191, 48],
        [80, 24],
      ] as const) {
        const sizes = [1, 2, 3, 4, 5, 12, 30].flatMap((count) =>
          [[wide], [wide, upright, wide], [wide, { kind: "decision" as const }, wide, { kind: "text" as const }]].map(
            (kinds) => {
              const { row } = laid(
                width,
                height,
                roundOf(...times(count, wide).map((_, at) => kinds[at % kinds.length]!)),
              ).bar
              return `${row.width}x${row.height}`
            },
          ),
        )
        expect([width, height, new Set(sizes).size]).toEqual([width, height, 1])
      }
    })
  })

  test("with F the panel takes the rows a larger picture can use", () => {
    expect(laid(127, 48, roundOf(...times(3, { compare: true })), { single: true }).panel).toBe(38)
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
              const tiles = { left: 0, top: 1, right: bar.row.columns, bottom: 1 + bar.row.height }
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
              // The comment's title and the strip's words on one line, three columns apart, or each on its own.
              holds(
                "the strip's words on the comment's title",
                comment.top > 0 || bar.line + 3 <= comment.left + bar.comment.indent,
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
              holds("small places", bar.row.height >= 5 && bar.row.width >= 10 && bar.row.places >= 1)
            }
    expect(wrong).toEqual([])
  })

  test("at his widths the row is as wide as the window once more items are there than fit, or the box has the rest", () => {
    for (const width of [127, 136, 191])
      for (const [w, h] of [
        [1350, 900],
        [1920, 1080],
        [1270, 1008],
        [675, 900],
      ] as const) {
        const { width: columns, bar } = laid(width, 48, roundOf(...times(30, { width: w, height: h, compare: true })))
        const at = `${w} × ${h} at ${width}`
        expect(bar.row.places, at).toBeGreaterThanOrEqual(4)
        const beside = bar.comment.top > bar.row.height ? 0 : bar.comment.left + bar.comment.width - bar.row.columns
        expect(columns - bar.row.columns - beside, at).toBeLessThan(bar.row.places + 1)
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

// The owner, 24 Dec 2026 (workspace task g3zmv46h3kwp): "they should keep 1 row of items, starts at 1, when you get to the
// second last item that fits on your screen, every single one moves over by one if you go one further to the last, so
// you basically always sit on the second last".
describe("the row under the mark", () => {
  /** The first item in view and the mark's place, for each item on show in turn. */
  const walk = (places: number, count: number, items: readonly number[], first = 0) =>
    items.map((index) => {
      first = rowFrom(first, index, places, count)
      return [first, index - first]
    })
  const range = (from: number, to: number) =>
    Array.from({ length: Math.abs(to - from) + 1 }, (_, at) => from + Math.sign(to - from) * at)

  test("seven items in four places, there and back", () => {
    expect(walk(4, 7, range(0, 6))).toEqual([
      [0, 0],
      [0, 1],
      [0, 2],
      [1, 2],
      [2, 2],
      [3, 2],
      [3, 3],
    ])
    expect(walk(4, 7, range(6, 0), 3)).toEqual([
      [3, 3],
      [3, 2],
      [3, 1],
      [2, 1],
      [1, 1],
      [0, 1],
      [0, 0],
    ])
  })

  test("a click or a jump moves it as little as the same rule needs", () => {
    // The last place in view: by one. The last item: to the end. One in the middle: not at all.
    expect(rowFrom(2, 5, 4, 12)).toBe(3)
    expect(rowFrom(8, 11, 4, 12)).toBe(8)
    expect(rowFrom(2, 4, 4, 12)).toBe(2)
    // The first place in view: by one, unless the round begins there.
    expect(rowFrom(2, 2, 4, 12)).toBe(1)
    expect(rowFrom(0, 0, 4, 12)).toBe(0)
    // A round that opens on its seventh item: a jump from the start.
    expect(rowFrom(0, 6, 4, 12)).toBe(4)
  })

  test("of two places the mark keeps the first, so that the next item shows; one place shows the item itself", () => {
    expect(walk(2, 5, range(0, 4))).toEqual([
      [0, 0],
      [1, 0],
      [2, 0],
      [3, 0],
      [3, 1],
    ])
    expect(walk(2, 5, range(4, 0), 3)).toEqual([
      [3, 1],
      [3, 0],
      [2, 0],
      [1, 0],
      [0, 0],
    ])
    expect(walk(1, 3, [0, 1, 2, 1, 0])).toEqual([
      [0, 0],
      [1, 0],
      [2, 0],
      [1, 0],
      [0, 0],
    ])
  })

  test("for every number of items and places, from every item to every other", () => {
    const wrong: string[] = []
    for (let count = 1; count <= 30; count++)
      for (let places = 1; places <= 12; places++) {
        const end = Math.max(0, count - places)
        // Each row that can stand under each item, as the rule leaves it.
        const states = range(0, count - 1).flatMap((index) =>
          range(0, end)
            .filter((first) => rowFrom(first, index, places, count) === first)
            .map((first) => [first, index] as const),
        )
        for (const [first, index] of states) {
          const place = index - first
          const said = `${count} items, ${places} places, item ${index + 1}, first ${first + 1}`
          if (place < 0 || place >= places) wrong.push(`out of view: ${said}`)
          if (first < 0 || first > end) wrong.push(`an empty place: ${said}`)
          if (places >= 2 && place === places - 1 && first < end)
            wrong.push(`on the last place though more follow: ${said}`)
          if (places >= 3 && place === 0 && first > 0)
            wrong.push(`on the first place though more stand before: ${said}`)
          for (let to = 0; to < count; to++) {
            const next = rowFrom(first, to, places, count)
            const moved = Math.abs(next - first)
            if (rowFrom(next, to, places, count) !== next) wrong.push(`moves again by itself: ${said} to ${to + 1}`)
            if (count <= places && next !== 0) wrong.push(`moves though all fit: ${said}`)
            if (Math.abs(to - index) === 1 && moved > 1) wrong.push(`more than one for a step: ${said} to ${to + 1}`)
            // No row nearer to where it stood keeps the rule for that item.
            const least = Math.min(
              ...range(0, end)
                .filter((one) => rowFrom(one, to, places, count) === one)
                .map((one) => Math.abs(one - first)),
            )
            if (moved !== least) wrong.push(`further than needed: ${said} to ${to + 1}`)
          }
        }
      }
    expect(wrong).toEqual([])
  })
})
