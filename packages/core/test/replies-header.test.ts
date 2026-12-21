import type { FileSystem } from "@opencode/core/filesystem"
import { describe, expect } from "bun:test"
import { AIError, TransportError } from "@opencode/ai/effect"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { SessionContinuity } from "@opencode/core/continuity"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Instance } from "@opencode/core/instance/service"
import { Job } from "@opencode/core/job"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import type { LocationServices } from "@opencode/core/location-services"
import { Model } from "@opencode/core/model"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionRunner } from "@opencode/core/session/runner/index"
import { SessionSchema } from "@opencode/core/session/schema"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { SubagentJob } from "@opencode/core/session/subagent-job"
import { SubagentProject } from "@opencode/core/session/execution/subagent-project"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { asc, eq } from "drizzle-orm"
import { Context, DateTime, Deferred, Effect, Layer, Schema, Scope } from "effect"
import { testEffect } from "./lib/effect"

// Workspace spec `docs/specs/replies-to-parent.md`: a subagent's reply reaches its parent, and wakes it, only when its
// first line opens with a header (`[parent: done]`, `blocked`, `decision`, `question`), even while the subagent's own
// work runs. A failure and the person's stop reach it whatever the reply says; a reply without a header reaches no one,
// but a subagent that ends with it and nothing running leaves its parent a silent note for its next request. A decision's
// recommendation reads as a suggestion. Outside a project, every finish reaches the parent as before.
// Each test runs a planner → lead → worker tree on the real execution, its runner a script, and counts each chat's
// drains: its wakes.

const services = LayerNode.group([
  Database.node,
  Bus.node,
  SessionStore.node,
  SessionInbox.node,
  SessionProjector.node,
  Job.node,
])
const it = testEffect(AppNodeBuilder.build(services))

type SessionID = SessionSchema.ID
type Script = (sessionID: SessionID) => Effect.Effect<void, SessionRunner.RunError>

describe("replies to the parent: a reply without a header", () => {
  it.effect("reaches no one while its lead's worker runs; the worker's finish wakes its idle lead, saying so", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      const t = yield* tree(h, "plain")
      const done = yield* h.work(t.worker, "Door kit done.")
      yield* h.turn(t.lead, () => h.say(t.lead, answer("Told the worker to use oak.")))
      expect(h.wakes(t.planner)).toBe(0)
      expect(yield* SessionInbox.list(h.db, t.planner)).toEqual([])

      yield* Deferred.succeed(done, undefined)
      yield* h.jobs.wait({ id: t.worker })
      yield* h.idle(t.worker, t.lead, t.planner)
      yield* settle
      yield* h.idle(t.lead)
      // Its lead, idle with nothing else running, is woken by it (task pjr42pjdptww), told the worker ended without a
      // header, with its reply.
      expect(h.wakes(t.lead)).toBe(2)
      const [woken] = yield* h.read(t.lead)
      expect(woken).toMatchObject({ type: "synthetic", description: "Door kit · no header" })
      expect(text(woken)).toContain(
        "Door kit ended without a [parent: …] header, and nothing else of yours is running.",
      )
      expect(text(woken)).toContain("Door kit done.")
      // Its background job is settled all the same: nothing of the worker's is left running or waiting to be delivered.
      expect(yield* h.jobs.pendingBackground).toEqual([])
      expect(yield* h.jobs.runningBackground).toEqual([])
    }),
  )
})

describe("replies to the parent: an idle subagent without a header", () => {
  it.effect("leaves the planner a silent note, taken in at its next request, without waking it", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      const t = yield* tree(h, "idle")
      yield* h.turn(t.lead, () => h.say(t.lead, answer("All four doors fitted.")))
      yield* settle
      expect(h.wakes(t.planner)).toBe(0)
      const [note] = yield* SessionInbox.list(h.db, t.planner)
      expect(note).toMatchObject({
        type: "synthetic",
        delivery: "steer",
        payload: {
          text: IDLE("Scene lead"),
          description: "Scene lead · idle",
          reminder: true,
          metadata: { source: "subagent", childID: t.lead, silent: true },
        },
      })

      yield* h.turn(t.planner, () => Effect.void)
      expect(h.wakes(t.planner)).toBe(1)
      expect((yield* h.read(t.planner)).map(text)).toEqual([IDLE("Scene lead")])
      expect(yield* SessionInbox.list(h.db, t.planner)).toEqual([])
      expect(yield* h.jobs.pendingBackground).toEqual([])
    }),
  )

  it.effect("leaves no note while its own work still runs", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      const t = yield* tree(h, "idle_running")
      yield* h.work(t.worker)
      yield* h.turn(t.lead, () => h.say(t.lead, answer("Waiting on the doors.")))
      expect(h.wakes(t.planner)).toBe(0)
      expect(yield* SessionInbox.list(h.db, t.planner)).toEqual([])
    }),
  )
})

