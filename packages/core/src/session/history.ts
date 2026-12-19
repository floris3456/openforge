import { and, asc, desc, eq, gte, inArray, lt, or, sql } from "drizzle-orm"
import { Message } from "@opencode/ai/effect"
import { EventLoop } from "@opencode/ai/route"
import { Effect, Option, Schema } from "effect"
import type { Model } from "@opencode/schema/model"
import { SessionLegacy } from "@opencode/schema/session-legacy"
import { Database } from "../database/database.js"
import { DatabaseBatch } from "../database/batch.js"
import { MessageDecodeError } from "./error.js"
import { SessionMessage } from "./message.js"
import type { SessionSchema } from "./schema.js"
import { Instructions } from "../instructions/index.js"
import { InstructionState } from "./instruction-state.js"
import { SessionBlob } from "./blob.js"
import { SessionRecentText } from "./recent-text.js"
import { SessionMessageTable, SessionPartTable } from "./sql.js"
import { SessionStored } from "./stored.js"

type DatabaseService = Database.Interface["db"]

const decode = Schema.decodeUnknownEffect(SessionMessage.Info)
const decodeSync = Schema.decodeUnknownSync(SessionMessage.Info)
const decodeStoredUser = Schema.decodeUnknownEffect(SessionStored.User)
const decodeMedia = Schema.decodeUnknownEffect(SessionMessage.MediaInfo)
const decodePartSync = Schema.decodeUnknownSync(SessionMessage.AssistantContent)
export const encodePart = Schema.encodeSync(SessionMessage.AssistantContent)

/**
 * Which completed compactions bound a history read. Local summaries always do. Native
 * windows do for model-neutral readers (`latest`), never for the original transcript
 * (`local`), and only when the target model can replay them.
 */
export type Boundary = "latest" | "local" | Model.Ref

/** A completed provider compaction, which replays `native.messages` instead of a summary. */
export const isNativeCompaction = (
  message: SessionMessage.Info,
): message is SessionMessage.CompactionCompleted & { readonly native: { readonly messages: unknown } } =>
  message.type === "compaction" && message.status === "completed" && message.native?.messages !== undefined

/** A native compaction's window: canonical AI messages, stored as JSON. */
export const NativeWindow = Schema.toCodecJson(Schema.Array(Message))
const decodeNativeWindow = Schema.decodeUnknownOption(NativeWindow)
const decodesWindow = (messages: unknown) => Option.isSome(decodeNativeWindow(messages))

// Like other native data, a window only replays on the model that made it. One that no longer decodes, for example
// a malformed one from a compaction hook, is skipped the same way instead of failing the session.
const replayable = (message: SessionMessage.Info, boundary: Boundary) =>
  !isNativeCompaction(message) ||
  boundary === "latest" ||
  (boundary !== "local" &&
    message.model?.providerID === boundary.providerID &&
    message.model.id === boundary.id &&
    decodesWindow(message.native.messages))

const latestCompaction = Effect.fnUntraced(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  boundary: Boundary,
  before?: number,
) {
  return yield* db
    .select({ seq: SessionMessageTable.seq })
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        eq(SessionMessageTable.type, "compaction"),
        sql`json_extract(${SessionMessageTable.data}, '$.status') = 'completed'`,
        before === undefined ? undefined : lt(SessionMessageTable.seq, before),
        boundary === "latest"
          ? undefined
          : or(
              // Rows written before v2.1 hold the window in `providerContext`.
              sql`coalesce(json_extract(${SessionMessageTable.data}, '$.native.messages'), json_extract(${SessionMessageTable.data}, '$.providerContext')) is null`,
              boundary === "local"
                ? undefined
                : and(
                    sql`json_extract(${SessionMessageTable.data}, '$.model.providerID') = ${boundary.providerID}`,
                    sql`json_extract(${SessionMessageTable.data}, '$.model.id') = ${boundary.id}`,
                  ),
            ),
      ),
    )
    .orderBy(desc(SessionMessageTable.seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
})

/**
 * Puts each assistant row's `session_part` rows into its `data.content`, in ordinal order. Rows without parts keep
 * their inline content, so legacy rows read unchanged. A row an older build wrote inline content to after its parts
 * were split reads as the parts followed by that content, the order the projector moves them in. Runs before blob
 * hydration so media in parts restores too.
 */
