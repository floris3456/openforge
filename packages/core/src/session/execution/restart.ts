export * as SessionRestart from "./restart.js"

import { Cause, Context, Effect, Layer, Option, Schema } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { ID } from "@opencode/schema/shell"
import { FSUtil } from "@opencode/util/fs-util"
import { BlobStore } from "../../blob-store.js"
import { Bus } from "../../bus.js"
import { Environment } from "../../environment/index.js"
import { Instance } from "../../instance/service.js"
import { SessionContinuity } from "../../continuity.js"
import { Database } from "../../database/database.js"
import { Job } from "../../job.js"
import { PushSender } from "../../push/sender.js"
import { CodeModeAgents } from "../../codemode/agents.js"
import { CodeModeJob } from "../../codemode/job.js"
import { Session } from "../../session.js"
import { Shell } from "../../shell.js"
import { ShellTool } from "../../tool/plugin/shell.js"
import { VideoGenerateTool } from "../../tool/plugin/video-generate.js"
import { VideoGeneration } from "../../video-generation.js"
import { SessionEvent } from "../event.js"
import { SessionExecution } from "../execution.js"
import { SessionInbox } from "../inbox.js"
import { SessionSchema } from "../schema.js"
import { SessionStore } from "../store.js"
import { ImageNotice } from "../../image/notice.js"
import { ShellResult } from "../../shell/result.js"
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
          text: ImageNotice.text({ id: background.id, state, body }),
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

      // The video service keeps polling a running video itself, here or in another server, so the tool's wait, copy and
      // notice just continue. Without the session's Location it is reported as lost.
      const recoverVideoJob = Effect.fnUntraced(function* (
        background: Job.Background,
        recovery: Extract<Job.Recovery, { kind: "video" }>,
        notices: Notices,
      ) {
        if (background.status !== "running") return void notices.lost.push({ background, recovery })
        const session = yield* store.get(recovery.sessionID)
        const services = session
          ? yield* Effect.all([
              Effect.serviceOption(VideoGeneration.Service),
              Effect.serviceOption(BlobStore.Service),
              Effect.serviceOption(FSUtil.Service),
              Effect.serviceOption(Environment.Service),
            ]).pipe(
              Effect.map((found) => Option.all(found)),
              instances.provide(session),
              Effect.catchTags({
                "FileSystem.DirectoryNotFoundError": () => Effect.succeed(Option.none()),
                "Location.UnavailableError": () => Effect.succeed(Option.none()),
              }),
            )
          : Option.none()
        if (Option.isNone(services)) return void notices.lost.push({ background, recovery })
        const [videos, blobs, fs, environment] = services.value
        yield* VideoGenerateTool.track({
          jobs,
          sessions: notices,
          videos,
          blobs,
          fs,
          files: environment.files,
          scope,
          notificationID: background.notificationID,
          sessionID: recovery.sessionID,
          videoID: recovery.videoID,
          path: recovery.path,
        })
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

      const deliverSubagentSafe = Effect.fnUntraced(function* (
        notices: Notices,
        notificationID: Job.Background["notificationID"],
        recovery: Extract<Job.Recovery, { kind: "subagent" }>,
        result: Pick<Job.Background, "status" | "output" | "error">,
      ) {
        yield* SubagentCompletion.deliver(notices, jobs, {
          ...result,
          recovery,
          notificationID,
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
        claims: ReadonlySet<SessionSchema.ID>,
        rested: boolean,
      ): Effect.fn.Return<"resume" | "wake" | "join" | "leftover" | "none"> {
        const child = yield* store.get(recovery.childSessionID)
        if (!child || child.parentID !== recovery.parentSessionID || !(yield* store.get(recovery.parentSessionID))) {
          yield* jobs.completeBackground(background.notificationID)
          return "none"
        }

        if (background.status !== "running") {
          // Replay the settled report using the work captured with it.
          yield* deliverSubagentSafe(notices, background.notificationID, recovery, background)
          return "none"
        }

        // openforge (task gnw179y7pvnd): a child at work before this sweep came to it keeps its job, which that turn
        // settles. Left alone, the row stayed running after the turn and the next start ran the idle child for it.
        if (yield* execution.isActive(recovery.childSessionID)) return "join"
        // openforge: no turn of an unclaimed child was cut off. What waits for it starts one, as a wake does: an order is
        // saved first, and the stop may have come before the job claimed the child. With nothing it could take its row is
        // a leftover, and running it would ask the model with nothing to answer. A reverted child goes on below, as one
        // that was cut off.
        if (!claims.has(recovery.childSessionID) && !child.revert) {
          const waiting = yield* SessionInbox.boundary(db, recovery.childSessionID, "input", true)
          if (waiting._tag === "Promote" || waiting._tag === "Control") return "wake"
          yield* jobs.completeBackground(background.notificationID)
          return "leftover"
        }
        // prepareResume publishes Execution.Failed directly on the bus outside the
        // coordinator, so the settle hook never reports an exhausted child.
        if (!(yield* prepareResume(recovery.childSessionID, rested))) {
          yield* deliverSubagentSafe(notices, background.notificationID, recovery, {
            status: "error",
            error: RESUME_EXHAUSTED.message,
          })
          return "none"
        }
        // Defer the start until every suspended session has counted its attempt; a fast
        // resumed child settling in Phase 1 would wake its parent past that budget.
        return "resume"
      })

      type ResumableSubagent = {
        readonly background: Job.Background
        readonly recovery: Extract<Job.Recovery, { kind: "subagent" }>
        readonly how: "resume" | "wake" | "join"
      }

      return Service.of({
        resumeSuspendedSessions: Effect.gen(function* () {
          if (Option.isSome(phones)) yield* phones.value.clearLeft
          const rested = yield* continuity.rested
          const active = yield* execution.active
          const pending = yield* jobs.pendingBackground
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
          // Early notices wait for recovery's accounting, including Sessions that exhaust their budget.
          const claims = new Set(yield* store.listSuspended())
          const suspended = new Set([...claims, ...children].filter((sessionID) => !active.has(sessionID)))
          const state = { defer: true }
          const wakes = new Set<SessionSchema.ID>()
          // openforge: a stop between the wake for a note and the turn that reads it left the note alone.
          const wakeable = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
            if (suspended.has(sessionID)) return false
            const session = yield* store.get(sessionID)
            return !!session && !session.revert && !session.time.archived && session.outcome !== "interrupted"
          })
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
          // Shell and tool outcomes first, and only then recovered children. A foreground shell call a stop cut off
          // waits for its command again when its turn resumes (SessionContinuity).
          yield* Effect.forEach(
            pending,
            Effect.fnUntraced(function* (background) {
              const recovery = background.recovery
              if (recovery.kind === "subagent" || !(yield* recoverable(background))) return
              if (recovery.kind === "shell") return yield* recoverShellJob(background, recovery, notices)
              if (recovery.kind === "video") return yield* recoverVideoJob(background, recovery, notices)
              notices.lost.push({ background, recovery })
            }),
            { discard: true },
          )
          // `!` commands a stop left running.
          yield* sessions.recoverShells()
          const resumable: ResumableSubagent[] = []
          // openforge: a child has one job, so of several running rows the newest is its own.
          const newest = new Map(
            pending.flatMap((background) =>
              background.status === "running" && background.recovery.kind === "subagent"
                ? [[background.recovery.childSessionID, background.notificationID] as const]
                : [],
            ),
          )
          yield* Effect.forEach(
            pending,
            Effect.fnUntraced(function* (background) {
              const recovery = background.recovery
              if (recovery.kind !== "subagent") return
              if (background.status === "running" && newest.get(recovery.childSessionID) !== background.notificationID)
                return yield* jobs.completeBackground(background.notificationID)
              if (!(yield* recoverable(background))) {
                // openforge: a job begun since the start took this one's place, with a row of its own.
                if (
                  background.status === "running" &&
                  (yield* jobs.get(background.id))?.notificationID !== background.notificationID
                )
                  yield* jobs.completeBackground(background.notificationID)
                return
              }
              const how = yield* recoverSubagent(background, recovery, notices, claims, rested)
              if (how === "leftover") suspended.delete(recovery.childSessionID)
              if (how === "resume" || how === "wake" || how === "join") resumable.push({ background, recovery, how })
            }),
            { discard: true },
          )

          // A directly driven child can also settle and wake its parent. Account for every
          // claimed execution before starting any of them, leaving running jobs to SubagentJob.
          const resumed = yield* execution.active
          const direct = yield* Effect.filter(
            (yield* store.listSuspended()).filter((sessionID) => !resumed.has(sessionID) && !children.has(sessionID)),
            Effect.fnUntraced(function* (sessionID) {
              // Code Mode scripts do not suspend/resume yet, so an agent() child whose script died on restart has
              // nobody awaiting it; release its claim instead of reviving an orphan run.
              const session = yield* store.get(sessionID)
              if (session && CodeModeAgents.sessionMarker(session.id, session.metadata) !== undefined) {
                suspended.delete(sessionID)
                yield* store.release(sessionID)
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
            Effect.fnUntraced(function* ({ background, recovery, how }) {
              yield* SubagentJob.start(jobs, execution, recovery, {
                notificationID: background.notificationID,
                continued: how === "resume",
                rerun: how === "wake",
                joined: how === "join",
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
    SessionContinuity.node,
    SessionOpenQuestions.node,
    PushSender.node,
  ],
})
