import { isDeepStrictEqual } from "node:util"
import { and, asc, desc, eq, getTableColumns, gt, gte, inArray, lt, or, sql, type SQL } from "drizzle-orm"
import { Message } from "@opencode/ai/effect"
import { EventLoop } from "@opencode/ai/openforge"
import { Effect, Option, Schema, SchemaGetter } from "effect"
import type { Credential } from "@opencode/schema/credential"
import type { Model } from "@opencode/schema/model"
import { SessionLegacy } from "@opencode/schema/session-legacy"
import { isRecord } from "@opencode/util/record"
import { Database } from "../database/database.js"
import { DatabaseBatch } from "../database/batch.js"
import { StoreUnit } from "../database/store-unit.js"
import { MessageDecodeError } from "./error.js"
import { SessionMessage } from "./message.js"
import type { SessionSchema } from "./schema.js"
import { Instructions } from "../instructions/index.js"
import { InstructionState } from "./instruction-state.js"
import { SessionBlob } from "./blob.js"
import { SessionKept } from "./kept-history.js"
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
 * (`local`), and only when the target model and its credential can replay them.
 */
export type Boundary = "latest" | "local" | { readonly ref: Model.Ref; readonly credentialID?: Credential.ID }

/**
 * Provider state (item IDs, encrypted reasoning, signatures, native windows) belongs to the account that produced it,
 * so it is withheld only when both credentials are known and differ. A record from before credentials were recorded,
 * and a request served by an environment key or an identity token, replay as they always have.
 */
export const sameCredential = (recorded: Credential.ID | undefined, current: Credential.ID | undefined) =>
  recorded === undefined || current === undefined || recorded === current

/** A completed provider compaction, which replays `native.messages` instead of a summary. */
export const isNativeCompaction = (
  message: SessionMessage.Info,
): message is SessionMessage.CompactionCompleted & { readonly native: { readonly messages: unknown } } =>
  message.type === "compaction" && message.status === "completed" && message.native?.messages !== undefined

/**
 * A native compaction's window: canonical AI messages, stored as JSON. Windows stored before `@opencode/ai` named
 * provider metadata `native` keep it as `providerMetadata`, so it moves before decoding; stored rows stay as written.
 */
export const NativeWindow = Schema.Unknown.pipe(
  Schema.decodeTo(Schema.Unknown, {
    decode: SchemaGetter.transform((messages) => (Array.isArray(messages) ? messages.map(upgradeMessage) : messages)),
    encode: SchemaGetter.passthrough({ strict: false }),
  }),
  Schema.decodeTo(Schema.toCodecJson(Schema.Array(Message))),
)
const decodeNativeWindow = Schema.decodeUnknownOption(NativeWindow)
const decodesWindow = (messages: unknown) => Option.isSome(decodeNativeWindow(messages))

function upgradeMessage(message: unknown) {
  if (!isRecord(message) || !Array.isArray(message.content)) return message
  return { ...renameMetadata(message), content: message.content.map(upgradePart) }
}

function upgradePart(part: unknown) {
  if (!isRecord(part)) return part
  const renamed = renameMetadata(part)
  return part.type === "media" && isRecord(part.media) ? { ...renamed, media: renameMetadata(part.media) } : renamed
}

// The current name wins when a value carries both.
function renameMetadata(value: Record<string, unknown>) {
  if (!("providerMetadata" in value)) return value
  const { providerMetadata, ...rest } = value
  return "native" in rest ? rest : { ...rest, native: providerMetadata }
}

