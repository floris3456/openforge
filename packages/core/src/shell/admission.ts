export * as ShellAdmission from "./admission.js"

import { Effect } from "effect"
import { MemoryTask } from "../memory/task.js"
import type { SessionSchema } from "../session/schema.js"

// openforge: who runs a command, as an admission service's ask names it: its board shows the chat and the project, and
// its rules read the track, the task and the agent (a group, a track's caps). The track comes from the config's
// template (`admission.track`), so each chat's commands are jobs of a track of their own. It also names the chat at the top
// of the asking chat's tree and that one's agent, so a rule can be for all that works under a chat, whatever its agent.

/** The chat at the top of `chat`'s tree: itself where it has no parent, or one that is gone. */
export const top = Effect.fnUntraced(function* (
  chat: SessionSchema.Info,
  get: (id: SessionSchema.ID) => Effect.Effect<SessionSchema.Info | undefined>,
) {
  const seen = new Set([chat.id])
  let current = chat
  while (current.parentID && !seen.has(current.parentID)) {
    seen.add(current.parentID)
    const parent = yield* get(current.parentID)
    if (!parent) break
    current = parent
  }
  return current
})

/** The ask's names for a command of chat `session`, titled `chat`, in `project`. */
export function names(input: {
  readonly session?: string
  readonly chat?: string
  readonly project: string
  readonly agent?: string
  readonly top?: { readonly id: string; readonly agent?: string }
  readonly metadata?: SessionSchema.Metadata
  readonly track?: string
}) {
  const inside = MemoryTask.inside(input.metadata)
  const task = inside?.subtask ?? inside?.task
  const filled: Record<string, string | undefined> = {
    chat: input.chat,
    task,
    agent: input.agent,
    project: input.project,
  }
  return {
    ...(input.session ? { session: input.session } : {}),
    ...(input.chat ? { chat: input.chat } : {}),
    project: input.project,
    ...(input.agent ? { agent: input.agent } : {}),
    ...(task ? { task } : {}),
    ...(input.top ? { top: input.top.id } : {}),
    ...(input.top?.agent ? { topAgent: input.top.agent } : {}),
    ...(input.track !== undefined
      ? { track: input.track.replace(/\{(chat|task|agent|project)\}/g, (_, name: string) => filled[name] ?? "") }
      : {}),
  }
}
