export * as SessionRunnerModel from "./model.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import type { LanguageModel } from "@opencode/ai/effect"
import { Context, Effect, Layer, Schema } from "effect"
import type { SessionRequestKind } from "@opencode/plugin/effect/session"
import { Agent } from "../../agent.js"
import { Model } from "../../model.js"
import { Identity } from "../../identity.js"
import { Integration } from "../../integration.js"
import { ModelResolver } from "../../model-resolver.js"
import { PluginHooks } from "../../plugin/hooks.js"
import { Provider } from "../../provider.js"
import { SessionSchema } from "../schema.js"
import { SessionNamedModel } from "./named-model.js"
import { SessionStore } from "../store.js"

export class ModelNotSelectedError extends Schema.TaggedError<ModelNotSelectedError>()(
  "SessionRunnerModel.ModelNotSelectedError",
  { sessionID: SessionSchema.ID },
) {
  override get message() {
    return `No model is available for session ${this.sessionID}`
  }
}

export class ModelUnavailableError extends Schema.TaggedError<ModelUnavailableError>()(
  "SessionRunnerModel.ModelUnavailableError",
  {
    providerID: Provider.ID,
    modelID: Model.ID,
    /** Why, since when and until when, where its provider says. */
    reason: Schema.optional(Schema.String),
  },
) {
  override get message() {
    if (this.providerID === "azure-cognitive-services")
      return `Model unavailable: ${this.providerID}/${this.modelID}. This provider has been deprecated; use azure/${this.modelID} instead.`
    if (this.providerID === "google-vertex-anthropic")
      return `Model unavailable: ${this.providerID}/${this.modelID}. This provider has been deprecated; use google-vertex/${this.modelID} instead.`
    return `Model unavailable: ${this.providerID}/${this.modelID}${this.reason === undefined ? "" : `. ${this.reason}`}`
  }
}
export type Error = ModelNotSelectedError | ModelUnavailableError | ModelResolver.Error
export type Resolved = ModelResolver.Resolved

