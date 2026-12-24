export * as SessionExecution from "./execution.js"

import { Cause, Context, Effect, Exit, Layer, Option } from "effect"
import { Bus } from "../bus.js"
import { StoredCommit } from "../event/stored-commit.js"
import { SessionStoreCommits } from "./store-commits.js"
import { SessionContinuity } from "../continuity.js"
import { SubagentEnded } from "./subagent-ended.js"
import { CodeModeJob } from "../codemode/job.js"
import { Database } from "../database/database.js"
import { Job } from "../job.js"
import { Instance } from "../instance/service.js"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { SessionEvent } from "./event.js"
import { SessionArrivals } from "./arrivals.js"
import { SessionInbox } from "./inbox.js"
import { SubagentReport } from "./execution/subagent-report.js"
import { SubagentOwed } from "./execution/subagent-owed.js"
import { SubagentProject } from "./execution/subagent-project.js"
import { SessionRunCoordinator } from "./run-coordinator.js"
import { SessionRunner } from "./runner/index.js"
import { SessionSchema } from "./schema.js"
import { SessionStore } from "./store.js"
import { SessionSynthetic } from "./synthetic.js"
import { toSessionError } from "./to-session-error.js"

export interface Interface {
  /** Snapshots active execution owned by this process. */
  readonly active: Effect.Effect<ReadonlySet<SessionSchema.ID>>
  /** Checks process-local ownership, including interruption cleanup and terminal settlement. */
  readonly isActive: (sessionID: SessionSchema.ID) => Effect.Effect<boolean>
  /**
   * Starts execution while idle or joins the active execution. `continued` picks up a turn a
   * restart interrupted, so queued prompts keep waiting until that turn ends.
   */
  readonly resume: (
    sessionID: SessionSchema.ID,
    options?: { readonly continued?: boolean },
  ) => Effect.Effect<void, SessionRunner.RunError>
  /** Registers newly recorded work. Repeated wakeups may coalesce. */
  readonly wake: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  /**
   * Interrupt active work owned by this process. Idle interruption is a no-op. Resolves once
   * the interruption is accepted; cleanup settles asynchronously in the execution fiber.
   * Returns whether an active execution was interrupted. Compose with `awaitIdle` when
   * settlement matters.
   */
  readonly interrupt: (
    sessionID: SessionSchema.ID,
    options?: {
      readonly resume?: boolean
      /** openforge: the chat's parent, or a chat above it, stops it: its report doesn't reach the parent. */
      readonly parent?: boolean
    },
  ) => Effect.Effect<boolean>
  /** Resolves once this process owns no active execution for the Session. Returns immediately when idle and never starts work. */
  readonly awaitIdle: (sessionID: SessionSchema.ID) => Effect.Effect<void>
}

/** Routes execution from a Session ID to its selected instance's runner. */
export class Service extends Context.Service<Service, Interface>()("@opencode/SessionExecution") {}

type InterruptReason = "user" | "shutdown"

const ALL = Number.MAX_SAFE_INTEGER

export function terminal(exit: Exit.Exit<void, SessionRunner.RunError>, reason?: InterruptReason) {
  if (Exit.isSuccess(exit)) return { type: "succeeded" as const }
  if (Cause.hasInterrupts(exit.cause)) return { type: "interrupted" as const, reason: reason ?? "shutdown" }
  return { type: "failed" as const, error: toSessionError(Cause.squash(exit.cause)) }
}

/**
 * A terminal's commit outside a drain: it releases the claim, retires every wake that waits and drops the records a
 * restart would have continued from.
 */
export const release =
  (store: SessionStore.Interface, continuity: SessionContinuity.Interface) => (sessionID: SessionSchema.ID) => ({
    // openforge (task evak8bv5tsq2): store-only steps, which an event's thread runs too.
    commit: StoredCommit.make([SessionStoreCommits.release(sessionID, ALL), SessionStoreCommits.clear(sessionID)], () =>
      store.release(sessionID, ALL).pipe(Effect.andThen(continuity.clear(sessionID))),
    ),
  })

