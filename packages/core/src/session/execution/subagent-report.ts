export * as SubagentReport from "./subagent-report.js"

import { Automation } from "@opencode/schema/automation"
import { Effect, Result } from "effect"
import type { Job } from "../../job.js"
import { SessionBackground } from "../background.js"
import { SessionInbox } from "../inbox.js"
import { SessionMessage } from "../message.js"
import type { SessionSchema } from "../schema.js"
import type { SessionStore } from "../store.js"
import { SubagentCompletion } from "../subagent-completion.js"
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
}

export type Deps = {
  readonly store: Pick<SessionStore.Interface, "get" | "lastAssistantAfter" | "release">
  readonly jobs: Job.Interface
  readonly inbox: Inbox
  readonly wake: (sessionID: SessionSchema.ID) => Effect.Effect<void>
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
}

/** Narrow inbox admission so delivery does not depend on the full lifecycle service shape. */
export type Inbox = {
  readonly admit: (request: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly item: SessionInbox.Item
  }) => Effect.Effect<unknown, SessionInbox.LifecycleConflict>
}

type PostCommit =
  | { readonly type: "none" }
  | { readonly type: "cleanup"; readonly notificationID: SessionMessage.ID }
  | {
      readonly type: "deliver"
      readonly report: Job.SubagentOutboxReport
      /** openforge: its parent's job ran the turn, so the parent waits on it (none: the person prompted the chat). */
      readonly ran: boolean
    }