// Like other native data, a window only replays on the model that made it. One that no longer decodes, for example
// a malformed one from a compaction hook, is skipped the same way instead of failing the session.
const replayable = (message: SessionMessage.Info, boundary: Boundary) =>
  !isNativeCompaction(message) ||
  boundary === "latest" ||
  (boundary !== "local" &&
    message.model?.providerID === boundary.ref.providerID &&
    message.model.id === boundary.ref.id &&
    sameCredential(message.credentialID, boundary.credentialID) &&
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
                    sql`json_extract(${SessionMessageTable.data}, '$.model.providerID') = ${boundary.ref.providerID}`,
                    sql`json_extract(${SessionMessageTable.data}, '$.model.id') = ${boundary.ref.id}`,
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

/** A message's row as its columns hold it: its own JSON and its parts' as text (`SessionKept` says why). */
interface TextRow extends Omit<MessageRow, "data"> {
  readonly data: string
  readonly parts: ReadonlyArray<string>
  /** An assistant message that isn't complete, which a later step's start may still settle. */
  readonly open: boolean
}

/** A history window's rows as text, and where in them it starts. */
interface TextWindow {
  /** From the compaction it starts from when one bounds it, to the newest. */
  readonly rows: ReadonlyArray<TextRow>
  /** The compactions passed over, in order, because they cannot replay: where each window of theirs began. */
  readonly skipped: ReadonlyArray<number>
  /** What the summary compaction it starts from kept: the rows from its `keepID` up to it. */
  readonly recent: { readonly rows: ReadonlyArray<TextRow>; readonly unsentID: unknown } | undefined
}

const textRows = Effect.fnUntraced(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  ...where: ReadonlyArray<SQL | undefined>
) {
  const { data, ...columns } = getTableColumns(SessionMessageTable)
  const rows = yield* db
    .select({ ...columns, data: sql<string>`${data}` })
    .from(SessionMessageTable)
    .where(and(eq(SessionMessageTable.session_id, sessionID), ...where))
    .orderBy(asc(SessionMessageTable.seq))
    .all()
    .pipe(Effect.orDie)
  const assistantIDs = rows.flatMap((row) => (row.type === "assistant" ? [row.id] : []))
  const parts = new Map<SessionMessage.ID, string[]>()
  // As `withParts` reads them.
  const turn = EventLoop.turnsFor(assistantIDs.length)
  for (const ids of DatabaseBatch.batches(assistantIDs, 1)) {
    const found = yield* db
      .select({ messageID: SessionPartTable.message_id, data: sql<string>`${SessionPartTable.data}` })
      .from(SessionPartTable)
      .where(inArray(SessionPartTable.message_id, ids))
      .orderBy(asc(SessionPartTable.message_id), asc(SessionPartTable.ordinal))
      .all()
      .pipe(Effect.orDie)
    for (const part of found) {
      const list = parts.get(part.messageID)
      if (list) list.push(part.data)
      else parts.set(part.messageID, [part.data])
    }
    yield* turn
  }
  return rows.map(
    (row): TextRow => ({
      ...row,
      parts: parts.get(row.id) ?? [],
      open: row.type === "assistant" && !JSON.parse(row.data).time?.completed,
    }),
  )
})

/** The rows from their text, new objects each time, with their parts as `withParts` puts them. */
const fromText = (rows: ReadonlyArray<TextRow>) =>
  rows.map(({ parts, open: _, ...row }): MessageRow => {
    const data = JSON.parse(row.data)
    if (parts.length === 0) return { ...row, data }
    const content = parts.map((part) => JSON.parse(part))
    return { ...row, data: { ...data, content: Array.isArray(data.content) ? [...content, ...data.content] : content } }
  })

const readText = Effect.fnUntraced(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  boundary: Boundary,
): Effect.fn.Return<TextWindow, MessageDecodeError> {
  const rows: TextRow[] = []
  const skipped: number[] = []
  while (true) {
    const before = skipped.at(-1)
    const compaction = yield* latestCompaction(db, sessionID, boundary, before)
    const found = yield* textRows(
      db,
      sessionID,
      compaction ? gte(SessionMessageTable.seq, compaction.seq) : undefined,
      before === undefined ? undefined : lt(SessionMessageTable.seq, before),
    )
    rows.unshift(...found)
    // Of the window, only the compaction it starts from decodes here: whether it replays, and what it kept, say what
    // else to read.
    const first = found[0]
    if (!compaction || !first) return { rows, skipped, recent: undefined }
    const [hydrated] = yield* SessionBlob.hydrate(db, fromText([first]))
    const start = yield* decodeMessageRow(hydrated!)
    if (replayable(start, boundary))
      return { rows, skipped, recent: yield* readRecent(db, sessionID, start, first.seq) }
    // A window that cannot replay leaves nothing to start from, so read from the compaction before it.
    skipped.push(compaction.seq)
  }
})

