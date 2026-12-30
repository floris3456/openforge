export * as SessionBlob from "./blob.js"

import { createHash } from "node:crypto"
import { and, eq, exists, gte, inArray, notExists, type SQL, sql } from "drizzle-orm"
import { EventLoop } from "@opencode/ai/openforge"
import { Effect, Schema } from "effect"
import { map } from "effect/Array"
import type { Attachment, FileAttachment } from "@opencode/schema/prompt"
import type { Tool } from "@opencode/schema/tool"
import { BlobStore } from "../blob-store.js"
import { DatabaseBatch } from "../database/batch.js"
import type { Database } from "../database/database.js"
import { MediaArchive } from "../media/archive.js"
import { MediaFiles } from "../media/files.js"
import { PictureRemoved } from "@opencode/util/picture-removed"
import type { SessionMessage } from "./message.js"
import type { SessionSchema } from "./schema.js"
import { LegacyBlobRefTable, LegacyBlobTable, SessionInboxTable, SessionMessageTable } from "./sql.js"
import { SessionStored } from "./stored.js"

type DatabaseService = Database.Interface["db"]
type MessageRow = typeof SessionMessageTable.$inferSelect
type InboxRow = typeof SessionInboxTable.$inferSelect
type Part = Extract<MessageRow["data"], { readonly content: unknown }>["content"][number]
/** Base64 bytes by blob hash, and those whose disk is away. */
type Blobs = { readonly data: ReadonlyMap<string, string>; readonly away: ReadonlySet<string> }

const isFileRef = Schema.is(SessionStored.FileRef)
const isToolFileRef = Schema.is(SessionStored.ToolFileRef)

const toolItems = (part: Part): ReadonlyArray<Tool.Content> =>
  part.type === "tool" && (part.state.status === "completed" || part.state.status === "error")
    ? (part.state.content ?? [])
    : []

/** A stored row, one `session_part` row, or the `session_part` rows of one assistant message. */
type Refs = MessageRow["data"] | InboxRow["payload"] | Part | { readonly content: ReadonlyArray<Part> }

function collect(data: Refs, hashes: Set<string>) {
  if ("files" in data)
    for (const file of data.files ?? []) if (isFileRef(file)) hashes.add(SessionStored.refHash(file.uri))
  // A corrupt row's non-array content is left for decoding to reject.
  if ("content" in data && Array.isArray(data.content))
    for (const part of data.content)
      for (const item of toolItems(part)) if (isToolFileRef(item)) hashes.add(SessionStored.refHash(item.uri))
  if ("type" in data && data.type === "tool")
    for (const item of toolItems(data)) if (isToolFileRef(item)) hashes.add(SessionStored.refHash(item.uri))
}

/** A ref whose blob is gone, or whose disk is away, reads as this text, so clients and the model never see a bare ref. */
const unavailable = (away: boolean, mime: string, name?: string) =>
  `[media ${away ? "out of reach for now, as its disk doesn't answer" : "unavailable"}: ${name === undefined ? mime : `${name} (${mime})`}]`

function unavailableFile(file: SessionStored.FileRef, away = false): FileAttachment {
  const { uri: _, ...rest } = file
  return { ...rest, data: Buffer.from(unavailable(away, file.mime, file.name)).toString("base64"), mime: "text/plain" }
}

const unavailableToolItem = (item: Tool.Content & { readonly type: "file" }, away = false): Tool.Content => ({
  type: "text",
  text: unavailable(away, item.mime, item.name),
})

function inlineFile(file: SessionStored.File, blobs: Blobs): SessionStored.File {
  if (!isFileRef(file)) return file
  const hash = SessionStored.refHash(file.uri)
  const data = blobs.data.get(hash)
  if (data === undefined) return unavailableFile(file, blobs.away.has(hash))
  const { uri: _, ...rest } = file
  return { ...rest, data }
}

function inlineToolItem(item: Tool.Content, blobs: Blobs): Tool.Content {
  if (!isToolFileRef(item)) return item
  const hash = SessionStored.refHash(item.uri)
  const data = blobs.data.get(hash)
  if (data === undefined) return unavailableToolItem(item, blobs.away.has(hash))
  return { ...item, uri: `data:${item.mime};base64,${data}` }
}

