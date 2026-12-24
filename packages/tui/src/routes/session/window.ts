// openforge: what a chat's transcript holds and reads stays bounded by what its window shows, not by the length of
// the chat. A window open on a long chat for days kept every message that arrived, and the work that walks them grew
// with the chat until streaming stuttered.
import type { SessionMessageInfo } from "@opencode/client"
import type { Data } from "@opencode/client/solid"
import { createEffect, type Accessor } from "solid-js"
import { useData } from "../../context/data"
import { rowBoundaryMessageID, type SessionRow } from "./rows"

/**
 * Messages a window keeps while its reader is at the bottom: the most one read of the transcript returns, many
 * screens of a working chat. It trims back to them once it holds twice as many.
 */
export const TRANSCRIPT_KEEP = 200

/**
 * Drops the oldest messages of the shown chat while the reader is at the bottom and the chat holds more than twice
 * `keep`. They load again when the reader scrolls up, as in a window just opened on the chat.
 */
export function createTranscriptBound(input: {
  sessionID: Accessor<string>
  atBottom: Accessor<boolean>
  keep?: number
}) {
  const data = useData()
  const keep = input.keep ?? TRANSCRIPT_KEEP
  let trimming = false
  createEffect(() => {
    const sessionID = input.sessionID()
    // Both read first: a run that returns before reading them would not run again when they change.
    const held = data.session.message.list(sessionID).length
    const atBottom = input.atBottom()
    if (trimming || held <= keep * 2 || !atBottom) return
    trimming = true
    void data.session.message
      .trim(sessionID, keep, { when: () => input.sessionID() === sessionID && input.atBottom() })
      .catch(() => undefined)
      .finally(() => (trimming = false))
  })
}

/**
 * The same for the chats a window keeps but doesn't show, such as its open tabs: while they work unseen they stay as
 * small as the one shown. A chat left scrolled up (`atEnd` says no) keeps everything, so going back finds its place.
 */
export function createKeptBounds(input: {
  message: Pick<Data["session"]["message"], "list" | "trim">
  /** The kept chats that aren't shown. */
  sessions: Accessor<readonly string[]>
  atEnd: (sessionID: string) => boolean
  keep?: number
}) {
  const keep = input.keep ?? TRANSCRIPT_KEEP
  const trimming = new Set<string>()
  createEffect(() => {
    for (const sessionID of input.sessions()) {
      const held = input.message.list(sessionID).length
      if (trimming.has(sessionID) || held <= keep * 2 || !input.atEnd(sessionID)) continue
      trimming.add(sessionID)
      void input.message
        .trim(sessionID, keep, { when: () => input.sessions().includes(sessionID) && input.atEnd(sessionID) })
        .catch(() => undefined)
        .finally(() => trimming.delete(sessionID))
    }
  })
}

/**
 * The message a row starts, when it is the first row of that message: what `messageBoundaryIDs` gives for the row,
 * read from the row and the rows just before it instead of from every row. A message's rows are contiguous, so the
 * nearest earlier row that starts any message tells whether this one is a message's first.
 */
export function rowBoundaryAt(
  rows: readonly SessionRow[],
  index: number,
  message: (messageID: string) => SessionMessageInfo | undefined,
) {
  const row = rows[index]
  const id = row && rowBoundaryMessageID(row, message)
  if (!id) return undefined
  // A loop, not a copy of the rows before: on a store, each row read is tracked.
  for (let position = index - 1; position >= 0; position--) {
    const previous = rowBoundaryMessageID(rows[position]!, message)
    if (previous !== undefined) return previous === id ? undefined : id
  }
  return id
}
