export * as SubagentDepth from "./subagent-depth.js"

import { Effect } from "effect"
import type { Agent } from "../agent.js"
import { Config } from "../config.js"
import type { Session } from "../session.js"
import type { SessionSchema } from "./schema.js"

// openforge (workspace spec `docs/specs/nested-agents.md`, section 2): how many levels may sit below a tree's top chat
// is its agent's `subagents.depth`, else `experimental.subagent_depth`, else 1. A chat below it whose agent has a depth
// of its own may only lower the levels below itself.

/** The limit another generation of children below `parent` would exceed, if any. */
export const reached = Effect.fnUntraced(function* (
  parent: SessionSchema.Info,
  sessions: Session.Interface,
  config: Config.Interface,
  agents: Agent.Interface,
) {
  const chain = [parent]
  for (let current = parent; current.parentID; ) {
    current = yield* sessions.get(current.parentID)
    chain.push(current)
  }
  const fallback = Config.latest(yield* config.entries(), "experimental")?.subagent_depth ?? 1
  // A new child sits `index + 1` levels below `chain[index]`.
  for (const [index, session] of chain.entries()) {
    const own = (yield* agents.resolve(session.agent))?.subagents?.depth
    const depth = own ?? (index === chain.length - 1 ? fallback : undefined)
    if (depth !== undefined && index + 1 > depth) return depth
  }
  return undefined
})