/** Rewrites the ref files in a message row, returning the row itself when it names none. */
function rewriteMessage(
  row: MessageRow,
  file: (file: SessionStored.File) => SessionStored.File,
  item: (item: Tool.Content) => Tool.Content,
): MessageRow {
  const data = row.data
  if ("files" in data && data.files?.some(isFileRef)) return { ...row, data: { ...data, files: data.files.map(file) } }
  if ("content" in data && data.content.some((part) => toolItems(part).some(isToolFileRef)))
    return {
      ...row,
      data: {
        ...data,
        content: data.content.map((part): Part => {
          if (part.type !== "tool" || (part.state.status !== "completed" && part.state.status !== "error")) return part
          const content = part.state.content
          if (!content?.some(isToolFileRef)) return part
          return { ...part, state: { ...part.state, content: map(content, item) } }
        }),
      },
    }
  return row
}

function rewriteInbox(row: InboxRow, file: (file: SessionStored.File) => SessionStored.File): InboxRow {
  const payload = row.payload
  if (!("files" in payload) || !payload.files?.some(isFileRef)) return row
  return { ...row, payload: { ...payload, files: payload.files.map(file) } }
}

const load = Effect.fnUntraced(function* (db: DatabaseService, hashes: ReadonlySet<string>) {
  // Reading a picture and its base64 are quick, but a long chat holds hundreds of them; a few dozen take well under a
  // slice.
  const turn = EventLoop.turnsFor(hashes.size, 32)
  const blobs = { data: new Map<string, string>(), away: new Set<string>() }
  for (const batch of DatabaseBatch.batches([...hashes], 1)) {
    const found = yield* db
      .select({ hash: LegacyBlobTable.hash, data: LegacyBlobTable.data })
      .from(LegacyBlobTable)
      .where(inArray(LegacyBlobTable.hash, batch))
      .all()
      .pipe(Effect.orDie)
    const bytes = yield* Effect.forEach(found, (blob) => bytesOf(db, blob), { concurrency: 8 })
    for (const [index, blob] of found.entries()) {
      const data = bytes[index]
      if (data === MediaArchive.AWAY) blobs.away.add(blob.hash)
      else if (data) blobs.data.set(blob.hash, data.toString("base64"))
      yield* turn
    }
  }
  return blobs
})

const view = (data: Uint8Array) =>
  Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength)

/**
 * openforge (spec pictures-files): a row's bytes, or its file's once they moved there (the row's are then empty).
 * Undefined when the file can't be read, and away when its disk doesn't answer; both read as a placeholder.
 */
const bytesOf = (db: DatabaseService, blob: { readonly hash: string; readonly data: Uint8Array }) => {
  const folder = MediaFiles.folder(db)
  if (blob.data.byteLength > 0 || !folder)
    return Effect.succeed<Buffer | typeof MediaArchive.AWAY | undefined>(view(blob.data))
  return Effect.promise(() => MediaFiles.read(folder, blob.hash)).pipe(
    Effect.map((data) => (data === MediaArchive.AWAY ? data : data && view(data))),
    Effect.tap((data) => (data ? Effect.void : Effect.logWarning("a picture's file is missing", { hash: blob.hash }))),
  )
}

/** Restores inline media for the refs in `session_message` rows. Rows without refs are returned untouched. */
export const hydrate = Effect.fnUntraced(function* (db: DatabaseService, rows: ReadonlyArray<MessageRow>) {
  const hashes = new Set<string>()
  for (const row of rows) collect(row.data, hashes)
  if (hashes.size === 0) return rows
  const blobs = yield* load(db, hashes)
  return rows.map((row) =>
    rewriteMessage(
      row,
      (file) => inlineFile(file, blobs),
      (item) => inlineToolItem(item, blobs),
    ),
  )
})

/** Restores inline media for the refs in `session_inbox` rows. Rows without refs are returned untouched. */
export const hydrateInbox = Effect.fnUntraced(function* (db: DatabaseService, rows: ReadonlyArray<InboxRow>) {
  const hashes = new Set<string>()
  for (const row of rows) collect(row.payload, hashes)
  if (hashes.size === 0) return rows
  const blobs = yield* load(db, hashes)
  return rows.map((row) => rewriteInbox(row, (file) => inlineFile(file, blobs)))
})

