export * as SubagentProject from "./subagent-project.js"

import { Context, Effect, Layer } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import type { SessionSchema } from "../schema.js"

// openforge (workspace spec `docs/specs/replies-to-parent.md`): a reply's header decides what reaches the parent only in
// a project, where CLIProxyPacer keeps the board and the log of every reply. A chat is in one when the tools CPP lists
// for it hold the board's `task` tool. The model request, which reads those lists (`PacerTools`), registers how to tell;
// this node depends on nothing, so the execution doesn't build CPP's services. Until one registers, as in a host
// without CPP's lists, every chat is taken as in a project.

type Tell = Pick<Interface, "holds" | "recalls">

export interface Interface {
  /** Whether the chat works in a project with a board and a reply log. */
  readonly holds: (sessionID: SessionSchema.ID) => boolean
  /** Whether the chat has the `recall` tool, which searches the log of every reply; false until one registers. */
  readonly recalls: (sessionID: SessionSchema.ID) => boolean
  /** Sets how to tell, in place of the one set before. */
  readonly register: (tell: Tell) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SubagentProject") {}

/** A fixed answer, for a host or test that knows it. */
export const fixed = (value: boolean, recalls = false) =>
  Service.of({ holds: () => value, recalls: () => recalls, register: () => Effect.void })

export const layer = Layer.sync(Service, () => {
  let current: Tell | undefined
  return Service.of({
    holds: (sessionID) => current?.holds(sessionID) ?? true,
    recalls: (sessionID) => current?.recalls(sessionID) ?? false,
    register: (tell) =>
      Effect.sync(() => {
        current = tell
      }),
  })
})

export const node = makeGlobalNode({ service: Service, layer, deps: [] })
