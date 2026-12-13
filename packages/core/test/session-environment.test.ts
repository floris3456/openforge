import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Session } from "@opencode/core/session"
import { SessionEnvironment } from "@opencode/core/session/environment"
import { SessionStore } from "@opencode/core/session/store"
import { testEffect } from "./lib/effect"

const it = testEffect(AppNodeBuilder.build(SessionEnvironment.node))

// A root chat with a child and a grandchild, and another root chat; only `get` is read.
const root = Session.ID.make("ses_environment_root")
const child = Session.ID.make("ses_environment_child")
const grandchild = Session.ID.make("ses_environment_grandchild")
const other = Session.ID.make("ses_environment_other")
const parents = new Map([
  [child, root],
  [grandchild, child],
])
const store = {
  get: (sessionID: Session.ID) =>
    Effect.succeed(
      [root, child, grandchild, other].includes(sessionID)
        ? ({ id: sessionID, parentID: parents.get(sessionID) } as Session.Info)
        : undefined,
    ),
} as unknown as SessionStore.Interface
const withParents = testEffect(
  AppNodeBuilder.build(SessionEnvironment.node, [
    SessionStore.node.replace(Layer.succeed(SessionStore.Service, store)),
  ]),
)

describe("SessionEnvironment", () => {
  it.effect("stores replacement snapshots by session", () =>
    Effect.gen(function* () {
      const environments = yield* SessionEnvironment.Service
      const first = Session.ID.make("ses_environment_first")
      const second = Session.ID.make("ses_environment_second")

      yield* environments.set(first, { TOOLCHAIN: "first", PATH: "/first/bin" })
      yield* environments.set(second, { TOOLCHAIN: "second" })
      yield* environments.set(first, { TOOLCHAIN: "updated" })

      expect(yield* environments.get(first)).toEqual({ TOOLCHAIN: "updated" })
      expect(yield* environments.get(second)).toEqual({ TOOLCHAIN: "second" })

      yield* environments.clear(first)

      expect(yield* environments.get(first)).toBeUndefined()
      expect(yield* environments.get(second)).toEqual({ TOOLCHAIN: "second" })
    }),
  )

  // Only a TUI sends an environment, for the chat it shows; a subagent's chat has none of its own.
  withParents.effect("a chat without an environment of its own takes its nearest parent chat's", () =>
    Effect.gen(function* () {
      const environments = yield* SessionEnvironment.Service

      yield* environments.set(root, { PATH: "/tui/bin" })
      expect(yield* environments.resolve(grandchild)).toEqual({ PATH: "/tui/bin" })
      expect(yield* environments.resolve(child)).toEqual({ PATH: "/tui/bin" })
      expect(yield* environments.resolve(other)).toBeUndefined()

      // The nearest one wins, and a chat's own stays its own.
      yield* environments.set(child, { PATH: "/child/bin" })
      expect(yield* environments.resolve(grandchild)).toEqual({ PATH: "/child/bin" })
      expect(yield* environments.resolve(root)).toEqual({ PATH: "/tui/bin" })
      expect(yield* environments.get(grandchild)).toBeUndefined()
    }),
  )
})
