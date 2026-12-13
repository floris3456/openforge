import type { FileSystem } from "@opencode/core/filesystem"
import { describe, expect } from "bun:test"
import { AIError, Message, TransportError } from "@opencode/ai/effect"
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
import { toLLMMessages } from "@opencode/core/session/runner/to-llm-message"
import { SessionSchema } from "@opencode/core/session/schema"
import { SessionInboxTable, SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { SubagentDigest } from "@opencode/core/session/subagent-digest"
import { SubagentJob } from "@opencode/core/session/subagent-job"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { asc, eq } from "drizzle-orm"
import { Clock, Context, DateTime, Deferred, Effect, Layer, Schema, Scope } from "effect"
import { TestClock } from "effect/testing"
import { TestDatabase } from "./lib/database"
import { testEffect } from "./lib/effect"

// Workspace spec `docs/specs/nested-agents.md`, section 3.1: a subagent's turn that ends while its own work still runs
// reaches its parent as a quiet note; a finish, a failure, the person's stop and an ask wake it; quiet notes left
// unread for the parent agent's `subagents.digest` minutes wake it once. Each test runs a planner → lead → worker tree
// on the real execution, its runner a script, and counts each chat's drains: its wakes.

const services = LayerNode.group([
  Database.node,
  Bus.node,
  SessionStore.node,
  SessionInbox.node,
  SessionProjector.node,
  Job.node,
])
const it = testEffect(AppNodeBuilder.build(services))
// The same, keeping the SQL of every statement the database runs.
const statements: string[] = []
const counted = testEffect(AppNodeBuilder.build(services, [Database.node.replace(TestDatabase.recording(statements))]))

type SessionID = SessionSchema.ID
type Script = (sessionID: SessionID) => Effect.Effect<void, SessionRunner.RunError>

const MINUTE = 60_000

describe("quiet updates: what wakes the parent", () => {
  it.effect("a lead's update while its worker runs is a quiet note, and the planner is not woken", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      const t = yield* tree(h, "update")
      yield* h.work(t.worker)
      yield* h.turn(t.lead, () => h.say(t.lead, answer("Told the worker to use oak.")))

      expect(h.wakes(t.planner)).toBe(0)
      expect(yield* SessionInbox.list(h.db, t.planner)).toMatchObject([
        {
          type: "synthetic",
          delivery: "steer",
          payload: {
            text: [
              `<background-result kind="subagent" sessionID="${t.lead}" state="running" description="Scene lead">`,
              "Told the worker to use oak.",
              "",
              "Background work still running:",
              `- subagent (worker, sessionID: ${t.worker}): Door kit`,
              "</background-result>",
            ].join("\n"),
            description: "Scene lead",
            metadata: { source: "subagent", childID: t.lead, agent: "lead", state: "completed", quiet: "running" },
          },
        },
      ])
    }),
  )

  it.effect("a finish wakes the planner once, and its turn reads the update and the finish, oldest first", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      const t = yield* tree(h, "finish")
      const done = yield* h.work(t.worker, "Door kit done.")
      yield* h.turn(t.lead, () => h.say(t.lead, answer("Told the worker to use oak.")))
      h.scripts.set(t.lead, () => h.say(t.lead, answer("The door kit is done; nothing left.")))
      yield* Deferred.succeed(done, undefined)
      yield* h.jobs.wait({ id: t.worker })
      yield* h.idle(t.lead, t.planner)

      expect(h.wakes(t.planner)).toBe(1)
      const read = yield* h.read(t.planner)
      expect(read.map((message) => message.metadata?.quiet ?? message.metadata?.state)).toEqual([
        "running",
        "completed",
      ])
      const rendered = toLLMMessages(read, model).map(content)
      expect(rendered[0]).toStartWith(
        `Quiet updates from your subagents, oldest first:\n\n<system-reminder>\n<background-result kind="subagent" sessionID="${t.lead}" state="running"`,
      )
      expect(rendered[1]).toStartWith(
        `<system-reminder>\n<background-result kind="subagent" sessionID="${t.lead}" state="completed"`,
      )
      expect(rendered[1]).toContain("The door kit is done; nothing left.")
    }),
  )

  it.effect("an ask wakes the planner while the worker runs, the report opening with the question", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      const t = yield* tree(h, "ask")
      yield* h.work(t.worker)
      yield* h.turn(t.lead, () =>
        h
          .say(t.lead, ask("msg_ask_gpu", "Can I take the GPU lock from the village lead for 20 minutes?"))
          .pipe(Effect.andThen(h.say(t.lead, answer("Asked the planner about the GPU lock.")))),
      )
      yield* h.idle(t.planner)

      expect(h.wakes(t.planner)).toBe(1)
      const [report] = yield* h.read(t.planner)
      expect(report).toMatchObject({
        type: "synthetic",
        text: [
          `<background-result kind="subagent" sessionID="${t.lead}" state="running" description="Scene lead">`,
          "lead asks: Can I take the GPU lock from the village lead for 20 minutes?",
          "",
          "Asked the planner about the GPU lock.",
          "",
          "Background work still running:",
          `- subagent (worker, sessionID: ${t.worker}): Door kit`,
          "</background-result>",
        ].join("\n"),
        description: "Scene lead: asks for you",
        metadata: { asks: "Can I take the GPU lock from the village lead for 20 minutes?" },
      })
      expect(report?.metadata).not.toHaveProperty("quiet")
    }),
  )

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

  it.effect("the planner's stop of its lead and the lead's worker wakes neither the planner nor the lead", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      const t = yield* tree(h, "parent_stop")
      yield* h.work(t.worker)
      const started = yield* h.block(t.lead)
      // The stopped turn opens with the lead's spawn prompt, as a background subagent's first turn does: once the stop
      // has cancelled the lead's own Job, it must not read as the person's words.
      yield* h.inbox.admit({
        id: SessionMessage.ID.create(),
        sessionID: t.lead,
        item: { type: "user", payload: { text: "Build the village square." }, delivery: "steer" },
      })
      yield* h.execution.wake(t.lead)
      yield* Deferred.await(started)

      // As the planner's interrupt tool stops a chat: its jobs, its execution, then each chat below it.
      for (const sessionID of [t.lead, t.worker]) {
        yield* h.jobs.cancelSession(sessionID)
        yield* h.execution.interrupt(sessionID, { parent: true })
        yield* h.jobs.cancelSession(sessionID)
      }
      yield* h.idle(t.worker, t.lead, t.planner)

      expect(h.wakes(t.planner)).toBe(0)
      expect(h.wakes(t.lead)).toBe(1)
      expect(yield* SessionInbox.list(h.db, t.planner)).toMatchObject([
        {
          payload: {
            text: expect.stringContaining('state="cancelled" description="Scene lead">\nlead stopped, as you asked.'),
            metadata: { quiet: "stopped" },
          },
        },
      ])
      expect(yield* SessionInbox.list(h.db, t.lead)).toMatchObject([{ payload: { metadata: { quiet: "stopped" } } }])
    }),
  )

  it.effect("a top chat's background subagent is quiet while its render runs, and its finish wakes the chat", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      const top = id("ses_depth1_top")
      const helper = id("ses_depth1_helper")
      yield* seed(h, [top], { agent: "build" })
      yield* seed(h, [helper], { parent_id: top, agent: "general", title: "Render the hall" })
      const rendered = yield* Deferred.make<void>()
      const render = yield* h.jobs.start({
        id: "sh_depth1_render",
        type: "shell",
        recovery: { kind: "shell", sessionID: helper, shellID: "sh_render", command: "blender --render hall.blend" },
        background: true,
        run: Deferred.await(rendered).pipe(Effect.as("24 frames")),
      })
      yield* h.turn(helper, () => h.say(helper, answer("The render runs.")))
      expect(h.wakes(top)).toBe(0)
      expect(text((yield* SessionInbox.list(h.db, top))[0])).toContain(
        "- shell (sh_render): blender --render hall.blend",
      )

      // The render's end wakes the helper, as the shell tool's notice does; its turn, with nothing left, is a finish.
      yield* Deferred.succeed(rendered, undefined)
      yield* h.jobs.wait({ id: render.id })
      const marker = (yield* h.jobs.pendingBackground)[0]
      if (marker) yield* h.jobs.completeBackground(marker.notificationID)
      yield* h.inbox.admit({
        id: SessionMessage.ID.create(),
        sessionID: helper,
        item: { type: "synthetic", payload: { text: "The render finished: 24 frames." }, delivery: "steer" },
      })
      yield* h.turn(helper, () => h.say(helper, answer("The hall is rendered.")))
      yield* h.idle(top)
      expect(h.wakes(top)).toBe(1)
    }),
  )
})

