export * as SessionRestart from "./restart.js"

import { Cause, Context, Effect, Exit, Layer, Option, Schema } from "effect"
import { and, asc, eq, inArray, sql } from "drizzle-orm"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { ID } from "@opencode/schema/shell"
import { Agent } from "../../agent.js"
import { BlobStore } from "../../blob-store.js"
import { Bus } from "../../bus.js"
import { Environments } from "../../environments.js"
import { Environment } from "../../environment/index.js"
import { FileAccess } from "../../file-access.js"
import { Flag } from "../../flag.js"
import { Instance } from "../../instance/service.js"
import { SessionContinuity } from "../../continuity.js"
import { Database } from "../../database/database.js"
import { Job } from "../../job.js"
import { Permission } from "../../permission.js"
import { Plugin } from "../../plugin.js"
import { PushSender } from "../../push/sender.js"
import { CodeModeAgents } from "../../codemode/agents.js"
import { CodeModeJob } from "../../codemode/job.js"
import { CodeModeRepl } from "../../codemode/repl.js"
import { CodeModeSnapshotFile } from "../../codemode/snapshot-file.js"
import { CodeModeSnapshots } from "../../codemode/snapshots.js"
import { Session } from "../../session.js"
import { SessionContext } from "../context.js"
import { Shell } from "../../shell.js"
import { ShellTool } from "../../tool/plugin/shell.js"
import { ImageGenerateTool } from "../../tool/plugin/image-generate.js"
import { VideoGenerateTool } from "../../tool/plugin/video-generate.js"
import { VideoGeneration } from "../../video-generation.js"
import { SessionEvent } from "../event.js"
import { SessionExecution } from "../execution.js"
import { SessionHistory } from "../history.js"
import { SessionMessage } from "../message.js"
import { SessionSchema } from "../schema.js"
import { SessionStore } from "../store.js"
import { SessionInboxTable, SessionPartTable } from "../sql.js"
import { ShellResult } from "../../shell/result.js"
import { ShellRunner } from "../../shell/runner.js"
import { Tool } from "../../tool.js"
import { ToolOutput } from "../../tool-output.js"
import { SubagentCompletion } from "../subagent-completion.js"
import { SubagentJob } from "../subagent-job.js"
import { SessionOpenQuestions } from "../open-questions.js"
import { RestartLost } from "./restart-lost.js"
import { RestartNote } from "./restart-note.js"
import { SubagentOwed } from "./subagent-owed.js"

const CONTINUE_AFTER_SERVER_RESTART =
  "The server restarted while you were working. Continue from where you left off without repeating completed work."

const RESUME_EXHAUSTED = {
  type: "aborted",
  message: "Execution was interrupted repeatedly and will not be resumed automatically.",
} as const

export interface Options {
  /**
   * Times a single turn may be resumed before it is terminalized instead.
   * The counter is durable and only a terminal event resets it, so a turn
   * that keeps dying cannot crash-loop across restarts. Turns that complete
   * never accumulate: the budget is per-turn, not per-session.
   */
  readonly maxAttempts?: number
}

const DEFAULT_MAX_ATTEMPTS = 10

type Notices = Pick<Session.Interface, "synthetic"> & {
  /** openforge: background work that ended with the restart, told once it is known which chats go on (`RestartLost`). */
  readonly lost: RestartLost.Item[]
}

/** The data an execute call saves: the run its snapshot and remote work are keyed by. */
const CodeModeRunData = Schema.Struct({ runID: Schema.String })

// Records an execute call whose Code Mode shells a boot sweep must not stop: its script job may resume and wait on
// the commands the call started. The sweep protects by call ID, because the job record carries only the run ID.
const protectCodeModeCall = (
  protectedCalls: Map<SessionSchema.ID, Set<string>>,
  sessionID: SessionSchema.ID,
  callID: string,
) => {
  const calls = protectedCalls.get(sessionID) ?? new Set<string>()
  calls.add(callID)
  protectedCalls.set(sessionID, calls)
}

export interface Interface {
  /**
   * Resumes Sessions whose execution claim was never released — turns orphaned
   * by a process that died without teardown, or interrupted by a graceful
   * shutdown (which preserves the claim on purpose). The claim is never
   * cleared here: only a terminal event releases it, so a death anywhere in
   * the resume path leaves the same orphaned claim for the next boot.
   */
  readonly resumeSuspendedSessions: Effect.Effect<void>
}

/**
 * Recovery for orphaned executions. Claims are written at turn start by
 * SessionExecution, so this sweep needs no cooperation from the previous
 * process: crash, SIGKILL, isolate eviction, and graceful restart all leave
 * the same durable signature.
 *
 * Recovery is at-least-once: local coordination prevents concurrent drains,
 * not repeated external side effects after a crash.
 *
 * The sweep assumes every orphaned claim's owner is dead. The managed-server
 * protocol guarantees this: a successor is only spawned after the previous
 * process is confirmed dead (client service `kill`/`evict` poll the PID), the
 * registration lock admits one managed server at a time, and unregistered
 * servers sharing the database never sweep. The service is inert until called
 * — the managed server invokes it at boot; embedders may call it from their
 * own start-up.
 */
export class Service extends Context.Service<Service, Interface>()("@opencode/SessionRestart") {}

