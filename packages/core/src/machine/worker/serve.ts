export * as WorkerServe from "./serve.js"

import { type ChildProcess, spawn } from "node:child_process"
import fs from "node:fs"
import { realpath } from "node:fs/promises"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import type { Writable } from "node:stream"
import { RunnerAdmission } from "@opencode/runner/admission"
import { RunnerLock } from "@opencode/runner/lock"
import { RunnerMemory } from "@opencode/runner/memory"
import { RunnerOutput } from "@opencode/runner/output"
import { OomRank } from "@opencode/util/oom-rank"
import { ProcessSession } from "@opencode/util/process-session"
import { FolderID } from "../../filesystem/folder-id.js"
import { CommandPath } from "../../shell/command-path.js"
import { ShellTools } from "../../shell/tools.js"
import type { FromWorkerAny, ToWorkerAny, WatchEvent } from "../extension.js"
import { MachinePlacePath } from "../place-path.js"
import type { FileCall, Hello, Instance, ProcessID } from "../wire.js"
import { WorkerAdopt } from "./adopt.js"
import { WorkerFiles } from "./files.js"
import { WorkerFrames } from "./frames.js"
import { WorkerMarks } from "./marks.js"
import { WorkerPaths } from "./paths.js"
import { WorkerPty } from "./pty.js"
import { WorkerRecord } from "./record.js"

// The daemon a machine runs for a service elsewhere. It stays small, as the tool runner does: plain Node, no Effect and
// no schemas, with what only some links need (terminals, recursive watches, globs) loaded the first time one asks.

/** Output kept per process for an attach, counted back from the newest byte. */
export const RETAIN = 8 * 1024 * 1024
/** How long the daemon stays with no link and nothing running. */
export const IDLE_EXIT = 60_000
/**
 * openforge: how long an ended process no service has released is kept once no link is up. Only the service run that
 * started it can want it, after a dropped link; a shell command, which a later service asks for, stays as long as the
 * copy of its output (`OUTPUT_KEPT`). Kept for good, one would hold the daemon of an earlier release there for good.
 */
export const ENDED_KEPT = 60 * 60 * 1000
/** How long a process whose leader exited may still hold its pipes before they are closed, as in the tool runner. */
const DRAIN = 1_000
/** openforge: how long what a killed leader left gets between SIGTERM and SIGKILL, as in the tool runner. */
const KILL_AFTER = 3_000
/** How long a watch gathers changes before sending them. */
const WATCH_BATCH = 50
/** openforge: how long a watch must see no change before its mark holds: longer than Parcel takes to tell of one. */
const MARK_QUIET = 1_000
/** openforge: the longest wait between two looks at a folder that keeps changing. */
const MARK_MOST = 30_000
/** Quiet time after work before the heap is collected and given back, so an idle daemon stays small. */
const SETTLE = 3_000
/** How long a copy of a command's output (`x-output`) stays on the machine once it is no longer written. */
export const OUTPUT_KEPT = 7 * 24 * 60 * 60 * 1000
/** How often the folder of those copies is looked through for old ones. */
const PRUNE_EVERY = 60 * 60 * 1000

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
  /** openforge: when it ended. */
  endedAt?: number
  released: boolean
  /** openforge: the kernel's count of processes ended for memory as the command began to run (`RunnerMemory`). */
  memory?: RunnerMemory.Before
  /** openforge: the exit code an admission service that stopped it gave (`x-admission`); it ends with this code. */
  stopped?: number
  /** openforge: the copy of its output on this machine (`x-output`), until it has ended. */
  copy?: RunnerOutput.Writer
  /** openforge: it was started with a copy (`x-output`), so a later service may still ask how it ended. */
  readonly copied?: boolean
  /** openforge: all it started, but what took a session of its own; none for a terminal. */
  readonly session?: ProcessSession.Held
  /** openforge: what the daemon signalled it with, so a leader that dies of it needs no signal passed on. */
  signalled?: string
}

/** One link's end, as the daemon's socket or a test's pipe gives it. */
export interface Link {
  readonly send: (message: FromWorkerAny | Hello) => void
  readonly close: () => void
}

export interface Interface {
  /** openforge: which daemon this is, as its hello says. */
  readonly instance: Instance
  /** Serves a new link, replacing the current one, and says hello on it. */
  readonly connect: (link: Link) => {
    readonly receive: (message: ToWorkerAny) => void
    readonly closed: () => void
  }
  /** No link, nothing running or unreleased, no watch, no terminal program. */
  readonly idle: () => boolean
  /** Stops every process (SIGTERM, then SIGKILL) and every watch. */
  readonly stop: () => Promise<void>
}

