export * as SubagentOwed from "./subagent-owed.js"

import { and, eq, gt, gte, inArray, lt, or, sql } from "drizzle-orm"
import { Effect, Option, Schema, Semaphore } from "effect"
import type { Database } from "../../database/database.js"
import { KVTable } from "../../kv/sql.js"
import { SessionMessage } from "../message.js"
import type { SessionSchema } from "../schema.js"
import { SessionInboxTable, SessionMessageTable } from "../sql.js"

// openforge (workspace task pjr42pjdptww): what a parent still waits to hear of its subagents. A turn its job ran can end
// with nothing for it, as the subagent's own command runs on; whatever starts the subagent's next turn, its parent has
// then had no word yet. The mark lies in the database, so it holds over a restart, from that end to the next report.
// Only the service's own execution writes these marks and notes, so it keeps in memory who has one and looks into the
// database once after a start: a turn of a chat without any makes no statement for them.
// Beside it lies the last reply of the subagent's that its parent got while its run went on (`SubagentReport.sendAhead`),
// so that the run's end doesn't send it again, nor counts as one without a word.

export interface Interface {
  /** Whether `child` ended a turn of its parent's job without a word that reached the parent, and none has since. */
  readonly open: (child: SessionSchema.ID) => Effect.Effect<boolean>
  /** Marks or clears it: a flat write, which a settlement's commit takes with it; `settled` follows that commit. */
  readonly set: (child: SessionSchema.ID, owes: boolean) => Effect.Effect<void>
  /** The commit that `set` was part of went through. */
  readonly settled: (child: SessionSchema.ID, owes: boolean) => void
  /** The last reply of `child`'s that went to its parent while its run went on. */
  readonly ahead: (child: SessionSchema.ID) => Effect.Effect<SessionMessage.ID | undefined>
  /** Marks `reply` as that one, in one transaction with `report`, which records what the parent gets. */
  readonly send: (child: SessionSchema.ID, reply: SessionMessage.ID, report: Effect.Effect<void>) => Effect.Effect<void>
  /** Whether `child` was asked something after its message `reply`. */
  readonly asked: (child: SessionSchema.ID, reply: SessionMessage.ID) => Effect.Effect<boolean>
  /** `parent` was left a silent note of an end it waits for, which carries `NOTE`. */
  readonly noted: (parent: SessionSchema.ID, note: SessionMessage.ID) => void
  /** Such notes `parent` hasn't read and hasn't been woken for: once it is, they are silent no more (`rouse`). */
  readonly unread: (parent: SessionSchema.ID) => Effect.Effect<ReadonlyArray<SessionMessage.ID>>
}

/** The metadata of a note that tells an end the parent waits for, silent until the parent is woken for it. */
export const NOTE = "owed"

const isNote = and(
  eq(SessionInboxTable.type, "synthetic"),
  sql`json_extract(${SessionInboxTable.payload}, ${`$.metadata.${NOTE}`}) = 1`,
)
const isSilent = sql`coalesce(json_extract(${SessionInboxTable.payload}, '$.metadata.silent'), 0) = 1`

const PREFIX = "subagent.owes:"
const key = (child: SessionSchema.ID) => `${PREFIX}${child}`
const AHEAD = "subagent.ahead:"
const under = (prefix: string) => and(gte(KVTable.key, prefix), lt(KVTable.key, `${prefix}\uffff`))
const decodeReply = Schema.decodeUnknownOption(SessionMessage.ID)

export const make = (db: Database.Interface["db"]): Interface => {
  const owing = new Set<string>()
  const sent = new Map<string, SessionMessage.ID>()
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
      .select({ key: KVTable.key, value: KVTable.value })
      .from(KVTable)
      .where(or(under(PREFIX), under(AHEAD)))
      .all()
    const rows = yield* db
      .select({ id: SessionInboxTable.id, parent: SessionInboxTable.session_id })
      .from(SessionInboxTable)
      .where(and(isNote, isSilent))
      .all()
    for (const mark of marks) {
      if (mark.key.startsWith(PREFIX)) owing.add(mark.key)
      else Option.map(decodeReply(mark.value), (reply) => sent.set(mark.key, reply))
    }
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
    ahead: (child) => load.pipe(Effect.map(() => sent.get(`${AHEAD}${child}`))),
    send: (child, reply, report) =>
      db
        .transaction(
          () =>
            db
              .insert(KVTable)
              .values({ key: `${AHEAD}${child}`, value: reply })
              .onConflictDoUpdate({ target: KVTable.key, set: { value: reply } })
              .run()
              .pipe(Effect.andThen(report)),
          { behavior: "immediate" },
        )
        .pipe(Effect.orDie, Effect.andThen(Effect.sync(() => void sent.set(`${AHEAD}${child}`, reply)))),
    asked: (child, reply) =>
      db
        .select({ id: SessionMessageTable.id })
        .from(SessionMessageTable)
        .where(
          and(
            eq(SessionMessageTable.session_id, child),
            eq(SessionMessageTable.type, "user"),
            gt(
              SessionMessageTable.seq,
              db
                .select({ seq: SessionMessageTable.seq })
                .from(SessionMessageTable)
                .where(eq(SessionMessageTable.id, reply)),
            ),
          ),
        )
        .limit(1)
        .get()
        .pipe(
          Effect.orDie,
          Effect.map((row) => row !== undefined),
        ),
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