export const withParts = Effect.fnUntraced(function* (
  db: DatabaseService,
  rows: ReadonlyArray<typeof SessionMessageTable.$inferSelect>,
) {
  const assistantIDs = rows.flatMap((row) => (row.type === "assistant" ? [row.id] : []))
  if (assistantIDs.length === 0) return rows
  const partsByMessage = new Map<SessionMessage.ID, Array<(typeof SessionPartTable.$inferSelect)["data"]>>()
  // Reading and parsing a long chat's parts takes 10-15 ms.
  const turn = EventLoop.turnsFor(assistantIDs.length)
  for (const ids of DatabaseBatch.batches(assistantIDs, 1)) {
    const partRows = yield* db
      .select()
      .from(SessionPartTable)
      .where(inArray(SessionPartTable.message_id, ids))
      .orderBy(asc(SessionPartTable.message_id), asc(SessionPartTable.ordinal))
      .all()
      .pipe(Effect.orDie)
    for (const part of partRows) {
      const list = partsByMessage.get(part.message_id)
      if (list) list.push(part.data)
      else partsByMessage.set(part.message_id, [part.data])
    }
    yield* turn
  }
  if (partsByMessage.size === 0) return rows
  return rows.map((row) => {
    const parts = partsByMessage.get(row.id)
    if (!parts) return row
    const inline = "content" in row.data ? row.data.content : undefined
    return { ...row, data: { ...row.data, content: Array.isArray(inline) ? [...parts, ...inline] : parts } }
  })
})

// Every stored message row decodes through here, so rows written in older shapes are upgraded in one place.
const rowInput = (row: typeof SessionMessageTable.$inferSelect) => ({
  ...SessionLegacy.message(row.type, row.data),
  id: row.id,
  type: row.type,
})

export const decodePartRowSync = (row: typeof SessionPartTable.$inferSelect) =>
  decodePartSync(SessionLegacy.part({ ...row.data, type: row.type }))

export const decodeMessageRowSync = (row: typeof SessionMessageTable.$inferSelect) => decodeSync(rowInput(row))

const decodeError = (row: typeof SessionMessageTable.$inferSelect) => () =>
  new MessageDecodeError({
    sessionID: row.session_id,
    messageID: row.id,
  })

export const decodeMessageRow = (row: typeof SessionMessageTable.$inferSelect) =>
  decode(rowInput(row)).pipe(Effect.mapError(decodeError(row)))

/** Decodes a row without its blobs, so user files may stay refs. Only for readers that never use file bytes. */
const decodeStoredRow = (
  row: typeof SessionMessageTable.$inferSelect,
): Effect.Effect<SessionMessage.Info | SessionStored.User, MessageDecodeError> =>
  row.type === "user" ? decodeStoredUser(rowInput(row)).pipe(Effect.mapError(decodeError(row))) : decodeMessageRow(row)

/** Decodes rows after restoring media stored in `blob`. Reads that return media must use this. */
export const decodeMessageRows = Effect.fnUntraced(function* (
  db: DatabaseService,
  rows: ReadonlyArray<typeof SessionMessageTable.$inferSelect>,
) {
  return yield* Effect.forEach(yield* SessionBlob.hydrate(db, yield* withParts(db, rows)), decodeMessageRow, {
    concurrency: 1,
  })
})

/** {@link decodeMessageRows} for one row. */
export const loadMessageRow = Effect.fnUntraced(function* (
  db: DatabaseService,
  row: typeof SessionMessageTable.$inferSelect,
) {
  const [hydrated = row] = yield* SessionBlob.hydrate(db, yield* withParts(db, [row]))
  return yield* decodeMessageRow(hydrated)
})

/** Decodes rows for clients that fetch media themselves, so files stored in `blob` stay `media:` refs. */
export const decodeMessageRowsWithRefs = Effect.fnUntraced(function* (
  db: DatabaseService,
  rows: ReadonlyArray<typeof SessionMessageTable.$inferSelect>,
) {
  const kept = yield* SessionBlob.keepRefs(db, yield* withParts(db, rows))
  return yield* Effect.forEach(
    kept.rows,
    (row) =>
      decodeMedia(rowInput(row)).pipe(
        Effect.mapError(decodeError(row)),
        Effect.map((message) =>
          message.type === "user" && message.files
            ? { ...message, files: SessionBlob.describe(message.files, kept.meta) }
            : message,
        ),
      ),
    { concurrency: 1 },
  )
})

type MessageRow = typeof SessionMessageTable.$inferSelect