/** What a client that fetches bytes itself learns about a blob. */
export interface Meta {
  readonly mime: string
  readonly bytes: number
  readonly width: number | null
  readonly height: number | null
}

/**
 * For clients that fetch media themselves: refs stay in `rows`, except those whose blob is gone or not referenced (the media route only serves referenced blobs), which become the
 * same unavailable placeholder {@link hydrate} gives. Returns the size and dimensions of every blob still named.
 */
export const keepRefs = Effect.fnUntraced(function* (db: DatabaseService, rows: ReadonlyArray<MessageRow>) {
  const hashes = new Set<string>()
  for (const row of rows) collect(row.data, hashes)
  const meta = yield* loadMeta(db, hashes)
  return { rows: rows.map((row) => rewriteMessage(row, keepFile(meta), keepToolItem(meta))), meta }
})

/** {@link keepRefs} for inbox rows. */
export const keepInboxRefs = Effect.fnUntraced(function* (db: DatabaseService, rows: ReadonlyArray<InboxRow>) {
  const hashes = new Set<string>()
  for (const row of rows) collect(row.payload, hashes)
  const meta = yield* loadMeta(db, hashes)
  return { rows: rows.map((row) => rewriteInbox(row, keepFile(meta))), meta }
})

/** Without `referencedOnly` also a blob no message or inbox row names any more. */
export const loadMeta = Effect.fnUntraced(function* (
  db: DatabaseService,
  hashes: ReadonlySet<string>,
  options?: { readonly referencedOnly?: boolean },
) {
  const referenced = exists(
    db
      .select({ one: sql`1` })
      .from(LegacyBlobRefTable)
      .where(eq(LegacyBlobRefTable.hash, LegacyBlobTable.hash)),
  )
  const meta = new Map<string, Meta>()
  for (const batch of DatabaseBatch.batches([...hashes], 1)) {
    const found = yield* db
      .select({
        hash: LegacyBlobTable.hash,
        mime: LegacyBlobTable.mime,
        bytes: LegacyBlobTable.bytes,
        width: LegacyBlobTable.width,
        height: LegacyBlobTable.height,
      })
      .from(LegacyBlobTable)
      .where(
        options?.referencedOnly === false
          ? inArray(LegacyBlobTable.hash, batch)
          : and(inArray(LegacyBlobTable.hash, batch), referenced),
      )
      .all()
      .pipe(Effect.orDie)
    for (const { hash, ...rest } of found) meta.set(hash, rest)
  }
  return meta
})

const keepFile =
  (meta: ReadonlyMap<string, Meta>) =>
  (file: SessionStored.File): SessionStored.File =>
    isFileRef(file) && !meta.has(SessionStored.refHash(file.uri)) ? unavailableFile(file) : file

const keepToolItem =
  (meta: ReadonlyMap<string, Meta>) =>
  (item: Tool.Content): Tool.Content =>
    isToolFileRef(item) && !meta.has(SessionStored.refHash(item.uri)) ? unavailableToolItem(item) : item

/** Adds each kept ref's blob size and dimensions to files decoded from {@link keepRefs} or {@link keepInboxRefs}. */
export function describe(files: ReadonlyArray<Attachment>, meta: ReadonlyMap<string, Meta>): Attachment[] {
  return files.map((file) => {
    if (!("uri" in file)) return file
    const blob = meta.get(SessionStored.refHash(file.uri))
    if (!blob) return file
    return {
      ...file,
      bytes: blob.bytes,
      ...(blob.width === null ? {} : { width: blob.width }),
      ...(blob.height === null ? {} : { height: blob.height }),
    }
  })
}

/**
 * One blob's type and bytes, for the experimental media route and `media:` prompt attachments. Only a blob some
 * message or inbox item still references is readable; an unreferenced one awaiting its sweep reads as missing. `AWAY` when
 * it is kept on a disk that doesn't answer now.
 */
