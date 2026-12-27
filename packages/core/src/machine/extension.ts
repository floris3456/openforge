export * as MachineExtension from "./extension.js"

import { Effect, Schema } from "effect"
import type { Frames } from "./frames.js"
import { FromWorker, Hello, ProcessID, ToWorker } from "./wire.js"

// openforge's messages beside upstream's wire protocol 3, spoken only between openforge and its own `openforge worker`,
// which the command link brings in the same release. A side tells them from the protocol's by `type`, so upstream's
// files stay as they are.

/** A glob as `Glob.scan` takes it, run on the machine. */
const GlobOptions = Schema.Struct({
  cwd: Schema.optionalKey(Schema.String),
  absolute: Schema.optionalKey(Schema.Boolean),
  include: Schema.optionalKey(Schema.Literals(["file", "all"])),
  dot: Schema.optionalKey(Schema.Boolean),
  symlink: Schema.optionalKey(Schema.Boolean),
  ignore: Schema.optionalKey(Schema.Array(Schema.String)),
})

const call = { type: Schema.Literal("x-call"), req: Schema.Number }

/** A call answered by one `x-reply` with the same `req`. */
export const Call = Schema.Union([
  /** The path with every symlink resolved, failing `not_found` when it does not exist. */
  Schema.Struct({ ...call, call: Schema.Literal("realpath"), path: Schema.String }),
  /** The paths matching `pattern`. */
  Schema.Struct({ ...call, call: Schema.Literal("glob"), pattern: Schema.String, options: GlobOptions }),
  /**
   * The registration (JSON) of the machine's terminal program, which its daemon runs and owns for the TUI's terminals;
   * started first when `start`, else "" when none runs.
   */
  Schema.Struct({ ...call, call: Schema.Literal("pty-daemon"), start: Schema.Boolean }),
  /** The path of the search program the worker carries, "" when it carries none. */
  Schema.Struct({ ...call, call: Schema.Literal("rg") }),
])
export type Call = typeof Call.Type

export const Reply = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("x-reply"),
    req: Schema.Number,
    ok: Schema.Literal(true),
    result: Schema.Union([Schema.String, Schema.Array(Schema.String)]),
  }),
  Schema.Struct({
    type: Schema.Literal("x-reply"),
    req: Schema.Number,
    ok: Schema.Literal(false),
    kind: Schema.Literals(["not_found", "failed"]),
    message: Schema.String,
  }),
])
export type Reply = typeof Reply.Type

/** A change as the watcher reports it (`Watcher.Update`). */
export const WatchEvent = Schema.Struct({
  type: Schema.Literals(["create", "update", "delete"]),
  path: Schema.String,
})
export type WatchEvent = typeof WatchEvent.Type