/**
 * The worker's side of the wire protocol, whatever carries it: files as the local environment does them, processes
 * spawned as the tool runner spawns them (own session, merged output with offsets), terminals through the TUI's
 * PTY module, watches as the watcher's native subscriptions. `changed` is told whenever `idle` may have changed.
 */
export const make = (
  options: {
    readonly changed?: () => void
    /** openforge: told of each message of the home's, but its pings. */
    readonly heard?: () => void
    /** The release and service this daemon is for, so it never takes itself for an earlier one (`x-adopt`). */
    readonly version?: string
    readonly service?: string
    /** Where the daemon reports what went wrong: its stderr, which is its log, by default. */
    readonly log?: (line: string) => void
    /** How long an admission service gets to answer (`RunnerAdmission.TIMEOUTS` by default). */
    readonly admission?: Partial<RunnerAdmission.Timeouts>
    /** openforge: where the kernel's count of processes ended for memory is read (`RunnerMemory`). */
    readonly memory?: Partial<RunnerMemory.Where>
    /** openforge: the machine's name in the service, which every process it starts gets in OPENFORGE_MACHINE. */
    readonly machine?: string
    /** openforge: where it keeps the process tools its commands get (`ShellTools`). */
    readonly tools?: string
    /** openforge: how long an ended process is kept with no link; `ENDED_KEPT` by default. */
    readonly kept?: number
    /** openforge: how long what a command started gets between SIGTERM and SIGKILL; `KILL_AFTER` by default. */
    readonly killAfter?: number
  } = {},
): Interface => {
  const withTools = ShellTools.make(
    options.tools ?? path.join(MachinePlacePath.workerData(os.homedir()), "process-tools"),
  )
  const named: Record<string, string> = options.machine ? { OPENFORGE_MACHINE: options.machine } : {}
  const instance = crypto.randomUUID() as Instance
  const processes = new Map<ProcessID, Process>()
  const watches = new Map<string, Promise<(() => Promise<void> | void) | undefined>>()
  const changed = () => options.changed?.()
  const pty = WorkerPty.make({ changed })
  // Connections to the terminal program, by the home's names; they end with their link.
  const sockets = new Map<string, net.Socket>()
  // openforge: where the next `start` of a process writes its copy of the output (`x-output`).
  const copies = new Map<ProcessID, string>()
  // openforge: the admission service the next `start` of a process asks first (`x-admission`).
  const asks = new Map<ProcessID, Omit<RunnerAdmission.Ask, "cwd">>()
  // openforge: the project's folders the next `start` of a process gets first on its PATH (`x-path`).
  const paths = new Map<ProcessID, CommandPath.Asked>()
  const admission = RunnerAdmission.make({
    warn: options.log ?? ((line) => void process.stderr.write(`${new Date().toISOString()} ${line}\n`)),
    timeouts: options.admission,
  })
  let pruned = 0
  let link: Link | undefined
  let unlinked = 0
  let forgetting: ReturnType<typeof setTimeout> | undefined

  const emit = (message: FromWorkerAny) => link?.send(message)
  // openforge: what an earlier release's daemon still runs for this service, taken up when the service asks.
  const earlier = WorkerAdopt.make({
    directory: WorkerPaths.directory(),
    ...(options.version && options.service
      ? {
          own: WorkerPaths.files(options.version, options.service, options.machine).socket,
          service: options.service,
          ...(options.machine === undefined ? {} : { machine: options.machine }),
        }
      : {}),
    emit,
    changed,
  })

  const listed = (process: Process): Hello["processes"][number] => {
    const entry = { id: process.id, pid: process.pid, bytes: process.bytes }
    if (!process.ended) return { ...entry, state: "running" as const }
    if (process.ended.code === null)
      return { ...entry, state: "exited" as const, code: null, signal: process.ended.signal }
    return { ...entry, state: "exited" as const, code: process.ended.code }
  }

  const hello = (): Hello => ({
    type: "hello",
    protocol: 3,
    os: process.platform,
    arch: process.arch,
    home: os.homedir(),
    shell: shell(),
    instance,
    processes: [...[...processes.values()].filter((process) => !process.released).map(listed), ...earlier.listed()],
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
    if (process.copy) copyOut(process, data)
    while (process.chunks.length > 1 && process.bytes - process.chunks[1]!.offset >= RETAIN) {
      process.chunks.shift()
      process.kept = process.chunks[0]!.offset
    }
    flush(process)
  }

  const end = (process: Process, ended: Ended) => {
    if (process.ended) return
    process.ended = ended
    process.endedAt = Date.now()
    closeCopy(process, true)
    if (process.released) processes.delete(process.id)
    flush(process)
    forget()
    changed()
  }

  // Lets go of the ended processes whose time without a link is over, and looks again when the next one's is.
  const forget = () => {
    if (forgetting) clearTimeout(forgetting)
    forgetting = undefined
    if (link) return
    const now = Date.now()
    const left = [...processes.values()].flatMap((process) => {
      if (process.endedAt === undefined) return []
      const until = Math.max(process.endedAt, unlinked) + (process.copied ? OUTPUT_KEPT : (options.kept ?? ENDED_KEPT))
      if (until > now) return [until - now]
      processes.delete(process.id)
      return []
    })
    if (left.length === 0) return
    forgetting = setTimeout(
      () => {
        forget()
        changed()
      },
      Math.min(...left),
    )
    forgetting.unref()
  }

  const signal = (entry: Process, name: string) => {
    if (entry.ended) return
    if (entry.terminal) return entry.terminal.kill(name)
    entry.signalled = name
    // openforge: all it started gets the signal too, as in the tool runner.
    if (!entry.session || !ProcessSession.signal(entry.session, name)) entry.child?.kill(name as NodeJS.Signals)
  }

  // The copy is written as the tool runner writes a command's output file, at most `RunnerOutput.LIMIT` bytes, and put
  // in order once the command ends. A copy that can't be written (a full disk) loses its output, never the command.
  const openCopy = (file: string) => {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
      return new RunnerOutput.Writer(file)
    } catch {
      return undefined
    }
  }

  const copyOut = (process: Process, data: Uint8Array) => {
    try {
      process.copy?.append(data)
    } catch {
      closeCopy(process, false)
    }
  }

  const closeCopy = (process: Process, finish: boolean) => {
    const copy = process.copy
    if (!copy) return
    process.copy = undefined
    try {
      if (finish) copy.finish()
    } catch {
      // Only its start stays readable, as in the tool runner.
    }
    copy.close()
  }

  // Copies no longer written and older than `OUTPUT_KEPT` go, looked for at most once every `PRUNE_EVERY`, and so do the
  // tools' whole outputs a chat on this machine was handed beside them (`MachinePlacePath.toolOutput`), kept as long.
  const prune = (shell: string) => {
    const now = Date.now()
    if (now - pruned < PRUNE_EVERY) return
    pruned = now
    const writing = new Set([...processes.values()].flatMap((process) => (process.copy ? [process.copy.file] : [])))
    for (const folder of [shell, path.join(path.dirname(shell), "tool-output")]) sweep(folder, now, writing)
  }

  const sweep = (folder: string, now: number, writing: ReadonlySet<string>) => {
    void fs.promises
      .readdir(folder)
      .then((names) =>
        Promise.all(
          names.map((name) => {
            const file = path.join(folder, name)
            if (writing.has(file)) return undefined
            return fs.promises
              .stat(file)
              .then((info) => (now - info.mtimeMs > OUTPUT_KEPT ? fs.promises.rm(file, { force: true }) : undefined))
              .catch(() => undefined)
          }),
        ),
      )
      .catch(() => undefined)
  }

  const start = (message: Extract<ToWorkerAny, { type: "start" }>) => {
    const copy = copies.get(message.id)
    copies.delete(message.id)
    const asked = process.platform === "win32" ? undefined : asks.get(message.id)
    asks.delete(message.id)
    const asking = paths.get(message.id)
    paths.delete(message.id)
    const existing = processes.get(message.id)
    if (existing) return emit({ type: "started", id: message.id, pid: existing.pid })
    const failed = (cause: unknown) =>
      emit({ type: "failed", id: message.id, request: "start", message: messageOf(cause) })
    // A shell's script is parked at no cost, so on Linux it runs nothing before it has its rank (`OomRank`).
    const parked = asked || (process.platform === "linux" && RunnerAdmission.scripted(message.argv) !== undefined)
    const argv = parked ? RunnerAdmission.gated(message.argv) : message.argv
    // Nothing holds one that isn't parked: it may have run and been ended before a line below its start is reached.
    const memory = parked ? undefined : RunnerMemory.before(process.pid, options.memory)
    const spawned = attempt(() =>
      spawn(argv[0] ?? "", argv.slice(1), {
        cwd: message.cwd,
        env: withTools(
          CommandPath.first(
            { ...process.env, ...named, ...message.env },
            asking ? CommandPath.resolve({ ...asking, cwd: message.cwd }) : [],
          ),
        ),
        detached: process.platform !== "win32",
        stdio: [message.stdin ? "pipe" : "ignore", "pipe", "pipe", ...(parked ? ["pipe" as const] : [])],
      }),
    )
    if (spawned instanceof Error) return failed(spawned)
    spawned.once("error", (error) => {
      if (spawned.pid === undefined) return failed(error)
    })
    if (spawned.pid === undefined) return
    OomRank.raise(spawned.pid)
    const entry: Process = {
      id: message.id,
      pid: spawned.pid,
      child: spawned,
      ...(process.platform === "win32" ? {} : { session: ProcessSession.hold(spawned.pid) }),
      chunks: [],
      kept: 0,
      bytes: 0,
      sent: 0,
      released: false,
      memory,
      ...(copy === undefined ? {} : { copy: openCopy(copy), copied: true }),
    }
    processes.set(message.id, entry)
    changed()
    emit({ type: "started", id: message.id, pid: spawned.pid })
    // The parked process's gate (`RunnerAdmission.gated`): written once, then closed.
    const gate = spawned.stdio[3] as Writable | null | undefined
    gate?.on("error", () => {})
    const open = (code?: number) => {
      if (code === undefined) entry.memory = RunnerMemory.before(entry.pid, options.memory)
      gate?.end(code === undefined ? "\n" : `${code}\n`)
    }
    // A line of its own, also after output that ends none.
    const say = (line: string) => {
      const begun = (entry.chunks.at(-1)?.data.at(-1) ?? 10) !== 10
      output(entry, "stderr", new TextEncoder().encode(`${begun ? "\n" : ""}${line}\n`))
    }
    if (parked && !asked) open()
    const admitted =
      asked &&
      admission(
        { ...asked, cwd: message.cwd },
        {
          pid: spawned.pid,
          open,
          notice: say,
          stop: (code) => {
            if (entry.ended) return
            entry.stopped = code
            signal(entry, "SIGTERM")
          },
        },
      )
    let pipes = 2
    let exit: Ended | undefined
    let note: string | undefined
    const finish = (ended: Ended) => {
      if (note && !entry.ended) say(note)
      end(entry, ended)
    }
    const settle = () => {
      if (exit && pipes === 0) finish(exit)
    }
    for (const stream of ["stdout", "stderr"] as const) {
      const pipe = spawned[stream]
      pipe?.on("data", (data: Buffer) => output(entry, stream, new Uint8Array(data)))
      pipe?.once("close", () => {
        pipes--
        settle()
      })
    }
    spawned.once("exit", (code, name) => {
      if (entry.session) {
        ProcessSession.ended(entry.session)
        // openforge: a leader killed from outside (`kill <pid>`, the PID the shell tool reports) takes all it started
        // with it, as in the tool runner: the rest of a pipeline would otherwise run on, orphaned under the machine's
        // init. What outlives the daemon's own SIGTERM gets its SIGKILL here: once the leader is gone, the home sends none.
        if (name !== null && !entry.signalled) ProcessSession.signal(entry.session, name)
        if ((entry.signalled ?? name) === "SIGTERM") ProcessSession.kill(entry.session, options.killAfter ?? KILL_AFTER)
      }
      exit =
        entry.stopped !== undefined
          ? { code: entry.stopped }
          : code === null
            ? { code: null, signal: name ?? "SIGKILL" }
            : { code }
      if (!entry.signalled && entry.stopped === undefined)
        note = RunnerMemory.note(entry.memory, { code, signal: name })
      admitted?.end(code === null ? { code: null, signal: name ?? "SIGKILL" } : { code, signal: null })
      gate?.destroy()
      settle()
      // A child of the command may still hold its pipes: they are read a moment longer, then closed.
      setTimeout(() => {
        spawned.stdout?.destroy()
        spawned.stderr?.destroy()
        if (exit) finish(exit)
      }, DRAIN).unref()
    })
  }

  const terminal = (message: Extract<ToWorkerAny, { type: "pty" }>) =>
    import("#pty").then(
      (pty) => {
        const existing = processes.get(message.id)
        if (existing) return emit({ type: "started", id: message.id, pid: existing.pid })
        const proc = attempt(() =>
          pty.spawn(message.argv[0] ?? "", message.argv.slice(1), {
            name: "xterm-256color",
            cols: message.cols,
            rows: message.rows,
            cwd: message.cwd,
            // A terminal's TERM is its own, as node-pty's `name` makes it, whatever the daemon started with.
            env: { ...stringEnv(process.env), ...named, TERM: "xterm-256color", ...message.env },
          }),
        )
        if (proc instanceof Error)
          return emit({ type: "failed", id: message.id, request: "start", message: messageOf(proc) })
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
    const run = (): Promise<unknown> => {
      switch (message.call) {
        case "stat":
          return WorkerFiles.stat(message.path, false)
        case "list":
          return WorkerFiles.list(message.path)
        case "read":
          return WorkerFiles.read(message.path, message.range)
        case "write":
          return WorkerFiles.write(message.path, message.bytes)
        case "append":
          return WorkerFiles.append(message.path, message.bytes)
        case "remove":
          return WorkerFiles.remove(message.path)
        case "mkdir":
          return WorkerFiles.mkdir(message.path)
        case "move":
          return WorkerFiles.move(message.from, message.to)
      }
    }
    void run().then(
      (value) =>
        emit({
          type: "fs",
          req: message.req,
          ok: true,
          result: (value ?? null) as Extract<FromWorkerAny, { type: "fs"; ok: true }>["result"],
        }),
      (error) =>
        emit({
          type: "fs",
          req: message.req,
          ok: false,
          error: error instanceof WorkerFiles.Refused ? error.failure : { kind: "failed", message: messageOf(error) },
        }),
    )
  }

  const call = (message: Extract<ToWorkerAny, { type: "x-call" }>) => {
    const reply = (result: Promise<string | ReadonlyArray<string>>) =>
      result.then(
        (value) => emit({ type: "x-reply", req: message.req, ok: true, result: value }),
        (error) =>
          emit({
            type: "x-reply",
            req: message.req,
            ok: false,
            kind: WorkerFiles.isMissing(error) ? "not_found" : "failed",
            message: messageOf(error),
          }),
      )
    if (message.call === "realpath") return void reply(realpath(message.path))
    if (message.call === "pty-daemon") return void reply(pty.registration(message.start))
    if (message.call === "rg")
      return void reply(import("./ripgrep.js").then(({ WorkerRipgrep }) => WorkerRipgrep.carried()))
    const options = message.options
    return void reply(
      import("@opencode/util/glob").then(({ Glob }) =>
        Glob.scan(message.pattern, { ...options, ignore: options.ignore ? [...options.ignore] : undefined }),
      ),
    )
  }

  const watch = (message: Extract<ToWorkerAny, { type: "watch" }>) => {
    unwatch(message.id)
    let pending: WatchEvent[] = []
    let timer: ReturnType<typeof setTimeout> | undefined
    let seen = 0
    let marking = false
    const flush = () => {
      if (timer) clearTimeout(timer)
      timer = undefined
      const events = pending
      pending = []
      if (events.length > 0 && watches.has(message.id)) emit({ type: "watched", id: message.id, events })
    }
    const publish = (event: WatchEvent) => {
      pending.push({ type: event.type, path: event.path })
      timer ??= setTimeout(flush, WATCH_BATCH)
      seen++
      void mark()
    }
    // openforge: tells the service what stands there now, once it has been told every change up to it.
    const mark = async () => {
      if (marking) return
      marking = true
      for (let wait = MARK_QUIET; watches.get(message.id) === subscription; wait = Math.min(MARK_MOST, wait * 2)) {
        // A file being written is told of at its first change alone: the look waits until that write is over.
        await new Promise((resolve) => setTimeout(resolve, WATCH_BATCH).unref())
        const before = seen
        const found = await WorkerMarks.take(message)
        await new Promise((resolve) => setTimeout(resolve, wait).unref())
        if (seen !== before) continue
        if (found !== undefined && watches.get(message.id) === subscription)
          emit({ type: "watch-marked", id: message.id, mark: found })
        break
      }
      marking = false
    }
    // openforge: it ends here, whatever ended it, and the service is told, which asks for it again.
    const lost = (reason: string) => {
      if (watches.get(message.id) !== subscription) return
      // What it last saw goes first: the folder going away is a change too.
      flush()
      unwatch(message.id)
      const missing = !fs.existsSync(message.kind === "file" ? path.dirname(message.target) : message.target)
      emit({
        type: "watch-failed",
        id: message.id,
        message: missing ? "the folder isn't there" : reason,
        ...(missing ? { missing } : {}),
      })
    }
    const subscription = subscribe(message, publish, lost).then(
      (unsubscribe) => {
        void started()
        return unsubscribe
      },
      (error) => {
        lost(messageOf(error))
        return undefined
      },
    )
    // Compared once it sees changes: one made after the comparison is told as any other.
    const started = async () => {
      const same = message.mark !== undefined && (await WorkerMarks.take(message)) === message.mark
      if (watches.get(message.id) !== subscription) return
      emit({ type: "watch-started", id: message.id, ...(same ? { same } : {}) })
      if (!same) void mark()
    }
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

  // openforge: a link's watches are its own: the service asks for each again on the next one.
  const unwatchAll = () => [...watches.keys()].forEach(unwatch)

  const openSocket = (message: Extract<ToWorkerAny, { type: "x-socket" }>) => {
    if (message.path !== pty.socket())
      return emit({ type: "x-socket-closed", sid: message.sid, message: "not the terminal program's socket" })
    const socket = net.createConnection({ path: message.path })
    sockets.set(message.sid, socket)
    let failure: string | undefined
    socket.once("connect", () => emit({ type: "x-socket-open", sid: message.sid }))
    socket.on("data", (data: Buffer) => emit({ type: "x-socket-data", sid: message.sid, data: new Uint8Array(data) }))
    socket.on("error", (error) => {
      failure = messageOf(error)
      socket.destroy()
    })
    socket.once("close", () => {
      if (sockets.get(message.sid) !== socket) return
      sockets.delete(message.sid)
      emit(
        failure
          ? { type: "x-socket-closed", sid: message.sid, message: failure }
          : { type: "x-socket-closed", sid: message.sid },
      )
    })
  }

  const closeSockets = () => {
    const open = [...sockets.values()]
    sockets.clear()
    open.forEach((socket) => socket.destroy())
  }

  const receive = (message: ToWorkerAny) => {
    if (message.type !== "ping") options.heard?.()
    if (earlier.forward(message)) return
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
      case "x-socket":
        return openSocket(message)
      case "x-socket-data":
        return void sockets.get(message.sid)?.write(message.data)
      case "x-socket-close":
        return void sockets.get(message.sid)?.destroy()
      case "ping":
        return emit({ type: "pong", n: message.n })
      case "x-admission":
        return void asks.set(message.id, {
          socket: message.socket,
          command: message.command,
          ...(message.session ? { session: message.session } : {}),
          ...(message.chat ? { chat: message.chat } : {}),
          ...(message.project ? { project: message.project } : {}),
          ...(message.track ? { track: message.track } : {}),
          ...(message.task ? { task: message.task } : {}),
          ...(message.agent ? { agent: message.agent } : {}),
          ...(message.top ? { top: message.top } : {}),
          ...(message.topAgent ? { topAgent: message.topAgent } : {}),
        })
      case "x-path":
        return void paths.set(message.id, {
          ...(message.base === undefined ? {} : { base: message.base }),
          ...(message.within === undefined ? {} : { within: message.within }),
          folders: message.folders,
        })
      case "x-output":
        copies.set(message.id, message.path)
        return prune(path.dirname(message.path))
      case "x-adopt": {
        const own = message.ids.flatMap((id) => {
          const process = processes.get(id)
          return process && !process.released ? [listed(process)] : []
        })
        return void earlier
          .adopt(message.ids.filter((id) => !processes.has(id)))
          .then((found) => emit({ type: "x-adopted", req: message.req, processes: [...own, ...found] }))
      }
      default:
        // Peer links (Iroh between workers) are not part of this worker.
        if ("req" in message && message.req !== undefined)
          return emit({ type: "peer", req: message.req, ok: false, message: "this worker has no peer links" })
    }
  }

  return {
    instance,
    connect: (next) => {
      const previous = link
      link = next
      previous?.close()
      for (const process of processes.values()) process.sent = undefined
      earlier.linked()
      unwatchAll()
      closeSockets()
      pty.linked(true)
      next.send(hello())
      changed()
      return {
        receive: (message) => {
          if (link === next) receive(message)
        },
        closed: () => {
          if (link !== next) return
          link = undefined
          unlinked = Date.now()
          for (const process of processes.values()) process.sent = undefined
          earlier.linked()
          unwatchAll()
          closeSockets()
          pty.linked(false)
          forget()
          changed()
        },
      }
    },
    idle: () =>
      link === undefined && processes.size === 0 && earlier.size() === 0 && watches.size === 0 && !pty.running(),
    stop: async () => {
      earlier.stop()
      closeSockets()
      pty.stop()
      unwatchAll()
      const running = [...processes.values()].filter((process) => !process.ended)
      running.forEach((process) => signal(process, "SIGTERM"))
      const deadline = Date.now() + 3_000
      while (running.some((process) => !process.ended) && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 50))
      running.forEach((process) => signal(process, "SIGKILL"))
      // openforge: what outlived its leader, too.
      running.forEach((process) => process.session && ProcessSession.signal(process.session, "SIGKILL"))
    },
  }
}

