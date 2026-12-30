import { describe, expect, test } from "bun:test"
import {
  clock,
  decisionView,
  sizeWords,
  titleWords,
  wordsLines,
  wordsLonger,
  wordsRoom,
  wordsSize,
  wordsWhole,
} from "../../src/review/words"

// The words over a review's pane: a few lines, and all of them once opened, so that none is out of reach.

const PATH =
  "run/evidence/3kx0b2ndq4vw/3/pictures/the-dashboard-with-a-dark-dash-and-one-single-warning-light-lit-in-it.png"
const LONG = `${"The warning light now reads at a glance. ".repeat(12)}See ${PATH} for the whole page.`
const words = (text: string) => ({ title: "Result · view.png", lines: [text] })
const bare = (text: string) => text.replaceAll(/\s/g, "")

describe("the words over a pane", () => {
  test("a text longer than its lines ends in how many more there are, and takes no more rows for it", () => {
    const short = wordsLines(words(LONG), 61, 4)
    expect(short).toHaveLength(4)
    const all = wordsWhole(words(LONG), 61, 99, 0).lines
    expect(short.slice(0, 3)).toEqual(all.slice(0, 3))
    expect(short[3]!.text).toBe(`↓ ${all.length - 3} more lines`)
    expect(wordsSize(words(LONG), 61, 4).height).toBe(5)
    expect(wordsLonger(words(LONG), 61, 4)).toBe(true)
  })

  test("a name too long for its pane is cut, and what stands at its end stays", () => {
    const long = { title: `Result · ${"walk-".repeat(20)}.mp4`, end: " ▶ 0:07.1", key: "F", lines: [] }
    for (const width of [30, 61, 123]) {
      expect(titleWords(long, width)).toMatch(/^Result · walk-.*… ▶ 0:07\.1$/)
      expect(titleWords(long, width)).toHaveLength(wordsRoom(width) - 4)
      expect(wordsSize(long, width, 4).width).toBe(wordsRoom(width))
    }
    expect(titleWords({ title: "Result · walk.mp4", end: " ▶ 0:07.1", lines: [] }, 61)).toBe(
      "Result · walk.mp4 ▶ 0:07.1",
    )
  })

  test("the agents' Markdown is drawn: its marks go, what they said of a word stays with it over a line's end", () => {
    const text =
      "**Licence taken in, video *shot 2*.** It is **well over nine words long** and *soft at the end*.\n\n- `one` \\*as is\\*\n- 2 * 3 * 4, ~5 cm, a_b_c"
    const lines = wordsWhole(words(text), 32, 99, 0).lines
    expect(lines.map((line) => line.text)).toEqual([
      "Licence taken in, video shot",
      "2. It is well over nine words",
      "long and soft at the end.",
      "",
      "• one *as is*",
      "• 2 * 3 * 4, ~5 cm, a_b_c",
    ])
    for (const line of lines) expect(line.runs!.map((run) => run.text).join("")).toBe(line.text)
    const looks = (look: string) =>
      lines.map((line) =>
        line.runs!.flatMap((run) => (run.looks.some((one) => one === look) ? [run.text] : [])).join(""),
      )
    expect(looks("bold")).toEqual(["Licence taken in, video shot", "2.well over nine words", "long", "", "", ""])
    expect(looks("italic")).toEqual(["shot", "2", "soft at the end", "", "", ""])
    expect(looks("code")).toEqual(["", "", "", "", "one", ""])
  })

  test("a text of just its lines shows whole", () => {
    const four = Array.from({ length: 4 }, () => "w".repeat(58)).join(" ")
    expect(wordsLines(words(four), 61, 4)).toHaveLength(4)
    expect(
      wordsLines(words(four), 61, 4)
        .map((one) => one.text)
        .join(""),
    ).not.toContain("more")
    expect(wordsLonger(words(four), 61, 4)).toBe(false)
  })

  test("where a pane has a single line for them, it says so after the first words", () => {
    const [line, ...others] = wordsLines(words(LONG), 78, 1)
    expect(others).toEqual([])
    expect(line!.text).toMatch(/^The warning light .*…  ↓ \d+ more lines$/)
    expect(line!.text.length).toBeLessThanOrEqual(wordsRoom(78))
  })

  test("opened, every word is there, a long path too, in every width and however few rows there are", () => {
    for (const width of [30, 61, 78, 123])
      for (const rows of [2, 5, 12, 60]) {
        const read: string[] = []
        const { last } = wordsWhole(words(LONG), width, rows, 0)
        const page = Math.max(1, rows - 1)
        for (let from = 0; ; from = Math.min(last, from + page)) {
          const { lines } = wordsWhole(words(LONG), width, rows, from)
          expect(lines.length).toBeLessThanOrEqual(rows)
          for (const line of lines) expect(line.text.length).toBeLessThanOrEqual(wordsRoom(width))
          const shown = last > 0 ? lines.slice(0, -1) : lines
          for (const [at, line] of shown.entries()) read[from + at] = line.text
          if (from === last) break
        }
        expect(bare(read.join(""))).toBe(bare(LONG))
      }
  })

  test("a decision keeps every option in sight, and what its rows don't hold of the words scrolls to the end above them", () => {
    const four = ["The tyre in section", "The car from above", "The wheel alone", "None of them"]
    const item = { name: "Which?", question: "Which light should stand for a low tyre?", options: four, comment: LONG }
    const text = (view: ReturnType<typeof decisionView>, kind: string) =>
      view.rows.filter((row) => row.kind === kind).map((row) => row.text)
    const roomy = decisionView(item, { width: 78, rows: 40, from: 0 })
    expect(roomy.last).toBe(0)
    expect(bare(text(roomy, "words").join(""))).toBe(bare(LONG))
    // An empty row on top, before the words and before each option.
    expect(text(roomy, "gap")).toHaveLength(6)
    for (const rows of [10, 11, 13, 16]) {
      const read: string[] = []
      const { last, page } = decisionView(item, { width: 78, rows, from: 0 })
      expect(last).toBeGreaterThan(0)
      for (let from = 0; ; from = Math.min(last, from + page)) {
        const view = decisionView(item, { width: 78, rows, from })
        expect(view.rows).toHaveLength(rows)
        expect(view.rows.flatMap((row) => row.option ?? [])).toEqual([1, 2, 3, 4])
        expect(text(view, "question")).toEqual([item.question])
        expect(text(view, "more")).toEqual([
          from === last ? expect.stringMatching(/^↑ \d+ lines? above$/) : expect.stringMatching(/^↓ \d+ more lines?$/),
        ])
        for (const [at, line] of text(view, "words").entries()) read[from + at] = line
        if (from === last) break
      }
      expect(bare(read.join(""))).toBe(bare(LONG))
    }
  })

  test("a decision whose question and options alone are longer than its pane scrolls as a whole, and says so", () => {
    const item = {
      name: "Which?",
      question: "Which? ".repeat(30).trim(),
      options: Array(4).fill("An option. ".repeat(12)),
      comment: LONG,
    }
    const seen = new Set<number>()
    const { last, page } = decisionView(item, { width: 78, rows: 13, from: 0 })
    for (let from = 0; ; from = Math.min(last, from + page)) {
      const view = decisionView(item, { width: 78, rows: 13, from })
      expect(view.rows).toHaveLength(13)
      expect(view.rows.at(-1)!.kind).toBe("more")
      for (const row of view.rows) if (row.option) seen.add(row.option)
      if (from === last) break
    }
    expect([...seen]).toEqual([1, 2, 3, 4])
  })
})

test("beside a file's name stands its size, its lines, or a video's or a sound file's sign and length", () => {
  const file = { sha256: "a".repeat(64), mime: "video/mp4", width: 1920, height: 1080 }
  expect(sizeWords(file)).toBe(" 1920×1080")
  expect(sizeWords({ ...file, clip: { kind: "video", ms: 5240 } })).toBe(" ▶ 0:05.2")
  expect(sizeWords({ ...file, clip: { kind: "sound", ms: 80_000 } })).toBe(" ♪ 1:20")
  expect(clock(9_999)).toBe("0:09.9")
  expect(clock(3_725_000)).toBe("1:02:05")
})
