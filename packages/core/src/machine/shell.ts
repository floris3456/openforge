export * as MachineShell from "./shell.js"

import { Location } from "@opencode/schema/location"
import { Shell } from "@opencode/schema/shell"
import { CrossSpawnSpawner } from "@opencode/util/cross-spawn-spawner"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import type { RunnerProtocol } from "@opencode/runner/protocol"
import { AppProcess } from "@opencode/util/process"
import {
  Cause,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  PlatformError,
  Queue,
  Redacted,
  Schema,
  Sink,
  Stream,
} from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { Environment } from "../environment/index.js"
import { KV } from "../kv.js"
import type { CommandPath } from "../shell/command-path.js"
import { ShellInProcess } from "../shell/in-process.js"
import { ShellRunner } from "../shell/runner.js"
import { MachineCommand } from "./command.js"
import { Machine } from "./index.js"
import { MachinePlacePath } from "./place-path.js"

// The shell commands of a chat on a machine reached by a command (the shell tool, background commands). The worker
// runs each detached and keeps it; its record, kept here, lets a later service take it up again. ShellRunner knows it
// as a command this service runs itself (`ShellInProcess`), whose output comes from the worker: after a dropped link
// from the last byte that arrived, after a service restart from the start of what the worker keeps. The worker also
// writes the output to a file on the machine (`Shell.Info.copy`), which a chat there reads with its own shell.

const Record = Schema.Struct({
  machine: Schema.String,
  info: Shell.Info,
  location: Location.Ref,
  deadline: Schema.optionalKey(Schema.Number),
  sandboxNote: Schema.optionalKey(Schema.String),
})
type Record = typeof Record.Type
const decodeRecord = Schema.decodeUnknownOption(Record)
const encodeRecord = Schema.encodeSync(Record)

/** Output the worker keeps of each process (`serve.ts`): a later service reads at most this much again. */
const KEPT = 8 * 1024 * 1024
const KILL_AFTER = Duration.seconds(3)
const START_WAIT = Duration.minutes(2)
const NOTE_WAIT = Duration.seconds(5)

export interface Interface {
  /** Whether commands in `environment` are this module's: those of a machine reached by a command. */
  readonly handles: (environment: Environment.ID) => boolean
  /** Where the command `id` on the machine may leave a note for its result, beside the copy of its output. */
  readonly noteFile: (machine: Environment.ID, id: Shell.ID) => Effect.Effect<string | undefined>
  /** That note, once the command has ended; undefined when it left none or the machine doesn't answer. */
  readonly note: (info: Shell.Info) => Effect.Effect<string | undefined>
  /** Starts a command on the machine, as `ShellInProcess.start` does, so it outlives the link and the service. */
  readonly start: (
    input: ShellInProcess.Input,
    environment: Environment.Interface,
    /** The admission service, at its path on the machine, that the worker asks before the command runs. */
    admission?: RunnerProtocol.Admission,
    /** The project's folders that come first on its PATH, where they are on the machine. */
    folders?: CommandPath.Asked,
  ) => Effect.Effect<Shell.Info, AppProcess.AppProcessError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/MachineShell") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const commands = yield* MachineCommand.Service
    const runner = yield* ShellRunner.Service
    const kv = yield* KV.Service