export const read = Effect.fnUntraced(function* (db: DatabaseService, hash: string) {
  const blob = yield* db
    .select({ mime: LegacyBlobTable.mime, data: LegacyBlobTable.data })
    .from(LegacyBlobTable)
    .where(
      and(
        eq(LegacyBlobTable.hash, hash),
        exists(
          db
            .select({ one: sql`1` })
            .from(LegacyBlobRefTable)
            .where(eq(LegacyBlobRefTable.hash, LegacyBlobTable.hash)),
        ),
      ),
    )
    .get()
    .pipe(Effect.orDie)
  if (!blob) return undefined
  const data = yield* bytesOf(db, { hash, data: blob.data })
  return data === MediaArchive.AWAY ? data : data && { mime: blob.mime, data }
})

/** A blob's hash is the lowercase hex SHA-256 of its raw bytes. */
export const hashBytes = (raw: Uint8Array) => BlobStore.Hash.make(createHash("sha256").update(raw).digest("hex"))

/** The row a ref keeps its blob alive for: a message at its `seq`, or a pending inbox row at its `enqueued_seq`. */
export interface Owner {
  readonly sessionID: SessionSchema.ID
  readonly messageID: SessionMessage.ID
  readonly seq: number
}

/** Blobs taken out of one row, by hash. */
type Pending = Map<string, typeof LegacyBlobTable.$inferInsert>
type AssistantPart = SessionMessage.Assistant["content"][number]

const DATA_URI = /^data:[^,]*;base64,(.*)$/s

function take(pending: Pending, raw: Buffer, mime: string) {
  const hash = hashBytes(raw)
  if (!pending.has(hash)) pending.set(hash, { hash, mime, bytes: raw.byteLength, data: raw })
  return SessionStored.ref(hash)
}

// openforge (spec pictures-files): media becomes a ref only when reading the ref gives back exactly the text it
// replaces, so what the model is sent for it never changes by a byte; anything else stays inline. So does a removed
// picture's placeholder, which clients recognize by its text.
function fileRef(pending: Pending, file: SessionStored.File): SessionStored.File {
  if (isFileRef(file) || PictureRemoved.is(file.data)) return file
  const { data, ...rest } = file
  const raw = Buffer.from(data, "base64")
  if (raw.toString("base64") !== data) return file
  return { ...rest, uri: take(pending, raw, file.mime) }
}

function toolRef(pending: Pending, item: Tool.Content): Tool.Content {
  if (item.type !== "file") return item
  const data = DATA_URI.exec(item.uri)?.[1]
  if (data === undefined) return item
  const raw = Buffer.from(data, "base64")
  if (`data:${item.mime};base64,${raw.toString("base64")}` !== item.uri) return item
  return { ...item, uri: take(pending, raw, item.mime) }
}

function toolPartRefs(pending: Pending, part: AssistantPart): AssistantPart {
  if (part.type !== "tool" || (part.state.status !== "completed" && part.state.status !== "error")) return part
  const content = part.state.content
  if (!content) return part
  return { ...part, state: { ...part.state, content: map(content, (item) => toolRef(pending, item)) } }
}

/**
 * Inserts blobs, keeping any that already exist. openforge (spec pictures-files): with a media folder their bytes go to
 * its files and the rows keep only the reference. The rows go in first and the files after, so a removal of a file
 * that no row named any more sees this save touch or write it.
 */
export const save = Effect.fnUntraced(function* (
  db: DatabaseService,
  blobs: ReadonlyArray<typeof LegacyBlobTable.$inferInsert>,
) {
  const folder = MediaFiles.folder(db)
  const rows = folder ? blobs.map((blob) => ({ ...blob, data: EMPTY })) : blobs
  for (const batch of DatabaseBatch.insertBatches(LegacyBlobTable, rows))
    yield* db.insert(LegacyBlobTable).values(batch).onConflictDoNothing().run().pipe(Effect.orDie)
  if (folder)
    yield* Effect.forEach(blobs, (blob) => Effect.promise(() => MediaFiles.put(folder, blob.hash, blob.data)), {
      concurrency: 4,
      discard: true,
    })
})

/** A row's bytes once they are in its file. */
export const EMPTY = Buffer.alloc(0)

