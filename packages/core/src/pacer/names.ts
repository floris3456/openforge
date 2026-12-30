export * as PacerNames from "./names.js"

import { Context, Effect, Layer, Schema } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import type { Pacer } from "@opencode/schema/pacer"
import { PacerHttp } from "./http.js"
import type { PacerIdentity } from "./identity.js"
import { PacerModels } from "./models.js"

// What the ids, references and addresses in a chat's texts name (CLIProxyPacer's CLIENT-GUIDE 4.14a): CPP reads the text
// and says where each stands, what kind of thing it is and its name, so that every client finds the same ones. The key
// decides what it tells of; the chat only says which project is its own, whose name isn't told. Offered only while CPP's
// capabilities say `memory.names`.

/** CPP can't be asked now, or doesn't read names. */
export class Unavailable extends Schema.TaggedError<Unavailable>()("PacerNames.Unavailable", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason
  }
}

export interface Interface {
  readonly read: (chat: PacerIdentity.Chat, texts: ReadonlyArray<string>) => Effect.Effect<Pacer.Names, Unavailable>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/PacerNames") {}

const maybe = <S extends Schema.Top>(schema: S) => Schema.optional(Schema.NullOr(schema))

const Wire = Schema.Struct({
  dashboard: maybe(Schema.String),
  texts: Schema.Array(
    Schema.Array(
      Schema.Struct({
        start: Schema.Finite,
        end: Schema.Finite,
        kind: Schema.String,
        word: Schema.String,
        name: Schema.String,
        id: maybe(Schema.String),
        project: maybe(Schema.Struct({ id: Schema.String, name: Schema.String, identity: maybe(Schema.String) })),
        round: maybe(Schema.Finite),
        item: maybe(Schema.Struct({ place: Schema.Finite })),
        beside: maybe(Schema.Boolean),
        chat: maybe(Schema.String),
        page: maybe(Schema.String),
      }),
    ),
  ),
})

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const http = yield* PacerHttp.Service
    const models = yield* PacerModels.Service

    return Service.of({
      read: Effect.fn("PacerNames.read")(function* (chat, texts) {
        if (texts.length === 0) return { texts: [] }
        const catalog = yield* models.get()
        if (catalog?.pacer?.memory?.names !== true)
          return yield* new Unavailable({ reason: "CLIProxyPacer doesn't read names for openforge." })
        const { body } = yield* http
          .post("/pacer/v1/names", { texts }, Wire, { failover: true })
          .pipe(Effect.mapError((error) => new Unavailable({ reason: error.message })))
        return {
          texts: texts.map((_, index) =>
            (body.texts[index] ?? []).map((place) => ({
              start: place.start,
              end: place.end,
              kind: place.kind,
              word: place.word,
              name: place.name,
              ...(place.id ? { id: place.id } : {}),
              ...(place.project && (place.project.identity ?? place.project.id) !== chat.project
                ? { project: { id: place.project.identity ?? place.project.id, name: place.project.name } }
                : {}),
              ...(place.round == null ? {} : { round: place.round }),
              ...(place.item ? { item: place.item.place } : {}),
              ...(place.beside ? { beside: true } : {}),
              ...(place.chat ? { chat: place.chat } : {}),
              ...(place.page && body.dashboard ? { url: `${body.dashboard}${place.page}` } : {}),
            })),
          ),
        }
      }),
    })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [PacerHttp.node, PacerModels.node] })
