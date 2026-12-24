export * as ShellTool from "./shell.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import type { ShellCreateBefore } from "@opencode/plugin/effect/shell"
import { Sandbox } from "@opencode/sandbox"
import type { Shell as ShellSchema } from "@opencode/schema/shell"
import { ShellPersistent } from "@opencode/schema/shell-persistent"
import { Tool } from "@opencode/schema/tool"
import path from "path"
import { Clock, Deferred, Effect, Exit, Fiber, Option, PlatformError, Schema, Scope, Stream, Struct } from "effect"
import { Agent } from "../../agent.js"
import { Bus } from "../../bus.js"
import { CodeModeAgents } from "../../codemode/agents.js"
import { CodeModeTool } from "../../codemode/tool.js"
import { SessionContinuity } from "../../continuity.js"
import { SessionArrivals } from "../../session/arrivals.js"
import { Environment } from "../../environment/index.js"
import { Flag } from "../../flag.js"
import { Job } from "../../job.js"
import { FileAccess } from "../../file-access.js"
import { Location } from "../../location.js"
import { Machine } from "../../machine/index.js"
import { Permission } from "../../permission.js"
import { PacerInspect } from "../../pacer/inspect.js"
import { RipgrepBinary } from "../../ripgrep/binary.js"
import { NonNegativeInt } from "../../schema.js"
import { Session } from "../../session.js"
import { SessionMessage } from "../../session/message.js"
import { SessionSchema } from "../../session/schema.js"
import { Shell } from "../../shell.js"
import { ShellPermissions } from "../../shell/permissions.js"
import { ShellSelect } from "../../shell/select.js"
import { ShellResult } from "../../shell/result.js"
import { ShellRunaway } from "../../shell/runaway.js"
import type { ShellWrap } from "../../shell/wrap.js"
import { Workspace } from "../../workspace.js"
import { toolFailure } from "../runtime.js"

export const name = "shell"
export const DEFAULT_TIMEOUT_MS = 2 * 60 * 1_000
// A Code Mode command moves to the background with its timeout, as a direct one does. With codemode_shell_timeout,
// upstream's trial, the timeout stops it: there it never moves.
export const CODEMODE_TIMEOUT_MS = 10 * 60 * 1_000
export const CODEMODE_MAX_TIMEOUT_MS = 2 * 60 * 60 * 1_000
export const CODEMODE_MAX_BYTES = 1024 * 1024 // 1 MiB
// How long a call the user interrupted waits for its stopped command to exit before settling with the output so far.
const INTERRUPT_WAIT = "500 millis"

export const BACKGROUND_INSTRUCTION =
  "You will be notified automatically when the command finishes. The notification will include the command's output. Unless the user explicitly asks otherwise, DO NOT poll for completion, even if you need the final result to continue. Repeatedly sleeping and reading or searching the output file is polling, not useful work. You may read the current output if it lets you do useful work now, but do not repeatedly check it while waiting for the command to finish. Keep working on anything that does not depend on the result. If you have nothing else to do, end your response; you will be resumed automatically when the command finishes."
const OS =
  process.platform === "darwin"
    ? "macOS"
    : process.platform === "win32"
      ? "Windows"
      : process.platform === "linux"
        ? "Linux"
        : process.platform
// The same for every request until the settings change, so the prompt cache holds.
const description = (
  shell?: string,
  codeMode = false,
  codeModeTimeout = false,
  persistent = false,
  confinement: ShellWrap.Confinement = { type: "none" },
) =>
  [
    "Execute a shell command and return its output.",
    ...(shell ? [`Commands run on ${OS} using ${shell}.`] : []),
    "Quote file paths containing spaces or special characters.",
    "Prefer dedicated tools over shell commands when possible.",
    "When output is large, the full result is saved to a file and a truncated preview is returned.",
    "Rely on automatic truncation unless filtering the output is more useful.",
    ...(codeMode && codeModeTimeout
      ? ["A command still running after its timeout is stopped and the call throws."]
      : [
          "Commands still running after their timeout move to the background.",
          "To stop a background command, kill the PID its result reports: that ends every process the command started.",
        ]),
    // Code Mode has no background parameter.
    ...(codeMode ? [] : ["Background commands return immediately, and you will be notified when they complete."]),
    ...(persistent ? [ShellPersistent.wording.cleanup] : []),
    "The current session ID is available in the OPENCODE_SESSION_ID environment variable.",
    ...sandboxDescription(confinement),
  ].join(" ")

const sandboxDescription = (confinement: ShellWrap.Confinement) => {
  if (confinement.type === "none") return []
  const leave = "run it again with `sandbox: false`, which asks the user for permission first."
  if (confinement.type === "refused")
    return [
      `This machine can't sandbox commands: ${confinement.reason}.`,
      confinement.sealed
        ? "This chat's commands run only in the sandbox, so none can run here."
        : `The config requires the sandbox, so to run a command, ${leave}`,
    ]
  const places =
    confinement.mode === "write"
      ? "the chat's folder, its git folders, the temp folder and the package caches, unless the config allows more"
      : "the temp folder"
  return [
    `Commands run in a sandbox that lets them write only to ${places}${confinement.network ? "" : ", and gives them no network"}.`,
    "When a sandboxed command fails, its result says where it may write.",
    confinement.sealed
      ? "This chat's commands can't leave the sandbox."
      : `If the sandbox stopped a command that has to ${confinement.network ? "write elsewhere" : "write elsewhere or use the network"}, ${leave}`,
  ]
}

const withPersistent = <Fields extends Schema.Struct.Fields>(base: Schema.Struct<Fields>) =>
  Schema.Struct({ ...base.fields, ...ShellPersistent.inputFields })

const timeoutInput = (foreground: number) =>
  Schema.optionalKey(NonNegativeInt).annotate({
    description: `Optional timeout in milliseconds (default ${foreground}). When it expires, a foreground command moves to the background and a background command is stopped.`,
  })

