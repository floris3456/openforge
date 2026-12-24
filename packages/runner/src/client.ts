export * as RunnerClient from "./client.js"

import { spawn } from "node:child_process"
import fs from "node:fs"
import { readFile } from "node:fs/promises"
import net from "node:net"
import os from "node:os"
import { Cause, Deferred, Duration, Effect, Exit, Queue, Schedule, Schema, Scope, Stream } from "effect"
import { OomRank } from "@opencode/util/oom-rank"
import { RunnerLock } from "./lock.js"
import { RunnerPaths } from "./paths.js"
import { RunnerProtocol } from "./protocol.js"

export class RunnerError extends Schema.TaggedError<RunnerError>()("RunnerError", {
  reason: Schema.Literals(["unavailable", "protocol", "auth", "closing", "unknown", "spawn", "invalid", "lost"]),
  message: Schema.String,
}) {}

/** How a connection ended: the runner said goodbye because nothing runs any more, or it went away. */
export type Closed = "bye" | "lost"

export type WatchEvent =
  | { readonly type: "command"; readonly command: RunnerProtocol.Command }
  | { readonly type: "output"; readonly offset: number; readonly data: Buffer; readonly size: number }
  | { readonly type: "exit"; readonly exit: RunnerProtocol.Exit }

export interface Connection {
  readonly directory: string
  /** The protocol version both sides agreed on. */
  readonly protocol: number
  /** The runner's release. */
  readonly version: string
  readonly pid: number
  readonly start: (
    command: RunnerProtocol.Start,
  ) => Effect.Effect<{ readonly command: RunnerProtocol.Command; readonly existing: boolean }, RunnerError>
  readonly list: Effect.Effect<readonly RunnerProtocol.Command[], RunnerError>
  readonly signal: (
    id: string,
    signal: string,
    options?: { readonly remove?: boolean },
  ) => Effect.Effect<void, RunnerError>
  readonly deadline: (id: string, deadline: number | null) => Effect.Effect<RunnerProtocol.Command, RunnerError>
  /** The command as it is now, then its output from `offset` (when asked for), then its exit. */
  readonly watch: (
    id: string,
    options: { readonly offset: number; readonly output: boolean; readonly lag?: number },
  ) => Stream.Stream<WatchEvent, RunnerError>
  /** Settles once the connection has ended. */
  readonly closed: Effect.Effect<Closed>
}

type Handler = { readonly frame: (frame: RunnerProtocol.Frame) => boolean; readonly lost: () => void }

const failure = (reason: RunnerError["reason"], message: string) => new RunnerError({ reason, message })

/** No runner answers there: none runs, or the one that did went away. */
const absent = (error: RunnerError) => error.reason === "unavailable" || error.reason === "lost"

// The runner's log starts over once it passes this size.
const LOG_LIMIT = 1024 * 1024

