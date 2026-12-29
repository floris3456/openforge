export * as FileStore from "./file-store.js"

import { createHash } from "node:crypto"
import { open } from "node:fs/promises"
import zlib from "node:zlib"
import { Clock, Duration, Effect, Option, Schema } from "effect"

// A project's file store on CLIProxyPacer as whoever sends files to it uses it (CLIProxyPacer's
// `docs/pacer/FILE-STORE.md`, the contract with the machines): `group` says which files go into one pack, `upload`
// gives an address that takes exactly that pack, and `commit` makes its files count. The bytes go from this computer to
// the place itself. A file is read piece by piece, however large it is. Upload addresses are secrets: none is logged,
// nor put into an error.

/** A file on this computer to lay in the store. */
export interface File {
  readonly path: string
  readonly sha256: string
  readonly size: number
}

/** CLIProxyPacer's answer to one of the store's calls, whatever its status. */
export interface Answer {
  readonly status: number
  /** Seconds its `Retry-After` asks to wait. */
  readonly retryAfter?: number
  readonly body: unknown
}

/** Asks one of the store's calls for the project; it fails with why no answer came. */
export type Call = (name: Name, body: unknown) => Effect.Effect<Answer, string>
export const NAMES = ["group", "upload", "refused", "commit"] as const
export type Name = (typeof NAMES)[number]

/** Why the files are not in the store, and whether the same may go through later. */
export class Failed extends Schema.TaggedError<Failed>()("FileStore.Failed", {
  type: Schema.String,
  message: Schema.String,
  again: Schema.Boolean,
}) {}

/** How long a call or an address that doesn't answer is tried again, from its first failure on. */
export const PATIENCE = Duration.minutes(2)
/** The wait before the next try, when the answer names none. */
const PAUSE = Duration.seconds(2)
/** Parts of one pack sent at once. */
const SENDS = 4
const CHUNK = 1024 * 1024
/** The refusals that pass by themselves, beside every 5xx and 429. */
const PASSES = new Set(["busy", "not_uploaded", "under_way", "place_unavailable", "place_refused", "cpp_down"])

const Group = Schema.Struct({
  project: Schema.String,
  groups: Schema.Array(Schema.Struct({ group: Schema.String, files: Schema.Array(Schema.String) })),
  parts: Schema.optional(Schema.NullOr(Schema.Struct({ from: Schema.Finite, size: Schema.Finite }))),
})
const Headers = Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.String)))
const Upload = Schema.Struct({
  pack: Schema.String,
  address: Schema.optional(Schema.NullOr(Schema.String)),
  headers: Headers,
  resume: Schema.optional(Schema.Boolean),
  parts: Schema.optional(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({ address: Schema.String, headers: Headers, offset: Schema.Finite, size: Schema.Finite }),
      ),
    ),
  ),
})
const Refusal = Schema.Struct({
  error: Schema.Struct({ type: Schema.String, message: Schema.optional(Schema.String) }),
})
const decodeRefusal = Schema.decodeUnknownOption(Refusal)

/** Lays `files` in the store under `folder`, those it has already left out, and is done once they count there. */
export const put = Effect.fn("FileStore.put")(function* (call: Call, files: ReadonlyArray<File>, folder: string) {
  const unique = new Map(files.map((file) => [file.sha256, file]))
  const grouped = yield* ask(
    call,
    "group",
    { files: [...unique.values()].map(({ sha256, size }) => ({ sha256, size, stored: size, folder })) },
    Group,
  )
  for (const { group, files: named } of grouped.groups) {
    const members = named.flatMap((sha256) => unique.get(sha256) ?? [])
    const pack = packOf(members, { project: grouped.project, group, folder })
    const parts = grouped.parts && pack.size >= grouped.parts.from ? grouped.parts.size : undefined
    const sums = yield* reading(() => sumsOf(pack, parts))
    // One more upload of its own for an address that ended or a pack the store doesn't know any more.
    yield* send(call, pack, group, parts, sums).pipe(
      Effect.catchIf(
        (error) => ANEW.has(error.type),
        () => send(call, pack, group, parts, sums),
      ),
    )
  }
})

const ANEW = new Set(["address_ended", "unknown_pack", "pack_wrong"])

