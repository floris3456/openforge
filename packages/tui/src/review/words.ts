import { firstWords } from "./notes"

// openforge (the workspace's spec `docs/specs/review-in-openforge.md`, second version): the words over a pane's top
// left, as plain functions, for the pane that draws them and the layout that leaves a picture room below them.

/** What shows over a pane's top left: its name and the agent's words on it; T hides it. */
export type Words = { readonly title: string; readonly key?: string; readonly lines: readonly string[] }

export const wordsRoom = (width: number) => Math.max(4, Math.min(width - 2, 80))

const counted = (lines: number, words = "") => `${lines}${words} ${lines === 1 ? "line" : "lines"}`

/** Every line of the words, wrapped to the pane. */
const allLines = (words: Words, width: number) => words.lines.flatMap((line) => wrap(line, wordsRoom(width), "break"))

/** The words wrapped to the pane, at most `most` lines: a longer text's last one says how many more there are. */
export const wordsLines = (words: Words, width: number, most: number) =>
  shortened(allLines(words, width), wordsRoom(width), most)

/** At most `most` of the lines, the last then saying how many follow; where there is only one, after its first words. */
export function shortened(all: readonly string[], width: number, most: number): readonly string[] {
  if (all.length <= most) return all
  if (most > 1) return [...all.slice(0, most - 1), `↓ ${counted(all.length - most + 1, " more")}`]
  const rest = `↓ ${counted(all.length - 1, " more")}`
  const room = Math.max(0, width - rest.length - 2)
  return [`${all[0]!.length > room ? `${all[0]!.slice(0, Math.max(0, room - 1))}…` : all[0]!}  ${rest}`]
}

/** Whether the pane shows only the first of the words. */
export const wordsLonger = (words: Words, width: number, most: number) => allLines(words, width).length > most

/**
 * The words opened: all of them in at most `rows` lines. What is longer scrolls, `from` lines down as far as there are
 * any, its last line then saying what is left; `last` is as far as it goes, 0 when all of it shows.
 */
export function wordsWhole(words: Words, width: number, rows: number, from: number) {
  const all = allLines(words, width)
  if (all.length <= rows) return { lines: all, last: 0 }
  const page = Math.max(1, rows - 1)
  const last = all.length - page
  const at = Math.max(0, Math.min(last, from))
  const left = last - at
  return {
    lines: [...all.slice(at, at + page), left > 0 ? `↓ ${counted(left, " more")}` : `↑ ${counted(at)} above`],
    last,
  }
}

/** The cells the words over a pane `width` columns wide cover from its top left, their padding included. */
export function wordsSize(words: Words, width: number, most: number) {
  const title =
    firstWords(words.title, wordsRoom(width) - (words.key ? 4 : 0)).length + (words.key ? words.key.length + 2 : 0)
  const lines = wordsLines(words, width, most)
  return { width: Math.max(title, ...lines.map((line) => line.length)) + 1, height: 1 + lines.length }
}

/** A line of words wrapped at spaces to `width` columns; a longer word is cut, or broken where nothing may be lost. */
export function wrap(text: string, width: number, long: "cut" | "break" = "cut") {
  return text.split("\n").flatMap((paragraph) =>
    paragraph.split(" ").reduce<string[]>((rows, word) => {
      const last = rows.at(-1)
      if (last !== undefined && last.length + 1 + word.length <= width) {
        rows[rows.length - 1] = `${last} ${word}`
        return rows
      }
      if (word.length <= width) return [...rows, word]
      if (long === "cut") return [...rows, `${word.slice(0, width - 1)}…`]
      return [
        ...rows,
        ...Array.from({ length: Math.ceil(word.length / width) }, (_, at) => word.slice(at * width, (at + 1) * width)),
      ]
    }, []),
  )
}

/** A text's lines as its pane numbers them: no empty one for the end of the last. */
export const textLines = (text: string) => text.replace(/\n$/, "").split("\n")

/** The columns of a text's pane `width` columns wide: its line numbers, its lines and its notes' labels. */
export function textColumns(width: number, lines: number) {
  const gutter = String(lines).length + 1
  const labels = width >= 90 ? 34 : width >= 60 ? 24 : 0
  // Between the number and the line its note's bar and a space.
  return { gutter, labels, text: Math.max(1, width - gutter - 2 - labels) }
}

/**
 * A decision in a pane: its question, the agent's words and its options, an empty row before each. Where they need more
 * than `rows`, its words are shortened to `most` lines unless `open`; `over` when even so not all of it shows at once.
 */
export function decisionLines(
  item: {
    readonly question?: string
    readonly name: string
    readonly comment?: string
    readonly options?: readonly string[]
  },
  pane: { readonly width: number; readonly rows: number; readonly most: number; readonly open: boolean },
) {
  const width = Math.max(8, pane.width - 2)
  const all = item.comment ? wrap(item.comment, width, "break") : []
  const others = [item.question ?? item.name, ...(item.options ?? []).map((option) => `○ 1. ${option}  (recommended)`)]
  const rest = others.reduce((sum, part) => sum + 1 + wrap(part, width, "break").length, 0) + (all.length > 0 ? 1 : 0)
  const longer = all.length > pane.most && rest + all.length > pane.rows
  const lines = longer && !pane.open ? shortened(all, width, pane.most) : all
  return { lines, longer, over: rest + lines.length > pane.rows }
}
