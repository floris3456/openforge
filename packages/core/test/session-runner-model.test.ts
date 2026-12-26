import { expect } from "bun:test"
import { Effect, Exit, Fiber, Layer, Stream } from "effect"
import { Agent } from "@opencode/core/agent"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { PacerEndpoint } from "@opencode/core/pacer/endpoint"
import { PacerModels } from "@opencode/core/pacer/models"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import type { SessionSchema } from "@opencode/core/session/schema"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { testEffect } from "./lib/effect"
import { endpointAt } from "./memory/fixture"

// A chat with a model of its own that resumes as the service starts (a restart's rested chats): CLIProxyPacer's
// catalog is read after the service starts, so its model may not be listed yet.

const opus = Model.Info.make(Model.Info.default(Provider.ID.make(PacerEndpoint.id), Model.ID.make("claude-opus-5-5")))
const listed = { models: [] as Model.Info[], catalog: undefined as PacerModels.Catalog | undefined }

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([SessionRunnerModel.node]), [
    PacerEndpoint.node.replace(
      Layer.succeed(
        PacerEndpoint.Service,
        PacerEndpoint.Service.of({
          get: () => Effect.succeed(endpointAt("http://127.0.0.1:9")),
          changes: () => Stream.never,
        }),
      ),
    ),
    PacerModels.node.replace(
      Layer.succeed(
        PacerModels.Service,
        PacerModels.Service.of({
          get: () => Effect.sync(() => listed.catalog),
          changes: () => Stream.never,
          refresh: () => Effect.void,
        }),
      ),
    ),
    ModelResolver.node.replace(Layer.mock(ModelResolver.Service, {})),
    Agent.node.replace(Layer.mock(Agent.Service, {})),
    PluginHooks.node.replace(Layer.mock(PluginHooks.Service, {})),
    Model.node.replace(Layer.mock(Model.Service, {})),
    Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("/project") })),
  ]),
)

const session = {
  id: Session.ID.make("ses_resumed_model"),
  model: { providerID: opus.providerID, id: opus.id },
} as unknown as SessionSchema.Info
const available = () => Effect.sync(() => listed.models)

/** CPP's catalog, read once `millis` have passed, listing `models`. */
const readAfter = (millis: number, models: ReadonlyArray<Model.Info>) =>
  Effect.sleep(millis).pipe(
    Effect.andThen(
      Effect.sync(() => {
        listed.models = [...models]
        listed.catalog = {
          at: Date.now(),
          pacer: null,
          models: models.map((model) => ({ id: model.id })),
        } as unknown as PacerModels.Catalog
      }),
    ),
  )

const reset = Effect.sync(() => {
  listed.models = []
  listed.catalog = undefined
})

it.live("a resumed chat's own CLIProxyPacer model waits for CPP's catalog that lists it", () =>
  Effect.gen(function* () {
    yield* reset
    const read = yield* readAfter(600, [opus]).pipe(Effect.forkScoped)
    const selected = yield* (yield* SessionRunnerModel.Service).select(session, available)
    yield* Fiber.join(read)
    expect(selected.info.id).toBe(opus.id)
  }),
)

it.live("a resumed chat's own model that CPP's catalog doesn't list still fails, once the catalog is read", () =>
  Effect.gen(function* () {
    yield* reset
    const read = yield* readAfter(300, []).pipe(Effect.forkScoped)
    const exit = yield* (yield* SessionRunnerModel.Service).select(session, available).pipe(Effect.exit)
    yield* Fiber.join(read)
    expect(Exit.isFailure(exit)).toBe(true)
    expect(String(Exit.isFailure(exit) ? exit.cause : "")).toContain("Model unavailable: cliproxypacer/claude-opus-5-5")
  }),
)