/**
 * `openforge worker serve --for <service> --machine <name>`: the daemon of this user, release, service and machine.
 * Takes their lock (another daemon holding it means this one is not needed), listens on its socket, serves one link at
 * a time (that machine's of its service; another name of the service that reaches this user has a daemon of its own)
 * and exits once it has been idle for `IDLE_EXIT`. It has no terminal: SIGHUP is ignored.
 */
export const main = async (input: {
  readonly version: string
  readonly service: string
  readonly machine?: string
  /** openforge: how long it stays with no link and nothing running; `IDLE_EXIT` by default. */
  readonly idle?: number
}) => {
  const idle = input.idle ?? IDLE_EXIT
  const paths = WorkerPaths.files(input.version, input.service, input.machine)
  fs.mkdirSync(path.dirname(paths.socket), { recursive: true, mode: 0o700 })
  fs.chmodSync(path.dirname(paths.socket), 0o700)
  const lock = await RunnerLock.acquire(paths.lock)
  if (!lock) return 0
  process.on("SIGHUP", () => {})
  let timer: ReturnType<typeof setTimeout> | undefined
  let finish: (code: number) => void = () => {}
  const finished = new Promise<number>((resolve) => (finish = resolve))
  const worker = make({
    version: input.version,
    service: input.service,
    ...(input.machine ? { machine: input.machine } : {}),
    changed: () => {
      if (timer) clearTimeout(timer)
      timer = undefined
      if (worker.idle()) timer = setTimeout(() => finish(0), idle)
    },
    heard: settler(),
  })
  // openforge: before the first link, so a CLI the service has told of this daemon finds its record.
  const left = input.machine
    ? attempt(() =>
        WorkerRecord.write(input.version, {
          service: input.service,
          machine: input.machine!,
          instance: worker.instance,
        }),
      )
    : undefined
  if (left instanceof Error)
    process.stderr.write(`${new Date().toISOString()} no record of this machine's name was left: ${left.message}\n`)
  fs.rmSync(paths.socket, { force: true })
  const server = net.createServer((socket) => serveSocket(worker, socket))
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(paths.socket, () => resolve())
  })
  fs.chmodSync(paths.socket, 0o600)
  fs.writeFileSync(paths.pid, String(process.pid))
  timer = setTimeout(() => finish(0), idle)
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