/**
 * What a step asks for of a history it keeps: the rows after `seq`, none when nothing was added, and those named, which
 * may have changed.
 */
interface Asked {
  readonly seq: number | undefined
  readonly named: ReadonlyArray<SessionMessage.ID>
}

/** The rows a step asked for: those after its history's number, and of those named the ones that are still there. */
interface Changed {
  readonly added: ReadonlyArray<TextRow>
  readonly again: ReadonlyArray<TextRow>
}

/** Which rows of the history kept for this step may have changed since. */
const askedOf = (since: SessionKept.Since<TextWindow>): Asked => {
  if (since.messages.size === 0 && since.shells.size === 0 && !since.open) return { seq: undefined, named: [] }
  const kept = new Map([...(since.window.recent?.rows ?? []), ...since.window.rows].map((row) => [row.id, row]))
  const named = new Set(since.messages)
  const retried = since.open
    ? kept
        .values()
        .toArray()
        .findLast((row) => row.type === "assistant" && row.data.includes('"retry":'))?.id
    : undefined
  for (const row of kept.values())
    if (
      (since.open && (row.open || row.id === retried)) ||
      (row.type === "shell" && since.shells.values().some((shellID) => row.data.includes(shellID)))
    )
      named.add(row.id)
  return { seq: since.seq, named: [...named] }
}

const readChanged = Effect.fnUntraced(function* (db: DatabaseService, sessionID: SessionSchema.ID, asked: Asked) {
  if (asked.seq === undefined) return { added: [], again: [] } satisfies Changed
  const added = yield* textRows(db, sessionID, gt(SessionMessageTable.seq, asked.seq))
  const known = new Set(added.map((row) => row.id))
  const again: TextRow[] = []
  for (const ids of DatabaseBatch.batches(
    asked.named.filter((id) => !known.has(id)),
    1,
    1,
  ))
    again.push(...(yield* textRows(db, sessionID, inArray(SessionMessageTable.id, ids))))
  return { added, again } satisfies Changed
})

/** The window kept for this step with the rows read again; undefined when that doesn't make it whole. */
const withChanged = (
  since: SessionKept.Since<TextWindow>,
  named: ReadonlyArray<SessionMessage.ID>,
  { added, ...changed }: Changed,
) => {
  const again = new Map(changed.again.map((row) => [row.id, row]))
  const kept = new Set([...(since.window.recent?.rows ?? []), ...since.window.rows].map((row) => row.id))
  // A row that went without the event that says so.
  if (named.some((id) => kept.has(id) && !again.has(id))) return undefined
  const current = (rows: ReadonlyArray<TextRow>) => rows.map((row) => again.get(row.id) ?? row)
  const recent = since.window.recent
  return {
    skipped: since.window.skipped,
    rows: [...current(since.window.rows), ...added],
    recent: recent && { ...recent, rows: current(recent.rows) },
  } satisfies TextWindow
}

const charsOf = (rows: ReadonlyArray<TextRow>) =>
  rows.reduce((sum, row) => sum + row.data.length + row.parts.reduce((chars, part) => chars + part.length, 0), 0)

/** The tables a history and its instruction state are read from. */
const HISTORY_TABLES = ["session_message", "session_part", "event_sequence", "event", "instruction_state"]

type Read = {
  /** The chat's latest number, and its instruction state, as of this read. */
  readonly seq: number
  readonly state: InstructionState.Row | undefined
} & (
  | {
      readonly changed: Changed
      /** For tests (`SessionKept.checks`): the whole history as of the same moment. */
      readonly check?: TextWindow
    }
  | { readonly text: TextWindow }
)

/**
 * What a step reads of its chat at once: {@link readText}, or only the rows it asks for when the chat's number is still
 * `asked.through`.
 */