/** Connects to the runner of `directory`. Fails with `unavailable` when none runs there. */
export const connect = Effect.fn("RunnerClient.connect")(function* (directory: string) {
  const token = yield* Effect.tryPromise({
    try: () => readFile(RunnerPaths.token(directory), "utf8"),
    catch: () => failure("unavailable", `no runner in ${directory}`),
  })
  const scope = yield* Scope.Scope
  const socket = yield* Effect.callback<net.Socket, RunnerError>((resume) => {
    const socket = net.createConnection({ path: RunnerPaths.socket(directory) })
    socket.once("connect", () => resume(Effect.succeed(socket)))
    socket.once("error", (cause) => resume(Effect.fail(failure("unavailable", RunnerProtocol.messageOf(cause)))))
    return Effect.sync(() => socket.destroy())
  })
  yield* Scope.addFinalizer(
    scope,
    Effect.sync(() => socket.destroy()),
  )
  socket.on("error", () => {})
  socket.setEncoding("utf8")

  const closed = yield* Deferred.make<Closed>()
  const hello = yield* Deferred.make<RunnerProtocol.Hello, RunnerError>()
  const handlers = new Map<number, Handler>()
  let bye = false
  let next = 1
  socket.on(
    "data",
    RunnerProtocol.lines(
      (line) => {
        if (!Deferred.isDoneUnsafe(hello)) {
          const greeting = RunnerProtocol.decodeHello(line)
          Deferred.doneUnsafe(
            hello,
            greeting._tag === "Some"
              ? Exit.succeed(greeting.value)
              : Exit.fail(failure("protocol", "the runner did not greet")),
          )
          return
        }
        const frame = RunnerProtocol.decodeFrame(line)
        if (frame._tag === "None") return
        if (frame.value.type === "bye") {
          bye = true
          return
        }
        const id = frame.value.id
        if (id === null) return
        const handler = handlers.get(id)
        if (handler && handler.frame(frame.value)) handlers.delete(id)
      },
      () => socket.destroy(),
    ),
  )
  socket.once("close", () => {
    Deferred.doneUnsafe(hello, Exit.fail(failure("lost", "the runner closed the connection")))
    Deferred.doneUnsafe(closed, Exit.succeed(bye ? "bye" : "lost"))
    const pending = [...handlers.values()]
    handlers.clear()
    pending.forEach((handler) => handler.lost())
  })

  const write = (value: object) => {
    if (!socket.destroyed) socket.write(JSON.stringify(value) + "\n")
  }
  // Once the connection has ended nothing answers, so later requests fail at once.
  const gone = () => failure(bye ? "closing" : "lost", "the runner closed the connection")

  const request = <A>(build: (id: number) => object, accept: (frame: RunnerProtocol.Frame) => A | undefined) =>
    Effect.callback<A, RunnerError>((resume) => {
      if (Deferred.isDoneUnsafe(closed)) return resume(Effect.fail(gone()))
      const id = next++
      handlers.set(id, {
        frame: (frame) => {
          if (frame.type === "error") {
            resume(Effect.fail(failure(frame.code, frame.message)))
            return true
          }
          const value = accept(frame)
          resume(
            value === undefined
              ? Effect.fail(failure("protocol", `unexpected ${frame.type} frame`))
              : Effect.succeed(value),
          )
          return true
        },
        lost: () => resume(Effect.fail(gone())),
      })
      write(build(id))
      return Effect.sync(() => handlers.delete(id))
    })

  const greeting = yield* Deferred.await(hello)
  const protocol = RunnerProtocol.SUPPORTED.find((version) => greeting.protocols.includes(version))
  if (protocol === undefined)
    return yield* failure(
      "protocol",
      `the runner of ${greeting.version} speaks protocol ${greeting.protocols.join(", ")}; this release speaks ${RunnerProtocol.SUPPORTED.join(", ")}`,
    )
  yield* request(
    (id) => ({ id, op: "hello", protocol, token: token.trim() }),
    (frame) => (frame.type === "ok" ? true : undefined),
  )

  const connection: Connection = {
    directory,
    protocol,
    version: greeting.version,
    pid: greeting.pid,
    start: (command) =>
      request(
        (id) => ({ id, op: "start", command }),
        (frame) => (frame.type === "started" ? { command: frame.command, existing: frame.existing } : undefined),
      ),
    list: request(
      (id) => ({ id, op: "list" }),
      (frame) => (frame.type === "list" ? frame.commands : undefined),
    ),
    signal: (command, signal, options) =>
      request(
        (id) => ({ id, op: "signal", command, signal, ...(options?.remove ? { remove: true } : {}) }),
        (frame) => (frame.type === "ok" ? true : undefined),
      ).pipe(Effect.asVoid),
    deadline: (command, deadline) =>
      request(
        (id) => ({ id, op: "deadline", command, deadline }),
        (frame) => (frame.type === "command" ? frame.command : undefined),
      ),
    watch: (command, options) =>
      Stream.callback<WatchEvent, RunnerError>((queue) =>
        Effect.gen(function* () {
          if (Deferred.isDoneUnsafe(closed)) return Queue.failCauseUnsafe(queue, Cause.fail(gone()))
          const id = next++
          handlers.set(id, {
            frame: (frame) => {
              if (frame.type === "error") {
                Queue.failCauseUnsafe(queue, Cause.fail(failure(frame.code, frame.message)))
                return true
              }
              if (frame.type === "command") Queue.offerUnsafe(queue, { type: "command", command: frame.command })
              if (frame.type === "output")
                Queue.offerUnsafe(queue, {
                  type: "output",
                  offset: frame.offset,
                  data: Buffer.from(frame.data, "base64"),
                  size: frame.size,
                })
              if (frame.type !== "exit") return false
              Queue.offerUnsafe(queue, { type: "exit", exit: frame.exit })
              Queue.endUnsafe(queue)
              return true
            },
            lost: () => Queue.failCauseUnsafe(queue, Cause.fail(gone())),
          })
          yield* Effect.addFinalizer(() => Effect.sync(() => handlers.delete(id)))
          write({
            id,
            op: "watch",
            command,
            offset: options.offset,
            output: options.output,
            ...(options.lag !== undefined ? { lag: options.lag } : {}),
          })
        }),
      ),
    closed: Deferred.await(closed),
  }
  return connection
})

