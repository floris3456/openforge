export * as PacerLeads from "./leads.js"

import { Context, Effect, Layer } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import type { Agent } from "../agent.js"
import type { Config } from "../config.js"
import { Permission } from "../permission.js"
import type { SessionSchema } from "../session/schema.js"
import { SubagentDepth } from "../session/subagent-depth.js"
import { PacerSessionID } from "./session-id.js"

// openforge (the workspace's task 5xsypz8nmnf7): CPP counts a subagent as a lead only once its own workers have made
// requests, so a lead's first board call, before any worker, was refused as a worker's. A step works out whether its
// chat, a subagent, may start subagents of its own ({@link of}) and keeps it here; `PacerHttp` then says so
// (`X-Pacer-Leads: true`, `PacerHeaders.leads`) on every request that names the chat: its tool list reads, its tool
// calls and its memory calls, its start block's among them.

/** The tool that starts a subagent (`tool/plugin/subagent.ts`'s name). */
const SUBAGENT = "subagent"

/** Chats kept; past it the oldest goes. */
export const CHATS = 1_000

/**
 * Whether `session`, a subagent, may start subagents of its own: its permissions (its agent's and the chat's) leave
 * the subagent tool reachable, and another generation below it stays within its tree's depth. False for a top chat,
 * and when a chat above it can't be read.
 */
export const of = Effect.fnUntraced(function* (input: {
  readonly session: SessionSchema.Info
  readonly permissions: Permission.Ruleset
  readonly sessions: { readonly get: (sessionID: SessionSchema.ID) => Effect.Effect<SessionSchema.Info | undefined> }
  readonly config: Pick<Config.Interface, "entries">
  readonly agents: Pick<Agent.Interface, "resolve">
}) {
  if (input.session.parentID === undefined) return false
  if (Permission.isActionDenied(SUBAGENT, input.permissions)) return false
  const limit = yield* SubagentDepth.reached(
    input.session,
    SubagentDepth.fromStore(input.sessions),
    input.config,
    input.agents,
  ).pipe(Effect.orElseSucceed(() => 0))
  return limit === undefined
})

export interface Interface {
  /** What the chat's latest step worked out ({@link of}). */
  readonly set: (sessionID: SessionSchema.ID, leads: boolean) => Effect.Effect<void>
  /** Whether the chat CPP knows by `uuid` (its `X-Pacer-Session`) leads; false for one no step has told of. */
  readonly chat: (uuid: string) => boolean
}

export class Service extends Context.Service<Service, Interface>()("@opencode/PacerLeads") {}

export const layer = Layer.sync(Service, () => {
  /** The chats that lead, by the UUID CPP knows them by. */
  const chats = new Set<string>()
  return Service.of({
    set: (sessionID, leads) =>
      Effect.sync(() => {
        const uuid = PacerSessionID.make(sessionID)
        chats.delete(uuid)
        if (!leads) return
        chats.add(uuid)
        if (chats.size > CHATS) chats.delete(chats.values().next().value!)
      }),
    chat: (uuid) => chats.has(uuid),
  })
})

export const node = makeGlobalNode({ service: Service, layer, deps: [] })
