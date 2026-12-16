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
    taskWords(texts)
    const start = performance.now()
    texts.forEach((text) => taskMentions(text))
    taskWords(texts)
    expect(performance.now() - start).toBeLessThan(20)
  })

  test("the words of many texts, each once", () => {
    expect(taskWords(["m08pfywx4es4 strengthened", "m08pfywx4es4"])).toEqual(["m08pfywx4es4", "strengthened"])
  })
})

describe("the review screen's room", () => {
  test("the owner's 127 × 48: two panes of 62 columns by 30 rows, 6 rows of words, a comment box of 4", () => {
    const layout = reviewLayout(127, 48)
    expect(layout).toEqual({
      small: false,
      width: 125,
      panes: "beside",
      shortButtons: false,
      words: 6,
      comment: 4,
      pane: 30,
    })
    expect(besideWidth(layout)).toBe(62)
  })

  test("a maximised 1920 × 1080 window, 191 × 48: two panes of 94 columns", () => {
    expect(besideWidth(reviewLayout(191, 48))).toBe(94)
  })

  test("narrower than 100: stacked when tall enough, else one pane at a time, the buttons short", () => {
    expect(reviewLayout(99, 60)).toMatchObject({ panes: "stacked", shortButtons: true, words: 8 })
    expect(reviewLayout(99, 55)).toMatchObject({ panes: "one", shortButtons: true })
  })

  test("80 × 24 is the smallest that works: one pane of at least 10 rows; below it, too small", () => {
    expect(reviewLayout(80, 24)).toMatchObject({ small: false, panes: "one", words: 3, comment: 2 })
    expect(reviewLayout(80, 24).pane).toBeGreaterThanOrEqual(10)
    expect(reviewLayout(79, 24).small).toBe(true)
    expect(reviewLayout(80, 23).small).toBe(true)
  })

  test("the words and the comment box shrink with the height", () => {
    expect(reviewLayout(127, 35)).toMatchObject({ words: 4, comment: 3 })
    expect(reviewLayout(127, 28)).toMatchObject({ words: 3, comment: 2 })
  })
})
