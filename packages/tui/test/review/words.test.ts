import { describe, expect, test } from "bun:test"
import { decisionLines, wordsLines, wordsLonger, wordsRoom, wordsSize, wordsWhole } from "../../src/review/words"

// The words over a review's pane: a few lines, and all of them once opened, so that none is out of reach.

const PATH = "run/evidence/3kx0b2ndq4vw/3/pictures/the-dashboard-with-a-dark-dash-and-one-single-warning-light-lit-in-it.png"
const LONG = `${"The warning light now reads at a glance. ".repeat(12)}See ${PATH} for the whole page.`
const words = (text: string) => ({ title: "Result · view.png", lines: [text] })
const bare = (text: string) => text.replaceAll(/\s/g, "")

describe("the words over a pane", () => {
  test("a text longer than its lines ends in how many more there are, and takes no more rows for it", () => {
    const short = wordsLines(words(LONG), 61, 4)
    expect(short).toHaveLength(4)
    const all = wordsWhole(words(LONG), 61, 99, 0).lines
    expect(short.slice(0, 3)).toEqual(all.slice(0, 3))
    expect(short[3]).toBe(`↓ ${all.length - 3} more lines`)
    expect(wordsSize(words(LONG), 61, 4).height).toBe(5)
    expect(wordsLonger(words(LONG), 61, 4)).toBe(true)
  })

  test("a text of just its lines shows whole", () => {
    const four = Array.from({ length: 4 }, () => "w".repeat(58)).join(" ")
    expect(wordsLines(words(four), 61, 4)).toHaveLength(4)
    expect(wordsLines(words(four), 61, 4).join("")).not.toContain("more")
    expect(wordsLonger(words(four), 61, 4)).toBe(false)
  })

  test("where a pane has a single line for them, it says so after the first words", () => {
    const [line, ...others] = wordsLines(words(LONG), 78, 1)
    expect(others).toEqual([])
    expect(line).toMatch(/^The warning light .*…  ↓ \d+ more lines$/)
    expect(line!.length).toBeLessThanOrEqual(wordsRoom(78))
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
          for (const line of lines) expect(line.length).toBeLessThanOrEqual(wordsRoom(width))
          const shown = last > 0 ? lines.slice(0, -1) : lines
          for (const [at, line] of shown.entries()) read[from + at] = line
          if (from === last) break
        }
        expect(bare(read.join(""))).toBe(bare(LONG))
      }
  })

  test("a decision shows its words whole where the pane has the rows, else short, and says when it scrolls", () => {
    const item = { name: "Which?", question: "Which light should stand?", options: ["Left", "Right"], comment: LONG }
    const pane = { width: 78, rows: 40, most: 4, open: false }
    expect(decisionLines(item, pane)).toMatchObject({ longer: false, over: false })
    const low = decisionLines(item, { ...pane, rows: 13, most: 1 })
    // Its question and options take 7 rows: the words have the 6 left.
    expect(low).toMatchObject({ longer: true, over: false })
    expect(low.lines).toHaveLength(6)
    expect(low.lines[5]).toMatch(/^↓ \d+ more lines$/)
    const full = decisionLines(item, { ...pane, rows: 5, most: 1 })
    expect(full).toMatchObject({ longer: true, over: true })
    expect(full.lines).toHaveLength(1)
    const open = decisionLines(item, { ...pane, rows: 13, most: 1, open: true })
    expect(open).toMatchObject({ longer: true, over: true })
    expect(bare(open.lines.join(""))).toBe(bare(LONG))
  })
})