/** Serves the worker on one socket: 4-byte big-endian length-prefixed JSON frames, as `WorkerClient.stdio` speaks them. */
export const serveSocket = (worker: Interface, socket: net.Socket) => {
  const served = worker.connect({
    send: (message) => {
      if (!socket.destroyed) socket.write(encode(message))
    },
    close: () => socket.end(),
  })
  const frames = WorkerFrames.framer()
  socket.on("data", (chunk: Buffer) => {
    const received = frames(chunk)
    if (!received) return socket.destroy()
    for (const frame of received) {
      const message = attempt(() => decode(frame))
      if (message instanceof Error) return socket.destroy()
      served.receive(message)
    }
  })
  socket.on("error", () => socket.destroy())
  socket.on("close", () => served.closed())
}

/** A message as a frame. Bytes travel as base64, as the protocol's schemas encode them. */
export const encode = (message: FromWorkerAny | Hello) => WorkerFrames.frame(message)

/** A frame as the home's message: its bytes (a write's, an append's, stdin's) back from base64. */
export const decode = (frame: Uint8Array): ToWorkerAny => {
  const message = JSON.parse(Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength).toString("utf8"))
  if (message.type === "fs" && (message.call === "write" || message.call === "append"))
    message.bytes = new Uint8Array(Buffer.from(message.bytes, "base64"))
  if ((message.type === "stdin" || message.type === "x-socket-data") && typeof message.data === "string")
    message.data = new Uint8Array(Buffer.from(message.data, "base64"))
  return message
}

