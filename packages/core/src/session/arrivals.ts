export * as SessionArrivals from "./arrivals.js"

import { and, eq } from "drizzle-orm"
import { Context, Effect, Layer, Option, Queue, Stream } from "effect"
import { SessionArrival } from "@opencode/schema/session-arrival"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Bus } from "../bus.js"
import { Database } from "../database/database.js"
import { Flag } from "../flag.js"
import { Job } from "../job.js"
import { PacerNewsWaking } from "../pacer/news-waking.js"
import { SessionEvent } from "./event.js"
import type { SessionSchema } from "./schema.js"
import { SessionInboxTable } from "./sql.js"
import { SessionStore } from "./store.js"

// openforge: messages reach busy agents (workspace spec `docs/specs/messages-reach-busy-agents.md`). A chat takes its
// messages between steps, so a step that waits in a foreground call kept them waiting too. While such a call waits, it
// watches its chat's inbox here: a message that counts moves the chat's waiting calls to the background with the move
// the time limit and the person's key make (`Job.backgroundAll`). `Job` holds its registry while it moves them, and a
// job settles in the same registry, so a call that ended first isn't moved and a moved one reports its end later.
//
// A call to a subagent always does so, and for board news that would wake the chat too (workspace task 8akz9ekpk2a9): the
// lead of a team must hear at once, whatever it waits for. Commands and scripts do so only with the flag
// `message_moves`, and for messages alone.

export interface Interface {
  /**
   * Runs a foreground call's wait for its job of `type`; what counts for the chat, waiting already or new, moves it. A
   * type other than a subagent's waits undisturbed while `message_moves` is off.
   */
  readonly during: <A, E, R>(
    sessionID: SessionSchema.ID,
    type: string,
    wait: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>
  /**
   * What the sender of a message to a working chat is told: that the chat is in calls that can't move, once they have
   * outlasted the grace a call gets; undefined when it reads the message by then.
   */
  readonly holding: (sessionID: SessionSchema.ID) => Effect.Effect<string | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionArrivals") {}

/** The type of the job a call to a subagent waits for (`SubagentJob`). */
const SUBAGENT = "subagent"

/** What needs the owner's yes, everything but a call to a subagent: the flag of the Location the call runs in. */
const enabled = Effect.gen(function* () {
  const flags = yield* Effect.serviceOption(Flag.Service)
  return Option.isSome(flags) && (yield* flags.value.enabled("message_moves"))
})

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const db = (yield* Database.Service).db
    const jobs = yield* Job.Service
    const store = yield* SessionStore.Service
    const news = yield* PacerNewsWaking.Service

    const waiting = (sessionID: SessionSchema.ID, counting: typeof counts) =>
      db
        .select({ type: SessionInboxTable.type, payload: SessionInboxTable.payload })
        .from(SessionInboxTable)
        .where(and(eq(SessionInboxTable.session_id, sessionID), eq(SessionInboxTable.delivery, "steer")))
        .all()
        .pipe(
          Effect.orDie,
          Effect.map((rows) =>
            rows.some((row) => counting(row.type, "metadata" in row.payload ? row.payload.metadata : undefined)),
          ),
        )

    /** Whether something waits that moves the chat's calls to subagents. */
    const heard = (sessionID: SessionSchema.ID) =>
      Effect.flatMap(news.has(sessionID), (marked) =>
        marked
          ? Effect.succeed(true)
          : waiting(sessionID, (type, metadata) => counts(type, metadata) || isNews(metadata)),
      )

    /** Moves the chat's calls of `type`, or all of them without one, once `found` says that something waits. */
    const watch = Effect.fnUntraced(function* (
      sessionID: SessionSchema.ID,
      found: Effect.Effect<boolean>,
      type?: string,
    ) {
      const changed = yield* Queue.sliding<void>(1)
      // Listening before what waits is read, so what comes in between is seen by one or the other.
      yield* news.marked.pipe(
        Stream.filter((marked) => marked === sessionID),
        Stream.runForEach(() => Queue.offer(changed, undefined)),
        Effect.forkScoped({ startImmediately: true }),
      )
      for (const event of [SessionEvent.InboxEnqueued, SessionEvent.InboxDeliveryChanged])
        yield* bus.subscribe(event).pipe(
          Stream.filter((event) => event.data.sessionID === sessionID),
          Stream.runForEach(() => Queue.offer(changed, undefined)),
          Effect.forkScoped({ startImmediately: true }),
        )
      while (true) {
        if (!(yield* found)) {
          yield* Queue.take(changed)
          continue
        }
        yield* Effect.sleep(SessionArrival.GRACE)
        // Taken back or put in the queue meanwhile: nothing to move for.
        if (!(yield* found)) continue
        // The first moved call ends its wait, and with it this watch: the others are moved to the end all the same.
        yield* jobs
          .backgroundAll({ sessionID, reason: "message", ...(type ? { type } : {}) })
          .pipe(Effect.uninterruptible)
        return yield* Effect.never
      }
    }, Effect.scoped)

    const staying = (sessionID: SessionSchema.ID) =>
      store.messages({ sessionID, order: "desc", limit: 5 }).pipe(
        Effect.map((messages) => {
          const latest = messages.find((message) => message.type === "assistant")
          if (!latest || latest.time.completed !== undefined) return []
          return latest.content.flatMap((part) => (part.type === "tool" && SessionArrival.stays(part) ? [part] : []))
        }),
        Effect.orElseSucceed(() => []),
      )

    return Service.of({
      during: (sessionID, type, wait) =>
        type === SUBAGENT
          ? Effect.raceFirst(wait, watch(sessionID, heard(sessionID), SUBAGENT))
          : Effect.flatMap(enabled, (on) =>
              on ? Effect.raceFirst(wait, watch(sessionID, waiting(sessionID, counts))) : wait,
            ),
      holding: Effect.fn("SessionArrivals.holding")(function* (sessionID) {
        if (!(yield* enabled)) return undefined
        const before = new Set((yield* staying(sessionID)).map((call) => call.id))
        if (before.size === 0) return undefined
        yield* Effect.sleep(SessionArrival.GRACE)
        const after = (yield* staying(sessionID)).filter((call) => before.has(call.id))
        return after.length === 0 ? undefined : SessionArrival.busy(after.map((call) => call.name))
      }),
    })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [Bus.node, Database.node, Job.node, PacerNewsWaking.node, SessionStore.node],
})

/**
 * Whether a message moves the chat's calls: the person's or its lead's, a worker's report meant for it, and the
 * person's answer to a question left open. An automation's prompt, a worker's silent line and every other note don't.
 */
export function counts(type: string, metadata: Readonly<Record<string, unknown>> | undefined) {
  if (type === "user") return metadata?.automation === undefined
  if (type !== "synthetic") return false
  // A report without a header where headers are used wakes only a chat with nothing else to do (`SubagentReply`).
  if (metadata?.source === "subagent") return metadata.silent !== true && metadata.reply !== "none"
  return metadata?.source === "question" && metadata.state !== "withdrawn"
}

/** Board news CPP gave to wake the chat, which had begun to work by then. */
const isNews = (metadata: Readonly<Record<string, unknown>> | undefined) => metadata?.source === PacerNewsWaking.SOURCE

/** What a moved command's or script's own answer tells the agent, before which work it is. */
export const MOVED = "A message for you arrived while it ran; it follows."
/** The same of a moved call to a subagent. News is checked again when it is told, and left out when it holds no more. */
export const HEARD = "Something for you arrived while it ran: it follows, unless it no longer holds."
