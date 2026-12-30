export * as StatementWaits from "./statement-waits.js"

import { EventLoop } from "@opencode/ai/openforge"
import { Context, Effect, Fiber, Option } from "effect"
import { StepReads } from "./step-reads.js"

// openforge (task rtnfxfdc42c5): how long the database holds up a message that waits, and which statement does. On a
// thread of its own the store runs one statement after the other, so one of the message's own waits for whatever was
// sent before it, another chat's too; on the main thread a statement holds up everything. What a statement took is
// measured where it runs: a main thread busy with something else isn't the database's doing.

/** Statements shorter than this aren't told of: telling would cost more than they do. */
export const COUNTED_MS = 1

export interface Statement {
  /** Its text as it was prepared: none when nothing it ran was slow. */
  readonly sql?: string
  /** How long it held the message up, in milliseconds. */
  readonly took: number
  /** The chat it was for, where that is known. */
  readonly chat?: string
}

/** A message that waits, and what the database cost it since that was last taken (`take`). */
export interface Watch {
  readonly chat: string
  readonly message: string
  /** The chat's turn works on it: what the turn asks for is its own too, not only what its request does. */
  handed: boolean
  asking: number
  since: number
  ms: number
  longest?: Statement
}

const watches = new Set<Watch>()

/**
 * The latest slow statements, for a message that was on its way meanwhile: on the main thread they held it up, and on
 * the store's own too, since a request about a chat reads the chat's row before anything else.
 */
const recent: Array<Statement & { readonly ended: number }> = []
const MOST_RECENT = 32

/** Watches a message that came in at `now` and was sent at `sent`, both Unix ms. */
export const watch = (chat: string, message: string, sent: number, now: number): Watch => {
  const made: Watch = { chat, message, handed: false, asking: 0, since: performance.now(), ms: 0 }
  for (const { ended, ...statement } of recent) {
    const took = Math.min(statement.took, ended - sent, now - sent)
    if (took > 0) add(made, { ...statement, took })
  }
  watches.add(made)
  return made
}

export const unwatch = (watch: Watch) => void watches.delete(watch)

/** What the database cost the message since this was last asked. */
export const take = (watch: Watch) => {
  const waited = { ms: watch.ms, longest: watch.longest }
  watch.ms = 0
  watch.longest = undefined
  watch.since = performance.now()
  return waited
}

const add = (watch: Watch, statement: Statement) => {
  watch.ms += statement.took
  if (statement.sql && statement.took > (watch.longest?.took ?? 0)) watch.longest = statement
}

/** Whose work a statement is: the turn or the request its fiber runs in. */
export type Asker = StepReads.Interface | undefined

export const asker = (): Asker => {
  const fiber = Fiber.getCurrent()
  return fiber && Option.getOrUndefined(Context.getOption(fiber.context, StepReads.Service))
}

const isOwn = (watch: Watch, asker: Asker) =>
  asker?.turn
    ? watch.handed && asker.turn.sessionID === watch.chat
    : asker?.request?.names.includes(watch.message) === true

/** Runs what asks the store's own thread for something: until its end the messages it is for wait for that thread. */
export const asking = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
  if (watches.size === 0) return effect
  return Effect.suspend(() => {
    const by = asker()
    const own = [...watches].filter((watch) => isOwn(watch, by))
    if (own.length === 0) return effect
    const now = performance.now()
    for (const watch of own) if (watch.asking++ === 0) watch.since = now
    return Effect.ensuring(
      effect,
      Effect.sync(() => {
        for (const watch of own) watch.asking--
      }),
    )
  })
}

/** Tells that a statement ended, `took` ms after it began: on the main thread, where it held up all, or the store's. */
export const ran = (sql: string | undefined, took: number, by: Asker, main: boolean) => {
  const chat = by?.turn?.sessionID ?? by?.request?.names[0]
  const statement = { ...(sql === undefined ? {} : { sql }), ...(chat === undefined ? {} : { chat }) }
  if (took >= EventLoop.SLICE_MS) {
    recent.push({ ...statement, took, ended: Date.now() })
    if (recent.length > MOST_RECENT) recent.shift()
  }
  if (watches.size === 0) return
  const now = performance.now()
  for (const watch of watches)
    if (main || watch.asking > 0) add(watch, { ...statement, took: Math.min(took, now - watch.since) })
}