/** Process-local execution: drains run in this process using the selected instance. */
export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const store = yield* SessionStore.Service
    const instances = yield* Instance.Service
    const bus = yield* Bus.Service
    const jobs = yield* Job.Service
    const inbox = yield* SessionInbox.Service
    const scope = yield* Effect.scope
    const db = (yield* Database.Service).db
    const continuity = yield* SessionContinuity.Service
    // openforge: optional, so a host without it keeps a script's wait until the script ends or its limit comes.
    const arrivals = Option.getOrUndefined(yield* Effect.serviceOption(SessionArrivals.Service))
    // openforge: optional, so a host without it reports a child's answer as it is.
    const subagentEnded = yield* Effect.serviceOption(SubagentEnded.Service)
    // openforge: optional, so a host without it takes every chat as in a project (`SubagentReport.Deps.inProject`).
    const project = yield* Effect.serviceOption(SubagentProject.Service)
    const reportLifecycle = <A>(sessionID: SessionSchema.ID, effect: Effect.Effect<A>) =>
      effect.pipe(
        Effect.tapCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : Effect.logError("Failed to publish Session execution lifecycle", cause).pipe(
                Effect.annotateLogs({ sessionID }),
              ),
        ),
        Effect.asVoid,
      )
    // Write-ahead claim: starting records the durable intent that a turn is in flight, in the same
    // transaction as the started event. Terminals release it — except shutdown interruption, which
    // preserves the claim so the next server start resumes the turn. A claim that survives with no
    // terminal is the signature of a process that died without teardown (crash, SIGKILL, eviction);
    // recovery is a property of the database, never of a shutdown hook that may not run.
    const claimOnCommit = (sessionID: SessionSchema.ID) => ({
      commit: StoredCommit.make([SessionStoreCommits.claim(sessionID)], () => store.claim(sessionID)),
    })
    // The report coordinator is built first so the run coordinator's hooks can use it, while its
    // wake and draining dependencies bind late to the coordinator the hooks belong to.
    const holder: {
      coordinator?: SessionRunCoordinator.Coordinator<SessionSchema.ID, SessionRunner.RunError, InterruptReason>
    } = {}
    const wake = (sessionID: SessionSchema.ID) =>
      Effect.suspend(() => (holder.coordinator ? holder.coordinator.wake(sessionID) : Effect.void))
    const background = CodeModeJob.make(jobs, SessionSynthetic.make(store, inbox, wake), scope, arrivals)
    const draining = Effect.suspend<ReadonlySet<SessionSchema.ID>, never, never>(() =>
      holder.coordinator ? holder.coordinator.draining : Effect.succeed(new Set<SessionSchema.ID>()),
    )
    // openforge: the chats whose parent, or a chat above it, stops them now.
    const stops = new Set<SessionSchema.ID>()
    const subagentReport = SubagentReport.make({
      store,
      jobs,
      inbox,
      wake,
      draining,
      owed: SubagentOwed.make(db),
      ...(Option.isSome(subagentEnded) ? { ended: subagentEnded.value.apply } : {}),
      ...(Option.isSome(project) ? { inProject: project.value.holds, recalls: project.value.recalls } : {}),
    })
    // Why a Session's execution is being interrupted, read from the coordinator once it exists.
    let interruption: (sessionID: SessionSchema.ID) => InterruptReason | undefined = () => undefined
    // Stops a running execution as a user's stop, retiring its doorbells without resuming steering.
    const stop = (sessionID: SessionSchema.ID, reason: InterruptReason) =>
      db
        .transaction(() =>
          Effect.gen(function* () {
            if (!(yield* coordinator.isActive(sessionID)) || coordinator.interruption(sessionID)) return false
            yield* SessionInbox.retireWakes(db, sessionID)
            return yield* coordinator.interrupt(sessionID, reason)
          }),
        )
        .pipe(Effect.orDie)
    const drain = Effect.fnUntraced(function* (
      sessionID: SessionSchema.ID,
      at: SessionRunner.Position,
      promotable: SessionInbox.Promotable,
    ): Effect.fn.Return<void, SessionRunner.RunError> {
      const session = yield* store.get(sessionID)
      if (!session) return yield* Effect.die(new Error(`Session not found: ${sessionID}`))
      const result = yield* SessionRunner.Service.use((runner) =>
        runner.drain({
          sessionID,
          at,
          promotable,
          interruption: () => interruption(sessionID),
          stopReason: (reason) => stop(sessionID, reason),
        }),
      ).pipe(
        Effect.provideServiceEffect(CodeModeJob.Current, background),
        instances.provide(session),
        Effect.provideService(SessionContinuity.Current, continuity.activity(sessionID)),
        Effect.tapCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : Effect.logError("Failed to drain Session", cause).pipe(Effect.annotateLogs({ sessionID })),
        ),
      )
      return yield* SessionRunner.DrainResult.$match(result, {
        Complete: () => Effect.void,
        Moved: (result) => drain(sessionID, result.at, promotable),
        Reloaded: (result) => drain(sessionID, result.at, promotable),
      })
    })
    const coordinator = yield* SessionRunCoordinator.make<SessionSchema.ID, SessionRunner.RunError, InterruptReason>({
      started: (sessionID) =>
        reportLifecycle(
          sessionID,
          Effect.gen(function* () {
            // Bind before the started publication yields to SQLite so a cancel arriving during
            // that window still matches this generation.
            const before = yield* jobs.currentGeneration(sessionID)
            const event = yield* bus.publish(SessionEvent.Execution.Started, { sessionID }, claimOnCommit(sessionID))
            const bound = before?.running ? before : yield* jobs.currentGeneration(sessionID)
            subagentReport.started(sessionID, {
              startedSeq: event.durable.seq,
              boundGeneration: bound?.running ? bound.generation : undefined,
            })
          }),
        ),
      drain: (sessionID, force, promotable, continued) =>
        drain(sessionID, continued ? { _tag: "Continue", step: 1 } : { _tag: "Fresh", forced: force }, promotable),
      // One terminal observation per busy period, covering every coalesced drain.
      settled: (sessionID, exit, reason) =>
        reportLifecycle(
          sessionID,
          Effect.gen(function* () {
            yield* continuity.end(sessionID)
            const outcome = terminal(exit, reason)
            const stopped = stops.delete(sessionID)
            if (outcome.type === "interrupted" && outcome.reason === "shutdown") {
              subagentReport.clear(sessionID)
              // Shutdown keeps the claim and the running Job row for restart continuity.
              yield* bus.publish(SessionEvent.Execution.Interrupted, { sessionID, reason: "shutdown" })
              return
            }
            // Claim the Job generation before cancelling it so the settlement commit owns its outbox row.
            const settlement = yield* subagentReport.prepare(
              sessionID,
              outcome.type === "interrupted" && stopped ? { ...outcome, parent: true } : outcome,
            )
            if (outcome.type === "interrupted") yield* jobs.cancel(sessionID)
            yield* publishTerminal(
              bus,
              sessionID,
              outcome,
              // openforge: a terminal also drops the records a restart would have continued from.
              StoredCommit.then(
                settlement.commit,
                StoredCommit.make([SessionStoreCommits.clear(sessionID)], () => continuity.clear(sessionID)),
              ),
            )
            // Post-commit delivery is best effort: a retained outbox marker is recovered on the
            // next restart, and a delivery defect must not fail the settled hook.
            yield* settlement.deliver.pipe(
              Effect.ignoreCause({ log: "Error", message: "Subagent report delivery failed" }),
            )
          }),
        ),
    })
    // Runs before the coordinator interrupts its executions, so they can tell a stop from a user interrupt.
    yield* Effect.addFinalizer(() => continuity.stop)
    holder.coordinator = coordinator

    interruption = coordinator.interruption
    return Service.of({
      active: coordinator.active,
      isActive: coordinator.isActive,
      interrupt: (sessionID, options) =>
        Effect.gen(function* () {
          if (options?.parent) stops.add(sessionID)
          // The user stops pending doorbells along with the current execution. Serialize
          // their retirement with report acknowledgement; later notices get fresh wakes.
          const interrupted = yield* stop(sessionID, "user")
          if (!interrupted) stops.delete(sessionID)
          if (!options?.resume) return interrupted
          // Resume steering input and between-turn control work from the interrupted
          // intent. Queued next-turn prompts stay parked: a steer-scoped drain never
          // promotes them, and a control item behind a queued prompt waits its turn.
          // Interruption acknowledges before cleanup settles, so this wake usually lands
          // on the stopping execution's doorbell and starts the successor at settle.
          // Reading the inbox concurrently with the dying drain is safe: delivery consumes
          // rows inside uninterruptible publications, so a steer row is either still
          // promotable here or was fully delivered and needs no resumption.
          const next = yield* SessionInbox.boundary(db, sessionID, "control", true)
          if (next._tag === "Control" || next._tag === "Promote") yield* coordinator.wake(sessionID, "steer")
          return interrupted
        }),
      resume: coordinator.run,
      wake: coordinator.wake,
      awaitIdle: coordinator.awaitIdle,
    })
  }),
)

