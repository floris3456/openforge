export * as SubagentDepth from "./subagent-depth.js"

import { Effect } from "effect"
import type { Agent } from "../agent.js"
import { Config } from "../config.js"
import type { SessionMessage } from "./message.js"
import type { SessionSchema } from "./schema.js"

// openforge (workspace spec `docs/specs/nested-agents.md`, section 2): how many levels may sit below a tree's top chat
// is its agent's `subagents.depth`, else `experimental.subagent_depth`, else 1. A chat below it whose agent has a depth
// of its own may only lower the levels below itself. A top chat switched to another agent keeps the levels it had as an
// earlier one, by today's settings: its tree works on, and a switch isn't a word about its subagents.

export interface Reached {
  readonly limit: number
  /** Whose agent sets the limit, and by which setting. */
  readonly reason: string
}

/** The limit another generation of children below `parent` would exceed, if any. */
export const reached = Effect.fnUntraced(function* <E>(
  parent: SessionSchema.Info,
  sessions: {
    readonly get: (id: SessionSchema.ID) => Effect.Effect<SessionSchema.Info | undefined, E>
    readonly messages: (input: {
      readonly sessionID: SessionSchema.ID
      readonly type: "agent-switched"
    }) => Effect.Effect<ReadonlyArray<SessionMessage.Info>, unknown>
  },
  config: Config.Interface,
  agents: Agent.Interface,
) {
  const chain = [parent]
  for (let current = parent; current.parentID; ) {
    const next = yield* sessions.get(current.parentID)
    if (!next) return undefined
    current = next
    chain.push(current)
  }
  // A new child sits `index + 1` levels below `chain[index]`.
  for (const [index, session] of chain.slice(0, -1).entries()) {
    const agent = yield* agents.resolve(session.agent)
    const limit = agent?.subagents?.depth
    if (agent && limit !== undefined && index + 1 > limit)
      return { limit, reason: `the agent ${agent.id} above it sets \`subagents.depth\` to ${limit}` } satisfies Reached
  }
  const top = chain[chain.length - 1]!
  const configured = Config.latest(yield* config.entries(), "experimental")?.subagent_depth
  const allowed = Effect.fnUntraced(function* (id: string | undefined, earlier: boolean) {
    const agent = yield* agents.resolve(id)
    const name = `the top chat's ${earlier ? "earlier " : ""}agent${id || agent ? ` ${agent?.id ?? id}` : ""}`
    const own = agent?.subagents?.depth
    if (own !== undefined) return { limit: own, reason: `${name} sets \`subagents.depth\` to ${own}` }
    if (configured !== undefined)
      return {
        limit: configured,
        reason: `${name} sets no \`subagents.depth\`, so \`experimental.subagent_depth\`, ${configured}, counts`,
      }
    return { limit: 1, reason: `${name} sets no \`subagents.depth\`, so the default, 1, counts` }
  })
  const now: Reached = yield* allowed(top.agent, false)
  if (chain.length <= now.limit) return undefined
  const switches = yield* sessions
    .messages({ sessionID: top.id, type: "agent-switched" })
    .pipe(Effect.orElseSucceed(() => []))
  const earlier = new Set(
    switches.flatMap((message) => (message.type === "agent-switched" ? [message.previous, message.agent] : [])),
  )
  earlier.delete(top.agent)
  const limits = yield* Effect.forEach(
    [...earlier].filter((id) => id !== undefined),
    (id) => allowed(id, true),
  )
  const most = limits.reduce((best, item) => (item.limit > best.limit ? item : best), now)
  return chain.length > most.limit ? most : undefined
})
