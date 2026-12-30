export * as SessionExecution from "./execution.js"

import { Cause, Clock, Context, Effect, Exit, Layer, Option } from "effect"
import type { Event } from "@opencode/schema/event"
import { Bus } from "../bus.js"
import { StepReads } from "../database/step-reads.js"
import { StoredCommit } from "../event/stored-commit.js"
import { SessionStoreCommits } from "./store-commits.js"
import { SessionContinuity } from "../continuity.js"
import { SubagentEnded } from "./subagent-ended.js"
import { CodeModeJob } from "../codemode/job.js"
import { Database } from "../database/database.js"
import { Flag } from "../flag.js"
import { Job } from "../job.js"
import { Instance } from "../instance/service.js"
import { MachineCommand } from "../machine/command.js"
import { MachineReach } from "../machine/reach.js"
import { SessionBackground } from "./background.js"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { SessionDoorbell } from "./doorbell.js"
import { SessionEvent } from "./event.js"
import { SessionArrivals } from "./arrivals.js"
import { App } from "../app.js"
import { ConfigGlobal } from "../config/global.js"
import { SessionHistory } from "./history.js"
import { SessionInbox } from "./inbox.js"
import { PersonReplies } from "./execution/person-replies.js"
import { RestartHold } from "./execution/restart-hold.js"
import { SubagentReport } from "./execution/subagent-report.js"
import { SubagentListed } from "./execution/subagent-listed.js"
import { SubagentOwed } from "./execution/subagent-owed.js"
import { SubagentProject } from "./execution/subagent-project.js"
import { SessionProjector } from "./projector.js"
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
  /**
   * Rings the Session's doorbell for newly recorded work, then pokes it. Repeated wakeups may
   * coalesce. Callers whose admission already rang the doorbell in its own transaction poke instead.
   */
  readonly wake: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  /** Starts a drain if the Session's doorbell rings and nothing is draining it. Never rings. */
  readonly poke: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  /**
   * Interrupt active work owned by this process, silencing its doorbell even when idle. Nothing
   * revives afterwards unless `resume` finds control work to continue and rings the doorbell; once
   * rung, queued prompts drain in normal order after that work finishes. Resolves once the interruption
   * is accepted; cleanup settles asynchronously in the execution fiber. Returns whether an active
   * execution was interrupted. Compose with `awaitIdle` when settlement matters.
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
  /** Rechecks a held subagent report after blocking work settles or is cancelled. */
  readonly recheckSubagent?: (
    sessionID: SessionSchema.ID,
    options?: { readonly restart?: boolean; readonly poke?: () => boolean },
  ) => Effect.Effect<void>
  /** Clears a ringing doorbell when the inbox has nothing drainable left. */
  readonly silenceIdle?: (sessionID: SessionSchema.ID) => Effect.Effect<boolean>
  /** Rechecks every held subagent report after blocking inbox work is cancelled. */
  readonly recheckSubagentReports?: () => Effect.Effect<void>
  /** Restores held-report bookkeeping for a rehydrated unclaimed subagent row after restart. */
  readonly restoreHeldSubagent?: (sessionID: SessionSchema.ID, afterSeq?: number) => Effect.Effect<void>
  /** Stops a cancelled idle held subagent's tree and optionally delivers its cancelled report. */
  readonly cancelIdleSubagent?: (
    sessionID: SessionSchema.ID,
    stop: Effect.Effect<void>,
    options: { readonly report: boolean },
  ) => Effect.Effect<void>
}

/** Routes execution from a Session ID to its selected instance's runner. */
export class Service extends Context.Service<Service, Interface>()("@opencode/SessionExecution") {}

type InterruptReason = "user" | "shutdown"

/** Rolls back `Execution.Started` when a stop silenced the doorbell before the start could take it. */
class Silenced {
  readonly _tag = "Silenced" as const
}

export function terminal(exit: Exit.Exit<void, SessionRunner.RunError>, reason?: InterruptReason) {
  if (Exit.isSuccess(exit)) return { type: "succeeded" as const }
  if (Cause.hasInterrupts(exit.cause)) return { type: "interrupted" as const, reason: reason ?? "shutdown" }
  return { type: "failed" as const, error: toSessionError(Cause.squash(exit.cause)) }
}

