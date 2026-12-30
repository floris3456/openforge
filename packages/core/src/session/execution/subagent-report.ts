export * as SubagentReport from "./subagent-report.js"

import { Automation } from "@opencode/schema/automation"
import { CodeModeAgents } from "../../codemode/agents.js"
import { Cause, Effect, Result } from "effect"
import { Flag } from "../../flag.js"
import type { Instance } from "../../instance/service.js"
import type { Job } from "../../job.js"
import { SessionBackground } from "../background.js"
import { NotFoundError } from "../error.js"
import { SessionInbox } from "../inbox.js"
import { SessionMessage } from "../message.js"
import type { SessionSchema } from "../schema.js"
import type { SessionStore } from "../store.js"
import { SubagentCompletion } from "../subagent-completion.js"
import type { ConfigRunningWork } from "@opencode/schema/config/running-work"
import type { SubagentListed } from "./subagent-listed.js"
import type { SubagentOwed } from "./subagent-owed.js"
import { SubagentReply } from "./subagent-reply.js"
import { StoredCommit } from "../../event/stored-commit.js"
import { SessionStoreCommits } from "../store-commits.js"

export type Outcome =
  | { readonly type: "succeeded" }
  | { readonly type: "failed"; readonly error: { readonly message: string } }
  /** openforge: `parent` when the chat's parent, or a chat above it, stopped it (`SessionExecution.interrupt`). */
  | { readonly type: "interrupted"; readonly reason: "user" | "shutdown"; readonly parent?: boolean }

export type Period = {
  readonly startedSeq: number
  readonly boundGeneration?: number
  readonly subagentJoin?: boolean
}

export type Deps = {
  readonly store: Pick<SessionStore.Interface, "get" | "lastAssistantAfter" | "turnFinalAssistantsAfter" | "release">
  readonly jobs: Job.Interface
  readonly inbox: Inbox
  /** Starts the parent's drain if its doorbell rings; the report's admission already rang it. */
  readonly poke: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  /** Rings the Session's durable doorbell for its own pending inbox work. */
  readonly ring?: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  /** Sessions genuinely draining: owned and not stopping, excluding settlement windows. */
  readonly draining: Effect.Effect<ReadonlySet<SessionSchema.ID>>
  /** openforge: what a completed child's answer carries in its report (`SubagentEnded`). */
  readonly ended?: (child: SessionSchema.ID, output: string) => Effect.Effect<string>
  /**
   * openforge: whether the chat works in a project (`SubagentProject`), where a reply's header decides what reaches
   * its parent; outside one every finish does. Without it, every chat is taken as in one.
   */
  readonly inProject?: (sessionID: SessionSchema.ID) => boolean
  /** openforge: whether the chat can look a reply up in the log of all replies (`SubagentProject`). */
  readonly recalls?: (sessionID: SessionSchema.ID) => boolean
  /** openforge: what a parent still waits to hear of its subagents (`SubagentOwed`); without it, only of a job's turn. */
  readonly owed?: SubagentOwed.Interface
  /** openforge: the running work each subagent's last report listed; without it, every report lists it anew. */
  readonly listed?: SubagentListed.Interface
  /** openforge: how a report lists its running work (`SubagentListed.limits`); without it, by the defaults. */
  readonly limits?: Effect.Effect<ConfigRunningWork.Info | undefined>
  /** Non-stopping active executions, including their settlement window; defaults to draining. */
  readonly active?: Effect.Effect<ReadonlySet<SessionSchema.ID>>
  /** Whether this process still owns an execution (including settlement) for the Session. */
  readonly isActive: (sessionID: SessionSchema.ID) => Effect.Effect<boolean>
  /** Resolves once this process owns no active execution for the Session. */
  readonly awaitIdle?: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  /** Location-provided flag predicate; omitted in tests defaults to false. */
  readonly subagentJoinEnabled?: (
    session: SessionSchema.ID | SessionSchema.Info,
    options?: { readonly requireLive?: boolean },
  ) => Effect.Effect<boolean>
  /** Pending promotable inbox prompts in a Session's subtree; omitted in tests defaults to empty. */
  readonly pending?: (sessionID: SessionSchema.ID) => Effect.Effect<ReadonlyArray<SessionBackground.PendingInbox>>
}