export const Input = Schema.Struct({
  command: Schema.String.annotate({ description: "Shell command string to execute" }),
  workdir: Schema.optionalKey(Schema.String).annotate({
    description:
      "Working directory to execute the command in. Defaults to the current working directory. When possible, avoid changing directories in the command and set the working directory here instead.",
  }),
  timeout: timeoutInput(DEFAULT_TIMEOUT_MS),
  background: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Run the command in the background and return immediately (useful for dev servers and long-running builds). You do not need to use '&' at the end of the command when using this parameter. You will be notified when it completes. DO NOT poll for completion.",
  }),
  sandbox: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Set to false to run the command outside the sandbox. Asks the user for permission first, so use it only when the sandbox stopped the command and it has to write outside the places the sandbox allows.",
  }),
})

const PersistentInput = withPersistent(Input)

/** What a foreground call stores while it waits for its command, so the next process waits for the same one. */
const Attached = Schema.Struct({ shellID: Shell.ID, timeout: NonNegativeInt })
const decodeAttached = Schema.decodeUnknownOption(Attached)

const CodeModeInput = Schema.Struct({
  ...Struct.omit(Input.fields, ["background"]),
  timeout: timeoutInput(CODEMODE_TIMEOUT_MS),
})

const CodeModeTimeoutInput = Schema.Struct({
  ...CodeModeInput.fields,
  timeout: Schema.optionalKey(NonNegativeInt).annotate({
    description: `Stops the command and throws after this many milliseconds (default ${CODEMODE_TIMEOUT_MS}, max ${CODEMODE_MAX_TIMEOUT_MS}).`,
  }),
})

const CodeModePersistentInput = withPersistent(CodeModeInput)

const CodeModePersistentTimeoutInput = withPersistent(CodeModeTimeoutInput)

type StartInput = typeof Input.Type & ShellPersistent.Marker

const StructuredOutput = Schema.Struct({
  shellID: Schema.optionalKey(Schema.String).annotate({
    description:
      "Present only while the command is still running in the background. You will be notified when it exits. A result without shellID is final.",
  }),
  exitCode: Schema.NullOr(Schema.Number).annotate({
    description:
      "The exit code once the command has exited: 0 means success. null while it is still running, or when a signal ended it.",
  }),
  signal: Schema.optionalKey(Schema.String).annotate({ description: "The signal that ended the command, if any" }),
  killed: Schema.optionalKey(Schema.String).annotate({
    description:
      "Why the command ended without an exit code, when the reason is known: the machine's worker restarted or lost the process, or the local process daemon stopped",
  }),
  pipeNote: Schema.optionalKey(Schema.String).annotate({
    description: "Which command in the last pipe failed, when exitCode 0 hides it",
  }),
  truncated: Schema.Boolean,
  fullOutputPath: Schema.optionalKey(Schema.String).annotate({
    description: "File with the full output, when output was truncated or the command is running in the background",
  }),
  pid: Schema.optionalKey(NonNegativeInt).annotate({
    description: "Process ID while the command is running in the background",
  }),
  wallTimeSeconds: Schema.Number.annotate({ description: "Seconds since the command started" }),
  sandboxNote: Schema.optionalKey(Schema.String).annotate({
    description: "Where a sandboxed command that failed may write, and how to go outside",
  }),
  output: Schema.String.annotate({
    description:
      "Combined stdout and stderr as one string; there are no separate stdout or stderr fields. While shellID is present it is a notice instead, and the full output streams to fullOutputPath.",
  }),
})

// With codemode_shell_timeout a Code Mode command is never moved to the background, so its result is always final.
const CodeModeOutput = Schema.Struct({
  ...Struct.omit(StructuredOutput.fields, ["shellID", "pid"]),
  fullOutputPath: Schema.optionalKey(Schema.String).annotate({
    description: "File with the full output, when output was truncated",
  }),
  output: Schema.String.annotate({
    description: "Combined stdout and stderr as one string; there are no separate stdout or stderr fields.",
  }),
})

// What a call's `start` decided, saved for its `wait` and `cancel`, which may run after a resume in another process.
const DurableData = Schema.Struct({
  shellID: Schema.String,
  command: Schema.String,
  timeout: Schema.Number,
  background: Schema.Boolean,
  automation: Schema.Boolean,
  /** Whether the timeout moves the command to the background; a call saved by an older release says nothing of it. */
  timeoutBackgrounds: Schema.optionalKey(Schema.Boolean),
  ...ShellPersistent.fields,
})
type Data = typeof DurableData.Type

export type Output = ReturnType<typeof ShellResult.output> & {
  status: "completed" | "running"
  wallTimeSeconds: number
  fullOutputPath?: string
  shellID?: string
  pid?: number
  /** Where a sandboxed command that failed may write, and how to go outside. */
  sandboxNote?: string
}

const resultMessages = (output: Output, timeout?: number) => {
  const notice = output.status === "running" ? BACKGROUND_INSTRUCTION : ShellResult.notice(output, timeout)
  return [
    ...(output.status === "running" || output.output ? [output.output] : [ShellResult.noOutput(output.exit)]),
    ...(notice ? [notice] : []),
    ...(output.sandboxNote ? [output.sandboxNote] : []),
  ]
}

const toolResult = (output: Output, timeout?: number, structured = output) => {
  return {
    output: {
      ...Struct.omit(structured, ["exit", "status", "timeout"]),
      exitCode: structured.exit ?? null,
    },
    content: resultMessages(output, timeout).map((text) => ({
      type: "text" as const,
      text,
    })),
    metadata: {
      status: output.status,
      ...ShellResult.metadata(output),
      ...(output.shellID !== undefined ? { shellID: output.shellID } : {}),
      ...(output.pid !== undefined ? { pid: output.pid } : {}),
    },
  }
}

// The error a Code Mode or automation call throws once its timeout stopped the command.
// Only codemode_shell_timeout caps the timeout, so only then does the message name the maximum.
const timedOut = (command: string, timeout: number, output: Output, capped: boolean) => {
  const line = command.trim().split("\n")[0] ?? ""
  const shown = line.length > 80 ? `${line.slice(0, 80)}…` : line
  return [
    !capped
      ? `\`${shown}\` was stopped at its ${timeout / 1_000}-second timeout. If it needs longer, pass a larger timeout.`
      : timeout >= CODEMODE_MAX_TIMEOUT_MS
        ? `\`${shown}\` was stopped at its ${timeout / 1_000}-second timeout, the maximum.`
        : `\`${shown}\` was stopped at its ${timeout / 1_000}-second timeout. If it needs longer, pass a larger timeout (max ${CODEMODE_MAX_TIMEOUT_MS}).`,
    output.output ? `Output so far:\n${output.output.replace(/\n$/, "")}` : "It printed nothing.",
    ...(output.fullOutputPath ? [`Full output: ${output.fullOutputPath}`] : []),
  ].join("\n\n")
}

