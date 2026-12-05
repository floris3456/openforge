export * as SubagentDigest from "./subagent-digest.js"

import { Context, Effect, Layer, Option } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Agent } from "../agent.js"
import { Instance } from "../instance/service.js"
import type { SessionSchema } from "./schema.js"
import { SessionStore } from "./store.js"

/**
 * openforge (workspace spec `docs/specs/nested-agents.md`, section 3.1): how many minutes a chat's quiet notes wait
 * unread before they wake it, its agent's `subagents.digest`, else 15. Its own service, so the execution that runs the
 * clock reads an agent's settings without depending on a Location's services.
 */
export const DEFAULT = 15

export interface Interface {
  readonly minutes: (sessionID: SessionSchema.ID) => Effect.Effect<number>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SubagentDigest") {}

// Typed, so that the execution's node, which takes this one, doesn't infer through a Location's services.
export const layer: Layer.Layer<Service, never, SessionStore.Service | Instance.Service> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const store = yield* SessionStore.Service
    const instances = yield* Instance.Service
    return Service.of({
      minutes: (sessionID) =>
        Effect.gen(function* () {
          const session = yield* store.get(sessionID)
          if (!session) return DEFAULT
          const agent = yield* Effect.serviceOption(Agent.Service).pipe(
            Effect.flatMap((agents) =>
              Option.isSome(agents) ? agents.value.resolve(session.agent) : Effect.succeed(undefined),
            ),
            instances.provide(session),
          )
          return agent?.subagents?.digest ?? DEFAULT
        }).pipe(Effect.orElseSucceed(() => DEFAULT)),
    })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [SessionStore.node, Instance.node] })
