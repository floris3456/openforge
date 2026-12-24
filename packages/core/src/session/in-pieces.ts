export * as SessionInPieces from "./in-pieces.js"

import { EventLoop } from "@opencode/ai/openforge"
import { and, asc, eq, gt, inArray } from "drizzle-orm"
import { Effect } from "effect"
import { chunksOf } from "effect/Array"
import { Bus } from "../bus.js"
import type { Database } from "../database/database.js"
import { StatementTime } from "../database/statement-time.js"
import { SessionBlob } from "./blob.js"
import { type MessageDecodeError, ReadUnsettledError } from "./error.js"
import { SessionHistory } from "./history.js"
import { SessionKept } from "./kept-history.js"
import type { SessionMessage } from "./message.js"
import { LiveText } from "./runner/live-text.js"
import { LiveToolMetadata } from "./runner/live-tool-metadata.js"
import type { SessionSchema } from "./schema.js"
import { SessionMessageTable } from "./sql.js"

// openforge (workspace task yznrr8cybvac): all messages of a chat, read while the service goes on. In one read the
// planner's chat, 51,495 messages and 280 MB of text, held every other chat for 5 s at a time and took 2.7 GB of memory.
// Here each statement reads few rows, each message is turned into what the reader keeps of it as soon as it is decoded,
// and the event loop has its turn in between (`EventLoop.giveWay`).

/** What the reader passes through between the pieces it sends on. */
export const giveWay = EventLoop.giveWay

/**
 * The most rows a statement reads; half as many after a slow one, down to one. On the owner's PC the longest wait of
 * another request beside the export of that chat was 52 to 68 ms with 100 rows, 44 to 47 with 40 and 34 to 35 with 16.
 * 4 were no better in five exports of each by turns on a busy PC: in the middle 76 ms and 24 s, with 16 51 ms and 21 s.
 */
const MOST = 16
/** How often in a row the chat's number may be another than the last one noted before the read starts over. */
const TRIES = 100
/** How often it reads the whole chat before it gives up: a revert or two while it reads is a person at work. */
export const STARTS = 5
/** How often in one read it catches up with what changed. A round reads few rows, so even a busy chat rests before. */
export const ROUNDS = 1_000

/**
 * The messages of a chat, oldest first, each as `each` makes it, and with them what `beside` reads, all as of one moment:
 * the end of the read. `each` answers undefined for a message that isn't settled, which is then left out.
 *
 * A transaction would give one moment too, but it holds the connection that every chat waits for. So what changed while
 * it read (`SessionKept.watch`) is read again, until nothing did: an event and what it changes are committed together with
 * the chat's next number. Where messages were replaced, as by a revert, it starts over. A chat that never rests long
 * enough ends it with `ReadUnsettledError` ({@link STARTS}, {@link ROUNDS}).
 */
export const read = Effect.fn("SessionInPieces.read")(function* <A, B, E, R>(
  db: Database.Interface["db"],
  sessionID: SessionSchema.ID,
  each: (message: SessionMessage.Info) => A | undefined,
  beside: Effect.Effect<B, E, R>,
): Effect.fn.Return<
  { readonly messages: ReadonlyArray<A>; readonly beside: B },
  MessageDecodeError | ReadUnsettledError | E,
  R
> {
  for (let start = 0; start < STARTS; start++) {
    const found = yield* attempt(db, sessionID, each, beside).pipe(Effect.scoped)
    if (found) return found
  }
  return yield* new ReadUnsettledError({ sessionID })
})

const attempt = Effect.fnUntraced(function* <A, B, E, R>(
  db: Database.Interface["db"],
  sessionID: SessionSchema.ID,
  each: (message: SessionMessage.Info) => A | undefined,
  beside: Effect.Effect<B, E, R>,
) {
  const table = SessionMessageTable
  const watch = yield* SessionKept.watch(db, sessionID)
  watch.through = Math.max(watch.through, yield* Bus.latestSequence(db, sessionID))
  // In the chat's order: a message read again keeps its place.
  const messages = new Map<SessionMessage.ID, A | undefined>()
  const open = new Set<SessionMessage.ID>()
  const shells = new Map<string, SessionMessage.ID>()
  const state = { seq: -1, rows: MOST, slow: false, tries: 0 }
  // The driver's time of the last statement: on a slow disk it is the rows that take long, so the next reads fewer.
  const pace = () => {
    if (StatementTime.slow >= EventLoop.SLICE_MS) state.slow = true
  }

  const add = Effect.fnUntraced(function* (rows: ReadonlyArray<typeof table.$inferSelect>) {
    yield* giveWay
    const whole = yield* SessionHistory.withParts(db, rows)
    pace()
    yield* giveWay
    for (const row of yield* SessionBlob.hydrate(db, whole)) {
      const message = LiveText.overlay(LiveToolMetadata.overlay(yield* SessionHistory.decodeMessageRow(row)))
      if (message.type === "shell") shells.set(message.shellID, row.id)
      const made = each(message)
      messages.set(row.id, made)
      if (made === undefined) open.add(row.id)
      else open.delete(row.id)
      yield* giveWay
    }
  })

  for (let round = 0; round < ROUNDS; round++) {
    // Taken before it reads on, so whatever changes from here is noted for the next round.
    const through = watch.through
    const ended = [...watch.shells].flatMap((shellID) => shells.get(shellID) ?? [])
    const again = new Set([...watch.messages, ...ended, ...(watch.open ? open : [])])
    watch.messages.clear()
    watch.shells.clear()
    watch.open = false
    while (true) {
      const asked = state.rows
      const rows = yield* db
        .select()
        .from(table)
        .where(and(eq(table.session_id, sessionID), gt(table.seq, state.seq)))
        .orderBy(asc(table.seq))
        .limit(asked)
        .all()
        .pipe(Effect.orDie)
      state.slow = false
      pace()
      for (const row of rows) again.delete(row.id)
      yield* add(rows)
      state.rows = state.slow ? Math.max(1, asked >> 1) : Math.min(MOST, asked + 1)
      state.seq = rows.at(-1)?.seq ?? state.seq
      if (rows.length < asked) break
    }
    for (const ids of chunksOf(
      [...again].filter((id) => messages.has(id)),
      MOST,
    )) {
      const rows = yield* db
        .select()
        .from(table)
        .where(and(eq(table.session_id, sessionID), inArray(table.id, ids)))
        .all()
        .pipe(Effect.orDie)
      if (rows.length < ids.length) return undefined
      yield* add(rows)
    }
    const value = yield* beside
    const seq = yield* Bus.latestSequence(db, sessionID)
    if (!watch.whole) return undefined
    if (watch.through === through && seq === through)
      return { messages: [...messages.values()].filter((made) => made !== undefined), beside: value }
    // An event is noted right after its commit. A number that stays another one is an event nobody here noted.
    state.tries = watch.through === through ? state.tries + 1 : 0
    if (state.tries > TRIES) return undefined
    yield* giveWay
  }
  return yield* new ReadUnsettledError({ sessionID })
})
