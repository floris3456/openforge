export * as MachineCommand from "./command.js"

import { CrossSpawnSpawner } from "@opencode/util/cross-spawn-spawner"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Global } from "@opencode/util/global"
import crypto from "node:crypto"
import fs from "node:fs"
import { posix } from "node:path"
import { Duplex } from "node:stream"
import {
  Cause,
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Latch,
  Layer,
  PlatformError,
  Queue,
  Schema,
  Scope,
  Stream,
} from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { Environment } from "../environment/index.js"
import { Failed, NotFound, type Files } from "../environment/files.js"
import { KV } from "../kv.js"
import { RipgrepBinary } from "../ripgrep/binary.js"
import { MachineBuilds } from "./builds.js"
import { MachineExtension } from "./extension.js"
import { MachinePlacePath } from "./place-path.js"
import { MachineReason } from "./reason.js"
import { Machine } from "./index.js"
import { Link } from "./link.js"
import { Machines } from "./machines.js"
import { createStdioFrameDecoder, encodeStdioFrame } from "./worker-client.js"

/** How long a call waits for a machine's first link to come up before it fails. */
const WAIT = Duration.minutes(2)
/**
 * How long a call waits for a machine whose link is down: a machine that went away fails a call fast, so the agent can
 * leave it and work on (workspace spec `docs/specs/enter-remote-folder.md`, section 7). A link lost for less than this
 * may be a blip, so a call waits through it; past it, or before a first link, the next attempt that fails is the answer.
 */
const DOWN_WAIT = Duration.seconds(10)
const PING = { interval: Duration.seconds(15), timeout: Duration.seconds(45) }
/** How long the machine has to answer the probe, and the worker to say hello. */
const PROBE_DEADLINE = Duration.seconds(60)
const HELLO_DEADLINE = Duration.seconds(30)
const KEY_PREFIX = "machine.command:"
const SERVICE_KEY = "machine.worker-service"
/** Whether a machine has ever answered since it was added; a machine from before this was kept has none. */
const ANSWERED_PREFIX = "machine.answered:"
/** The longest wait between two tries of a machine that has not answered yet, and that no call waits for. */
const UNANSWERED_RETRY = 10 * 60_000
/** Bytes of a link's stderr kept for the reason it ended. */
const STDERR_TAIL = 4096
const UPLOAD_CHUNK = 256 * 1024
/** How long a watch must have held for its next failure to count as a new one, tried again soon. */
const WATCH_HELD = 60_000
/** The longest wait before a watch the machine couldn't start, or lost, is asked for again. */
const WATCH_RETRY = 60_000
/** How far apart the readers of lost watches look again: what one reads keeps the event loop busy about as long. */
const LOOK_EVERY = Duration.millis(50)
/** How long a reader waits for the rest of its watches to be back, to look once for them all. */
const LOOK_GATHER = 2_000
/** How long after a change its reader may still be reading: a link lost by then has it look again. */
const LOOK_READS = Duration.seconds(15)

export interface Options {
  /** The worker this service brings to a machine of its own system: its own binary, and the release it is. */
  readonly worker?: { readonly file: string; readonly version: string }
  /** How long a call waits for the first link; 2 minutes. */
  readonly wait?: Duration.Input
  /** How long a call waits while the link is down; 10 seconds. */
  readonly downWait?: Duration.Input
  /** How often the link is pinged, and how long it may go unanswered; 15 and 45 seconds. */
  readonly ping?: { readonly interval: Duration.Input; readonly timeout: Duration.Input }
  /** How long a reader told of a change may still be reading; 15 seconds. */
  readonly reads?: Duration.Input
}

/** A machine's link as the TUI and the API show it. */
export type State =
  | { readonly _tag: "Connecting"; readonly since: number }
  | { readonly _tag: "Connected"; readonly since: number }
  /** Lost at `since` (or never up since then), for `reason`; tried again after the backoff. */
  | { readonly _tag: "Reconnecting"; readonly since: number; readonly reason: string }

export class Unreachable extends Schema.TaggedError<Unreachable>()("Machine.Unreachable", {
  machine: Environment.ID,
  since: Schema.Number,
  reason: Schema.String,
}) {
  override get message() {
    return `${this.machine} can't be reached since ${zoned(this.since)} (${this.reason}).`
  }
}

/** The machine's link being down, anywhere in the chain of causes a failure carries. */
export const unreachable = (error: unknown, depth = 0): Unreachable | undefined => {
  if (error instanceof Unreachable) return error
  if (depth > 8 || typeof error !== "object" || error === null) return undefined
  const next = "error" in error && error.error !== undefined ? error.error : "cause" in error ? error.cause : undefined
  return next === undefined ? undefined : unreachable(next, depth + 1)
}

/** A machine's status as it is shown: one reached by a command has no key to pair with, and says how its link is. */
export const status = (commands: Pick<Interface, "get" | "state">, info: Machines.Info): Machines.Status => {
  const id = Environment.ID.make(info.id)
  if (commands.get(id) === undefined || info.status.type === "online") return info.status
  const state = commands.state(id)
  if (state?._tag === "Reconnecting") return { type: "reconnecting", since: state.since, reason: state.reason }
  if (state?._tag === "Connecting") return { type: "connecting", since: state.since }
  return { type: "offline" }
}

/** Why one attempt at a link failed, in the words the person sees. */
class Attempt extends Schema.TaggedError<Attempt>()("MachineCommand.Attempt", {
  reason: Schema.String,
  /** The machine was reached, and no worker can run there. */
  unserved: Schema.optional(Schema.Boolean),
}) {}

/** The link went before its worker said which of an earlier release's processes run. */
class Unanswered extends Schema.TaggedError<Unanswered>()("MachineCommand.Unanswered", {}) {}

/** A process as a worker lists it. */
export type Listed = Machine.Hello["processes"][number]

/** The process of a link that this module, not the driver, answers for: a terminal, a command that outlives the service. */
export interface Owner {
  /** The link is up: `listed` is what its hello says of the process, `restarted` whether the worker is a new one. */
  readonly connected: (listed: Machine.Hello["processes"][number] | undefined, restarted: boolean) => void
  readonly receive: (message: Exclude<Machine.FromWorker, Machine.Hello>) => void
  /** The machine was removed: no link comes back for the process. */
  readonly removed: () => void
}

