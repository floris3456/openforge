export * as PacerReviews from "./reviews.js"

import { Clock, Context, Effect, Layer, Schema } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { KV } from "../kv.js"
import type { PacerEndpoint } from "./endpoint.js"

// Reviews waiting for the owner on CLIProxyPacer (`GET /pacer/v1/reviews`, `reviews` notice on `/pacer/v1/stream`):
// notifies once per newly waiting round (never per item), with a cross-server deterministic key
// (`review/<task>/round-<n>` or `review/<task>`), and clears it once the round leaves the queue.

/** One waiting review from `GET /pacer/v1/reviews`. */
export const Item = Schema.Struct({
  project: Schema.Struct({
    id: Schema.String,
    name: Schema.optional(Schema.NullOr(Schema.String)),
  }),
  task: Schema.Struct({
    id: Schema.String,
    title: Schema.String,
    parent: Schema.optional(Schema.NullOr(Schema.Struct({ id: Schema.String, title: Schema.String }))),
  }),
  round: Schema.optional(Schema.NullOr(Schema.Finite)),
  items: Schema.optional(Schema.Finite),
  waiting: Schema.optional(Schema.Finite),
  /** How many wait of each kind; a server from before says none. */
  kinds: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Finite))),
  first_item: Schema.optional(Schema.NullOr(Schema.Finite)),
  since: Schema.optional(Schema.Finite),
  /** The part of his list it is in; a server from before says none. */
  part: Schema.optional(Schema.NullOr(Schema.String)),
})
export type Item = typeof Item.Type
export const List = Schema.Struct({ items: Schema.Array(Item) })

export interface WaitingRound {
  readonly key: string
  readonly ref: string
  readonly task: string
  readonly title: string
  readonly taskTitle: string
  readonly body: string
  readonly kinds?: Readonly<Record<string, number>>
  readonly round?: number
  readonly item?: number
  readonly time: number
}

export interface Interface {
  /** Updates seen waiting rounds for `endpoint`: notifies new rounds once and settles departed ones. */
  readonly read: (endpoint: PacerEndpoint.Endpoint, items: ReadonlyArray<Item>) => Effect.Effect<void>
  /** Forgets what was seen from `endpoint`: its next list tells nothing. */
  readonly forget: (endpoint: PacerEndpoint.Endpoint) => Effect.Effect<void>
  readonly onWaiting: (deliver: (round: WaitingRound) => Effect.Effect<void>) => Effect.Effect<() => void>
  readonly onSettled: (
    deliver: (keys: ReadonlyArray<string>, time: number) => Effect.Effect<void>,
  ) => Effect.Effect<() => void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/PacerReviews") {}

const SeenSchema = Schema.Array(Schema.String)
const SAFE_PROJECT = /^[^/\s\u0000-\u001F\u007F-\u009F]{1,200}$/

export function keyOf(item: Item): string {
  return item.round != null ? `review/${item.task.id}/round-${item.round}` : `review/${item.task.id}`
}

export function refOf(item: Item): string {
  const rawProject = item.project.name || item.project.id
  const project = rawProject && SAFE_PROJECT.test(rawProject) ? `${rawProject}/` : ""
  const round = item.round != null ? `/round-${item.round}` : ""
  const first = item.first_item != null && item.first_item > 0 ? `/item-${item.first_item}` : ""
  return `review:${project}${item.task.id}${round}${first}`
}

export function bodyOf(item: Item): string {
  const count = item.waiting ?? item.items ?? 0
  if (count <= 0) return item.task.title
  return `${item.task.title} · ${count} ${count === 1 ? "item" : "items"}`
}

export const make = Effect.gen(function* () {
  const kv = yield* KV.Service
  const waitingListeners = new Set<(round: WaitingRound) => Effect.Effect<void>>()
  const settledListeners = new Set<(keys: ReadonlyArray<string>, time: number) => Effect.Effect<void>>()

  return Service.of({
    read: (endpoint, items) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const storeKey = seenKey(endpoint)
        const keptRaw = yield* kv.get(storeKey)
        const kept = Schema.is(SeenSchema)(keptRaw) ? new Set(keptRaw) : undefined

        // Deduplicate by round key within one reading as well.
        const current = new Map<string, Item>()
        for (const item of items) {
          const key = keyOf(item)
          if (!current.has(key)) current.set(key, item)
        }
        yield* kv.set(storeKey, Array.from(current.keys()))
        if (!kept) return

        for (const [key, item] of current) {
          if (kept.has(key)) continue
          const round: WaitingRound = {
            key,
            ref: refOf(item),
            task: item.task.id,
            title: "Review waiting",
            taskTitle: item.task.title,
            body: bodyOf(item),
            ...(item.kinds && { kinds: item.kinds }),
            ...(item.round != null && { round: item.round }),
            ...(item.first_item != null && item.first_item > 0 && { item: item.first_item }),
            time: item.since ?? now,
          }
          for (const deliver of waitingListeners) {
            yield* deliver(round).pipe(
              Effect.ignoreCause({ log: "Warn", message: "PacerReviews waiting listener failed" }),
            )
          }
        }

        const settled = Array.from(kept).filter((key) => !current.has(key))
        if (settled.length > 0) {
          for (const deliver of settledListeners) {
            yield* deliver(settled, now).pipe(
              Effect.ignoreCause({ log: "Warn", message: "PacerReviews settled listener failed" }),
            )
          }
        }
      }),
    forget: (endpoint) => kv.remove(seenKey(endpoint)),
    onWaiting: (deliver) =>
      Effect.sync(() => {
        waitingListeners.add(deliver)
        return () => void waitingListeners.delete(deliver)
      }),
    onSettled: (deliver) =>
      Effect.sync(() => {
        settledListeners.add(deliver)
        return () => void settledListeners.delete(deliver)
      }),
  })
})

// The key's fingerprint, so the kept list is the key's without the key in it.
function seenKey(endpoint: PacerEndpoint.Endpoint) {
  return `pacer.reviews:${endpoint.origin}:${new Bun.CryptoHasher("sha256").update(endpoint.key).digest("hex").slice(0, 16)}`
}

export const layer = Layer.effect(Service, make)

export const node = makeGlobalNode({ service: Service, layer, deps: [KV.node] })
