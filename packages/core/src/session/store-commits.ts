export * as SessionStoreCommits from "./store-commits.js"

import { and, eq, isNull, lte, ne, sql } from "drizzle-orm"
import { Effect } from "effect"
import { PendingRequestTable, SessionRestTable } from "../continuity/sql.js"
import type { Database } from "../database/database.js"
import { StoredCommit } from "../event/stored-commit.js"
import type { SessionSchema } from "./schema.js"
import { SessionInboxTable, SessionTable } from "./sql.js"

// openforge (task evak8bv5tsq2): the commit hooks of a turn's own events that only write the store, as named steps:
// the execution claim, its release and the records a restart would have continued from. SessionStore and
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

/** The session's notes that would wake it at the next start, up to `throughSeq`, wake it no more. */
export const retireWakesBody = (db: Db, sessionID: SessionSchema.ID, throughSeq?: number) =>
  db
    .update(SessionInboxTable)
    .set({ wake_on_restart: false })
    .where(
      and(
        eq(SessionInboxTable.session_id, sessionID),
        eq(SessionInboxTable.wake_on_restart, true),
        throughSeq === undefined ? undefined : lte(SessionInboxTable.enqueued_seq, throughSeq),
      ),
    )
    .run()
    .pipe(Effect.orDie, Effect.asVoid)

// A terminal retires the wakes its execution started with. A later admission may have rung the doorbell during
// settlement and still need a successor.
export const releaseBody = (db: Db, sessionID: SessionSchema.ID, wakeThroughSeq?: number) =>
  (wakeThroughSeq === undefined ? Effect.void : retireWakesBody(db, sessionID, wakeThroughSeq)).pipe(
    Effect.andThen(
      db
        .update(SessionTable)
        .set({ time_suspended: null, resume_attempts: 0, time_updated: sql`${SessionTable.time_updated}` })
        .where(eq(SessionTable.id, sessionID))
        .run()
        .pipe(Effect.orDie),
    ),
    Effect.asVoid,
  )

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
export const clear = StoredCommit.define("session.continuity.clear", clearBody)
export const titleIs = StoredCommit.define("session.title.is", titleIsBody)