export interface Interface {
  /** openforge: this service's key, which every worker it starts is for (`worker serve --for`). */
  readonly service: string
  /** Makes `id` a machine reached by `argv`, kept across restarts. */
  readonly set: (id: Environment.ID, argv: ReadonlyArray<string>) => Effect.Effect<void>
  readonly get: (id: Environment.ID) => ReadonlyArray<string> | undefined
  /** Forgets the command, ends its link and tells the owners of its processes, then has all of `onForget` run. */
  readonly remove: (id: Environment.ID) => Effect.Effect<void>
  /**
   * Has `forget` run, until the scope closes, whenever what was learnt under a machine's name holds no more: the machine
   * was removed, or its command reaches another home than before. Whoever keeps something by that name lets it go here,
   * so a machine added again under the name starts anew. They run in the order they came.
   */
  readonly onForget: (forget: (id: Environment.ID) => Effect.Effect<void>) => Effect.Effect<void, never, Scope.Scope>
  /**
   * The machine's environment when it is reached by a command, undefined otherwise. Its calls start the link when it
   * is not up and wait for it for up to `wait`; one that only reads is sent again after a link lost under it.
   */
  readonly environment: (id: Environment.ID) => Effect.Effect<Environment.Interface | undefined>
  readonly state: (id: Environment.ID) => State | undefined
  /**
   * Whether the machine has ever answered since it was added, so whether chats are told of it: one that worked and is
   * down now has. A machine from before this was kept counts as one that has, until a try finds that no worker can run
   * there.
   */
  readonly answered: (id: Environment.ID) => boolean
  /** Starts the links of the machines not known to have answered, which nothing would use before a chat is told. */
  readonly meet: Effect.Effect<void>
  /** Ends the current link, as a dropped connection would. */
  readonly drop: (id: Environment.ID) => Effect.Effect<void>
  /** Waits for the link as a call does: the hello of the link that is up. */
  readonly ready: (id: Environment.ID) => Effect.Effect<Machine.Hello, Unreachable>
  /** Waits for the link however long the machine is away. Fails only once no command reaches the machine any more. */
  readonly reached: (id: Environment.ID) => Effect.Effect<void, Unreachable>
  /**
   * Waits for the link as a call does: what it says of `process`, from its hello, or else taken up by its worker from
   * the one an earlier release left running it; undefined when neither runs it.
   */
  readonly locate: (id: Environment.ID, process: Machine.ProcessID) => Effect.Effect<Listed | undefined, Unreachable>
  /** One of openforge's calls on the machine (`realpath`, `glob`). */
  readonly call: (
    id: Environment.ID,
    call: MachineExtension.Call extends infer C ? (C extends unknown ? Omit<C, "type" | "req"> : never) : never,
  ) => Effect.Effect<string | ReadonlyArray<string>, Unreachable | NotFound | Failed>
  /** Sends on the link that is up; false when there is none. */
  readonly send: (id: Environment.ID, message: MachineExtension.ToWorkerAny) => boolean
  /** Answers for `process` on every link until the scope closes, hiding it from the driver. */
  readonly own: (
    id: Environment.ID,
    process: Machine.ProcessID,
    owner: Owner,
  ) => Effect.Effect<void, never, Scope.Scope>
  /**
   * A connection to a socket on the machine (its terminal program's), carried by the link that is up: it fails at once
   * when none is, and ends with that link.
   */
  readonly socket: (id: Environment.ID, path: string) => Duplex
  /**
   * Watches on the machine until the scope closes, on every link that comes up, telling `listener` what changed. After a
   * time nothing watched, it is told everything changed, unless the machine says nothing did: those with the same
   * `reader` together, one reader after another.
   */
  readonly watch: (
    id: Environment.ID,
    target: Omit<Extract<MachineExtension.ToWorkerExtension, { type: "watch" }>, "type" | "id" | "mark">,
    listener: (events: ReadonlyArray<MachineExtension.WatchEvent>) => void,
    reader?: string,
  ) => Effect.Effect<void, never, Scope.Scope>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/MachineCommand") {}

/**
 * A process the service keeps through its own restart, a chat's shell command (`MachineShell`): named with this prefix,
 * its record under `lastingKey`. A new service's driver leaves one with a record alone, for `MachineShell` to take up.
 */
export const LASTING = "shell-"
export const lastingKey = (process: string) => `machine.lasting:${process}`

const backoff = (attempt: number, longest: number) => (attempt === 0 ? 0 : Math.min(longest, 1000 * 2 ** (attempt - 1)))
/** The wait before attempt `n` after a lost link: at once, then 1, 2, 4 … up to 30 seconds. */
export const delay = (attempt: number) => backoff(attempt, 30_000)

/** Splits a command as a POSIX shell would: words, quotes and backslashes; nothing is expanded. */
export const split = (command: string) => {
  const words: string[] = []
  let word: string | undefined
  let quote: "'" | '"' | undefined
  for (let index = 0; index < command.length; index++) {
    const char = command[index]
    if (quote === "'") {
      if (char === "'") quote = undefined
      else word += char
      continue
    }
    if (char === "\\" && index + 1 < command.length && (quote === undefined || /["\\$`]/.test(command[index + 1]))) {
      word = (word ?? "") + command[++index]
      continue
    }
    if (quote === '"') {
      if (char === '"') quote = undefined
      else word += char
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      word ??= ""
      continue
    }
    if (/\s/.test(char)) {
      if (word !== undefined) words.push(word)
      word = undefined
      continue
    }
    word = (word ?? "") + char
  }
  if (word !== undefined) words.push(word)
  return words
}

/** A connection to a socket on the machine, carried by the link (`x-socket`): what `net.Socket` gives for a local one. */
class Tunnel extends Duplex {
  /** Set once the machine side has gone: closing then sends nothing. */
  private gone = false

  constructor(
    readonly sid: string,
    private readonly send: (message: MachineExtension.ToWorkerAny) => void,
    private readonly forget: () => void,
  ) {
    super({ allowHalfOpen: false })
  }

  /** The machine connected it. */
  opened() {
    this.emit("connect")
  }

  /** The machine side ended it, failing with `message` when given. */
  ended(message?: string) {
    this.gone = true
    if (message !== undefined) return void this.destroy(new Error(message))
    this.push(null)
  }

  /** As `net.Socket`'s: the link, not this connection, keeps the service running. */
  unref() {
    return this
  }

  override _read() {}

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
    if (!this.gone) this.send({ type: "x-socket-data", sid: this.sid, data: new Uint8Array(chunk) })
    callback()
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void) {
    this.forget()
    if (!this.gone) this.send({ type: "x-socket-close", sid: this.sid })
    this.gone = true
    callback(error)
  }
}

interface Up {
  readonly hello: Machine.Hello
  readonly send: (message: MachineExtension.ToWorkerAny) => void
  readonly lost: Deferred.Deferred<void>
  readonly rg: Effect.Effect<string, Error>
  readonly locate: (process: Machine.ProcessID) => Effect.Effect<Listed | undefined, Unanswered>
}

interface Entry {
  argv: ReadonlyArray<string>
  state: State | undefined
  supervisor?: Fiber.Fiber<void>
  up?: Up
  /** Settles with the next link that comes up; replaced each time one does. */
  next: Deferred.Deferred<Up>
  /** Settles when the attempt under way, or the next one, fails; replaced each time one does. */
  failed: Deferred.Deferred<void>
  /** Settles when the machine is removed or its command changes: this entry is no longer its. */
  readonly over: Deferred.Deferred<void>
  /** Open while a call waits: the supervisor then tries at once instead of sitting out its backoff. */
  readonly wanted: Latch.Latch
  /** When a link that had come up was last lost. */
  lost?: number
  environment?: Environment.Interface
  instance?: Machine.Instance
  /** The home folder there, as its last link said. */
  home?: string
  readonly pending: Map<number, Deferred.Deferred<MachineExtension.Reply, Failed>>
  readonly adoptions: Map<number, Deferred.Deferred<ReadonlyArray<Listed>, Unanswered>>
  readonly owned: Map<Machine.ProcessID, Owner>
  /** Connections to sockets on the machine, by their names on the link; they end with it. */
  readonly sockets: Map<string, Tunnel>
  readonly watches: Map<
    string,
    {
      readonly message: Extract<MachineExtension.ToWorkerExtension, { type: "watch" }>
      readonly listener: (events: ReadonlyArray<MachineExtension.WatchEvent>) => void
      readonly reader: string
      /** How often it was asked for: from the second start on, changes may have been missed. */
      asked: number
      /** Failures in a row on this link. */
      failed: number
      /** Since when it sees changes on this link. */
      since?: number
      /** Asked for on this link and not answered yet. */
      asking: boolean
      /** What stood there when its reader was last up to date, as the worker marks it. */
      mark?: string
      /** When its reader last had something to read. */
      told: number
    }
  >
}
type Watch = Entry["watches"] extends Map<string, infer W> ? W : never

const layer = (options: Options) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const machines = yield* Machines.Service
      const kv = yield* KV.Service
      const global = yield* Global.Service
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const ripgrep = yield* RipgrepBinary.Service
      const builds = yield* MachineBuilds.Service
      // This service's own worker on every machine: from an id it keeps and the folder of its data, so another
      // service, or a copy of this one's database in another home, reaches a worker of its own.
      const kept = yield* kv.get(SERVICE_KEY)
      const named = typeof kept === "string" ? kept : crypto.randomUUID()
      if (kept !== named) yield* kv.set(SERVICE_KEY, named)
      const service = crypto.createHash("sha256").update(`${named}\0${global.data}`).digest("hex").slice(0, 12)
      const scope = yield* Effect.scope
      const context = yield* Effect.context<never>()
      const wait = Duration.fromInputUnsafe(options.wait ?? WAIT)
      const downWait = Duration.fromInputUnsafe(options.downWait ?? DOWN_WAIT)
      const ping = {
        interval: Duration.fromInputUnsafe(options.ping?.interval ?? PING.interval),
        timeout: Duration.fromInputUnsafe(options.ping?.timeout ?? PING.timeout),
      }
      const reads = Duration.toMillis(Duration.fromInputUnsafe(options.reads ?? LOOK_READS))
      const entries = new Map<Environment.ID, Entry>()
      const forgets = new Set<(id: Environment.ID) => Effect.Effect<void>>()
      const forget = (id: Environment.ID) =>
        Effect.suspend(() => Effect.forEach([...forgets], (run) => run(id), { discard: true }))
      let req = 0
      let pings = 0

      const entry = (argv: ReadonlyArray<string>): Entry => ({
        argv,
        state: undefined,
        next: Deferred.makeUnsafe(),
        failed: Deferred.makeUnsafe(),
        over: Deferred.makeUnsafe(),
        wanted: Latch.makeUnsafe(false),
        pending: new Map(),
        adoptions: new Map(),
        owned: new Map(),
        sockets: new Map(),
        watches: new Map(),
      })

      const stored = yield* kv.scan({ prefix: KEY_PREFIX, limit: 1000 })
      for (const item of stored.entries) {
        const argv = decodeArgv(item.value)
        if (argv) entries.set(Environment.ID.make(item.key.slice(KEY_PREFIX.length)), entry(argv))
      }

      const answered = new Map<Environment.ID, boolean>()
      for (const item of (yield* kv.scan({ prefix: ANSWERED_PREFIX, limit: 1000 })).entries)
        answered.set(Environment.ID.make(item.key.slice(ANSWERED_PREFIX.length)), item.value === true)
      const note = (id: Environment.ID, value: boolean) =>
        Effect.suspend(() => {
          if (answered.get(id) === value) return Effect.void
          answered.set(id, value)
          return kv.set(`${ANSWERED_PREFIX}${id}`, value)
        })

      // Runs `<command> sh` with `script` on its stdin, then `after` once the script has printed `ready`: arguments after
      // the command are one plain word, so they pass unchanged through docker exec, ssh and the remote login shell.
      const shell = (argv: ReadonlyArray<string>, script: string, after?: Stream.Stream<Uint8Array>) =>
        Effect.scoped(
          Effect.gen(function* () {
            const input = yield* Queue.unbounded<Uint8Array, Cause.Done>()
            yield* Queue.offer(input, new TextEncoder().encode(`${script}\n`))
            if (!after) yield* Queue.end(input)
            const handle = yield* spawner.spawn(
              ChildProcess.make(argv[0] ?? "", [...argv.slice(1), "sh"], {
                stdin: Stream.fromQueue(input),
                stdout: "pipe",
                stderr: "pipe",
              }),
            )
            const stderr = yield* collect(handle.stderr).pipe(Effect.forkScoped)
            const seen = { text: "", sent: false }
            // What follows the script waits until the shell has read all of it: `dash` reads ahead on a pipe.
            const stdout = yield* handle.stdout.pipe(
              Stream.decodeText(),
              Stream.runForEach((chunk) =>
                Effect.gen(function* () {
                  seen.text += chunk
                  if (!after || seen.sent || !seen.text.includes("ready\n")) return
                  seen.sent = true
                  yield* Stream.runForEach(after, (bytes) => Queue.offer(input, bytes)).pipe(
                    Effect.andThen(Queue.end(input)),
                    Effect.forkScoped,
                  )
                }),
              ),
              Effect.forkScoped,
            )
            const code = yield* handle.exitCode
            yield* Fiber.join(stdout).pipe(Effect.ignore)
            const errors = yield* Fiber.join(stderr).pipe(Effect.orElseSucceed(() => ""))
            if (code !== 0)
              return yield* new Attempt({ reason: MachineReason.said(errors) ?? MachineReason.silent(argv, code) })
            return seen.text
          }),
        ).pipe(
          Effect.catch((error) =>
            Effect.fail(error instanceof Attempt ? error : new Attempt({ reason: error.message })),
          ),
        )

      // Brings a file, this release's worker or ripgrep, to `target` on the machine.
      const bring = (argv: ReadonlyArray<string>, file: string, target: string) =>
        Effect.gen(function* () {
          const size = fs.statSync(file).size
          const part = `${target}.${crypto.randomUUID()}.part`
          yield* shell(
            argv,
            `umask 022; mkdir -p ${quote(posix.dirname(target))} && echo ready && exec cat > ${quote(part)}`,
            Stream.fromAsyncIterable(fs.createReadStream(file, { highWaterMark: UPLOAD_CHUNK }), (cause) =>
              PlatformError.systemError({ _tag: "Unknown", module: "MachineCommand", method: "bring", cause }),
            ).pipe(
              Stream.map((chunk) => new Uint8Array(chunk as Buffer)),
              Stream.orDie,
            ),
          )
          yield* shell(
            argv,
            [
              `p=${quote(part)}`,
              `[ "$(wc -c < "$p" | tr -d ' ')" = "${size}" ] || { rm -f "$p"; echo "the upload of ${posix.basename(target)} was cut short" >&2; exit 1; }`,
              `chmod 755 "$p" && mv -f "$p" ${quote(target)}`,
            ].join("\n"),
          )
        })

      // The program this release runs as a worker on the machine's system: this one, or the one published for it.
      const build = (facts: Facts, own: string) =>
        sameSystem(facts)
          ? Effect.succeed(own)
          : builds.get(systemOf(facts)).pipe(
              Effect.mapError((error) => {
                const again =
                  error.next !== undefined
                    ? `; tried again from ${zoned(error.next)}`
                    : error.never
                      ? ""
                      : "; not tried again before openforge starts anew"
                return new Attempt({
                  reason: `the machine runs ${facts.os} ${facts.arch}, and ${error.reason}${again}`,
                  unserved: error.never,
                })
              }),
            )

      // One link, from the probe until it is lost. Fails with why it could not come up, or ends with why it went down.
      const attempt = (id: Environment.ID, current: Entry) =>
        Effect.scoped(
          Effect.gen(function* () {
            const linked = yield* Effect.scope
            const argv = current.argv
            const version = options.worker?.version ?? "local"
            const answer = yield* shell(argv, probe(version)).pipe(
              Effect.timeoutOrElse({
                duration: PROBE_DEADLINE,
                orElse: () => Effect.fail(new Attempt({ reason: "the machine did not answer within 60 seconds" })),
              }),
            )
            const facts = parseFacts(answer)
            // The command ended well, but no shell of the machine's answered: that says nothing of its system.
            if (!facts.os)
              return yield* new Attempt({ reason: MachineReason.said(answer) ?? MachineReason.silent(argv, 0) })
            const worker = posix.join(MachinePlacePath.workerData(facts.home), version, "openforge")
            if (!facts.worker) {
              if (!options.worker)
                return yield* new Attempt({
                  reason: `${worker} is missing and this service, run from source, has no worker binary to bring`,
                })
              yield* bring(argv, yield* build(facts, options.worker.file), worker)
            }
            // Found once per link, by its first search: the machine's own, or the one its worker carries.
            const rg = yield* Effect.cached(
              facts.rg
                ? Effect.succeed(facts.rg)
                : call(id, { call: "rg" }).pipe(
                    Effect.map(String),
                    Effect.flatMap((carried) =>
                      carried
                        ? Effect.succeed(carried)
                        : bringRipgrep(id, argv, facts, posix.join(posix.dirname(worker), "rg")),
                    ),
                  ),
            )

            const input = yield* Queue.unbounded<Uint8Array, Cause.Done>()
            // openforge: the machine's name, which the worker gives every process it starts (OPENFORGE_MACHINE).
            yield* Queue.offer(
              input,
              new TextEncoder().encode(`exec ${quote(worker)} worker stdio --for ${service} --machine ${quote(id)}\n`),
            )
            const handle = yield* spawner
              .spawn(
                ChildProcess.make(argv[0] ?? "", [...argv.slice(1), "sh"], {
                  stdin: Stream.fromQueue(input),
                  stdout: "pipe",
                  stderr: "pipe",
                }),
              )
              .pipe(Effect.mapError((error) => new Attempt({ reason: error.message })))
            const stderr = { text: "" }
            yield* handle.stderr.pipe(
              Stream.decodeText(),
              Stream.runForEach((chunk) =>
                Effect.sync(() => {
                  stderr.text = (stderr.text + chunk).slice(-STDERR_TAIL)
                }),
              ),
              Effect.ignore,
              Effect.forkScoped,
            )
            const reason = (fallback: string) => MachineReason.said(stderr.text) ?? fallback
            const decoder = createStdioFrameDecoder()
            const frames = yield* handle.stdout.pipe(
              Stream.mapError(() => new Link.Refused()),
              Stream.flatMap((chunk) => Stream.fromArrayEffect(Effect.fromResult(decoder.push(chunk)))),
              Stream.toPull,
            )
            const first = yield* frames.pipe(
              Effect.timeoutOrElse({
                duration: HELLO_DEADLINE,
                orElse: () =>
                  Effect.fail(
                    new Attempt({
                      reason: reason(
                        `the machine answered, but openforge's worker there did not within ${Duration.toSeconds(HELLO_DEADLINE)} seconds`,
                      ),
                    }),
                  ),
              }),
              Effect.mapError((error) =>
                error instanceof Attempt
                  ? error
                  : new Attempt({ reason: reason("the machine answered, but openforge's worker there ended at once") }),
              ),
            )
            const parsed = Link.parseHello(first[0] ?? new Uint8Array())
            if (parsed._tag === "Rejected") {
              yield* machines.refuse(id, parsed.reason)
              return yield* new Attempt({ reason: Machine.describeRefusal(parsed.reason) })
            }
            const hello = parsed.hello
            const restarted = current.instance !== undefined && current.instance !== hello.instance
            current.instance = hello.instance
            // Beside the link: what lets go may still call the machine, which waits for this link.
            if (current.home !== undefined && current.home !== hello.home) yield* forget(id).pipe(Effect.forkIn(scope))
            current.home = hello.home
            const send = (message: MachineExtension.ToWorkerAny) =>
              Effect.runSync(
                MachineExtension.homeCodec.encode(message).pipe(
                  Effect.flatMap((bytes) => Effect.fromResult(encodeStdioFrame(bytes))),
                  Effect.flatMap((frame) => Queue.offer(input, frame)),
                  Effect.ignore,
                ),
              )
            // openforge: a process this service keeps (a lasting one) that the worker doesn't list may run in the
            // daemon an earlier release's worker left on the machine; asked for by id, this worker takes it up.
            const adopted = new Map<Machine.ProcessID, Listed>()
            const asked = new Set<Machine.ProcessID>()
            const adopt = (ids: ReadonlyArray<Machine.ProcessID>) =>
              Effect.gen(function* () {
                if (ids.length === 0) return
                ids.forEach((process) => asked.add(process))
                const sent = ++req
                const answer = Deferred.makeUnsafe<ReadonlyArray<Listed>, Unanswered>()
                current.adoptions.set(sent, answer)
                send({ type: "x-adopt", req: sent, ids })
                // However long it takes: a process counts as gone only once the worker says it isn't there.
                const found = yield* Deferred.await(answer).pipe(
                  Effect.ensuring(Effect.sync(() => current.adoptions.delete(sent))),
                )
                for (const listed of found) adopted.set(listed.id, listed)
              })
            const missing = [...current.owned.keys()].filter(
              (process) => process.startsWith(LASTING) && !hello.processes.some((listed) => listed.id === process),
            )
            const batch = Deferred.makeUnsafe<void, Unanswered>()
            const locate = (process: Machine.ProcessID) =>
              Effect.gen(function* () {
                const listed = hello.processes.find((entry) => entry.id === process)
                if (listed) return listed
                yield* Deferred.await(batch)
                if (!adopted.has(process) && !asked.has(process) && process.startsWith(LASTING)) yield* adopt([process])
                return adopted.get(process)
              })
            const up: Up = { hello, send, lost: yield* Deferred.make<void>(), rg, locate }
            const core = yield* Queue.unbounded<Exclude<Machine.FromWorker, Machine.Hello>, Cause.Done>()
            let heard = yield* Clock.currentTimeMillis
            // Readers that have to look again, with the watches they look for.
            const looks = new Map<string, { readonly since: number; readonly watches: Set<Watch> }>()
            const looking = Latch.makeUnsafe(false)
            yield* Effect.addFinalizer(() =>
              Effect.gen(function* () {
                const now = yield* Clock.currentTimeMillis
                // A reader that hasn't looked yet, or may have been reading as the link went, looks on the next one.
                for (const look of looks.values()) for (const watch of look.watches) watch.mark = undefined
                for (const watch of current.watches.values()) if (now - watch.told < reads) watch.mark = undefined
              }),
            )
            const looker = Effect.gen(function* () {
              while (true) {
                yield* looking.await
                const now = yield* Clock.currentTimeMillis
                const asking = new Set(
                  [...current.watches.values()].flatMap((watch) => (watch.asking ? [watch.reader] : [])),
                )
                const next = [...looks].find(([reader, look]) => !asking.has(reader) || now - look.since > LOOK_GATHER)
                if (next) {
                  looks.delete(next[0])
                  for (const watch of next[1].watches) {
                    if (current.watches.get(watch.message.id) !== watch) continue
                    watch.told = now
                    watch.listener(everything(watch.message))
                  }
                }
                if (looks.size === 0) looking.closeUnsafe()
                yield* Effect.sleep(LOOK_EVERY)
              }
            })
            yield* looker.pipe(Effect.forkScoped)
            const route = (message: MachineExtension.FromWorkerAny) =>
              Effect.gen(function* () {
                heard = yield* Clock.currentTimeMillis
                if (message.type === "hello") return
                if (message.type === "x-reply") {
                  const waiting = current.pending.get(message.req)
                  if (waiting) Deferred.doneUnsafe(waiting, Exit.succeed(message))
                  return
                }
                if (message.type === "x-adopted") {
                  const waiting = current.adoptions.get(message.req)
                  if (waiting) Deferred.doneUnsafe(waiting, Exit.succeed(message.processes))
                  return
                }
                if (message.type === "watched") {
                  const watch = current.watches.get(message.id)
                  if (!watch) return
                  watch.told = heard
                  watch.listener(message.events)
                  return
                }
                if (message.type === "watch-started") {
                  const watch = current.watches.get(message.id)
                  if (!watch) return
                  watch.since = heard
                  watch.asking = false
                  if (watch.failed > 0)
                    yield* Effect.logInfo("machine watch back", { machine: id, path: watch.message.target })
                  // What changed while nothing watched is unknown: its reader looks again, unless nothing did.
                  if (watch.asked === 1 || message.same) return
                  const look = looks.get(watch.reader) ?? { since: heard, watches: new Set() }
                  looks.set(watch.reader, look)
                  look.watches.add(watch)
                  looking.openUnsafe()
                  return
                }
                if (message.type === "watch-marked") {
                  const watch = current.watches.get(message.id)
                  if (watch) watch.mark = message.mark
                  return
                }
                if (message.type === "watch-failed") {
                  const watch = current.watches.get(message.id)
                  if (!watch) return
                  const since = watch.since
                  watch.since = undefined
                  watch.asking = false
                  watch.mark = undefined
                  if (since !== undefined && heard - since > WATCH_HELD) watch.failed = 0
                  // A folder that was never there is no fault: its reader watches for it from above, too.
                  const log = since === undefined && message.missing ? Effect.logInfo : Effect.logWarning
                  // Once per loss, not per try.
                  if (since !== undefined || watch.failed === 0)
                    yield* log(since === undefined ? "machine watch can't start" : "machine watch lost", {
                      machine: id,
                      path: watch.message.target,
                      reason: message.message,
                    })
                  yield* Effect.sleep(Duration.millis(Math.min(WATCH_RETRY, 1000 * 2 ** watch.failed++))).pipe(
                    Effect.andThen(Effect.sync(() => current.watches.get(message.id) === watch && ask(watch, send))),
                    Effect.forkIn(linked),
                  )
                  return
                }
                if (message.type === "pong") return
                if (message.type === "x-socket-open") return current.sockets.get(message.sid)?.opened()
                if (message.type === "x-socket-data") return void current.sockets.get(message.sid)?.push(message.data)
                if (message.type === "x-socket-closed") return current.sockets.get(message.sid)?.ended(message.message)
                const owner = "id" in message ? current.owned.get(message.id) : undefined
                if (owner) return owner.receive(message)
                // A lasting process no one has taken up yet is asked for again from where it was, once someone does.
                if ("id" in message && message.id.startsWith(LASTING)) return
                yield* Queue.offer(core, message)
              })
            const reader = Stream.fromPull(Effect.succeed(frames)).pipe(
              Stream.prepend(first.slice(1)),
              Stream.mapEffect((bytes) => MachineExtension.homeCodec.decode(bytes)),
              Stream.runForEach(route),
              Effect.exit,
              Effect.map(() => reason("the link ended")),
            )
            const pinger = Effect.gen(function* () {
              while (true) {
                yield* Effect.sleep(ping.interval)
                const now = yield* Clock.currentTimeMillis
                if (now - heard > Duration.toMillis(ping.timeout)) return "the machine stopped answering"
                send({ type: "ping", n: ++pings })
              }
            })

            // Lasting processes with a record are left for `MachineShell`; the driver stops every other it doesn't know.
            const lasting = new Set<string>()
            for (const listed of hello.processes)
              if (listed.id.startsWith(LASTING) && (yield* kv.get(lastingKey(listed.id))) !== undefined)
                lasting.add(listed.id)
            const connection: Machine.Connection = {
              hello: {
                ...hello,
                processes: hello.processes.filter((listed) => !current.owned.has(listed.id) && !lasting.has(listed.id)),
              },
              send,
              messages: Stream.fromQueue(core),
            }
            // Started at once, so the driver serves the connection before any call is told the link is up.
            const served = yield* machines
              .connect(id, connection)
              .pipe(Effect.ignore, Effect.forkScoped({ startImmediately: true }))
            const now = yield* Clock.currentTimeMillis
            current.up = up
            current.state = { _tag: "Connected", since: now }
            yield* note(id, true)
            for (const [process, owner] of current.owned)
              if (!missing.includes(process))
                owner.connected(
                  hello.processes.find((listed) => listed.id === process),
                  restarted,
                )
            // Asked once the reader runs, which brings the answer; until then `locate` waits for it.
            yield* adopt(missing).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  for (const process of missing) current.owned.get(process)?.connected(adopted.get(process), restarted)
                }),
              ),
              Effect.onExit((exit) =>
                Deferred.done(batch, Exit.isSuccess(exit) ? Exit.void : Exit.fail(new Unanswered())),
              ),
              Effect.ignore,
              Effect.forkScoped,
            )
            for (const watch of current.watches.values()) {
              watch.failed = 0
              ask(watch, send)
            }
            // Replaced before it is settled: a waiter it wakes at once and that waits again (this link went meanwhile)
            // waits for the next link, not for this one again.
            const waited = current.next
            current.next = Deferred.makeUnsafe()
            Deferred.doneUnsafe(waited, Exit.succeed(up))
            const ended = yield* Effect.raceAll([
              reader,
              pinger,
              Deferred.await(up.lost).pipe(Effect.as("the link was dropped")),
            ])
            // Lost before the driver hears of it, so no call is handed this link once the driver no longer has it.
            Deferred.doneUnsafe(up.lost, Exit.void)
            yield* Queue.end(core)
            yield* Fiber.join(served)
            return ended
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                current.up = undefined
                current.pending.forEach((waiting) =>
                  Deferred.doneUnsafe(
                    waiting,
                    Exit.fail(new Failed({ path: "", cause: new Machine.Unknown({ machine: id }) })),
                  ),
                )
                current.pending.clear()
                current.adoptions.forEach((waiting) => Deferred.doneUnsafe(waiting, Exit.fail(new Unanswered())))
                current.adoptions.clear()
                const sockets = [...current.sockets.values()]
                current.sockets.clear()
                sockets.forEach((socket) => socket.ended("the machine's link ended"))
              }),
            ),
          ),
        )

      // A worker run from source carries no search program: one of this system gets this computer's.
      const bringRipgrep = (id: Environment.ID, argv: ReadonlyArray<string>, facts: Facts, target: string) =>
        Effect.gen(function* () {
          if (!sameSystem(facts)) return yield* Effect.fail(new Error(`${id} has no ripgrep`))
          yield* bring(argv, yield* ripgrep.filepath, target)
          return target
        })

      // Keeps the machine's link up for the life of the service once something has used it.
      const supervise = (id: Environment.ID, current: Entry) =>
        Effect.gen(function* () {
          let tries = 0
          while (entries.get(id) === current) {
            const started = yield* Clock.currentTimeMillis
            if (current.state === undefined) current.state = { _tag: "Connecting", since: started }
            const exit = yield* attempt(id, current).pipe(Effect.exit)
            const now = yield* Clock.currentTimeMillis
            const failure = Exit.isSuccess(exit) ? undefined : Cause.squash(exit.cause)
            const reason = Exit.isSuccess(exit)
              ? exit.value
              : failure instanceof Attempt
                ? failure.reason
                : String(failure)
            // A machine from before this was kept: found to be none a chat can use. One merely away stays as it was.
            if (!answered.has(id) && failure instanceof Attempt && failure.unserved) yield* note(id, false)
            const wasUp = current.state?._tag === "Connected"
            if (wasUp) {
              tries = 0
              current.lost = now
            }
            current.state = {
              _tag: "Reconnecting",
              since: current.state?._tag === "Reconnecting" ? current.state.since : wasUp ? now : started,
              reason,
            }
            yield* Effect.logWarning("machine link down", { machine: id, reason })
            // A call that comes while the machine is down has it tried again now: one that is back is used at once.
            current.wanted.closeUnsafe()
            const failed = current.failed
            current.failed = Deferred.makeUnsafe()
            Deferred.doneUnsafe(failed, Exit.void)
            yield* Effect.race(
              Effect.sleep(Duration.millis(answered.get(id) ? delay(tries++) : backoff(tries++, UNANSWERED_RETRY))),
              current.wanted.await,
            )
          }
        })

      const ensure = (id: Environment.ID, current: Entry) => {
        if (current.supervisor) return
        current.supervisor = Effect.runSyncWith(context)(supervise(id, current).pipe(Effect.forkIn(scope)))
      }

      const down = (id: Environment.ID, current: Entry) =>
        Effect.map(
          Clock.currentTimeMillis,
          (now) =>
            new Unreachable({
              machine: id,
              since: current.state?.since ?? now,
              reason:
                current.state?._tag === "Reconnecting" ? current.state.reason : "the link did not come up in time",
            }),
        )

      const blip = (current: Entry) =>
        Effect.map(
          Clock.currentTimeMillis,
          (now) => current.lost !== undefined && now - current.lost < Duration.toMillis(downWait),
        )

      const ready = (id: Environment.ID) =>
        Effect.suspend((): Effect.Effect<Up, Unreachable> => {
          const current = entries.get(id)
          if (!current)
            return Effect.fail(new Unreachable({ machine: id, since: Date.now(), reason: "no command reaches it" }))
          ensure(id, current)
          // A link that is going is never handed out: what it would carry is waited for on the next one.
          if (current.up && !Deferred.isDoneUnsafe(current.up.lost)) return Effect.succeed(current.up)
          // The attempt that fails while the call waits is the answer, except for a link lost just now, which may be back
          // with one of the next: those keep their backoff.
          const refused: Effect.Effect<never, Unreachable> = Effect.gen(function* () {
            while (true) {
              if (!(yield* blip(current))) current.wanted.openUnsafe()
              yield* Deferred.await(current.failed)
              if (!(yield* blip(current))) return yield* yield* down(id, current)
            }
          })
          // A link coming up for the first time is waited for up to `wait`; one that is down, up to `downWait`.
          const waitFor = (spent: Duration.Duration): Effect.Effect<Up, Unreachable> =>
            Deferred.await(current.next).pipe(
              Effect.timeoutOrElse({
                duration: Duration.min(downWait, Duration.subtract(wait, spent)),
                orElse: () => {
                  const next = Duration.sum(spent, downWait)
                  return current.state?._tag !== "Reconnecting" && Duration.isLessThan(next, wait)
                    ? waitFor(next)
                    : Effect.flatMap(down(id, current), Effect.fail)
                },
              }),
            )
          return Effect.raceFirst(waitFor(Duration.zero), refused)
        })

      const reached: Interface["reached"] = (id) =>
        Effect.suspend(() => {
          const current = entries.get(id)
          if (!current)
            return Effect.fail(new Unreachable({ machine: id, since: Date.now(), reason: "no command reaches it" }))
          ensure(id, current)
          if (current.up && !Deferred.isDoneUnsafe(current.up.lost)) return Effect.void
          return Effect.raceFirst(
            Effect.as(Deferred.await(current.next), true),
            Effect.as(Deferred.await(current.over), false),
          ).pipe(Effect.flatMap((up) => (up ? Effect.void : reached(id))))
        })

      const locate: Interface["locate"] = (id, process) =>
        ready(id).pipe(
          Effect.flatMap((up) => up.locate(process)),
          Effect.catchTag("MachineCommand.Unanswered", () => locate(id, process)),
        )

      const call: Interface["call"] = (id, request) =>
        Effect.gen(function* () {
          const path = "path" in request ? request.path : "options" in request ? (request.options.cwd ?? "") : ""
          const up = yield* ready(id).pipe(Effect.mapError((cause) => new Failed({ path, cause })))
          const current = entries.get(id)!
          const sent = ++req
          const reply = Deferred.makeUnsafe<MachineExtension.Reply, Failed>()
          current.pending.set(sent, reply)
          up.send({ type: "x-call", req: sent, ...request } as MachineExtension.Call)
          const answer = yield* Deferred.await(reply).pipe(
            Effect.ensuring(Effect.sync(() => current.pending.delete(sent))),
          )
          if (answer.ok) return answer.result
          if (answer.kind === "not_found") return yield* new NotFound({ path })
          return yield* new Failed({ path, cause: new Error(answer.message) })
        })

      const environment = (id: Environment.ID, current: Entry) =>
        Effect.gen(function* () {
          if (current.environment) return current.environment
          const raw = yield* machines.get(id)
          const waitFor = (path: string) => ready(id).pipe(Effect.mapError((cause) => new Failed({ path, cause })))
          // A read lost with its link is asked again once a link is back; anything else reports the loss.
          const read = <A, E>(path: string, run: () => Effect.Effect<A, E | Failed>) =>
            waitFor(path).pipe(
              Effect.andThen(Effect.suspend(run)),
              Effect.retry({
                times: 1,
                while: (error) =>
                  error instanceof Failed &&
                  (error.cause instanceof Machine.Unknown || error.cause instanceof Machine.NotSent),
              }),
            )
          // A change the link never sent (its link went as it was handed out) is sent on the next link, which a
          // machine that is down fails within `downWait`.
          const write = <A, E>(path: string, run: () => Effect.Effect<A, E | Failed>) =>
            waitFor(path).pipe(
              Effect.andThen(Effect.suspend(run)),
              Effect.retry({
                times: 1,
                while: (error) => error instanceof Failed && error.cause instanceof Machine.NotSent,
              }),
            )
          const overrides: Files = {
            read: (path, range) => read(path, () => raw.files.read(path, range)),
            stat: (path) => read(path, () => raw.files.stat(path)),
            list: (path) => read(path, () => raw.files.list(path)),
            realpath: (path) =>
              read(path, () =>
                call(id, { call: "realpath", path }).pipe(
                  Effect.map(String),
                  Effect.catchTag("Machine.Unreachable", (cause) => Effect.fail(new Failed({ path, cause }))),
                ),
              ),
            write: (path, bytes) => write(path, () => raw.files.write(path, bytes)),
            append: (path, bytes) => write(path, () => raw.files.append(path, bytes)),
            remove: (path) => write(path, () => raw.files.remove(path)),
            mkdir: (path) => write(path, () => raw.files.mkdir(path)),
            move: (from, to) => write(from, () => raw.files.move(from, to)),
            stream: raw.files.stream,
          }
          // A start the link never sent is sent on the next link, as a change is.
          const spawn = ChildProcessSpawner.make((command) =>
            ready(id).pipe(
              Effect.mapError((cause) =>
                PlatformError.systemError({
                  _tag: "Unknown",
                  module: "Machine",
                  method: "spawn",
                  description: cause.message,
                  cause,
                }),
              ),
              Effect.andThen(raw.spawner.spawn(command)),
              Effect.retry({
                times: 1,
                while: (error) => error.reason.cause instanceof Machine.NotSent,
              }),
            ),
          )
          const made = Environment.make(id, {
            spawner: spawn,
            overrides,
            options: {
              home: ready(id).pipe(Effect.map((up) => up.hello.home)),
              shell: ready(id).pipe(Effect.map((up) => Machine.rules(up.hello).shell)),
              rg: ready(id).pipe(Effect.flatMap((up) => up.rg)),
            },
          })
          const wrapped: Environment.Interface = {
            ...made,
            get path() {
              return raw.path
            },
          }
          current.environment = wrapped
          return wrapped
        })

      return Service.of({
        service,
        set: Effect.fn("MachineCommand.set")(function* (id, argv) {
          yield* kv.set(`${KEY_PREFIX}${id}`, { argv: [...argv] })
          const previous = entries.get(id)
          if (!previous) yield* note(id, false)
          if (previous && previous.argv.length === argv.length && previous.argv.every((word, i) => word === argv[i]))
            return
          if (previous?.supervisor) yield* Fiber.interrupt(previous.supervisor)
          // What is owned and watched there carries over to the new command, which may reach the same worker.
          entries.set(
            id,
            previous
              ? {
                  ...entry(argv),
                  owned: previous.owned,
                  sockets: previous.sockets,
                  watches: previous.watches,
                  home: previous.home,
                }
              : entry(argv),
          )
          if (previous) Deferred.doneUnsafe(previous.over, Exit.void)
        }),
        get: (id) => entries.get(id)?.argv,
        remove: Effect.fn("MachineCommand.remove")(function* (id) {
          yield* kv.remove(`${KEY_PREFIX}${id}`)
          yield* kv.remove(`${ANSWERED_PREFIX}${id}`)
          answered.delete(id)
          const previous = entries.get(id)
          entries.delete(id)
          if (previous) Deferred.doneUnsafe(previous.over, Exit.void)
          if (previous?.supervisor) yield* Fiber.interrupt(previous.supervisor)
          for (const owner of previous ? [...previous.owned.values()] : []) owner.removed()
          yield* forget(id)
        }),
        onForget: (run) =>
          Effect.acquireRelease(
            Effect.sync(() => forgets.add(run)),
            () => Effect.sync(() => forgets.delete(run)),
          ).pipe(Effect.asVoid),
        environment: Effect.fn("MachineCommand.environment")(function* (id) {
          const current = entries.get(id)
          if (!current) return undefined
          return yield* environment(id, current).pipe(Effect.orElseSucceed(() => undefined))
        }),
        state: (id) => entries.get(id)?.state,
        answered: (id) => answered.get(id) !== false,
        meet: Effect.sync(() => {
          for (const [id, current] of entries) if (!answered.get(id)) ensure(id, current)
        }),
        drop: Effect.fn("MachineCommand.drop")(function* (id) {
          const up = entries.get(id)?.up
          if (up) yield* Deferred.succeed(up.lost, undefined)
        }),
        ready: (id) => Effect.map(ready(id), (up) => up.hello),
        reached,
        locate,
        call,
        send: (id, message) => {
          const up = entries.get(id)?.up
          if (!up) return false
          up.send(message)
          return true
        },
        own: (id, process, owner) =>
          Effect.acquireRelease(
            Effect.sync(() => {
              entries.get(id)?.owned.set(process, owner)
            }),
            () => Effect.sync(() => entries.get(id)?.owned.delete(process)),
          ),
        socket: (id, path) => {
          const current = entries.get(id)
          const sid = crypto.randomUUID()
          const tunnel: Tunnel = new Tunnel(
            sid,
            (message) => current?.up?.send(message),
            () => {
              if (current?.sockets.get(sid) === tunnel) current.sockets.delete(sid)
            },
          )
          if (!current?.up) {
            process.nextTick(() => tunnel.ended(`${id} is not connected`))
            return tunnel
          }
          current.sockets.set(sid, tunnel)
          current.up.send({ type: "x-socket", sid, path })
          return tunnel
        },
        watch: (id, target, listener, reader) =>
          Effect.acquireRelease(
            Effect.gen(function* () {
              const current = entries.get(id)
              if (!current) return undefined
              const message = { type: "watch" as const, id: crypto.randomUUID(), ...target }
              const watch: Watch = {
                message,
                listener,
                reader: reader ?? message.id,
                asked: 0,
                failed: 0,
                asking: false,
                told: yield* Clock.currentTimeMillis,
              }
              current.watches.set(message.id, watch)
              if (current.up) ask(watch, current.up.send)
              return message.id
            }),
            (watch) =>
              Effect.sync(() => {
                const current = entries.get(id)
                if (!watch || !current) return
                current.watches.delete(watch)
                current.up?.send({ type: "unwatch", id: watch })
              }),
          ).pipe(Effect.asVoid),
      })
    }),
  )

