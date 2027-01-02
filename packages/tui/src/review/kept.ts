import type { PacerReviewItem } from "@opencode/client"
import { keyOf, numberOf, sameVersion } from "./stays"
import { linesOf, noteID, placed, shapeOf, type Note } from "./notes"
import type { Answer } from "./onward"
import { cut } from "./parts"

// openforge (workspace task y7spq6trwn4h; the owner's planner, 30 Dec 2026: "what he wrote or drew may never be lost"):
// what he wrote and drew on an item that then left the review or got a new version, or that the server didn't take: which
// of it is his, how it goes along to the new version, and how it reads as text. The rules are the website's
// (CLIProxyPacer's `docs/pacer/UI.md`, "What he wrote is never lost").

/** One thing he wrote: a note (a mark with or without words, or his comment on the item), or his comment on the whole review. */
export type Word = { readonly note: Note; readonly as: "note" | "whole" }

/** An item as he saw it, as far as a word on it needs it. */
export type On = Pick<PacerReviewItem, "n" | "place" | "item" | "kind" | "name" | "version" | "file" | "compare">

/** Why it isn't safe on the server: the item left the review, another version stands there, or the write wasn't taken. */
export type Why = "left" | "newer" | "refused"

/**
 * What is kept of one version of an item, or without `on` of the whole review: of the task or step `task`, opened from the
 * review of `entry`. `said` is the server's reason; without it no answer came.
 */
export type Kept = {
  readonly id: string
  readonly entry: string
  readonly task: string
  readonly title: string
  readonly on?: On
  readonly why: Why
  readonly said?: string
  readonly words: readonly Word[]
  /** His end of the review, which the server didn't take, with those of his answers it doesn't have either. */
  readonly end?: {
    readonly verdict: "pass" | "deny"
    readonly answers: readonly { readonly on: On; readonly answer: Answer }[]
  }
}

/** The id of what is kept of one item's version, or of the whole review. */
export const keptID = (task: string, on?: On) =>
  on ? [task, keyOf(on), on.version ?? on.file?.sha256 ?? ""].join("\n") : task

export const onOf = ({ n, place, item, kind, name, version, file, compare }: On): On => ({
  n,
  place,
  item,
  kind,
  name,
  version,
  file,
  compare,
})

/** His comment on an item as the note it is on the server. */
export const commentNote = (on: Pick<On, "n" | "kind">, id: string, text: string): Note => ({
  id,
  item: on.n,
  pane: on.kind === "decision" ? "decision" : "item",
  text,
})

/** His words and marks on item `n`: a mark without words is one, an empty comment none. */
export const wordsOn = (notes: readonly Note[], n: number, comment?: Note): readonly Word[] =>
  [...notes.filter((note) => note.item === n && note.by === undefined), ...(comment?.text.trim() ? [comment] : [])].map(
    (note) => ({ note, as: "note" }),
  )

/** Whether a mark has a place on `item`: a picture or a text on its side, large or long enough. */
function fits(note: Note, item: PacerReviewItem) {
  const file = note.pane === "compare" ? item.compare : item.file
  if (item.kind === "decision" || !file) return false
  const lines = linesOf(note)
  if (lines) return file.mime.startsWith("text/") && lines.to <= (file.lines ?? Infinity)
  const shape = shapeOf(note)
  if (!shape || file.mime.startsWith("text/")) return false
  return shape.x + shape.w <= (file.width ?? Infinity) && shape.y + shape.h <= (file.height ?? Infinity)
}

/**
 * `words` on `item`, the new version: its marks, each a new note where it was, and the item's one comment after `has`, the
 * one it has already, with the words of every mark that has no place there any more.
 */
export function along(words: readonly Word[], item: PacerReviewItem, has: string) {
  const notes = words.map((word) => word.note)
  const said = notes
    .filter((note) => !fits(note, item))
    .map((note) => (placed(note) ? note.text.trim() || lineOf(note) : note.text))
  return {
    marks: notes
      .filter((note) => fits(note, item))
      .map(({ where: _, ...note }): Note => ({ ...note, id: noteID(), item: item.n })),
    ...(said.length > 0 ? { comment: [has, ...said].filter((text) => text.trim() !== "").join("\n") } : {}),
  }
}