const readStep = StoreUnit.define(
  "session.history.step",
  (
    db: DatabaseService,
    sessionID: SessionSchema.ID,
    boundary: Boundary,
    asked: (Asked & { readonly through: number; readonly check: boolean }) | undefined,
  ): Effect.Effect<Read, MessageDecodeError> =>
    Effect.gen(function* () {
      const at = yield* InstructionState.rowAt(db, sessionID)
      if (asked?.through === at.seq)
        return {
          ...at,
          changed: yield* readChanged(db, sessionID, asked),
          ...(asked.check ? { check: yield* readText(db, sessionID, boundary) } : {}),
        }
      return { ...at, text: yield* readText(db, sessionID, boundary) }
    }),
  (sessionID) => ({ tables: HISTORY_TABLES, sessionID }),
  (sessionID, _boundary, asked) => (asked == null ? sessionID : undefined),
)

/** The history as text with the chat's instruction state, for a reader outside a step. */
const readWhole = StoreUnit.define(
  "session.history.whole",
  (db: DatabaseService, sessionID: SessionSchema.ID, boundary: Boundary) =>
    Effect.all({ text: readText(db, sessionID, boundary), state: InstructionState.row(db, sessionID) }),
  undefined,
  (sessionID) => sessionID,
)

/** {@link readText} with the chat's instruction state; a chat at work reads only what changed since its last step. */
const readTextOnce = Effect.fnUntraced(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  boundary: Boundary,
) {
  const key =
    typeof boundary === "string"
      ? boundary
      : JSON.stringify([boundary.ref.providerID, boundary.ref.id, boundary.credentialID])
  const plain =
    typeof boundary === "string"
      ? boundary
      : {
          ref: { providerID: boundary.ref.providerID, id: boundary.ref.id },
          ...(boundary.credentialID === undefined ? {} : { credentialID: boundary.credentialID }),
        }
  const reading = SessionKept.reading<TextWindow>(db, sessionID, key)
  const since = reading?.since
  const asked = since && askedOf(since)
  const first = yield* readStep(
    db,
    sessionID,
    plain,
    asked && {
      ...asked,
      through: since.through,
      check: SessionKept.checks(),
    },
  )
  const changed =
    since && asked && "changed" in first && reading.holds() ? withChanged(since, asked.named, first.changed) : undefined
  if (changed && "check" in first) {
    SessionKept.checked.windows++
    if (!isDeepStrictEqual(changed, first.check)) {
      SessionKept.checked.differed.push(sessionID)
      return yield* Effect.die(new Error(`the history kept for ${sessionID} isn't the one the database holds`))
    }
  }
  const read = changed || "text" in first ? first : yield* readStep(db, sessionID, plain, undefined)
  const window = changed ?? (read as Extract<Read, { readonly text: unknown }>).text
  reading?.keep(read.seq, window, charsOf(window.rows) + charsOf(window.recent?.rows ?? []))
  return { window, state: read.state }
})

/** The window from its text, with its media and the chat's instruction state, read in the same transaction. */
const fillWindow = Effect.fnUntraced(function* (
  db: DatabaseService,
  text: TextWindow,
  instruction: InstructionState.Row | undefined,
) {
  const rows = yield* SessionBlob.hydrate(db, fromText(text.rows))
  const kept = text.recent && fromText(text.recent.rows)
  const unsent = kept ? kept.findIndex((row) => row.id === text.recent?.unsentID) : -1
  return {
    skipped: text.skipped.map((seq) => rows.filter((row) => row.seq >= seq)),
    rows,
    recent: kept && {
      // The recent text names attachments by mime and name only, so their bytes are never read.
      kept,
      unsent,
      // Sent as they are, so their files are read whole.
      moved: yield* SessionBlob.hydrate(
        db,
        unsent < 0 ? [] : kept.slice(unsent).filter((row) => SessionRecentText.sendsAsItself(row.type)),
      ),
    },
    epoch: instruction?.epoch_start,
    instruction,
  } satisfies StoredWindow
})

