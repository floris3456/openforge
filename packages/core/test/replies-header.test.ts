import type { FileSystem } from "@opencode/core/filesystem"
import { Database as Sqlite } from "bun:sqlite"
import { describe, expect } from "bun:test"
import { AIError } from "@opencode/ai/effect"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { SessionContinuity } from "@opencode/core/continuity"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { App } from "@opencode/core/app"
import { Config } from "@opencode/core/config"
import { ConfigGlobal } from "@opencode/core/config/global"
import { Instance } from "@opencode/core/instance/service"
import { Job } from "@opencode/core/job"
import { makeLocationServiceMap } from "./fixture/location-service-map"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import type { LocationServices } from "@opencode/core/location-services"
import { Model } from "@opencode/core/model"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionEvent } from "@opencode/core/session/event"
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
import { Document, Info, type Entry } from "@opencode/schema/config"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { asc, eq } from "drizzle-orm"
import { Context, DateTime, Deferred, Effect, Layer, Schema, Scope, Stream } from "effect"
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

// Task pjr42pjdptww: a parent that gave work, has heard nothing of it since and runs nothing else is woken by its end
// without a header, whatever started the subagent's last turn, and only then.
describe("replies to the parent: an end without a header that nobody else would tell", () => {
  const unheaded = (message: SessionMessage.Synthetic | undefined) =>
    text(message).includes("ended without a [parent: …] header, and nothing else of yours is running.")

  it.effect(
    "a worker its own command woke answers its lead's work: its lead is woken once, later ends stay quiet",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const t = yield* tree(h, "own_turn")
        const done = yield* h.work(t.worker, "Started the tests.")
        const tests = yield* h.shell(t.worker)
        yield* Deferred.succeed(done, undefined)
        yield* h.jobs.wait({ id: t.worker })
        yield* h.idle(t.worker)
        yield* settle
        // Its tests run on: nothing for the lead yet.
        expect(h.wakes(t.lead)).toBe(0)
        expect(yield* SessionInbox.list(h.db, t.lead)).toEqual([])

        // Asked how it goes by the lead (its job), then by the person, while the tests run: the answers stay in its chat.
        yield* Deferred.succeed(yield* h.work(t.worker, "Half of them passed."), undefined)
        yield* h.jobs.wait({ id: t.worker })
        yield* h.turn(t.worker, () => h.say(t.worker, answer("Half of them passed.")))
        expect(h.wakes(t.lead)).toBe(0)

        yield* tests
        yield* h.turn(t.worker, () => h.say(t.worker, answer("The tests pass.")))
        yield* h.idle(t.lead)
        expect(h.wakes(t.lead)).toBe(1)
        const [woken] = yield* h.read(t.lead)
        expect(unheaded(woken)).toBe(true)
        expect(text(woken)).toContain("The tests pass.")

        // The board's news wakes the worker later, and the person asks it something: the lead has had its answer.
        for (const said of ["Noted.", "It's oak."]) yield* h.turn(t.worker, () => h.say(t.worker, answer(said)))
        yield* h.idle(t.lead)
        expect(h.wakes(t.lead)).toBe(1)
        // The lead's next work is new.
        yield* Deferred.succeed(yield* h.work(t.worker, "That too."), undefined)
        yield* h.jobs.wait({ id: t.worker })
        yield* h.idle(t.lead)
        expect(h.wakes(t.lead)).toBe(2)
      }),
  )

  it.effect("a worker that ends in its lead's last step wakes the lead as that turn ends, and nobody above it", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      const t = yield* tree(h, "last_step")
      const done = yield* h.work(t.worker, "Door kit done.")
      // The lead works for the planner; its worker ends while it writes its own last words.
      const last = yield* h.work(
        t.lead,
        "I wait for the door kit.",
        Effect.gen(function* () {
          h.scripts.delete(t.lead)
          yield* Deferred.succeed(done, undefined)
          yield* h.jobs.wait({ id: t.worker })
          yield* h.idle(t.worker)
          expect(yield* SessionInbox.list(h.db, t.lead)).toMatchObject([
            { payload: { text: IDLE("Door kit"), metadata: { silent: true } } },
          ])
        }),
      )
      yield* Deferred.succeed(last, undefined)
      yield* h.jobs.wait({ id: t.lead })
      yield* h.idle(t.lead, t.planner)
      yield* settle
      expect(h.wakes(t.lead)).toBe(2)
      expect((yield* h.read(t.lead)).map(text)).toEqual([IDLE("Door kit")])
      // The lead's turn was not its end: the worker's was still unread.
      expect(h.wakes(t.planner)).toBe(0)
    }),
  )

  it.effect("two workers that end one after the other, or at once, wake their lead, which reads both", () =>
    Effect.gen(function* () {
      for (const together of [false, true]) {
        const h = yield* harness()
        const t = yield* tree(h, `two_${together}`)
        const other = id(`ses_two_${together}_other`)
        yield* seed(h, [other], { parent_id: t.lead, agent: "worker", title: "Window kit" })
        const [first, second] = [yield* h.work(t.worker, "Doors done."), yield* h.work(other, "Windows done.")]
        yield* Deferred.succeed(first, undefined)
        if (!together) {
          yield* h.jobs.wait({ id: t.worker })
          yield* h.idle(t.worker)
          yield* settle
          expect(h.wakes(t.lead)).toBe(0)
        }
        yield* Deferred.succeed(second, undefined)
        yield* h.jobs.wait({ id: t.worker })
        yield* h.jobs.wait({ id: other })
        yield* h.idle(t.worker, other, t.lead)
        yield* settle
        yield* h.idle(t.lead)
        const read = yield* h.read(t.lead)
        expect(read.map((message) => message.metadata?.childID).toSorted()).toEqual([other, t.worker].toSorted())
        expect(h.wakes(t.lead)).toBeGreaterThanOrEqual(1)
        expect(h.wakes(t.lead)).toBeLessThanOrEqual(together ? 2 : 1)
        expect(yield* SessionInbox.list(h.db, t.lead)).toEqual([])
      }
    }),
  )

  it.effect("new work counts from when it's given, also when the lead reads the last end's note after that", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      const t = yield* tree(h, "again")
      const other = yield* h.shell(t.lead)
      yield* Deferred.succeed(yield* h.work(t.worker, "Doors done."), undefined)
      yield* h.jobs.wait({ id: t.worker })
      yield* h.idle(t.worker)
      // The worker takes up new work of its lead, whose next request then reads the note of the work before.
      const tests = yield* h.shell(t.worker)
      yield* Deferred.succeed(yield* h.work(t.worker, "Testing."), undefined)
      yield* h.jobs.wait({ id: t.worker })
      yield* h.turn(t.lead, () => h.say(t.lead, answer("I wait.")))
      expect((yield* h.read(t.lead)).map(text)).toEqual([IDLE("Door kit")])
      yield* other
      yield* tests
      yield* h.turn(t.worker, () => h.say(t.worker, answer("The tests pass.")))
      yield* h.idle(t.lead)
      expect(h.wakes(t.lead)).toBe(2)
      expect(text((yield* h.read(t.lead)).at(-1))).toContain("The tests pass.")
    }),
  )

  it.effect(
    "a worker whose end waited behind another's turn is told when that turn ends without a word for the lead",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const t = yield* tree(h, "behind")
        const other = id("ses_behind_other")
        yield* seed(h, [other], { parent_id: t.lead, agent: "worker", title: "Window kit" })
        yield* h.turn(other, () =>
          Effect.gen(function* () {
            const done = yield* h.work(t.worker, "Doors done.")
            yield* Deferred.succeed(done, undefined)
            yield* h.jobs.wait({ id: t.worker })
            yield* h.idle(t.worker)
            expect(h.wakes(t.lead)).toBe(0)
            yield* h.say(other, answer("The windows are blue."))
          }),
        )
        yield* h.idle(t.lead)
        expect(h.wakes(t.lead)).toBe(1)
        expect((yield* h.read(t.lead)).map((message) => message.metadata?.childID)).toContain(t.worker)
      }),
  )

  it.effect("stays quiet for a lead whose own command runs, and for one the person stopped", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      const waits = yield* tree(h, "own_command")
      yield* h.shell(waits.lead)
      yield* Deferred.succeed(yield* h.work(waits.worker, "Doors done."), undefined)
      yield* h.jobs.wait({ id: waits.worker })
      yield* h.idle(waits.worker)
      yield* settle
      expect(h.wakes(waits.lead)).toBe(0)
      expect((yield* SessionInbox.list(h.db, waits.lead)).map(text)).toEqual([IDLE("Door kit")])

      const t = yield* tree(h, "stopped_lead")
      const done = yield* h.work(t.worker, "Doors done.")
      const started = yield* h.block(t.lead)
      yield* h.execution.wake(t.lead)
      yield* Deferred.await(started)
      yield* h.execution.interrupt(t.lead)
      yield* h.idle(t.lead)
      yield* Deferred.succeed(done, undefined)
      yield* h.jobs.wait({ id: t.worker })
      yield* h.idle(t.worker)
      yield* settle
      expect(h.wakes(t.lead)).toBe(1)
      expect((yield* SessionInbox.list(h.db, t.lead)).map(text)).toEqual([IDLE("Door kit")])
    }),
  )

  // A second harness on the same store is the service after a restart: what the first held in memory is gone.
  it.effect("still knows after a restart that a lead waits, and which note it hasn't read", () =>
    Effect.gen(function* () {
      const before = yield* harness()
      const waits = yield* tree(before, "restart_waits")
      const tests = yield* before.shell(waits.worker)
      yield* Deferred.succeed(yield* before.work(waits.worker, "Started the tests."), undefined)
      yield* before.jobs.wait({ id: waits.worker })
      yield* before.idle(waits.worker)
      const noted = yield* tree(before, "restart_noted")
      const other = id("ses_restart_noted_other")
      yield* seed(before, [other], { parent_id: noted.lead, agent: "worker", title: "Window kit" })
      const command = yield* before.shell(noted.lead)
      yield* Deferred.succeed(yield* before.work(noted.worker, "Doors done."), undefined)
      yield* before.jobs.wait({ id: noted.worker })
      yield* before.idle(noted.worker)
      yield* settle
      expect([before.wakes(waits.lead), before.wakes(noted.lead)]).toEqual([0, 0])
      yield* tests
      yield* command

      const h = yield* harness()
      yield* h.turn(waits.worker, () => h.say(waits.worker, answer("The tests pass.")))
      yield* h.idle(waits.lead)
      expect(h.wakes(waits.lead)).toBe(1)
      expect(text((yield* h.read(waits.lead)).at(-1))).toContain("The tests pass.")
      yield* h.turn(other, () => h.say(other, answer("The windows are blue.")))
      yield* h.idle(noted.lead)
      expect(h.wakes(noted.lead)).toBe(1)
      expect((yield* h.read(noted.lead)).map((message) => message.metadata?.childID)).toContain(noted.worker)
    }),
  )

  it.effect("costs a turn no statement, but for one look into the database after a start", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      const t = yield* tree(h, "statements")
      const alone = id("ses_statements_alone")
      yield* seed(h, [alone], { agent: "build" })
      const asked = yield* statements
      /** Those that look for a mark or for notes, since the last look. */
      const looks = () =>
        asked.splice(0).filter((sql) => sql.includes('"kv"') || /json_extract\([^)]*"payload"/.test(sql)).length
      yield* h.turn(alone, () => h.say(alone, answer("First.")))
      expect(looks()).toBe(2)
      yield* h.turn(alone, () => h.say(alone, answer("Second.")))
      expect(looks()).toBe(0)
      yield* h.turn(t.worker, () => h.say(t.worker, answer("[parent: done] Doors done.")))
      yield* h.idle(t.lead)
      // The first report since the start looks once for what each subagent's last one listed (`SubagentListed`).
      expect(looks()).toBe(1)
      yield* h.turn(t.worker, () => h.say(t.worker, answer("Noted.")))
      yield* h.turn(t.worker, () => h.say(t.worker, answer("[parent: done] Windows done.")))
      yield* h.idle(t.lead)
      expect(looks()).toBe(0)
    }),
  )

  it.effect("each level is woken once, and no one is woken by its parent's end", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      const t = yield* tree(h, "levels")
      const done = yield* h.work(t.worker, "Doors done.")
      yield* Deferred.succeed(yield* h.work(t.lead, "The worker is on it."), undefined)
      yield* h.jobs.wait({ id: t.lead })
      yield* h.idle(t.lead)
      expect(h.wakes(t.planner)).toBe(0)
      // The lead, woken by the worker, ends without a header too, and so does the planner.
      h.scripts.set(t.lead, () => h.say(t.lead, answer("So the doors are done.")))
      h.scripts.set(t.planner, () => h.say(t.planner, answer("Good.")))
      yield* Deferred.succeed(done, undefined)
      yield* h.jobs.wait({ id: t.worker })
      for (let round = 0; round < 3; round++) {
        yield* h.idle(t.worker, t.lead, t.planner)
        yield* settle
      }
      expect([h.wakes(t.worker), h.wakes(t.lead), h.wakes(t.planner)]).toEqual([1, 2, 1])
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
            reason: new AIError.Network({ message: "Disconnected", transport: "http", operation: "request" }),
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

// Workspace spec `docs/specs/replies-to-person.md`: a top-level chat's reply that opens with `[person: …]` goes out with
// the event that ends its turn, behind the flag `replies_to_person`, on unless global config turns it off, at once.
describe("replies to the person", () => {
  const off = new Document({ type: "document", info: new Info({ experimental: { replies_to_person: false } }) })
  const open = Effect.fnUntraced(function* (name: string, options: Parameters<typeof harness>[0] = {}) {
    const h = yield* harness({ config: () => [], ...options })
    const t = yield* tree(h, name)
    const bus = yield* Bus.Service
    const ends: (typeof SessionEvent.Execution.Succeeded.Type)["data"][] = []
    yield* bus.subscribe([SessionEvent.Execution.Succeeded]).pipe(
      Stream.runForEach((event) => Effect.sync(() => void ends.push(event.data))),
      Effect.forkScoped({ startImmediately: true }),
    )
    const say = (sessionID: SessionID, ...replies: string[]) =>
      Effect.gen(function* () {
        const messages = replies.map(answer)
        yield* h.turn(sessionID, () => Effect.forEach(messages, (message) => h.say(sessionID, message)))
        return { end: ends.at(-1), id: messages.at(-1)?.id }
      })
    return { h, t, ends, say }
  })

  // A chat that was told of the label Decision writes it until its next compaction.
  for (const [written, kind] of [
    ["done", "done"],
    ["look", "look"],
    ["question", "question"],
    ["decision", "question"],
    ["blocked", "blocked"],
  ] as const)
    it.effect(`[person: ${written}] goes out once with its line and its message, while a shell still runs`, () =>
      Effect.gen(function* () {
        const { h, t, ends, say } = yield* open(`person_${written}`)
        yield* h.shell(t.planner)
        const said = yield* say(t.planner, `[Person: ${written}]  The doors are oak.\n\nMore below.`)
        expect(said.end).toEqual({
          sessionID: t.planner,
          reply: { kind, messageID: said.id!, line: "The doors are oak." },
        })
        expect(ends).toHaveLength(1)
      }),
    )

  it.effect("a reply without a label ends its turn as before, and so does a subagent's or one outside a project", () =>
    Effect.gen(function* () {
      const { t, say } = yield* open("person_plain")
      for (const text of ["The doors are oak.", "[parent: done] The doors.", "So:\n[person: done] The doors."])
        expect((yield* say(t.planner, text)).end).toEqual({ sessionID: t.planner })
      expect((yield* say(t.lead, "[person: done] The doors.")).end).toEqual({ sessionID: t.lead })
      const outside = yield* open("person_outside", { project: false })
      expect((yield* outside.say(outside.t.planner, "[person: done] The doors.")).end).toEqual({
        sessionID: outside.t.planner,
      })
    }),
  )

  it.effect("with the flag off nothing is read, in force from the next turn on", () =>
    Effect.gen(function* () {
      const state = { entries: [off] as Entry[] }
      const { t, say } = yield* open("person_switch", { config: () => state.entries })
      expect((yield* say(t.planner, "[person: done] The doors.")).end).toEqual({ sessionID: t.planner })
      state.entries = []
      expect((yield* say(t.planner, "[person: done] The doors.")).end).toHaveProperty("reply.kind", "done")
      state.entries = [off]
      expect((yield* say(t.planner, "[person: done] The doors.")).end).toEqual({ sessionID: t.planner })
    }),
  )

  it.effect("a turn without a label after a done tells nothing new, until the person writes or a label comes", () =>
    Effect.gen(function* () {
      const { h, t, say } = yield* open("person_told")
      yield* say(t.planner, "[person: done] The doors are in.")
      // Its background work ends, piece by piece.
      expect((yield* say(t.planner, "")).end).toEqual({ sessionID: t.planner, told: true })
      expect((yield* say(t.planner)).end).toEqual({ sessionID: t.planner, told: true })
      expect((yield* say(t.planner, "The tests passed too.")).end).toEqual({ sessionID: t.planner, told: true })
      expect((yield* say(t.planner, "[person: done] Now the windows too.")).end).toHaveProperty("reply.kind", "done")
      yield* h.say(
        t.planner,
        SessionMessage.User.make({
          id: SessionMessage.ID.create(),
          type: "user",
          text: "Which doors?",
          time: { created: DateTime.makeUnsafe(0) },
        }),
      )
      expect((yield* say(t.planner, "The oak ones.")).end).toEqual({ sessionID: t.planner })
      expect((yield* say(t.planner, "")).end).toEqual({ sessionID: t.planner })
      yield* say(t.planner, "[person: look] The first door.")
      expect((yield* say(t.planner, "")).end).toEqual({ sessionID: t.planner })
    }),
  )

  it.effect("the reply is the turn's last message with words, however many steps without one follow", () =>
    Effect.gen(function* () {
      const { t, say } = yield* open("person_steps")
      const said = yield* say(t.planner, "[person: blocked] No key.", ...Array.from({ length: 45 }, () => ""))
      expect(said.end).toMatchObject({ reply: { kind: "blocked", line: "No key." } })
      expect((yield* say(t.planner, "[person: done] First.", "Then this.")).end).toEqual({ sessionID: t.planner })
    }),
  )
})

const globalConfig = (entries: () => Entry[]) =>
  Layer.mergeAll(
    App.layer(),
    Layer.effect(
      ConfigGlobal.Service,
      Effect.map(Config.Service, (config) => ({ ...config, entries: () => Effect.sync(entries) })),
    ).pipe(Layer.provide(Config.testLayer())),
  )

const harness = Effect.fnUntraced(function* (
  options: { readonly project?: boolean; readonly config?: () => Entry[] } = {},
) {
  const database = yield* Database.Service
  const bus = yield* Bus.Service
  const inbox = yield* SessionInbox.Service
  const jobs = yield* Job.Service
  const drains = new Map<SessionID, number>()
  const scripts = new Map<SessionID, Script>()
  const context = yield* buildExecution(yield* Scope.Scope, options, ({ sessionID }) =>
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
    work: Effect.fnUntraced(function* (worker: SessionID, last = "Done.", first: ReturnType<Script> = Effect.void) {
      const done = yield* Deferred.make<void>()
      const before = wakes(worker)
      scripts.set(worker, () =>
        Deferred.await(done).pipe(Effect.andThen(first), Effect.andThen(say(worker, answer(last)))),
      )
      const row = yield* database.db
        .select()
        .from(SessionTable)
        .where(eq(SessionTable.id, worker))
        .get()
        .pipe(Effect.orDie)
      yield* SubagentJob.start(jobs, execution, {
        kind: "subagent",
        parentSessionID: row?.parent_id ?? worker,
        childSessionID: worker,
        agent: "worker",
        description: row?.title ?? "Worker",
      })
      yield* until(() => wakes(worker) === before + 1)
      return done
    }),
    /** A background command of the chat, running until the effect it answers with ends it. */
    shell: Effect.fnUntraced(function* (sessionID: SessionID) {
      const done = yield* Deferred.make<void>()
      const job = yield* jobs.start({
        id: `sh_${sessionID}`,
        type: "shell",
        recovery: { kind: "shell", sessionID, shellID: `sh_${sessionID}`, command: "bun test" },
        background: true,
        run: Deferred.await(done).pipe(Effect.as("done")),
      })
      return Effect.gen(function* () {
        yield* Deferred.succeed(done, undefined)
        yield* jobs.wait({ id: job.id })
        if (job.notificationID) yield* jobs.completeBackground(job.notificationID)
      })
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

/** The statements made from here to the test's end, as they are made. */
const statements = Effect.acquireRelease(
  Effect.sync(() => {
    const original = Sqlite.prototype.query
    const asked: string[] = []
    Sqlite.prototype.query = function (this: Sqlite, sql: string) {
      asked.push(sql)
      return original.call(this, sql)
    } as typeof original
    return { asked, original }
  }),
  ({ original }) => Effect.sync(() => void (Sqlite.prototype.query = original)),
).pipe(Effect.map(({ asked }) => asked))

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
  options: { readonly project?: boolean; readonly config?: () => Entry[] },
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
      makeLocationServiceMap(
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
        Layer.provide(options.config ? globalConfig(options.config) : Layer.empty),
        Layer.provide(Layer.succeed(SubagentProject.Service, SubagentProject.fixed(options.project ?? true))),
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