/**
 * A history window as the database holds it, read but not decoded. A transaction holds the database's one connection,
 * which every other request waits for, so the runner reads the window in one ({@link readWindow}) and decodes it after
 * the transaction ends ({@link decodeWindow}). Decoding reads nothing but these rows, so it gives what decoding them
 * inside the transaction gave.
 */
interface StoredWindow {
  /** The windows read and passed over, in order, because the compaction each starts from cannot replay. */
  readonly skipped: ReadonlyArray<ReadonlyArray<MessageRow>>
  /** The window's rows with their parts and media, from the compaction it starts from when one bounds it. */
  readonly rows: ReadonlyArray<MessageRow>
  /** What the summary compaction it starts from kept, when it rebuilds its recent text from them. */
  readonly recent: StoredRecent | undefined
  readonly epoch: number | undefined
  readonly instruction: InstructionState.Row | undefined
}

/** The rows a summary compaction kept, as {@link withRecentText} reads them. */
interface StoredRecent {
  /** From its `keepID` up to it, with their parts and without their media. */
  readonly kept: ReadonlyArray<MessageRow>
  /** Where those no request carried start among them (`SessionRecentText.UNSENT`), or -1. */
  readonly unsent: number
  /** Those from `unsent` on that it sends after it as themselves, with their media. */
  readonly moved: ReadonlyArray<MessageRow>
}

const readWindow = Effect.fnUntraced(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  boundary: Boundary,
  before?: number,
): Effect.fn.Return<StoredWindow, MessageDecodeError> {
  const compaction = yield* latestCompaction(db, sessionID, boundary, before)
  const rows = yield* db
    .select()
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        compaction ? gte(SessionMessageTable.seq, compaction.seq) : undefined,
      ),
    )
    .orderBy(asc(SessionMessageTable.seq))
    .all()
    .pipe(Effect.orDie)
  const hydrated = yield* SessionBlob.hydrate(db, yield* withParts(db, rows))
  // Of the window, only the compaction it starts from decodes here: whether it replays, and what it kept, say what
  // else to read.
  const first = hydrated[0]
  const start = compaction && first ? yield* decodeMessageRow(first) : undefined
  // A window that cannot replay leaves nothing to start from, so read from the compaction before it.
  if (compaction && start && !replayable(start, boundary)) {
    const earlier = yield* readWindow(db, sessionID, boundary, compaction.seq)
    return { ...earlier, skipped: [hydrated, ...earlier.skipped] }
  }
  return {
    skipped: [],
    rows: hydrated,
    recent: start && first ? yield* readRecent(db, sessionID, start, first.seq) : undefined,
    ...(yield* InstructionState.row(db, sessionID).pipe(
      Effect.map((instruction) => ({ epoch: instruction?.epoch_start, instruction })),
    )),
  }
})

/**
 * A summary compaction references its kept messages by `metadata.keepID` instead of storing them, so
 * history rebuilds their text from the messages between that one and the compaction, in memory only (see
 * `SessionRecentText.kept`). Compactions written before the reference have none and keep the text they stored. Those
 * no request carried (`SessionRecentText.UNSENT`) follow the compaction as themselves, before what came after it.
 */
const readRecent = Effect.fnUntraced(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  compaction: SessionMessage.Info,
  seq: number,
) {
  if (compaction.type !== "compaction" || compaction.status !== "completed") return undefined
  const keepID = compaction.metadata?.keepID
  if (!Schema.is(SessionMessage.ID)(keepID)) return undefined
  const start = yield* db
    .select({ seq: SessionMessageTable.seq })
    .from(SessionMessageTable)
    .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.id, keepID)))
    .get()
    .pipe(Effect.orDie)
  if (!start) return undefined
  const rows = yield* db
    .select()
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        gte(SessionMessageTable.seq, start.seq),
        lt(SessionMessageTable.seq, seq),
      ),
    )
    .orderBy(asc(SessionMessageTable.seq))
    .all()
    .pipe(Effect.orDie)
  // A decoded message's ID is its row's (`rowInput`), so this is where it is among the decoded messages too.
  const unsent = rows.findIndex((row) => row.id === compaction.metadata?.[SessionRecentText.UNSENT])
  return {
    // The recent text names attachments by mime and name only, so their bytes are never read.
    kept: yield* withParts(db, rows),
    unsent,
    // Sent as they are, so their files are read whole.
    moved: yield* SessionBlob.hydrate(
      db,
      unsent < 0 ? [] : rows.slice(unsent).filter((row) => SessionRecentText.sendsAsItself(row.type)),
    ),
  }
})