describe("quiet updates: a subagent owed its finish", () => {
  it.effect("a lead whose last report was an update is woken once when its last work ends quietly", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      const t = yield* tree(h, "owed")
      // The person talks to the worker: its turn runs while the lead's turn ends, so the lead's report is an update.
      const done = yield* Deferred.make<void>()
      h.scripts.set(t.worker, () =>
        Deferred.await(done).pipe(Effect.andThen(h.say(t.worker, answer("The handle is brass now.")))),
      )
      yield* h.inbox.admit({
        id: SessionMessage.ID.create(),
        sessionID: t.worker,
        item: { type: "user", payload: { text: "Make the handle brass" }, delivery: "steer" },
      })
      yield* h.execution.wake(t.worker)
      yield* h.until(() => h.wakes(t.worker) === 1)
      yield* h.turn(t.lead, () => h.say(t.lead, answer("Waiting on the door kit.")))
      expect(h.wakes(t.planner)).toBe(0)

      // The worker's turn the person started ends as a quiet note to the lead, which leaves the lead nothing running.
      h.scripts.set(t.lead, () => h.say(t.lead, answer("The door kit is done.")))
      yield* Deferred.succeed(done, undefined)
      yield* h.idle(t.worker)
      yield* h.until(() => h.wakes(t.lead) === 2)
      yield* h.idle(t.lead, t.planner)
      expect(h.wakes(t.lead)).toBe(2)
      expect(h.wakes(t.planner)).toBe(1)
    }),
  )

  it.effect("a lead whose last report was a finish stays asleep when the person talks to its worker", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      const t = yield* tree(h, "not_owed")
      yield* h.turn(t.lead, () => h.say(t.lead, answer("All done.")))
      yield* h.idle(t.planner)
      expect(h.wakes(t.planner)).toBe(1)

      h.scripts.set(t.worker, () => h.say(t.worker, answer("The handle is brass now.")))
      yield* h.inbox.admit({
        id: SessionMessage.ID.create(),
        sessionID: t.worker,
        item: { type: "user", payload: { text: "Make the handle brass" }, delivery: "steer" },
      })
      yield* h.execution.wake(t.worker)
      yield* h.idle(t.worker, t.lead, t.planner)
      yield* settle
      expect(h.wakes(t.lead)).toBe(1)
      expect(h.wakes(t.planner)).toBe(1)
      expect(yield* SessionInbox.list(h.db, t.lead)).toMatchObject([{ payload: { metadata: { quiet: "person" } } }])
    }),
  )
})