export const configured = (options: Options = {}) =>
  makeGlobalNode({
    service: Service,
    layer: layer(options),
    deps: [Machines.node, KV.node, Global.node, CrossSpawnSpawner.node, RipgrepBinary.node, MachineBuilds.node],
  })

export const node = configured()

const ask = (watch: Watch, send: Up["send"]) => {
  watch.asked++
  watch.since = undefined
  watch.asking = true
  send(watch.mark === undefined ? watch.message : { ...watch.message, mark: watch.mark })
}

/** Everything a watch is for, as changed. */
const everything = (watch: Watch["message"]): ReadonlyArray<MachineExtension.WatchEvent> =>
  watch.kind === "entries"
    ? watch.names.map((name) => ({ type: "update", path: posix.join(watch.target, name) }))
    : [{ type: "update", path: watch.target }]

interface Facts {
  readonly os: string
  readonly arch: string
  readonly home: string
  readonly worker: boolean
  readonly rg: string
}

// What the link needs to know before it starts the worker. Printed as `key=value` lines, read back by `parseFacts`.
// Other releases' workers that no process runs from any more go: each is a whole openforge binary.
const probe = (version: string) =>
  [
    `home=\${HOME:-$(cd ~ 2>/dev/null && pwd)}`,
    `printf 'os=%s\\n' "$(uname -s)"`,
    `printf 'arch=%s\\n' "$(uname -m)"`,
    `printf 'home=%s\\n' "$home"`,
    `dir="$home/.local/share/openforge-worker/${version}"`,
    `if [ -x "$dir/openforge" ]; then echo worker=yes; else echo worker=no; fi`,
    `rg=$(command -v rg 2>/dev/null || true)`,
    `[ -n "$rg" ] || { [ -x "$dir/rg" ] && rg="$dir/rg"; }`,
    `printf 'rg=%s\\n' "$rg"`,
    `for old in "$home"/.local/share/openforge-worker/*/; do`,
    `  old=\${old%/}; [ "$old" != "$dir" ] && [ -f "$old/openforge" ] || continue`,
    `  running=$(ps -eo args 2>/dev/null) || continue`,
    `  case "$running" in *"$old/openforge"*) ;; *) rm -rf "$old" ;; esac`,
    `done`,
    `true`,
  ].join("\n")