/**
 * Reads up to `limit` bytes of a command's output from logical `offset` through its runner, as far as it has
 * printed. `offset` in the result is past the one asked for when bytes were dropped.
 */
export const read = Effect.fn("RunnerClient.read")(function* (
  directory: string,
  id: string,
  offset: number,
  limit: number,
) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const connection = yield* connect(directory)
      const chunks: Buffer[] = []
      const state = { start: offset, size: 0, length: 0, until: Number.POSITIVE_INFINITY }
      // One contiguous run of bytes: a frame past a gap (dropped bytes) ends the read before it.
      yield* connection.watch(id, { offset, output: true }).pipe(
        Stream.runForEachWhile((event) =>
          Effect.sync(() => {
            if (event.type === "exit") return false
            if (event.type === "command") {
              state.size = event.command.size
              state.until = Math.min(event.command.size, offset + limit)
              return offset < state.until
            }
            if (chunks.length > 0 && event.offset !== state.start + state.length) return false
            if (chunks.length === 0) state.start = event.offset
            state.size = event.size
            chunks.push(event.data)
            state.length += event.data.length
            return state.length < limit && event.offset + event.data.length < state.until
          }),
        ),
      )
      const data = Buffer.concat(chunks).subarray(0, Math.max(0, limit))
      return { offset: chunks.length === 0 ? Math.min(offset, state.size) : state.start, data, size: state.size }
    }),
  )
})

/** A runner that was launched, until it is up. */
export interface Launched {
  /** How it ended, once it has. */
  readonly ended: Effect.Effect<Ended>
  /** Stops looking after it: a runner that is up belongs to nobody. */
  readonly release: Effect.Effect<void>
}

export interface Ended {
  readonly code: number
  /** In words: its exit code, or the signal that ended it. */
  readonly how: string
  /** The last line it wrote to the folder's log since it was launched. */
  readonly said?: string
}

/** How long a launched runner that lives may take to come up: a guard against one that hangs, not a measure of it. */
const HANG = "2 minutes"

/** How many runners are launched for one start, each after one that ended without a failure. */
const LAUNCHES = 5

/** How often the runner is tried while it comes up, and its folder's lock while another one holds it. */
const TRY = "20 millis"

/**
 * Connects to the runner of `directory`, starting one with `launch` when none runs there. A launched runner is waited
 * for while its process lives, however slow the machine: the service itself may stand still for longer than a runner
 * needs. One that ends as it starts fails at once with how it ended, but for two ends that are no failure: it came up
 * and rested before it was reached (0), or another runner holds the folder (`RunnerLock.LOCKED`), which is waited for
 * as long as it does. Then another one is launched. `launch` may give nothing to look after when its runner is up.
 */