describe("replies to the parent: a header", () => {
  for (const kind of ["done", "blocked", "decision", "question"] as const)
    it.effect(`[parent: ${kind}] wakes the planner once while the lead's worker runs, shown once as "· ${kind}"`, () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const t = yield* tree(h, `header_${kind}`)
        yield* h.work(t.worker)
        yield* h.turn(t.lead, () => h.say(t.lead, answer(`[parent: ${kind}] The GPU lock is held.\n\nDetails follow.`)))
        yield* h.idle(t.planner)

        expect(h.wakes(t.planner)).toBe(1)
        const [report] = yield* h.read(t.planner)
        expect(report).toMatchObject({
          type: "synthetic",
          text: [
            `<background-result kind="subagent" sessionID="${t.lead}" state="running" description="Scene lead">`,
            // A decision's recommendation is the child's suggestion, not a fact.
            ...(kind === "decision" ? ["Suggested, not verified:", ""] : []),
            "The GPU lock is held.",
            "",
            "Details follow.",
            "",
            "Background work still running:",
            `- subagent (worker, sessionID: ${t.worker}): Door kit`,
            "</background-result>",
          ].join("\n"),
          description: `Scene lead · ${kind}`,
          metadata: { source: "subagent", childID: t.lead, state: "completed", reply: kind },
        })
      }),
    )

  it.effect("on the first line only, in any case, and means nothing in a top chat", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      const t = yield* tree(h, "placement")
      yield* h.turn(t.lead, () => h.say(t.lead, answer("Progress so far.\n[parent: done] not a header here")))
      expect(h.wakes(t.planner)).toBe(0)
      yield* h.turn(t.lead, () => h.say(t.lead, answer("[Parent: Done] All set.")))
      yield* h.idle(t.planner)
      expect(h.wakes(t.planner)).toBe(1)

      yield* h.turn(t.planner, () => h.say(t.planner, answer("[parent: done] Nothing above me.")))
      expect(h.wakes(t.planner)).toBe(2)
    }),
  )
})

describe("replies to the parent: what reaches it whatever the reply says", () => {
  it.effect("a lead that fails or that the person stops while its worker runs wakes the planner", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      const failed = yield* tree(h, "failed")
      yield* h.work(failed.worker)
      yield* h.turn(failed.lead, () =>
        Effect.fail(
          new AIError({
            reason: new TransportError({ message: "Disconnected", transport: "http", operation: "request" }),
          }),
        ),
      )
      yield* h.idle(failed.planner)
      expect(h.wakes(failed.planner)).toBe(1)
      expect(text((yield* h.read(failed.planner))[0])).toContain('state="error"')

      const stopped = yield* tree(h, "person_stop")
      yield* h.work(stopped.worker)
      const started = yield* h.block(stopped.lead)
      yield* h.execution.wake(stopped.lead)
      yield* Deferred.await(started)
      expect(yield* h.execution.interrupt(stopped.lead)).toBe(true)
      yield* h.idle(stopped.lead, stopped.planner)
      expect(h.wakes(stopped.planner)).toBe(1)
      expect(text((yield* h.read(stopped.planner))[0])).toContain('state="cancelled"')
    }),
  )

  it.effect("the planner's stop of its lead and the lead's worker reaches neither the planner nor the lead", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      const t = yield* tree(h, "parent_stop")
      yield* h.work(t.worker)
      const started = yield* h.block(t.lead)
      yield* h.execution.wake(t.lead)
      yield* Deferred.await(started)

      // As the planner's interrupt tool stops a chat: its jobs, its execution, then each chat below it.
      for (const sessionID of [t.lead, t.worker]) {
        yield* h.jobs.cancelSession(sessionID)
        yield* h.execution.interrupt(sessionID, { parent: true })
        yield* h.jobs.cancelSession(sessionID)
      }
      yield* h.idle(t.worker, t.lead, t.planner)
      yield* settle

      expect(h.wakes(t.planner)).toBe(0)
      expect(h.wakes(t.lead)).toBe(1)
      expect(yield* SessionInbox.list(h.db, t.planner)).toEqual([])
      expect(yield* SessionInbox.list(h.db, t.lead)).toEqual([])
    }),
  )
})