const decodeEntries = (rows: ReadonlyArray<MessageRow>, turn: Effect.Effect<void>) =>
  Effect.forEach(
    rows,
    (row) =>
      decodeMessageRow(row).pipe(
        Effect.map((message) => ({ seq: row.seq, message })),
        Effect.tap(() => turn),
      ),
    { concurrency: 1 },
  )

const decodeWindow = Effect.fnUntraced(function* (window: StoredWindow, boundary: Boundary) {
  // A long chat's window takes 10-40 ms to decode, so it gives the event loop turns.
  const turn = EventLoop.turnsFor(
    window.skipped.reduce((rows, skipped) => rows + skipped.length, 0) +
      window.rows.length +
      (window.recent ? window.recent.kept.length + window.recent.moved.length : 0),
  )
  // The windows passed over decode first, as each did before the next was read, so a row that does not decode fails
  // the load as it did.
  yield* Effect.forEach(window.skipped, (rows) => decodeEntries(rows, turn), { discard: true })
  const decoded = yield* decodeEntries(window.rows, turn)
  const entries = window.recent ? yield* withRecentText(decoded, window.recent, turn) : decoded
  // Re-expansion may cross a native checkpoint whose completion already advanced the instruction
  // epoch: the baseline supersedes the chronological updates before it. Forks seed their baseline
  // at sequence 0 but retain parent sequences, so the copied checkpoint still retires them.
  const native = entries.findLast((entry) => isNativeCompaction(entry.message))
  // The instruction baseline covers every update before its epoch. A committed revert that removes an
  // update clears the state, so the next baseline is rendered fresh and covers every surviving update.
  // openforge: an epoch's baseline, a cold point's (`InstructionState.rebase`) among them, also holds every other
  // system message before its start.
  const epoch = window.epoch
  // Skipped native checkpoints are not textual summaries. Their original transcript remains available.
  return entries.filter(
    (entry) =>
      !(
        entry.message.type === "system" &&
        ((native && entry.seq < native.seq) ||
          (epoch !== undefined && entry.seq < epoch) ||
          (epoch === undefined && entry.message.metadata?.notice === "instructions"))
      ) && replayable(entry.message, boundary),
  )
})

/** The window's entries with the summary compaction they start from carrying its recent text ({@link readRecent}). */
const withRecentText = Effect.fnUntraced(function* (
  entries: ReadonlyArray<{ readonly seq: number; readonly message: SessionMessage.Info }>,
  recent: StoredRecent,
  turn: Effect.Effect<void>,
) {
  const first = entries[0]
  const compaction = first?.message
  if (compaction?.type !== "compaction" || compaction.status !== "completed") return entries
  const kept = yield* Effect.forEach(recent.kept, (row) => decodeStoredRow(row).pipe(Effect.tap(() => turn)), {
    concurrency: 1,
  })
  const text = SessionRecentText.rebuild(recent.unsent < 0 ? kept : kept.slice(0, recent.unsent), compaction)
  const moved = yield* decodeEntries(recent.moved, turn)
  return [
    { ...first, message: SessionRecentText.withRecent(compaction, text, moved.length) },
    ...moved,
    ...entries.slice(1),
  ]
})

export const load = Effect.fn("SessionHistory.load")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  boundary: Boundary,
) {
  const window = yield* readWindow(db, sessionID, boundary)
  return (yield* decodeWindow(window, boundary)).map((entry) => entry.message)
})

export const entriesForRunner = Effect.fn("SessionHistory.entriesForRunner")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  instructions: Instructions.List,
  boundary: Boundary,
) {
  const stored = yield* db
    .transaction(() =>
      Effect.gen(function* () {
        // openforge (task 30sr9bzsn6xm): the window read the instruction state in this transaction already.
        const window = yield* readWindow(db, sessionID, boundary)
        return {
          window,
          initial: yield* InstructionState.initialOf(db, sessionID, window.instruction, instructions),
        }
      }),
    )
    .pipe(Effect.orDie)
  return { initial: stored.initial, entries: yield* decodeWindow(stored.window, boundary).pipe(Effect.orDie) }
})