/** {@link externalize} for a user message or pending inbox user payload. */
export const externalizePayload = Effect.fnUntraced(function* <
  T extends { readonly files?: ReadonlyArray<SessionStored.File> },
>(db: DatabaseService, input: T): Effect.fn.Return<T> {
  if (input.files === undefined) return input
  const pending: Pending = new Map()
  const files = input.files.map((file) => fileRef(pending, file))
  if (pending.size === 0) return input
  yield* save(db, [...pending.values()])
  return { ...input, files }
})

/**
 * Moves inline user files and tool `data:` files into `blob` and returns the message to store with refs in their
 * place. Existing refs pass through.
 */
export const externalize = Effect.fnUntraced(function* (
  db: DatabaseService,
  message: SessionMessage.Info | SessionStored.User,
) {
  if (message.type === "user") return yield* externalizePayload(db, message)
  if (message.type !== "assistant") return message
  const pending: Pending = new Map()
  const content = message.content.map((part) => toolPartRefs(pending, part))
  if (pending.size === 0) return message
  yield* save(db, [...pending.values()])
  return { ...message, content }
})

/** {@link externalize} for one assistant part. Returns the same part when nothing moved. */
export const externalizePart = Effect.fnUntraced(function* (db: DatabaseService, part: AssistantPart) {
  const pending: Pending = new Map()
  const stored = toolPartRefs(pending, part)
  if (pending.size === 0) return part
  yield* save(db, [...pending.values()])
  return stored
})

/** Every blob hash a stored row names. */
export const hashesOf = (data: Refs) => {
  const hashes = new Set<string>()
  collect(data, hashes)
  return hashes
}

function storedPartRefs(pending: Pending, part: Part): Part {
  if (part.type !== "tool" || (part.state.status !== "completed" && part.state.status !== "error")) return part
  const content = part.state.content
  if (!content?.some((item) => item.type === "file" && DATA_URI.test(item.uri))) return part
  return { ...part, state: { ...part.state, content: map(content, (item) => toolRef(pending, item)) } }
}

/**
 * Moves a stored row's inline media into blobs, for backfills and copies. Returns the row to store (the same object
 * when nothing moved), the blobs to insert, and every hash the row then names.
 */
export function split<T extends MessageRow["data"] | InboxRow["payload"] | Part>(data: T) {
  const pending: Pending = new Map()
  const stored = (
    "files" in data && data.files?.some((file) => !isFileRef(file))
      ? { ...data, files: data.files.map((file) => fileRef(pending, file)) }
      : "content" in data
        ? { ...data, content: data.content.map((part) => storedPartRefs(pending, part)) }
        : "type" in data && data.type === "tool"
          ? storedPartRefs(pending, data)
          : data
  ) as T
  const result = pending.size > 0 ? stored : data
  return { data: result, moved: pending.size > 0, blobs: [...pending.values()], hashes: hashesOf(result) }
}

/**
 * {@link split} for a message row copied into another session by a fork: saves the moved blobs and returns the row
 * to store. Callers record the copy's refs.
 */
export const externalizeRow = Effect.fnUntraced(function* (db: DatabaseService, data: MessageRow["data"]) {
  const result = split(data)
  if (!result.moved) return data
  yield* save(db, result.blobs)
  return result.data
})

/** Records that `owner` references each blob its stored row names, so release keeps them until it lets go. */
export const recordRefs = Effect.fnUntraced(function* (db: DatabaseService, owner: Owner, data: Refs) {
  yield* recordHashes(db, owner, hashesOf(data))
})

/**
 * {@link recordRefs} for the given hashes only, such as the blobs an import took out of its own inline data, so
 * refs it carried in can't keep or expose blobs it never held.
 */
