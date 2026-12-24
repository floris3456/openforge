export * as ShellRunner from "./runner.js"

import { readdir, readFile, rm, stat } from "node:fs/promises"
import path from "node:path"
import { RunnerClient } from "@opencode/runner/client"
import { RunnerOutput } from "@opencode/runner/output"
import { RunnerPaths } from "@opencode/runner/paths"
import { RunnerProtocol } from "@opencode/runner/protocol"
import type { RunnerServer } from "@opencode/runner/server"
import { Continuity } from "@opencode/schema/continuity"
import { Location } from "@opencode/schema/location"
import { Shell } from "@opencode/schema/shell"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { ProcessSession } from "@opencode/util/process-session"
import { Context, Deferred, Effect, Exit, Layer, Option, Queue, Schema, Scope, Stream } from "effect"
import { App } from "../app.js"
import { Bus } from "../bus.js"
import { ShellPage } from "./page.js"

export const DIRECTORY = "shell"
const STOPPED = "the tool runner stopped unexpectedly"
// Recent exited commands stay observable in memory per Location, including their file-backed output.
const EXITED_LIMIT = 25
// The files of the ones before those stay for the hourly cleanup (`ShellFiles`): a chat may read the path it was given, and
// a call taken up after a restart may not have read its result yet. `require` knows such a command again by its exit
// file. Only of those a chat was told in full (`told`) no more than this many per Location stay.
const TOLD_LIMIT = 2_000
// A runner is up within a tenth of a second; one that took this long is logged, as every command waits for it.
const SLOW_START = 5_000
// A live view never falls further behind than one page; it skips ahead instead.
const LAG = RunnerOutput.CHUNK

export class NotFoundError extends Schema.TaggedError<NotFoundError>()("Shell.NotFoundError", {
  id: Shell.ID,
}) {}

export class RunnerStoppedError extends Schema.TaggedError<RunnerStoppedError>()("Shell.RunnerStoppedError", {
  id: Shell.ID,
  message: Schema.String,
}) {}

// What a later service needs to know a command again; the runner keeps it and writes it into the exit file.
const Meta = Schema.Struct({
  command: Schema.String,
  cwd: Schema.String,
  shell: Schema.String,
  file: Schema.String,
  copy: Schema.optionalKey(Schema.Struct({ machine: Schema.String, file: Schema.String })),
  metadata: Shell.Metadata,
  started: Schema.Number,
  location: Location.Ref,
  sandboxNote: Schema.optionalKey(Schema.String),
})
const decodeMeta = Schema.decodeUnknownOption(Meta)

export type Page = { readonly offset: number; readonly data: Buffer; readonly size: number }

/** Controls a running command, wherever it runs. */
export interface Control {
  /** SIGTERM ends the command (SIGKILL follows); `remove` also deletes its files once it has ended. */
  readonly signal: (signal: string, remove: boolean) => Effect.Effect<void>
  readonly deadline: (at: number | null) => Effect.Effect<void>
  /** Output printed so far; undefined when it can no longer be read here, as the exit is then on its way. */
  readonly read: (offset: number, limit: number) => Effect.Effect<Page | undefined>
  readonly watch: (offset: number) => Stream.Stream<RunnerClient.WatchEvent, unknown>
}

/** How an attached command ended; the rest of its exit is known from its start. */
export type Ended = Omit<RunnerProtocol.Exit, "id" | "pid" | "started" | "meta">

export type StartInput = {
  readonly info: Shell.Info
  readonly location: Location.Ref
  /** What the result of a sandboxed command that failed says about the sandbox. */
  readonly sandboxNote?: string
  /** Final: already wrapped, for example in a sandbox. */
  readonly argv: readonly [string, ...string[]]
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  /** Milliseconds since the epoch. */
  readonly deadline: number | undefined
  /** The admission service the runner asks before the command runs. */
  readonly admission?: RunnerProtocol.Admission
  /** What the command may take of this computer. */
  readonly limits?: RunnerProtocol.Limits
}

