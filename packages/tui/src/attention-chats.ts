import type { AttentionNotifySkipReason } from "@opencode/plugin/tui/context"
import { Schema } from "effect"
import { SessionID } from "@opencode/schema/session-id"

// openforge: which notifications a TUI raises. A TUI follows the events of every chat of its service, so it raises
// only those of the chat it shows, with its subagents at any depth. Its other tabs raise nothing: the tab list is
// shared by every TUI on the machine, so a tab is no sign that anyone looks at its chat. A permission it accepts
// itself (`session.permissions: autoaccept`) raises nothing.

type Sessions = {
  get(sessionID: string): { readonly parentID?: string } | undefined
  sync(sessionID: string): Promise<void>
}

export function createChatFilter(input: {
  session: Sessions
  /** The chat this TUI shows, by its top session; none on the home screen. */
  shown: () => string | undefined
  /** Whether this TUI accepts this chat's permissions itself. */
  autoReplied: (sessionID: string) => boolean
}) {
  return async (request: {
    readonly kind: string
    readonly sessionID?: string
  }): Promise<AttentionNotifySkipReason | undefined> => {
    // A request about no chat, or about something else (a form no chat asked for), passes as before.
    if (!Schema.is(SessionID)(request.sessionID)) return
    const sessionID = request.sessionID
    if (request.kind === "permission" && input.autoReplied(sessionID)) return "permission_answered"
    const shown = input.shown()
    if (shown === undefined || (await rootOf(input.session, sessionID)) !== shown) return "session_not_open"
  }
}

// The chat a session belongs to: up its parents, loading a session whose info this TUI doesn't have yet (a subagent
// that started before the TUI did).
async function rootOf(session: Sessions, sessionID: string, seen = new Set<string>()): Promise<string> {
  seen.add(sessionID)
  const info =
    session.get(sessionID) ??
    (await session.sync(sessionID).then(
      () => session.get(sessionID),
      () => undefined,
    ))
  if (!info?.parentID || seen.has(info.parentID)) return sessionID
  return rootOf(session, info.parentID, seen)
}
