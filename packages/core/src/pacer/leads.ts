export * as PacerLeads from "./leads.js"

import { Context, Effect, Layer } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import type { Agent } from "../agent.js"
import type { SessionSchema } from "../session/schema.js"
import { PacerSessionID } from "./session-id.js"

// openforge (the workspace's task 5xsypz8nmnf7): CPP counts a subagent as a lead only once its own workers have made
// requests, so a lead's first board call, before any worker, was refused as a worker's. A subagent whose agent is a lead
// by its definition (`subagents.leads`, a role: never every subagent that could start subagents, whose workers file
// nothing) says so: each step keeps it here ({@link of}), and `PacerHttp` sends `X-Pacer-Leads: true`
// (`PacerHeaders.leads`) on every request that names the chat, its tool list reads, its tool calls and its memory calls.

/** Chats kept; past it the oldest goes. */
export const CHATS = 1_000

/** Whether `session` is a subagent whose agent is a lead by its definition; a top chat is one to CPP anyway. */
export function of(session: Pick<SessionSchema.Info, "parentID">, agent: Pick<Agent.Info, "subagents">) {
  return session.parentID !== undefined && agent.subagents?.leads === true
}

export interface Interface {
  /** What the chat's latest step said ({@link of}). */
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