describe("quiet updates: the digest", () => {
  it.effect(
    "notes unread for the planner's digest wake it once, with all of them, and the next note starts again",
    () =>
      Effect.gen(function* () {
        const h = yield* harness({ digest: 15 })
        const t = yield* tree(h, "digest")
        yield* h.work(t.worker)
        yield* h.turn(t.lead, () => h.say(t.lead, answer("Update at 0.")))
        yield* h.minutes(10)
        yield* h.turn(t.lead, () => h.say(t.lead, answer("Update at 10.")))
        yield* h.minutes(4, 59)
        expect(h.wakes(t.planner)).toBe(0)
        yield* h.minutes(0, 1)
        yield* h.until(() => h.wakes(t.planner) === 1)
        yield* h.idle(t.planner)
        const read = yield* h.read(t.planner)
        expect(read.filter((message) => message.metadata?.source === "subagent").map(text)).toEqual([
          expect.stringContaining("Update at 0."),
          expect.stringContaining("Update at 10."),
        ])
        expect(toLLMMessages(read, model).map(content)[0]).toStartWith(
          "Quiet updates from your subagents, oldest first (they waited 15 minutes; none asks for you):\n\n",
        )

        yield* h.minutes(1)
        yield* h.turn(t.lead, () => h.say(t.lead, answer("Update at 16.")))
        yield* h.minutes(14, 59)
        expect(h.wakes(t.planner)).toBe(1)
        yield* h.minutes(0, 1)
        yield* h.until(() => h.wakes(t.planner) === 2)
      }),
  )

  it.effect("a digest of 0 wakes the planner at each update, as before", () =>
    Effect.gen(function* () {
      const h = yield* harness({ digest: 0 })
      const t = yield* tree(h, "digest_zero")
      yield* h.work(t.worker)
      yield* h.turn(t.lead, () => h.say(t.lead, answer("Update.")))
      yield* settle
      yield* h.idle(t.planner)
      expect(h.wakes(t.planner)).toBe(1)
    }),
  )

  it.effect("a planner busy when its clock runs out is not woken; its turn's end starts the clock of what waits", () =>
    Effect.gen(function* () {
      const h = yield* harness({ digest: 15 })
      const t = yield* tree(h, "digest_busy")
      yield* h.work(t.worker)
      yield* h.turn(t.lead, () => h.say(t.lead, answer("Update at 0.")))
      yield* h.minutes(5)
      // The person writes to the planner at 5: its turn reads the first update and runs until 20.
      const busy = yield* Deferred.make<void>()
      h.scripts.set(t.planner, () => Deferred.await(busy))
      yield* h.execution.wake(t.planner)
      yield* h.until(() => h.wakes(t.planner) === 1)
      yield* h.minutes(5)
      yield* h.turn(t.lead, () => h.say(t.lead, answer("Update at 10.")))
      yield* h.minutes(10)
      expect(h.wakes(t.planner)).toBe(1)
      h.scripts.delete(t.planner)
      yield* Deferred.succeed(busy, undefined)
      yield* h.idle(t.planner)
      // The update at 10 came while it worked, so its clock runs from the turn's end at 20.
      yield* h.minutes(14, 59)
      expect(h.wakes(t.planner)).toBe(1)
      yield* h.minutes(0, 1)
      yield* h.until(() => h.wakes(t.planner) === 2)
    }),
  )

  it.effect(
    "the restart's sweep wakes a chat whose note waited past its digest, and arms the clock of a newer one",
    () =>
      Effect.gen(function* () {
        const h = yield* harness({ digest: 15 })
        const old = id("ses_sweep_old")
        const fresh = id("ses_sweep_fresh")
        yield* seed(h, [old, fresh], { agent: "planner" })
        const now = yield* Clock.currentTimeMillis
        yield* h.note(old, now - 20 * MINUTE)
        yield* h.note(fresh, now - 5 * MINUTE)
        yield* h.execution.sweepQuiet?.() ?? Effect.void
        yield* settle
        yield* h.idle(old, fresh)
        expect([h.wakes(old), h.wakes(fresh)]).toEqual([1, 0])
        yield* h.minutes(9, 59)
        expect(h.wakes(fresh)).toBe(0)
        yield* h.minutes(0, 1)
        yield* h.until(() => h.wakes(fresh) === 1)
      }),
  )
})