describe("replies to the parent: outside a project", () => {
  it.effect("every finish reaches the parent and wakes it, as before, header or none", () =>
    Effect.gen(function* () {
      const h = yield* harness({ project: false })
      const t = yield* tree(h, "outside")
      yield* h.work(t.worker)
      yield* h.turn(t.lead, () => h.say(t.lead, answer("Told the worker to use oak.")))
      yield* h.idle(t.planner)
      expect(h.wakes(t.planner)).toBe(1)
      const [report] = yield* h.read(t.planner)
      expect(report).toMatchObject({ description: "Scene lead", metadata: { source: "subagent", state: "completed" } })
      expect(text(report)).toContain("Told the worker to use oak.")
      expect(report?.metadata?.silent).toBeUndefined()

      yield* h.turn(t.lead, () => h.say(t.lead, answer("[parent: done] Oak it is.")))
      yield* h.idle(t.planner)
      expect(h.wakes(t.planner)).toBe(2)
    }),
  )
})

describe("replies to the parent: replay", () => {
  // 4 leads with 3 workers each. Each minute of an hour one worker finishes a round with `[parent: done]`, which wakes
  // its lead; its lead answers without a header with the worker's next round, 5 rounds in all, and with
  // `[parent: done]` once its last worker's fifth round is in. Only those 4 replies reach the planner.
  it.effect("60 worker reports in an hour wake the planner only for its 4 leads' headed finishes", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      const planner = id("ses_replay_planner")
      yield* seed(h, [planner], { agent: "planner" })
      const leads = Array.from({ length: 4 }, (_, lead) => id(`ses_replay_lead_${lead}`))
      yield* Effect.forEach(leads, (lead, index) =>
        seed(h, [lead], { parent_id: planner, agent: "lead", title: `Lead ${index}` }),
      )
      const workers = leads.flatMap((lead, index) =>
        Array.from({ length: 3 }, (_, worker) => ({ lead, id: id(`ses_replay_worker_${index}_${worker}`) })),
      )
      yield* Effect.forEach(workers, (worker, index) =>
        seed(h, [worker.id], { parent_id: worker.lead, agent: "worker", title: `Worker ${index}` }),
      )
      const rounds = new Map<SessionID, number>()
      const gates = new Map<SessionID, Deferred.Deferred<void>>()
      const start = (worker: (typeof workers)[number]) =>
        Effect.gen(function* () {
          const gate = yield* Deferred.make<void>()
          gates.set(worker.id, gate)
          h.scripts.set(worker.id, () =>
            Deferred.await(gate).pipe(
              Effect.andThen(h.say(worker.id, answer(`[parent: done] Round ${rounds.get(worker.id)} done.`))),
            ),
          )
          yield* SubagentJob.start(h.jobs, h.execution, {
            kind: "subagent",
            parentSessionID: worker.lead,
            childSessionID: worker.id,
            agent: "worker",
            description: "Kit",
          })
        })
      const reported: Array<(typeof workers)[number]> = []
      for (const lead of leads)
        h.scripts.set(lead, () =>
          Effect.gen(function* () {
            const next = reported.filter((worker) => worker.lead === lead)
            reported.splice(0, reported.length, ...reported.filter((worker) => worker.lead !== lead))
            yield* Effect.forEach(next, (worker) =>
              Effect.gen(function* () {
                yield* h.jobs.wait({ id: worker.id })
                if ((rounds.get(worker.id) ?? 0) >= 5) return
                rounds.set(worker.id, (rounds.get(worker.id) ?? 0) + 1)
                yield* start(worker)
              }),
            )
            const finished = workers
              .filter((worker) => worker.lead === lead)
              .every((worker) => (rounds.get(worker.id) ?? 0) >= 5 && !gates.has(worker.id))
            yield* h.say(lead, answer(finished ? "[parent: done] Every kit is done." : "Next round sent."))
          }),
        )
      yield* Effect.forEach(workers, (worker) =>
        Effect.sync(() => rounds.set(worker.id, 1)).pipe(Effect.andThen(start(worker))),
      )
      yield* h.until(() => workers.every((worker) => h.wakes(worker.id) === 1))
      for (let minute = 0; minute < 60; minute++) {
        const worker = workers[minute % workers.length]!
        reported.push(worker)
        const gate = gates.get(worker.id)!
        // A worker on its last round is done once it reports.
        if ((rounds.get(worker.id) ?? 0) >= 5) gates.delete(worker.id)
        yield* Deferred.succeed(gate, undefined)
        yield* h.jobs.wait({ id: worker.id })
        yield* h.idle(worker.lead, planner)
        yield* settle
        yield* h.idle(planner)
      }
      expect(leads.map((lead) => h.wakes(lead))).toEqual([15, 15, 15, 15])
      expect(h.wakes(planner)).toBe(4)
    }),
  )
})

