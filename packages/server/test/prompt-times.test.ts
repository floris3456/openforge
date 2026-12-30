import path from "node:path"
import { expect } from "bun:test"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { StepReads } from "@opencode/core/database/step-reads"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionMessage } from "@opencode/core/session/message"
import { Effect, Fiber, Layer, Option } from "effect"
import { withOwnThread } from "../../core/test/fixture/own-thread"
import { it } from "../../core/test/lib/effect"
import { waitUntil } from "../../core/test/lib/eventually"
import { PromptTimes } from "../src/prompt-times"
import { chat } from "./fixture/turns"

/** What the tests reach into: the store, what runs as a message is delivered, and what the model waits for. */
interface Reach {
  db?: Database.Interface["db"]
  delivering?: Effect.Effect<unknown>
  model?: Promise<void>
}

const measured = Effect.gen(function* () {
  const reach: Reach = {}
  const lines = new Array<PromptTimes.Times>()
  yield* Effect.acquireRelease(
    Effect.sync(() => PromptTimes.listen((times) => lines.push(times))),
    (stop) => Effect.sync(stop),
  )
  const steps = new Array<PromptTimes.StepTimes>()
  yield* Effect.acquireRelease(
    Effect.sync(() => PromptTimes.listenSteps((times) => steps.push(times))),
    (stop) => Effect.sync(stop),
  )
  const asked = new Array<string>()
  const it = yield* chat(
    (tmp) => path.join(tmp, "store.db"),
    "fake",
    (text) => {
      asked.push(text)
      return reach.model
    },
    {
      overrides: [
        Bus.node.replace(
          Bus.node.mapLayer((layer) =>
            Layer.effect(
              Bus.Service,
              Effect.gen(function* () {
                const bus = yield* Bus.Service
                // The server's own, on its file: the bus is made with it.
                reach.db = Option.getOrThrow(yield* Effect.serviceOption(Database.Service)).db
                return Bus.Service.of({
                  ...bus,
                  publish: (definition, data, options) =>
                    Effect.suspend(() => {
                      const now = definition.type === SessionEvent.InboxDelivered.type ? reach.delivering : undefined
                      if (now) reach.delivering = undefined
                      return Effect.andThen(now ?? Effect.void, bus.publish(definition, data, options))
                    }),
                })
              }),
            ).pipe(Layer.provide(layer)),
          ),
        ),
      ],
    },
  )
  const send = (text: string, options: { sender?: string; id?: SessionMessage.ID; delivery?: string } = {}) =>
    Effect.gen(function* () {
      const id = options.id ?? SessionMessage.ID.create()
      yield* it.post(`/api/session/${it.sessionID}/prompt`, { sender: "person", ...options, id, text })
      return id
    })
  const line = (id: string) =>
    waitUntil(Effect.sync(() => lines.some((line) => line.message === id))).pipe(
      Effect.map(() => lines.find((line) => line.message === id)!),
    )
  // Another thing was measured before: what a chat does once is over.
  yield* it.turn("first")
  yield* it.settled
  lines.length = steps.length = asked.length = 0
  return { ...it, reach, lines, steps, asked, send, line }
})

const spent = (times: PromptTimes.Times, what: string) => times.parts.find((part) => part.what === what)?.ms ?? 0
const all = (times: PromptTimes.Times) => times.parts.reduce((sum, part) => sum + part.ms, 0)

/** A statement that counts to `rows`, with a value in it. */
const counting = (db: Database.Interface["db"], rows: number) =>
  db.$client.unsafe(
    "with recursive n(i) as (select 1 union all select i + 1 from n where i < ?) select count(*), ? from n",
    [rows, "a secret"],
  )

/** Runs one that takes 300 ms or more, and says how far it counts. */
const slow = (db: Database.Interface["db"]) =>
  Effect.gen(function* () {
    for (let rows = 2_000_000; ; rows *= 2) {
      const began = performance.now()
      yield* counting(db, rows)
      if (performance.now() - began > 300) return rows
    }
  }).pipe(Effect.orDie)