describe("quiet updates: replay", () => {
  // 4 leads with 3 workers each. Each minute of a simulated hour one worker reports (60 reports, each waking its lead),
  // and its lead answers with its next round, 5 rounds in all; a lead's turn ends while its other workers still run,
  // until its last worker's fifth report. With a digest of 0 each lead's update wakes the planner, as before.
  const replay = (digest: number) =>
    Effect.gen(function* () {
      const h = yield* harness({ digest })
      const planner = id(`ses_replay_${digest}_planner`)
      yield* seed(h, [planner], { agent: "planner" })
      const leads = Array.from({ length: 4 }, (_, lead) => id(`ses_replay_${digest}_lead_${lead}`))
      yield* Effect.forEach(leads, (lead, index) =>
        seed(h, [lead], { parent_id: planner, agent: "lead", title: `Lead ${index}` }),
      )
      const workers = leads.flatMap((lead, index) =>
        Array.from({ length: 3 }, (_, worker) => ({ lead, id: id(`ses_replay_${digest}_worker_${index}_${worker}`) })),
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
            Deferred.await(gate).pipe(Effect.andThen(h.say(worker.id, answer(`Round ${rounds.get(worker.id)} done.`)))),
          )
          yield* SubagentJob.start(h.jobs, h.execution, {
            kind: "subagent",
            parentSessionID: worker.lead,
            childSessionID: worker.id,
            agent: "worker",
            description: "Kit",
          })
        })
      // A lead's turn answers the worker that reported with its next round, while it has rounds left.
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
            yield* h.say(lead, answer("Next round sent."))
          }),
        )
      yield* Effect.forEach(workers, (worker) =>
        Effect.sync(() => rounds.set(worker.id, 1)).pipe(Effect.andThen(start(worker))),
      )
      yield* h.until(() => workers.every((worker) => h.wakes(worker.id) === 1))
      for (let minute = 0; minute < 60; minute++) {
        const worker = workers[minute % workers.length]!
        reported.push(worker)
        yield* Deferred.succeed(gates.get(worker.id)!, undefined)
        yield* h.jobs.wait({ id: worker.id })
        yield* h.idle(worker.lead, planner)
        yield* h.minutes(1)
        yield* h.idle(planner)
      }
      return h.wakes(planner)
    })

  it.effect(
    "60 worker reports in an hour: the planner is woken for each lead's update before, and after only for the 4 finishes and 3 digests",
    () =>
      Effect.gen(function* () {
        expect({ before: yield* replay(0), after: yield* replay(15) }).toEqual({ before: 60, after: 7 })
      }),
  )
})