export interface Interface {
  /**
   * Starts a command in this release's runner, starting the runner first when none runs. Until the runner is up the
   * command hasn't started: the call can then be interrupted, also in an uninterruptible region, and `stopped` ends it.
   */
  readonly start: <E = never>(
    input: StartInput,
    stopped?: Effect.Effect<never, E>,
  ) => Effect.Effect<Shell.Info, AppProcess.AppProcessError | E>
  /**
   * Registers a command this service runs itself (see `ShellInProcess`). The returned effect reports its end and,
   * as a runner would, writes its exit file, or removes its files once it has been removed.
   */
  readonly attach: (input: {
    readonly info: Shell.Info
    readonly location: Location.Ref
    readonly sandboxNote?: string
    readonly control: Control
  }) => Effect.Effect<(ended: Ended) => Effect.Effect<void>>
  /** Also commands of an earlier service or forgotten since: adopted from a runner, or from their exit file. */
  readonly get: (id: Shell.ID) => Effect.Effect<Shell.Info, NotFoundError>
  readonly wait: (id: Shell.ID) => Effect.Effect<Shell.Info, NotFoundError | RunnerStoppedError>
  readonly output: (id: Shell.ID, input?: Shell.OutputInput) => Effect.Effect<Shell.Output, NotFoundError>
  readonly watch: (id: Shell.ID, input?: Shell.WatchInput) => Stream.Stream<Shell.WatchEvent, NotFoundError>
  readonly timeout: (id: Shell.ID, duration: number) => Effect.Effect<Shell.Info, NotFoundError>
  readonly remove: (id: Shell.ID) => Effect.Effect<void, NotFoundError>
  /** Ends a running command (SIGTERM, then SIGKILL) and keeps it, output file included; `wait` observes the exit. */
  readonly stop: (id: Shell.ID) => Effect.Effect<Shell.Info, NotFoundError>
  /** Running commands of one Location. */
  readonly list: (location: Location.Ref) => Effect.Effect<Shell.Info[]>
  /** Whether a command the chat started still runs, in whichever Location. */
  readonly runsFor: (sessionID: string) => Effect.Effect<boolean>
  /** Newlines a finished command printed. */
  readonly lines: (id: Shell.ID) => Effect.Effect<number, NotFoundError>
  /** What the result of a sandboxed command that failed says about the sandbox; undefined when unsandboxed. */
  readonly sandboxNote: (id: Shell.ID) => Effect.Effect<string | undefined, NotFoundError>
  /** Why a killed command has no exit of its own, when its host said: a machine's worker that lost it, for example. */
  readonly killed: (id: Shell.ID) => Effect.Effect<string | undefined, NotFoundError>
  /**
   * A chat was told all this command printed and not where its file is, so the file needn't stay as long. Said of a
   * command only when it is certain: one that nobody says it of keeps its file.
   */
  readonly told: (id: Shell.ID) => Effect.Effect<void>
  /** The output files of the commands known here, which the cleanup leaves alone; asked once every runner was tried. */
  readonly files: Effect.Effect<ReadonlySet<string>>
  /** Locations with a running command. */
  readonly running: Effect.Effect<ReadonlyArray<Location.Ref>>
  /**
   * The runners found at start that hold commands, once each has been tried (at most 5 s from the start): a release
   * switch rolls back when one can't be reached, since its commands would not reach their tool calls.
   */
  readonly runners: Effect.Effect<ReadonlyArray<Continuity.Runner>>
  /**
   * The service is shutting down: from now on a remove leaves its command running in the runner and its files in
   * place, so the next service picks it up. Other interruptions (a cancelled job, a user stopping a turn) still end
   * their commands.
   */
  readonly detach: Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/ShellRunner") {}

export type Options = {
  /**
   * Starts the runner of a folder detached, for example `openforge runner <folder>`. Without it the runner runs
   * inside this process, and its commands end with it.
   */
  readonly launch?: (directory: string) => Effect.Effect<RunnerClient.Launched | void, RunnerClient.RunnerError>
  /** How many forgotten commands per Location that were told in full keep their files; 2,000 when unset. */
  readonly told?: number
}

/** Starts runners as `command <folder>`, detached from this process. */
export const detached = (command: ReadonlyArray<string>) => (directory: string) =>
  RunnerClient.launch([...command, directory], directory)

type Entry = {
  info: Shell.Info
  readonly location: Location.Ref
  readonly key: string
  readonly sandboxNote: string | undefined
  readonly done: Deferred.Deferred<Shell.Info, NotFoundError | RunnerStoppedError>
  readonly session: ProcessSession.Held | undefined
  control: Control | undefined
  /** The runner connection that reports its end, while it runs in a runner. */
  remote: Remote | undefined
  exit: RunnerProtocol.Exit | undefined
  removed: boolean
  told: boolean
}

/** An ended command a runner listed, known once something asks for it. */
type Listed = {
  readonly info: Shell.Info
  readonly location: Location.Ref
  readonly sandboxNote?: string
  readonly exit: RunnerProtocol.Exit
}

type Remote = {
  readonly directory: string
  readonly connection: RunnerClient.Connection
  readonly scope: Scope.Closeable
  closed: boolean
}

const key = (ref: Location.Ref) => `${ref.directory}\0${ref.workspaceID ?? ""}`

const layer = (options: Options) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const global = yield* Global.Service
      const bus = yield* Bus.Service
      const app = yield* App.Service
      const scope = yield* Scope.Scope
      // A runner hosted in this process gets a folder of its own, so no other service starts commands in it.
      const current = options.launch
        ? RunnerPaths.directory(global.state, app.version)
        : path.join(global.tmp, "runner", `${app.version}-${process.pid}`)
      const shells = path.join(global.data, DIRECTORY)
      const entries = new Map<Shell.ID, Entry>()
      const listed = new Map<Shell.ID, Listed>()
      const exited = new Map<string, Shell.ID[]>()
      /** Output files of forgotten commands that were told in full, per Location, oldest first. */
      const forgotten = new Map<string, Map<Shell.ID, string>>()
      const remotes = new Map<string, Remote>()
      let starting: Deferred.Deferred<Remote, RunnerClient.RunnerError> | undefined
      const adopted = yield* Deferred.make<void>()
      const runFork = Effect.runForkWith(yield* Effect.context())
      let detaching = false
      let hosted: RunnerServer.Runner | undefined