const send = Effect.fnUntraced(function* (call: Call, pack: Pack, group: string, part: number | undefined, sums: Sums) {
  const given = yield* ask(
    call,
    "upload",
    {
      size: pack.size,
      kind: "change",
      group,
      sha256: sums.sha256,
      ...(part === undefined ? {} : { part_size: part, part_md5: sums.md5 }),
    },
    Upload,
  )
  const whole = given.address ? [{ address: given.address, headers: given.headers, offset: 0, size: pack.size }] : []
  yield* Effect.forEach(given.parts ?? whole, (one) => sendOne(call, pack, given.pack, one, given.resume !== false), {
    concurrency: SENDS,
    discard: true,
  })
  yield* ask(call, "commit", { pack: given.pack, sha256: sums.sha256, size: pack.size }, Schema.Unknown)
})

/** Sends one address its bytes. A cut one is sent them again, but where the place would have it go on (`resumes`). */
const sendOne = (
  call: Call,
  pack: Pack,
  id: string,
  to: {
    readonly address: string
    readonly headers?: Readonly<Record<string, string>> | null | undefined
    readonly offset: number
    readonly size: number
  },
  resumes: boolean,
) =>
  patiently(
    Effect.gen(function* () {
      const answer = yield* Effect.tryPromise({
        try: async (signal) => {
          const response = await fetch(to.address, {
            method: "PUT",
            headers: { ...to.headers, "content-length": String(to.size) },
            body: streamOf(read(pack, to.offset, to.size)),
            redirect: "manual",
            signal,
            // Node's fetch sends a stream only so; Bun's takes it as it is.
            duplex: "half",
          } as RequestInit)
          return { status: response.status, body: await response.text() }
        },
        // Not the cause's own words: they may hold the address.
        catch: (cause) =>
          cause instanceof Changed
            ? new Failed({ type: "changed", message: cause.message, again: false })
            : new Failed({
                type: resumes ? "address_ended" : "place_away",
                message: "the connection to the file store's place was cut",
                again: true,
              }),
      })
      // 412: it came whole before, and only its answer was lost.
      if ((answer.status >= 200 && answer.status < 300) || answer.status === 412) return
      const said = /<Code>([^<]*)<\/Code>/.exec(answer.body)?.[1] ?? `HTTP ${answer.status}`
      if (answer.status === 404 || answer.status === 410 || said === "ExpiredRequest")
        return yield* new Failed({ type: "address_ended", message: "the upload's address ended", again: true })
      if (answer.status < 500)
        yield* call("refused", { pack: id, status: answer.status, body: answer.body.slice(0, 4_000) }).pipe(
          Effect.ignore,
        )
      return yield* new Failed({
        type: answer.status >= 500 || answer.status === 429 ? "place_away" : "place_refused_it",
        message: `the file store's place refused it (${said})`,
        again: answer.status >= 500 || answer.status === 429,
      })
    }),
    (error) => (error.type === "place_away" ? PAUSE : undefined),
  )

/** One of the store's calls, asked again while its answer says that it passes; its refusal in CLIProxyPacer's words. */
const ask = <A, I>(call: Call, name: Name, body: unknown, schema: Schema.Codec<A, I>) => {
  const waits = new WeakMap<Failed, Duration.Duration>()
  return patiently(
    Effect.gen(function* () {
      const answer = yield* call(name, body).pipe(
        Effect.mapError((why) => {
          const error = new Failed({ type: "unreachable", message: why, again: true })
          waits.set(error, PAUSE)
          return error
        }),
      )
      if (answer.status >= 200 && answer.status < 300)
        return yield* Schema.decodeUnknownEffect(schema)(answer.body).pipe(
          Effect.mapError(
            () => new Failed({ type: "unexpected", message: `its answer to ${name} can't be read`, again: false }),
          ),
        )
      const said = Option.getOrUndefined(decodeRefusal(answer.body))?.error
      const type = said?.type ?? "unexpected"
      const passes = type !== "off" && (answer.status >= 500 || answer.status === 429 || PASSES.has(type))
      const error = new Failed({ type, message: said?.message ?? `HTTP ${answer.status}`, again: passes })
      if (passes) waits.set(error, answer.retryAfter === undefined ? PAUSE : Duration.seconds(answer.retryAfter))
      return yield* error
    }),
    (error) => waits.get(error),
  )
}

/** `effect`, again after each failure `wait` gives a wait for, until {@link PATIENCE} from the first one on is over. */
const patiently = <A>(effect: Effect.Effect<A, Failed>, wait: (error: Failed) => Duration.Duration | undefined) =>
  Effect.gen(function* () {
    let since: number | undefined
    while (true) {
      const result = yield* Effect.result(effect)
      if (result._tag === "Success") return result.success
      const pause = wait(result.failure)
      const now = yield* Clock.currentTimeMillis
      since ??= now
      if (pause === undefined || now + Duration.toMillis(pause) > since + Duration.toMillis(PATIENCE))
        return yield* result.failure
      yield* Effect.sleep(pause)
    }
  })

