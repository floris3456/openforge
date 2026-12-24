export * as SubagentJob from "./subagent-job.js"

import { Context, Effect, Layer } from "effect"
import { Node } from "@opencode/util/effect/app-node"
import type { LayerNode } from "@opencode/util/effect/layer-node"
import { Job } from "../job.js"
import { SessionExecution } from "./execution.js"

type Recovery = Extract<Job.Recovery, { kind: "subagent" }>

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

export function start(
  jobs: Job.Interface,
  execution: SessionExecution.Interface,
  recovery: Recovery,
  options: {
    readonly notificationID?: Job.Background["notificationID"]
    readonly background?: boolean
    readonly rerun?: boolean
    /** The child takes up the turn an earlier process left unfinished. */
    readonly continued?: boolean
    /** The child works already, and that turn settles the job; one that ended without it leaves no row. */
    readonly joined?: boolean
  } = {},
) {
  const id = recovery.childSessionID
  const { notificationID } = options
  const joined = execution.awaitIdle(id).pipe(
    Effect.andThen(jobs.currentGeneration(id)),
    Effect.flatMap((job) => (job?.running && notificationID ? jobs.completeBackground(notificationID) : Effect.void)),
  )
  return jobs.start({
    id,
    type: "subagent",
    title: recovery.description,
    metadata: notificationID === undefined ? {} : undefined,
    recovery,
    notificationID,
    background: options.background ?? true,
    run: (options.joined
      ? joined
      : options.rerun
        ? execution.wake(id).pipe(Effect.andThen(execution.awaitIdle(id)))
        : execution.resume(id, { continued: options.continued })
    ).pipe(
      // Only an explicit caller cancel releases the child's claim. A server shutdown
      // interrupts this job but must leave the child resumable on the next start.
      Effect.onInterrupt(() =>
        jobs.isCancelled(id).pipe(Effect.flatMap((cancelled) => (cancelled ? execution.interrupt(id) : Effect.void))),
      ),
      Effect.as(""),
    ),
  })
}

const make = Effect.gen(function* () {
  const execution = yield* SessionExecution.Service
  const jobs = yield* Job.Service
  // Jobs outlive the plugin that launched them. Fork with the global context too, rather
  // than retaining the caller's location.
  const context = yield* Effect.context<never>()

  return Service.of({
    start: (recovery, options) =>
      start(jobs, execution, recovery, { background: options?.background, rerun: options?.rerun }).pipe(
        Effect.setContext(context),
      ),
  })
})

export const layer = Layer.effect(Service, make)

export const node: LayerNode.Provider<Service, never, typeof Node.tags.values.global> = Node.makeGlobalNode({
  service: Service,
  layer,
  deps: [SessionExecution.node, Job.node],
})