const wallTimeSeconds = (time: ShellSchema.Time, end: number) => Math.max(0, end - time.started) / 1_000

// `file` names the output file as the chat does (`ShellResult.named`).
const backgroundText = (info: ShellSchema.Info, file: string, timeout?: number, moved?: Job.Info["movedBy"]) =>
  [
    `Command moved to the background (shell ID: ${info.id}).`,
    ...(moved
      ? [
          `${SessionArrivals.MOVED[moved]} The command goes on: don't start it again. Its output and exit code will reach you as a message when it ends.`,
        ]
      : []),
    ...(info.pid === undefined
      ? []
      : [`PID: ${info.pid} (\`kill ${info.pid}\` stops it and every process it started)`]),
    `Output is streaming to: ${file}`,
    ...(timeout === undefined
      ? []
      : [
          "",
          `The command did not finish within its timeout of ${timeout / 1_000} seconds and was moved to the background. Do not start another copy while it is running.`,
        ]),
  ].join("\n")

// `machine` is the one the chat is on, if any.
const backgroundResult = (
  info: ShellSchema.Info,
  machine: string | undefined,
  now: number,
  timeout?: number,
  moved?: Job.Info["movedBy"],
) => ({
  output: backgroundText(info, ShellResult.named(info, machine), timeout, moved),
  wallTimeSeconds: wallTimeSeconds(info.time, now),
  shellID: info.id,
  fullOutputPath: ShellResult.file(info, machine),
  ...(info.pid === undefined ? {} : { pid: info.pid }),
  truncated: false,
  status: "running" as const,
})

// Tells the session how a background command ended, once its job settles.
const notify = Effect.fnUntraced(function* (
  sessions: Pick<Session.Interface, "synthetic">,
  jobs: Job.Interface,
  input: {
    readonly sessionID: SessionSchema.ID
    readonly id: string
    readonly shellID: string
    readonly command: string
    readonly settled: Deferred.Deferred<Output>
    readonly worker?: boolean
    readonly isClosed?: () => Effect.Effect<boolean>
  },
) {
  const info = (yield* jobs.wait({ id: input.id })).info
  if (!info || info.status === "running") return
  // Worker teardown (`cancelSession`) cancels jobs without emitting cancel notices.
  if (input.worker && info.status === "cancelled" && !(yield* jobs.isCancelled(input.id))) return
  if (
    CodeModeAgents.isStopping(input.sessionID) ||
    (input.worker && !CodeModeAgents.isOpenWorker(input.sessionID)) ||
    (input.isClosed !== undefined && (yield* input.isClosed()))
  ) {
    if (info.notificationID) yield* jobs.completeBackground(info.notificationID)
    return
  }
  const output = info.status === "completed" ? yield* Deferred.await(input.settled) : undefined
  const text = output ? (info.output ?? "") : info.status === "error" ? (info.error ?? "Command failed") : "Cancelled"
  // A session deleted while its command ran has no one left to tell.
  yield* sessions
    .synthetic({
      ...(info.notificationID ? { id: info.notificationID } : {}),
      sessionID: input.sessionID,
      description: input.command,
      ...(input.worker ? { resume: false } : {}),
      ...ShellResult.notification({
        jobID: input.id,
        shellID: input.shellID,
        command: input.command,
        state: info.status,
        text,
        output,
      }),
    })
    .pipe(Effect.catchTag("Session.NotFoundError", () => Effect.void))
  if (info.notificationID) yield* jobs.completeBackground(info.notificationID)
})

// openforge: tells the session, once, that a command its time limit moved to the background computes on without writing
// anything. The message's id is the command's, so a server after a restart doesn't tell it again.
const warnRunaway = Effect.fnUntraced(function* (
  sessions: Pick<Session.Interface, "synthetic">,
  jobs: Job.Interface,
  sessionID: SessionSchema.ID,
  info: ShellSchema.Info,
) {
  if (info.pid === undefined) return
  const found = yield* ShellRunaway.wait(info.pid).pipe(
    Effect.raceFirst(jobs.wait({ id: info.id }).pipe(Effect.as(undefined))),
  )
  if (!found) return
  yield* sessions
    .synthetic({
      id: SessionMessage.ID.make(`msg_runaway_${info.id}`),
      sessionID,
      description: `Still computing in the background: ${info.command}`,
      text: ShellRunaway.message(info, found),
      metadata: { source: "shell.runaway", shellID: info.id },
    })
    .pipe(
      Effect.catchTags({
        "Session.NotFoundError": () => Effect.void,
        "Session.SyntheticConflictError": () => Effect.void,
      }),
    )
})

// Waits for the command to end and reads what it printed. `machine` is the one the chat is on, if any.
const finished = Effect.fnUntraced(function* (
  shell: Shell.Interface,
  info: ShellSchema.Info,
  machine: string | undefined,
  options?: Shell.ResultOptions,
) {
  const result = yield* shell.result(info, options)
  if (!result.capture) return yield* new Shell.NotFoundError({ id: info.id })
  const completed = result.info.time.completed ?? (yield* Clock.currentTimeMillis)
  const sandboxNote = ShellResult.sandboxNote(result)
  return {
    ...PacerInspect.hide(ShellResult.output(result)),
    status: "completed" as const,
    wallTimeSeconds: wallTimeSeconds(result.info.time, completed),
    ...(result.capture.truncated ? { fullOutputPath: ShellResult.file(result.info, machine) } : {}),
    ...(sandboxNote ? { sandboxNote } : {}),
  }
})