// ---------------------------------------------------------------- a pack

/** The files' bytes one after the other, then the list of them and the end that says where it is. */
export interface Pack {
  readonly size: number
  readonly pieces: ReadonlyArray<
    { readonly offset: number; readonly size: number } & (
      | { readonly file: File }
      | { readonly bytes: Uint8Array<ArrayBuffer> }
    )
  >
}

interface Sums {
  readonly sha256: string
  /** Each part's, for a pack that goes up in parts. */
  readonly md5: ReadonlyArray<string>
}

/** A file isn't any more what it was when its checksum was taken. */
class Changed extends Error {}

export function packOf(
  files: ReadonlyArray<File>,
  about: { readonly project: string; readonly group: string; readonly folder: string },
): Pack {
  const pieces = files.reduce<{ file: File; offset: number; size: number }[]>((all, file) => {
    const last = all.at(-1)
    return [...all, { file, offset: last ? last.offset + last.size : 0, size: file.size }]
  }, [])
  const offset = files.reduce((sum, file) => sum + file.size, 0)
  const list = zlib.zstdCompressSync(
    JSON.stringify({
      version: 1,
      project: about.project,
      kind: "change",
      group: about.group,
      replaces: [],
      files: pieces.map(({ file, offset }) => ({
        sha256: file.sha256,
        size: file.size,
        offset,
        stored: file.size,
        stored_sha256: file.sha256,
        packing: "none",
        folder: about.folder,
      })),
    }),
  )
  const end = Buffer.alloc(64)
  end.write("CPPACK01", 0, "latin1")
  end.writeBigUInt64LE(BigInt(offset), 8)
  end.writeBigUInt64LE(BigInt(list.byteLength), 16)
  createHash("sha256").update(list).digest().copy(end, 24)
  end.write("CPPACKED", 56, "latin1")
  const bytes = new Uint8Array(Buffer.concat([list, end]))
  return { size: offset + bytes.byteLength, pieces: [...pieces, { bytes, offset, size: bytes.byteLength }] }
}

/** The bytes of a pack from `from` on, `size` of them, as they are read. */
export async function* read(pack: Pack, from: number, size: number): AsyncGenerator<Uint8Array<ArrayBuffer>> {
  for (const piece of pack.pieces) {
    const start = Math.max(from - piece.offset, 0)
    const end = Math.min(from + size - piece.offset, piece.size)
    if (start >= end) continue
    if ("bytes" in piece) {
      yield piece.bytes.subarray(start, end)
      continue
    }
    const handle = await open(piece.file.path, "r")
    try {
      for (let at = start; at < end; ) {
        const chunk = new Uint8Array(Math.min(CHUNK, end - at))
        const { bytesRead } = await handle.read(chunk, 0, chunk.byteLength, at)
        if (bytesRead === 0) throw new Changed("the file changed while it was handed in")
        yield chunk.subarray(0, bytesRead)
        at += bytesRead
      }
    } finally {
      await handle.close()
    }
  }
}

/** The checksums an upload names, each file checked against its own once more: the store takes it at its word. */
async function sumsOf(pack: Pack, part: number | undefined): Promise<Sums> {
  const whole = createHash("sha256")
  const md5: string[] = []
  let current = createHash("md5")
  let filled = 0
  for (const piece of pack.pieces) {
    const own = createHash("sha256")
    for await (const chunk of read(pack, piece.offset, piece.size)) {
      whole.update(chunk)
      own.update(chunk)
      if (part === undefined) continue
      for (let at = 0; at < chunk.byteLength; ) {
        const some = chunk.subarray(at, at + part - filled)
        current.update(some)
        at += some.byteLength
        filled += some.byteLength
        if (filled < part) continue
        md5.push(current.digest("hex"))
        current = createHash("md5")
        filled = 0
      }
    }
    if ("file" in piece && own.digest("hex") !== piece.file.sha256)
      throw new Changed("the file changed while it was handed in")
  }
  if (filled > 0) md5.push(current.digest("hex"))
  return { sha256: whole.digest("hex"), md5 }
}

const reading = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) =>
      new Failed({
        type: cause instanceof Changed ? "changed" : "unreadable",
        message: cause instanceof Error ? cause.message : String(cause),
        again: false,
      }),
  })

const streamOf = (chunks: AsyncGenerator<Uint8Array<ArrayBuffer>>) =>
  new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull: async (controller) => {
      const next = await chunks.next()
      if (next.done) return controller.close()
      controller.enqueue(next.value)
    },
    cancel: async () => void (await chunks.return(undefined)),
  })