/** Resolves the subagent_join flag through the Session's Location. */
export const subagentJoinEnabledFor = (
  store: Pick<SessionStore.Interface, "get">,
  instances: Pick<Instance.Interface, "provide" | "live">,
) =>
  Effect.fnUntraced(function* (
    sessionOrID: SessionSchema.ID | SessionSchema.Info,
    options?: { readonly requireLive?: boolean },
  ) {
    const session = typeof sessionOrID === "string" ? yield* store.get(sessionOrID) : sessionOrID
    if (!session) return false
    if (options?.requireLive && instances.live) {
      const live = yield* instances.live(session).pipe(Effect.catchDefect(() => Effect.succeed(false)))
      if (!live) return false
    }
    return yield* Flag.Service.use((flags) => Effect.succeed(flags.current().subagent_join.enabled)).pipe(
      instances.provide(session),
      Effect.catchTags({
        "FileSystem.DirectoryNotFoundError": () => Effect.succeed(false),
        "Location.UnavailableError": () => Effect.succeed(false),
      }),
      Effect.catchDefect(() => Effect.succeed(false)),
    )
  })

/**
 * The single isolated branch point for failed-turn holding: today only a succeeded turn holds
 * its report, while a failed or cancelled turn reports immediately. Change this predicate to
 * hold those too without touching the rest of the defer/recheck flow.
 */
export const shouldHoldOutcome = (outcome: Outcome): boolean => outcome.type === "succeeded"

/** Narrow inbox admission so delivery does not depend on the full lifecycle service shape. */
export type Inbox = {
  readonly admit: (request: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly item: SessionInbox.Item
    readonly wake?: boolean
  }) => Effect.Effect<unknown, SessionInbox.LifecycleConflict | NotFoundError>
  readonly rouse: SessionInbox.Interface["rouse"]
}

type SettleOutcome = Exclude<Outcome, { readonly type: "interrupted"; readonly reason: "shutdown" }>

type Held = {
  readonly startedSeq: number | undefined
  readonly boundGeneration: number | undefined
  readonly outcome: SettleOutcome
}

type PostCommit =
  | { readonly type: "none" }
  | { readonly type: "cleanup"; readonly notificationID: SessionMessage.ID }
  | {
      readonly type: "deliver"
      readonly report: Job.SubagentOutboxReport
      /** openforge: its parent waits for a word of it: its job ran this turn, or an earlier one that gave none. */
      readonly owed: boolean
    }