// The harness: the real execution and reports, a scripted runner that reads the chat's inbox and runs its script.

const model = { id: Model.ID.make("model"), providerID: Provider.ID.make("provider") }

/** Real macrotasks, so forked fibers and timers TestClock released run between steps. */
const settle = Effect.gen(function* () {
  for (let round = 0; round < 5; round++) yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 1)))
})

/** The silent note an idle subagent without a header leaves its parent. */
const IDLE = (title: string) => `${title} is idle; its last reply is in its log.`

const harness = Effect.fnUntraced(function* (options: { readonly project?: boolean } = {}) {
  const database = yield* Database.Service
  const bus = yield* Bus.Service
  const inbox = yield* SessionInbox.Service
  const jobs = yield* Job.Service
  const drains = new Map<SessionID, number>()
  const scripts = new Map<SessionID, Script>()
  const context = yield* buildExecution(yield* Scope.Scope, options.project ?? true, ({ sessionID }) =>
    Effect.gen(function* () {
      drains.set(sessionID, (drains.get(sessionID) ?? 0) + 1)
      yield* SessionInbox.promote(database.db, bus, sessionID, "input").pipe(
        Effect.provideService(SessionInbox.Service, inbox),
      )
      const script = scripts.get(sessionID)
      if (script) yield* script(sessionID)
    }),
  )
  const execution = Context.get(context, SessionExecution.Service)
  const wakes = (sessionID: SessionID) => drains.get(sessionID) ?? 0
  const idle = (...sessionIDs: SessionID[]) =>
    Effect.forEach(sessionIDs, (sessionID) => execution.awaitIdle(sessionID), { discard: true })
  const until = Effect.fnUntraced(function* (condition: () => boolean) {
    const deadline = performance.now() + 10_000
    while (!condition()) {
      if (performance.now() > deadline) return yield* Effect.die(new Error("condition never held"))
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 1)))
    }
  })
  /** A message at the chat's next sequence, as a step records one. */
  const say = (sessionID: SessionID, message: SessionMessage.Info) =>
    Effect.gen(function* () {
      const seq = (yield* Bus.latestSequence(database.db, sessionID)) + 1
      yield* Bus.reserveSequence(database.db, sessionID, seq)
      const { id: _, type, ...data } = encodeMessage(message)
      yield* database.db
        .insert(SessionMessageTable)
        .values({ id: message.id, session_id: sessionID, type, seq, time_created: 0, data })
        .run()
        .pipe(Effect.orDie)
    })
  /** One turn of `sessionID` running `script`; what it woke has started. */
  const turn = Effect.fnUntraced(function* (sessionID: SessionID, script: Script) {
    scripts.set(sessionID, script)
    yield* execution.wake(sessionID)
    yield* execution.awaitIdle(sessionID)
    scripts.delete(sessionID)
    yield* settle
  })
  return {
    db: database.db,
    jobs,
    inbox,
    execution,
    scripts,
    wakes,
    idle,
    until,
    say,
    turn,
    /** A worker started as its lead's background subagent, working until the answer resolves. */
    work: Effect.fnUntraced(function* (worker: SessionID, last = "Done.") {
      const done = yield* Deferred.make<void>()
      scripts.set(worker, () => Deferred.await(done).pipe(Effect.andThen(say(worker, answer(last)))))
      const row = yield* database.db.select().from(SessionTable).where(eq(SessionTable.id, worker)).get()
      yield* SubagentJob.start(jobs, execution, {
        kind: "subagent",
        parentSessionID: row?.parent_id ?? worker,
        childSessionID: worker,
        agent: "worker",
        description: row?.title ?? "Worker",
      })
      yield* until(() => wakes(worker) === 1)
      return done
    }),
    /** A script that holds the chat's next turn open, until it is stopped; resolves once that turn runs. */
    block: Effect.fnUntraced(function* (sessionID: SessionID) {
      const started = yield* Deferred.make<void>()
      scripts.set(sessionID, () =>
        Effect.sync(() => scripts.delete(sessionID)).pipe(
          Effect.andThen(Deferred.succeed(started, undefined)),
          Effect.andThen(Effect.never),
        ),
      )
      return started
    }),
    /** What the chat's turns took in, oldest first. */
    read: Effect.fnUntraced(function* (sessionID: SessionID) {
      const rows = yield* database.db
        .select()
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.session_id, sessionID))
        .orderBy(asc(SessionMessageTable.seq))
        .all()
        .pipe(Effect.orDie)
      return (yield* SessionHistory.decodeMessageRows(database.db, rows)).filter(
        (message): message is SessionMessage.Synthetic => message.type === "synthetic",
      )
    }),
  }
})