    /** A spawner for one command: `start` starts it on the machine; `resume` takes up the one the worker still runs. */
    const spawner = (
      machine: Environment.ID,
      record: Record,
      mode: "start" | "resume",
      admission?: RunnerProtocol.Admission,
      folders?: CommandPath.Asked,
    ) =>
      ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          const id = Machine.ProcessID.make(`${MachineCommand.LASTING}${record.info.id}`)
          const key = MachineCommand.lastingKey(id)
          const output = yield* Queue.unbounded<Uint8Array, Cause.Done>()
          const exited = yield* Deferred.make<{ code: number } | { signal: string }, Error>()
          const started = yield* Deferred.make<number, Error>()
          const state = { received: 0 }
          const fail = (error: Error) => {
            Deferred.doneUnsafe(started, Exit.fail(error))
            Deferred.doneUnsafe(exited, Exit.fail(error))
            Queue.endUnsafe(output)
          }
          const send = (message: Parameters<MachineCommand.Interface["send"]>[1]) => commands.send(machine, message)
          const begin = () => {
            if (!ChildProcess.isStandardCommand(command)) return fail(new Error("a pipeline cannot run on a machine"))
            if (record.info.copy) send({ type: "x-output", id, path: record.info.copy.file })
            if (admission) send({ type: "x-admission", id, ...admission })
            if (folders) send({ type: "x-path", id, ...folders })
            send({
              type: "start",
              id,
              argv: [command.command, ...command.args.map(reveal)],
              cwd: command.options.cwd ?? record.info.cwd,
              env: Object.fromEntries(
                Object.entries(command.options.env ?? {}).flatMap(([name, value]) =>
                  value === undefined ? [] : [[name, reveal(value)]],
                ),
              ),
              stdin: false,
            })
          }
          // The link is up: the worker runs it still, or it is gone (a new worker, or a start that never arrived).
          const found = (listed: { readonly pid: number; readonly bytes: number } | undefined, restarted: boolean) => {
            if (Deferred.isDoneUnsafe(exited)) return
            if (listed) {
              Deferred.doneUnsafe(started, Exit.succeed(listed.pid))
              if (state.received === 0 && listed.bytes > KEPT) {
                state.received = listed.bytes - KEPT
                Queue.offerUnsafe(
                  output,
                  new TextEncoder().encode(`[the first ${state.received} bytes are no longer kept]\n`),
                )
              }
              return send({ type: "attach", id, from: state.received })
            }
            if (!Deferred.isDoneUnsafe(started) && mode === "start") return begin()
            fail(
              new Error(restarted ? `the worker on ${machine} restarted and lost it` : `${machine} no longer runs it`),
            )
          }

          yield* commands.own(machine, id, {
            connected: found,
            removed: () => fail(new Error(`${machine} was removed from this service while it ran`)),
            receive: (message) => {
              if (message.type === "started") return void Deferred.doneUnsafe(started, Exit.succeed(message.pid))
              if (message.type === "failed") {
                if (message.request === "start") return fail(new Error(message.message))
                if (message.request === "attach") return fail(new Error(`${machine}: ${message.message}`))
                return
              }
              if (message.type === "output") {
                if (message.offset + message.data.length <= state.received) return
                Queue.offerUnsafe(output, message.data.subarray(Math.max(0, state.received - message.offset)))
                state.received = message.offset + message.data.length
                return
              }
              if (message.type === "exit") {
                Deferred.doneUnsafe(
                  exited,
                  Exit.succeed(message.code === null ? { signal: message.signal } : { code: message.code }),
                )
                Queue.endUnsafe(output)
                send({ type: "release", id })
              }
            },
          })
          // Forgotten once it has ended, so a later service does not look for it.
          yield* Effect.addFinalizer(() =>
            Deferred.isDone(exited).pipe(Effect.flatMap((done) => (done ? kv.remove(key) : Effect.void))),
          )

          if (mode === "start") {
            yield* commands.ready(machine).pipe(Effect.mapError((error) => platform("spawn", error)))
            yield* kv.set(key, encodeRecord(record) as Schema.Json)
            begin()
          }
          if (mode === "resume")
            // Taken up in the background: a service starting doesn't wait for the machine to answer.
            // The worker lists it, or takes it up from the one an earlier release left running it.
            yield* commands.locate(machine, id).pipe(
              Effect.flatMap((listed) => Effect.sync(() => found(listed, false))),
              // Only the machine knows what became of it: `connected` hears that with the next link, `removed` that none comes.
              Effect.ignore,
              Effect.forkScoped,
            )
          const pid =
            mode === "resume" && record.info.pid !== undefined
              ? record.info.pid
              : yield* Deferred.await(started).pipe(
                  Effect.timeoutOrElse({
                    duration: START_WAIT,
                    orElse: () => Effect.fail(new Error(`${machine} did not start it within 2 minutes`)),
                  }),
                  Effect.tapError((error) =>
                    Effect.sync(() => {
                      send({ type: "kill", id, signal: "SIGKILL" })
                      fail(error)
                    }),
                  ),
                  Effect.mapError((error) => platform("spawn", error)),
                )
          if (mode === "start")
            yield* kv.set(key, encodeRecord({ ...record, info: { ...record.info, pid } }) as Schema.Json)

