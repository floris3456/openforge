export * as SubagentOwed from "./subagent-owed.js"

import { and, eq, gte, inArray, lt, not, sql } from "drizzle-orm"
import { Effect, Semaphore } from "effect"
import type { Database } from "../../database/database.js"
import { KVTable } from "../../kv/sql.js"
import type { SessionMessage } from "../message.js"
import type { SessionSchema } from "../schema.js"
import { SessionInboxTable } from "../sql.js"

// openforge (workspace task pjr42pjdptww): what a parent still waits to hear of its subagents. A turn its job ran can end
// with nothing for it, as the subagent's own command runs on; whatever starts the subagent's next turn, its parent has
// then had no word yet. The mark lies in the database, so it holds over a restart, from that end to the next report.
// Only the service's own execution writes these marks and notes, so it keeps in memory who has one and looks into the
// database once after a start: a turn of a chat without any makes no statement for them.

export interface Interface {
  /** Whether `child` ended a turn of its parent's job without a word that reached the parent, and none has since. */
  readonly open: (child: SessionSchema.ID) => Effect.Effect<boolean>
  /** Marks or clears it: a flat write, which a settlement's commit takes with it; `settled` follows that commit. */
  readonly set: (child: SessionSchema.ID, owes: boolean) => Effect.Effect<void>
  /** The commit that `set` was part of went through. */
  readonly settled: (child: SessionSchema.ID, owes: boolean) => void
  /** `parent` was left a silent note of an end it waits for, which carries `NOTE`. */
  readonly noted: (parent: SessionSchema.ID, note: SessionMessage.ID) => void
  /** Such notes `parent` hasn't read and hasn't been woken for: once it is, they are silent no more (`rouse`). */
  readonly unread: (parent: SessionSchema.ID) => Effect.Effect<ReadonlyArray<SessionMessage.ID>>
}

/**
 * The metadata of a note that tells an end the parent waits for, silent until the parent is woken for it; and of what a
 * restart wakes a chat for (`RestartLost`), never silent.
 */
export const NOTE = "owed"

const isNote = and(
  eq(SessionInboxTable.type, "synthetic"),
  sql`json_extract(${SessionInboxTable.payload}, ${`$.metadata.${NOTE}`}) = 1`,
)
const isSilent = sql`coalesce(json_extract(${SessionInboxTable.payload}, '$.metadata.silent'), 0) = 1`

/** The chats woken for a note they haven't read: after a restart nothing else would wake them again. */
export const woken = (db: Database.Interface["db"]) =>
  db
    .selectDistinct({ id: SessionInboxTable.session_id })
    .from(SessionInboxTable)
    .where(and(isNote, not(isSilent)))
    .all()
    .pipe(
      Effect.orDie,
      Effect.map((rows) => rows.map((row) => row.id)),
    )

const PREFIX = "subagent.owes:"
const key = (child: SessionSchema.ID) => `${PREFIX}${child}`

export const make = (db: Database.Interface["db"]): Interface => {
  const owing = new Set<string>()
  const notes = new Map<SessionSchema.ID, Set<SessionMessage.ID>>()
  const loading = Semaphore.makeUnsafe(1)
  const state = { loaded: false }

  const noted: Interface["noted"] = (parent, note) => {
    notes.set(parent, (notes.get(parent) ?? new Set()).add(note))
  }

  // Every change follows an `open` of the same settlement, so none comes while this reads.
  const read = Effect.gen(function* () {
    if (state.loaded) return
    const marks = yield* db
      .select({ key: KVTable.key })
      .from(KVTable)
      .where(and(gte(KVTable.key, PREFIX), lt(KVTable.key, `${PREFIX}\uffff`)))
      .all()
    const rows = yield* db
      .select({ id: SessionInboxTable.id, parent: SessionInboxTable.session_id })
      .from(SessionInboxTable)
      .where(and(isNote, isSilent))
      .all()
    for (const mark of marks) owing.add(mark.key)
    for (const row of rows) noted(row.parent, row.id)
    state.loaded = true
  }).pipe(Effect.orDie)
  const load = Effect.suspend(() => (state.loaded ? Effect.void : loading.withPermits(1)(read)))

  return {
    open: (child) => load.pipe(Effect.map(() => owing.has(key(child)))),
    set: (child, owes) =>
      (owes
        ? db
            .insert(KVTable)
            .values({ key: key(child), value: true })
            .onConflictDoNothing()
            .run()
        : db
            .delete(KVTable)
            .where(eq(KVTable.key, key(child)))
            .run()
      ).pipe(Effect.orDie, Effect.asVoid),
    settled: (child, owes) => {
      if (owes) owing.add(key(child))
      else owing.delete(key(child))
    },
    noted,
    unread: Effect.fnUntraced(function* (parent) {
      yield* load
      const held = [...(notes.get(parent) ?? [])]
      if (held.length === 0) return []
      const rows = yield* db
        .select({ id: SessionInboxTable.id })
        .from(SessionInboxTable)
        .where(and(eq(SessionInboxTable.session_id, parent), inArray(SessionInboxTable.id, held), isSilent))
        .all()
        .pipe(Effect.orDie)
      const unread = rows.map((row) => row.id)
      // Only what was asked for goes: a note may have come meanwhile.
      const now = notes.get(parent)
      for (const id of held) if (!unread.includes(id)) now?.delete(id)
      if (now?.size === 0) notes.delete(parent)
      return unread
    }),
  }
}
