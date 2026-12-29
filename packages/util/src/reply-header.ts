export * as ReplyHeader from "./reply-header.js"

import { PersonReply } from "@opencode/schema/person-reply"

// openforge: the header a reply's first line opens with, `[parent: …]` for the agent that started the chat and
// `[person: …]` for the person (the workspace's specs `docs/specs/replies-to-parent.md` and `replies-to-person.md`). The
// service decides by it what a reply reaches; every view drops it, and shows as a label a top-level chat's `[person: …]`
// and a subagent's `[parent: …]`. The stored reply keeps it.

export const PARENT = ["done", "blocked", "decision", "question"] as const
export type ParentKind = (typeof PARENT)[number]

type PersonKind = PersonReply.Kind
/** Either side's kinds: a view labels a top-level chat's reply by the person's, a subagent's by its parent's. */
export type Label = PersonKind | ParentKind

/** What a label says, in the views and in notifications. */
export const LABELS: Record<Label, string> = {
  done: "Done",
  look: "Look",
  decision: "Decision",
  question: "Question",
  blocked: "Blocked",
}

/** A kind's sign beside its label: one cell wide, and in every terminal's font. */
export const SYMBOLS: Record<Label, string> = {
  done: "✓",
  look: "◉",
  decision: "◆",
  question: "?",
  blocked: "!",
}

// For the person a decision is a question under its older name: earlier replies have it, and a chat that was told of it
// writes it until its next compaction.
const OLDER = "decision"
const KINDS = { parent: PARENT, person: [...PersonReply.KINDS, OLDER] }
type Side = keyof typeof KINDS

const header = (side: Side) => new RegExp(`^[ \\t]*\\[${side}:[ \\t]*(${KINDS[side].join("|")})[ \\t]*\\][ \\t]*`, "i")
const HEADERS = { parent: header("parent"), person: header("person") }

function parse(side: Side, reply: string) {
  const found = HEADERS[side].exec(reply)
  if (!found) return { text: reply }
  const rest = reply.slice(found[0].length)
  // A header alone on its line leaves no empty first line behind.
  return { kind: found[1]!.toLowerCase(), text: rest.startsWith("\n") ? rest.slice(1) : rest }
}

/** A subagent's reply: its header for its parent, if its first line opens with one, and the reply without it. */
export const parent = (reply: string) => parse("parent", reply) as { readonly kind?: ParentKind; readonly text: string }

/** A top-level chat's reply: its header for the person, if its first line opens with one, and the reply without it. */
export function person(reply: string) {
  const said = parse("person", reply.replace(/^\s*\n/, ""))
  return (said.kind === OLDER ? { ...said, kind: "question" } : said) as {
    readonly kind?: PersonKind
    readonly text: string
  }
}

// A line that belongs to more than itself: a list, code, a quote, a table, a rule, a picture.
const BLOCK = /^( {4}|\t|[-*+]\s|\d+[.)]\s|>|```|~~~|\||<|\$\$|!\[|([-*_] ?){3,}$)/

/**
 * A labelled reply's title, its first line with words, and the text under it, which doesn't say it again. A reply that
 * begins with a list, code or the like has no title, as taking its first line would break it.
 */
export function titled(text: string): { readonly title?: string; readonly text: string } {
  const lines = text.split("\n")
  const at = lines.findIndex((line) => line.trim() !== "")
  const first = lines[at]
  if (first === undefined || BLOCK.test(first)) return { text }
  const title = first.trim().replace(/^#{1,6}\s+/, "")
  return {
    title,
    text: lines
      .slice(at + 1)
      .join("\n")
      .trim(),
  }
}

/** The first line with words, at most `max` characters. */
export function line(text: string, max: number) {
  const found = text.split("\n").find((line) => line.trim() !== "") ?? ""
  return Array.from(found.trim()).slice(0, max).join("")
}

/** Whether a reply that ends here, still being written, could yet open with a header. */
function unfinished(text: string) {
  const lower = text.toLowerCase()
  return (["parent", "person"] as const).some((side) => {
    const opening = `[${side}:`
    if (opening.startsWith(lower)) return true
    if (!lower.startsWith(opening)) return false
    const said = lower.slice(opening.length).replace(/^[ \t]+/, "")
    return KINDS[side].some(
      (kind) => kind.startsWith(said) || (said.startsWith(kind) && !said.slice(kind.length).trim()),
    )
  })
}

/**
 * A reply's text as a view shows it: without its header, and with the label where the header is for whom the chat
 * reports to, the person or the agent that started it. While it is written, nothing of a header shows before it is whole.
 */
export function shown(
  reply: string,
  chat: { readonly top: boolean; readonly writing: boolean },
): { readonly label?: Label; readonly text: string } {
  const text = reply.trim()
  const said = person(text)
  if (said.kind) return { ...(chat.top && { label: said.kind }), text: said.text.trim() }
  const reported = parent(text)
  if (reported.kind) return { ...(!chat.top && { label: reported.kind }), text: reported.text.trim() }
  return { text: chat.writing && unfinished(text) ? "" : text }
}