export const recordHashes = Effect.fnUntraced(function* (
  db: DatabaseService,
  owner: Owner,
  hashes: ReadonlySet<string>,
) {
  // A ref whose blob is already gone keeps nothing alive; reads render it as unavailable.
  const found: Array<{ hash: string }> = []
  for (const batch of DatabaseBatch.batches([...hashes], 1))
    found.push(
      ...(yield* db
        .select({ hash: LegacyBlobTable.hash })
        .from(LegacyBlobTable)
        .where(inArray(LegacyBlobTable.hash, batch))
        .all()
        .pipe(Effect.orDie)),
    )
  const refs = found.map(({ hash }) => ({
    session_id: owner.sessionID,
    message_id: owner.messageID,
    hash,
    seq: owner.seq,
  }))
  // The conflict update binds `seq` once more.
  for (const batch of DatabaseBatch.insertBatches(LegacyBlobRefTable, refs, 1))
    yield* db
      .insert(LegacyBlobRefTable)
      .values(batch)
      .onConflictDoUpdate({
        target: [LegacyBlobRefTable.session_id, LegacyBlobRefTable.message_id, LegacyBlobRefTable.hash],
        set: { seq: owner.seq },
      })
      .run()
      .pipe(Effect.orDie)
})

/** Records the refs a rewritten message names and releases the ones it no longer does. */
export const syncRefs = Effect.fnUntraced(function* (db: DatabaseService, owner: Owner, data: Refs) {
  yield* recordRefs(db, owner, data)
  yield* releaseStale(db, owner, hashesOf(data))
})

/**
 * Releases `owner`'s refs to blobs outside `present`. openforge (spec pictures-files): returns the hashes whose blob went
 * with them, whose files the caller may then delete.
 */
export const releaseStale = Effect.fnUntraced(function* (
  db: DatabaseService,
  owner: Pick<Owner, "sessionID" | "messageID">,
  present: ReadonlySet<string>,
) {
  const own = [
    eq(LegacyBlobRefTable.session_id, owner.sessionID),
    eq(LegacyBlobRefTable.message_id, owner.messageID),
  ] as const
  if (present.size === 0) return yield* release(db, ...own)
  const stale = (yield* db
    .select({ hash: LegacyBlobRefTable.hash })
    .from(LegacyBlobRefTable)
    .where(and(...own))
    .all()
    .pipe(Effect.orDie)).flatMap((ref) => (present.has(ref.hash) ? [] : [ref.hash]))
  const gone: string[] = []
  for (const batch of DatabaseBatch.batches(stale, 1, own.length))
    gone.push(...(yield* release(db, ...own, inArray(LegacyBlobRefTable.hash, batch))))
  return gone
})

/** Deletes the matching refs, then every blob among theirs that no ref names anymore; returns those blobs' hashes. */
const release = Effect.fnUntraced(function* (db: DatabaseService, ...where: readonly [SQL, ...SQL[]]) {
  const released = yield* db
    .delete(LegacyBlobRefTable)
    .where(and(...where))
    .returning({ hash: LegacyBlobRefTable.hash })
    .all()
    .pipe(Effect.orDie)
  const gone: string[] = []
  for (const batch of DatabaseBatch.batches([...new Set(released.map((ref) => ref.hash))], 1))
    gone.push(
      ...(yield* db
        .delete(LegacyBlobTable)
        .where(
          and(
            inArray(LegacyBlobTable.hash, batch),
            notExists(
              db
                .select({ one: sql`1` })
                .from(LegacyBlobRefTable)
                .where(eq(LegacyBlobRefTable.hash, LegacyBlobTable.hash)),
            ),
          ),
        )
        .returning({ hash: LegacyBlobTable.hash })
        .all()
        .pipe(
          Effect.orDie,
          Effect.map((rows) => rows.map((row) => row.hash)),
        )),
    )
  return gone
})

/** Releases the blobs a removed message or cancelled inbox row referenced. */
export const releaseMessage = (db: DatabaseService, sessionID: SessionSchema.ID, messageID: SessionMessage.ID) =>
  release(db, eq(LegacyBlobRefTable.session_id, sessionID), eq(LegacyBlobRefTable.message_id, messageID))

/** Releases the blobs referenced at or after `seq`, for a revert. */
export const releaseFrom = (db: DatabaseService, sessionID: SessionSchema.ID, seq: number) =>
  release(db, eq(LegacyBlobRefTable.session_id, sessionID), gte(LegacyBlobRefTable.seq, seq))

/** Releases every blob a deleted session referenced. */
export const releaseSession = (db: DatabaseService, sessionID: SessionSchema.ID) =>
  release(db, eq(LegacyBlobRefTable.session_id, sessionID))