/**
 * A watch as the watcher's native subscriptions make it: fs.watch for a file or entries, Parcel for a directory. Fails
 * when it can't start; `lost` is told when it stops seeing changes later.
 */
const subscribe = async (
  message: Extract<ToWorkerAny, { type: "watch" }>,
  publish: (event: WatchEvent) => void,
  lost: (reason: string) => void,
): Promise<() => Promise<void> | void> => {
  if (message.kind === "file" || message.kind === "entries") {
    const directory = message.kind === "file" ? path.dirname(message.target) : message.target
    const names = new Set(message.kind === "file" ? [path.basename(message.target)] : message.names)
    const watched = FolderID.at(directory)
    const watcher = attempt(() =>
      fs.watch(directory, { recursive: false }, (_event, file) => {
        // The folder itself deleted or moved is told by its own name; what stands at its path now isn't watched.
        if ((!file || file === path.basename(directory)) && FolderID.at(directory) !== watched) {
          for (const name of names) publish({ path: path.join(directory, name), type: "update" })
          return lost(WENT)
        }
        if (file && !names.has(file)) return
        for (const name of file ? [file] : names) publish({ path: path.join(directory, name), type: "update" })
      }),
    )
    if (watcher instanceof Error) throw watcher
    watcher.on("error", (error) => lost(messageOf(error)))
    return () => watcher.close()
  }
  const backend =
    process.platform === "linux"
      ? "inotify"
      : process.platform === "darwin"
        ? "fs-events"
        : process.platform === "win32"
          ? "windows"
          : undefined
  if (!backend) throw new Error(`folders can't be watched on ${process.platform}`)
  // @ts-ignore: the wrapper has no types of its own
  const { createWrapper } = await import("@parcel/watcher/wrapper.js")
  const { default: loadBinding } = await import("../../filesystem/watcher-binding.js")
  const native = createWrapper(loadBinding()) as typeof import("@parcel/watcher")
  // The backend may name the folder by its canonical path, which can't be looked up once it is gone.
  const real = await realpath(message.target)
  const subscription = await parcel(() =>
    native.subscribe(
      message.target,
      (error, events) => {
        // Parcel calls a subscription no more after an error, nor once its folder is deleted or moved.
        if (error) return lost(messageOf(error))
        for (const event of events) publish({ type: event.type, path: event.path })
        if (events.some((event) => event.type === "delete" && (event.path === message.target || event.path === real)))
          lost(WENT)
      },
      { ignore: [...message.ignore], backend },
    ),
  )
  return () => parcel(() => subscription.unsubscribe())
}

