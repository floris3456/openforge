import { describe, expect, test } from "bun:test"
import { taskMentions, taskWords } from "../../src/review/ids"
import { besideWidth, reviewLayout } from "../../src/review/layout"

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
  test("the owner's 127 × 48: a panel of 36 rows, two panes of 61 columns, the bar, a comment box of 40", () => {
    const layout = reviewLayout(127, 48)
    expect(layout).toEqual({
      small: false,
      width: 125,
      beside: true,
      shortButtons: false,
      panel: 38,
      inner: { width: 123, height: 36 },
      gap: 1,
      comment: 40,
    })
    expect(besideWidth(layout)).toBe(61)
  })

  test("a maximised 1920 × 1080 window, 191 × 48: two panes of 93 columns, a wider comment box", () => {
    expect(besideWidth(reviewLayout(191, 48))).toBe(93)
    expect(reviewLayout(191, 48).comment).toBe(52)
  })

  // CLIProxyPacer's words on a blind round, 98 columns.
  const BLIND =
    "Blind: a job has judged this round already. Give your verdict first; its answer shows after yours."

  test("what a round says stands in the panel's frame line where it fits, and takes no room from the pictures", () => {
    for (const [width, height] of [
      [127, 48],
      [191, 48],
      [106, 24],
    ] as const)
      expect(reviewLayout(width, height, BLIND)).toEqual({
        ...reviewLayout(width, height),
        notice: { frame: ` ${BLIND} ` },
      })
    expect(reviewLayout(127, 48, " \n")).toEqual(reviewLayout(127, 48))
  })

  test("where it doesn't fit it wraps into rows above the panel, whole, the empty row's place first", () => {
    const low = reviewLayout(80, 24, BLIND)
    expect(low.notice).toEqual({
      rows: [
        "Blind: a job has judged this round already. Give your verdict first; its",
        "answer shows after yours.",
      ],
    })
    expect(low.panel).toBe(reviewLayout(80, 24).panel - 2)
    const high = reviewLayout(105, 48, BLIND)
    expect(high.notice).toEqual({ rows: [BLIND] })
    expect(high).toMatchObject({ gap: 0, panel: reviewLayout(105, 48).panel })
    // Every row fits, whatever the words: a long one goes on in the next row.
    const long = reviewLayout(80, 48, `see ${"x".repeat(100)} 図面を先に見てください`)
    const rows = long.notice && "rows" in long.notice ? long.notice.rows : []
    expect(rows.join("").replaceAll(" ", "")).toBe(`see${"x".repeat(100)}図面を先に見てください`)
    for (const row of rows) expect(Bun.stringWidth(row)).toBeLessThanOrEqual(78)
  })

  test("narrower than 100: one pane at a time, the buttons short", () => {
    expect(reviewLayout(99, 60)).toMatchObject({ beside: false, shortButtons: true })
  })

  test("80 × 24 is the smallest that works: a panel of 13 rows inside; below it, too small", () => {
    expect(reviewLayout(80, 24)).toMatchObject({ small: false, beside: false, gap: 0, inner: { width: 76, height: 13 } })
    expect(reviewLayout(79, 24).small).toBe(true)
    expect(reviewLayout(80, 23).small).toBe(true)
  })
})
