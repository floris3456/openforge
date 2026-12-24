export * as SessionArrivals from "./arrivals.js"

import { and, eq } from "drizzle-orm"
import { Clock, Context, Effect, Layer, Queue, Stream } from "effect"
import { SessionArrival } from "@opencode/schema/session-arrival"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Bus } from "../bus.js"
import { Database } from "../database/database.js"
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
// Board news that would wake the chat does the same for its calls to subagents alone (workspace task 8akz9ekpk2a9): the
// lead of a team must hear it at once, while a command goes on waiting for it.

export interface Interface {
  /** Runs a foreground call's wait for its job of `type`; what counts for the chat, waiting already or new, moves it. */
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

/** Something that waits for the chat: what it makes of its calls, and when it came if that is known. */
type Waiting = { readonly id: string; readonly by: NonNullable<Job.Info["movedBy"]>; readonly came?: number }

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const db = (yield* Database.Service).db
    const jobs = yield* Job.Service
    const store = yield* SessionStore.Service
    const news = yield* PacerNewsWaking.Service

    /** What waits for the chat that moves its call of `type`. */
    const waiting = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, type: string) {
      const rows = yield* db
        .select({
          id: SessionInboxTable.id,
          type: SessionInboxTable.type,
          payload: SessionInboxTable.payload,
          came: SessionInboxTable.time_created,
        })
        .from(SessionInboxTable)
        .where(and(eq(SessionInboxTable.session_id, sessionID), eq(SessionInboxTable.delivery, "steer")))
        .all()
        .pipe(Effect.orDie)
      const marked = type === SUBAGENT && (yield* news.has(sessionID))
      return [
        ...rows.flatMap((row): Waiting[] => {
          const metadata = "metadata" in row.payload ? row.payload.metadata : undefined
          if (counts(row.type, metadata)) return [{ id: row.id, by: "message", came: row.came }]
          return type === SUBAGENT && isNews(metadata) ? [{ id: row.id, by: "news", came: row.came }] : []
        }),
        ...(marked ? [{ id: "news", by: "news" } satisfies Waiting] : []),
      ]
    })

    /** Moves the chat's calls once something has waited for the grace beside this one, of `type`. */
    const watch = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, type: string) {
      const began = yield* Clock.currentTimeMillis
      // Nothing moves a call before its grace is over, so one that ends within it, as most do, is never watched.
      yield* Effect.sleep(SessionArrival.GRACE)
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
      // Since when each of what waits has: what was there at the first look since it came or the call began, the rest
      // since it was seen, as a queued message that is sent on now came long ago.
      let since: ReadonlyMap<string, number> | undefined
      while (true) {
        const found = yield* waiting(sessionID, type)
        const now = yield* Clock.currentTimeMillis
        const known: ReadonlyMap<string, number> = new Map(
          found.map((item) => [
            item.id,
            since ? (since.get(item.id) ?? now) : Math.min(now, Math.max(began, item.came ?? began)),
          ]),
        )
        since = known
        const left = (item: Waiting) => known.get(item.id)! + SessionArrival.GRACE - now
        const due = found.filter((item) => left(item) <= 0)
        if (due.length > 0) {
          const by = due.some((item) => item.by === "message") ? "message" : "news"
          // The first moved call ends its wait, and with it this watch: the others are moved to the end all the same.
          yield* jobs
            .backgroundAll({ sessionID, reason: by, ...(by === "news" ? { type: SUBAGENT } : {}) })
            .pipe(Effect.uninterruptible)
          return yield* Effect.never
        }
        yield* found.length === 0
          ? Queue.take(changed)
          : Effect.raceFirst(Effect.sleep(Math.min(...found.map(left))), Queue.take(changed))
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
      during: (sessionID, type, wait) => Effect.raceFirst(wait, watch(sessionID, type)),
      holding: Effect.fn("SessionArrivals.holding")(function* (sessionID) {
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

/** What a moved call's own answer tells the agent, before which work it is. */
export const MOVED = {
  message: "A message for you arrived while it ran; it follows.",
  // News is checked again when it is told, and left out when it holds no more.
  news: "News for you arrived while it ran: it follows, unless it no longer holds.",
} as const satisfies Record<NonNullable<Job.Info["movedBy"]>, string>
