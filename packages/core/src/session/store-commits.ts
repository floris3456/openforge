export * as SessionStoreCommits from "./store-commits.js"

import { and, eq, isNull, ne, or, sql } from "drizzle-orm"
import { Effect } from "effect"
import { PendingRequestTable, SessionRestTable } from "../continuity/sql.js"
import type { Database } from "../database/database.js"
import { StoredCommit } from "../event/stored-commit.js"
import { SessionDoorbell } from "./doorbell.js"
import type { SessionMessage } from "./message.js"
import type { SessionSchema } from "./schema.js"
import { SessionTable } from "./sql.js"

// openforge (task evak8bv5tsq2): the commit hooks of a turn's own events that only write the store, as named steps:
// the execution claim, its release, the doorbell and the records a restart would have continued from. SessionStore and
// SessionContinuity run the same bodies. Also the check a generated title is published on: the title it replaces.

type Db = Database.Interface["db"]

// The null guard makes re-claiming a still-claimed Session a zero-row no-op (a resumed turn re-claims through the same
// started hook). Claim bookkeeping never counts as user activity: time_updated is pinned so session ordering only
// moves on real changes.
export const claimBody = (db: Db, sessionID: SessionSchema.ID) =>
  db
    .update(SessionTable)
    .set({ time_suspended: Date.now(), time_updated: sql`${SessionTable.time_updated}` })
    .where(and(eq(SessionTable.id, sessionID), isNull(SessionTable.time_suspended)))
    .run()
    .pipe(Effect.orDie, Effect.asVoid)

export const releaseBody = (db: Db, sessionID: SessionSchema.ID) =>
  db
    .update(SessionTable)
    .set({ time_suspended: null, resume_attempts: 0, time_updated: sql`${SessionTable.time_updated}` })
    .where(eq(SessionTable.id, sessionID))
    .run()
    .pipe(Effect.orDie, Effect.asVoid)

export const clearBody = (db: Db, sessionID: SessionSchema.ID) =>
  Effect.all(
    [
      db.delete(SessionRestTable).where(eq(SessionRestTable.session_id, sessionID)).run(),
      // An open question outlives the turn that asked it.
      db
        .delete(PendingRequestTable)
        .where(and(eq(PendingRequestTable.session_id, sessionID), ne(PendingRequestTable.kind, "question")))
        .run(),
    ],
    { discard: true },
  ).pipe(Effect.orDie)

/** Records where the session rests: `rest` as `SessionContinuity` encodes it. */
export const restBody = (db: Db, sessionID: SessionSchema.ID, rest: unknown) =>
  db
    .insert(SessionRestTable)
    .values({ session_id: sessionID, call_id: "", data: rest })
    .onConflictDoUpdate({
      target: [SessionRestTable.session_id, SessionRestTable.call_id],
      set: { data: rest, time_updated: Date.now() },
    })
    .run()
    .pipe(Effect.orDie, Effect.asVoid)

/** Drops the records of a step that settled, and the requests a call of it that ran again did not ask again. */
export const clearStepBody = (db: Db, sessionID: SessionSchema.ID, messageID: SessionMessage.ID) =>
  Effect.all(
    [
      db
        .delete(SessionRestTable)
        .where(
          and(
            eq(SessionRestTable.session_id, sessionID),
            or(eq(SessionRestTable.call_id, ""), eq(SessionRestTable.message_id, messageID)),
          ),
        )
        .run(),
      db
        .delete(PendingRequestTable)
        .where(
          and(
            eq(PendingRequestTable.session_id, sessionID),
            eq(PendingRequestTable.message_id, messageID),
            ne(PendingRequestTable.kind, "question"),
          ),
        )
        .run(),
    ],
    { discard: true },
  ).pipe(Effect.orDie)

/** The session's title as the transaction sees it; null when the session is gone. */
export const titleOf = (db: Db, sessionID: SessionSchema.ID) =>
  db
    .select({ title: SessionTable.title })
    .from(SessionTable)
    .where(eq(SessionTable.id, sessionID))
    .get()
    .pipe(
      Effect.orDie,
      Effect.map((row) => (row ? (row.title ?? undefined) : null)),
    )

/** Fails when the session's title is no longer `title` (undefined: none yet). */
export const titleIsBody = (db: Db, sessionID: SessionSchema.ID, title: string | undefined) =>
  titleOf(db, sessionID).pipe(
    Effect.flatMap((current) =>
      current === title ? Effect.void : Effect.die(new Error(`the title of ${sessionID} changed`)),
    ),
  )

export const claim = StoredCommit.define("session.claim", claimBody)
export const release = StoredCommit.define("session.release", releaseBody)
export const silence = StoredCommit.define("session.doorbell.silence", SessionDoorbell.silenceBody)
export const clear = StoredCommit.define("session.continuity.clear", clearBody)
export const rest = StoredCommit.define("session.continuity.rest", restBody)
export const clearStep = StoredCommit.define("session.continuity.clearStep", clearStepBody)
export const titleIs = StoredCommit.define("session.title.is", titleIsBody)

const ring = StoredCommit.define("session.doorbell.ring", SessionDoorbell.ringBody)

/**
 * A start's claim, which takes the doorbell (`SessionExecution`). An unforced one that finds it quiet fails, and the
 * event runs where that can be told from a failure.
 */
export const claimAndTake = StoredCommit.define(
  "session.claimAndTake",
  (db: Db, sessionID: SessionSchema.ID, time: number, force: boolean) =>
    SessionDoorbell.claimAndTake(db, sessionID, time).pipe(
      Effect.flatMap((taken) => {
        if (taken) return Effect.void
        return force ? claimBody(db, sessionID) : Effect.die(new Error(`the doorbell of ${sessionID} is quiet`))
      }),
    ),
)

/**
 * The hook of an event that brings the session work: rings its doorbell in the event's own commit. Who publishes it
 * notes the ring afterwards, however it ended (`SessionDoorbell.note`), since the event may run on the store's thread.
 */
export const ringing = (db: Db, sessionID: SessionSchema.ID) =>
  StoredCommit.make([ring(sessionID)], () => SessionDoorbell.ring(db, sessionID))