export const ToWorkerExtension = Schema.Union([
  Call,
  /**
   * Starts a process on a terminal of `cols` by `rows`. Its output arrives as protocol `output` frames on `stdout`, its
   * end as `exit`; `stdin`, `attach`, `kill` and `release` work as for any process.
   */
  Schema.Struct({
    type: Schema.Literal("pty"),
    id: ProcessID,
    argv: Schema.Array(Schema.String),
    cwd: Schema.String,
    env: Schema.Record(Schema.String, Schema.String),
    cols: Schema.Int,
    rows: Schema.Int,
  }),
  Schema.Struct({ type: Schema.Literal("resize"), id: ProcessID, cols: Schema.Int, rows: Schema.Int }),
  /**
   * Watches a file, some entries of a directory, or a directory and everything under it, as the watcher's native
   * subscription does (`Watcher.Native`). A second watch with the same `id` replaces the first. `mark` is the last one
   * the home was given for it (`watch-marked`).
   */
  Schema.Struct({
    type: Schema.Literal("watch"),
    id: Schema.String,
    target: Schema.String,
    kind: Schema.Literals(["file", "entries", "directory"]),
    names: Schema.Array(Schema.String),
    ignore: Schema.Array(Schema.String),
    mark: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({ type: Schema.Literal("unwatch"), id: Schema.String }),
  /** Opens a connection to the terminal program's socket, named `sid` by the home; answered by `x-socket-open`. */
  Schema.Struct({ type: Schema.Literal("x-socket"), sid: Schema.String, path: Schema.String }),
  Schema.Struct({ type: Schema.Literal("x-socket-data"), sid: Schema.String, data: Schema.Uint8ArrayFromBase64 }),
  Schema.Struct({ type: Schema.Literal("x-socket-close"), sid: Schema.String }),
  /** Answered with `pong` and the same `n`: how the link knows the machine still answers. */
  Schema.Struct({ type: Schema.Literal("ping"), n: Schema.Number }),
  /**
   * Sent just before the `start` of `id`: the worker also writes that process's output to `path` on the machine, as the
   * tool runner writes a command's output file, so a chat there reads it with its own shell. Nothing is answered: a
   * file it can't write loses its output, not the command.
   */
  Schema.Struct({ type: Schema.Literal("x-output"), id: ProcessID, path: Schema.String }),
  /**
   * Sent just before the `start` of `id`: the worker asks the admission service at `socket` on the machine before the
   * process runs, as the tool runner does (`RunnerAdmission`). Nothing is answered: a service it can't reach lets the
   * process run as without one.
   */
  Schema.Struct({
    type: Schema.Literal("x-admission"),
    id: ProcessID,
    socket: Schema.String,
    command: Schema.Array(Schema.String),
    session: Schema.optional(Schema.String),
    chat: Schema.optional(Schema.String),
    project: Schema.optional(Schema.String),
    track: Schema.optional(Schema.String),
    task: Schema.optional(Schema.String),
    agent: Schema.optional(Schema.String),
    top: Schema.optional(Schema.String),
    topAgent: Schema.optional(Schema.String),
  }),
  /**
   * Sent just before the `start` of `id`: the project's folders that come first on that process's PATH, where they are on
   * this machine (`CommandPath.resolve`). Nothing is answered.
   */
  Schema.Struct({
    type: Schema.Literal("x-path"),
    id: ProcessID,
    base: Schema.optional(Schema.String),
    within: Schema.optional(Schema.String),
    folders: Schema.Array(Schema.String),
  }),
  /**
   * Takes up `ids` from the daemons an earlier release's worker left on this machine for the same service, or one of a
   * release before workers were per service: the worker relays each it finds, and the daemon that runs it serves it
   * until it ends. Answered by one `x-adopted` with the same `req`.
   */
  Schema.Struct({ type: Schema.Literal("x-adopt"), req: Schema.Number, ids: Schema.Array(ProcessID) }),
])
export type ToWorkerExtension = typeof ToWorkerExtension.Type

export const FromWorkerExtension = Schema.Union([
  Reply,
  Schema.Struct({ type: Schema.Literal("watched"), id: Schema.String, events: Schema.Array(WatchEvent) }),
  /** The watch `id` sees changes from now on; `same` when what it covers stands as its `mark` says. */
  Schema.Struct({
    type: Schema.Literal("watch-started"),
    id: Schema.String,
    same: Schema.optionalKey(Schema.Boolean),
  }),
  /** What the watch `id` covers stands as `mark` says, every change up to it told (`WorkerMarks`). */
  Schema.Struct({ type: Schema.Literal("watch-marked"), id: Schema.String, mark: Schema.String }),
  /**
   * A watch that could not start or stopped working, with the reason; `missing` when its folder isn't there. It has
   * ended: the home asks for it again.
   */
  Schema.Struct({
    type: Schema.Literal("watch-failed"),
    id: Schema.String,
    message: Schema.String,
    missing: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({ type: Schema.Literal("pong"), n: Schema.Number }),
  Schema.Struct({ type: Schema.Literal("x-socket-open"), sid: Schema.String }),
  Schema.Struct({ type: Schema.Literal("x-socket-data"), sid: Schema.String, data: Schema.Uint8ArrayFromBase64 }),
  /** The connection ended, with why when it failed. Every connection ends with its link. */
  Schema.Struct({
    type: Schema.Literal("x-socket-closed"),
    sid: Schema.String,
    message: Schema.optionalKey(Schema.String),
  }),
  /** The processes of an `x-adopt` the worker found, as a hello lists them; from now on they are listed as its own. */
  Schema.Struct({ type: Schema.Literal("x-adopted"), req: Schema.Number, processes: Hello.fields.processes }),
])
export type FromWorkerExtension = typeof FromWorkerExtension.Type

/** Everything the home sends a worker of this release. */
export const ToWorkerAny = Schema.Union([ToWorker, ToWorkerExtension])
export type ToWorkerAny = typeof ToWorkerAny.Type

/** Everything a worker of this release sends after its hello. */
export const FromWorkerAny = Schema.Union([FromWorker, FromWorkerExtension])
export type FromWorkerAny = typeof FromWorkerAny.Type

const fromWorkerJson = Schema.fromJsonString(FromWorkerAny)
const toWorkerJson = Schema.fromJsonString(ToWorkerAny)
const helloOrFromWorkerJson = Schema.fromJsonString(Schema.Union([Hello, FromWorkerAny]))
const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8", { fatal: true })

const bytes = (text: string) => encoder.encode(text)

export class Unreadable extends Schema.TaggedError<Unreadable>()("MachineExtension.Unreadable", {}) {}

/** The home's side: reads a worker's frames, sends the home's. */
export const homeCodec: Frames.Codec<FromWorkerAny, ToWorkerAny> = {
  decode: (frame) =>
    Effect.try({ try: () => decoder.decode(frame), catch: () => new Unreadable() }).pipe(
      Effect.flatMap((text) => Schema.decodeEffect(fromWorkerJson)(text)),
      Effect.mapError(() => new Unreadable()),
    ),
  encode: (message) => Schema.encodeEffect(toWorkerJson)(message).pipe(Effect.map(bytes), Effect.orDie),
}

/** The worker's side: reads the home's frames, sends the worker's. */
export const decodeToWorker = (frame: Uint8Array) => Schema.decodeUnknownSync(toWorkerJson)(decoder.decode(frame))
export const encodeFromWorker = (message: FromWorkerAny | Hello) =>
  bytes(Schema.encodeSync(helloOrFromWorkerJson)(message))

/** Whether a message is one of ours rather than the wire protocol's. */
export const isExtension = (message: FromWorkerAny): message is FromWorkerExtension =>
  message.type === "x-reply" ||
  message.type === "watched" ||
  message.type === "watch-started" ||
  message.type === "watch-marked" ||
  message.type === "watch-failed" ||
  message.type === "pong" ||
  message.type === "x-socket-open" ||
  message.type === "x-socket-data" ||
  message.type === "x-socket-closed" ||
  message.type === "x-adopted"
