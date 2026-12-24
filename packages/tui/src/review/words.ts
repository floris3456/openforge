import { stringWidth } from "../util/string-width"
import { firstWords } from "./notes"

// openforge (the workspace's spec `docs/specs/review-in-openforge.md`, second version): the words over a pane's top
// left, as plain functions, for the pane that draws them and the layout that leaves a picture room below them.

/** What shows over a pane's top left: its name and the agent's words on it; T hides it. */
export type Words = { readonly title: string; readonly key?: string; readonly lines: readonly string[] }

export const wordsRoom = (width: number) => Math.max(4, Math.min(width - 2, 80))

/** The words wrapped to the pane, at most `most` lines, the last ending in "…" when more were cut. */
export function wordsLines(words: Words, width: number, most: number) {
  const room = wordsRoom(width)
  const all = words.lines.flatMap((line) => wrap(line, room))
  if (all.length <= most) return all
  const last = all[most - 1]!
  return [...all.slice(0, most - 1), last.length < room ? `${last}…` : `${last.slice(0, room - 1)}…`]
}

/** The cells the words over a pane `width` columns wide cover from its top left, their padding included. */
export function wordsSize(words: Words, width: number, most: number) {
  const title =
    firstWords(words.title, wordsRoom(width) - (words.key ? 4 : 0)).length + (words.key ? words.key.length + 2 : 0)
  const lines = wordsLines(words, width, most)
  return { width: Math.max(title, ...lines.map((line) => line.length)) + 1, height: 1 + lines.length }
}

/** A line of words wrapped at spaces to `width` columns. */
export function wrap(text: string, width: number) {
  return text.split("\n").flatMap((paragraph) =>
    paragraph.split(" ").reduce<string[]>((rows, word) => {
      const last = rows.at(-1)
      if (last !== undefined && last.length + 1 + word.length <= width) {
        rows[rows.length - 1] = `${last} ${word}`
        return rows
      }
      return [...rows, word.length > width ? `${word.slice(0, width - 1)}…` : word]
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

/** The rows a text's lines take wrapped in a pane `width` columns wide; no further counted than past `most`. */
export function textRows(lines: readonly string[], width: number, most: number) {
  const room = textColumns(width, lines.length).text
  let rows = 0
  for (const line of lines) {
    if (rows > most) break
    rows++
    let used = -1
    for (const word of line.split(" ")) {
      const long = stringWidth(word)
      if (used + 1 + long <= room) {
        used += 1 + long
        continue
      }
      // On a row of its own, a word longer than one over as many as it needs.
      if (used >= 0) rows++
      rows += Math.max(0, Math.ceil(long / room) - 1)
      used = long % room || Math.min(long, room)
    }
  }
  return rows
}
