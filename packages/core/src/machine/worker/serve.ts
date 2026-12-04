export * as WorkerServe from "./serve.js"

import { type ChildProcess, spawn } from "node:child_process"
import fs from "node:fs"
import { realpath } from "node:fs/promises"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { RunnerLock } from "@opencode/runner/lock"
import { Glob } from "@opencode/util/glob"
import { Cause, Context, Effect, Exit, Layer, Result, Scope } from "effect"
import { makeLocalDriver } from "../../environment/local.js"
import { EnvironmentUnavailable } from "../../environment/unavailable.js"
import type { Files } from "../../environment/files.js"
import { Watcher } from "../../filesystem/watcher.js"
import { MachineExtension } from "../extension.js"
import type { FromWorkerAny, ToWorkerAny } from "../extension.js"
import { createStdioFrameDecoder, encodeStdioFrame } from "../worker-client.js"
import { type FileCall, type Hello, Instance, type ProcessID } from "../wire.js"
import { WorkerPaths } from "./paths.js"

/** Output kept per process for an attach, counted back from the newest byte. */
export const RETAIN = 8 * 1024 * 1024
/** How long the daemon stays with no link and nothing running. */
export const IDLE_EXIT = 60_000
/** How long a process whose leader exited may still hold its pipes before they are closed, as in the tool runner. */
const DRAIN = 1_000
/** How long a watch gathers changes before sending them. */
const WATCH_BATCH = 50

type Ended = { readonly code: number } | { readonly code: null; readonly signal: string }

interface Terminal {
  readonly write: (data: string) => void
  readonly resize: (cols: number, rows: number) => void
  readonly kill: (signal?: string) => void
}

interface Process {
  readonly id: ProcessID
  readonly pid: number
  readonly child?: ChildProcess
  readonly terminal?: Terminal
  readonly chunks: Array<{ offset: number; data: Uint8Array; stream: "stdout" | "stderr" }>
  /** The first byte still held: an attach from before it can't be served. */
  kept: number
  bytes: number
  /** Bytes sent on the current link while attached; absent when not attached. */
  sent?: number
  ended?: Ended
  released: boolean
}

/** One link's end, as the daemon's socket or a test's pipe gives it. */
export interface Link {
  readonly send: (message: FromWorkerAny | Hello) => void
  readonly close: () => void
}

export interface Interface {
  /** Serves a new link, replacing the current one, and says hello on it. */
  readonly connect: (link: Link) => {
    readonly receive: (message: ToWorkerAny) => void
    readonly closed: () => void
  }
  /** No link, nothing running or unreleased, no watch. */
  readonly idle: () => boolean
  /** Stops every process (SIGTERM, then SIGKILL) and every watch. */
  readonly stop: () => Promise<void>
}

/**
 * The worker's side of the wire protocol, whatever carries it: files through the local file code, processes spawned as
 * the tool runner spawns them (own process group, merged output with offsets), terminals through the TUI's PTY module,
 * watches through the watcher's native subscriptions. `changed` is told whenever `idle` may have changed.
 */