export const layer = (options?: Options) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const store = yield* SessionStore.Service
      const execution = yield* SessionExecution.Service
      const bus = yield* Bus.Service
      const jobs = yield* Job.Service
      const sessions = yield* Session.Service
      const instances = yield* Instance.Service
      const snapshots = yield* CodeModeSnapshots.Service
      const repl = yield* CodeModeRepl.Service
      const runner = yield* ShellRunner.Service
      const continuity = yield* SessionContinuity.Service
      const db = (yield* Database.Service).db
      // Optional for embedders that build the sweep without the question tool's service.
      const openQuestions = yield* Effect.serviceOption(SessionOpenQuestions.Service)
      // openforge: likewise for embedders that notify no phones.
      const phones = yield* Effect.serviceOption(PushSender.Service)
      const scope = yield* Effect.scope
      const maxAttempts = options?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS
      const release = SessionExecution.release(store, continuity)

      const wake = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
        const owner = yield* store.get(sessionID)
        if (owner && !owner.revert) yield* execution.wake(sessionID)
      })

      // The boot-only Code Mode cleanup depends on data and retained shells that only full_codemode writes.
      const fullCodemode = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
        const session = yield* store.get(sessionID)
        if (!session) return false
        return yield* Flag.enabled("full_codemode").pipe(
          instances.provide(session),
          Effect.catchTags({
            "FileSystem.DirectoryNotFoundError": () => Effect.succeed(false),
            "Location.UnavailableError": () => Effect.succeed(false),
          }),
        )
      })

      const prepareResume = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, rested: boolean) {
        // A stop after a completed pause cut nothing off: every execution continues where it rested, without a
        // notice to the model and without spending the resume budget.
        if (rested) return (yield* store.get(sessionID)) !== undefined
        // Durable before the resume runs, so a crash inside the resumed turn is
        // counted by the next sweep and the budget cannot be dodged.
        const attempts = yield* store.countResume(sessionID)
        if (attempts === undefined) return false
        if (attempts > maxAttempts) {
          // Terminalize instead: as any terminal, it clears the claim, resets the counter and drops the step the
          // turn would have resumed, atomically with the terminal event.
          yield* bus.publish(SessionEvent.Execution.Failed, { sessionID, error: RESUME_EXHAUSTED }, release(sessionID))
          return false
        }
        // openforge: only when the model sees something of the step the restart cut (`RestartNote`).
        if (yield* RestartNote.owed(store, sessionID))
          yield* bus.publish(SessionEvent.Synthetic, {
            sessionID,
            text: CONTINUE_AFTER_SERVER_RESTART,
            description: "Continuing after restart",
            metadata: { notice: "restart" },
          })
        return true
      })

      const restartMessage = (background: Job.Background, recovery: Exclude<Job.Recovery, { kind: "subagent" }>) => {
        if (recovery.kind === "codemode") return CodeModeJob.notice(background)
        const state = background.status === "running" ? "cancelled" : background.status
        if (recovery.kind === "shell") {
          const text =
            background.status === "running"
              ? "Command cancelled because the server restarted"
              : state === "completed"
                ? (background.output ?? "Command completed")
                : state === "error"
                  ? (background.error ?? "Command failed")
                  : "Command cancelled"
          return {
            description: recovery.command,
            ...ShellResult.notification({
              jobID: background.id,
              shellID: recovery.shellID,
              command: recovery.command,
              state,
              text,
            }),
          }
        }
        if (recovery.kind === "video") {
          const body =
            background.status === "running"
              ? `Video request for ${recovery.path} couldn't be saved after the server restarted: its project folder no longer exists.`
              : state === "completed"
                ? (background.output ?? `Video request finished. Saved video: ${recovery.path}.`)
                : state === "error"
                  ? (background.error ?? `Video request failed for ${recovery.path}.`)
                  : `Video request for ${recovery.path} was cancelled.`
          return {
            description: "Video generation",
            text: VideoGenerateTool.notice({ id: background.id, state, body }),
            metadata: { source: VideoGenerateTool.name, jobID: background.id, state, path: recovery.path },
          }
        }
        const body =
          background.status === "running"
            ? `Image request for ${recovery.path} was cancelled because the server restarted.`
            : state === "completed"
              ? (background.output ?? `Image request finished. Saved image: ${recovery.path} (${recovery.model}).`)
              : state === "error"
                ? (background.error ?? `Image request failed for ${recovery.path}.`)
                : `Image request for ${recovery.path} was cancelled.`
        return {
          description: "Image generation",
          text: ImageGenerateTool.notice({ id: background.id, state, body }),
          metadata: {
            source: "generate_image",
            jobID: background.id,
            state,
            path: recovery.path,
          },
        }
      }

      const recoverToolJob = Effect.fnUntraced(function* (
        background: Job.Background,
        recovery: RestartLost.Item["recovery"],
        lost: RestartLost.Interface,
      ) {
        // openforge: a cancelled job was given up, not lost.
        const told = background.status === "cancelled" ? undefined : yield* lost.told(recovery.sessionID)
        const own = told === recovery.sessionID && (yield* lost.wakes(told))
        const message = restartMessage(background, recovery)
        const delivered = yield* sessions
          .synthetic({
            id: background.notificationID,
            sessionID: recovery.sessionID,
            ...message,
            // openforge: marked, so that a stop before the turn that reads it wakes the chat at the next start.
            ...(own ? { metadata: { ...message.metadata, [SubagentOwed.NOTE]: true } } : {}),
            // Restart notices must not revive idle owners of long-lived background tools: `RestartLost` says who hears.
            // Interrupted executions resume separately after their notices are admitted.
            resume: false,
          })
          .pipe(
            Effect.as(true),
            // The owner may be deleted after the pending row was read; the notice is owed
            // to nobody, so acknowledge the row instead of failing the whole sweep.
            Effect.catchTag("Session.NotFoundError", () => Effect.succeed(true)),
            // Retain the owner's row: the conflict proves another item already owns the ID,
            // so deleting it would lose the notice without admitting anything.
            Effect.catchTag("Session.SyntheticConflictError", (error) =>
              Effect.logWarning("Failed to admit recovered tool notification due to ID conflict", {
                notificationID: background.notificationID,
                sessionID: recovery.sessionID,
                error,
              }).pipe(Effect.as(false)),
            ),
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause)
                : Effect.logWarning("Unexpected failure delivering recovered tool notification", {
                    notificationID: background.notificationID,
                    sessionID: recovery.sessionID,
                    cause,
                  }).pipe(Effect.as(false)),
            ),
          )
        if (!delivered) return
        if (told !== undefined && told !== recovery.sessionID) return lost.add(told, { background, recovery })
        yield* jobs.completeBackground(background.notificationID)
        if (own) lost.wake(recovery.sessionID)
      })

      /** Leaves a worker the notice of its lost script, unwoken: what waits for its result hears of it otherwise. */
      const admit = (background: Job.Background, recovery: RestartLost.Item["recovery"]) =>
        sessions
          .synthetic({
            id: background.notificationID,
            sessionID: recovery.sessionID,
            ...restartMessage(background, recovery),
            resume: false,
          })
          .pipe(
            Effect.catchTag("Session.NotFoundError", () => Effect.void),
            Effect.andThen(jobs.completeBackground(background.notificationID)),
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause as Cause.Cause<never>)
                : Effect.logWarning("failed to deliver the notice of a lost script", {
                    notificationID: background.notificationID,
                    sessionID: recovery.sessionID,
                    cause,
                  }),
            ),
          )

      // The video service keeps polling a running video itself, here or in another server, so the tool's wait, copy and
      // notice just continue. Without the session's Location it is reported as lost.
      const recoverVideoJob = Effect.fnUntraced(function* (
        background: Job.Background,
        recovery: Extract<Job.Recovery, { kind: "video" }>,
        notices: Notices,
      ) {
        if (background.status !== "running") return void notices.lost.push({ background, recovery })
        const session = yield* store.get(recovery.sessionID)
        if (!session) return void notices.lost.push({ background, recovery })
        const optional = <I, S>(service: Context.Service<I, S>) =>
          Effect.map(Effect.serviceOption(service), Option.getOrUndefined)
        const services = yield* Effect.all([
          optional(VideoGeneration.Service),
          optional(BlobStore.Service),
          optional(Environment.Service),
          optional(Environments.Service),
          optional(FileAccess.Service),
          optional(Permission.Service),
        ]).pipe(
          instances.provide(session),
          Effect.catchTags({
            "FileSystem.DirectoryNotFoundError": () => Effect.undefined,
            "Location.UnavailableError": () => Effect.undefined,
          }),
        )
        if (!services) return void notices.lost.push({ background, recovery })
        const [videos, blobs, environment, environments, access, permission] = services
        if (!videos || !blobs || !environment) return void notices.lost.push({ background, recovery })
        const trackBase = {
          jobs,
          sessions: notices,
          videos,
          blobs,
          scope,
          notificationID: background.notificationID,
          sessionID: recovery.sessionID,
          videoID: recovery.videoID,
          path: recovery.path,
        }
        if (!recovery.target) return yield* VideoGenerateTool.track({ ...trackBase, files: environment.files })
        if (!environments || !access || !permission) return void notices.lost.push({ background, recovery })
        const target = recovery.target
        const environmentOf = (id: Environment.ID) =>
          id === environment.id ? Effect.succeed(environment) : environments.get(id)
        const targetEnvironment = yield* environmentOf(target.base.environment.id)
        const cwd = target.cwd
          ? { absolute: target.cwd.absolute, environment: yield* environmentOf(target.cwd.environment.id) }
          : undefined
        const resume = VideoGenerateTool.track({
          ...trackBase,
          files: targetEnvironment.files,
          authorization: {
            access,
            permission,
            context: {
              sessionID: recovery.sessionID,
              agent: target.agent ?? session.agent ?? Agent.defaultID,
              messageID: target.messageID,
              id: target.callID,
            },
            base: target.base,
            authorizedExternal: new Set(target.authorizedExternal),
          },
        })
        yield* cwd ? Effect.provideService(resume, Environment.CurrentWorkingDirectory, cwd) : resume
      })

      // With full_codemode every execute call is a job, and its run ID is the job's ID, so a planned handoff leaves a
      // snapshot the next server can wait on again. Without a usable snapshot the job is reported as interrupted.
      type CodeModeCall = {
        readonly messageID: SessionMessage.ID
        readonly callID: string
        readonly executed: boolean
        readonly running: boolean
        readonly runID: string
        /** The input the call ran with, which its after hook reports when a resumed run settles. */
        readonly input: Record<string, unknown>
      }

      /**
       * A script this boot can resume, collected before its job starts. Recovery settles every other saved run first, so
       * an `agent()` child is classified before the resumed script waits on it.
       */
      type ResumableCodeModeScript = {
        readonly sessionID: SessionSchema.ID
        /** The execute call the script runs, whose started commands the shell sweep must spare. */
        readonly callID: string
        readonly background: Job.Background
        readonly execute: Effect.Effect<Tool.NormalizedResult, Tool.Error>
        readonly output: ToolOutput.Interface
        readonly worker: boolean
        readonly closed: Effect.Effect<boolean>
        readonly started: Effect.Effect<void>
      }

      // One execute call, running or (after a resume) completed with its job's ID.
      const codeModeCall = (messageID: SessionMessage.ID, part: SessionMessage.AssistantContent) => {
        if (part.type !== "tool" || part.name !== "execute") return undefined
        if (part.state.status === "running") {
          const data = Option.getOrUndefined(Schema.decodeUnknownOption(CodeModeRunData)(part.state.data))
          return data === undefined
            ? undefined
            : {
                messageID,
                callID: part.id,
                executed: part.executed === true,
                running: true,
                runID: data.runID,
                input: part.state.input,
              }
        }
        if (part.state.status !== "completed") return undefined
        const jobID = part.state.metadata?.jobID
        return typeof jobID === "string"
          ? {
              messageID,
              callID: part.id,
              executed: part.executed === true,
              running: false,
              runID: jobID,
              input: part.state.input,
            }
          : undefined
      }

      // The execute calls in a session's messages, running or (after a resume) completed with their job's ID.
      const codeModeCalls = (messages: ReadonlyArray<SessionMessage.Info>) =>
        messages.flatMap((message) =>
          message.type === "assistant"
            ? message.content.flatMap((part) => {
                const call = codeModeCall(message.id, part)
                return call === undefined ? [] : [call]
              })
            : [],
        )

      // `load` reads from the latest completed compaction, so a call can fall out of view while its job keeps running.
      // Find the saved part by the run ID that keys its snapshot instead.
      const codeModeCallForRun = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, runID: string) {
        const row = yield* db
          .select()
          .from(SessionPartTable)
          .where(
            and(
              eq(SessionPartTable.session_id, sessionID),
              eq(SessionPartTable.type, "tool"),
              sql`(json_extract(${SessionPartTable.data}, '$.state.data.runID') = ${runID} or json_extract(${SessionPartTable.data}, '$.state.metadata.jobID') = ${runID})`,
            ),
          )
          .orderBy(asc(SessionPartTable.ordinal))
          .get()
          .pipe(Effect.orDie)
        if (!row) return undefined
        const part = Option.getOrUndefined(Schema.decodeUnknownOption(SessionMessage.AssistantContent)(row.data))
        return part === undefined ? undefined : codeModeCall(row.message_id, part)
      })

      // Builds the session's execute tool the way a turn does and asks it to wait on the call's saved run. Flag off and
      // an unavailable Location are distinct: the first is today's restart, the second is a run whose session cannot
      // be reached at all and whose interruption must still be reported.
      type ResumedCodeMode = {
        readonly _tag: "Resumed"
        readonly execute: Effect.Effect<Tool.NormalizedResult, Tool.Error>
        readonly output: ToolOutput.Interface
      }
      const resumeCodeModeCall = (
        session: SessionSchema.Info,
        call: CodeModeCall,
      ): Effect.Effect<ResumedCodeMode | { readonly _tag: "FlagOff" } | { readonly _tag: "Unavailable" }> =>
        Effect.gen(function* () {
          // Lets only a run with a snapshot boot its session's Location.
          if (Option.isNone(yield* snapshots.read(call.runID))) return { _tag: "Unavailable" } as const
          return yield* resumeSavedCall(session, call)
        })

      const resumeSavedCall = (
        session: SessionSchema.Info,
        call: CodeModeCall,
      ): Effect.Effect<ResumedCodeMode | { readonly _tag: "FlagOff" } | { readonly _tag: "Unavailable" }> =>
        Effect.gen(function* () {
          if (!(yield* Flag.enabled("full_codemode"))) return { _tag: "FlagOff" } as const
          const plugins = yield* Plugin.Service
          yield* plugins.awaitActivation
          const context = yield* SessionContext.Service
          const selection = yield* context.select(session.id)
          const resume = selection.tools.resume
          if (resume === undefined) return { _tag: "Unavailable" } as const
          const output = yield* Effect.serviceOption(ToolOutput.Service)
          if (Option.isNone(output)) return { _tag: "Unavailable" } as const
          const waiting = yield* resume({
            sessionID: session.id,
            agent: selection.agent.id,
            messageID: call.messageID,
            callID: Tool.CallID.make(call.callID),
            runID: call.runID,
            input: call.input,
          })
          if (Option.isNone(waiting)) return { _tag: "Unavailable" } as const
          return {
            _tag: "Resumed",
            // The job outlives this call's instance selection, so it holds the Location's lease itself.
            execute: instances
              .provide(session)(waiting.value)
              .pipe(Effect.mapError((error) => new Tool.Error({ message: error.message }))),
            output: output.value,
          } as const
        }).pipe(
          instances.provide(session),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause as Cause.Cause<never>)
              : Effect.logDebug("Code Mode run cannot resume from its session", {
                  sessionID: session.id,
                  runID: call.runID,
                  cause,
                }).pipe(Effect.as({ _tag: "Unavailable" as const })),
          ),
        )

      // Discards a saved run the sweep refuses to resume, through the execute tool's cancel phase, which stops the work
      // its calls had running before removing its snapshot. The registry, not a request's filtered inventory, finds
      // the saved tools, so a discarded run still stops its shell with full_codemode off or execute hidden.
      const discardCodeModeRun = Effect.fnUntraced(function* (
        session: SessionSchema.Info | undefined,
        sessionID: SessionSchema.ID,
        runID: string,
        call?: CodeModeCall,
      ) {
        const saved = yield* snapshots.read(runID)
        if (Option.isNone(saved)) return
        // The cancel runs under the call's own ID when its part is known; otherwise under a fresh ID, since the saved
        // run records its own call inside the snapshot.
        const messageID = call?.messageID ?? SessionMessage.ID.create()
        const callID = Tool.CallID.make(call?.callID ?? runID)
        if (session) {
          const discarded = yield* Effect.gen(function* () {
            // Cold-boot Locations activate plugins asynchronously; wait so a plugin's durable tool is registered.
            const plugins = yield* Plugin.Service
            yield* plugins.awaitActivation
            const tools = yield* Tool.Service
            yield* tools.discard({
              sessionID,
              agent: session.agent ?? Agent.defaultID,
              messageID,
              callID,
              runID,
            })
          }).pipe(instances.provide(session), Effect.exit)
          if (Exit.isSuccess(discarded)) return
          if (Cause.hasInterruptsOnly(discarded.cause))
            return yield* Effect.failCause(discarded.cause as Cause.Cause<never>)
          yield* Effect.logDebug("Failed to discard a Code Mode run through its tools", {
            sessionID,
            runID,
            cause: discarded.cause,
          })
        }
        // The session or its Location services are gone: the snapshot store is global, so remove the run's file itself
        // once its header proves it belongs to this run and session.
        if (saved.value.header.runID !== runID || saved.value.header.sessionID !== sessionID) return
        yield* snapshots.remove(runID)
      })

      const backgrounded = (sessionID: SessionSchema.ID, call: CodeModeCall, jobID: string) =>
        call.running
          ? bus.publish(SessionEvent.Tool.Success, {
              sessionID,
              assistantMessageID: call.messageID,
              id: call.callID,
              content: [{ type: "text", text: CodeModeJob.backgrounded(jobID) }],
              metadata: { jobID },
              executed: call.executed,
            })
          : Effect.void

      // Settles a running execute part whose run no boot will wait on again, so it cannot report a second time.
      const failCodeModeCall = (sessionID: SessionSchema.ID, call: CodeModeCall) =>
        bus.publish(SessionEvent.Tool.Failed, {
          sessionID,
          assistantMessageID: call.messageID,
          id: call.callID,
          error: { type: "aborted", message: "Interrupted by server restart." },
          executed: call.executed,
        })

      // A resumed job's session was marked closed while no worker was open here. The in-process handle set is empty at
      // boot, so ask the persisted marker instead.
      const closedWorker = (sessionID: SessionSchema.ID) =>
        Effect.map(
          store.get(sessionID),
          (session) => session === undefined || CodeModeAgents.isClosedWorker(session.id, session.metadata),
        )

      // A resumed script, with the call it runs so the shell sweep knows which started commands it still waits on.
      const makeResumable = (input: {
        readonly session: SessionSchema.Info
        readonly sessionID: SessionSchema.ID
        readonly background: Job.Background
        readonly call: CodeModeCall
        readonly resumed: ResumedCodeMode
      }): ResumableCodeModeScript => ({
        sessionID: input.sessionID,
        callID: input.call.callID,
        background: input.background,
        execute: input.resumed.execute,
        output: input.resumed.output,
        worker: CodeModeAgents.isWorkerSession(input.session),
        closed: closedWorker(input.sessionID),
        started: backgrounded(input.sessionID, input.call, input.background.id),
      })

      // A job this boot refuses: discard its run, replay its settled report, and settle its running part once so a
      // later boot cannot report it again. The call is recorded as settled, so the shell sweep stops the commands it
      // started instead of sparing them for a job that will never wait on them.
      const failJob = Effect.fnUntraced(function* (
        background: Job.Background,
        recovery: Extract<Job.Recovery, { kind: "codemode" }>,
        session: SessionSchema.Info | undefined,
        call: CodeModeCall | undefined,
        settled: Set<string>,
        notices: Notices,
      ) {
        yield* discardCodeModeRun(session, recovery.sessionID, background.id, call)
        // openforge: told once it is known which chats go on (`RestartLost`), except to a worker, which nobody wakes.
        if (session !== undefined && CodeModeAgents.isWorkerSession(session)) yield* admit(background, recovery)
        else notices.lost.push({ background, recovery })
        if (call === undefined) return
        settled.add(call.callID)
        if (call.running) yield* failCodeModeCall(recovery.sessionID, call)
      })

      const recoverCodeModeJob = Effect.fnUntraced(function* (
        background: Job.Background,
        recovery: Extract<Job.Recovery, { kind: "codemode" }>,
        settled: Set<string>,
        notices: Notices,
      ): Effect.fn.Return<ResumableCodeModeScript | undefined> {
        // This process already resumed the job; its watcher owns the notice. A settled in-memory entry whose notice
        // failed on an earlier sweep is still replayed.
        if ((yield* jobs.get(background.id))?.status === "running") return
        const session = yield* store.get(recovery.sessionID)
        if (!session) {
          yield* failJob(background, recovery, undefined, undefined, settled, notices)
          return
        }
        // Only a caller cancellation persists a cancelled row; a handoff leaves the row running (or writes none) so
        // its snapshot can be resumed. Any row that isn't running, or a call that can't be found or resumed, is
        // reported interrupted and its snapshot discarded through the execute cancel.
        // The indexed lookup finds a compacted part too, without loading the whole session for every job.
        const found =
          (yield* codeModeCallForRun(recovery.sessionID, background.id)) ??
          (yield* SessionHistory.load(db, recovery.sessionID, "latest").pipe(
            Effect.orElseSucceed(() => [] as ReadonlyArray<SessionMessage.Info>),
            Effect.map((messages) =>
              codeModeCalls(messages)
                .filter((item) => item.runID === background.id)
                .at(-1),
            ),
          ))
        // Settle the part with the notice, so a second crash before the turn resumes cannot report it again.
        if (background.status !== "running" || found === undefined) {
          yield* failJob(background, recovery, session, found, settled, notices)
          return
        }
        const resumed = yield* resumeCodeModeCall(session, found)
        if (resumed._tag !== "Resumed") {
          yield* failJob(background, recovery, session, found, settled, notices)
          return
        }
        return makeResumable({ session, sessionID: recovery.sessionID, background, call: found, resumed })
      })

      // A handoff's suspend can end the foreground job before its row is written, leaving only the call's saved data.
      // Resume that call as a new job with the run's ID, or end the call as interrupted when no snapshot survives: its
      // chat goes on and reads that, so it gets no notice beside it.
      const recoverCodeModeCalls = Effect.fnUntraced(function* (
        sessionID: SessionSchema.ID,
        pending: ReadonlySet<string>,
      ): Effect.fn.Return<ReadonlyArray<ResumableCodeModeScript>, never> {
        const session = yield* store.get(sessionID)
        if (!session) return []
        const messages = yield* SessionHistory.incompleteAssistants(db, sessionID).pipe(
          Effect.orElseSucceed(() => [] as ReadonlyArray<SessionMessage.Info>),
        )
        // A turn can run several execute calls at once; each running call is a script to resume or report.
        const calls = [
          ...new Map(
            codeModeCalls(messages)
              .filter((item) => item.running && !pending.has(item.runID))
              .map((item) => [item.runID, item]),
          ).values(),
        ]
        if (calls.length === 0) return []
        const resumable: ResumableCodeModeScript[] = []
        yield* Effect.forEach(
          calls,
          (call) =>
            Effect.gen(function* () {
              if ((yield* jobs.get(call.runID))?.status === "running") return
              const resumed = yield* resumeCodeModeCall(session, call)
              // The flag off is a restart that doesn't resume Code Mode; discard the saved run so a later wait can't
              // pick it up. No notice: without the flag, restart behaviour is today's.
              if (resumed._tag === "FlagOff") return yield* discardCodeModeRun(session, sessionID, call.runID, call)
              if (resumed._tag === "Unavailable") {
                // Every snapshot this boot can't resume is discarded through the execute cancel.
                yield* discardCodeModeRun(session, sessionID, call.runID, call)
                return yield* failCodeModeCall(sessionID, call)
              }
              resumable.push(
                makeResumable({
                  session,
                  sessionID,
                  background: {
                    id: call.runID,
                    notificationID: SessionMessage.ID.create(),
                    recovery: { kind: "codemode", sessionID, jobID: call.runID },
                    status: "running",
                  },
                  call,
                  resumed,
                }),
              )
            }),
          { discard: true },
        )
        return resumable
      })

      // The Shell of a session's Location; its tool runner adopts the commands an earlier service left running.
      const shellOf = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
        const session = yield* store.get(sessionID)
        if (!session) return undefined
        return yield* Effect.serviceOption(Shell.Service).pipe(
          instances.provide(session),
          Effect.map(Option.getOrUndefined),
          // The session's directory is gone or can't be opened: its commands are reported like any lost background work.
          Effect.catchTags({
            "FileSystem.DirectoryNotFoundError": () => Effect.succeed(undefined),
            "Location.UnavailableError": () => Effect.succeed(undefined),
          }),
        )
      })

      // The commands an earlier service left running are listed once its tool runners were reached.
      const commandsOf = (shell: Shell.Interface, sessionID: SessionSchema.ID) =>
        runner.runners.pipe(
          Effect.andThen(shell.list()),
          Effect.map((commands) => commands.filter((info) => info.metadata.sessionID === sessionID)),
        )

      // Running commands a Code Mode script started record the execute call as `metadata.callID`. When that call will
      // not resume — its session is a dead worker, this boot refused its job, or its part is no longer running — nobody
      // waits on the command: stop it. A running part whose job may still resume keeps
      // it, and a plain shell call records its own ID rather than an execute call's, so it is left to shell recovery.
      const settleCodeModeShells = Effect.fnUntraced(function* (input: {
        readonly sessionID: SessionSchema.ID
        /** The session is a dead worker: none of its calls can resume. */
        readonly dead?: boolean
        /**
         * Execute call IDs whose script job may still resume and wait on the commands it started. Only that call's
         * shells are spared; a shell another call started is settled as before.
         */
        readonly protected?: ReadonlySet<string>
        /**
         * Execute call IDs whose job this boot could not resume. Their part may still read as running, but nothing
         * will wait on it again, so its shells are stopped instead of spared.
         */
        readonly settled?: ReadonlySet<string>
      }) {
        if (!(yield* fullCodemode(input.sessionID))) return
        const shell = yield* shellOf(input.sessionID)
        if (!shell) return
        const running = (yield* commandsOf(shell, input.sessionID)).flatMap((info) =>
          Schema.is(Schema.String)(info.metadata.callID) ? [{ id: info.id, callID: info.metadata.callID }] : [],
        )
        if (running.length === 0) return
        const parts = yield* db
          .select({ callID: SessionPartTable.call_id, data: SessionPartTable.data })
          .from(SessionPartTable)
          .where(
            and(
              eq(SessionPartTable.session_id, input.sessionID),
              eq(SessionPartTable.type, "tool"),
              inArray(
                SessionPartTable.call_id,
                running.map((item) => item.callID),
              ),
            ),
          )
          .all()
          .pipe(Effect.orDie)
        const calls = new Map(
          parts.flatMap((row) =>
            row.callID !== null && row.data.type === "tool" && row.data.name === "execute"
              ? [[row.callID, row.data.state.status] as const]
              : [],
          ),
        )
        yield* Effect.forEach(
          running,
          (item) => {
            const status = calls.get(item.callID)
            // A script job that may resume still waits on the command, so its call's shells stay.
            if (input.dead !== true && input.protected?.has(item.callID) === true) return Effect.void
            // A plain shell call records its own ID here, and no execute part has that ID, so a direct call is
            // skipped and shell recovery reattaches or settles it. A Code Mode command whose execute part is missing
            // (dropped or compacted away) is skipped for the same reason: without that part the sweep cannot tell it
            // apart from a plain shell call.
            if (status === undefined) return Effect.void
            // A running part may still be resumed and wait on the command, unless this boot has already refused
            // its job. A dead worker never resumes.
            if (!input.dead && status === "running" && input.settled?.has(item.callID) !== true) return Effect.void
            return shell.stop(item.id).pipe(Effect.ignore)
          },
          { discard: true },
        )
      })

      // A background shell job the previous service left running is watched again if the tool runner still knows its
      // command (running, or finished during the restart); otherwise it is reported as lost.
      const recoverShellJob = Effect.fnUntraced(function* (
        background: Job.Background,
        recovery: Extract<Job.Recovery, { kind: "shell" }>,
        notices: Notices,
      ) {
        const shell = background.status === "running" ? yield* shellOf(recovery.sessionID) : undefined
        const info =
          shell && Schema.is(ID)(recovery.shellID)
            ? yield* shell.get(recovery.shellID).pipe(Effect.option)
            : Option.none()
        if (!shell || Option.isNone(info)) return void notices.lost.push({ background, recovery })
        yield* ShellTool.reattach({
          shell,
          continuity,
          scope,
          jobs,
          sessions: notices,
          sessionID: recovery.sessionID,
          info: info.value,
          notificationID: background.notificationID,
          overran: recovery.overran === true,
        })
      })

      // Ends the work a dead worker left: its saved execute runs and its running commands. Runs after recovery, so a script
      // this boot took over has already protected the work it still owns.
      const cleanupDeadWorker = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
        const messages = yield* SessionHistory.incompleteAssistants(db, sessionID).pipe(
          Effect.orElseSucceed(() => [] as ReadonlyArray<SessionMessage.Info>),
        )
        const session = yield* store.get(sessionID)
        // A call whose script this boot cannot resume is discarded through the execute cancel, which stops the work
        // its calls had running, and its part fails without a notice: the session stays asleep.
        for (const call of codeModeCalls(messages).filter((call) => call.running)) {
          yield* discardCodeModeRun(session, sessionID, call.runID, call)
          yield* failCodeModeCall(sessionID, call)
        }
        const shell = yield* shellOf(sessionID)
        if (shell)
          yield* Effect.forEach(
            yield* commandsOf(shell, sessionID),
            (info) => shell.stop(info.id).pipe(Effect.ignore),
            { discard: true },
          )
      })

      const deliverSubagentSafe = Effect.fnUntraced(function* (
        notices: Notices,
        notificationID: Job.Background["notificationID"],
        recovery: Extract<Job.Recovery, { kind: "subagent" }>,
        result: Pick<Job.Background, "status" | "output" | "error">,
      ) {
        // openforge: nothing of the parent's runs again yet, so what it waits to hear wakes it (`SubagentReport`), unless
        // the person stopped it.
        const owed = recovery.silent === true && recovery.owed === true
        const parent = owed ? yield* store.get(recovery.parentSessionID) : undefined
        yield* SubagentCompletion.deliver(notices, jobs, {
          ...result,
          recovery,
          notificationID,
          owed,
          lone: parent !== undefined && !parent.revert && parent.outcome !== "interrupted",
        }).pipe(
          // A deleted parent owes nothing to the report; clear its row.
          Effect.catchTag("Session.NotFoundError", () => jobs.completeBackground(notificationID)),
          // Retain the outbox row for the next boot: the notification ID is
          // already owned by another item, so deleting it would lose the report.
          Effect.catchTag("Session.SyntheticConflictError", (error) =>
            Effect.logWarning("Failed to admit recovered subagent notification due to ID conflict", {
              notificationID,
              parentSessionID: recovery.parentSessionID,
              childSessionID: recovery.childSessionID,
              error,
            }),
          ),
          // One bad row must never abort the sweep for other Sessions. A deleted parent
          // is acknowledged; any other failure keeps the row for the next boot.
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : store.get(recovery.parentSessionID).pipe(
                  Effect.flatMap((parent) =>
                    parent === undefined
                      ? jobs.completeBackground(notificationID)
                      : Effect.logWarning("Unexpected failure delivering recovered subagent notification", {
                          notificationID,
                          parentSessionID: recovery.parentSessionID,
                          childSessionID: recovery.childSessionID,
                          cause,
                        }),
                  ),
                ),
          ),
        )
      })

      const recoverSubagent = Effect.fnUntraced(function* (
        background: Job.Background,
        recovery: Extract<Job.Recovery, { kind: "subagent" }>,
        notices: Notices,
        rested: boolean,
      ): Effect.fn.Return<boolean> {
        const child = yield* store.get(recovery.childSessionID)
        if (!child || child.parentID !== recovery.parentSessionID || !(yield* store.get(recovery.parentSessionID))) {
          yield* jobs.completeBackground(background.notificationID)
          return false
        }

        if (background.status !== "running") {
          // Replay the settled report using the work captured with it.
          yield* deliverSubagentSafe(notices, background.notificationID, recovery, background)
          return false
        }

        if (yield* execution.isActive(recovery.childSessionID)) return false
        // prepareResume publishes Execution.Failed directly on the bus outside the
        // coordinator, so the settle hook never reports an exhausted child.
        if (!(yield* prepareResume(recovery.childSessionID, rested))) {
          yield* deliverSubagentSafe(notices, background.notificationID, recovery, {
            status: "error",
            error: RESUME_EXHAUSTED.message,
          })
          return false
        }
        // Defer the start until every suspended session has counted its attempt; a fast
        // resumed child settling in Phase 1 would wake its parent past that budget.
        return true
      })

      type ResumableSubagent = {
        readonly background: Job.Background
        readonly recovery: Extract<Job.Recovery, { kind: "subagent" }>
      }

      return Service.of({
        resumeSuspendedSessions: Effect.gen(function* () {
          if (Option.isSome(phones)) yield* phones.value.clearLeft
          const rested = yield* continuity.rested
          const active = yield* execution.active
          const allPending = yield* jobs.pendingBackground
          // Dead Code Mode workers (closed or orphaned unclosed workers with no surviving script) and their
          // descendants: drop their orphaned jobs, stop any daemon shells they left running, release their claims,
          // and persist `closed: true` on orphaned workers.
          const orphanedWorkers = new Map<SessionSchema.ID, SessionSchema.Info>()
          const deadWorkerCache = new Map<SessionSchema.ID, boolean>()
          const isDeadWorkerTree = Effect.fnUntraced(function* (
            sessionID: SessionSchema.ID,
          ): Effect.fn.Return<boolean> {
            const path: Array<SessionSchema.ID> = []
            const seen = new Set<SessionSchema.ID>()
            let current: SessionSchema.ID | undefined = sessionID
            let dead = false
            while (current !== undefined) {
              const cached = deadWorkerCache.get(current)
              if (cached !== undefined) {
                dead = cached
                break
              }
              if (seen.has(current)) break
              seen.add(current)
              path.push(current)
              const session: SessionSchema.Info | undefined = yield* store.get(current)
              if (!session) break
              const marker = CodeModeAgents.sessionMarker(session.id, session.metadata)
              if (marker !== undefined) {
                if (marker.closed === true) {
                  dead = true
                  break
                }
                if (!active.has(session.id) && !CodeModeAgents.isOpenWorker(session.id)) {
                  orphanedWorkers.set(session.id, session)
                  dead = true
                  break
                }
              }
              current = session.parentID
            }
            for (const id of path) deadWorkerCache.set(id, dead)
            return dead
          })
          // Classify before recovering and clean up only afterwards: recovery takes over the Code Mode scripts it can,
          // and what it could not resume is what the dead-worker sweep settles.
          const pending: Job.Background[] = []
          const deadPending: Job.Background[] = []
          for (const background of allPending) {
            const recovery = background.recovery
            const owner = recovery.kind === "subagent" ? recovery.parentSessionID : recovery.sessionID
            const dead =
              (yield* isDeadWorkerTree(owner)) ||
              (recovery.kind === "subagent" && (yield* isDeadWorkerTree(recovery.childSessionID)))
            if (dead) deadPending.push(background)
            else pending.push(background)
          }
          // Suspended sessions a dead worker owns: none of their calls can resume, so Code Mode recovery skips them
          // and the sweep below cleans them.
          const deadSessions = new Map<SessionSchema.ID, SessionSchema.Info>()
          for (const sessionID of yield* store.listSuspended()) {
            if (active.has(sessionID) || !(yield* isDeadWorkerTree(sessionID))) continue
            const session = yield* store.get(sessionID)
            if (session) deadSessions.set(sessionID, session)
          }
          const children = new Set(
            pending.flatMap((background) =>
              background.status === "running" && background.recovery.kind === "subagent"
                ? [background.recovery.childSessionID]
                : [],
            ),
          )
          yield* store.releaseOrphanedChildClaims()
          // Job.cancel persists the cancellation before interrupting the execution. A crash
          // in between leaves its claim behind. Settlement writes an error to the
          // outbox atomically with release; such an older report can coexist with a new claim.
          for (const { status, recovery, error } of pending) {
            if (status !== "cancelled" || recovery.kind !== "subagent" || error !== undefined) continue
            if (!active.has(recovery.childSessionID) && !children.has(recovery.childSessionID)) {
              yield* store.release(recovery.childSessionID)
            }
          }
          // Early notices wait for recovery's accounting, including Sessions that exhaust their budget. Dead workers
          // are left out: their calls are cleaned below, never resumed.
          const suspended = new Set(
            [...(yield* store.listSuspended()), ...children].filter(
              (sessionID) => !active.has(sessionID) && !deadSessions.has(sessionID),
            ),
          )
          const state = { defer: true }
          const wakes = new Set<SessionSchema.ID>()
          // openforge: a stop between the wake for a note and the turn that reads it left the note alone.
          const wakeable = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
            if (suspended.has(sessionID)) return false
            const session = yield* store.get(sessionID)
            return !!session && !session.revert && !session.time.archived && session.outcome !== "interrupted"
          })
          // Upstream marks a delivered report's wake on the note itself, retired by the terminal of the turn it starts.
          const marked = yield* db
            .selectDistinct({ sessionID: SessionInboxTable.session_id })
            .from(SessionInboxTable)
            .where(eq(SessionInboxTable.wake_on_restart, true))
            .all()
            .pipe(Effect.orDie)
          for (const { sessionID } of marked) if (yield* wakeable(sessionID)) wakes.add(sessionID)
          for (const sessionID of yield* SubagentOwed.woken(db)) if (yield* wakeable(sessionID)) wakes.add(sessionID)
          yield* Effect.addFinalizer(() =>
            Effect.gen(function* () {
              state.defer = false
              yield* Effect.forEach(wakes, (sessionID) => Effect.ignoreCause(wake(sessionID)), { discard: true })
              suspended.clear()
            }),
          )
          // Hold notice wakes until every suspended session has counted its attempt, so a woken
          // child cannot settle mid-sweep and wake its parent past that budget.
          const notices: Notices = {
            synthetic: (input) =>
              sessions.synthetic({ ...input, resume: false }).pipe(
                Effect.tap(() => {
                  // openforge: a silent note waits for its chat's next request (`SubagentReply.idle`).
                  if (input.resume === false || suspended.has(input.sessionID)) return Effect.void
                  if (!state.defer) return wake(input.sessionID)
                  wakes.add(input.sessionID)
                  return Effect.void
                }),
                Effect.uninterruptible,
              ),
            lost: [],
          }
          const recoverable = Effect.fnUntraced(function* (background: Job.Background) {
            return (yield* jobs.get(background.id))?.status !== "running"
          })
          const pendingIDs = new Set(pending.map((item) => item.id))
          const protectedCodeModeCalls = new Map<SessionSchema.ID, Set<string>>()
          /** Execute calls whose job this boot refused, so the shell sweep stops the commands they started. */
          const settledCodeModeCalls = new Set<string>()
          const resumableScripts: ResumableCodeModeScript[] = []
          /** The runs this process still executes, whether resumed by this sweep or already running before it. */
          const liveCodeModeJobs = new Set<string>()
          // The exact runs this boot takes over, and the session each belongs to.
          const resumedRunSessions = new Map<string, SessionSchema.ID>()

          // A resumed script still waits on the commands its call started. Its part is completed now, so the shell
          // sweep can no longer tell from the part alone that the script is live.
          const collectScript = (script: ResumableCodeModeScript) => {
            resumedRunSessions.set(script.background.id, script.sessionID)
            liveCodeModeJobs.add(script.background.id)
            resumableScripts.push(script)
            protectCodeModeCall(protectedCodeModeCalls, script.sessionID, script.callID)
          }
          const recoverCodeModeJobs = (backgrounds: Iterable<Job.Background>) =>
            Effect.forEach(
              backgrounds,
              Effect.fnUntraced(function* (background) {
                const recovery = background.recovery
                if (recovery.kind !== "codemode") return
                if (!(yield* recoverable(background))) {
                  // This process already runs the job, so its watcher owns the notice, but the script still waits on
                  // the commands its call started. Its part is completed, so protect those shells by the call's ID.
                  liveCodeModeJobs.add(background.id)
                  const call = yield* codeModeCallForRun(recovery.sessionID, background.id)
                  if (call !== undefined) protectCodeModeCall(protectedCodeModeCalls, recovery.sessionID, call.callID)
                  return
                }
                const script = yield* recoverCodeModeJob(background, recovery, settledCodeModeCalls, notices)
                if (script !== undefined) collectScript(script)
              }),
              { discard: true },
            )
          const recoverCodeModeSession = (sessionIDs: Iterable<SessionSchema.ID>) =>
            Effect.forEach(
              sessionIDs,
              (sessionID) =>
                recoverCodeModeCalls(sessionID, pendingIDs).pipe(
                  Effect.tap((scripts) => Effect.sync(() => scripts.forEach(collectScript))),
                  Effect.catch((error) =>
                    Effect.logWarning("failed to resume a Code Mode script", { sessionID, error }),
                  ),
                ),
              { discard: true },
            )

          // Code Mode resume runs before the dead-worker and shell sweeps: a script this boot takes over still owns
          // the calls and commands it started, while one that cannot resume is reported and discarded here. Collect
          // each script it will run instead of starting it yet: an agent() child is classified and cleaned up before
          // the resumed script can wait on it again.
          yield* recoverCodeModeJobs(pending)
          // A foreground execute leaves no job row, so its running call is recovered from its snapshot. A handoff can
          // also settle the job before its row is written, leaving only that call and the saved data.
          yield* recoverCodeModeSession(suspended)

          // A durable agent() child has nobody else to run it: only the wait of the exact run that started it
          // reconnects to it. Keep such a child's claim and marker so that wait can resume it, while an agent.start()
          // worker, and a child whose own run did not resume, stays dead.
          const keptAgentChild = (session: SessionSchema.Info) => {
            const marker = CodeModeAgents.sessionMarker(session.id, session.metadata)
            return (
              marker?.kind === "agent" &&
              marker.runID !== undefined &&
              marker.closed !== true &&
              session.parentID !== undefined &&
              resumedRunSessions.get(marker.runID) === session.parentID
            )
          }

          // A kept child was classified dead only because no surviving run was known to wait on it yet. Recover it
          // as an ordinary suspended session before any resumed parent waits on it: its own scripts, saved calls and
          // pending jobs, or the turn would settle them as interrupted. Round by round, because a child's resumed
          // script can keep its own agent() children too.
          while (true) {
            const candidate = new Map([...deadSessions, ...orphanedWorkers])
            const adopted = [...candidate.values()].filter(keptAgentChild)
            if (adopted.length === 0) break
            const adoptedIDs = new Set(adopted.map((session) => session.id))
            for (const session of adopted) {
              // No longer a dead worker: it resumes as a living session and the later sweep leaves it alone.
              deadSessions.delete(session.id)
              orphanedWorkers.delete(session.id)
              suspended.add(session.id)
            }
            yield* recoverCodeModeSession(adoptedIDs)
            const moved: Job.Background[] = []
            for (let index = deadPending.length - 1; index >= 0; index--) {
              const background = deadPending[index]!
              const recovery = background.recovery
              const owner = recovery.kind === "subagent" ? recovery.parentSessionID : recovery.sessionID
              if (!adoptedIDs.has(owner)) continue
              deadPending.splice(index, 1)
              pending.push(background)
              pendingIDs.add(background.id)
              moved.push(background)
            }
            yield* recoverCodeModeJobs(moved)
          }
          // Dead-worker and shell cleanup now that recovery has taken over what it could. A dead worker is never told
          // its script was interrupted: the notice would wake it for a turn nobody waits on, so only its part is
          // settled, which the next boot cannot report again.
          for (const background of deadPending) {
            const recovery = background.recovery
            if (recovery.kind === "codemode") {
              // The worker's script job names the run its saved call left behind, even when the call's part was
              // already settled at shutdown. Discard it through the execute cancel like a dead session's saved calls.
              const session = yield* store.get(recovery.sessionID)
              const call = yield* codeModeCallForRun(recovery.sessionID, background.id)
              yield* discardCodeModeRun(session, recovery.sessionID, background.id, call)
              if (session && call?.running) yield* failCodeModeCall(recovery.sessionID, call)
            }
            if (recovery.kind === "shell" && background.status === "running") {
              const shell = yield* shellOf(recovery.sessionID)
              if (shell && Schema.is(ID)(recovery.shellID)) yield* shell.stop(recovery.shellID).pipe(Effect.ignore)
            }
            if (recovery.kind === "subagent" && !active.has(recovery.childSessionID)) {
              yield* store.release(recovery.childSessionID)
            }
            yield* jobs.completeBackground(background.notificationID)
          }
          // An adopted child was removed from both maps, so what remains is what no resumed script waits on. Only a
          // dead session releases its claim, and only an orphaned worker gets the closed marker: a non-worker
          // descendant of a dead worker tree must not be stamped as one, and an idle worker has no claim to release.
          for (const session of new Map([...deadSessions, ...orphanedWorkers]).values()) {
            yield* cleanupDeadWorker(session.id)
            if (deadSessions.has(session.id)) yield* store.release(session.id)
            if (orphanedWorkers.has(session.id))
              yield* sessions
                .setMetadata({
                  sessionID: session.id,
                  metadata: CodeModeAgents.closedMetadata(session.id, session.metadata),
                })
                .pipe(Effect.catchTag("Session.NotFoundError", () => Effect.void))
          }
          // Shell and tool outcomes first, and only then recovered children. A foreground shell call a stop cut off
          // waits for its command again when its turn resumes (SessionContinuity).
          yield* Effect.forEach(
            pending,
            Effect.fnUntraced(function* (background) {
              const recovery = background.recovery
              if (recovery.kind === "subagent" || recovery.kind === "codemode") return
              if (!(yield* recoverable(background))) return
              if (recovery.kind === "shell") return yield* recoverShellJob(background, recovery, notices)
              if (recovery.kind === "video") return yield* recoverVideoJob(background, recovery, notices)
              notices.lost.push({ background, recovery })
            }),
            { discard: true },
          )
          // `!` commands a stop left running.
          yield* sessions.recoverShells()
          // Sessions whose script job did not resume but which may still own retained Code Mode shells.
          const settledCodeModeSessions = new Set(
            pending.flatMap((background) =>
              background.recovery.kind === "codemode" && !liveCodeModeJobs.has(background.id)
                ? [background.recovery.sessionID]
                : [],
            ),
          )
          // A session that is not suspended can still own retained Code Mode shells after its script job ended. A
          // session can also have both a settled job and a resumable one; only the resumable call's shells are spared.
          // Code Mode recovery ran first: a call it took over is protected now, and the shell sweep must see the final
          // status recovery left on its part.
          yield* Effect.forEach(
            new Set([...suspended, ...settledCodeModeSessions]),
            (sessionID) =>
              Effect.suspend(() =>
                settleCodeModeShells({
                  sessionID,
                  protected: protectedCodeModeCalls.get(sessionID),
                  settled: settledCodeModeCalls,
                }),
              ).pipe(
                Effect.catch((error) =>
                  Effect.logWarning("failed to settle orphaned Code Mode shells", { sessionID, error }),
                ),
              ),
            { discard: true },
          )
          // Every script and child is classified and every shell is settled: a resumed script may now wait on its
          // agent() children. Start the deepest children first (recovery appends them after the parent that kept them),
          // so a kept child's call is settled before its parent's wait resumes that child.
          yield* Effect.forEach(
            [...resumableScripts].reverse(),
            (script) =>
              CodeModeJob.resume({
                jobs,
                notices,
                output: script.output,
                scope,
                background: script.background,
                sessionID: script.sessionID,
                worker: script.worker,
                closed: script.closed,
                execute: script.execute,
                started: script.started,
                repl,
              }),
            { discard: true },
          )
          const resumable: ResumableSubagent[] = []
          yield* Effect.forEach(
            pending,
            Effect.fnUntraced(function* (background) {
              const recovery = background.recovery
              if (recovery.kind !== "subagent" || !(yield* recoverable(background))) return
              if (yield* recoverSubagent(background, recovery, notices, rested))
                resumable.push({ background, recovery })
            }),
            { discard: true },
          )

          // A directly driven child can also settle and wake its parent. Account for every
          // claimed execution before starting any of them, leaving running jobs to SubagentJob.
          const resumed = yield* execution.active
          const direct = yield* Effect.filter(
            (yield* store.listSuspended()).filter((sessionID) => !resumed.has(sessionID) && !children.has(sessionID)),
            Effect.fnUntraced(function* (sessionID) {
              // A Code Mode child is never resumed by this loop. An agent.start() worker has nobody awaiting it after
              // a restart, and a durable agent() child is resumed by the wait of the script whose run this boot took
              // over. That wait needs the child's claim and marker, so release only a child without a resumed script.
              const session = yield* store.get(sessionID)
              if (
                session &&
                CodeModeAgents.sessionMarker(session.id, session.metadata) !== undefined &&
                !CodeModeAgents.isOpenWorker(session.id)
              ) {
                suspended.delete(sessionID)
                if (!keptAgentChild(session)) yield* store.release(sessionID)
                return false
              }
              return yield* prepareResume(sessionID, rested)
            }),
          )
          // openforge: only now is it known which chats go on: one whose restart budget is used up doesn't.
          const goesOn = new Set([...active, ...direct, ...resumable.map((item) => item.recovery.childSessionID)])
          const lost = RestartLost.make({ store, bus, jobs, goesOn, wakes, wakeable })
          yield* Effect.forEach(notices.lost, (item) => recoverToolJob(item.background, item.recovery, lost), {
            discard: true,
          })
          yield* lost.deliver
          yield* Effect.forEach(
            direct,
            Effect.fnUntraced(function* (sessionID) {
              suspended.delete(sessionID)
              yield* execution.resume(sessionID, { continued: true }).pipe(Effect.ignore, Effect.forkIn(scope))
            }),
            { concurrency: "unbounded", discard: true },
          )

          // Start children only now: their settlement reports wake parents, so the parent's
          // restart budget must already be charged. SessionExecution's settle hook owns the
          // report, so no jobs.wait observer is needed.
          yield* Effect.forEach(
            resumable,
            Effect.fnUntraced(function* ({ background, recovery }) {
              yield* SubagentJob.start(jobs, execution, recovery, {
                notificationID: background.notificationID,
                continued: true,
              })
              suspended.delete(recovery.childSessionID)
            }),
            { discard: true },
          )
          // Questions left open for the person, shown again; one answered meanwhile reaches its chat now, its attempt
          // already counted.
          if (Option.isSome(openQuestions)) yield* openQuestions.value.restore
          if (rested) yield* continuity.settleRested
        }).pipe(Effect.scoped),
      })
    }),
  )

export const node = makeGlobalNode({
  service: Service,
  layer: layer(),
  deps: [
    SessionStore.node,
    SessionExecution.node,
    Database.node,
    Bus.node,
    Job.node,
    Session.node,
    Instance.node,
    CodeModeRepl.node,
    CodeModeSnapshotFile.node,
    ShellRunner.node,
    SessionContinuity.node,
    SessionOpenQuestions.node,
    PushSender.node,
  ],
})
