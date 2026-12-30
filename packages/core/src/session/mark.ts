export * as SessionMark from "./mark.js"

import { and, desc, eq, gt, gte, inArray, lt, lte, sql } from "drizzle-orm"
import { Effect } from "effect"
import type { Database } from "../database/database.js"
import { DatabaseBatch } from "../database/batch.js"
import { PacerNewsWaking } from "../pacer/news-waking.js"
import { GivenInstructions } from "./given-instructions.js"
import { SessionMarkTable } from "./mark.sql.js"
import type { SessionMessage } from "./message.js"
import type { SessionSchema } from "./schema.js"
import { SessionMessageTable } from "./sql.js"

// openforge (workspace task tsyscqmr6h05): what is looked up in a chat between a prompt and its answer, and on the way of
// a step, is found by its mark (`session_mark`), never by looking through the chat's messages: in a chat of 13,000
// notices that took 17 s from the disk, and the one database thread kept every other chat waiting meanwhile.
//
// Messages from before the table have no marks. They are looked through only as far as the model still sees them, so a
// chat's next compaction ends that (`unmarked`).

type Db = Database.Interface["db"]

/** A message with a start block of memory's (`metadata.memory`). */
export const MEMORY = "memory"
/** One with memory's entries for a prompt (`metadata.memoryPrompt`). */
export const MEMORY_PROMPT = "memoryPrompt"
/** An automation's prompt (`metadata.source`). */
export const AUTOMATION = "automation"
/** The list of the chat's open questions (`metadata.openQuestions`). */
export const QUESTIONS = "openQuestions"
/** A step that called `recall`. */
export const RECALL = "recall"
/** The board news of this id. */
export const news = (id: string) => `news:${id}`

type Metadata = Readonly<Record<string, unknown>> | undefined

/** What a synthetic message with this metadata carries. */
export const of = (metadata: Metadata): ReadonlyArray<string> => {
  if (metadata === undefined) return []
  return [
    ...[MEMORY, MEMORY_PROMPT, QUESTIONS].filter((key) => metadata[key] !== undefined && metadata[key] !== null),
    ...(metadata.source === AUTOMATION ? [AUTOMATION] : []),
    ...(metadata.source === PacerNewsWaking.SOURCE && Array.isArray(metadata.ids)
      ? metadata.ids.filter((id): id is string => typeof id === "string").map(news)
      : []),
  ]
}

export interface Marked {
  readonly id: SessionMessage.ID
  readonly sessionID: SessionSchema.ID
  readonly seq: number
  readonly marks: ReadonlyArray<string>
}

/** Writes what each message carries, in the transaction that writes the messages. */
export const write = Effect.fnUntraced(function* (db: Db, messages: ReadonlyArray<Marked>) {
  const rows = messages.flatMap((message) =>
    [...new Set(message.marks)].map((mark) => ({
      message_id: message.id,
      session_id: message.sessionID,
      mark,
      seq: message.seq,
    })),
  )
  for (const batch of DatabaseBatch.insertBatches(SessionMarkTable, rows))
    yield* db.insert(SessionMarkTable).values(batch).onConflictDoNothing().run().pipe(Effect.orDie)
})

/** Marks a message that is stored already. */
export const add = (db: Db, sessionID: SessionSchema.ID, id: SessionMessage.ID, mark: string) =>
  db
    .insert(SessionMarkTable)
    .select(
      db
        .select({
          message_id: SessionMessageTable.id,
          session_id: SessionMessageTable.session_id,
          mark: sql<string>`${mark}`.as("mark"),
          seq: SessionMessageTable.seq,
        })
        .from(SessionMessageTable)
        .where(and(eq(SessionMessageTable.id, id), eq(SessionMessageTable.session_id, sessionID))),
    )
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)

/** Gives a fork the marks of the messages it copied, each under `<prefix><seq>`. */
export const fork = (db: Db, parentID: SessionSchema.ID, sessionID: SessionSchema.ID, prefix: string) =>
  db
    .run(
      sql`insert into ${SessionMarkTable} (message_id, session_id, mark, seq)
        select copy.id, copy.session_id, kept.mark, kept.seq
        from ${SessionMarkTable} as kept
        join ${SessionMessageTable} as copy on copy.id = ${prefix} || kept.seq
        where kept.session_id = ${parentID} and copy.session_id = ${sessionID}`,
    )
    .pipe(Effect.orDie)

export interface Where {
  /** Only after this one. */
  readonly after?: number
  /** Only from this one on. */
  readonly from?: number
  readonly before?: number
}

const within = (seq: typeof SessionMarkTable.seq | typeof SessionMessageTable.seq, where: Where) => [
  where.after === undefined ? undefined : gt(seq, where.after),
  where.from === undefined ? undefined : gte(seq, where.from),
  where.before === undefined ? undefined : lt(seq, where.before),
]

/** The chat's messages that carry one of `marks`, the newest first, at most `limit` when given. */
export const find = Effect.fnUntraced(function* (
  db: Db,
  sessionID: SessionSchema.ID,
  marks: ReadonlyArray<string>,
  where: Where & { readonly limit?: number } = {},
) {
  // One seek for each mark: with all in one statement SQLite would read every row of each to order them.
  const found = yield* Effect.forEach(marks, (mark) =>
    db
      .select({ id: SessionMarkTable.message_id, seq: SessionMarkTable.seq })
      .from(SessionMarkTable)
      .where(
        and(
          eq(SessionMarkTable.session_id, sessionID),
          eq(SessionMarkTable.mark, mark),
          ...within(SessionMarkTable.seq, where),
        ),
      )
      .orderBy(desc(SessionMarkTable.seq))
      .limit(where.limit ?? -1)
      .all()
      .pipe(Effect.orDie),
  )
  return found
    .flat()
    .toSorted((a, b) => b.seq - a.seq)
    .slice(0, where.limit)
})

/** Which of `marks` the chat has. */
export const has = Effect.fnUntraced(function* (db: Db, sessionID: SessionSchema.ID, marks: ReadonlyArray<string>) {
  const found = yield* Effect.forEach(DatabaseBatch.batches([...marks], 1, 1), (batch) =>
    db
      .selectDistinct({ mark: SessionMarkTable.mark })
      .from(SessionMarkTable)
      .where(and(eq(SessionMarkTable.session_id, sessionID), inArray(SessionMarkTable.mark, batch)))
      .all()
      .pipe(Effect.orDie),
  )
  return new Set(found.flat().map((row) => row.mark))
})

/** The migration that made the table: what a chat holds from before it has no marks. */
export const MIGRATION = "20261230033336_session_mark"

/**
 * Holds for the chat's messages that may carry a mark they don't have: those from before the table that the model still
 * sees. Both ends come from the indexes, so where there are none, no message is read.
 */
export const unmarked = (sessionID: SessionSchema.ID) =>
  and(
    gte(
      SessionMessageTable.seq,
      sql`coalesce(${GivenInstructions.viewStart(sessionID)}, -1)`,
    ),
    lte(
      SessionMessageTable.seq,
      sql`coalesce((select max(old.seq) from ${SessionMessageTable} as old
        where old.session_id = ${sessionID} and old.time_created = (
          select newest.time_created from ${SessionMessageTable} as newest
          where newest.session_id = ${sessionID}
            and newest.time_created <= (select time_completed from migration where id = ${MIGRATION})
          order by newest.time_created desc limit 1
        )), -1)`,
    ),
  )
