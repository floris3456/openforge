export * as SubagentJob from "./subagent-job.js"

import { Context, Effect, Layer } from "effect"
import { Node } from "@opencode/util/effect/app-node"
import type { LayerNode } from "@opencode/util/effect/layer-node"
import { CodeModeAgents } from "../codemode/agents.js"
import { Job } from "../job.js"
import { Session } from "../session.js"
import { SessionExecution } from "./execution.js"
import { SessionStopTree } from "./stop-tree.js"
import type { SessionSchema } from "./schema.js"

type Recovery = Extract<Job.Recovery, { kind: "subagent" }>
type StopTree = (sessionID: SessionSchema.ID) => Effect.Effect<void>

export interface Interface {
  /**
   * openforge: `background: false` starts a child a subagent tool call waits for (`Job.block`), which reports nothing.
   * `rerun`, for that call run again after a restart: the child is woken rather than run, so it takes a step only
   * when it has one to take (a rest, new input). The restart sweep resumes a suspended child itself, and one that has
   * answered by then is not asked again.
   */
  readonly start: (
    recovery: Recovery,
    options?: { readonly background?: boolean; readonly rerun?: boolean },
  ) => Effect.Effect<Job.Info>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SubagentJob") {}

const interruptOnCancel =
  (jobs: Job.Interface, execution: SessionExecution.Interface, id: SessionSchema.ID) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    effect.pipe(
      Effect.onInterrupt(() =>
        jobs.isCancelled(id).pipe(Effect.flatMap((cancelled) => (cancelled ? execution.interrupt(id) : Effect.void))),
      ),
    )

// Cancelling an idle held subagent stops its tree and settles the cancelled report (caller cancels only;
// quiet and teardown cancels leave no report). An active run is cancelled through its interruption path.
const cancelHook = (
  jobs: Job.Interface,
  execution: SessionExecution.Interface,
  id: SessionSchema.ID,
  stopTree?: StopTree,
) =>
  Effect.gen(function* () {
    if (yield* execution.isActive(id)) return
    // Only the real coordinator knows held idle subagents; a lightweight test double without the hook
    // leaves active cancellation to the run's interrupt handler.
    if (!execution.cancelIdleSubagent) return
    const info = yield* jobs.get(id)
    const quiet = info?.quiet === true
    const caller = !quiet && (yield* jobs.isCancelled(id))
    const stopping = CodeModeAgents.isStopping(id)
    const stop = stopping
      ? Effect.void
      : stopTree
        ? stopTree(id)
        : jobs.cancelSession(id, { quiet: true }).pipe(Effect.asVoid)
    yield* execution.cancelIdleSubagent(id, stop, { report: caller })
  })

export function start(
  jobs: Job.Interface,
  execution: SessionExecution.Interface,
  recovery: Recovery,
  options?: {
    readonly notificationID?: Job.Background["notificationID"]
    /** Restart recovery continues the child's interrupted turn. */
    readonly continued?: boolean
    /** openforge: false for a job whose parent's call still waits for it. */
    readonly background?: boolean
    /** openforge: the child's turn is started by a wake, and waited for. */
    readonly rerun?: boolean
    /** openforge: the child works already, and that turn settles the job; one that ended without it leaves no row. */
    readonly joined?: boolean
    readonly stopTree?: StopTree
  },
) {
  const id = recovery.childSessionID
  return jobs.start({
    id,
    type: "subagent",
    title: recovery.description,
    metadata: options?.notificationID === undefined ? {} : undefined,
    recovery,
    notificationID: options?.notificationID,
    background: options?.background ?? true,
    run: interruptOnCancel(
      jobs,
      execution,
      id,
    )(
      Effect.gen(function* () {
        if (options?.joined) {
          yield* execution.awaitIdle(id)
          // As below: with work of its own still running the child rests, and its job goes on.
          yield* jobs.awaitHeld(id)
          if (options.notificationID && (yield* jobs.currentGeneration(id))?.running)
            yield* jobs.completeBackground(options.notificationID)
          return ""
        }
        yield* options?.rerun
          ? execution.wake(id).pipe(Effect.andThen(execution.awaitIdle(id)))
          : execution.resume(id, { continued: options?.continued })
        // Held work keeps the job running across idle turns until its report is acknowledged or it is cancelled.
        yield* jobs.awaitHeld(id)
        return ""
      }),
    ),
    cancel: cancelHook(jobs, execution, id, options?.stopTree),
  })
}

/** Restores an unclaimed running subagent row after restart as a held job with its existing notification id. */
export function rehydrate(
  jobs: Job.Interface,
  execution: SessionExecution.Interface,
  recovery: Recovery,
  options: {
    readonly notificationID: Job.Background["notificationID"]
    readonly stopTree?: StopTree
  },
) {
  const id = recovery.childSessionID
  return jobs.rehydrate({
    id,
    type: "subagent",
    title: recovery.description,
    recovery,
    notificationID: options.notificationID,
    background: true,
    held: true,
    run: interruptOnCancel(jobs, execution, id)(jobs.awaitHeld(id).pipe(Effect.as(""))),
    cancel: cancelHook(jobs, execution, id, options.stopTree),
  })
}

const make = Effect.gen(function* () {
  const execution = yield* SessionExecution.Service
  const jobs = yield* Job.Service
  const sessions = yield* Session.Service
  const { stopTree } = SessionStopTree.make(sessions, jobs)
  // Jobs outlive the plugin that launched them. Fork with the global context too, rather
  // than retaining the caller's location.
  const context = yield* Effect.context<never>()

  return Service.of({
    start: (recovery, options) =>
      start(jobs, execution, recovery, { ...options, stopTree }).pipe(Effect.setContext(context)),
  })
})

export const layer = Layer.effect(Service, make)

export const node: LayerNode.Provider<Service, never, typeof Node.tags.values.global> = Node.makeGlobalNode({
  service: Service,
  layer,
  deps: [SessionExecution.node, Job.node, Session.node],
})