      const host = Effect.tryPromise({
        try: async () => {
          const { RunnerServer } = await import("@opencode/runner/server")
          // Another process's runner serves the folder; connecting to it is all that is needed.
          hosted = await RunnerServer.serve({
            directory: current,
            version: app.version,
            log: (line) => runFork(Effect.logWarning(line)),
          }).catch((cause: unknown) => {
            if (cause instanceof RunnerServer.LockedError) return undefined
            throw cause
          })
        },
        catch: (cause) => new RunnerClient.RunnerError({ reason: "spawn", message: RunnerProtocol.messageOf(cause) }),
      })
      const launch = options.launch?.(current) ?? host
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          // A runner hosted here ends with this service, as its commands would have without one.
          if (!hosted) return
          await hosted.shutdown()
          await rm(current, { recursive: true, force: true })
        }),
      )

      const publishExited = (entry: Entry) =>
        bus.publish(
          Shell.Event.Exited,
          {
            id: entry.info.id,
            ...(entry.info.exit !== undefined ? { exit: entry.info.exit } : {}),
            status: entry.info.status,
          },
          { location: entry.location },
        )

      const forget = Effect.fnUntraced(function* (entry: Entry) {
        entries.delete(entry.info.id)
        const order = exited.get(entry.key)
        const index = order?.indexOf(entry.info.id) ?? -1
        if (order && index !== -1) order.splice(index, 1)
        entry.removed = true
        yield* Deferred.fail(entry.done, new NotFoundError({ id: entry.info.id }))
      })

      const discard = (file: string) =>
        Effect.tryPromise(() =>
          Promise.all([rm(file, { force: true }), rm(RunnerPaths.exit(file), { force: true })]),
        ).pipe(Effect.catch((cause) => Effect.logWarning("cannot remove a shell command's files", { file, cause })))

      // A command whose exit file can't be written still ends; a later service just won't know it.
      const writeExit = (file: string, exit: RunnerProtocol.Exit) =>
        Effect.tryPromise(() => RunnerOutput.writeAtomic(RunnerPaths.exit(file), JSON.stringify(exit))).pipe(
          Effect.catch((cause) => Effect.logWarning("cannot write a shell command's exit file", { file, cause })),
        )

      const evict = Effect.fnUntraced(function* (entry: Entry) {
        yield* forget(entry)
        if (entry.told) {
          const files = forgotten.get(entry.key) ?? new Map<Shell.ID, string>()
          forgotten.set(entry.key, files.set(entry.info.id, entry.info.file))
          for (const [id, file] of files) {
            if (files.size <= (options.told ?? TOLD_LIMIT)) break
            files.delete(id)
            yield* discard(file)
          }
        }
        yield* bus.publish(Shell.Event.Deleted, { id: entry.info.id }, { location: entry.location })
      })

      // `announce` is false for a command that ended before this service knew it. Uninterruptible: the watch that
      // reports an exit ends with its connection, which closes as soon as the runner has nothing left to run.
      const finish = (entry: Entry, exit: RunnerProtocol.Exit, announce = true) =>
        settle(entry, exit, announce).pipe(Effect.uninterruptible)

      const settle = Effect.fnUntraced(function* (entry: Entry, exit: RunnerProtocol.Exit, announce: boolean) {
        if (entry.exit) return
        entry.exit = exit
        entry.control = undefined
        entry.remote = undefined
        if (entry.removed) return
        entry.info = terminal(entry.info, exit)
        // Evict before waking waiters, so one that looks at older commands next sees the retained set.
        const order = exited.get(entry.key) ?? []
        exited.set(entry.key, order)
        order.push(entry.info.id)
        while (order.length > EXITED_LIMIT) {
          const oldest = entries.get(order[0])
          if (!oldest) {
            order.shift()
            continue
          }
          yield* evict(oldest)
        }
        yield* exit.status === "failed"
          ? Deferred.fail(entry.done, new RunnerStoppedError({ id: entry.info.id, message: exit.error ?? STOPPED }))
          : Deferred.succeed(entry.done, entry.info)
        if (announce) yield* publishExited(entry)
      })

      const register = (input: {
        info: Shell.Info
        location: Location.Ref
        sandboxNote?: string
        session?: ProcessSession.Held
        control?: Control
        exit?: RunnerProtocol.Exit
      }) =>
        Effect.gen(function* () {
          const entry: Entry = {
            info: input.info,
            location: input.location,
            key: key(input.location),
            sandboxNote: input.sandboxNote,
            done: yield* Deferred.make<Shell.Info, NotFoundError | RunnerStoppedError>(),
            session: input.session,
            control: input.control,
            remote: undefined,
            exit: undefined,
            removed: false,
            told: forgotten.get(key(input.location))?.delete(input.info.id) ?? false,
          }
          entries.set(input.info.id, entry)
          if (input.exit) yield* finish(entry, input.exit, false)
          return entry
        })

      // A runner went away while commands of it ran: those that finished meanwhile are read from their exit files;
      // the rest lost their runner, so they are stopped here and they are reported failed.
      const orphaned = Effect.fnUntraced(function* (entry: Entry) {
        const exit = yield* readExit(entry.info.file)
        if (exit) return yield* finish(entry, exit)
        if (entry.session) stop(entry.session)
        const now = Date.now()
        const printed = yield* Effect.promise(() => count(entry.info.file))
        const failed = exitOf(entry, { status: "failed", error: STOPPED, ended: now, ...printed })
        yield* writeExit(entry.info.file, failed)
        yield* finish(entry, failed)
      })

      const closed = Effect.fnUntraced(function* (remote: Remote, reason: RunnerClient.Closed): Effect.fn.Return<void> {
        remote.closed = true
        if (remotes.get(remote.directory) === remote) remotes.delete(remote.directory)
        yield* Scope.close(remote.scope, Exit.void)
        if (detaching) return
        const running = [...entries.values()].filter(
          (entry) => entry.remote === remote && !entry.exit && !entry.removed,
        )
        if (running.length === 0) return
        // A dropped connection to a runner that still lives is picked up again.
        if (reason === "lost" && (yield* connectTo(remote.directory).pipe(Effect.option))._tag === "Some") return
        yield* Effect.forEach(running, orphaned, { discard: true })
      })

      const control = (remote: Remote, id: Shell.ID, session: ProcessSession.Held, file: string): Control => ({
        signal: (signal, remove) =>
          remote.connection.signal(id, signal, { remove }).pipe(
            Effect.catch(() =>
              Effect.gen(function* () {
                // The runner is gone; the command is stopped directly.
                if (signal === "SIGTERM") stop(session)
                if (remove) yield* discard(file)
              }),
            ),
          ),
        deadline: (at) => remote.connection.deadline(id, at).pipe(Effect.ignore),
        read: (offset, limit) =>
          RunnerClient.read(remote.directory, id, offset, limit).pipe(
            Effect.map((page): Page | undefined => page),
            Effect.orElseSucceed(() => undefined),
          ),
        watch: (offset) =>
          Stream.unwrap(
            RunnerClient.connect(remote.directory).pipe(
              Effect.map((connection) => connection.watch(id, { offset, output: true, lag: LAG })),
            ),
          ),
      })

      const track = Effect.fnUntraced(function* (remote: Remote, entry: Entry) {
        entry.remote = remote
        yield* remote.connection.watch(entry.info.id, { offset: 0, output: false }).pipe(
          Stream.runForEach((event) => (event.type === "exit" ? finish(entry, event.exit) : Effect.void)),
          Effect.ignore,
          Effect.forkIn(remote.scope, { startImmediately: true }),
        )
      })

      // Knows a runner's commands: adopts those this service does not know yet and follows the running ones.
      const adopt = Effect.fnUntraced(function* (remote: Remote) {
        const commands = yield* remote.connection.list.pipe(Effect.orElseSucceed(() => []))
        yield* Effect.forEach(
          commands,
          Effect.fnUntraced(function* (command) {
            if (command.removed) return
            const known = entries.get(Shell.ID.make(command.id))
            if (known) {
              if (known.exit || known.removed) return
              known.control = control(
                remote,
                known.info.id,
                known.session ?? ProcessSession.hold(command.pgid),
                known.info.file,
              )
              if (command.exit) return yield* finish(known, command.exit)
              return yield* track(remote, known)
            }
            const decoded = decodeMeta(command.meta)
            if (decoded._tag === "None") return
            const info = describe(command.id, decoded.value, command.pid)
            const location = decoded.value.location
            const sandboxNote = decoded.value.sandboxNote
            // Registered only once asked for, as one known from its exit file: registering every ended command a
            // runner lists, in its order, would push one that just ended out of the Location's kept ones, deleting its
            // files before the call waiting for it reads them (an older release's runner lists up to 256).
            if (command.exit) {
              listed.set(info.id, { info, location, sandboxNote, exit: command.exit })
              return
            }
            const session = ProcessSession.hold(command.pgid)
            const entry = yield* register({
              info,
              location,
              sandboxNote,
              session,
              control: control(remote, info.id, session, info.file),
            })
            yield* track(remote, entry)
          }),
          { discard: true },
        )
      })

      const connectTo = Effect.fnUntraced(function* (
        directory: string,
        start?: Effect.Effect<RunnerClient.Launched | void, RunnerClient.RunnerError>,
      ): Effect.fn.Return<Remote, RunnerClient.RunnerError> {
        const remoteScope = yield* Scope.fork(scope)
        const connection = yield* (
          start ? RunnerClient.connectOrStart(directory, start) : RunnerClient.connect(directory)
        ).pipe(
          Scope.provide(remoteScope),
          Effect.onError(() => Scope.close(remoteScope, Exit.void)),
        )
        const remote: Remote = { directory, connection, scope: remoteScope, closed: false }
        remotes.set(directory, remote)
        yield* connection.closed.pipe(
          Effect.flatMap((reason) => closed(remote, reason)),
          Effect.forkIn(scope, { startImmediately: true }),
        )
        yield* adopt(remote)
        return remote
      })

      // The commands sent while the runner starts share that start and what comes of it. It belongs to the service, not
      // to the command that asked first: one that is stopped meanwhile only leaves.
      const runner = Effect.suspend(() => {
        if (starting) return Deferred.await(starting)
        const existing = remotes.get(current)
        if (existing && !existing.closed) return Effect.succeed(existing)
        const started = Deferred.makeUnsafe<Remote, RunnerClient.RunnerError>()
        starting = started
        const began = performance.now()
        return connectTo(current, launch).pipe(
          Effect.onExit((exit) =>
            Effect.suspend(() => {
              starting = undefined
              Deferred.doneUnsafe(started, exit)
              const ms = Math.round(performance.now() - began)
              if (ms < SLOW_START) return Effect.void
              return Effect.logWarning("the tool runner took long to start", { ms, started: Exit.isSuccess(exit) })
            }),
          ),
          Effect.forkIn(scope, { startImmediately: true }),
          Effect.andThen(Deferred.await(started)),
        )
      })

      // Commands still running in a runner of this or an earlier release, from before this service started. A folder
      // with no runner, or one closing because nothing runs in it, holds no commands; any other failure is reported.
      const found = new Map<string, Continuity.Runner>()
      const trying = yield* Deferred.make<void>()
      yield* Effect.promise(() => readdir(RunnerPaths.root(global.state)).catch(() => [] as string[])).pipe(
        Effect.tap((names) => (names.length === 0 ? Effect.void : Deferred.succeed(trying, undefined))),
        Effect.flatMap((names) =>
          Effect.forEach(
            names,
            (name) => {
              const directory = path.join(RunnerPaths.root(global.state), name)
              found.set(directory, { version: name, reachable: false, reason: "it did not answer" })
              return connectTo(directory).pipe(
                // Asking for a command of an earlier service waits for all of these, and with it a restart's recovery of
                // every chat, so a runner that hangs is given up: its commands read as lost.
                Effect.timeoutOrElse({
                  duration: "30 seconds",
                  orElse: () =>
                    Effect.fail(new RunnerClient.RunnerError({ reason: "lost", message: "it did not answer" })),
                }),
                Effect.match({
                  onSuccess: (remote) => found.set(directory, { version: remote.connection.version, reachable: true }),
                  onFailure: (error) =>
                    error.reason === "unavailable" || error.reason === "closing"
                      ? found.delete(directory)
                      : found.set(directory, { version: name, reachable: false, reason: error.message }),
                }),
              )
            },
            { concurrency: 8, discard: true },
          ),
        ),
        Effect.ensuring(Deferred.succeed(adopted, undefined)),
        Effect.forkIn(scope, { startImmediately: true }),
      )
      // One wait for all who ask: a restart asks for every chat it takes up, one after the other. With no runner to try
      // there is no timer, which would keep a Durable Object from hibernating.
      const tried = yield* Deferred.make<void>()
      yield* Effect.raceFirst(
        Deferred.await(adopted),
        Deferred.await(trying).pipe(Effect.andThen(Effect.sleep("5 seconds"))),
      ).pipe(Effect.andThen(Deferred.succeed(tried, undefined)), Effect.forkIn(scope, { startImmediately: true }))

      // Finished commands of an earlier service, or forgotten since, known only from their exit file.
      const fromDisk = Effect.fnUntraced(function* (id: Shell.ID) {
        const known = [...forgotten.values()].flatMap((files) => files.get(id) ?? [])
        const files =
          known.length > 0
            ? known
            : (yield* Effect.promise(() => readdir(shells).catch(() => [] as string[]))).map((project) =>
                path.join(shells, project, `${id}.out`),
              )
        for (const file of files) {
          const exit = yield* readExit(file)
          if (!exit) continue
          const decoded = decodeMeta(exit.meta)
          if (decoded._tag === "None") return undefined
          return yield* register({
            info: describe(id, decoded.value, exit.pid),
            location: decoded.value.location,
            sandboxNote: decoded.value.sandboxNote,
            exit,
          })
        }
        return undefined
      })

      const require = Effect.fnUntraced(function* (id: Shell.ID) {
        const known = entries.get(id)
        if (known) return known
        yield* Deferred.await(adopted)
        const ended = listed.get(id)
        listed.delete(id)
        const entry = entries.get(id) ?? (ended ? yield* register(ended) : yield* fromDisk(id))
        if (!entry) return yield* new NotFoundError({ id })
        return entry
      })

      const start = Effect.fn("ShellRunner.start")(function* <E = never>(
        input: StartInput,
        stopped?: Effect.Effect<never, E>,
      ) {
        const failure = (cause: unknown) => new AppProcess.AppProcessError({ command: input.info.command, cause })
        const request: RunnerProtocol.Start = {
          id: input.info.id,
          argv: [...input.argv],
          cwd: input.cwd,
          env: { ...input.env },
          deadline: input.deadline ?? null,
          output: input.info.file,
          meta: meta(input.info, input.location, input.sandboxNote),
          ...(input.admission ? { admission: input.admission } : {}),
          ...(input.limits ? { limits: input.limits } : {}),
        }
        const up = Effect.interruptible(stopped ? Effect.raceFirst(runner, stopped) : runner)
        const attempt = up.pipe(
          Effect.flatMap((remote) =>
            remote.connection.start(request).pipe(
              Effect.map((started) => ({ remote, started })),
              Effect.tapError((error) =>
                Effect.sync(() => {
                  if (!exiting(error)) return
                  remote.closed = true
                  if (remotes.get(remote.directory) === remote) remotes.delete(remote.directory)
                }),
              ),
            ),
          ),
        )
        // A runner that is exiting because its last command ended refuses new ones; the next one takes them.
        const { remote, started } = yield* attempt.pipe(
          Effect.catchIf(exiting, () => attempt),
          Effect.mapError((error) => (error instanceof RunnerClient.RunnerError ? failure(error) : error)),
        )
        const session = ProcessSession.hold(started.command.pgid)
        const entry = yield* register({
          info: { ...input.info, pid: started.command.pid },
          location: input.location,
          sandboxNote: input.sandboxNote,
          session,
          control: control(remote, input.info.id, session, input.info.file),
        })
        yield* track(remote, entry)
        yield* bus.publish(Shell.Event.Created, { info: entry.info }, { location: input.location })
        return entry.info
      })

      const attach: Interface["attach"] = Effect.fnUntraced(function* (input) {
        const entry = yield* register(input)
        yield* bus.publish(Shell.Event.Created, { info: entry.info }, { location: input.location })
        return (ended) =>
          Effect.gen(function* () {
            const exit = exitOf(entry, ended)
            yield* entry.removed ? discard(entry.info.file) : writeExit(entry.info.file, exit)
            yield* finish(entry, exit)
          })
      })

      const output = Effect.fnUntraced(function* (id: Shell.ID, input?: Shell.OutputInput) {
        const entry = yield* require(id)
        const cursor = input?.cursor ?? 0
        const limit = input?.limit ?? RunnerOutput.CHUNK
        const text = (page: ShellPage.Read) => ({
          output: page.data.toString("utf8"),
          cursor: page.cursor,
          size: page.size,
          truncated: page.truncated,
        })
        const control = entry.control
        if (control) {
          const page = yield* ShellPage.whole(
            (from, limit) =>
              control.read(from, limit).pipe(
                Effect.map((page) =>
                  page
                    ? {
                        data: page.data,
                        cursor: page.offset + page.data.length,
                        size: page.size,
                        truncated: page.offset > from,
                      }
                    : undefined,
                ),
              ),
            cursor,
            limit,
            true,
          )
          if (page) return text(page)
          yield* Deferred.await(entry.done).pipe(Effect.ignore)
        }
        const exit = entry.exit
        if (!exit || entry.removed) return yield* new NotFoundError({ id })
        const page = yield* ShellPage.whole(
          (from, limit) =>
            Effect.promise(() =>
              RunnerOutput.read(entry.info.file, exit, from, limit).then(
                (read) => ({ data: read.data, cursor: read.cursor, size: exit.size, truncated: read.skipped }),
                () => ({ data: Buffer.alloc(0), cursor: Math.min(from, exit.size), size: exit.size, truncated: false }),
              ),
            ),
          cursor,
          limit,
          false,
        )
        return text(page ?? { data: Buffer.alloc(0), cursor, size: exit.size, truncated: false })
      })

      const watch = (id: Shell.ID, input?: Shell.WatchInput) =>
        Stream.callback<Shell.WatchEvent, NotFoundError>(
          (queue) =>
            Effect.gen(function* () {
              const entry = yield* require(id)
              let decoder = new TextDecoder()
              let cursor = input?.cursor ?? 0
              // A watch from a cursor, or one that skipped ahead, may start inside a character: it starts at the next
              // whole one, as a page does (`ShellPage.whole`), instead of decoding the stray bytes as U+FFFD.
              let cut = cursor > 0
              const decode = (data: Buffer, truncated: boolean) => {
                if (truncated) decoder = new TextDecoder()
                if (!cut && !truncated) return decoder.decode(data, { stream: true })
                cut = false
                let from = 0
                while (from < Math.min(3, data.length) && (data[from] & 0xc0) === 0x80) from++
                return decoder.decode(data.subarray(from), { stream: true })
              }
              const emit = (data: Buffer, offset: number, size: number) => {
                const truncated = offset > cursor
                cursor = offset + data.length
                return Queue.offer(queue, {
                  type: "output" as const,
                  output: decode(data, truncated),
                  cursor,
                  size,
                  truncated,
                })
              }
              const live = entry.control
              if (live)
                yield* live.watch(cursor).pipe(
                  Stream.runForEach((event) =>
                    event.type === "output" ? emit(event.data, event.offset, event.size) : Effect.void,
                  ),
                  Effect.ignore,
                )
              const info = yield* Deferred.await(entry.done).pipe(Effect.orElseSucceed(() => entry.info))
              const exit = entry.exit
              // What the live view skipped at the end, or all of it for a command that had finished.
              while (exit && cursor < exit.size) {
                const read = yield* Effect.promise(() =>
                  RunnerOutput.read(entry.info.file, exit, cursor, RunnerOutput.CHUNK).catch(() => undefined),
                )
                if (!read || read.cursor <= cursor) break
                const truncated = read.skipped
                cursor = read.cursor
                yield* Queue.offer(queue, {
                  type: "output",
                  output: decode(read.data, truncated),
                  cursor,
                  size: exit.size,
                  truncated,
                })
              }
              yield* Queue.offer(queue, { type: "exited", info })
              yield* Queue.end(queue)
            }),
          { bufferSize: 16, strategy: "suspend" },
        )

      const timeout = Effect.fn("ShellRunner.timeout")(function* (id: Shell.ID, duration: number) {
        const entry = yield* require(id)
        if (entry.exit || !entry.control) return entry.info
        // Wall-clock time: the runner holds the deadline as a point in time.
        yield* entry.control.deadline(duration === 0 ? null : Date.now() + duration)
        return entry.info
      })

      const remove = Effect.fn("ShellRunner.remove")(function* (id: Shell.ID) {
        const entry = yield* require(id)
        if (detaching) return
        const running = entry.exit ? undefined : entry.control
        yield* forget(entry)
        // Every shell reports exactly one exit: removing a running one ends it as killed, and its files go once it has.
        yield* running
          ? running
              .signal("SIGTERM", true)
              .pipe(
                Effect.andThen(bus.publish(Shell.Event.Exited, { id, status: "killed" }, { location: entry.location })),
              )
          : discard(entry.info.file)
        yield* bus.publish(Shell.Event.Deleted, { id }, { location: entry.location })
      })

      const stopCommand = Effect.fn("ShellRunner.stop")(function* (id: Shell.ID) {
        const entry = yield* require(id)
        if (detaching || entry.exit || !entry.control) return entry.info
        yield* entry.control.signal("SIGTERM", false)
        return entry.info
      })

      return Service.of({
        start,
        attach,
        stop: stopCommand,
        get: Effect.fn("ShellRunner.get")(function* (id) {
          return (yield* require(id)).info
        }),
        wait: Effect.fn("ShellRunner.wait")(function* (id) {
          return yield* Deferred.await((yield* require(id)).done)
        }),
        output,
        watch,
        timeout,
        remove,
        list: (location) =>
          Effect.sync(() =>
            [...entries.values()]
              .filter((entry) => entry.key === key(location) && !entry.exit && !entry.removed)
              .map((entry) => entry.info),
          ),
        runsFor: (sessionID) =>
          Effect.sync(() =>
            [...entries.values()].some(
              (entry) => entry.info.metadata.sessionID === sessionID && !entry.exit && !entry.removed,
            ),
          ),
        lines: Effect.fnUntraced(function* (id) {
          return (yield* require(id)).exit?.lines ?? 0
        }),
        sandboxNote: Effect.fnUntraced(function* (id) {
          return (yield* require(id)).sandboxNote
        }),
        killed: Effect.fnUntraced(function* (id) {
          const exit = (yield* require(id)).exit
          return exit?.status === "killed" ? exit.error : undefined
        }),
        told: (id) =>
          Effect.sync(() => {
            const entry = entries.get(id)
            if (entry) entry.told = true
          }),
        files: Effect.map(
          Deferred.await(adopted),
          () => new Set([...entries.values()].map((entry) => entry.info.file)),
        ),
        running: Effect.sync(() =>
          [...entries.values()].flatMap((entry) => (!entry.exit && !entry.removed ? [entry.location] : [])),
        ),
        runners: Effect.map(Deferred.await(tried), () => [...found.values()]),
        detach: Effect.sync(() => {
          detaching = true
        }),
      })
    }),
  )

