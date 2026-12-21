import { expect } from "bun:test"
import { DateTime, Effect, Layer } from "effect"
import { Agent } from "@opencode/core/agent"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Flag } from "@opencode/core/flag"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { Project } from "@opencode/core/project"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionStore } from "@opencode/core/session/store"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Money } from "@opencode/schema/money"
import { location } from "./fixture/location"
import { it } from "./lib/effect"

// openforge: the model a chat runs on is the one it, its agent, its parent (a subagent) or the default names; a named
// one that isn't there is an error, never a run on another provider's model, and only a chat that names none anywhere
// takes the first one available. A home's free models once took the work of chats whose named model was missing.

const ref = location({ directory: AbsolutePath.make("test") })
const sessions = new Map<Session.ID, Session.Info>()
const store = SessionStore.Service.of({
  get: (id: Session.ID) => Effect.succeed(sessions.get(id)),
} as unknown as SessionStore.Interface)
const layer = AppNodeBuilder.build(
  LayerNode.group([Provider.node, Model.node, ModelResolver.node, SessionRunnerModel.node, Agent.node]),
  [
    Location.node.replace(Layer.succeed(Location.Service, Location.Service.of(ref))),
    SessionStore.node.replace(Layer.succeed(SessionStore.Service, store)),
  ],
)

const kept = Provider.ID.make("kept")
const other = Provider.ID.make("other")
const there = Model.ID.make("there")
const gone = Model.ID.make("gone")
const first = Model.ID.make("first")
const build = Agent.ID.make("build")

function chat(id: string, fields: Partial<Session.Info> = {}) {
  const info = Session.Info.make({
    id: Session.ID.make(id),
    projectID: Project.ID.global,
    title: "test",
    agent: build,
    cost: Money.USD.zero,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
    location: ref,
    ...fields,
  })
  sessions.set(info.id, info)
  return info
}

/** A catalog of two providers: `kept/there`, and `other/first`, released last, so it is the first one available. */
const catalog = Effect.gen(function* () {
  const providers = yield* Provider.Service
  yield* providers.transform((editor) => {
    editor.update(kept, () => {})
    editor.models.update(kept, there, (model) => {
      model.time.released = 1000
    })
    editor.update(other, () => {})
    editor.models.update(other, first, (model) => {
      model.time.released = 2000
      model.package = "@ai-sdk/openai-compatible"
    })
  })
})

const selected = (session: Session.Info) =>
  Effect.gen(function* () {
    const models = yield* Model.Service
    const runner = yield* SessionRunnerModel.Service
    return yield* runner.select(session, models.available).pipe(
      Effect.map(({ info }) => `${info.providerID}/${info.id}`),
      Effect.catch((error) => Effect.succeed(error.message)),
    )
  })

const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provide(layer), Effect.provide(Layer.succeed(Flag.Overrides, undefined)))

it.effect("a model the agent names that isn't there is an error, not a run on another provider's", () =>
  run(
    Effect.gen(function* () {
      yield* catalog
      const agents = yield* Agent.Service
      yield* agents.transform((editor) =>
        editor.update(build, (agent) => {
          agent.model = { providerID: kept, id: gone }
        }),
      )
      expect(yield* selected(chat("ses_agent_gone"))).toBe("Model unavailable: kept/gone")
      yield* agents.transform((editor) =>
        editor.update(build, (agent) => {
          agent.model = { providerID: kept, id: there }
        }),
      )
      expect(yield* selected(chat("ses_agent_there"))).toBe("kept/there")
    }),
  ),
)

it.effect("a default model that isn't there is an error, not a run on another provider's", () =>
  run(
    Effect.gen(function* () {
      yield* catalog
      const models = yield* Model.Service
      yield* models.transform((editor) => editor.default.set(kept, gone))
      expect(yield* selected(chat("ses_default_gone"))).toBe("Model unavailable: kept/gone")
      yield* models.transform((editor) => editor.default.set(kept, there))
      expect(yield* selected(chat("ses_default_there"))).toBe("kept/there")
    }),
  ),
)

it.effect("a subagent without a model of its own takes its parent's, and a missing one is an error", () =>
  run(
    Effect.gen(function* () {
      yield* catalog
      const parent = chat("ses_parent", { model: { providerID: kept, id: there } })
      expect(yield* selected(chat("ses_child", { parentID: parent.id }))).toBe("kept/there")
      // Its parent's parent, when the parent names none either.
      const middle = chat("ses_middle", { parentID: parent.id })
      expect(yield* selected(chat("ses_grandchild", { parentID: middle.id }))).toBe("kept/there")
      // What the chat names, without the catalog, as CPP's tool list read before a chat's first request takes it.
      expect(
        yield* SessionRunnerModel.named(chat("ses_named_child", { parentID: middle.id })).pipe(
          Effect.provideService(SessionStore.Service, store),
        ),
      ).toEqual({
        providerID: kept,
        id: there,
      })
      expect(
        yield* SessionRunnerModel.named(chat("ses_named_alone")).pipe(
          Effect.provideService(SessionStore.Service, store),
        ),
      ).toBeUndefined()
      const lost = chat("ses_lost", { model: { providerID: kept, id: gone } })
      expect(yield* selected(chat("ses_lost_child", { parentID: lost.id }))).toBe("Model unavailable: kept/gone")
    }),
  ),
)

it.effect("a chat that names no model anywhere takes the first one available, and none is an error", () =>
  run(
    Effect.gen(function* () {
      expect(yield* selected(chat("ses_nothing"))).toBe("No model is available for session ses_nothing")
      yield* catalog
      expect(yield* selected(chat("ses_unnamed"))).toBe("other/first")
    }),
  ),
)