const readWindow = Effect.fnUntraced(function* (db: DatabaseService, sessionID: SessionSchema.ID, boundary: Boundary) {
  return yield* fillWindow(db, yield* readText(db, sessionID, boundary), yield* InstructionState.row(db, sessionID))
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
  return {
    rows: yield* textRows(db, sessionID, gte(SessionMessageTable.seq, start.seq), lt(SessionMessageTable.seq, seq)),
    // A decoded message's ID is its row's (`rowInput`), so this is where it is among the decoded messages too.
    unsentID: compaction.metadata?.[SessionRecentText.UNSENT],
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
  // Another model's boundary holds more than the thread can take; the plain ones go whole.
  const window =
    typeof boundary === "string"
      ? yield* readWhole(db, sessionID, boundary).pipe(Effect.flatMap(({ text, state }) => fillWindow(db, text, state)))
      : yield* readWindow(db, sessionID, boundary)
  return (yield* decodeWindow(window, boundary)).map((entry) => entry.message)
})

/** Message-only replay skips loading and rendering the instruction baseline. */
export const entriesForRunner = Effect.fn("SessionHistory.entriesForRunner")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  instructions: Instructions.List | undefined,
  boundary: Boundary,
) {
  // openforge (task 30sr9bzsn6xm): the window comes with the instruction state read at the same moment.
  const read = Effect.gen(function* () {
    const { window: text, state } = yield* readTextOnce(db, sessionID, boundary)
    const window = yield* fillWindow(db, text, state)
    return {
      window,
      initial: instructions ? yield* InstructionState.initialOf(db, sessionID, window.instruction, instructions) : [],
    }
  })
  // openforge (task hwhy5dzpn3xr): on a store's own thread the rows are read whole there, and what they name by its
  // hash, media and instructions, never changes.
  const stored = yield* StoreUnit.atOneMoment(db, read).pipe(Effect.orDie)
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
 * openforge: the `seq` after which a stopped service can have left something of the chat open, such as a compaction: the
 * chat's rest before its newest answer. The run that gave that answer settled what was open before its first step, and
 * began after that rest. Only the index is read, never a message, however long the chat is.
 */
export const settledThrough = (sessionID: SessionSchema.ID) => sql`coalesce((
  select rest.seq from ${SessionMessageTable} as rest
  where rest.session_id = ${sessionID} and rest.type = 'idle' and rest.seq < (
    select answer.seq from ${SessionMessageTable} as answer
    where answer.session_id = ${sessionID} and answer.type = 'assistant'
    order by answer.seq desc limit 1
  )
  order by rest.seq desc limit 1
), -1)`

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
        // openforge: a step is settled by the next one or its run's end, so the turns before the last need no look.
        gt(SessionMessageTable.seq, settledThrough(sessionID)),
        compaction ? gte(SessionMessageTable.seq, compaction.seq) : undefined,
      ),
    )
    .orderBy(asc(SessionMessageTable.seq))
    .all()
    .pipe(Effect.orDie)
  return yield* decodeMessageRows(db, rows)
})

/** The latest completed compaction, only if no assistant message has followed it. */
export const compactionBeforeStep = Effect.fn("SessionHistory.compactionBeforeStep")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  const row = yield* db
    .select({ id: SessionMessageTable.id, type: SessionMessageTable.type })
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        or(
          eq(SessionMessageTable.type, "assistant"),
          and(
            eq(SessionMessageTable.type, "compaction"),
            sql`json_extract(${SessionMessageTable.data}, '$.status') = 'completed'`,
          ),
        ),
      ),
    )
    .orderBy(desc(SessionMessageTable.seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  return row?.type === "compaction" ? row.id : undefined
})

/** openforge: where the last turn that ended did, as a sequence bound; 0 before a chat's first end. */
export const lastTurnEnd = Effect.fn("SessionHistory.lastTurnEnd")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  const row = yield* db
    .select({ seq: SessionMessageTable.seq })
    .from(SessionMessageTable)
    .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.type, "idle")))
    .orderBy(desc(SessionMessageTable.seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  return row?.seq ?? 0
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
    .limit(1)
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
