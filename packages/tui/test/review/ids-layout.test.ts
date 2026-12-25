import { describe, expect, test } from "bun:test"
import { taskMentions, taskWords } from "../../src/review/ids"
import { BAR, figuresWidth, reviewLayout, rowFrom, TILE } from "../../src/review/layout"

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

describe("the review screen's room", () => {
  // The owner, 25 Dec 2026 (workspace task 9z7bppq68wdy): "it should just look similar to how the older review view from the
  // web version looked". There, 1280 px wide, the small pictures start at 196 px, 76 px wide and 84 px apart, and the
  // comment stands from 769 px to the right end.
  test("his 127 × 48: the bar's parts stand where the dashboard has them, and the panel has every other row", () => {
    const layout = reviewLayout(127, 48, { count: 12 })
    expect(BAR).toBe(5)
    expect(TILE).toEqual({ width: 8, height: 3 })
    expect(layout).toMatchObject({ width: 125, beside: true, panel: 40, inner: { width: 123, height: 38 } })
    // The header, the panel, the bar and the keys.
    expect(1 + layout.panel + BAR + 1).toBe(47)
    expect(layout.bar).toEqual({
      count: { left: 1, width: 17 },
      row: { left: 19, width: 54, places: 6 },
      comment: { left: 75, width: 50 },
    })
    expect(reviewLayout(80, 24, { count: 12 })).toMatchObject({
      panel: 16,
      bar: { row: { left: 19, width: 26, places: 3 }, comment: { left: 47, width: 31 } },
    })
    // Few items: their pictures stand right beside the count's words.
    expect(reviewLayout(127, 48, { count: 3 }).bar).toMatchObject({ count: { width: 11 }, row: { left: 13, places: 3 } })
    // Nothing handed in: the comment box alone.
    expect(reviewLayout(127, 48).bar).toMatchObject({ row: { places: 0 }, comment: { left: 0, width: 125 } })
  })

  test("at any size and for any round no part of the bar stands on another or past the edges, and the count is whole", () => {
    // Said together at the end: an expect for each of them takes a machine's memory.
    const wrong: string[] = []
    for (let width = 80; width <= 240; width++)
      for (const count of [0, 1, 2, 3, 9, 10, 12, 30, 99, 100, 120, 999]) {
        const { bar, ...layout } = reviewLayout(width, 48, { count })
        const holds = (what: string, holds: boolean) => {
          if (!holds) wrong.push(`${what}: ${count} at ${width}`)
        }
        holds("the count cut", bar.count.left >= 1 && figuresWidth(count, count) <= bar.count.width)
        holds("the row on the count", bar.row.left > bar.count.left + bar.count.width)
        holds("a picture past the row's end", bar.row.places * (TILE.width + 1) - 1 <= bar.row.width)
        holds("the comment on the row", bar.comment.left >= bar.row.left + bar.row.width + 2)
        holds("the comment short of the right edge", bar.comment.left + bar.comment.width === layout.width)
        holds("no place for the next item", bar.row.places >= Math.min(count, 2))
      }
    expect(wrong).toEqual([])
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

  test("where it doesn't fit it wraps into rows above the panel, whole", () => {
    const low = reviewLayout(80, 24, { notice: BLIND })
    expect(low.notice).toEqual({
      rows: ["Blind: a job has judged this round already. Give your verdict first; its", "answer shows after yours."],
    })
    expect(low.panel).toBe(reviewLayout(80, 24).panel - 2)
    const high = reviewLayout(105, 48, { notice: BLIND })
    expect(high.notice).toEqual({ rows: [BLIND] })
    expect(high.panel).toBe(reviewLayout(105, 48).panel - 1)
    // Every row fits, whatever the words: a long one goes on in the next row.
    const long = reviewLayout(80, 48, { notice: `see ${"x".repeat(100)} 図面を先に見てください` })
    const rows = long.notice && "rows" in long.notice ? long.notice.rows : []
    expect(rows.join("").replaceAll(" ", "")).toBe(`see${"x".repeat(100)}図面を先に見てください`)
    for (const row of rows) expect(Bun.stringWidth(row)).toBeLessThanOrEqual(78)
  })

  test("narrower than 100: one pane at a time, the buttons short", () => {
    expect(reviewLayout(99, 60)).toMatchObject({ beside: false, shortButtons: true })
  })

  test("80 × 24 is the smallest that works: a panel of 14 rows inside; below it, too small", () => {
    expect(reviewLayout(80, 24)).toMatchObject({
      small: false,
      beside: false,
      inner: { width: 76, height: 14 },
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
    expect(walk(4, 7, range(0, 6))).toEqual([[0, 0], [0, 1], [0, 2], [1, 2], [2, 2], [3, 2], [3, 3]])
    expect(walk(4, 7, range(6, 0), 3)).toEqual([[3, 3], [3, 2], [3, 1], [2, 1], [1, 1], [0, 1], [0, 0]])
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
    expect(walk(2, 5, range(0, 4))).toEqual([[0, 0], [1, 0], [2, 0], [3, 0], [3, 1]])
    expect(walk(2, 5, range(4, 0), 3)).toEqual([[3, 1], [3, 0], [2, 0], [1, 0], [0, 0]])
    expect(walk(1, 3, [0, 1, 2, 1, 0])).toEqual([[0, 0], [1, 0], [2, 0], [1, 0], [0, 0]])
  })

  test("for every number of items and places, from every item to every other", () => {
    const wrong: string[] = []
    for (let count = 1; count <= 30; count++)
      for (let places = 1; places <= 12; places++) {
        const end = Math.max(0, count - places)
        // Each row that can stand under each item, as the rule leaves it.
        const states = range(0, count - 1).flatMap((index) => range(0, end).filter((first) => rowFrom(first, index, places, count) === first).map((first) => [first, index] as const))
        for (const [first, index] of states) {
          const place = index - first
          const said = `${count} items, ${places} places, item ${index + 1}, first ${first + 1}`
          if (place < 0 || place >= places) wrong.push(`out of view: ${said}`)
          if (first < 0 || first > end) wrong.push(`an empty place: ${said}`)
          if (places >= 2 && place === places - 1 && first < end) wrong.push(`on the last place though more follow: ${said}`)
          if (places >= 3 && place === 0 && first > 0) wrong.push(`on the first place though more stand before: ${said}`)
          for (let to = 0; to < count; to++) {
            const next = rowFrom(first, to, places, count)
            const moved = Math.abs(next - first)
            if (rowFrom(next, to, places, count) !== next) wrong.push(`moves again by itself: ${said} to ${to + 1}`)
            if (count <= places && next !== 0) wrong.push(`moves though all fit: ${said}`)
            if (Math.abs(to - index) === 1 && moved > 1) wrong.push(`more than one for a step: ${said} to ${to + 1}`)
            // No row nearer to where it stood keeps the rule for that item.
            const least = Math.min(...range(0, end).filter((one) => rowFrom(one, to, places, count) === one).map((one) => Math.abs(one - first)))
            if (moved !== least) wrong.push(`further than needed: ${said} to ${to + 1}`)
          }
        }
      }
    expect(wrong).toEqual([])
  })
})