describe("quiet updates: notes an earlier release stored", () => {
  // 0.0.113 stored the person's talk with a subagent and a hand-in as quiet notes and sent each to the model as its text
  // alone. A warm chat holding one must send the same bytes after the upgrade, or it writes its cache again from there.
  const stored = (lead: SessionID, kind: "person" | "handed", body: string) =>
    SessionMessage.Synthetic.make({
      id: SessionMessage.ID.create(),
      type: "synthetic",
      time: { created: DateTime.makeUnsafe(1) },
      text: [
        `<background-result kind="subagent" sessionID="${lead}" state="completed" description="Scene lead">`,
        body,
        "</background-result>",
      ].join("\n"),
      description: kind === "person" ? "Scene lead: the person wrote to it" : "Scene lead: waits for the person",
      metadata: { source: "subagent", childID: lead, agent: "lead", state: "completed", quiet: kind },
    })

  it.effect(
    "the person's talk and a hand-in 0.0.113 stored render as 0.0.113 rendered them, also before new notes",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const t = yield* tree(h, "stored")
        const person = stored(t.lead, "person", "The person wrote to lead: Paint it red. It answered: It is red now.")
        const handed = stored(t.lead, "handed", "lead handed in t1 and waits for the person.")
        yield* h.say(t.planner, person)
        yield* h.say(t.planner, handed)
        const done = yield* h.work(t.worker, "Door kit done.")
        yield* h.turn(t.lead, () => h.say(t.lead, answer("Told the worker to use oak.")))
        h.scripts.set(t.lead, () => h.say(t.lead, answer("The door kit is done; nothing left.")))
        yield* Deferred.succeed(done, undefined)
        yield* h.jobs.wait({ id: t.worker })
        yield* h.idle(t.lead, t.planner)

        const read = yield* h.read(t.planner)
        expect(read.map((message) => message.metadata?.quiet ?? message.metadata?.state)).toEqual([
          "person",
          "handed",
          "running",
          "completed",
        ])
        const rendered = toLLMMessages(read, model)
        // 0.0.113's rendering of a stored synthetic message: its text, as a user message of its own.
        expect(rendered.slice(0, 2)).toEqual([
          Message.make({ id: person.id, role: "user", content: person.text }),
          Message.make({ id: handed.id, role: "user", content: handed.text }),
        ])
        expect(content(rendered[2]!)).toStartWith(
          `Quiet updates from your subagents, oldest first:\n\n<system-reminder>\n<background-result kind="subagent" sessionID="${t.lead}" state="running"`,
        )
        expect(content(rendered[3]!)).toStartWith(
          `<system-reminder>\n<background-result kind="subagent" sessionID="${t.lead}" state="completed"`,
        )
      }),
  )
})

