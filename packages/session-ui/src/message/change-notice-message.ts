import type { SessionMessageInfo } from "@opencode/client/promise"
import { ChangeNotice } from "@opencode/util/change-notice"

/** The changes a notice's message holds, read once per message; undefined for a message that is no change notice. */
export function changeNotice(message: SessionMessageInfo | undefined) {
  if (!message) return undefined

  const reminder = message.type === "synthetic" && message.metadata?.promptStart === true
  // Every system message is an instructions update; one mirrored live by the client lacks the projector's metadata.
  const update = message.type === "system"

  if (!reminder && !update) return undefined

  return ChangeNotice.parse(message.text, { id: message.id, metadata: message.metadata })
}
