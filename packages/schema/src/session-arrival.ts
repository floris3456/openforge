export * as SessionArrival from "./session-arrival.js"

// openforge (workspace spec `docs/specs/messages-reach-busy-agents.md`): a message that arrives while a chat waits in a
// foreground call moves that call to the background. The service makes the move (Core's `SessionArrivals`); these are
// the parts the TUI needs too.

/** How long a call may go on after the message before it moves, so one about to end just ends. */
export const GRACE = 2_000

type Call = {
  readonly name: string
  readonly state: { readonly status: string; readonly metadata?: Readonly<Record<string, unknown>> | undefined }
}

/**
 * Whether a call is running and can't move to the background. The ones that can say so once they have started their
 * work: a shell call names its command, a subagent call its child, and a script that runs as a job sets `background`.
 */
export function stays(call: Call) {
  if (call.state.status !== "running") return false
  const metadata = call.state.metadata
  if (call.name === "shell") return typeof metadata?.shellID !== "string"
  if (call.name === "subagent") return typeof metadata?.sessionID !== "string"
  return metadata?.background !== true
}

/** What the sender of a message reads while its chat is in calls that can't move. */
export function busy(calls: ReadonlyArray<string>) {
  const names = [...new Set(calls)]
  const list = names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`
  return `Busy with ${list}, which can't move to the background. Read when ${calls.length === 1 ? "it ends" : "they end"}.`
}