/**
 * A terminal's commit outside a drain: it releases the claim, silences the doorbell and drops the records a restart
 * would have continued from.
 */
export const release = (db: Database.Interface["db"]) => (sessionID: SessionSchema.ID) => {
  // openforge (task evak8bv5tsq2): store-only steps, which an event's thread runs too.
  const steps = [
    SessionStoreCommits.release(sessionID),
    SessionStoreCommits.silence(sessionID),
    SessionStoreCommits.clear(sessionID),
  ]
  return { commit: StoredCommit.make(steps, () => StoredCommit.run(db, steps)) }
}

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
    // openforge: optional, so in a host without it a turn whose folder's machine can't be reached fails.
    const machines = Option.getOrUndefined(yield* Effect.serviceOption(MachineCommand.Service))
    const limits = yield* SubagentListed.limits
    const personReplies = yield* PersonReplies.make(db, {
      inProject: Option.isSome(project) ? project.value.holds : undefined,
    })
    const logLifecycle = <A>(sessionID: SessionSchema.ID, effect: Effect.Effect<A>) =>
      effect.pipe(
        Effect.tapCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : Effect.logError("Failed to publish Session execution lifecycle", cause).pipe(
                Effect.annotateLogs({ sessionID }),
              ),
        ),
      )
    const reportLifecycle = <A>(sessionID: SessionSchema.ID, effect: Effect.Effect<A>) =>
      logLifecycle(sessionID, effect).pipe(Effect.asVoid)
    // Write-ahead claim: starting records the durable intent that a turn is in flight, in the same
    // transaction as the started event, and moves the doorbell into it. Terminals release it —
    // except shutdown interruption, which preserves the claim so the next server start resumes the
    // turn. A claim that survives with no terminal is the signature of a process that died without
    // teardown (crash, SIGKILL, eviction); recovery is a property of the database, never of a
    // shutdown hook that may not run. An unforced start with nothing to take was silenced by a
    // stop: it rolls back and publishes nothing.
    // A start that a stop overtook (`live` is false) takes nothing: the doorbell belongs to the
    // stop, and settlement reads it for any successor.
    const claimOnCommit = (sessionID: SessionSchema.ID, force: boolean, live: () => boolean, continued: boolean) => {
      // Continuing an interrupted turn keeps any doorbell admitted after the crash so a failed
      // Continue does not strand queued work behind a parked prompt.
      if (continued)
        return { commit: StoredCommit.make([SessionStoreCommits.claim(sessionID)], () => store.claim(sessionID)) }
      return {
        commit: StoredCommit.make(
          [SessionStoreCommits.claimAndTake(sessionID, Date.now(), force)],
          () =>
            Effect.gen(function* () {
              if (!live()) {
                if (!force) return yield* Effect.fail(new Silenced())
                yield* store.claim(sessionID)
                return
              }
              const taken = yield* SessionDoorbell.claimAndTake(db, sessionID, Date.now())
              if (!force && !taken) return yield* Effect.fail(new Silenced())
              if (!taken) yield* store.claim(sessionID)
            }),
          // openforge: on the store's thread `live` is read as the event is sent, in the order of `interrupt`'s
          // transaction, and from there on the doorbell is quiet until something rings it.
          () => {
            if (!live()) return false
            SessionDoorbell.note(db, sessionID, false)
            return true
          },
        ),
      }
    }
    // Clears a ringing doorbell when the inbox has nothing for it to drain, in one transaction so an
    // admission either lands before the check (and keeps it ringing) or rings again after it.
    const silenceIdle = (sessionID: SessionSchema.ID) =>
      db
        .transaction(() =>
          Effect.gen(function* () {
            if (!(yield* SessionDoorbell.peek(db, sessionID))) return false
            const boundary = yield* SessionInbox.boundary(db, sessionID, "input", true)
            if (boundary._tag !== "Empty") return false
            yield* SessionDoorbell.silence(db, sessionID)
            return true
          }),
        )
        .pipe(Effect.orDie)
    // The report coordinator is built first so the run coordinator's hooks can use it, while its
    // poke and draining dependencies bind late to the coordinator the hooks belong to.
    const holder: {
      coordinator?: SessionRunCoordinator.Coordinator<SessionSchema.ID, SessionRunner.RunError, InterruptReason>
    } = {}
    const poke = (sessionID: SessionSchema.ID) =>
      Effect.suspend(() => (holder.coordinator ? RestartHold.heeding(db, holder.coordinator)(sessionID) : Effect.void))
    const background = CodeModeJob.make(jobs, SessionSynthetic.make(store, inbox, poke), scope, arrivals)
    // openforge: the chats whose parent, or a chat above it, stops them now.
    const stops = new Set<SessionSchema.ID>()
    const subagentReport = SubagentReport.make({
      store,
      jobs: RestartHold.counting(db, jobs),
      inbox,
      poke,
      ring: (sessionID) => SessionDoorbell.ring(db, sessionID),
      draining: Effect.suspend<ReadonlySet<SessionSchema.ID>, never, never>(() =>
        holder.coordinator ? holder.coordinator.draining : Effect.succeed(new Set<SessionSchema.ID>()),
      ),
      active: Effect.suspend<ReadonlySet<SessionSchema.ID>, never, never>(() =>
        holder.coordinator ? holder.coordinator.activeNonStopping : Effect.succeed(new Set<SessionSchema.ID>()),
      ),
      isActive: (sessionID) =>
        Effect.suspend<boolean, never, never>(() =>
          holder.coordinator ? holder.coordinator.isActive(sessionID) : Effect.succeed(false),
        ),
      awaitIdle: (sessionID) =>
        Effect.suspend<void, never, never>(() =>
          holder.coordinator ? holder.coordinator.awaitIdle(sessionID) : Effect.void,
        ),
      // SessionExecution is Global-scoped while Flag.Service is Location-scoped; resolve the predicate
      // through the Session's Location. Tests without a Flag location default to the flag off.
      subagentJoinEnabled: SubagentReport.subagentJoinEnabledFor(store, instances),
      pending: (sessionID) => SessionBackground.pendingInbox(db, store, sessionID),
      owed: SubagentOwed.make(db),
      listed: SubagentListed.make(db),
      limits,
      ...(Option.isSome(subagentEnded) ? { ended: subagentEnded.value.apply } : {}),
      ...(Option.isSome(project) ? { inProject: project.value.holds, recalls: project.value.recalls } : {}),
    })
    yield* Effect.acquireRelease(
      jobs.onSettled(() => subagentReport.recheckAll()),
      (unsubscribe) => unsubscribe,
    )
    // openforge (task e6satmz6yr7f): the starts that wait to be stored with the prompt they start for (`Bus.hold`).
    const starts = new Map<SessionSchema.ID, Effect.Effect<Event.Payload<typeof SessionEvent.Execution.Started>>>()
    // openforge: the chats whose run has made a drain already.
    const drained = new Set<SessionSchema.ID>()
    // Why a Session's execution is being interrupted, read from the coordinator once it exists.
    let interruption: (sessionID: SessionSchema.ID) => InterruptReason | undefined = () => undefined
    // Stops a running execution as a user's stop, silencing its doorbell without resuming control work.
    const stop = (sessionID: SessionSchema.ID, reason: InterruptReason) =>
      bus.flush(sessionID).pipe(
        Effect.andThen(
          db.transaction(() =>
            Effect.gen(function* () {
              yield* SessionDoorbell.silence(db, sessionID)
              return yield* coordinator.interrupt(sessionID, reason)
            }),
          ),
        ),
        Effect.orDie,
      )
    // openforge: a turn whose folder's machine is away rests until it is back, and holds up no pause. One that hadn't begun
    // is recorded, so that the next process begins it should this one stop meanwhile.
    const awaitMachine =
      (sessionID: SessionSchema.ID, at: SessionRunner.Position) =>
      (reached: Effect.Effect<void, MachineCommand.Unreachable>) =>
        Effect.gen(function* () {
          // The prompt it waits with, and its start, are stored now: the wait may outlast this process.
          yield* bus.flush(sessionID)
          if (at._tag !== "Continue" && (yield* continuity.restored(sessionID)).rest === undefined)
            yield* continuity.save(sessionID, {
              kind: "boundary",
              force: at._tag === "Fresh" && at.forced,
              ...(at._tag === "BetweenTurns" ? { stepped: true } : {}),
            })
          yield* Effect.logInfo("a turn waits for its folder's machine", { sessionID })
          yield* continuity.idle(Effect.andThen(reached, continuity.awaitOpen))
        })
    const drain = Effect.fnUntraced(function* (
      sessionID: SessionSchema.ID,
      at: SessionRunner.Position,
      entered: (items: ReadonlyArray<SessionInbox.Promotion>) => void,
      later: boolean,
    ): Effect.fn.Return<void, SessionRunner.RunError> {
      const session = yield* store.get(sessionID)
      if (!session) return yield* Effect.die(new Error(`Session not found: ${sessionID}`))
      const turn = Effect.gen(function* () {
        const subagentJoin = Option.match(yield* Effect.serviceOption(Flag.Service), {
          onNone: () => false,
          onSome: (flags) => flags.current().subagent_join.enabled,
        })
        subagentReport.setJoin(sessionID, subagentJoin)
        return yield* SessionRunner.Service.use((runner) =>
          runner.drain({
            sessionID,
            at,
            promotable: "input",
            entered,
            // openforge: a reply came before this work, in this drain or in an earlier one of the same run.
            goesOn: (at) =>
              later || at._tag === "BetweenTurns" ? subagentReport.sendAhead(sessionID) : Effect.void,
            interruption: () => interruption(sessionID),
            stopReason: (reason) => stop(sessionID, reason),
          }),
        )
      }).pipe(Effect.provideServiceEffect(CodeModeJob.Current, background))
      const result = yield* MachineReach.opening(
        machines,
        // Its own failures aren't the folder's.
        Effect.exit(turn).pipe(instances.provide(session)),
        awaitMachine(sessionID, at),
      ).pipe(
        Effect.flatten,
        Effect.provideService(SessionContinuity.Current, continuity.activity(sessionID)),
        Effect.tapCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : Effect.logError("Failed to drain Session", cause).pipe(Effect.annotateLogs({ sessionID })),
        ),
      )
      return yield* SessionRunner.DrainResult.$match(result, {
        Complete: () => Effect.void,
        Moved: (result) => drain(sessionID, result.at, entered, later),
        Reloaded: (result) => drain(sessionID, result.at, entered, later),
      })
    })
    const coordinator = yield* SessionRunCoordinator.make<SessionSchema.ID, SessionRunner.RunError, InterruptReason>({
      doorbell: {
        ring: (sessionID) => SessionDoorbell.ring(db, sessionID),
        // openforge: the store is asked only where this process doesn't know (`SessionDoorbell.note`).
        peek: (sessionID) =>
          Effect.suspend(() => {
            const ringing = SessionDoorbell.noted(db, sessionID)
            return ringing === undefined ? SessionDoorbell.peek(db, sessionID) : Effect.succeed(ringing)
          }),
        // Serialized with `interrupt`'s transaction, so a stop either precedes the take (and the
        // doorbell is the stop's) or follows it (and the taken work belongs to the stopped intent).
        take: (sessionID, live) =>
          Effect.suspend(() =>
            SessionDoorbell.noted(db, sessionID) === false
              ? Effect.succeed(false)
              : db
                  .transaction(() =>
                    Effect.suspend(() => (live() ? SessionDoorbell.take(db, sessionID) : Effect.succeed(false))),
                  )
                  .pipe(
                    Effect.orDie,
                    Effect.onError(() => Effect.sync(() => SessionDoorbell.note(db, sessionID, undefined))),
                  ),
          ),
      },
      started: (sessionID, force, live, continued) =>
        Effect.gen(function* () {
          // Bind before the started publication yields to SQLite so a cancel arriving during
          // that window still matches this generation.
          const before = yield* jobs.currentGeneration(sessionID)
          const boundGeneration = before?.running ? before.generation : undefined
          if (force || continued) yield* bus.flush(sessionID)
          else {
            const held = yield* bus.hold(
              SessionEvent.Execution.Started,
              { sessionID },
              {
                ...claimOnCommit(sessionID, force, live, continued),
                joining: true,
                told: (event) => subagentReport.started(sessionID, { startedSeq: event.durable.seq, boundGeneration }),
              },
            )
            if (held) {
              starts.set(sessionID, held.stored)
              return true
            }
          }
          const event = yield* bus
            .publish(SessionEvent.Execution.Started, { sessionID }, claimOnCommit(sessionID, force, live, continued))
            .pipe(
              Effect.catchTag("Silenced", () => Effect.succeed(undefined)),
              // What a start took that wasn't written rings still.
              Effect.onError(() => Effect.sync(() => SessionDoorbell.note(db, sessionID, undefined))),
            )
          if (event === undefined) return "silenced" as const
          const bound = before?.running ? before : yield* jobs.currentGeneration(sessionID)
          subagentReport.started(sessionID, {
            // openforge (task wxwqxz7xy7k9): a turn taken up again began where the last one ended. Its answer may be
            // stored already, before this start.
            startedSeq: continued ? yield* SessionHistory.lastTurnEnd(db, sessionID) : event.durable.seq,
            boundGeneration: bound?.running ? bound.generation : undefined,
          })
          return true
        }).pipe(
          (effect) => logLifecycle(sessionID, effect),
          (start) => StepReads.ended(sessionID).pipe(Effect.andThen(StepReads.during(sessionID, start))),
        ),
      drain: (sessionID, force, continued) =>
        Effect.gen(function* () {
          const at: SessionRunner.Position = continued
            ? { _tag: "Continue", step: 1 }
            : { _tag: "Fresh", forced: force }
          const reach = SessionRunner.reach(at, true, "input")
          const entered: { items?: ReadonlyArray<SessionInbox.Promotion> } = {}
          const later = drained.has(sessionID)
          drained.add(sessionID)
          const exit = yield* drain(sessionID, at, (items) => void (entered.items ??= items), later).pipe(Effect.exit)
          // openforge: a turn that delivered nothing left its prompt and its start held.
          yield* bus.flush(sessionID)
          if (Exit.isFailure(exit) && !Cause.hasInterrupts(exit.cause)) {
            // A failed drain that consumed work can leave a control item or a queued prompt behind
            // with no ring of its own, so settlement would end the busy period and strand it. Ring
            // for it; an untouched head would only repeat what just failed. Serialized with stop
            // in one transaction so a user interrupt that raced the failure cannot be re-rung.
            yield* db
              .transaction(() =>
                Effect.gen(function* () {
                  // openforge: a drain that failed before it looked at the inbox took nothing from it.
                  if (entered.items === undefined || interruption(sessionID) !== undefined) return
                  const before = SessionInbox.plan(entered.items, reach, true)
                  const after = yield* SessionInbox.boundary(db, sessionID, reach, true)
                  if (SessionInbox.head(before)?.id !== SessionInbox.head(after)?.id && SessionInbox.drainable(after))
                    yield* SessionDoorbell.ring(db, sessionID)
                }),
              )
              .pipe(Effect.orDie)
          }
          return yield* exit
        }).pipe((turn) => StepReads.during(sessionID, turn)),
      silenceIdle,
      // One terminal observation per busy period, covering every coalesced drain.
      settled: (sessionID, exit, reason) =>
        reportLifecycle(
          sessionID,
          Effect.gen(function* () {
            yield* continuity.end(sessionID)
            drained.delete(sessionID)
            const outcome = terminal(exit, reason)
            const stopped = stops.delete(sessionID)
            yield* bus.flush(sessionID)
            const start = starts.get(sessionID)
            starts.delete(sessionID)
            // openforge: a turn whose start couldn't be stored has no end either.
            if (start && Exit.isFailure(yield* Effect.exit(start))) return subagentReport.clear(sessionID)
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
            // openforge: a terminal also drops the records a restart would have continued from.
            const commit = StoredCommit.then(
              settlement.commit,
              StoredCommit.make([SessionStoreCommits.clear(sessionID)], () => continuity.clear(sessionID)),
            )
            const said = outcome.type === "succeeded" ? yield* personReplies.ended(sessionID) : undefined
            const publish: Effect.Effect<unknown> = publishTerminal(bus, sessionID, outcome, commit, said)
            // A claimed Job skips its own persistence. If both publications roll back, save
            // the idle summary, claim release and outbox together without the event.
            const fallback = Effect.fnUntraced(function* (error: unknown) {
              yield* Effect.logError("Failed to publish subagent terminal event", { sessionID, error })
              const time = yield* Clock.currentTimeMillis
              yield* db
                .transaction(
                  () =>
                    SessionProjector.setIdle(db, sessionID, { outcome: outcome.type, time }).pipe(
                      Effect.andThen(() => commit()),
                    ),
                  { behavior: "immediate" },
                )
                .pipe(Effect.orDie)
            })
            yield* settlement.mode === "background"
              ? publish.pipe(
                  Effect.catchDefect(() => publish.pipe(Effect.delay("100 millis"))),
                  Effect.catchDefect(fallback),
                )
              : publish
            // Post-commit delivery is best effort: a retained outbox marker is recovered on the
            // next restart, and a delivery defect must not fail the settled hook.
            yield* settlement.deliver.pipe(
              Effect.ignoreCause({ log: "Error", message: "Subagent report delivery failed" }),
            )
          }).pipe((end) => StepReads.during(sessionID, end), Effect.ensuring(StepReads.ended(sessionID))),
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
          // openforge: what came before this stop is stored before it.
          yield* bus.flush(sessionID)
          const { interrupted, resumable } = yield* db
            .transaction(() =>
              Effect.gen(function* () {
                // `resume` checks the control boundary to decide whether to ring. Once rung, the
                // boolean doorbell drains queued prompts in order after the control work finishes.
                const next = options?.resume ? yield* SessionInbox.boundary(db, sessionID, "control", true) : undefined
                const resumable = next?._tag === "Control" || next?._tag === "Promote"
                yield* SessionDoorbell.silence(db, sessionID)
                if (resumable) yield* SessionDoorbell.ring(db, sessionID)
                return { interrupted: yield* coordinator.interrupt(sessionID, "user"), resumable }
              }),
            )
            .pipe(Effect.orDie)
          if (!interrupted) stops.delete(sessionID)
          // An interrupted execution starts the successor when it settles. Otherwise the Session
          // was idle, settling or already stopping: poke it so the ring is heard.
          if (resumable) yield* poke(sessionID)
          return interrupted
        }),
      resume: coordinator.run,
      wake: (sessionID) => SessionDoorbell.ring(db, sessionID).pipe(Effect.andThen(poke(sessionID))),
      poke,
      awaitIdle: coordinator.awaitIdle,
      silenceIdle,
      recheckSubagent: (sessionID, options) =>
        subagentReport
          .recheck(sessionID, options)
          .pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause)
                : Effect.logWarning("Failed to recheck held subagent", { sessionID, cause }).pipe(Effect.asVoid),
            ),
          ),
      recheckSubagentReports: () => subagentReport.recheckAll(),
      restoreHeldSubagent: (sessionID, afterSeq) => subagentReport.restoreHeld(sessionID, afterSeq),
      cancelIdleSubagent: (sessionID, stop, options) =>
        subagentReport
          .cancelIdle(sessionID, stop, options.report)
          .pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause)
                : Effect.logWarning("Failed to cancel held subagent", { sessionID, cause }).pipe(Effect.asVoid),
            ),
          ),
    })
  }),
)

/** Publishes the terminal event with the settlement's atomic commit. */
function publishTerminal(
  bus: Bus.Interface,
  sessionID: SessionSchema.ID,
  outcome: ReturnType<typeof terminal>,
  commit: (seq: number) => Effect.Effect<void>,
  said?: PersonReplies.Ended,
) {
  if (outcome.type === "succeeded")
    return bus.publish(SessionEvent.Execution.Succeeded, { sessionID, ...said }, { commit })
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
    MachineCommand.node,
    App.node,
    ConfigGlobal.node,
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
    poke: () => Effect.void,
    interrupt: () => Effect.succeed(false),
    awaitIdle: () => Effect.void,
    silenceIdle: () => Effect.succeed(false),
  }),
)
