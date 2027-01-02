import type { PacerReviewNote } from "@opencode/client"
import type { Shape } from "./marks"

// openforge (the workspace's spec `docs/specs/review-in-openforge.md`, second version): a review's notes as the screen
// draws them: a mark on a picture (a box or an outline), lines of a text, or neither (an item's comment, an agent's note
// on the whole item).

export type Note = PacerReviewNote
export type Pane = "result" | "compare" | "text"

const ID = "0123456789abcdefghjkmnpqrstvwxyz"

/** A new note's id: 12 lowercase letters and digits, as the dashboard's. */
export function noteID() {
  const bytes = crypto.getRandomValues(new Uint8Array(12))
  return Array.from(bytes, (byte) => ID[byte % ID.length]).join("")
}

/** A note's mark on a picture, if it is one. */
export function shapeOf(note: Note): Shape | undefined {
  if (note.line !== undefined) return
  if (note.x === undefined || note.y === undefined || note.w === undefined || note.h === undefined) return
  return { x: note.x, y: note.y, w: note.w, h: note.h, ...(note.points ? { points: note.points } : {}) }
}

/** A note's lines of a text, if it is on them. */
export function linesOf(note: Note) {
  if (note.line === undefined) return
  return { line: note.line, to: note.to ?? note.line }
}

/** Whether a note is on a part of its item: a mark or lines; otherwise it is on the whole item. */
export const placed = (note: Note) => shapeOf(note) !== undefined || linesOf(note) !== undefined

/** Whether a note is the person's comment on its item, which the comment box holds. */
export const isComment = (note: Note) => note.by === undefined && (note.pane === "item" || note.pane === "decision")

/** The item's notes on its parts, numbered from 1 in the order made, as the dashboard numbers them. */
export function numbered(notes: readonly Note[], item: number) {
  return notes
    .filter((note) => note.item === item && placed(note))
    .map((note, at) => ({ note, number: at + 1 }))
}

/** A note's first words for its label, cut to `width` columns. */
export function firstWords(text: string, width: number) {
  const line = text.split("\n")[0]!.trim()
  if (width <= 0) return ""
  return line.length <= width ? line : `${line.slice(0, Math.max(0, width - 1))}…`
}

/** A note's body as CLIProxyPacer takes it: its item, pane and words, and where it is. */
export function bodyOf(note: Note) {
  if (isComment(note)) return { item: note.item, pane: note.pane as "item" | "decision", text: note.text }
  const pane = note.pane as "result" | "compare" | "text"
  if (note.line !== undefined)
    return {
      item: note.item,
      pane,
      text: note.text,
      line: note.line,
      to: note.to ?? note.line,
      ...(note.quote ? { quote: note.quote } : {}),
    }
  return {
    item: note.item,
    pane,
    text: note.text,
    x: note.x,
    y: note.y,
    w: note.w,
    h: note.h,
    ...(note.points ? { points: note.points } : {}),
  }
}