function lineOf(note: Note) {
  const lines = linesOf(note)
  const at = [
    ...(note.pane === "compare" ? ["on the comparison"] : []),
    ...(lines
      ? [`line ${lines.line}${lines.to > lines.line ? ` to ${lines.to}` : ""}${note.quote ? `, “${note.quote}”` : ""}`]
      : []),
    ...(shapeOf(note) ? [`at ${note.x}, ${note.y}, ${note.w} × ${note.h} px`] : []),
  ].join(", ")
  return `${note.text.trim() || "A mark without words"}${at ? ` (${at})` : ""}`
}

/** What is kept as text, a line each: his words, and where a mark is. */
export const textOf = (words: readonly Word[]) => words.map((word) => `- ${lineOf(word.note)}`).join("\n")

/** It in one line, for the screen. */
export const briefOf = (words: readonly Word[]) =>
  words.map((word) => word.note.text.trim().replace(/\s+/g, " ") || "a mark without words").join(" · ")

/** It as his note on the item's own task, which says what it was written on. */
export const taskNoteOf = (kept: Kept) =>
  `${
    kept.on
      ? `On “${kept.on.name}” (item ${numberOf(kept.on)}${kept.on.version === undefined ? "" : `, version ${kept.on.version}`})`
      : "On the whole review"
  }:\n${textOf(kept.words)}`

/** How it stands in the review of `task`, whose items are `items`; as it was told where another review shows. */
export function standing(kept: Kept, task: string, items: readonly PacerReviewItem[]): Why {
  const { on } = kept
  if (kept.task !== task || !on) return kept.why
  const now = items.find((one) => keyOf(one) === keyOf(on))
  if (!now) return "left"
  return kept.why === "newer" || !sameVersion(now, on) ? "newer" : "refused"
}

/** What the line over the small pictures says of it, the longest that fits `width` columns; its words cut to fit. */
export function keptLine(kept: Kept, how: Why, width: number, count: number) {
  const more = count > 1 ? ` (1 of ${count})` : ""
  if (kept.end) return endLine(kept, width, more)
  const name = kept.on ? `“${kept.on.name}”` : "the whole review"
  const said = saidOf(kept)
  const why = {
    newer: [`${name} has a new version, yours is kept`, "New version, yours is kept"],
    left: [`${name} left the review, yours is kept`, "Left the review, yours is kept"],
    refused: [
      `Not saved on ${name}, ${said ? `“${said}”` : "no answer came"}`,
      `Not saved, ${said ? `“${said}”` : "no answer came"}`,
      `Not saved on ${name}`,
      "Not saved",
    ],
  }[how]
  const words = briefOf(kept.words)
  const least = Math.min(12, words.length)
  const head = why.find((one) => one.length + more.length + 2 + least <= width) ?? why.at(-1)!
  const room = width - head.length - more.length - 2
  return `${head}${more}: ${words.length <= room ? words : `${words.slice(0, Math.max(0, room - 1))}…`}`
}

/** An end that wasn't saved: of which review comes first, then why, then his comment on the whole of it. */
function endLine(kept: Kept, width: number, more: string) {
  const title = `Not saved: “${kept.title}”`
  const why = kept.said ? `“${saidOf(kept)}”` : "no answer came"
  const words = briefOf(kept.words)
  return (
    [`${title}, ${why}${more}${words && ` · ${words}`}`, `${title}, ${why}${more}`, `${title}${more}`].find(
      (one) => one.length <= width,
    ) ?? `Not saved: “${cut(kept.title, Math.max(1, width - more.length - 13))}”${more}`
  )
}

const saidOf = (kept: Kept) => kept.said?.replace(/^nothing was saved[:.]\s*/i, "").replace(/\.$/, "")

/** The items of `was` that are out of the review now, unless it ended with his answers: those left as they should. */
export function outOf(
  was: readonly PacerReviewItem[],
  now: readonly PacerReviewItem[],
  answered: (item: PacerReviewItem) => boolean,
) {
  const here = new Set(now.map(keyOf))
  const gone = was.filter((one) => !here.has(keyOf(one)))
  return gone.length === was.length && gone.every(answered) ? [] : gone
}