export const configured = (options: Options = {}) =>
  makeGlobalNode({ service: Service, layer: layer(options), deps: [Global.node, Bus.node, App.node] })

export const node = configured()

function describe(id: string, meta: typeof Meta.Type, pid?: number): Shell.Info {
  return {
    id: Shell.ID.make(id),
    status: "running",
    command: meta.command,
    cwd: meta.cwd,
    shell: meta.shell,
    file: meta.file,
    ...(meta.copy ? { copy: meta.copy } : {}),
    ...(pid !== undefined ? { pid } : {}),
    metadata: meta.metadata,
    time: { started: meta.started },
  }
}

// What the runner keeps for a later service, and what the exit file carries.
function meta(info: Shell.Info, location: Location.Ref, sandboxNote: string | undefined): typeof Meta.Type {
  return {
    command: info.command,
    cwd: info.cwd,
    shell: info.shell,
    file: info.file,
    ...(info.copy ? { copy: info.copy } : {}),
    metadata: info.metadata,
    started: info.time.started,
    location,
    ...(sandboxNote ? { sandboxNote } : {}),
  }
}

function exitOf(entry: Entry, ended: Ended): RunnerProtocol.Exit {
  return {
    id: entry.info.id,
    pid: entry.info.pid ?? 0,
    started: entry.info.time.started,
    ...ended,
    meta: meta(entry.info, entry.location, entry.sandboxNote),
  }
}