export interface Interface {
  readonly select: (
    session: SessionSchema.Info,
    available: () => Effect.Effect<ReadonlyArray<Model.Info>>,
  ) => Effect.Effect<
    { readonly info: Model.Info; readonly variant: Model.VariantID | undefined },
    ModelNotSelectedError | ModelUnavailableError | Integration.AuthorizationError
  >
  /** Availability is sampled lazily for each explicitly selected model resolution. */
  readonly resolve: (
    session: SessionSchema.Info,
    available: () => Effect.Effect<ReadonlyArray<Model.Info>>,
    request: { readonly kind: SessionRequestKind; readonly agent: Agent.ID },
  ) => Effect.Effect<Resolved, Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionRunnerModel") {}

/** Builds a Resolved whose catalog identity mirrors the route model. Test or embedding seam. */
export const resolved = (
  model: LanguageModel,
  options: {
    readonly capabilities: Model.Capabilities
    readonly variant?: Model.VariantID
    readonly credentialID?: Resolved["credentialID"]
    readonly cost: Model.Info["cost"]
    readonly limit: Model.Info["limit"]
    readonly compaction?: Provider.Compaction
    readonly transport?: Provider.Transport
  },
): Resolved => ({
  model,
  ref: Model.Ref.make({
    id: Model.ID.make(model.id),
    providerID: Provider.ID.make(model.provider),
    ...(options.variant === undefined ? {} : { variant: options.variant }),
  }),
  credentialID: options.credentialID,
  capabilities: options.capabilities,
  cost: options.cost,
  limit: options.limit,
  compaction: options.compaction,
  transport: options.transport,
})

/**
 * The model a chat names, without asking the catalog: its own, else its agent's, else, for a subagent, the one its parent
 * names by the same order; none when none of them names one (the default's then). The run's selection and CPP's tool
 * list read before a chat's first request both take it.
 */
export const named: (
  session: SessionSchema.Info,
) => Effect.Effect<Model.Ref | undefined, never, Agent.Service | SessionStore.Service> = Effect.fn(
  "SessionRunnerModel.named",
)(function* (session: SessionSchema.Info) {
  if (session.model) return session.model
  const agent = (yield* (yield* Agent.Service).select(session.agent)).info?.model
  if (agent) return agent
  const parent = session.parentID === undefined ? undefined : yield* (yield* SessionStore.Service).get(session.parentID)
  return parent && (yield* named(parent))
})

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const resolver = yield* ModelResolver.Service
    const agents = yield* Agent.Service
    const hooks = yield* PluginHooks.Service
    const models = yield* Model.Service
    const late = yield* SessionNamedModel.Service
    const store = yield* SessionStore.Service
    const providers = yield* Provider.Service
    const identities = yield* Identity.Service
    // Location plugins populate and filter the catalog asynchronously during layer startup.
    // openforge: a chat runs on the model it, its agent, its parent (a subagent) or the default names, in that order, and
    // a named model that isn't there is an error, never a run on another provider's model: a home's free models once
    // took the work of chats whose named model was missing. Only a chat that names none anywhere takes the first one
    // available.
    const asked = Effect.fnUntraced(function* (session: SessionSchema.Info) {
      const ref = yield* named(session).pipe(
        Effect.provideService(Agent.Service, agents),
        Effect.provideService(SessionStore.Service, store),
      )
      if (ref) return ref
      const requested = yield* models.requested()
      return requested && Model.Ref.make({ providerID: requested.providerID, id: requested.modelID })
    })
    const select = Effect.fn("SessionRunnerModel.select")(function* (
      session: SessionSchema.Info,
      available: () => Effect.Effect<ReadonlyArray<Model.Info>>,
    ) {
      const find = (ref: Model.Ref) =>
        available().pipe(
          Effect.map((models) => models.find((model) => model.providerID === ref.providerID && model.id === ref.id)),
        )
      const ref = yield* asked(session)
      if (!ref) {
        const info = yield* resolver.fallback()
        if (info) return { info, variant: undefined }
        return yield* new ModelNotSelectedError({ sessionID: session.id })
      }
      // A named model may still come, as a CLIProxyPacer model does once CPP's catalog is read after the service starts
      // (`SessionNamedModel`); only one still missing then fails.
      const listed = yield* find(ref)
      if (listed) return { info: listed, variant: ref.variant }
      // A name CPP lists no more, or never did, may be another one of a model it lists (`PacerModels.own`).
      const known = yield* late.own(ref)
      const info = known ? undefined : yield* late.wait(session.id, ref, () => find(ref))
      if (info) return { info, variant: ref.variant }
      const own = known ?? (yield* late.own(ref))
      const other = own && (yield* find(own))
      if (other) return { info: other, variant: own.variant }
      // A provider that uses an identity has no models while it is signed out, so it asks for the sign-in, as chat does.
      const identity = (yield* providers.get(ref.providerID))?.experimental?.identity
      if (identity !== undefined)
        yield* identities
          .token(identity)
          .pipe(Effect.mapError((cause) => new Integration.AuthorizationError({ cause })))
      const reason = yield* late.why(session, own ?? ref)
      return yield* new ModelUnavailableError({
        providerID: ref.providerID,
        modelID: ref.id,
        ...(reason === undefined ? {} : { reason }),
      })
    })
    return Service.of({
      select,
      resolve: Effect.fn("SessionRunnerModel.resolve")(function* (session, available, request) {
        const selected = yield* select(session, available)
        const ref = Model.Ref.make({
          providerID: selected.info.providerID,
          id: selected.info.id,
          ...(selected.variant === undefined ? {} : { variant: selected.variant }),
        })
        const model = (yield* hooks.trigger("session", "experimental.model.resolve", {
          sessionID: session.id,
          agent: request.agent,
          kind: request.kind,
          model: ref,
        })).model
        if (model.providerID === ref.providerID && model.id === ref.id && model.variant === ref.variant)
          return yield* resolver.resolveModel(selected.info, selected.variant)
        // Same provider only: the model may be hidden from the picker, and its credentials and hooks stay the selection's.
        const resolved = model.providerID === ref.providerID ? yield* resolver.resolve(model) : undefined
        if (resolved) return resolved
        return yield* new ModelUnavailableError({ providerID: model.providerID, modelID: model.id })
      }),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [
    ModelResolver.node,
    Agent.node,
    PluginHooks.node,
    Model.node,
    SessionNamedModel.node,
    SessionStore.node,
    Provider.node,
    Identity.node,
  ],
})
