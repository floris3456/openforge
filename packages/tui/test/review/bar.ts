import { BAR, TILE } from "../../src/review/layout"
import { figures } from "../../src/review/parts"

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" })
/** A row with one character for each column: a placeholder cell is several of them. */
const columnsOf = (row: string) => [...graphemes.segment(row)].map((one) => one.segment[0]!).join("")

/** The review screen's bar as a frame shows it: where the panel ends, the small pictures' places, the count, the keys. */
export function barOf(frame: string) {
  const rows = frame.split("\n").map(columnsOf)
  const panel = rows.findIndex((row) => row.startsWith(" └"))
  const bar = rows.slice(panel + 1, panel + 1 + BAR)
  // Each small picture's number, on its left edge: the count's words stand in its row too, and a decision's answer.
  const numbers = [...(bar[TILE.height] ?? "").matchAll(/(?<= )(\d+)(?!\d| answered| to go| picture| decision| text)/g)]
  const places = numbers
    .filter((found) => (found.index - numbers[0]!.index) % (TILE.width + 1) === 0)
    .map((found) => ({ n: Number(found[1]), left: found.index, top: panel + 2 }))
  const count = bar.slice(0, 3).map((row) => row.slice(0, places[0]?.left ?? 0))
  return {
    panel,
    bar,
    places,
    frames: places.map(({ n: _, ...place }) => place),
    comment: Math.max(...bar.map((row) => row.lastIndexOf("┌"))),
    /** Whether the count says `at` of `of` in figures, all of them and nothing else. */
    counts: (at: number, of: number) => {
      const whole = figures(at, of)
      const left = Math.min(...count.map((row) => row.search(/\S/)))
      return count.every((row, line) => row.slice(left).trimEnd() === whole[line]!.trimEnd()) && left > 1
    },
    /** What stands on the place of item `n`: his answer, else its reviewer's, or both; and its notes' count. */
    signs: (n: number) => {
      const left = places.find((place) => place.n === n)?.left
      if (left === undefined) return undefined
      const row = (at: number) => bar[at]!.slice(left, left + TILE.width)
      return {
        answer: row(3)
          .match(/[^\d][✓◐✕–\d]+$/)?.[0]
          .slice(1),
        notes: row(1).match(/\d+$/)?.[0],
      }
    },
  }
}