describe("quiet updates: what a turn's end reads", () => {
  // Task qsvpq62rk2fq: 0.0.114 read each chat's inbox for its oldest quiet note at the end of every busy period, notes
  // or none: once a turn in the load check's chats, some 22 µs. Once the restart's sweep has run, as it does at each
  // start of the service, a chat reads it only while it may hold notes: the sweep found some, or one was stored since.
  const oldest = (sql: string) =>
    sql.includes("min(") && sql.includes("'$.metadata.quiet'") && !sql.includes("group by")
  const reads = () => statements.filter(oldest).length

  counted.effect("a chat without quiet notes reads none when its turn ends; one stored a note reads once", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      const t = yield* tree(h, "reads")
      // Before the sweep, each end reads, as before.
      statements.length = 0
      yield* h.turn(t.planner, () => h.say(t.planner, answer("Before the sweep.")))
      expect(reads()).toBe(1)

      yield* h.execution.sweepQuiet?.() ?? Effect.void
      statements.length = 0
      yield* h.turn(t.planner, () => h.say(t.planner, answer("First.")))
      yield* h.turn(t.planner, () => h.say(t.planner, answer("Second.")))
      expect(reads()).toBe(0)

      yield* h.work(t.worker)
      yield* h.turn(t.lead, () => h.say(t.lead, answer("Told the worker to use oak.")))
      expect(yield* SessionInbox.list(h.db, t.planner)).toHaveLength(1)
      statements.length = 0
      yield* h.turn(t.planner, () => h.say(t.planner, answer("Read the update.")))
      yield* h.turn(t.planner, () => h.say(t.planner, answer("Nothing new.")))
      expect(reads()).toBe(1)
      expect(h.wakes(t.planner)).toBe(5)
      expect(yield* SessionInbox.list(h.db, t.planner)).toHaveLength(0)
    }),
  )
})

// The harness: the real execution and reports, a scripted runner that reads the chat's inbox and runs its script.

const model = { id: Model.ID.make("model"), providerID: Provider.ID.make("provider") }

/** Real macrotasks, so forked fibers and timers TestClock released run between steps. */
const settle = Effect.gen(function* () {
  for (let round = 0; round < 5; round++) yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 1)))
})

