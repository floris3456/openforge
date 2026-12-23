export * as SubagentReply from "./subagent-reply.js"

// openforge (workspace spec `docs/specs/replies-to-parent.md`): a subagent's reply is for its parent when its first line
// opens with a header, `[parent: done]`, `[parent: blocked]`, `[parent: decision]` or `[parent: question]`. Only such a
// reply reaches the parent and wakes it, even while the subagent's own work still runs. A failure and a stop by the
// person reach it whatever the reply says; a foreground call takes its answer itself. Every other reply stays in the
// subagent's chat (CLIProxyPacer logs it); a subagent that ends with one and nothing of its own running leaves its parent
// a silent note, taken in at the parent's next request without waking it, while the parent is busy; a parent with
// nothing else running is woken by it instead, told the subagent ended without a header, with its reply (task
// pjr42pjdptww: an idle lead slept on the quiet note for hours). This holds in a project
// (`SubagentProject`); outside one, every finish reaches the parent.

export const KINDS = ["done", "blocked", "decision", "question"] as const
export type Kind = (typeof KINDS)[number]

const HEADER = /^[ \t]*\[parent:[ \t]*(done|blocked|decision|question)[ \t]*\][ \t]*/i

/** The reply's header, if its first line opens with one, and the reply without it. */
export function parse(reply: string): { readonly kind?: Kind; readonly text: string } {
  const found = HEADER.exec(reply)
  if (!found) return { text: reply }
  const kind = found[1]!.toLowerCase() as Kind
  const rest = reply.slice(found[0].length)
  // A header alone on its line leaves no empty first line behind.
  return { kind, text: rest.startsWith("\n") ? rest.slice(1) : rest }
}

/**
 * Whether a subagent's turn reaches its parent: a failure, a stop by the person, and a reply with a header do; a stop
 * by its parent, which asked for it, and a reply without a header don't.
 */
export function delivered(input: {
  readonly outcome: "succeeded" | "failed" | "interrupted"
  /** A stop its parent, or a chat above it, made. */
  readonly stopped: boolean
  readonly kind: Kind | undefined
}) {
  if (input.outcome === "failed") return true
  if (input.outcome === "interrupted") return !input.stopped
  return input.kind !== undefined
}

/**
 * The line the parent's chat shows for a headed reply: `<title> · done`; for a silent note, `<title> · idle`; for a reply
 * without a header that wakes an idle parent, `<title> · no header`.
 */
export const description = (title: string, kind: Kind | "idle" | "no header" | undefined) =>
  kind ? `${title} · ${kind}` : title

/**
 * The silent note an idle subagent's reply without a header leaves its parent: with `logged`, its chat's ID, the call
 * that reads the reply, for a parent that has the tool.
 */
export const idle = (title: string, logged?: string) =>
  logged === undefined
    ? `${title} is idle; its last reply is in its log.`
    : `${title} is idle and sent no report. Its last reply: recall({query: "", kinds: ["replies"], session: "${logged}"}).`

/** What wakes a parent with nothing else running when its subagent ends without a header, before that reply. */
export const unheaded = (title: string) =>
  `${title} ended without a [parent: …] header, and nothing else of yours is running. Its last reply:`

/** A decision reply's body as its parent reads it: the child's recommendation is a suggestion, not a fact. */
export const suggested = (body: string) => `Suggested, not verified:\n\n${body}`