const WENT = "the folder was deleted or moved"

// Parcel's calls, one at a time. Parcel lets its shared backend go once its last subscription ends, even while a
// subscribe that already holds that backend is under way; what that subscribe adds then dies with the backend, without
// an error. A link that comes back sends every watch again, which ends each and starts it anew at once (`watch`).
let parcelCalls: Promise<unknown> = Promise.resolve()
const parcel = <A>(call: () => Promise<A>): Promise<A> => {
  const result = parcelCalls.then(call)
  parcelCalls = result.catch(() => undefined)
  return result
}

/**
 * Collects the heap once the daemon has been quiet a moment, so what a burst of work held goes back to the system. That
 * holds the whole process, so only the daemon does it, whose process is its own.
 */
const settler = () => {
  let timer: ReturnType<typeof setTimeout> | undefined
  return () => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      ;(globalThis as { Bun?: { gc: (force: boolean) => void } }).Bun?.gc(true)
    }, SETTLE)
    timer.unref()
  }
}

// The shell a command on this machine runs under, as a service here would pick it: the user's own when it is one of
// the POSIX shells, else bash, else sh.
const shell = () => {
  const preferred = process.env.SHELL
  if (preferred && /\/(bash|zsh|ksh|dash|sh)$/.test(preferred) && fs.existsSync(preferred)) return preferred
  return ["/bin/bash", "/usr/bin/bash"].find((candidate) => fs.existsSync(candidate)) ?? "sh"
}

const attempt = <A>(run: () => A): A | Error => {
  try {
    return run()
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error))
  }
}

const stringEnv = (env: NodeJS.ProcessEnv) =>
  Object.fromEntries(Object.entries(env).flatMap(([key, value]) => (value === undefined ? [] : [[key, value]])))

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))
