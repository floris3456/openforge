export * as SessionNamedModel from "./named-model.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Model } from "@opencode/schema/model"
import type { SessionID } from "@opencode/schema/session-id"
import { Clock, Context, Effect, Layer } from "effect"
import { PacerEndpoint } from "../../pacer/endpoint.js"
import { PacerHttp } from "../../pacer/http.js"
import { PacerModels } from "../../pacer/models.js"
import { PacerProject } from "../../pacer/project.js"
import { PacerUsage } from "../../pacer/usage.js"
import type { SessionSchema } from "../schema.js"

// openforge: a session runs on the model it, its agent, its parent or the default names, and one the catalog lacks is
// an error (`SessionRunnerModel`). A CLIProxyPacer model is often not listed yet when a run starts, as CPP's catalog is
// read after the service starts, so for one the run first waits for that catalog.

/** The longest a run waits for CLIProxyPacer's catalog to list the model it names. */
export const WAIT_MS = 60_000
const POLL = "250 millis"

type Named = Pick<Model.Ref, "providerID" | "id">

export interface Interface {
  /**
   * For a CLIProxyPacer model the catalog lacks while CPP is set up: waits, at most {@link WAIT_MS}, until `find`
   * finds it, and stops as soon as CPP's catalog is read without it. Undefined for any other model and when not found.
   */
  readonly wait: (
    sessionID: SessionID,
    asked: Named,
    find: () => Effect.Effect<Model.Info | undefined>,
  ) => Effect.Effect<Model.Info | undefined>
  /** The model `asked` is another name of on CLIProxyPacer, by the name it is listed by (`PacerModels.own`). */
  readonly own: (asked: Model.Ref) => Effect.Effect<Model.Ref | undefined>
  /** Why a CLIProxyPacer model isn't there, since when and until when, where the server says. */
  readonly why: (session: SessionSchema.Info, asked: Named) => Effect.Effect<string | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionNamedModel") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const endpoints = yield* PacerEndpoint.Service
    const catalogs = yield* PacerModels.Service
    const http = yield* PacerHttp.Service
    const projects = yield* PacerProject.Service

    return Service.of({
      own: Effect.fn("SessionNamedModel.own")(function* (asked) {
        const own = PacerModels.own(yield* catalogs.get(), asked)
        return (
          own &&
          Model.Ref.make({
            providerID: asked.providerID,
            id: Model.ID.make(own.id),
            ...(own.variant === undefined ? {} : { variant: Model.VariantID.make(own.variant) }),
          })
        )
      }),
      why: Effect.fn("SessionNamedModel.why")(function* (session, asked) {
        const PACER: string = PacerEndpoint.id
        if (asked.providerID !== PACER || !(yield* endpoints.get())) return undefined
        return (yield* PacerUsage.read(http, (yield* projects.session(session)).headers)).get(asked.id)?.out
      }),
      wait: Effect.fn("SessionNamedModel.wait")(function* (sessionID, asked, find) {
        const PACER: string = PacerEndpoint.id
        if (asked.providerID !== PACER) return undefined
        if (!(yield* endpoints.get())) return undefined
        const deadline = (yield* Clock.currentTimeMillis) + WAIT_MS
        while (true) {
          const found = yield* find()
          if (found) return found
          const catalog = yield* catalogs.get()
          if (catalog && !catalog.models.some((model) => model.id === asked.id)) {
            yield* Effect.logWarning("CLIProxyPacer's catalog doesn't list the model a run names", {
              sessionID,
              asked: name(asked),
            })
            return undefined
          }
          if ((yield* Clock.currentTimeMillis) >= deadline) {
            yield* Effect.logWarning("CLIProxyPacer's catalog wasn't read in time for the model a run names", {
              sessionID,
              asked: name(asked),
              waitedMs: WAIT_MS,
            })
            return undefined
          }
          yield* Effect.sleep(POLL)
        }
      }),
    })
  }),
)

function name(model: Named) {
  return `${model.providerID}/${model.id}`
}

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [PacerEndpoint.node, PacerHttp.node, PacerModels.node, PacerProject.node],
})