const harness = Effect.fnUntraced(function* (options: { readonly digest?: number } = {}) {
  const database = yield* Database.Service
  const bus = yield* Bus.Service
  const inbox = yield* SessionInbox.Service
  const jobs = yield* Job.Service
  const drains = new Map<SessionID, number>()
  const scripts = new Map<SessionID, Script>()
  const context = yield* buildExecution(
    yield* Scope.Scope,
    ({ sessionID }) =>
      Effect.gen(function* () {
        drains.set(sessionID, (drains.get(sessionID) ?? 0) + 1)
        yield* SessionInbox.promote(database.db, bus, sessionID, "input").pipe(
          Effect.provideService(SessionInbox.Service, inbox),
        )
        const script = scripts.get(sessionID)
        if (script) yield* script(sessionID)
      }),
    options.digest,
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
    /** A quiet update waiting in the chat's inbox since `at`, as one a restart finds. */
    note: Effect.fnUntraced(function* (sessionID: SessionID, at: number) {
      const noteID = SessionMessage.ID.create()
      yield* inbox.admit({
        id: noteID,
        sessionID,
        item: {
          type: "synthetic",
          payload: {
            text: "An update.",
            description: "Scene lead",
            metadata: { source: "subagent", state: "completed", quiet: "running" },
          },
          delivery: "steer",
        },
      })
      yield* database.db
        .update(SessionInboxTable)
        .set({ time_created: at })
        .where(eq(SessionInboxTable.id, noteID))
        .run()
        .pipe(Effect.orDie)
    }),
    /** Moves the test clock on, then lets what came due run. */
    minutes: Effect.fnUntraced(function* (minutes: number, seconds = 0) {
      yield* TestClock.adjust(minutes * MINUTE + seconds * 1000)
      yield* settle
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

/** The real execution on the harness services; its runner is `drain`, and agent `planner`'s digest is `digest`. */
function buildExecution(
  scope: Scope.Scope,
  drain: (input: Parameters<SessionRunner.Interface["drain"]>[0]) => Effect.Effect<void, SessionRunner.RunError>,
  digest: number | undefined,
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
    // The planner's agent's `subagents.digest`; every other agent's is the default.
    const digests = Layer.succeed(SubagentDigest.Service, {
      minutes: (sessionID) =>
        Effect.gen(function* () {
          const row = yield* database.db.select().from(SessionTable).where(eq(SessionTable.id, sessionID)).get()
          return row?.agent === "planner" && digest !== undefined ? digest : SubagentDigest.DEFAULT
        }).pipe(Effect.orDie),
    })
    return yield* Layer.buildWithScope(
      SessionExecution.layer.pipe(
        Layer.provide(Layer.succeed(Database.Service, database)),
        Layer.provide(Layer.succeed(Bus.Service, bus)),
        Layer.provide(Layer.succeed(SessionStore.Service, store)),
        Layer.provide(Layer.succeed(SessionInbox.Service, inbox)),
        Layer.provide(Layer.succeed(Job.Service, jobs)),
        Layer.provide(SessionContinuity.noopLayer),
        Layer.provide(digests),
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

/** A step whose one part is a completed call of `ask_parent`. */
function ask(messageID: string, question: string) {
  return SessionMessage.Assistant.make({
    id: SessionMessage.ID.make(messageID),
    type: "assistant",
    agent: Agent.ID.make("lead"),
    model,
    content: [
      SessionMessage.AssistantTool.make({
        type: "tool",
        id: `call_${messageID}`,
        name: "ask_parent",
        state: {
          status: "completed",
          input: { question },
          content: [{ type: "text", text: "Your parent is woken with this question when your turn ends." }],
        },
        time: { created: DateTime.makeUnsafe(0), completed: DateTime.makeUnsafe(1) },
      }),
    ],
    time: { created: DateTime.makeUnsafe(0), completed: DateTime.makeUnsafe(1) },
  })
}

function text(message: SessionMessage.Synthetic | SessionInbox.Info | undefined) {
  if (message === undefined) return ""
  if ("payload" in message) return message.type === "synthetic" ? message.payload.text : ""
  return message.text
}

function content(message: { readonly content: unknown }) {
  if (typeof message.content === "string") return message.content
  if (!Array.isArray(message.content)) return ""
  return message.content.map((part: { readonly text?: string }) => part.text ?? "").join("")
}
