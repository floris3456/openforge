export * as ToolReach from "./reach.js"

import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Effect, Option } from "effect"
import { Agent } from "../agent.js"
import { Permission } from "../permission.js"
import { Session } from "../session.js"

// openforge (workspace spec `docs/specs/standing-text.md`, rule 6): a text that is there for a tool goes only to a
// request whose agent may call that tool. A direct tool is in the request's list. One inside Code Mode is in its
// catalog while neither the agent's rules nor the chat's wholly deny its name, as `Tool.snapshot` decides for a tool
// in a namespace.

/** Whether a request offers `tool` (its registry name, `openforge_models`), directly or inside Code Mode. */
export const make = Effect.gen(function* () {
  const sessions = yield* Session.Service
  const agents = yield* Agent.Service
  return (event: SessionHooks["context"], tool: string) => {
    if (tool in event.tools) return Effect.succeed(true)
    if (!("execute" in event.tools)) return Effect.succeed(false)
    return Effect.gen(function* () {
      const session = Option.getOrUndefined(yield* sessions.get(event.sessionID).pipe(Effect.option))
      const agent = yield* agents.get(event.agent)
      return !Permission.isActionDenied(tool, agent?.permissions ?? [], session?.permissions ?? [])
    })
  }
})