/** The runner is exiting, or its connection dropped: another attempt reaches the runner that takes over. */
const exiting = (error: unknown) =>
  error instanceof RunnerClient.RunnerError && (error.reason === "closing" || error.reason === "lost")

// How a command's end reads as Shell.Info. A timed-out or killed command keeps its status and still records how its
// process ended, as upstream's shell does.
function terminal(info: Shell.Info, exit: RunnerProtocol.Exit): Shell.Info {
  const status = exit.status === "failed" ? "killed" : exit.status
  return {
    ...info,
    status,
    ...(exit.code !== undefined ? { exit: exit.code } : {}),
    ...(exit.signal !== undefined ? { signal: exit.signal } : {}),
    time: { ...info.time, completed: exit.ended },
  }
}

const readExit = (output: string) =>
  Effect.promise(() =>
    readFile(RunnerPaths.exit(output), "utf8").then(
      (text) => Option.getOrUndefined(RunnerProtocol.decodeExit(text)),
      () => undefined,
    ),
  )

async function count(file: string) {
  const info = await stat(file).catch(() => undefined)
  if (!info) return { size: 0, lines: 0 }
  const data = await readFile(file)
  let lines = 0
  for (let index = data.indexOf(10); index !== -1; index = data.indexOf(10, index + 1)) lines++
  return { size: info.size, lines }
}

// SIGTERM to all a command started now and SIGKILL a moment later, as the runner itself would. The number comes from the
// runner, held while the runner said that the command runs: by now it may be somebody else's (`ProcessSession`).
export const stop = (session: ProcessSession.Held) => void ProcessSession.end(session, RunnerProtocol.KILL_AFTER)