export const make = (options: { readonly changed?: () => void } = {}): Interface => {
  const instance = Instance.make(crypto.randomUUID())
  const files = makeLocalDriver(EnvironmentUnavailable.spawner).overrides as Files
  const processes = new Map<ProcessID, Process>()
  const watches = new Map<string, Promise<(() => Promise<void>) | undefined>>()
  const changed = () => options.changed?.()
  let link: Link | undefined
  let native: Promise<Watcher.NativeInterface> | undefined
  const scope = Effect.runSync(Scope.make())

  const emit = (message: FromWorkerAny) => link?.send(message)

  const hello = (): Hello => ({
    type: "hello",
    protocol: 3,
    os: process.platform,
    arch: process.arch,
    home: os.homedir(),
    shell: shell(),
    instance,
    processes: [...processes.values()]
      .filter((process) => !process.released)
      .map((process) => {
        const listed = { id: process.id, pid: process.pid, bytes: process.bytes }
        if (!process.ended) return { ...listed, state: "running" as const }
        if (process.ended.code === null)
          return { ...listed, state: "exited" as const, code: null, signal: process.ended.signal }
        return { ...listed, state: "exited" as const, code: process.ended.code }
      }),
  })

  // Sends what the attachment has not seen, then the exit once everything is sent.
  const flush = (process: Process) => {
    if (process.sent === undefined) return
    const from = process.sent
    process.sent = process.bytes
    for (const chunk of process.chunks) {
      if (chunk.offset + chunk.data.length <= from) continue
      const skip = Math.max(0, from - chunk.offset)
      emit({
        type: "output",
        id: process.id,
        offset: chunk.offset + skip,
        stream: chunk.stream,
        data: chunk.data.subarray(skip),
      })
    }
    if (!process.ended) return
    process.sent = undefined
    emit({ type: "exit", id: process.id, bytes: process.bytes, ...process.ended })
  }

  const output = (process: Process, stream: "stdout" | "stderr", data: Uint8Array) => {
    if (data.length === 0) return
    process.chunks.push({ offset: process.bytes, data, stream })
    process.bytes += data.length
    while (process.chunks.length > 1 && process.bytes - process.chunks[1].offset >= RETAIN) {
      process.chunks.shift()
      process.kept = process.chunks[0].offset
    }
    flush(process)
  }

  const end = (process: Process, ended: Ended) => {
    if (process.ended) return
    process.ended = ended
    if (process.released) processes.delete(process.id)
    flush(process)
    changed()
  }

  const signal = (entry: Process, name: string) => {
    if (entry.ended) return
    if (entry.terminal) return entry.terminal.kill(name)
    // Its own process group, so a shell's children get the signal too, as in the tool runner.
    try {
      process.kill(-entry.pid, name as NodeJS.Signals)
    } catch {
      entry.child?.kill(name as NodeJS.Signals)
    }
  }

  const start = (message: Extract<ToWorkerAny, { type: "start" }>) => {
    const existing = processes.get(message.id)
    if (existing) return emit({ type: "started", id: message.id, pid: existing.pid })
    const failed = (cause: unknown) =>
      emit({ type: "failed", id: message.id, request: "start", message: messageOf(cause) })
    const child = Result.try(() =>
      spawn(message.argv[0] ?? "", message.argv.slice(1), {
        cwd: message.cwd,
        env: { ...process.env, ...message.env },
        detached: process.platform !== "win32",
        stdio: [message.stdin ? "pipe" : "ignore", "pipe", "pipe"],
      }),
    )
    if (Result.isFailure(child)) return failed(child.failure)
    const spawned = child.success
    spawned.once("error", (error) => {
      if (spawned.pid === undefined) return failed(error)
    })
    if (spawned.pid === undefined) return
    const entry: Process = {
      id: message.id,
      pid: spawned.pid,
      child: spawned,
      chunks: [],
      kept: 0,
      bytes: 0,
      sent: 0,
      released: false,
    }
    processes.set(message.id, entry)
    changed()
    emit({ type: "started", id: message.id, pid: spawned.pid })
    let open = 2
    let exit: Ended | undefined
    const settle = () => {
      if (exit && open === 0) end(entry, exit)
    }
    for (const stream of ["stdout", "stderr"] as const) {
      const pipe = spawned[stream]
      pipe?.on("data", (data: Buffer) => output(entry, stream, new Uint8Array(data)))
      pipe?.once("close", () => {
        open--
        settle()
      })
    }
    spawned.once("exit", (code, name) => {
      exit = code === null ? { code: null, signal: name ?? "SIGKILL" } : { code }
      settle()
      // A child of the command may still hold its pipes: they are read a moment longer, then closed.
      setTimeout(() => {
        spawned.stdout?.destroy()
        spawned.stderr?.destroy()
        if (exit) end(entry, exit)
      }, DRAIN).unref()
    })
  }

  const terminal = (message: Extract<ToWorkerAny, { type: "pty" }>) =>
    import("#pty").then(
      (pty) => {
        const existing = processes.get(message.id)
        if (existing) return emit({ type: "started", id: message.id, pid: existing.pid })
        const opened = Result.try(() =>
          pty.spawn(message.argv[0] ?? "", message.argv.slice(1), {
            name: "xterm-256color",
            cols: message.cols,
            rows: message.rows,
            cwd: message.cwd,
            env: { ...stringEnv(process.env), ...message.env },
          }),
        )
        if (Result.isFailure(opened))
          return emit({ type: "failed", id: message.id, request: "start", message: messageOf(opened.failure) })
        const proc = opened.success
        const entry: Process = {
          id: message.id,
          pid: proc.pid,
          terminal: proc,
          chunks: [],
          kept: 0,
          bytes: 0,
          sent: 0,
          released: false,
        }
        processes.set(message.id, entry)
        changed()
        emit({ type: "started", id: message.id, pid: proc.pid })
        const encoder = new TextEncoder()
        proc.onData((data) => output(entry, "stdout", encoder.encode(data)))
        proc.onExit((event) =>
          end(
            entry,
            event.signal !== undefined && event.signal !== 0
              ? { code: null, signal: String(event.signal) }
              : { code: event.exitCode },
          ),
        )
      },
      (error) => emit({ type: "failed", id: message.id, request: "start", message: messageOf(error) }),
    )

  const stdin = (message: Extract<ToWorkerAny, { type: "stdin" }>) => {
    const answer = (error?: unknown) =>
      emit(
        error === undefined || error === null
          ? { type: "stdin", id: message.id, req: message.req, ok: true }
          : { type: "stdin", id: message.id, req: message.req, ok: false, message: messageOf(error) },
      )
    const process = processes.get(message.id)
    if (!process || process.ended) return answer(new Error("no such running process"))
    if (process.terminal) {
      if (message.data) process.terminal.write(new TextDecoder().decode(message.data))
      return answer()
    }
    const pipe = process.child?.stdin
    if (!pipe) return answer(new Error("the process was started without stdin"))
    if (message.data === null) return pipe.end(() => answer())
    pipe.write(message.data, (error) => answer(error))
  }

  const fileCall = (message: FileCall) => {
    const run = (): Effect.Effect<unknown, unknown> => {
      switch (message.call) {
        case "stat":
          return files.stat(message.path)
        case "list":
          return files.list(message.path)
        case "read":
          return files.read(message.path, message.range)
        case "write":
          return files.write(message.path, message.bytes)
        case "append":
          return files.append(message.path, message.bytes)
        case "remove":
          return files.remove(message.path)
        case "mkdir":
          return files.mkdir(message.path)
        case "move":
          return files.move(message.from, message.to)
      }
    }
    void Effect.runPromiseExit(run()).then((exit) => {
      if (Exit.isSuccess(exit)) return emit({ type: "fs", req: message.req, ok: true, result: fsResult(exit.value) })
      const error = Cause.squash(exit.cause)
      const tag = typeof error === "object" && error !== null && "_tag" in error ? error._tag : undefined
      if (tag === "Environment.NotFound")
        return emit({ type: "fs", req: message.req, ok: false, error: { kind: "not_found", message: "not found" } })
      if (tag === "Environment.WrongKind" && typeof error === "object" && error !== null && "actual" in error)
        return emit({
          type: "fs",
          req: message.req,
          ok: false,
          error: { kind: "wrong_kind", message: "wrong kind", actual: error.actual as "file" },
        })
      const cause = typeof error === "object" && error !== null && "cause" in error ? error.cause : error
      emit({ type: "fs", req: message.req, ok: false, error: { kind: "failed", message: messageOf(cause) } })
    })
  }

  const call = (message: MachineExtension.Call) => {
    const reply = (result: Promise<string | ReadonlyArray<string>>) =>
      result.then(
        (value) => emit({ type: "x-reply", req: message.req, ok: true, result: value }),
        (error) =>
          emit({
            type: "x-reply",
            req: message.req,
            ok: false,
            kind: isMissing(error) ? "not_found" : "failed",
            message: messageOf(error),
          }),
      )
    if (message.call === "realpath") return void reply(realpath(message.path))
    return void reply(
      Glob.scan(message.pattern, {
        ...message.options,
        ignore: message.options.ignore ? [...message.options.ignore] : undefined,
      }),
    )
  }

  const watch = (message: Extract<ToWorkerAny, { type: "watch" }>) => {
    unwatch(message.id)
    native ??= Effect.runPromise(
      Layer.buildWithScope(Watcher.nativeLayer, scope).pipe(Effect.map((context) => Context.get(context, Watcher.Native))),
    )
    let pending: MachineExtension.WatchEvent[] = []
    let timer: ReturnType<typeof setTimeout> | undefined
    const publish = (update: Watcher.Update) => {
      pending.push({ type: update.type, path: update.path })
      timer ??= setTimeout(() => {
        timer = undefined
        const events = pending
        pending = []
        if (watches.has(message.id)) emit({ type: "watched", id: message.id, events })
      }, WATCH_BATCH)
    }
    const subscription = native.then((service) =>
      Effect.runPromise(
        service.subscribe(
          message.kind === "entries"
            ? { target: message.target, ignore: message.ignore, type: "entries", names: message.names, publish }
            : { target: message.target, ignore: message.ignore, type: message.kind, publish },
        ),
      ).then((subscribed) => {
        if (!subscribed) {
          emit({ type: "watch-failed", id: message.id, message: `cannot watch ${message.target}` })
          return undefined
        }
        return subscribed.unsubscribe
      }),
    )
    watches.set(message.id, subscription)
    changed()
  }

  const unwatch = (id: string) => {
    const subscription = watches.get(id)
    if (!subscription) return
    watches.delete(id)
    void subscription.then((unsubscribe) => unsubscribe?.()).catch(() => undefined)
    changed()
  }

  const receive = (message: ToWorkerAny) => {
    switch (message.type) {
      case "start":
        return start(message)
      case "pty":
        return void terminal(message)
      case "stdin":
        return stdin(message)
      case "attach": {
        const process = processes.get(message.id)
        if (!process || process.released)
          return emit({ type: "failed", id: message.id, request: "attach", message: "no such process" })
        if (message.from < process.kept)
          return emit({
            type: "failed",
            id: message.id,
            request: "attach",
            message: `its output before byte ${process.kept} is no longer kept`,
          })
        process.sent = message.from
        return flush(process)
      }
      case "kill": {
        const process = processes.get(message.id)
        if (!process) return emit({ type: "failed", id: message.id, request: "kill", message: "no such process" })
        return signal(process, message.signal)
      }
      case "release": {
        const process = processes.get(message.id)
        if (!process) return
        process.released = true
        process.sent = undefined
        if (process.ended) processes.delete(message.id)
        return changed()
      }
      case "resize":
        return processes.get(message.id)?.terminal?.resize(message.cols, message.rows)
      case "fs":
        return fileCall(message)
      case "x-call":
        return call(message)
      case "watch":
        return watch(message)
      case "unwatch":
        return unwatch(message.id)
      case "ping":
        return emit({ type: "pong", n: message.n })
      default:
        // Peer links (Iroh between workers) are not part of this worker.
        return emit({ type: "peer", req: message.req, ok: false, message: "this worker has no peer links" })
    }
  }

  return {
    connect: (next) => {
      const previous = link
      link = next
      previous?.close()
      for (const process of processes.values()) process.sent = undefined
      next.send(hello())
      changed()
      return {
        receive: (message) => {
          if (link === next) receive(message)
        },
        closed: () => {
          if (link !== next) return
          link = undefined
          for (const process of processes.values()) process.sent = undefined
          changed()
        },
      }
    },
    idle: () => link === undefined && processes.size === 0 && watches.size === 0,
    stop: async () => {
      for (const id of [...watches.keys()]) unwatch(id)
      const running = [...processes.values()].filter((process) => !process.ended)
      running.forEach((process) => signal(process, "SIGTERM"))
      const deadline = Date.now() + 3_000
      while (running.some((process) => !process.ended) && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 50))
      running.forEach((process) => signal(process, "SIGKILL"))
      await Effect.runPromise(Scope.close(scope, Exit.void))
    },
  }
}