// The job that waits on a command for its call (or its session, once backgrounded).
const startJob = Effect.fnUntraced(function* (
  jobs: Job.Interface,
  shell: Shell.Interface,
  stopping: () => boolean,
  input: {
    readonly sessionID: SessionSchema.ID
    readonly info: ShellSchema.Info
    readonly background?: boolean
    readonly notificationID?: SessionMessage.ID
    readonly timeout?: () => number
    /** The machine the chat is on, if any. */
    readonly machine?: string
  },
) {
  const info = input.info
  const persistent = ShellPersistent.isMarked(info.metadata)
  const settled = yield* Deferred.make<Output>()
  const job = yield* jobs.start({
    // CodeMode children share a tool-call ID, but each shell must own its job.
    id: info.id,
    type: name,
    title: info.command,
    metadata: {
      sessionID: input.sessionID,
      shellID: info.id,
      ...(persistent ? ShellPersistent.marked : {}),
    },
    recovery: {
      kind: "shell",
      sessionID: input.sessionID,
      shellID: info.id,
      command: info.command,
      ...(persistent ? ShellPersistent.marked : {}),
    },
    ...(input.notificationID ? { notificationID: input.notificationID } : {}),
    background: input.background,
    run: finished(shell, info, input.machine).pipe(
      Effect.tap((output) => Deferred.succeed(settled, output)),
      Effect.map((output) => resultMessages(output, input.timeout?.()).join("\n\n")),
      // Interrupting the job (its registry closing) stops the command too, unless the service is stopping: then the
      // command keeps running in the tool runner for the next service.
      Effect.onInterrupt(() => (stopping() ? Effect.void : shell.stop(info.id).pipe(Effect.ignore, Effect.asVoid))),
    ),
    // Cancelling the job stops the command, keeping it and its output file.
    cancel: shell.stop(info.id).pipe(Effect.ignore, Effect.asVoid),
  })
  return { job, settled }
})

/** The tool result of a call whose command moved to the background. */
export const backgroundToolResult = (info: ShellSchema.Info) => {
  // Narrowed to what a backgrounded command reports, so it can be published as is.
  const metadata = {
    shellID: info.id,
    status: "running" as const,
    truncated: false,
    ...(info.pid === undefined ? {} : { pid: info.pid }),
  }
  return {
    content: [backgroundText(info, info.file), BACKGROUND_INSTRUCTION].map((text) => ({
      type: "text" as const,
      text,
    })),
    metadata,
  }
}

// Shells this process has already reattached per Job.Service, so reconnect and the boot sweep cannot both
// register a watcher for the same shell (concurrently or after it settled).
const reattached = new WeakMap<Job.Interface, Set<ShellSchema.ID>>()

/**
 * Watches a command taken over from a previous server as a background job of its session, and notifies the
 * session when it finishes, as for a command the model ran in the background. A finished command's notice is
 * admitted before this returns.
 */
export const reattach = Effect.fnUntraced(function* (input: {
  readonly shell: Shell.Interface
  readonly continuity: SessionContinuity.Interface
  /** Where the notice waits for a command still running. */
  readonly scope: Scope.Scope
  readonly jobs: Job.Interface
  readonly sessions: Pick<Session.Interface, "synthetic">
  readonly sessionID: SessionSchema.ID
  readonly info: ShellSchema.Info
  // The job's existing durable row, if the previous server had backgrounded it.
  readonly notificationID?: SessionMessage.ID
  /** openforge: its time limit had moved it to the background, on this computer. */
  readonly overran?: boolean
}) {
  const ids = reattached.get(input.jobs) ?? new Set<ShellSchema.ID>()
  if (!reattached.has(input.jobs)) reattached.set(input.jobs, ids)
  if (ids.has(input.info.id)) return
  ids.add(input.info.id)
  if ((yield* input.jobs.get(input.info.id)) !== undefined) return
  const { job, settled } = yield* startJob(input.jobs, input.shell, input.continuity.stopping, {
    ...input,
    background: true,
  }).pipe(Effect.tapCause(() => Effect.sync(() => ids.delete(input.info.id))))
  const notifying = notify(input.sessions, input.jobs, {
    sessionID: input.sessionID,
    id: job.id,
    shellID: input.info.id,
    command: input.info.command,
    settled,
  })
  const current = yield* input.shell.get(input.info.id).pipe(Effect.option)
  if (Option.isSome(current) && current.value.status !== "running")
    return yield* notifying.pipe(
      Effect.catch((error) =>
        Effect.logWarning("failed to report a recovered shell command", { id: input.info.id, error }),
      ),
    )
  yield* notifying.pipe(Effect.forkIn(input.scope))
  if (input.overran)
    yield* warnRunaway(input.sessions, input.jobs, input.sessionID, input.info).pipe(Effect.forkIn(input.scope))
})