for (const thread of [true, false]) {
  const name = `the database ${thread ? "on a thread of its own" : "on the main thread"}`
  const live = (title: string, test: (it: Effect.Success<typeof measured>) => Effect.Effect<void, unknown>) =>
    it.live(
      `${title}, ${name}`,
      () => withOwnThread(thread, () => measured.pipe(Effect.flatMap(test), Effect.scoped, Effect.orDie)),
      60_000,
    )

  live(
    "a person's message to a chat at rest is measured from Enter, an agent's isn't",
    ({ send, line, lines, settled, sessionID }) =>
      Effect.gen(function* () {
        const agents = yield* send("from an agent", { sender: "agent" })
        yield* settled
        const id = yield* send("at rest")
        const times = yield* line(id)
        yield* settled
        expect(times).toMatchObject({ chat: sessionID, message: id, chatWas: "at rest" })
        expect(times.recorded).toBeGreaterThan(0)
        expect(times.words!).toBeGreaterThanOrEqual(times.recorded)
        // Every moment of it is some part's.
        expect(all(times)).toBe(times.words!)
        expect(times.parts.map((part) => part.what)).toEqual(
          expect.arrayContaining([
            "the way here",
            "preparing it",
            "starting the turn",
            "storing",
            "memory",
            "the model",
          ]),
        )
        expect(times.parts.map((part) => part.what)).not.toContain("the work under way")
        expect(lines.map((line) => line.message)).not.toContain(agents)
        expect(lines).toHaveLength(1)
      }),
  )

  live("a slow model's time is the model's", ({ reach, send, line }) =>
    Effect.gen(function* () {
      reach.model = Bun.sleep(1_500)
      const times = yield* line(yield* send("slowly"))
      expect(spent(times, "the model") + spent(times, "sending")).toBeGreaterThanOrEqual(1_200)
      expect(times.words! - times.recorded).toBeGreaterThanOrEqual(1_200)
      expect(times.recorded).toBeLessThan(times.words! - 1_200)
    }),
  )

  live(
    "a step that waits long before its request is told of, also where no person wrote; a slow model's isn't",
    ({ reach, asked, send, line, lines, steps, settled, sessionID }) =>
      Effect.gen(function* () {
        reach.model = Bun.sleep(PromptTimes.LONG_MS + 200)
        yield* send("to a slow model", { sender: "agent" })
        yield* waitUntil(Effect.sync(() => asked.length === 1))
        yield* settled
        expect(steps).toEqual([])

        reach.model = undefined
        reach.delivering = Effect.sleep(PromptTimes.LONG_MS + 200)
        yield* send("held before the request", { sender: "agent" })
        yield* waitUntil(Effect.sync(() => steps.length > 0))
        yield* settled
        expect(steps).toHaveLength(1)
        expect(steps[0]!.chat).toBe(sessionID)
        expect(steps[0]!.waited).toBeGreaterThanOrEqual(PromptTimes.LONG_MS)
        expect(steps[0]!.parts.map((part) => part.what)).not.toContain("the model")
        expect(lines).toEqual([])
        steps.length = 0

        // A person's message has its own line.
        reach.delivering = Effect.sleep(PromptTimes.LONG_MS + 200)
        yield* line(yield* send("held too"))
        yield* settled
        expect(steps).toEqual([])
      }),
  )

  live(
    "a message to a chat at work waits for the work under way, and says so",
    ({ reach, asked, send, line, settled }) =>
      Effect.gen(function* () {
        const gate = Promise.withResolvers<void>()
        reach.model = gate.promise
        const first = yield* send("first of two")
        yield* waitUntil(Effect.sync(() => asked.length === 1))
        const second = yield* send("while it works")
        const third = yield* send("once it is done", { delivery: "queue" })
        yield* Effect.sleep(700)
        gate.resolve()
        const [atRest, atWork, queued] = [yield* line(first), yield* line(second), yield* line(third)]
        yield* settled
        expect(atRest.chatWas).toBe("at rest")
        expect(atWork.chatWas).toBe("at work")
        expect(atWork.recorded).toBeGreaterThanOrEqual(650)
        expect(spent(atWork, "the work under way")).toBeGreaterThanOrEqual(600)
        expect(all(atWork)).toBe(atWork.words!)
        expect(queued.chatWas).toBe("at work, queued")
        // It came in after the second one, and went in after the answer to that.
        expect(queued.recorded).toBeGreaterThanOrEqual(650)
        expect(all(queued)).toBe(queued.words!)
      }),
  )

  const another = (reach: Reach, rows: number) => StepReads.during("ses_another", counting(reach.db!, rows))
  const heldBy = (times: PromptTimes.Times, during: string) => {
    if (!times.statement) throw new Error(`no statement in ${JSON.stringify(times)}`)
    expect(times.statement.chat).toBe("ses_another")
    expect(times.statement.sql).toContain("with recursive")
    expect(times.statement.sql).not.toContain("a secret")
    expect(times.statement.during).toBe(during)
    expect(times.statement.took).toBeGreaterThanOrEqual(150)
    const held = times.parts.find((part) => part.what === during)!
    expect(held.database).toBeGreaterThanOrEqual(150)
    // Within the clocks' whole milliseconds.
    expect(held.database).toBeLessThanOrEqual(held.ms + 5)
  }

  live("another chat's statement that holds the database as the message comes in is named", ({ reach, send, line }) =>
    Effect.gen(function* () {
      const rows = yield* slow(reach.db!)
      const id = SessionMessage.ID.create()
      const holding = yield* another(reach, rows).pipe(Effect.forkChild({ startImmediately: true }))
      const times = yield* line(yield* send("held", { id }))
      yield* Fiber.join(holding)
      heldBy(times, "the way here")
    }),
  )

  live("another chat's statement that holds the database as the message is stored is named", ({ reach, send, line }) =>
    Effect.gen(function* () {
      const rows = yield* slow(reach.db!)
      reach.delivering = another(reach, rows).pipe(Effect.forkDetach({ startImmediately: true }))
      const times = yield* line(yield* send("held later"))
      heldBy(times, "storing")
      expect(times.recorded).toBeGreaterThanOrEqual(150)
    }),
  )

  live(
    "another program that holds the store's file shows as the statement that waited for it",
    ({ reach, store, send, line, sessionID }) =>
      Effect.gen(function* () {
        const held = `const { Database } = require("bun:sqlite"); const db = new Database(process.argv.at(-1)); db.run("BEGIN IMMEDIATE"); console.log("held"); Bun.sleepSync(800); db.run("ROLLBACK")`
        reach.delivering = Effect.gen(function* () {
          const other = Bun.spawn([process.execPath, "-e", held, store], { stdout: "pipe", stderr: "inherit" })
          yield* Effect.promise(() => other.stdout.getReader().read())
          yield* reach.db!.$client.withTransaction(reach.db!.$client.unsafe("select 1"))
        }).pipe(Effect.orDie)
        const times = yield* line(yield* send("while it is held"))
        expect(times.statement).toMatchObject({ chat: sessionID, during: "storing", sql: "BEGIN IMMEDIATE" })
        expect(times.statement!.took).toBeGreaterThanOrEqual(300)
      }),
  )

  live("the chat's own slow statement is named with the part it was in", ({ reach, send, line, sessionID }) =>
    Effect.gen(function* () {
      yield* slow(reach.db!)
      reach.delivering = slow(reach.db!)
      const times = yield* line(yield* send("its own"))
      expect(times.statement).toMatchObject({ chat: sessionID, during: "storing" })
      expect(times.statement!.took).toBeGreaterThanOrEqual(100)
      expect(times.recorded).toBeGreaterThanOrEqual(times.statement!.took)
    }),
  )

  live(
    "a message taken back before it is delivered has no times, one without an answer has none for words",
    ({ reach, asked, send, line, lines, post, fetch, settled, sessionID }) =>
      Effect.gen(function* () {
        const gate = Promise.withResolvers<void>()
        reach.model = gate.promise
        const first = yield* send("stopped")
        yield* waitUntil(Effect.sync(() => asked.length === 1))
        const taken = yield* send("taken back")
        const cancelled = yield* Effect.promise(() =>
          fetch(`http://opencode.local/api/session/${sessionID}/inbox/${taken}`, { method: "DELETE" }),
        )
        expect(cancelled.ok).toBe(true)
        yield* post(`/api/session/${sessionID}/interrupt`, {})
        yield* settled
        gate.resolve()
        const times = yield* line(first)
        expect(times.words).toBeUndefined()
        expect(all(times)).toBeGreaterThanOrEqual(times.recorded)
        expect(lines.map((line) => line.message)).toEqual([first])
      }),
  )
}

it.effect("Enter is read from the message's id, across the point where the ids' time starts again", () =>
  Effect.sync(() => {
    const now = 25 * 2 ** 36 + 500
    const id = (ms: number) => `msg_${((ms % 2 ** 36) * 0x1000 + 1).toString(16).padStart(12, "0")}abcdefghijklmn`
    expect(PromptTimes.entered(id(now - 40), now)).toBe(now - 40)
    expect(PromptTimes.entered(id(now - 4_000), now)).toBe(now - 4_000)
    // A terminal whose clock is ahead.
    expect(PromptTimes.entered(id(now + 300), now)).toBe(now + 300)
    expect(PromptTimes.entered("msg_of_a_plugin", now)).toBeUndefined()
    const made = Date.now()
    expect(PromptTimes.entered(SessionMessage.ID.create(), Date.now())! - made).toBeLessThan(50)
  }),
)
