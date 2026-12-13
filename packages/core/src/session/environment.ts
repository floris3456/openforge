export * as SessionEnvironment from "./environment.js"

import { Context, Effect, Layer } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { SessionSchema } from "./schema.js"
import { SessionStore } from "./store.js"

export type Variables = Readonly<Record<string, string>>

export interface Interface {
  readonly get: (sessionID: SessionSchema.ID) => Effect.Effect<Variables | undefined>
  /**
   * openforge: the environment a chat's commands run in: its own, else its nearest parent chat's. A TUI sends one only
   * for the chat it shows, so a subagent's chat has none of its own (the workspace's task 598s1haph6a7).
   */
  readonly resolve: (sessionID: SessionSchema.ID) => Effect.Effect<Variables | undefined>
  readonly set: (sessionID: SessionSchema.ID, variables: Variables) => Effect.Effect<void>
  readonly clear: (sessionID: SessionSchema.ID) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionEnvironment") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const store = yield* SessionStore.Service
    const environments = new Map<SessionSchema.ID, Variables>()

    return Service.of({
      get: (sessionID) => Effect.sync(() => environments.get(sessionID)),
      resolve: Effect.fnUntraced(function* (sessionID) {
        const seen = new Set<SessionSchema.ID>()
        let current: SessionSchema.ID | undefined = sessionID
        while (current !== undefined && !seen.has(current)) {
          const own = environments.get(current)
          if (own !== undefined) return own
          seen.add(current)
          current = (yield* store.get(current))?.parentID
        }
        return undefined
      }),
      set: (sessionID, variables) =>
        Effect.sync(() => {
          environments.set(sessionID, { ...variables })
        }),
      clear: (sessionID) =>
        Effect.sync(() => {
          environments.delete(sessionID)
        }),
    })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [SessionStore.node] })
