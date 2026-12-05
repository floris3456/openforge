export * as SubagentQuiet from "./subagent-quiet.js"

import { and, eq, isNotNull, min, sql } from "drizzle-orm"
import { Clock, Effect, FiberMap } from "effect"
import type { Database } from "../../database/database.js"
import type { Job } from "../../job.js"
import { SessionBackground } from "../background.js"
import { SessionInbox } from "../inbox.js"
import { SessionMessage } from "../message.js"
import type { SessionSchema } from "../schema.js"
import { SessionInboxTable } from "../sql.js"
import type { SessionStore } from "../store.js"
import { SubagentNote } from "./subagent-note.js"

// openforge (workspace spec `docs/specs/nested-agents.md`, section 3.1): quiet notes wait for their chat's next turn,
// but not forever. Those a chat leaves unread for its agent's `subagents.digest` minutes wake it once, all together: the
// clock starts at the oldest unread note, or at the end of the turn that left it unread, and a new note doesn't restart
// it. A subagent whose last report said it still worked, and whose last work then ends without waking it, is woken once
// so that its parent hears its finish.

const MINUTE = 60_000

export type Deps = {
  readonly db: Database.Interface["db"]
  readonly store: Pick<SessionStore.Interface, "get">
  readonly jobs: Pick<Job.Interface, "runningBackground" | "get">
  readonly inbox: Pick<SessionInbox.Interface, "admit">
  readonly wake: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  /** Whether the chat runs now, its settlement included. */
  readonly active: (sessionID: SessionSchema.ID) => Effect.Effect<boolean>
  readonly draining: Effect.Effect<ReadonlySet<SessionSchema.ID>>
  /** The chat's agent's `subagents.digest`, in minutes. */
  readonly minutes: (sessionID: SessionSchema.ID) => Effect.Effect<number>
}

export const make = Effect.fnUntraced(function* (deps: Deps) {
  const timers = yield* FiberMap.make<SessionSchema.ID>()
  // The chats that may hold quiet notes: those the restart's sweep found, and each stored one since. Once the sweep has
  // run, the end of another chat's busy period reads nothing; until then each end reads. A chat leaves the set before
  // its read, so that a note stored meanwhile (`stored`, after it is written) puts it back.
  const held = new Set<SessionSchema.ID>()
  let swept = false

  /** When the clock runs out: an idle chat with notes still waiting gets the digest's line, then is woken. */
  const fire = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, minutes: number) {
    if ((yield* oldest(deps.db, sessionID)) === undefined) return
    held.add(sessionID)
    if (minutes > 0) yield* digest(deps.inbox, sessionID, minutes)
    yield* deps.wake(sessionID)
  })

  const arm = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, from: number, replace: boolean) {
    if (!replace && (yield* FiberMap.has(timers, sessionID))) return
    const minutes = yield* deps.minutes(sessionID)
    const wait = from + minutes * MINUTE - (yield* Clock.currentTimeMillis)
    if (wait <= 0) {
      yield* FiberMap.remove(timers, sessionID)
      return yield* fire(sessionID, minutes)
    }
    yield* FiberMap.run(
      timers,
      sessionID,
      Effect.sleep(wait).pipe(
        Effect.andThen(deps.active(sessionID)),
        // A turn that runs now takes them in; its end starts the clock of what it leaves.
        Effect.flatMap((active) => (active ? Effect.void : fire(sessionID, minutes))),
      ),
    )
  })

  /** A subagent owed its finish: idle, nothing of its own running, and its last report said it still worked. */
  const owed = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
    const session = yield* deps.store.get(sessionID)
    if (!session?.parentID || session.revert) return
    if (yield* deps.active(sessionID)) return
    if ((yield* SessionBackground.outstanding(deps.jobs, deps.store, sessionID, yield* deps.draining)).length > 0) return
    if ((yield* SubagentNote.lastReport(deps.db, session.parentID, sessionID)) !== "running") return
    yield* deps.wake(sessionID)
  })

  return {
    /** A quiet note reached `sessionID`: an idle chat's clock starts now, unless one runs. */
    noted: (sessionID: SessionSchema.ID) =>
      Effect.gen(function* () {
        if (!(yield* deps.active(sessionID))) yield* arm(sessionID, yield* Clock.currentTimeMillis, false)
        yield* owed(sessionID)
      }),
    /** A quiet note is stored in `sessionID`'s inbox, whether or not the chat is told (`noted`). */
    stored: (sessionID: SessionSchema.ID) => {
      held.add(sessionID)
    },
    /** `sessionID`'s busy period ended: what it left unread starts a new clock, and with none the clock stops. */
    ended: (sessionID: SessionSchema.ID) =>
      Effect.gen(function* () {
        if (swept && !held.has(sessionID)) return yield* FiberMap.remove(timers, sessionID)
        held.delete(sessionID)
        if ((yield* oldest(deps.db, sessionID)) === undefined) return yield* FiberMap.remove(timers, sessionID)
        held.add(sessionID)
        yield* arm(sessionID, yield* Clock.currentTimeMillis, true)
      }),
    /**
     * The restart's last act: every idle chat with notes waiting gets its clock from its oldest note, and each chat
     * `notified` without a wake (a lost job's notice, a child's quiet note) that is owed its finish is woken.
     */
    sweep: (notified: ReadonlyArray<SessionSchema.ID> = []) =>
      Effect.gen(function* () {
        const waiting = yield* deps.db
          .select({ sessionID: SessionInboxTable.session_id, at: min(SessionInboxTable.time_created) })
          .from(SessionInboxTable)
          .where(quiet)
          .groupBy(SessionInboxTable.session_id)
          .all()
          .pipe(Effect.orDie)
        waiting.forEach((row) => held.add(row.sessionID))
        swept = true
        yield* Effect.forEach(
          waiting,
          (row) =>
            deps
              .active(row.sessionID)
              .pipe(Effect.flatMap((active) => (active ? Effect.void : arm(row.sessionID, row.at ?? 0, false)))),
          { discard: true },
        )
        yield* Effect.forEach(new Set(notified), owed, { discard: true })
      }),
  }
})

const quiet = and(
  eq(SessionInboxTable.type, "synthetic"),
  isNotNull(sql`json_extract(${SessionInboxTable.payload}, '$.metadata.quiet')`),
)

/** When the oldest quiet note still waiting in the chat's inbox arrived. */
const oldest = Effect.fnUntraced(function* (db: Database.Interface["db"], sessionID: SessionSchema.ID) {
  const row = yield* db
    .select({ at: min(SessionInboxTable.time_created) })
    .from(SessionInboxTable)
    .where(and(eq(SessionInboxTable.session_id, sessionID), quiet))
    .get()
    .pipe(Effect.orDie)
  return row?.at ?? undefined
})

/** The digest's line: the turn it wakes reads that its notes waited, and that none asks for it. */
const digest = (inbox: Pick<SessionInbox.Interface, "admit">, sessionID: SessionSchema.ID, minutes: number) =>
  inbox
    .admit({
      id: SessionMessage.ID.create(),
      sessionID,
      item: {
        type: "synthetic",
        payload: SessionInbox.SyntheticPayload.make({
          text: `they waited ${minutes} minutes; none asks for you`,
          metadata: { source: "digest", quiet: "digest", quietLine: true, minutes },
        }),
        delivery: "steer",
      },
    })
    .pipe(Effect.ignore)