export const make = (deps: Deps) => {
  const periods = new Map<SessionSchema.ID, Period>()
  // openforge: read by a drain whose start isn't stored yet (`Bus.hold`).
  const joins = new Map<SessionSchema.ID, boolean>()
  const held = new Map<SessionSchema.ID, Held>()
  const finishing = new Set<SessionSchema.ID>()
  const pendingRechecks = new Set<SessionSchema.ID>()
  let settledVersion = 0
  const joinEnabled = (session: SessionSchema.ID | SessionSchema.Info, options?: { readonly requireLive?: boolean }) =>
    deps.subagentJoinEnabled ? deps.subagentJoinEnabled(session, options) : Effect.succeed(false)
  const pendingFor = (sessionID: SessionSchema.ID) =>
    deps.pending ? deps.pending(sessionID) : Effect.succeed([] as ReadonlyArray<SessionBackground.PendingInbox>)
  const blockingFor = (sessionID: SessionSchema.ID) =>
    SessionBackground.blocking(sessionID, {
      jobs: deps.jobs,
      store: deps.store,
      pending: pendingFor,
      active: deps.active ?? deps.draining,
    })

  const started = (sessionID: SessionSchema.ID, period: Period) => {
    const subagentJoin = joins.get(sessionID)
    joins.delete(sessionID)
    periods.set(sessionID, { ...period, ...(subagentJoin === undefined ? {} : { subagentJoin }) })
  }

  const setJoin = (sessionID: SessionSchema.ID, subagentJoin: boolean) => {
    const period = periods.get(sessionID)
    if (period) periods.set(sessionID, { ...period, subagentJoin })
    else joins.set(sessionID, subagentJoin)
  }

  const clear = (sessionID: SessionSchema.ID) => {
    periods.delete(sessionID)
    joins.delete(sessionID)
    held.delete(sessionID)
  }

  const resolveBody = Effect.fnUntraced(function* (
    sessionID: SessionSchema.ID,
    outcome: SettleOutcome,
    startedSeq: number | undefined,
    mode: "background" | "none",
    join: boolean,
  ): Effect.fn.Return<{ readonly status: Exclude<Job.Status, "running">; readonly body: string } | undefined> {
    if (outcome.type === "failed") return { status: "error", body: outcome.error.message }
    if (outcome.type === "interrupted") return { status: "cancelled", body: "Subagent cancelled" }
    if (join) {
      // A corrupt message row must not abort the release or skip the outbox row.
      const assistants = yield* deps.store
        .turnFinalAssistantsAfter({ sessionID, afterSeq: startedSeq })
        .pipe(Effect.result)
      if (Result.isFailure(assistants)) return { status: "error", body: assistants.failure.message }
      if (assistants.success.length > 0) {
        return { status: "completed", body: SubagentCompletion.texts(assistants.success) }
      }
      if (mode === "background") return { status: "completed", body: SubagentCompletion.NO_TEXT }
      return undefined
    }
    // A corrupt message row must not abort the release or skip the outbox row.
    const assistant = yield* deps.store.lastAssistantAfter({ sessionID, afterSeq: startedSeq }).pipe(Effect.result)
    if (Result.isFailure(assistant)) return { status: "error", body: assistant.failure.message }
    if (assistant.success !== undefined) {
      return { status: "completed", body: SubagentCompletion.text(assistant.success) }
    }
    // An empty wake or control-only period has no result to report unless a Job promised one.
    if (mode === "background") return { status: "completed", body: SubagentCompletion.NO_TEXT }
    return undefined
  })

  /**
   * Whether the chat would sleep until someone writes to it: no step now, nothing in the background (a subagent whose
   * turn is settling no longer counts), and nobody stopped it, who would come back to it.
   */
  const asleep = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
    const draining = yield* deps.draining
    if (draining.has(sessionID)) return false
    const session = yield* deps.store.get(sessionID)
    if (!session || session.revert || session.outcome === "interrupted") return false
    return (yield* SessionBackground.outstanding(deps.jobs, deps.store, sessionID, draining)).length === 0
  })

  /** The notes the chat waits for and hasn't read, none of which has woken it. */
  const untold = (sessionID: SessionSchema.ID) => deps.owed?.unread(sessionID) ?? Effect.succeed([])

  /**
   * Wakes the chat for a note it waits for, if it would sleep on it: the note came during its last step, or while
   * another subagent ran that then ended without a word for it. That they start a turn is written on the notes first
   * (`SessionInbox.rouse`): the runner takes no silent one for a reason to, and no note wakes a chat twice.
   */
  const wakeUntold = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
    const notes = yield* untold(sessionID)
    if (notes.length === 0 || !(yield* asleep(sessionID))) return
    // As the report of an end without a header that woke the chat at once reads (`SubagentCompletion.deliver`).
    if (yield* deps.inbox.rouse(sessionID, notes, { state: "completed", reply: "none" })) yield* deps.poke(sessionID)
  })

  const hasInactiveWorkerAncestor = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
    const seen = new Set<SessionSchema.ID>()
    let current: SessionSchema.ID | undefined = sessionID
    while (current !== undefined && !seen.has(current)) {
      seen.add(current)
      if (CodeModeAgents.isStopping(current)) return true
      const session: SessionSchema.Info | undefined = yield* deps.store.get(current)
      if (!session) return false
      if (CodeModeAgents.isClosedWorker(session.id, session.metadata)) return true
      current = session.parentID
    }
    return false
  })

  const deliverReport = Effect.fnUntraced(function* (
    settled: Job.SubagentOutboxReport,
    options: {
      readonly awaited: boolean
      readonly join: boolean
      readonly poke?: boolean
      /** openforge: the child's run goes on, and with it whatever holds its job. */
      readonly goesOn?: boolean
    },
  ) {
    const report =
      deps.ended && settled.output !== undefined
        ? { ...settled, output: yield* deps.ended(settled.recovery.childSessionID, settled.output) }
        : settled
    const parentID = report.recovery.parentSessionID
    if (
      !(yield* deps.store.get(parentID)) ||
      CodeModeAgents.isStopping(report.recovery.childSessionID) ||
      (yield* hasInactiveWorkerAncestor(parentID))
    ) {
      yield* deps.jobs.completeBackground(report.notificationID)
      return
    }
    // openforge (task pjr42pjdptww): a reply without a header wakes a parent that gave the subagent work, has heard
    // nothing of it since and would sleep on. Any other stays quiet: the parent has its answer, or the person asked.
    const owed = options.awaited && report.recovery.silent === true
    const lone = owed && (yield* asleep(parentID))
    const unhold = Effect.gen(function* () {
      if (options.goesOn) return
      const info = yield* deps.jobs.get(report.recovery.childSessionID)
      if (info?.status === "running") yield* deps.jobs.unhold(report.recovery.childSessionID)
    })
    yield* Effect.gen(function* () {
      const delivered = yield* SubagentCompletion.deliver(
        {
          synthetic: (notice) =>
            deps.inbox.admit({
              id: notice.id ?? report.notificationID,
              sessionID: notice.sessionID,
              item: {
                type: "synthetic",
                payload: SessionInbox.SyntheticPayload.make({
                  text: notice.text,
                  description: notice.description,
                  metadata: notice.metadata,
                  // openforge: marked as `Session.synthetic` marks its notes (spec checkpoint, section 1), so the model
                  // gets the report inside `<system-reminder>` and CLIProxyPacer leaves it out of the person's messages.
                  reminder: true,
                }),
                delivery: "steer",
              },
              // openforge: a silent note waits for the parent's next request.
              wake: notice.resume !== false,
            }),
        },
        deps.jobs,
        { ...report, lone, owed, recalls: deps.recalls?.(parentID) },
        { join: options.join, limits: deps.limits ? yield* deps.limits : undefined },
      ).pipe(
        Effect.as(true),
        // Retain the outbox row: the conflict proves the notification ID is already
        // owned elsewhere, so deleting it would lose the report without admitting anything.
        Effect.catchTag("SessionInbox.LifecycleConflict", (conflict) =>
          Effect.logWarning("Subagent report notification ID conflicted in parent inbox", {
            childSessionID: report.recovery.childSessionID,
            parentSessionID: parentID,
            notificationID: report.notificationID,
            conflict,
          }).pipe(Effect.as(false)),
        ),
        // The parent may be deleted in the microsecond after the read above. Treat a missing parent
        // as acknowledged work (catch both typed NotFoundError from admission and any residual defect).
        Effect.catchTag("Session.NotFoundError", () =>
          deps.jobs.completeBackground(report.notificationID).pipe(Effect.as(false)),
        ),
        Effect.catchDefect((defect) =>
          deps.store
            .get(parentID)
            .pipe(
              Effect.flatMap((parent) =>
                parent === undefined
                  ? deps.jobs.completeBackground(report.notificationID).pipe(Effect.as(false))
                  : Effect.die(defect),
              ),
            ),
        ),
      )
      if (delivered && owed && !lone) deps.owed?.noted(parentID, report.notificationID)
      if (!delivered || (report.recovery.silent && !lone)) return
      // Stateless: a stop that raced the admission silenced the doorbell, so this cannot revive the
      // parent, busy or idle. A reverted parent's doorbell stays muted until the revert clears.
      const parent = yield* deps.store.get(parentID)
      if (parent && !parent.revert && options.poke !== false && !(yield* hasInactiveWorkerAncestor(parentID)))
        yield* deps.poke(parentID)
    }).pipe(Effect.ensuring(unhold))
  })

  /**
   * openforge (workspace task bckrrvjt4aeh): the child's run goes on past its last reply, as a message waited for it.
   * With a header that reply goes to the parent now: the run's end reports the last one only. The mark on it is stored
   * with its report, so it goes once, over a restart too.
   */
  const sendAhead = Effect.fn("SubagentReport.sendAhead")(
    function* (sessionID: SessionSchema.ID) {
      const period = periods.get(sessionID)
      const child = period && deps.owed ? yield* deps.store.get(sessionID) : undefined
      if (!period || !deps.owed || !child?.parentID) return
      const last = yield* deps.store.lastAssistantAfter({ sessionID, afterSeq: period.startedSeq })
      const reply = last && SubagentReply.parse(SubagentCompletion.raw(last)).kind
      if (!last || !reply || (yield* deps.owed.ahead(sessionID)) === last.id) return
      const job = yield* deps.jobs.get(sessionID)
      const running = job?.status === "running"
      // As at the run's end (`prepare`), these report only what the parent asked for through a Job.
      if (
        !running &&
        (Automation.isRunSession(sessionID) || CodeModeAgents.sessionMarker(sessionID, child.metadata) !== undefined)
      )
        return
      const outstanding = yield* SessionBackground.outstanding(deps.jobs, deps.store, sessionID, yield* deps.draining)
      const listing = yield* deps.listed?.next({ parent: child.parentID, child: sessionID, items: outstanding }) ??
        Effect.succeed(undefined)
      const report: Job.SubagentOutboxReport = {
        notificationID: SessionMessage.ID.create(),
        recovery: {
          kind: "subagent",
          parentSessionID: child.parentID,
          childSessionID: sessionID,
          agent: child.agent ?? "subagent",
          description: (running ? job.title : undefined) ?? child.title ?? "Subagent",
          outstanding,
          ...(listing?.same ? { relisted: true as const } : {}),
          reply,
        },
        status: "completed",
        output: SubagentCompletion.text(last),
      }
      yield* deps.owed
        .send(
          sessionID,
          last.id,
          Effect.andThen(listing?.write ?? Effect.void, deps.jobs.recordSubagentReport(report)),
        )
        .pipe(
          Effect.andThen(Effect.sync(() => listing?.settled())),
          Effect.andThen(deliverReport(report, { awaited: false, join: false, goesOn: true })),
          Effect.uninterruptible,
        )
    },
    // A report that was recorded goes out at the next start; the child's run goes on either way.
    Effect.ignoreCause({ log: "Error", message: "Failed to send a subagent's reply while its run goes on" }),
  )

  const settleHeldReport = Effect.fnUntraced(function* (
    sessionID: SessionSchema.ID,
    record: Held,
    options: {
      readonly outcome: "held" | "cancelled"
      readonly stopTree?: Effect.Effect<void>
      readonly poke?: boolean
    },
  ) {
    if (finishing.has(sessionID)) {
      if (options.stopTree) yield* options.stopTree
      return
    }
    finishing.add(sessionID)
    yield* Effect.gen(function* () {
      const jobState = yield* deps.jobs.prepareSubagentReport(sessionID, record.boundGeneration)
      if (options.stopTree) yield* options.stopTree
      // openforge: a foreground subagent call takes the answer itself.
      if (jobState.mode === "foreground") {
        held.delete(sessionID)
        return yield* deps.jobs.unhold(sessionID)
      }
      const child = yield* deps.store.get(sessionID)
      const parent = child?.parentID ? yield* deps.store.get(child.parentID) : undefined
      if (
        !child?.parentID ||
        !parent ||
        (options.outcome === "cancelled" && jobState.mode === "none") ||
        CodeModeAgents.isStopping(sessionID) ||
        (yield* hasInactiveWorkerAncestor(parent.id))
      ) {
        held.delete(sessionID)
        if (jobState.mode === "background") {
          yield* deps.jobs.deleteBackgroundRow(jobState.notificationID)
          yield* deps.jobs.completeBackground(jobState.notificationID)
        }
        return
      }
      const resolved =
        options.outcome === "cancelled"
          ? ({ status: "cancelled" as const, body: "Subagent cancelled" } as const)
          : yield* resolveBody(sessionID, record.outcome, record.startedSeq, jobState.mode, true)
      if (!resolved) {
        held.delete(sessionID)
        if (jobState.mode === "background") yield* deps.jobs.completeBackground(jobState.notificationID)
        return
      }
      const recovery =
        jobState.mode === "background"
          ? jobState.recovery
          : {
              kind: "subagent" as const,
              parentSessionID: child.parentID,
              childSessionID: child.id,
              agent: child.agent ?? "subagent",
              description: child.title ?? "Subagent",
            }
      const report: Job.SubagentOutboxReport = {
        notificationID: jobState.mode === "background" ? jobState.notificationID : SessionMessage.ID.create(),
        recovery: { ...recovery, outstanding: [] },
        status: resolved.status,
        ...(resolved.status === "completed" ? { output: resolved.body } : { error: resolved.body }),
        ...(jobState.mode === "background" ? { startedAt: jobState.startedAt } : {}),
      }
      yield* deps.jobs.recordSubagentReport(report)
      held.delete(sessionID)
      yield* deliverReport(report, { awaited: false, join: true, poke: options.poke })
    }).pipe(Effect.ensuring(Effect.sync(() => void finishing.delete(sessionID))))
  })

  const finishHeld = Effect.fnUntraced(function* (
    sessionID: SessionSchema.ID,
    record: Held,
    options?: { readonly poke?: boolean },
  ) {
    yield* settleHeldReport(sessionID, record, {
      outcome: "held",
      ...(options?.poke === undefined ? {} : { poke: options.poke }),
    })
  })

  const recheck: (
    sessionID: SessionSchema.ID,
    options?: { readonly restart?: boolean; readonly poke?: () => boolean },
  ) => Effect.Effect<void> = Effect.fnUntraced(function* (
    sessionID: SessionSchema.ID,
    options?: { readonly restart?: boolean; readonly poke?: () => boolean },
  ) {
    const record = held.get(sessionID)
    if (!record || CodeModeAgents.isStopping(sessionID)) return
    if (yield* deps.isActive(sessionID)) {
      if (!deps.awaitIdle || pendingRechecks.has(sessionID)) return
      pendingRechecks.add(sessionID)
      yield* deps.awaitIdle(sessionID).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            pendingRechecks.delete(sessionID)
            return recheck(sessionID, options)
          }),
        ),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.logWarning("Failed to recheck held subagent report after settlement", {
                sessionID,
                cause,
              }).pipe(Effect.asVoid),
        ),
        Effect.forkDetach({ startImmediately: true }),
      )
      return
    }
    const poke = options?.poke ? options.poke() : true
    const pending = yield* pendingFor(sessionID)
    if (options?.restart === true && pending.length > 0) {
      const own = pending.filter((item) => item.sessionID === sessionID)
      if (own.length === 0) return
      if (deps.ring) yield* deps.ring(sessionID)
      if (poke) yield* deps.poke(sessionID)
      return
    }
    const blocking = yield* blockingFor(sessionID)
    if (blocking.length > 0) return
    yield* finishHeld(sessionID, record, { poke })
  })

  const recheckAll = Effect.fn("SubagentReport.recheckAll")(function* () {
    settledVersion++
    for (const sessionID of [...held.keys()]) {
      yield* recheck(sessionID).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.logWarning("Failed to recheck held subagent report", { sessionID, cause }).pipe(Effect.asVoid),
        ),
      )
    }
  })

  const restoreHeld = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, afterSeq?: number) {
    if (held.has(sessionID)) return
    held.set(sessionID, { startedSeq: afterSeq, boundGeneration: undefined, outcome: { type: "succeeded" } })
  })

  const cancelIdle = Effect.fnUntraced(function* (
    sessionID: SessionSchema.ID,
    stop: Effect.Effect<void>,
    report: boolean,
  ) {
    const record = held.get(sessionID)
    if (!record) return
    // Remove held state before stopping the tree so settlement listeners cannot report success.
    held.delete(sessionID)
    const stopTree = stop.pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause)
          : Effect.logWarning("Failed to stop held subagent tree", { sessionID, cause }).pipe(Effect.asVoid),
      ),
    )
    if (!report) {
      yield* stopTree
      return
    }
    yield* settleHeldReport(sessionID, record, { outcome: "cancelled", stopTree })
  })

  const prepare = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, outcome: SettleOutcome) {
    const period = periods.get(sessionID)
    periods.delete(sessionID)
    const priorHeld = held.get(sessionID)
    const observedJoin = priorHeld === undefined ? period?.subagentJoin : undefined
    // With subagent_join observed off during the drain, mark the Job settling before reading the
    // Session or touching its Location, matching the flag-off path exactly.
    const flagOffAtDrain = observedJoin === false
    const earlyJobState = flagOffAtDrain
      ? yield* deps.jobs.prepareSubagentReport(sessionID, period?.boundGeneration)
      : undefined
    const initial = yield* deps.store.get(sessionID)
    const marker = initial ? CodeModeAgents.sessionMarker(sessionID, initial.metadata) : undefined
    const liveJob = flagOffAtDrain ? false : (yield* deps.jobs.get(sessionID))?.status === "running"
    const reportEligible =
      initial?.parentID !== undefined && !Automation.isRunSession(sessionID) && (marker === undefined || liveJob)
    // joinEnabled acquires the Session's Location instance; root sessions, non-reporting
    // children, and failed turns whose Location is not already live skip it so a stuck
    // Location cannot deadlock settlement.
    const join =
      priorHeld !== undefined
        ? yield* joinEnabled(initial ?? sessionID)
        : observedJoin !== undefined
          ? observedJoin
          : reportEligible && initial
            ? shouldHoldOutcome(outcome)
              ? yield* joinEnabled(initial)
              : outcome.type === "failed"
                ? yield* joinEnabled(initial, { requireLive: true })
                : false
            : false
    const savedAfterSeq = join && priorHeld === undefined ? yield* deps.jobs.subagentAfterSeq(sessionID) : undefined
    const holdEligible = join && shouldHoldOutcome(outcome) && reportEligible
    if (holdEligible) {
      const startedSeq = priorHeld ? priorHeld.startedSeq : (savedAfterSeq ?? period?.startedSeq)
      const boundGeneration = period?.boundGeneration ?? priorHeld?.boundGeneration
      let provisioned = false
      let heldNow = false
      while (true) {
        const version = settledVersion
        const blocking = yield* blockingFor(sessionID)
        if (blocking.length === 0) {
          held.delete(sessionID)
          break
        }
        if (version !== settledVersion) continue
        if (initial?.parentID === undefined) break
        held.set(sessionID, { startedSeq, boundGeneration, outcome })
        if (!provisioned) {
          if (liveJob) {
            yield* deps.jobs.hold(sessionID, startedSeq)
          } else {
            const recovery = {
              kind: "subagent" as const,
              parentSessionID: initial.parentID,
              childSessionID: sessionID,
              agent: initial.agent ?? "subagent",
              description: initial.title ?? "Subagent",
              ...(startedSeq === undefined ? {} : { afterSeq: startedSeq }),
            }
            yield* deps.jobs.start({
              id: sessionID,
              type: "subagent",
              title: recovery.description,
              recovery,
              background: true,
              held: true,
              run: deps.jobs.awaitHeld(sessionID).pipe(Effect.as("")),
            })
          }
          provisioned = true
        }
        if (version === settledVersion) {
          heldNow = true
          break
        }
      }
      if (heldNow) {
        return {
          mode: liveJob ? ("background" as const) : ("none" as const),
          commit: released(deps, sessionID),
          deliver: Effect.void,
        }
      }
    }
    const cursor = priorHeld ? priorHeld.startedSeq : (savedAfterSeq ?? period?.startedSeq)
    const boundGeneration = period?.boundGeneration ?? priorHeld?.boundGeneration
    if (priorHeld) held.delete(sessionID)
    const jobState = earlyJobState ?? (yield* deps.jobs.prepareSubagentReport(sessionID, boundGeneration))
    // openforge: a foreground subagent call takes the answer itself.
    if (jobState.mode === "foreground")
      return { mode: jobState.mode, commit: released(deps, sessionID), deliver: Effect.void }
    // openforge: a turn that failed or was stopped takes no next one by itself.
    const next = outcome.type === "succeeded" ? wakeUntold(sessionID) : Effect.void
    // An automation run's child or a Code Mode agent() child finishes quietly; only a follow-up the parent sent through a Job reports back.
    if (
      (!initial?.parentID || Automation.isRunSession(sessionID) || marker !== undefined) &&
      jobState.mode === "none"
    ) {
      return {
        mode: jobState.mode,
        commit: released(deps, sessionID),
        deliver: next,
      }
    }
    // Under subagent_join the report lists nothing: never build or store an outstanding list.
    const running =
      !join && initial?.parentID
        ? yield* SessionBackground.outstanding(deps.jobs, deps.store, sessionID, yield* deps.draining)
        : []
    // openforge (workspace spec `docs/specs/replies-to-parent.md`): whether the turn reaches the parent, from its reply's
    // header, read before the commit, whose transaction takes only flat writes and reads of what it settles.
    const last =
      outcome.type === "succeeded" && initial?.parentID
        ? yield* deps.store
            .lastAssistantAfter({ sessionID, afterSeq: cursor })
            .pipe(Effect.orElseSucceed(() => undefined))
        : undefined
    const reply = last ? SubagentReply.parse(SubagentCompletion.raw(last)).kind : undefined
    const gated = deps.inProject?.(sessionID) ?? true
    const awaited = jobState.mode === "background" && jobState.recovery.awaited === true
    const ahead = deps.owed ? yield* deps.owed.ahead(sessionID) : undefined
    const repeated = last !== undefined && last.id === ahead
    const withheld =
      repeated ||
      (gated &&
        !awaited &&
        !SubagentReply.delivered({
          outcome: outcome.type,
          stopped: outcome.type === "interrupted" && outcome.parent === true,
          kind: reply,
        }))
    // A reply without a header from a subagent with nothing of its own running leaves its parent a silent note.
    // openforge: one with an unread note it waits for goes on with that, so this wasn't its end.
    const goesOn = outcome.type === "succeeded" && withheld && (yield* untold(sessionID)).length > 0
    const silent = withheld && last !== undefined && running.length === 0 && !goesOn && !repeated
    const kept = withheld && !silent
    const before = deps.owed ? yield* deps.owed.open(sessionID) : false
    // A reply that went ahead was the word its parent waited for, unless the subagent was asked something since.
    const owed =
      (jobState.mode === "background" || before) &&
      (ahead === undefined || (yield* deps.owed?.asked(sessionID, ahead) ?? Effect.succeed(true)))
    // A turn that ends without a word for a parent waiting for one leaves it owed; the parent's own stop ends the wait.
    const owes = kept && owed && outcome.type === "succeeded"

    const listing =
      deps.listed && initial?.parentID && !kept
        ? yield* deps.listed.next({ parent: initial.parentID, child: sessionID, items: running })
        : undefined

    const box: { postCommit: PostCommit } = { postCommit: { type: "none" } }

    // Runs inside Bus.publish's BEGIN IMMEDIATE transaction: pure flat db.* + Clock only.
    // Never touch Job's SynchronizedRef or open a nested transaction here.
    const commit = () =>
      Effect.gen(function* () {
        box.postCommit = { type: "none" }
        yield* deps.store.release(sessionID)
        if (deps.owed && owes !== before) yield* deps.owed.set(sessionID, owes)
        const child = yield* deps.store.get(sessionID)
        const parent = child?.parentID ? yield* deps.store.get(child.parentID) : undefined
        // A turn that doesn't reach its parent settles its job as one without a parent does.
        if (
          !child?.parentID ||
          !parent ||
          kept ||
          CodeModeAgents.isStopping(sessionID) ||
          (yield* hasInactiveWorkerAncestor(parent.id))
        ) {
          if (jobState.mode === "background") {
            yield* deps.jobs.deleteBackgroundRow(jobState.notificationID)
            box.postCommit = { type: "cleanup", notificationID: jobState.notificationID }
          }
          return
        }
        const resolved = yield* resolveBody(sessionID, outcome, cursor, jobState.mode, join)
        if (!resolved) return
        const recovery =
          jobState.mode === "background"
            ? jobState.recovery
            : {
                kind: "subagent" as const,
                parentSessionID: child.parentID,
                childSessionID: child.id,
                agent: child.agent ?? "subagent",
                description: child.title ?? "Subagent",
              }
        if (listing) yield* listing.write
        const report: Job.SubagentOutboxReport = {
          notificationID: jobState.mode === "background" ? jobState.notificationID : SessionMessage.ID.create(),
          recovery: {
            ...recovery,
            outstanding: running,
            ...(listing?.same ? { relisted: true as const } : {}),
            ...(reply ? { reply } : {}),
            ...(silent ? { silent: true as const, ...(owed ? { owed: true as const } : {}) } : {}),
          },
          status: resolved.status,
          ...(resolved.status === "completed" ? { output: resolved.body } : { error: resolved.body }),
          ...(jobState.mode === "background" ? { startedAt: jobState.startedAt } : {}),
        }
        yield* deps.jobs.recordSubagentReport(report)
        box.postCommit = { type: "deliver", report, owed }
      })

    const deliver = Effect.uninterruptible(
      Effect.gen(function* () {
        deps.owed?.settled(sessionID, owes)
        const current = box.postCommit
        if (current.type === "cleanup") yield* deps.jobs.completeBackground(current.notificationID)
        if (current.type === "deliver") listing?.settled()
        if (current.type === "deliver") yield* deliverReport(current.report, { awaited: current.owed, join })
        if (initial?.parentID) yield* wakeUntold(initial.parentID)
        yield* next
      }),
    )

    return { mode: jobState.mode, commit, deliver }
  })

  return { started, setJoin, clear, prepare, recheck, recheckAll, restoreHeld, cancelIdle, sendAhead }
}

// openforge (task evak8bv5tsq2): a settlement that only releases the claim is a store-only step an event's thread runs.
const released = (deps: Deps, sessionID: SessionSchema.ID) =>
  StoredCommit.make([SessionStoreCommits.release(sessionID)], () => deps.store.release(sessionID))