          const kill = (signal: Machine.Signal) => Effect.sync(() => send({ type: "kill", id, signal }))
          const all = Stream.fromQueue(output)
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(pid),
            exitCode: Deferred.await(exited).pipe(
              Effect.flatMap((exit) =>
                "signal" in exit
                  ? Effect.fail(new CrossSpawnSpawner.KilledBySignal(exit.signal as NodeJS.Signals))
                  : Effect.succeed(ChildProcessSpawner.ExitCode(exit.code)),
              ),
              Effect.mapError((error) => platform("exitCode", error)),
            ),
            isRunning: Effect.map(Deferred.isDone(exited), (done) => !done),
            kill: (options) =>
              kill(
                options?.killSignal === "SIGKILL" || options?.killSignal === "SIGINT" ? options.killSignal : "SIGTERM",
              ).pipe(
                Effect.andThen(Deferred.await(exited).pipe(Effect.timeout(options?.forceKillAfter ?? KILL_AFTER))),
                Effect.catch(() => kill("SIGKILL")),
                Effect.ignore,
              ),
            stdin: Sink.fail(platform("stdin", new Error("a shell command has no input"))),
            stdout: all,
            stderr: Stream.empty,
            all,
            getInputFd: () => Sink.fail(platform("stdin", new Error("extra file descriptors are not available"))),
            getOutputFd: () => Stream.fail(platform("output", new Error("extra file descriptors are not available"))),
            unref: Effect.succeed(Effect.void),
          })
        }),
      )

    const run = (
      input: ShellInProcess.Input,
      environment: Environment.Interface,
      mode: "start" | "resume",
      admission?: RunnerProtocol.Admission,
      folders?: CommandPath.Asked,
    ) =>
      ShellInProcess.start(input).pipe(
        Effect.provideService(Environment.Service, {
          ...environment,
          spawner: spawner(
            environment.id,
            {
              machine: environment.id,
              info: input.info,
              location: input.location,
              ...(input.deadline !== undefined ? { deadline: input.deadline } : {}),
              ...(input.sandboxNote ? { sandboxNote: input.sandboxNote } : {}),
            },
            mode,
            admission,
            folders,
          ),
        }),
        Effect.provideService(ShellRunner.Service, runner),
      )

    // Commands an earlier service started: ShellRunner knows them before any call that waits on one asks.
    const stored = yield* kv.scan({ prefix: MachineCommand.lastingKey(MachineCommand.LASTING), limit: 10_000 })
    yield* Effect.forEach(stored.entries, (entry) =>
      Effect.gen(function* () {
        const record = Option.getOrUndefined(decodeRecord(entry.value))
        if (!record) return yield* kv.remove(entry.key)
        const machine = Environment.ID.make(record.machine)
        if (!commands.get(machine)) return yield* kv.remove(entry.key)
        const environment = yield* commands.environment(machine)
        if (!environment) return yield* kv.remove(entry.key)
        const input = {
          info: record.info,
          location: record.location,
          // Not started again: the spawner takes up the command the worker runs.
          command: { argv: [record.info.shell] as const, cwd: record.info.cwd, env: {} },
          deadline: record.deadline,
          ...(record.sandboxNote ? { sandboxNote: record.sandboxNote } : {}),
        }
        yield* run(input, environment, "resume").pipe(
          Effect.catch((error) =>
            Effect.logWarning("cannot take up a shell command on a machine", { id: record.info.id, error }),
          ),
        )
      }),
    )

    return Service.of({
      handles: (environment) => commands.get(environment) !== undefined,
      noteFile: (machine, id) =>
        commands.ready(machine).pipe(
          Effect.map((hello) => MachinePlacePath.note(MachinePlacePath.output(hello.home, id))),
          Effect.orElseSucceed(() => undefined),
        ),
      note: Effect.fnUntraced(
        function* (info) {
          if (!info.copy) return undefined
          const environment = yield* commands.environment(Environment.ID.make(info.copy.machine))
          if (!environment) return undefined
          return new TextDecoder().decode((yield* environment.files.read(MachinePlacePath.note(info.copy.file))).bytes)
        },
        Effect.timeout(NOTE_WAIT),
        Effect.orElseSucceed(() => undefined),
      ),
      start: (input, environment, admission, folders) =>
        commands.ready(environment.id).pipe(
          Effect.mapError(
            (error) => new AppProcess.AppProcessError({ command: input.info.command, cause: platform("spawn", error) }),
          ),
          Effect.flatMap((hello) =>
            run(
              {
                ...input,
                info: {
                  ...input.info,
                  copy: { machine: environment.id, file: MachinePlacePath.output(hello.home, input.info.id) },
                },
              },
              environment,
              "start",
              admission,
              folders,
            ),
          ),
        ),
    })
  }),
)

const reveal = (value: string | Redacted.Redacted<string>) =>
  Redacted.isRedacted(value) ? Redacted.value(value) : value

const platform = (method: string, cause: unknown) =>
  PlatformError.systemError({
    _tag: "Unknown",
    module: "Machine",
    method,
    description: cause instanceof Error ? cause.message : String(cause),
    cause,
  })

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [MachineCommand.node, ShellRunner.node, KV.node],
})
