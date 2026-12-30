import type { PacerReviewFile } from "@opencode/client"
import { lineTo, markedLines, type Line } from "./markdown"
import { firstWords } from "./notes"

// openforge (the workspace's spec `docs/specs/review-in-openforge.md`, second version): the words over a pane's top
// left, as plain functions, for the pane that draws them and the layout that leaves a picture room below them.

/** What shows over a pane's top left: its name, what stays behind it however long it is, and the agent's words on it; T hides it. */
export type Words = {
  readonly title: string
  readonly end?: string
  readonly key?: string
  readonly lines: readonly string[]
}

/** The name over a pane `width` columns wide, cut where it is too long. */
export function titleWords(words: Words, width: number) {
  const end = words.end ?? ""
  return firstWords(words.title, wordsRoom(width) - (words.key ? 4 : 0) - end.length) + end
}

/** What a file is beside its name: a picture's size, a text's lines, and a video's or a sound file's sign and length. */
export function sizeWords(file: PacerReviewFile | undefined) {
  if (file?.clip) return ` ${file.clip.kind === "video" ? "▶" : "♪"} ${clock(file.clip.ms)}`
  if (file?.width && file.height) return ` ${file.width}×${file.height}`
  return file?.lines ? ` ${file.lines} lines` : ""
}

/** `0:05`, with hours only where there are any; under ten seconds with a tenth, as `0:05.2`. */
export function clock(ms: number) {
  if (ms < 10_000) return `0:0${(Math.floor(ms / 100) / 10).toFixed(1)}`
  const two = (value: number) => String(Math.floor(value) % 60).padStart(2, "0")
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}:${two(ms / 1000)}`
  return `${Math.floor(ms / 3_600_000)}:${two(ms / 60_000)}:${two(ms / 1000)}`
}

export const wordsRoom = (width: number) => Math.max(4, Math.min(width - 2, 80))

const counted = (lines: number, words = "") => `${lines}${words} ${lines === 1 ? "line" : "lines"}`

/** Every line of the words, wrapped to the pane. */
const allLines = (words: Words, width: number) => words.lines.flatMap((line) => markedLines(line, wordsRoom(width)))

/** The words wrapped to the pane, at most `most` lines: a longer text's last one says how many more there are. */
export const wordsLines = (words: Words, width: number, most: number) =>
  shortened(allLines(words, width), wordsRoom(width), most)

/** At most `most` of the lines, the last then saying how many follow; where there is only one, after its first words. */
export function shortened(all: readonly Line[], width: number, most: number): readonly Line[] {
  if (all.length <= most) return all
  if (most > 1) return [...all.slice(0, most - 1), { text: `↓ ${counted(all.length - most + 1, " more")}` }]
  const rest = `↓ ${counted(all.length - 1, " more")}`
  const room = Math.max(0, width - rest.length - 2)
  const long = all[0]!.text.length > room
  const first = long ? lineTo(all[0]!, Math.max(0, room - 1)) : all[0]!
  const after = `${long ? "…" : ""}  ${rest}`
  return [
    {
      text: `${first.text}${after}`,
      runs: [...(first.runs ?? [{ text: first.text, looks: [] }]), { text: after, looks: [] }],
    },
  ]
}

/** Whether the pane shows only the first of the words. */
export const wordsLonger = (words: Words, width: number, most: number) => allLines(words, width).length > most

/**
 * The words opened: all of them in at most `rows` lines. What is longer scrolls, `from` lines down as far as there are
 * any, its last line then saying what is left; `last` is as far as it goes, 0 when all of it shows.
 */
export const wordsWhole = (words: Words, width: number, rows: number, from: number) =>
  paged(allLines(words, width), rows, from)

/** The same of any lines. */
export function paged(
  all: readonly Line[],
  rows: number,
  from: number,
): { readonly lines: readonly Line[]; readonly last: number } {
  if (all.length <= rows) return { lines: all, last: 0 }
  const page = Math.max(1, rows - 1)
  const last = all.length - page
  const at = Math.max(0, Math.min(last, from))
  const left = last - at
  return {
    lines: [...all.slice(at, at + page), { text: left > 0 ? `↓ ${counted(left, " more")}` : `↑ ${counted(at)} above` }],
    last,
  }
}

/** The cells the words over a pane `width` columns wide cover from its top left, their padding included. */
export function wordsSize(words: Words, width: number, most: number) {
  const title = titleWords(words, width).length + (words.key ? words.key.length + 2 : 0)
  const lines = wordsLines(words, width, most)
  return { width: Math.max(title, ...lines.map((line) => line.text.length)) + 1, height: 1 + lines.length }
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

/** A row of a decision's pane: its question, the agent's words, how many more of those there are, or an option. */
export type DecisionRow = Line & {
  readonly kind: "question" | "words" | "more" | "option" | "gap"
  /** The option's place, from 1. */
  readonly option?: number
}

/**
 * A decision in a pane of `rows`: an empty row, the question, the agent's words and the options, each apart where the
 * rows allow it. Where they don't, the options stand close and stay in sight, and the words over them scroll, `from`
 * lines down as far as there are any (`last`), saying how many are left. Only a question and options that leave the
 * words fewer than two rows scroll as a whole.
 */
export function decisionView(
  item: {
    readonly question?: string
    readonly name: string
    readonly comment?: string
    readonly options?: readonly string[]
  },
  pane: { readonly width: number; readonly rows: number; readonly from: number; readonly chosen?: number },
): { readonly rows: readonly DecisionRow[]; readonly last: number; readonly page: number } {
  const width = Math.max(8, pane.width - 2)
  const gap: DecisionRow = { kind: "gap", text: "" }
  const question = markedLines(item.question ?? item.name, width).map(
    (line): DecisionRow => ({ kind: "question", ...line }),
  )
  const words = item.comment
    ? markedLines(item.comment, width).map((line): DecisionRow => ({ kind: "words", ...line }))
    : []
  const options = (item.options ?? []).map((option, at) =>
    markedLines(
      `${pane.chosen === at + 1 ? "●" : "○"} ${at + 1}. ${option}${at === 0 ? "  (recommended)" : ""}`,
      width,
    ).map((line): DecisionRow => ({ kind: "option", ...line, option: at + 1 })),
  )
  const all = (words: readonly DecisionRow[], apart: boolean) => [
    ...[gap, ...question],
    ...(words.length > 0 ? [gap, ...words] : []),
    ...options.flatMap((option, at) => (apart || at === 0 ? [gap, ...option] : option)),
  ]
  const whole = [all(words, true), all(words, false)].find((rows) => rows.length <= pane.rows)
  if (whole) return { rows: whole, last: 0, page: 1 }
  /** As many of the lines as `room` has, from `from` on, the last row then saying what is left. */
  const scrolled = (lines: readonly DecisionRow[], room: number) => {
    const page = Math.max(1, room - 1)
    const last = lines.length - page
    const at = Math.max(0, Math.min(last, pane.from))
    const text = last - at > 0 ? `↓ ${counted(last - at, " more")}` : `↑ ${counted(at)} above`
    return { rows: [...lines.slice(at, at + page), { kind: "more" as const, text }], last, page }
  }
  const room = pane.rows - all([], false).length - 1
  if (words.length === 0 || room < 2) return scrolled(all(words, false), pane.rows)
  const shown = scrolled(words, room)
  return { ...shown, rows: all(shown.rows, false) }
}