export const make = (deps: Deps) => {
  const periods = new Map<SessionSchema.ID, Period>()

  const started = (sessionID: SessionSchema.ID, period: Period) => {
    periods.set(sessionID, period)
  }

  const clear = (sessionID: SessionSchema.ID) => {
    periods.delete(sessionID)
  }

  const resolveBody = Effect.fnUntraced(function* (
    sessionID: SessionSchema.ID,
    outcome: Exclude<Outcome, { readonly type: "interrupted"; readonly reason: "shutdown" }>,
    startedSeq: number | undefined,
    mode: "background" | "none",
  ): Effect.fn.Return<{ readonly status: Exclude<Job.Status, "running">; readonly body: string } | undefined> {
    if (outcome.type === "failed") return { status: "error", body: outcome.error.message }
    if (outcome.type === "interrupted") return { status: "cancelled", body: "Subagent cancelled" }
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

  /** Whether `parentID` runs nothing: no step now, and nothing in the background but `child`. */
  const idleParent = Effect.fnUntraced(function* (parentID: SessionSchema.ID, child: SessionSchema.ID) {
    const draining = yield* deps.draining
    if (draining.has(parentID)) return false
    const running = yield* SessionBackground.outstanding(deps.jobs, deps.store, parentID, draining)
    return running.every((item) => item.kind === "subagent" && item.childSessionID === child)
  })

  const deliverReport = Effect.fnUntraced(function* (settled: Job.SubagentOutboxReport, ran: boolean) {
    const report =
      deps.ended && settled.output !== undefined
        ? { ...settled, output: yield* deps.ended(settled.recovery.childSessionID, settled.output) }
        : settled
    const parentID = report.recovery.parentSessionID
    if (!(yield* deps.store.get(parentID))) {
      yield* deps.jobs.completeBackground(report.notificationID)
      return
    }
    // openforge (task pjr42pjdptww): a reply without a header to work its parent gave it wakes a parent that runs nothing
    // else: no step of its own and nothing in the background, this child aside. A turn the person prompted stays quiet.
    const lone = ran && report.recovery.silent === true && (yield* idleParent(parentID, report.recovery.childSessionID))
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
          }),
      },
      deps.jobs,
      { ...report, lone, recalls: deps.recalls?.(parentID) },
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
      // The parent may be deleted in the microsecond after the read above, which surfaces as a
      // foreign-key defect from admission. Treat a missing parent as acknowledged work.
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
    // A silent note waits for the parent's next request.
    if (!delivered || (report.recovery.silent && !lone)) return
    const parent = yield* deps.store.get(parentID)
    if (!parent || parent.revert) return
    yield* deps.wake(parentID)
  })

  const prepare = Effect.fnUntraced(function* (
    sessionID: SessionSchema.ID,
    outcome: Exclude<Outcome, { readonly type: "interrupted"; readonly reason: "shutdown" }>,
  ) {
    const period = periods.get(sessionID)
    periods.delete(sessionID)
    const jobState = yield* deps.jobs.prepareSubagentReport(sessionID, period?.boundGeneration)
    // openforge: a foreground subagent call takes the answer itself.
    if (jobState.mode === "foreground") return { commit: released(deps, sessionID), deliver: Effect.void }
    const initial = yield* deps.store.get(sessionID)
    // An automation run's child finishes quietly; only a follow-up the parent sent through a Job reports back.
    if ((!initial?.parentID || Automation.isRunSession(sessionID)) && jobState.mode === "none") {
      return {
        commit: released(deps, sessionID),
        deliver: Effect.void,
      }
    }
    const running = initial?.parentID
      ? yield* SessionBackground.outstanding(deps.jobs, deps.store, sessionID, yield* deps.draining)
      : []
    // openforge (workspace spec `docs/specs/replies-to-parent.md`): whether the turn reaches the parent, from its reply's
    // header, read before the commit, whose transaction takes only flat writes and reads of what it settles.
    const last =
      outcome.type === "succeeded" && initial?.parentID
        ? yield* deps.store
            .lastAssistantAfter({ sessionID, afterSeq: period?.startedSeq })
            .pipe(Effect.orElseSucceed(() => undefined))
        : undefined
    const reply = last ? SubagentReply.parse(SubagentCompletion.raw(last)).kind : undefined
    const gated = deps.inProject?.(sessionID) ?? true
    const withheld =
      gated &&
      !SubagentReply.delivered({
        outcome: outcome.type,
        stopped: outcome.type === "interrupted" && outcome.parent === true,
        kind: reply,
      })
    // A reply without a header from a subagent with nothing of its own running leaves its parent a silent note.
    const silent = withheld && last !== undefined && running.length === 0
    const kept = withheld && !silent

    const box: { postCommit: PostCommit } = { postCommit: { type: "none" } }

    // Runs inside Bus.publish's BEGIN IMMEDIATE transaction: pure flat db.* + Clock only.
    // Never touch Job's SynchronizedRef or open a nested transaction here.
    const commit = () =>
      Effect.gen(function* () {
        box.postCommit = { type: "none" }
        yield* deps.store.release(sessionID)
        const child = yield* deps.store.get(sessionID)
        const parent = child?.parentID ? yield* deps.store.get(child.parentID) : undefined
        // A turn that doesn't reach its parent settles its job as one without a parent does.
        if (!child?.parentID || !parent || kept) {
          if (jobState.mode === "background") {
            yield* deps.jobs.deleteBackgroundRow(jobState.notificationID)
            box.postCommit = { type: "cleanup", notificationID: jobState.notificationID }
          }
          return
        }
        const resolved = yield* resolveBody(sessionID, outcome, period?.startedSeq, jobState.mode)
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
        const report: Job.SubagentOutboxReport = {
          notificationID: jobState.mode === "background" ? jobState.notificationID : SessionMessage.ID.create(),
          recovery: {
            ...recovery,
            outstanding: running,
            ...(reply ? { reply } : {}),
            ...(silent ? { silent: true as const } : {}),
          },
          status: resolved.status,
          ...(resolved.status === "completed" ? { output: resolved.body } : { error: resolved.body }),
          ...(jobState.mode === "background" ? { startedAt: jobState.startedAt } : {}),
        }
        yield* deps.jobs.recordSubagentReport(report)
        box.postCommit = { type: "deliver", report, ran: jobState.mode === "background" }
      })

    const deliver = Effect.uninterruptible(
      Effect.suspend(() => {
        const current = box.postCommit
        if (current.type === "none") return Effect.void
        if (current.type === "cleanup") return deps.jobs.completeBackground(current.notificationID)
        return deliverReport(current.report, current.ran)
      }),
    )

    return { commit, deliver }
  })

  return { started, clear, prepare }
}

// openforge (task evak8bv5tsq2): a settlement that only releases the claim is a store-only step an event's thread runs.
const released = (deps: Deps, sessionID: SessionSchema.ID) =>
  StoredCommit.make([SessionStoreCommits.release(sessionID)], () => deps.store.release(sessionID))