const parseFacts = (output: string): Facts => {
  const values = new Map(
    output.split("\n").flatMap((line) => {
      const at = line.indexOf("=")
      return at > 0 ? [[line.slice(0, at), line.slice(at + 1)] as const] : []
    }),
  )
  return {
    os: values.get("os") ?? "",
    arch: values.get("arch") ?? "",
    home: values.get("home") ?? "",
    worker: values.get("worker") === "yes",
    rg: values.get("rg") ?? "",
  }
}

const systems: Record<string, string> = { Linux: "linux", Darwin: "darwin" }
const machines: Record<string, string> = { x86_64: "x64", amd64: "x64", aarch64: "arm64", arm64: "arm64" }
/** The machine's system as Node names it; one it has no name for keeps the machine's own. */
const systemOf = (facts: Facts): MachineBuilds.System => ({
  os: systems[facts.os] ?? facts.os,
  arch: machines[facts.arch] ?? facts.arch,
})
const sameSystem = (facts: Facts) => systemOf(facts).os === process.platform && systemOf(facts).arch === process.arch

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

const collect = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (text, chunk) => (text + chunk).slice(-STDERR_TAIL),
    ),
  )

const decodeArgv = (value: unknown) => {
  const decoded = Schema.decodeUnknownOption(Schema.Struct({ argv: Schema.Array(Schema.String) }))(value)
  return decoded._tag === "Some" && decoded.value.argv.length > 0 ? decoded.value.argv : undefined
}

/** A time as the person reads it, in this computer's zone and naming it: `17:40 CET`. */
export const zoned = (time: number) =>
  new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZoneName: "short" }).format(
    time,
  )
