export * as SessionThinkingRoute from "./thinking-route.js"

import type { Model } from "@opencode/schema/model"
import type { SessionMessage } from "@opencode/schema/session-message"
import { isRecord } from "@opencode/util/record"
import { SessionTurn } from "@opencode/util/session-turn"
import { Effect } from "effect"
import { KV } from "../kv.js"
import type { SessionSchema } from "./schema.js"

// A route's thinking is late when it comes after the fact: as summaries of thinking already done, in pieces or whole at
// its end, or as no more than its count. Nothing of a step then shows while the model thinks its first thoughts. No
// provider says so of its routes, so the service goes by what it saw of the route's last steps, kept over a restart.

const key = (model: Model.Ref) => `session:thinking-late:${model.providerID}/${model.id}`

/** The fewest reasoning tokens that say anything about their route. */
const ENOUGH_TOKENS = 100
/** What comes this soon after a reasoning opened came with its opening. */
export const TOGETHER_MS = 20
/** Text of this length with the opening was written before it: thinking shown as it is written opens with a few letters. */
const PIECE = 100
/** Fewer tokens than this a millisecond of an open reasoning may have been thought in it; no model writes as many. */
const WRITTEN_PER_MS = 0.5

/** By the model's variant: whether its thinking is late. */
type Variants = Readonly<Record<string, boolean>>
// What the process knows of each store's models, for every folder's runner: a model's entry is read once, and a step
// takes no statement for it.
const stores = new WeakMap<KV.Interface, Map<string, Variants>>()

export const make = Effect.gen(function* () {
  const kv = yield* KV.Service
  const known = stores.get(kv) ?? new Map<string, Variants>()
  stores.set(kv, known)
  const read = Effect.fnUntraced(function* (model: Model.Ref) {
    const held = known.get(key(model))
    if (held) return held
    const value = yield* kv.get(key(model))
    // Another step may have learned meanwhile: that is newer.
    const variants = known.get(key(model)) ?? (isRecord(value) ? (value as Variants) : {})
    known.set(key(model), variants)
    return variants
  })
  return {
    /**
     * Whether `model`'s thinking is late; undefined while no step has told. A variant without a step yet goes by the
     * model's others.
     */
    late: Effect.fn("SessionThinkingRoute.late")(function* (model: Model.Ref) {
      const variants = yield* read(model)
      const own = variants[model.variant ?? "default"]
      if (own !== undefined) return own
      const others = Object.values(variants)
      return others.length === 0 ? undefined : others.includes(true)
    }),
    /** Takes from a step's reasoning tokens, and how its first reasoning came, what they say of `model`. */
    learn: Effect.fn("SessionThinkingRoute.learn")(function* (
      model: Model.Ref,
      tokens: number,
      came: Came | undefined,
    ) {
      const variants = yield* read(model)
      const variant = model.variant ?? "default"
      // A route's first step that didn't think at all: the next isn't taken to think unseen.
      const late = judge(tokens, came) ?? (variants[variant] === undefined && tokens === 0 ? false : undefined)
      if (late === undefined || variants[variant] === late) return
      const next = { ...variants, [variant]: late }
      known.set(key(model), next)
      yield* kv.set(key(model), next)
    }),
  }
})

/** How a step's first reasoning came (Unix ms). */
export interface Came {
  readonly opened: number
  /** Characters that came with its opening. */
  readonly opening: number
  readonly ended: number
}

/** Whether the first reasoning was thought before it opened; undefined when it doesn't tell. */
export function judge(tokens: number, came: Came | undefined): boolean | undefined {
  if (tokens < ENOUGH_TOKENS) return undefined
  if (!came || came.opening >= PIECE || SessionTurn.burst(tokens, came.ended - came.opened)) return true
  // Its text may still have come in one piece at its end, as a summary of what was thought since the opening does.
  return tokens < WRITTEN_PER_MS * (came.ended - came.opened) ? false : undefined
}

/** On a route nothing is known of, a reasoning open for less than this part of the wait before it only arrived then. */
const ARRIVING = 0.1

/**
 * Whether a reasoning began before it opened: on a late route always, on any other when it came whole or with a piece
 * already written. `reached`: when the request reached the model.
 */
export function already(late: boolean | undefined, came: Came, reached: number) {
  if (late || came.opening >= PIECE) return true
  const open = came.ended - came.opened
  return open <= TOGETHER_MS || (late === undefined && open < ARRIVING * (came.opened - reached))
}

const steps = new Map<string, { readonly assistantMessageID: SessionMessage.ID; readonly since: number }>()

/** The step of the chat that thinks now, with nothing to show and so without a message: a screen that connects then reads it here. */
export const live = (sessionID: SessionSchema.ID) => steps.get(sessionID)

export function begin(sessionID: SessionSchema.ID, assistantMessageID: SessionMessage.ID, since: number) {
  steps.set(sessionID, { assistantMessageID, since })
}

/** Ends it; whether it was still going. */
export function end(sessionID: SessionSchema.ID, assistantMessageID: SessionMessage.ID) {
  if (steps.get(sessionID)?.assistantMessageID !== assistantMessageID) return false
  return steps.delete(sessionID)
}
