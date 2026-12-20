export * as SubagentReply from "./subagent-reply.js"

// openforge (workspace spec `docs/specs/replies-to-parent.md`): a subagent's reply is for its parent when its first line
// opens with a header, `[parent: done]`, `[parent: blocked]`, `[parent: decision]` or `[parent: question]`. Only such a
// reply reaches the parent and wakes it, even while the subagent's own work still runs. A failure and a stop by the
// person reach it whatever the reply says; a foreground call takes its answer itself. Every other reply stays in the
// subagent's chat (CLIProxyPacer logs it).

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

/** The line the parent's chat shows for a headed reply: `<title> · done`. */
export const description = (title: string, kind: Kind | undefined) => (kind ? `${title} · ${kind}` : title)

/**
 * The terminal event's metadata key that marks a subagent idle with nothing running whose reply, without a header,
 * stayed in its chat; the session's projection keeps it as `Session.Info.unsent`.
 */
export const UNSENT = "unsent"