/**
 * `openforge worker serve`: the daemon of this user and release. Takes the release's lock (another daemon holding it
 * means this one is not needed), listens on its socket, serves one link at a time and exits once it has been idle for
 * `IDLE_EXIT`. It has no terminal: SIGHUP is ignored.
 */
export const main = async (input: { readonly version: string }) => {
  const paths = WorkerPaths.files(input.version)
  fs.mkdirSync(path.dirname(paths.socket), { recursive: true, mode: 0o700 })
  fs.chmodSync(path.dirname(paths.socket), 0o700)
  const lock = await RunnerLock.acquire(paths.lock)
  if (!lock) return 0
  process.on("SIGHUP", () => {})
  let timer: ReturnType<typeof setTimeout> | undefined
  let finish: (code: number) => void = () => {}
  const finished = new Promise<number>((resolve) => (finish = resolve))
  const worker = make({
    changed: () => {
      if (timer) clearTimeout(timer)
      timer = undefined
      if (worker.idle()) timer = setTimeout(() => finish(0), IDLE_EXIT)
    },
  })
  fs.rmSync(paths.socket, { force: true })
  const server = net.createServer((socket) => serveSocket(worker, socket))
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(paths.socket, () => resolve())
  })
  fs.chmodSync(paths.socket, 0o600)
  fs.writeFileSync(paths.pid, String(process.pid))
  timer = setTimeout(() => finish(0), IDLE_EXIT)
  for (const name of ["SIGTERM", "SIGINT"] as const) process.on(name, () => finish(0))
  const code = await finished
  // The socket goes first, so a link that races the exit starts a new daemon instead of reaching this one.
  server.close()
  fs.rmSync(paths.socket, { force: true })
  fs.rmSync(paths.pid, { force: true })
  await worker.stop()
  lock.release()
  return code
}