export const connectOrStart = Effect.fn("RunnerClient.connectOrStart")(function* (
  directory: string,
  launch: Effect.Effect<Launched | void, RunnerError>,
  hang: Duration.Input = HANG,
) {
  const attempt = connect(directory)
  const up = attempt.pipe(Effect.retry({ while: absent, schedule: Schedule.spaced(TRY) }))
  const start = Effect.gen(function* () {
    for (let launches = 1; ; launches++) {
      const runner = yield* launch
      if (!runner) return yield* up
      const first = yield* Effect.raceFirst(up, runner.ended).pipe(Effect.ensuring(runner.release))
      if (!("code" in first)) return first
      const locked = first.code === RunnerLock.LOCKED
      if (launches === LAUNCHES || (first.code !== 0 && !locked)) {
        const said = first.said ? `: ${first.said}` : ""
        return yield* failure("unavailable", `the runner in ${directory} ended as it started (${first.how})${said}`)
      }
      const other = locked ? yield* Effect.raceFirst(up, unlocked(directory)) : undefined
      if (other) return other
    }
  })
  return yield* attempt.pipe(
    Effect.catchIf(absent, () =>
      start.pipe(
        Effect.timeoutOrElse({
          duration: hang,
          orElse: () =>
            Effect.fail(
              failure(
                "unavailable",
                `the runner in ${directory} did not start within ${Duration.format(Duration.fromInputUnsafe(hang))}`,
              ),
            ),
        }),
      ),
    ),
  )
})

const unlocked = (directory: string) =>
  Effect.promise(() => RunnerLock.held(RunnerPaths.lock(directory))).pipe(
    Effect.repeat({ while: (held) => held, schedule: Schedule.spaced(TRY) }),
    Effect.as(undefined),
  )

// The first line is `OomRank.takeBack` in the shell's own words.
const LAUNCH = `{ read -r __rank </proc/self/oom_score_adj && [ "$__rank" = ${OomRank.COMMAND} ] && echo 0 >/proc/self/oom_score_adj; } 2>/dev/null
"$@" </dev/null >/dev/null 2>>"$RUNNER_LOG" & wait "$!"`

/**
 * Starts the runner `argv` (`openforge runner <directory>`) detached, so it belongs to neither this process nor its
 * group and outlives it. Its stderr goes to the folder's log. The shell that starts it waits for it and ends as it did,
 * so that its end is known here; `release` ends that shell, and the runner goes on without a parent. Started from a
 * command, both give up its rank (`OomRank`).
 */
export const launch = (
  argv: ReadonlyArray<string>,
  directory: string,
  env: NodeJS.ProcessEnv = process.env,
): Effect.Effect<Launched, RunnerError> =>
  Effect.try({
    try: () => {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
      const log = RunnerPaths.log(directory)
      if (sizeOf(log) > LOG_LIMIT) fs.rmSync(log, { force: true })
      const from = sizeOf(log)
      const ended = Deferred.makeUnsafe<Ended>()
      const child = spawn("/bin/sh", ["-c", LAUNCH, "sh", ...argv], {
        detached: true,
        stdio: "ignore",
        env: { ...env, RUNNER_LOG: log },
      })
      const end = (code: number, how: string) => {
        const said = lastLine(log, from)
        Deferred.doneUnsafe(ended, Exit.succeed({ code, how, ...(said ? { said } : {}) }))
      }
      child.once("error", (cause) => end(127, RunnerProtocol.messageOf(cause)))
      // A shell that was itself killed says nothing about its runner, which may live on.
      child.once("exit", (code) => {
        if (code !== null) end(code, signalOf(code) ?? `exit ${code}`)
      })
      child.unref()
      return { ended: Deferred.await(ended), release: Effect.sync(() => void child.kill("SIGKILL")) }
    },
    catch: (cause) => failure("spawn", RunnerProtocol.messageOf(cause)),
  })

const sizeOf = (file: string) => fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0

/** The signal a shell's exit code stands for: 128 and the signal's number. */
const signalOf = (code: number) => Object.entries(os.constants.signals).find(([, number]) => number === code - 128)?.[0]

/** The last line written to `file` past `from`, cut to a length that fits an error. */
function lastLine(file: string, from: number) {
  try {
    return fs.readFileSync(file).subarray(from).toString("utf8").trim().split("\n").at(-1)?.slice(0, 300)
  } catch {
    return undefined
  }
}
