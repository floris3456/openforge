export * as PacerTasks from "./tasks.js"

import { Context, Effect, Layer, Schema } from "effect"
import type { Pacer } from "@opencode/schema/pacer"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { PacerHeaders } from "./headers.js"
import { PacerHttp } from "./http.js"
import type { PacerIdentity } from "./identity.js"
import { PacerReview } from "./review.js"

// The active tasks of a chat and the chats under it, for the sidebar's Tasks list (the workspace's task kndbbxemjtaq):
// each with its number and where that is good enough, or what the person will see when it is done, and how much went in
// with nothing shown. A CPP from before answers 404: no task then.

export interface Interface {
  readonly active: (chat: PacerIdentity.Chat) => Effect.Effect<Pacer.ActiveTasks, PacerReview.Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/PacerTasks") {}

const maybe = <S extends Schema.Top>(schema: S) => Schema.optional(Schema.NullOr(schema))

const Wire = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      steps_done: maybe(Schema.Finite),
      steps_total: maybe(Schema.Finite),
      step: maybe(Schema.Struct({ id: Schema.String, title: Schema.String })),
      number: maybe(
        Schema.Struct({
          counts: maybe(Schema.String),
          from: maybe(Schema.Finite),
          now: maybe(Schema.Finite),
          good: maybe(Schema.Finite),
          reached: maybe(Schema.Boolean),
          shows: maybe(Schema.String),
        }),
      ),
      meter: maybe(Schema.Struct({ times: Schema.Finite })),
    }),
  ),
})

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const http = yield* PacerHttp.Service

    const active = Effect.fn("PacerTasks.active")(function* (chat: PacerIdentity.Chat) {
      const { body } = yield* http
        .get(`/pacer/v1/memory/${encodeURIComponent(chat.project)}/tasks/active`, Wire, {
          headers: PacerHeaders.chat({
            sessionID: chat.sessionID,
            parentID: chat.parentID,
            project: chat.headers,
            agent: chat.agent,
          }),
          failover: true,
        })
        .pipe(
          Effect.catchTags({
            "PacerHttp.NotFound": () => Effect.succeed({ body: { items: [] } as typeof Wire.Type }),
            "PacerHttp.NoPacer": () => Effect.succeed({ body: { items: [] } as typeof Wire.Type }),
          }),
          Effect.mapError(PacerReview.failure),
        )
      return { items: body.items.map(taskOf) }
    })

    return Service.of({ active })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [PacerHttp.node] })

function taskOf(item: (typeof Wire.Type)["items"][number]): Pacer.ActiveTasks["items"][number] {
  const number = item.number
  return {
    id: item.id,
    title: item.title,
    steps: { done: PacerReview.count(item.steps_done ?? 0), total: PacerReview.count(item.steps_total ?? 0) },
    ...(item.step ? { step: item.step } : {}),
    ...(number?.now == null || number.good == null
      ? {}
      : {
          number: {
            counts: number.counts ?? "",
            from: number.from ?? number.now,
            now: number.now,
            good: number.good,
            reached: number.reached === true,
          },
        }),
    ...(number?.shows ? { shows: number.shows } : {}),
    ...(item.meter ? { meter: { times: item.meter.times } } : {}),
  }
}