/** Publishes the terminal event with the settlement's atomic commit. */
function publishTerminal(
  bus: Bus.Interface,
  sessionID: SessionSchema.ID,
  outcome: ReturnType<typeof terminal>,
  commit: (seq: number) => Effect.Effect<void>,
) {
  if (outcome.type === "succeeded") return bus.publish(SessionEvent.Execution.Succeeded, { sessionID }, { commit })
  if (outcome.type === "interrupted") {
    return bus.publish(SessionEvent.Execution.Interrupted, { sessionID, reason: outcome.reason }, { commit })
  }
  return bus.publish(SessionEvent.Execution.Failed, { sessionID, error: outcome.error }, { commit })
}

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [
    SessionStore.node,
    Instance.node,
    Bus.node,
    Database.node,
    Job.node,
    SessionInbox.node,
    SessionArrivals.node,
    SessionContinuity.node,
    SubagentEnded.node,
    SubagentProject.node,
  ],
})

/** Low-level compatibility layer for callers that only need durable Session recording. */
export const noopLayer = Layer.succeed(
  Service,
  Service.of({
    active: Effect.succeed(new Set()),
    isActive: () => Effect.succeed(false),
    resume: () => Effect.void,
    wake: () => Effect.void,
    interrupt: () => Effect.succeed(false),
    awaitIdle: () => Effect.void,
  }),
)