type Harness = Effect.Success<ReturnType<typeof harness>>

/** A planner (agent `planner`) over a lead over a worker. */
const tree = Effect.fnUntraced(function* (h: Harness, name: string) {
  const planner = id(`ses_${name}_planner`)
  const lead = id(`ses_${name}_lead`)
  const worker = id(`ses_${name}_worker`)
  yield* seed(h, [planner], { agent: "planner" })
  yield* seed(h, [lead], { parent_id: planner, agent: "lead", title: "Scene lead" })
  yield* seed(h, [worker], { parent_id: lead, agent: "worker", title: "Door kit" })
  return { planner, lead, worker }
})

/** The real execution on the harness services; its runner is `drain`. */
function buildExecution(
  scope: Scope.Scope,
  project: boolean,
  drain: (input: Parameters<SessionRunner.Interface["drain"]>[0]) => Effect.Effect<void, SessionRunner.RunError>,
) {
  return Effect.gen(function* () {
    const database = yield* Database.Service
    const bus = yield* Bus.Service
    const store = yield* SessionStore.Service
    const jobs = yield* Job.Service
    const inbox = yield* SessionInbox.Service
    const runner = Layer.succeed(
      SessionRunner.Service,
      SessionRunner.Service.of({
        drain: (input) => drain(input).pipe(Effect.as(SessionRunner.DrainResult.Complete())),
      }),
    )
    const locations = Layer.effect(
      LocationServiceMap.Service,
      LocationServiceMap.make(
        () =>
          // The tree only needs the runner from the Location graph.
          // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
          runner as unknown as Layer.Layer<LocationServices, FileSystem.DirectoryNotFoundError>,
      ),
    )
    return yield* Layer.buildWithScope(
      SessionExecution.layer.pipe(
        Layer.provide(Layer.succeed(Database.Service, database)),
        Layer.provide(Layer.succeed(Bus.Service, bus)),
        Layer.provide(Layer.succeed(SessionStore.Service, store)),
        Layer.provide(Layer.succeed(SessionInbox.Service, inbox)),
        Layer.provide(Layer.succeed(Job.Service, jobs)),
        Layer.provide(SessionContinuity.noopLayer),
        Layer.provide(Layer.succeed(SubagentProject.Service, SubagentProject.fixed(project))),
        Layer.provide(
          AppNodeBuilder.build(Instance.node, [LocationServiceMap.node.replace(locations)]).pipe(Layer.fresh),
        ),
      ),
      scope,
    )
  })
}

function seed(
  h: Pick<Harness, "db">,
  sessionIDs: ReadonlyArray<SessionID>,
  values: { readonly parent_id?: SessionID; readonly title?: string; readonly agent: string },
) {
  return Effect.gen(function* () {
    yield* h.db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* h.db
      .insert(SessionTable)
      .values(
        sessionIDs.map((sessionID) => ({
          id: sessionID,
          project_id: Project.ID.global,
          slug: sessionID,
          directory: "/project",
          title: values.title ?? sessionID,
          version: "test",
          ...(values.parent_id ? { parent_id: values.parent_id } : {}),
          agent: Agent.ID.make(values.agent),
        })),
      )
      .run()
      .pipe(Effect.orDie)
  })
}

function id(value: string): SessionID {
  return SessionSchema.ID.make(value)
}

const encodeMessage = Schema.encodeSync(SessionMessage.Info)

function answer(value: string) {
  return SessionMessage.Assistant.make({
    id: SessionMessage.ID.create(),
    type: "assistant",
    agent: Agent.ID.make("lead"),
    model,
    content: [SessionMessage.AssistantText.make({ type: "text", text: value })],
    time: { created: DateTime.makeUnsafe(0), completed: DateTime.makeUnsafe(1) },
  })
}

function text(message: SessionMessage.Synthetic | SessionInbox.Info | undefined) {
  if (message === undefined) return ""
  if ("payload" in message) return message.type === "synthetic" ? message.payload.text : ""
  return message.text
}
