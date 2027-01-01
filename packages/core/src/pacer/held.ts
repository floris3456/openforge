export * as PacerHeld from "./held.js"

import { Context, Effect, Layer, Schema } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import type { Pacer } from "@opencode/schema/pacer"
import type { SessionID } from "@opencode/schema/session-id"
import { PacerHeaders } from "./headers.js"
import { PacerHttp } from "./http.js"
import { PacerReview } from "./review.js"

// The person's reviews while they are held (the workspace's spec `docs/specs/review-in-openforge.md`, "Held reviews"):
// what he ended and nobody hears of until he sends it, one state for all his projects and devices. CLIProxyPacer keeps
// it and answers the key of the person it is mapped to; these calls name no chat, as they are of every project, but the
// one whose command makes a write. Its reviews' own answers say whether he may hold them (`PacerReview.waiting`'s
// `held`).

const PATH = "/pacer/v1/reviews/held"

export interface Interface {
  readonly list: () => Effect.Effect<Pacer.ReviewHeld, PacerReview.Error>
  /** Holds his reviews from now on, or no longer, which sends what is held; `command` the chat whose command does it. */
  readonly hold: (on: boolean, command?: SessionID) => Effect.Effect<Pacer.ReviewHeld, PacerReview.Error>
  readonly send: (command?: SessionID) => Effect.Effect<Pacer.ReviewHeldSent, PacerReview.Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/PacerHeld") {}

const WireSent = Schema.Struct({
  sent: Schema.Finite,
  chats: Schema.Finite,
  left: Schema.Array(Schema.Struct({ task: Schema.String, title: Schema.String, why: Schema.String })),
})

const WireList = Schema.Struct({
  on: Schema.Boolean,
  count: Schema.Finite,
  items: Schema.Array(
    Schema.Struct({
      ...PacerReview.WireEntry.fields,
      project: Schema.Struct({
        id: Schema.String,
        name: Schema.String,
        identity: Schema.optional(Schema.NullOr(Schema.String)),
      }),
      held: Schema.Struct({
        ...PacerReview.WireEnd.fields,
        passed: Schema.Finite,
        denied: Schema.Finite,
        dismissed: Schema.Finite,
      }),
    }),
  ),
  sent: Schema.optional(Schema.NullOr(WireSent)),
})

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const http = yield* PacerHttp.Service

    const write = <A, I>(
      method: "PUT" | "POST",
      path: string,
      body: unknown,
      schema: Schema.Codec<A, I>,
      command: SessionID | undefined,
    ) =>
      Effect.gen(function* () {
        const answer = yield* http.relay(path, { headers: PacerHeaders.command(command) }, { method, body })
        if (answer.status < 200 || answer.status >= 300) return yield* refusal(answer)
        return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(answer.body).pipe(
          Effect.mapError(() => new PacerReview.Unavailable({ reason: "CLIProxyPacer's answer couldn't be read." })),
        )
      }).pipe(
        Effect.catchIf(
          (error): error is PacerHttp.Error => error._tag.startsWith("PacerHttp."),
          (error) => Effect.fail(PacerReview.failure(error)),
        ),
      )

    return Service.of({
      list: Effect.fn("PacerHeld.list")(function* () {
        const answer = yield* http.get(PATH, WireList, { failover: true }).pipe(Effect.mapError(PacerReview.failure))
        return listOf(answer.body, PacerReview.skewOf(answer.offset))
      }),
      // A write's answer comes without its offset: its times are by CPP's clock, until the list is read again.
      hold: Effect.fn("PacerHeld.hold")(function* (on, command) {
        return listOf(yield* write("PUT", PATH, { on }, WireList, command), 0)
      }),
      send: Effect.fn("PacerHeld.send")(function* (command) {
        return sentOf(yield* write("POST", `${PATH}/send`, {}, WireSent, command))
      }),
    })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [PacerHttp.node] })

/**
 * Whether what is held changed since the last time it was asked, for the connection to tell by: CPP's `reviews` notice
 * comes with every change of a board. A CPP without it, or a key whose person may not hold, is asked no more until
 * `again`. `get` is the connection's.
 */
export function watch<R>(
  get: (path: string, schema: typeof WireList) => Effect.Effect<typeof WireList.Type, PacerHttp.Error, R>,
) {
  let off = false
  let last: string | undefined
  return {
    /** Whether it is asked no more. */
    off: () => off,
    again: () => void (off = false),
    changed: Effect.gen(function* () {
      if (off) return false
      const list = yield* get(PATH, WireList).pipe(
        Effect.catchIf(
          (error) =>
            error._tag === "PacerHttp.Refused" ||
            error._tag === "PacerHttp.NoPacer" ||
            error._tag === "PacerHttp.NotFound",
          () => Effect.sync(() => void (off = true)),
        ),
      )
      if (!list) return false
      const now = JSON.stringify([list.on, list.items.map((item) => [item.task.id, item.held])])
      const changed = now !== last
      last = now
      return changed
    }),
  }
}

const refused = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.Struct({ message: Schema.String }) })),
)

/** CPP's refusal in its own words, which are written for a person. */
function refusal(answer: { readonly status: number; readonly body: string }) {
  const said = refused(answer.body)
  const reason = said._tag === "Some" ? PacerReview.sentence(said.value.error.message) : undefined
  if (answer.status >= 500 || reason === undefined)
    return new PacerReview.Unavailable({ reason: reason ?? `CLIProxyPacer answered ${answer.status}.` })
  return new PacerReview.Refused({ reason })
}

function sentOf(wire: typeof WireSent.Type): Pacer.ReviewHeldSent {
  return {
    sent: PacerReview.count(wire.sent),
    chats: PacerReview.count(wire.chats),
    left: wire.left.map(({ task, title, why }) => ({ task, title, why })),
  }
}

function listOf(wire: typeof WireList.Type, skew: number): Pacer.ReviewHeld {
  return {
    on: wire.on,
    count: PacerReview.count(wire.count),
    items: wire.items.map((item) => ({
      ...PacerReview.entryOf(item, skew),
      project: { id: item.project.identity ?? item.project.id, name: item.project.name },
      ...(item.kinds
        ? { kinds: Object.fromEntries(Object.entries(item.kinds).map(([kind, n]) => [kind, PacerReview.count(n)])) }
        : {}),
      held: {
        ...PacerReview.heldEndOf(item.held, skew),
        passed: PacerReview.count(item.held.passed),
        denied: PacerReview.count(item.held.denied),
        dismissed: PacerReview.count(item.held.dismissed),
      },
    })),
    ...(wire.sent ? { sent: sentOf(wire.sent) } : {}),
  }
}