export const preview = Effect.fn("SessionHistory.preview")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  instructions: Instructions.List,
  boundary: Boundary,
) {
  const observed = yield* Instructions.read(instructions)
  const stored = yield* db
    .transaction(() =>
      Effect.gen(function* () {
        return {
          window: yield* readWindow(db, sessionID, boundary),
          assembled: yield* InstructionState.preview(db, sessionID, instructions, observed),
        }
      }),
    )
    .pipe(Effect.catch((error) => (error instanceof Instructions.InitializationBlocked ? error : Effect.die(error))))
  const messages = yield* decodeWindow(stored.window, boundary).pipe(Effect.orDie)
  // An active assistant may contain an unresolved tool call, so only preview the settled prefix.
  const unsettled = messages.findIndex(
    (entry) => entry.message.type === "assistant" && entry.message.time.completed === undefined,
  )
  const settled = unsettled === -1 ? messages : messages.slice(0, unsettled)
  return {
    initial: stored.assembled.initial,
    messages: settled.map((entry) => entry.message),
    instructionUpdate: stored.assembled.update,
  }
})

/**
 * The synthetic messages `load(db, sessionID, "latest")` would return, read without the rest of the transcript. Under
 * that boundary every row from the latest completed compaction on is kept, with the synthetic rows before it that it
 * sends after it (`unsentFrom`), and synthetic rows carry no media.
 */
export const synthetics = Effect.fn("SessionHistory.synthetics")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  const compaction = yield* latestCompaction(db, sessionID, "latest")
  const from = compaction && ((yield* unsentFrom(db, sessionID, compaction.seq)) ?? compaction.seq)
  const rows = yield* db
    .select()
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        eq(SessionMessageTable.type, "synthetic"),
        from === undefined ? undefined : gte(SessionMessageTable.seq, from),
      ),
    )
    .orderBy(asc(SessionMessageTable.seq))
    .all()
    .pipe(Effect.orDie)
  return yield* Effect.forEach(rows, decodeMessageRow, { concurrency: 1 })
})

/**
 * The `seq` of the first message the compaction at `seq` sends after it as itself (`SessionRecentText.UNSENT`), when it
 * sends any: from there to the compaction, every row that `sendsAsItself` is in the model's view, as the rows after it
 * are.
 */
export const unsentFrom = Effect.fn("SessionHistory.unsentFrom")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  seq: number,
) {
  const compaction = yield* db
    .select({
      unsentID: sql<unknown>`json_extract(${SessionMessageTable.data}, ${`$.metadata.${SessionRecentText.UNSENT}`})`,
    })
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        eq(SessionMessageTable.type, "compaction"),
        eq(SessionMessageTable.seq, seq),
      ),
    )
    .get()
    .pipe(Effect.orDie)
  if (!Schema.is(SessionMessage.ID)(compaction?.unsentID)) return undefined
  const first = yield* db
    .select({ seq: SessionMessageTable.seq })
    .from(SessionMessageTable)
    .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.id, compaction.unsentID)))
    .get()
    .pipe(Effect.orDie)
  return first && first.seq < seq ? first.seq : undefined
})

/**
 * The unfinished assistant messages `load(db, sessionID, "latest")` would return, read without the rest of the
 * transcript. Only these can hold a tool call that is still streaming or running.
 */
export const incompleteAssistants = Effect.fn("SessionHistory.incompleteAssistants")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  const compaction = yield* latestCompaction(db, sessionID, "latest")
  const rows = yield* db
    .select()
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        eq(SessionMessageTable.type, "assistant"),
        sql`json_extract(${SessionMessageTable.data}, '$.time.completed') is null`,
        compaction ? gte(SessionMessageTable.seq, compaction.seq) : undefined,
      ),
    )
    .orderBy(asc(SessionMessageTable.seq))
    .all()
    .pipe(Effect.orDie)
  return yield* decodeMessageRows(db, rows)
})

/** The id and text of the session's first user message. */
export const firstUserMessage = Effect.fn("SessionHistory.firstUserMessage")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  const row = yield* db
    .select({
      id: SessionMessageTable.id,
      text: sql<unknown>`json_extract(${SessionMessageTable.data}, '$.text')`,
    })
    .from(SessionMessageTable)
    .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.type, "user")))
    .orderBy(asc(SessionMessageTable.seq))
    .get()
    .pipe(Effect.orDie)
  return row && Schema.is(Schema.String)(row.text) ? { id: row.id, text: row.text } : undefined
})

/** Whether the chat's history holds a model answer, as a list read's `continues` asks: a chat with none is new. */
export const answered = Effect.fn("SessionHistory.answered")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  const row = yield* db
    .select({ one: sql`1` })
    .from(SessionMessageTable)
    .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.type, "assistant")))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  return row !== undefined
})

export * as SessionHistory from "./history.js"
