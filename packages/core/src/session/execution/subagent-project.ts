export * as SubagentProject from "./subagent-project.js"

import { Context, Effect, Layer } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import type { SessionSchema } from "../schema.js"

// openforge (workspace spec `docs/specs/replies-to-parent.md`): a reply's header decides what reaches the parent only in
// a project, where CLIProxyPacer keeps the board and the log of every reply. A chat is in one when the tools CPP lists
// for it hold the board's `task` tool. The model request, which reads those lists (`PacerTools`), registers how to tell;
// this node depends on nothing, so the execution doesn't build CPP's services. Until one registers, as in a host
// without CPP's lists, every chat is taken as in a project.

export interface Interface {
  /** Whether the chat works in a project with a board and a reply log. */
  readonly holds: (sessionID: SessionSchema.ID) => boolean
  /** Sets how to tell, in place of the one set before. */
  readonly register: (holds: (sessionID: SessionSchema.ID) => boolean) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SubagentProject") {}

/** A fixed answer, for a host or test that knows it. */
export const fixed = (value: boolean) => Service.of({ holds: () => value, register: () => Effect.void })

export const layer = Layer.sync(Service, () => {
  let current: ((sessionID: SessionSchema.ID) => boolean) | undefined
  return Service.of({
    holds: (sessionID) => current?.(sessionID) ?? true,
    register: (holds) =>
      Effect.sync(() => {
        current = holds
      }),
  })
})

export const node = makeGlobalNode({ service: Service, layer, deps: [] })