export const Plugin = {
  id: "opencode.tool.shell",
  effect: Effect.fn("ShellTool.Plugin")(function* (ctx: Context) {
    const sessions = yield* Session.Service
    const agents = yield* Agent.Service
    const jobs = yield* Job.Service
    const access = yield* FileAccess.Service
    const currentWorkingDirectory = yield* Environment.workingDirectoryResolver
    const shell = yield* Shell.Service
    const location = yield* Location.Service
    const shellSelect = yield* ShellSelect.Service
    const compatibleShell = shellSelect.resolve({ priority: "compat" })
    const permission = yield* Permission.Service
    const continuity = yield* SessionContinuity.Service
    const arrivals = yield* SessionArrivals.Service
    const scope = yield* Scope.Scope
    const flags = yield* Flag.Service
    // openforge: `openforge cpp` reaches the service with these (workspace spec cpp-inspect-cli).
    const inspect = yield* Effect.serviceOption(PacerInspect.Service)
    const ripgrep = yield* RipgrepBinary.Service

    const isPairedMachine = (target: FileAccess.Target) =>
      target.machine !== undefined && !Workspace.isID(target.machine)

    const validateWorkdir = (target: FileAccess.Target) =>
      Environment.typeFollowing(target.environment.files, target.absolute).pipe(
        Effect.catchTag("Environment.NotFound", () =>
          Effect.fail(
            new Error(
              target.machine === undefined
                ? `Working directory does not exist: ${target.absolute}`
                : `Working directory does not exist on ${target.machine}: ${target.absolute}`,
            ),
          ),
        ),
        Effect.flatMap((workdir) =>
          workdir === "directory"
            ? Effect.void
            : Effect.fail(new Error(`Working directory is not a directory: ${target.absolute}`)),
        ),
      )

    const prepare = Effect.fn("ShellTool.prepare")(function* (
      invocation: ShellCreateBefore,
      context: Tool.Context,
      requested: { readonly cwd: string; readonly target: FileAccess.Target },
      unsandboxed: boolean,
    ) {
      const workingDirectory = yield* currentWorkingDirectory
      // Resolved before the hooks ran; only a hook that moved the working directory needs it resolved again. It always
      // resolves from a base, so a moved path is a plain path on the machine the command was asked for.
      const target =
        invocation.cwd === requested.cwd
          ? requested.target
          : yield* access.resolve({
              path: invocation.cwd,
              base:
                requested.target.environment.id === workingDirectory.environment.id
                  ? workingDirectory
                  : requested.target,
              kind: "directory",
            })
      invocation.cwd = target.absolute
      const timeout = invocation.timeout
      const requests = yield* ShellPermissions.requests(access, {
        command: invocation.command,
        program: invocation.shell,
        target,
        policy: Effect.gen(function* () {
          const session = yield* sessions.get(context.sessionID)
          const agent = yield* agents.resolve(context.agent)
          return Permission.Policy.fromRules(agent?.permissions ?? [], session.permissions ?? [])
        }),
      })
      yield* Effect.forEach(
        requests,
        (request) => permission.assert({ ...request, ...Permission.invocation(context) }),
        { discard: true },
      )
      // Leaving a sandbox needs the permission; with none to leave there is nothing to ask, and a sealed one can't be left.
      const confinement = unsandboxed ? yield* shell.confinement(context.agent) : undefined
      if (confinement?.sealed)
        return yield* new ToolFailure({
          message: "This chat's commands can't leave the sandbox: run it without `sandbox: false`.",
        })
      if (confinement && confinement.type !== "none")
        yield* permission.assert({
          action: Sandbox.permission,
          resources: [invocation.command],
          save: [invocation.command],
          ...Permission.invocation(context),
        })
      // Local targets validate the directory upfront so a missing cwd fails before spawning. Machines skip the upfront
      // stat RPC (saving 1 full wire RTT per shell call) because the worker validates cwd on spawn; we stat only on
      // spawn failure to report the exact directory error.
      if (!isPairedMachine(target)) yield* validateWorkdir(target)
      return { timeout, target }
    })

    const notifyWhenDone = (
      sessionID: SessionSchema.ID,
      id: string,
      shellID: string,
      command: string,
      settled: Deferred.Deferred<Output>,
    ) =>
      notify(sessions, jobs, {
        sessionID,
        id,
        shellID,
        command,
        settled,
        worker: CodeModeAgents.isOpenWorker(sessionID),
        isClosed: () =>
          sessions.get(sessionID).pipe(
            Effect.map((session) => CodeModeAgents.isClosedWorker(session.id, session.metadata)),
            Effect.orElseSucceed(() => false),
          ),
      }).pipe(Effect.forkIn(scope, { startImmediately: true }))

    // Stops the command of a call the user asked to stop, and fails the call with the output so far. The command
    // stays observable, output file included.
    const cancelled = Effect.fnUntraced(function* (info: ShellSchema.Info, jobID: string) {
      yield* shell.stop(info.id).pipe(Effect.ignore)
      // The stop escalates to SIGKILL on its own; the session does not wait for that to settle the call.
      const result = yield* shell.result(info, { wait: INTERRUPT_WAIT })
      // The stopped job settles from the same exit; this only releases it.
      yield* jobs.cancel(jobID)
      const stopped = ShellResult.interrupted(result, location.machine)
      return yield* new ToolFailure({
        message: stopped.message,
        // The notice ends the message; renderers show what precedes it as the output, like a finished call's.
        metadata: {
          interrupted: true,
          truncated: result.capture?.truncated ?? false,
          shellID: info.id,
          notice: stopped.notice,
        },
      })
    })

    // The calls started in this process, by shell ID: what `wait` and `cancel` need that JSON cannot hold. A call
    // waited on after a resume in another process finds nothing here and reconnects to its shell by ID.
    const running = new Map<
      string,
      {
        readonly info: ShellSchema.Info
        readonly stopped: Deferred.Deferred<void>
        readonly listener: Fiber.Fiber<unknown> | undefined
        readonly started:
          | { readonly job: { readonly id: string }; readonly settled: Deferred.Deferred<Output> }
          | undefined
        // Its processes are this computer's own, in the tool runner, and Linux tells what they use.
        readonly watchable: boolean
        // The timeout the result reports: a before hook may change it, and backgrounding clears it.
        readonly timeout: { value: number }
      }
    >()
    const release = (shellID: string) =>
      Effect.suspend(() => {
        const entry = running.get(shellID)
        running.delete(shellID)
        return entry?.listener ? Fiber.interrupt(entry.listener) : Effect.void
      })

    // Spawns the command: everything decided once for the call is in the data it returns.
    const start = (input: StartInput, context: Tool.Context) => {
      const state = flags.current()
      const persistent = state.subagent_join.enabled && ShellPersistent.isMarked(input)
      if (persistent && context.automation !== undefined)
        return Effect.fail(new ToolFailure({ message: "Persistent shells cannot be started inside automations." }))
      // Code Mode input has no background parameter; persistent implies background on both surfaces.
      const background = ("background" in input && input.background === true) || persistent
      // With codemode_shell_timeout a Code Mode command's timeout stops it: only the script's own timeout moves the
      // script, with the command, to the background.
      const codeModeTimeout = context.codemode === true && state.codemode_shell_timeout.enabled
      // A foreground timeout of 0 falls back to the default, so a call can't block until the command exits.
      const foreground = input.timeout || (context.codemode ? CODEMODE_TIMEOUT_MS : DEFAULT_TIMEOUT_MS)
      // A persistent shell has no timeout: the before hook below clamps it after plugin hooks run.
      const timeout = background
        ? (input.timeout ?? 0)
        : codeModeTimeout
          ? Math.min(foreground, CODEMODE_MAX_TIMEOUT_MS)
          : foreground
      const finalTimeout = { value: timeout }
      // An automation's code has nobody to hear how a backgrounded command ends. There a timeout stops the command
      // and fails the call, and the command gets no job the session could move to the background or be told about.
      const timeoutBackgrounds = !background && !codeModeTimeout && context.automation === undefined
      // openforge: the token of a command that hasn't started; one that never does ends with the call.
      let unstarted: PacerInspect.Command | undefined
      // The data, as soon as the command exists: an interrupt delivered as start returns would otherwise leave the
      // command running with nothing to wait on or cancel it.
      let data: Data | undefined
      // Uninterruptible from spawning to returning the data, so an interrupt cannot orphan a started command.
      return Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          // Listens for the user's stop for the whole call, starting before the command does, so a stop always
          // reaches this tool through `cancel` instead of interrupting it, even while the command starts.
          const stopped = yield* Deferred.make<void>()
          const listener = context.cancel
            ? yield* context.cancel.pipe(
                Effect.andThen(Deferred.succeed(stopped, undefined)),
                Effect.interruptible,
                Effect.forkChild({ startImmediately: true }),
              )
            : undefined
          // Raced against the slow work that precedes the command, so a stop then ends the call at once.
          const stoppedBeforeStart = Deferred.await(stopped).pipe(
            Effect.andThen(
              Effect.fail(new ToolFailure({ message: "Command interrupted by the user before it started." })),
            ),
          )
          return yield* Effect.gen(function* () {
            const workingDirectory = yield* currentWorkingDirectory
            // The same default `Shell.create` gives the hooks, so `prepare` can tell whether one moved it.
            const cwd = input.workdir ?? workingDirectory.absolute
            const target = yield* restore(
              Effect.raceFirst(
                access.resolve({
                  path: cwd,
                  base: input.workdir === undefined ? workingDirectory : undefined,
                  kind: "directory",
                }),
                stoppedBeforeStart,
              ),
            )
            // A call a restart continues finds the command it started still running, or finished, in the runner.
            const attached = Option.getOrUndefined(decodeAttached(yield* continuity.resumed(context.id)))
            if (attached) finalTimeout.value = attached.timeout
            const unsandboxed = input.sandbox === false
            // openforge: the command's own token of `openforge cpp` (`PacerInspect`), on this computer alone.
            const cpp =
              !attached && Option.isSome(inspect) && target.environment.local && location.workspaceID === undefined
                ? inspect.value.command(context.sessionID)
                : undefined
            unstarted = cpp
            // The rg the grep and glob tools use, if already there; the shell never downloads it.
            const rg = !attached && target.environment.local ? yield* ripgrep.installed : undefined
            const preparedTarget: { value: FileAccess.Target | undefined } = { value: undefined }
            const info = attached
              ? yield* shell.get(attached.shellID)
              : yield* shell
                  .create(
                    {
                      command: input.command,
                      cwd,
                      // The environment a command runs in is settled from the requested working directory, before
                      // hooks run. A hook may move the directory; today that cannot change the environment.
                      environment: target.environment,
                      timeout,
                      shell: yield* compatibleShell,
                      // The call in the transcript that started the command, so clients can tell whose it is.
                      metadata: {
                        sessionID: context.sessionID,
                        callID: (yield* CodeModeTool.Parent) ?? context.id,
                        ...(background ? { background: true } : {}),
                        ...(persistent ? ShellPersistent.marked : {}),
                      },
                      agent: context.agent,
                      unsandboxed,
                    },
                    (invocation) =>
                      Effect.gen(function* () {
                        invocation.env.AGENT = "1"
                        invocation.env.OPENCODE = "1"
                        invocation.env.AI_AGENT ||= "opencode"
                        invocation.env.OPENCODE_SESSION_ID = context.sessionID
                        Object.assign(invocation.env, cpp?.env)
                        // Appended, so an rg already on the user's PATH still wins, as it does for the search tools.
                        // A chat whose own variables have no PATH keeps the shell's default one, which a PATH of rg's
                        // folder alone would replace: no other command would be found.
                        const key = Object.keys(invocation.env).find((name) => name.toUpperCase() === "PATH")
                        if (rg && key !== undefined && invocation.env[key])
                          invocation.env[key] += path.delimiter + path.dirname(rg)
                        // Asking for permission can take a while; a stop then ends the call before any command starts.
                        const prepared = yield* restore(
                          Effect.raceFirst(
                            prepare(invocation, context, { cwd, target }, unsandboxed),
                            stoppedBeforeStart,
                          ),
                        )
                        const final = persistent ? 0 : prepared.timeout
                        finalTimeout.value = final
                        preparedTarget.value = prepared.target
                        // A persistent shell has no timeout, and a foreground timeout moves the command to the
                        // background instead of stopping it. Set after the hooks so one that changed timeout cannot
                        // arm a timer.
                        invocation.timeout = timeoutBackgrounds ? 0 : final
                      }),
                    stoppedBeforeStart,
                  )
                  .pipe(
                    Effect.catchTag("AppProcessError", (error) => {
                      const remote = preparedTarget.value
                      const cause = PlatformError.isPlatformError(error.cause) ? error.cause.reason.cause : error.cause
                      if (
                        remote === undefined ||
                        !isPairedMachine(remote) ||
                        cause instanceof Machine.NotSent ||
                        cause instanceof Machine.Unknown
                      )
                        return Effect.fail(error)
                      return restore(Effect.raceFirst(validateWorkdir(remote), stoppedBeforeStart)).pipe(
                        Effect.catchTag("Environment.Failed", () => Effect.fail(error)),
                        Effect.andThen(Effect.fail(error)),
                      )
                    }),
                  )
            unstarted = undefined
            if (cpp)
              yield* shell
                .wait(info.id)
                .pipe(Effect.ignore, Effect.ensuring(Effect.sync(cpp.ended)), Effect.forkIn(scope))
            // Until start returns its data nothing else can stop the shell, so a failure here does.
            const started = yield* Effect.gen(function* () {
              yield* context.progress({ shellID: info.id })
              return context.automation === undefined
                ? yield* startJob(jobs, shell, continuity.stopping, {
                    sessionID: context.sessionID,
                    info,
                    background: persistent,
                    timeout: () => finalTimeout.value,
                    machine: location.machine,
                  })
                : undefined
            }).pipe(
              Effect.onError(() =>
                continuity.stopping() ? Effect.void : shell.stop(info.id).pipe(Effect.ignore, Effect.asVoid),
              ),
            )
            running.set(info.id, {
              info,
              stopped,
              listener,
              started,
              watchable:
                process.platform === "linux" &&
                target.environment.id === Environment.localID &&
                location.workspaceID === undefined,
              timeout: finalTimeout,
            })
            data = {
              shellID: info.id,
              command: input.command,
              timeout: finalTimeout.value,
              background,
              ...(persistent ? ShellPersistent.marked : {}),
              automation: context.automation !== undefined,
              timeoutBackgrounds,
            }
            return data
          }).pipe(
            Effect.ensuring(Effect.sync(() => unstarted?.ended())),
            Effect.onError(() => (listener ? Fiber.interrupt(listener) : Effect.void)),
          )
        }),
      ).pipe(
        Effect.annotateSpans({
          "gen_ai.tool.call.id": context.id,
          ...(background ? { "opencode.shell.background": true } : {}),
        }),
        Effect.mapError(toolFailure(`Unable to execute command: ${input.command}`)),
        Effect.onExit((exit) => (data === undefined || Exit.isSuccess(exit) ? Effect.void : cancel(data))),
      )
    }

    type Settled = { readonly model: Output; readonly structured: Output }
    const unexpanded = (model: Output): Settled => ({ model, structured: model })

    // Keep model-facing content/metadata at the default ToolOutput cap, and only re-read up to CODEMODE_MAX_BYTES
    // for the structured output returned to a Code Mode script when that snapshot was truncated.
    const resolveOutput = (info: ShellSchema.Info, model: Output, codeMode: boolean): Effect.Effect<Settled> =>
      (!codeMode || !model.truncated || ("timeout" in model && model.timeout)
        ? Effect.succeed(model)
        : finished(shell, info, location.machine, { maxBytes: CODEMODE_MAX_BYTES, maxLines: null }).pipe(
            Effect.orElseSucceed(() => model),
          )
      ).pipe(Effect.map((structured) => ({ model, structured })))

    // Settles the call: in the process that started it through its job, or after a resume by its shell ID.
    const wait = (data: Data, context: Tool.Context) =>
      Effect.gen(function* () {
        const entry = running.get(data.shellID)
        const timeout = entry?.timeout ?? { value: data.timeout }
        const settled = yield* (
          entry === undefined ? reconnect(data, context) : settle(data, entry, context, timeout)
        ).pipe(Effect.ensuring(release(data.shellID)))
        // A Code Mode or automation command its timeout stopped fails the call; the script may catch it.
        if ((context.codemode === true || data.automation) && "timeout" in settled.model && settled.model.timeout)
          return yield* new ToolFailure({
            message: timedOut(
              data.command,
              timeout.value,
              settled.model,
              context.codemode === true && flags.current().codemode_shell_timeout.enabled,
            ),
          })
        // A command that ended in the call and whose output fits is told in full. Every other result names the file: cut
        // output, a command in the background, a stopped one.
        if (settled.model.status === "completed" && !settled.model.truncated && Schema.is(Shell.ID)(data.shellID))
          yield* shell.told(data.shellID)
        return toolResult(settled.model, timeout.value, settled.structured)
      }).pipe(
        // Shell spans, including the job that waits for a backgrounded command, name the call that started them.
        Effect.annotateSpans({
          "gen_ai.tool.call.id": context.id,
          ...(data.background ? { "opencode.shell.background": true } : {}),
        }),
        Effect.mapError(toolFailure(`Unable to execute command: ${data.command}`)),
      )

    const settle = (
      data: Data,
      entry: NonNullable<ReturnType<typeof running.get>>,
      context: Tool.Context,
      finalTimeout: { value: number },
    ) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const { info, stopped, started, watchable } = entry
          if (started === undefined) {
            const model = yield* restore(finished(shell, info, location.machine))
            return yield* restore(resolveOutput(info, model, context.codemode === true))
          }
          const { job, settled } = started
          // Stopped while the command was starting: stop it now.
          if (yield* Deferred.isDone(stopped)) return yield* cancelled(info, job.id)

          if (data.background) {
            yield* jobs.background(job.id)
            yield* notifyWhenDone(context.sessionID, job.id, info.id, info.command, settled)
            return unexpanded(backgroundResult(info, location.machine, yield* Clock.currentTimeMillis))
          }

          // The wait survives a stop: the command keeps running in the runner, and the next process waits for it
          // again. A stop ends the job with its command still running.
          const waiting = continuity.wait(
            context.id,
            jobs
              .block({ id: job.id, sessionID: context.sessionID })
              .pipe(
                Effect.flatMap((result) =>
                  result?.type === "finished" && result.info.status === "running"
                    ? Effect.interrupt
                    : Effect.succeed(result),
                ),
              ),
            { shellID: info.id, timeout: finalTimeout.value },
          )
          const blocked =
            data.timeoutBackgrounds !== false && finalTimeout.value > 0
              ? waiting.pipe(
                  Effect.timeoutOption(finalTimeout.value),
                  Effect.flatMap((result) =>
                    Option.isSome(result)
                      ? Effect.succeed(result.value)
                      : jobs
                          .background(job.id, { overran: watchable })
                          .pipe(
                            Effect.map((info) =>
                              info ? { type: "backgrounded" as const, info, timedOut: true } : undefined,
                            ),
                          ),
                  ),
                )
              : waiting
          // A user's stop arrives through `cancel`. Any other interrupt reaches the call's `cancel` phase.
          const outcome = yield* restore(
            Effect.raceFirst(
              // A command inside a script is the script's to move.
              (context.codemode ? blocked : arrivals.during(context.sessionID, "shell", blocked)).pipe(
                Effect.map((result) => ({ type: "settled" as const, result })),
              ),
              Deferred.await(stopped).pipe(Effect.as({ type: "cancelled" as const })),
            ),
          )
          if (outcome.type === "cancelled") return yield* cancelled(info, job.id)
          const result = outcome.result
          if (result?.type === "backgrounded") {
            yield* shell.timeout(info.id, 0)
            const elapsed = "timedOut" in result ? finalTimeout.value : undefined
            finalTimeout.value = 0
            yield* notifyWhenDone(context.sessionID, job.id, info.id, info.command, settled)
            if (elapsed !== undefined && watchable)
              yield* warnRunaway(sessions, jobs, context.sessionID, info).pipe(Effect.forkIn(scope))
            return unexpanded(
              backgroundResult(
                info,
                location.machine,
                yield* Clock.currentTimeMillis,
                elapsed,
                elapsed === undefined ? result.info.movedBy : undefined,
              ),
            )
          }
          if (result?.info.status === "error")
            return yield* Effect.fail(new Error(result.info.error ?? "Command failed"))
          if (result?.info.status === "cancelled") return yield* Effect.fail(new Error("Command cancelled"))

          const model = yield* Deferred.await(settled)
          return yield* restore(resolveOutput(info, model, context.codemode === true))
        }),
      )

    // After a resume in another process: the command is found by its shell ID, still running or already exited.
    const reconnect = Effect.fnUntraced(function* (data: Data, context: Tool.Context) {
      const id = data.shellID
      if (!Schema.is(Shell.ID)(id))
        return yield* new ToolFailure({ message: `The durable shell call has an invalid shell ID: ${id}` })
      const info = yield* shell.get(id).pipe(
        Effect.catchTag("Shell.NotFoundError", () =>
          Effect.fail(
            new ToolFailure({
              message: `Shell command ${id} is no longer available. It may have been lost with the tool runner that ran it.`,
            }),
          ),
        ),
      )
      // A persistent shell is never waited on after a restart: make sure it has a job again, then report the
      // still-running handle immediately.
      if (ShellPersistent.isMarked(data)) {
        if ((yield* jobs.get(id)) === undefined) {
          const pending = (yield* jobs.pendingBackground).find((item) => item.id === id)
          yield* reattach({
            shell,
            continuity,
            scope,
            jobs,
            sessions,
            sessionID: context.sessionID,
            info,
            ...(pending ? { notificationID: pending.notificationID } : {}),
          })
        }
        return unexpanded(backgroundResult(info, location.machine, yield* Clock.currentTimeMillis))
      }
      const model = yield* finished(shell, info, location.machine).pipe(
        Effect.catchTag("Shell.NotFoundError", () =>
          Effect.fail(new ToolFailure({ message: `Shell command ${id} ended and its output is no longer available.` })),
        ),
      )
      return yield* resolveOutput(info, model, context.codemode === true)
    })

    // A real interrupt stops the command, unless the service is stopping: then the command and its job keep running,
    // and the next service waits for it again. An automation's command has no job to hand over.
    const cancel = (data: Data) =>
      Effect.gen(function* () {
        yield* release(data.shellID)
        if (!Schema.is(Shell.ID)(data.shellID)) return
        if (data.automation) return yield* shell.stop(data.shellID).pipe(Effect.ignore)
        if (continuity.stopping()) return
        // The job is the shell's ID. Without it here, as after a resume in another process, stop the shell itself.
        const job = yield* jobs.cancel(data.shellID).pipe(Effect.orElseSucceed(() => undefined))
        if (job === undefined) yield* shell.stop(data.shellID).pipe(Effect.ignore)
      })

    // The JSON a durable call saves; a resumed one is checked before it is trusted.
    const decodeData = Schema.decodeUnknownOption(DurableData)
    const execute = Tool.durable<StartInput, typeof StructuredOutput, Data>({
      start,
      wait: (data, context) =>
        Option.match(decodeData(data), {
          onNone: () => Effect.fail(new Tool.Error({ message: "The durable shell call has no shell ID." })),
          onSome: (data) => wait(data, context),
        }),
      cancel: (data, _context) =>
        Option.match(decodeData(data), {
          onNone: () => Effect.void,
          onSome: cancel,
        }),
    })

    // The descriptions name the selected shell, so they're rebuilt whenever it changes.
    const bus = yield* Bus.Service
    yield* bus.subscribe(ShellSelect.Event.Updated).pipe(
      Stream.runForEach(() => ctx.tool.reload()),
      Effect.forkScoped({ startImmediately: true }),
    )
    const runSync = Effect.runSyncWith(yield* Effect.context())
    yield* ctx.tool
      .transform((editor) => {
        // Named in both the direct and the Code Mode description, so a model knows the shell either way.
        const shellName = ShellSelect.name(runSync(compatibleShell))
        const state = flags.current()
        const codeModeTimeout = state.codemode_shell_timeout.enabled
        const join = state.subagent_join.enabled
        editor.add({
          name,
          // With full_codemode, shell is allowed in Code Mode and pinned so the catalog always lists it.
          options: state.full_codemode.enabled
            ? {
                codemode: {
                  pinned: true,
                  description: description(shellName, true, codeModeTimeout, join),
                  input: join
                    ? codeModeTimeout
                      ? CodeModePersistentTimeoutInput
                      : CodeModePersistentInput
                    : codeModeTimeout
                      ? CodeModeTimeoutInput
                      : CodeModeInput,
                  ...(join ? {} : codeModeTimeout ? { output: CodeModeOutput } : {}),
                },
              }
            : { codemode: false },
          description: description(shellName, false, false, join),
          input: join ? PersistentInput : Input,
          output: StructuredOutput,
          execute,
        })
      })
      .pipe(Effect.orDie)

    // The description names the agent's sandbox, which the tool's own description can't know.
    const hook = (event: SessionHooks["context"]) =>
      Effect.gen(function* () {
        const tool = event.tools[name]
        if (!tool) return
        const confinement = yield* shell.confinement(event.agent)
        const join = flags.current().subagent_join.enabled
        tool.description = description(ShellSelect.name(yield* compatibleShell), false, false, join, confinement)
        // With no sandbox to leave, the model is not offered the way out.
        const properties = tool.input.properties
        if (
          (confinement.type === "none" || confinement.sealed) &&
          typeof properties === "object" &&
          properties !== null
        )
          tool.input = {
            ...tool.input,
            properties: Object.fromEntries(Object.entries(properties).filter(([key]) => key !== "sandbox")),
          }
      })
    yield* ctx.session.hook("context", hook)
    yield* ctx.session.hook("compaction", hook)
    yield* ctx.session.hook("generate", hook)
  }),
}