/** Serves the worker on one socket: 4-byte length-prefixed JSON frames, as `WorkerClient.stdio` speaks them. */
export const serveSocket = (worker: Interface, socket: net.Socket) => {
  const decoder = createStdioFrameDecoder()
  const served = worker.connect({
    send: (message) => {
      const frame = encodeStdioFrame(MachineExtension.encodeFromWorker(message))
      if (Result.isSuccess(frame) && !socket.destroyed) socket.write(frame.success)
    },
    close: () => socket.end(),
  })
  socket.on("data", (chunk: Buffer) => {
    const frames = decoder.push(new Uint8Array(chunk))
    if (Result.isFailure(frames)) return socket.destroy()
    for (const frame of frames.success) {
      const message = Result.try(() => MachineExtension.decodeToWorker(frame))
      if (Result.isFailure(message)) return socket.destroy()
      served.receive(message.success)
    }
  })
  socket.on("error", () => socket.destroy())
  socket.on("close", () => served.closed())
}

// The shell a command on this machine runs under, as a service here would pick it: the user's own when it is one of
// the POSIX shells, else bash, else sh.
const shell = () => {
  const preferred = process.env.SHELL
  if (preferred && /\/(bash|zsh|ksh|dash|sh)$/.test(preferred) && fs.existsSync(preferred)) return preferred
  return ["/bin/bash", "/usr/bin/bash"].find((candidate) => fs.existsSync(candidate)) ?? "sh"
}

const fsResult = (value: unknown) => {
  if (value === undefined) return null
  return value as Extract<FromWorkerAny, { type: "fs"; ok: true }>["result"]
}

const stringEnv = (env: NodeJS.ProcessEnv) =>
  Object.fromEntries(Object.entries(env).flatMap(([key, value]) => (value === undefined ? [] : [[key, value]])))

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

const isMissing = (error: unknown) =>
  typeof error === "object" && error !== null && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")
