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

export const make = Effect.gen(function* () {
  const kv = yield* KV.Service
  /** By the model's variant: whether its thinking is late. */
  const read = (model: Model.Ref) => kv.get(key(model)).pipe(Effect.map((value) => (isRecord(value) ? value : {})))
  return {
    /** Whether `model`'s thinking is late; a variant without a step yet goes by the model's others. */
    late: Effect.fn("SessionThinkingRoute.late")(function* (model: Model.Ref) {
      const variants = yield* read(model)
      return (variants[model.variant ?? "default"] ?? Object.values(variants).includes(true)) === true
    }),
    learn: Effect.fn("SessionThinkingRoute.learn")(function* (model: Model.Ref, late: boolean) {
      const variants = yield* read(model)
      const variant = model.variant ?? "default"
      if (variants[variant] === late) return
      yield* kv.set(key(model), { ...variants, [variant]: late } as KV.Value)
    }),
  }
})

/** How a step's first reasoning came (Unix ms). */
export interface Came {
  readonly opened: number
  /** Characters that came with its opening. */
  readonly opening: number
  /** Its first text. */
  readonly text?: number
  readonly ended: number
}

/** Whether the first reasoning was thought before it opened; undefined when it doesn't tell. */
export function judge(tokens: number, came: Came | undefined): boolean | undefined {
  if (tokens < ENOUGH_TOKENS) return undefined
  if (!came || came.opening >= PIECE || SessionTurn.burst(tokens, came.ended - came.opened)) return true
  // Its text in one piece, some time after the opening: from a summary, or from a short thought.
  if (came.ended - (came.text ?? came.ended) <= TOGETHER_MS) return undefined
  return false
}

/** Whether a reasoning came whole or as a piece already written, whatever its route: it began before it opened. */
export const already = (came: Came) =>
  came.opening >= PIECE || came.ended - (came.text ?? came.ended) <= TOGETHER_MS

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
