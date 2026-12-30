import path from "node:path"
import { pathToFileURL } from "node:url"
import { Database } from "bun:sqlite"
import { expect } from "bun:test"
import { Deferred, Effect, Exit, Fiber } from "effect"
import { Reactivity } from "effect/reactivity"
import { OwnThread } from "@opencode/core/database/own-thread"
import { StepReads } from "@opencode/core/database/step-reads"
import { StoreApart } from "@opencode/core/database/store-apart"
import { StoreSwitch } from "@opencode/core/database/store-switch"
import { StoreThread } from "@opencode/core/database/store-thread"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"
import { waitUntil } from "./lib/eventually"

// A store in use moves its statements to a thread of its own and back (OwnThread.use): nothing is lost, nothing runs
// twice or out of order, and a transaction ends where it began.

const store = Effect.gen(function* () {
  const file = path.join((yield* tmpdirScoped("store-switch-")).path, "store.db")
  const client = yield* StoreSwitch.make({ filename: file })
  yield* client`PRAGMA synchronous = OFF`
  yield* client`CREATE TABLE probe (id INTEGER PRIMARY KEY, writer TEXT, seq INTEGER)`
  return { file, client, own: OwnThread.of(client)! }
})

const live = (name: string, test: () => Effect.Effect<void, unknown, never>) => it.live(name, test, 30_000)

/** A read of about half a second. */
const LONG =
  "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 4000000) SELECT max(x) AS most FROM n"

live("a store under load moves both ways, again and again, and loses and doubles nothing", () =>
  Effect.gen(function* () {
    const { file, client, own } = yield* store
    const state = { done: false }
    // Statements of their own, transactions of two that each read what they wrote, and ones that roll back.
    const writer = (name: string) =>
      Effect.gen(function* () {
        let seq = 0
        while (!state.done) {
          yield* client`INSERT INTO probe (writer, seq) VALUES (${name}, ${seq++})`
          yield* client.withTransaction(
            Effect.gen(function* () {
              yield* client`INSERT INTO probe (writer, seq) VALUES (${name}, ${seq++})`
              yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)))
              yield* client`INSERT INTO probe (writer, seq) VALUES (${name}, ${seq++})`
              expect(yield* client`SELECT max(seq) AS last FROM probe WHERE writer = ${name}`).toEqual([
                { last: seq - 1 },
              ])
            }),
          )
          const undone = yield* client
            .withTransaction(
              Effect.andThen(client`INSERT INTO probe (writer, seq) VALUES (${name}, -1)`, Effect.fail("undone")),
            )
            .pipe(Effect.exit)
          expect(Exit.isFailure(undone)).toBe(true)
          yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)))
        }
        return seq
      })
    const names = Array.from({ length: 20 }, (_, index) => `writer ${index}`)
    const writers = yield* Effect.forEach(names, (name) => Effect.forkChild(writer(name)))
    for (let n = 0; n < 10; n++) {
      yield* own.use(!own.on())
      expect(client.thread !== undefined).toBe(n % 2 === 0)
      const before = yield* client`SELECT count(*) AS n FROM probe`
      yield* Effect.sleep("20 millis")
      // The writers go on at the new place.
      expect((yield* client`SELECT count(*) AS n FROM probe`)[0]!.n).toBeGreaterThan(before[0]!.n as number)
    }
    state.done = true
    const written = yield* Fiber.joinAll(writers)
    const db = new Database(file, { readonly: true })
    for (const [index, name] of names.entries())
      expect(
        db
          .query("SELECT seq FROM probe WHERE writer = ? ORDER BY id")
          .all(name)
          .map((row) => (row as { seq: number }).seq),
      ).toEqual(Array.from({ length: written[index]! }, (_, seq) => seq))
    db.close()
  }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
)

live("a long statement on its way ends, and those behind it follow it, while the store moves back", () =>
  Effect.gen(function* () {
    const { client, own } = yield* store
    yield* own.use(true)
    const ticks = { count: 0 }
    const timer = setInterval(() => ticks.count++, 10)
    const order: string[] = []
    const long = yield* client.unsafe(LONG).pipe(
      Effect.tap(() => Effect.sync(() => order.push("long"))),
      Effect.forkChild({ startImmediately: true }),
    )
    const behind = yield* client`INSERT INTO probe (writer, seq) VALUES ('behind', 1)`.pipe(
      Effect.tap(() => Effect.sync(() => order.push("behind"))),
      Effect.forkChild({ startImmediately: true }),
    )
    const moved = yield* own.use(false).pipe(
      Effect.tap(() => Effect.sync(() => order.push("moved"))),
      Effect.forkChild({ startImmediately: true }),
    )
    // Asked for while the store moves: it waits, and runs at the new place.
    yield* Effect.sleep("20 millis")
    expect(yield* client`SELECT writer FROM probe`).toEqual([{ writer: "behind" }])
    expect(client.thread).toBeUndefined()
    expect(yield* Fiber.join(long)).toEqual([{ most: 4_000_000 }])
    yield* Fiber.join(behind)
    yield* Fiber.join(moved)
    clearInterval(timer)
    expect(order).toEqual(["long", "behind", "moved"])
    // The main thread stayed free meanwhile.
    expect(ticks.count).toBeGreaterThan(5)
  }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
)

live("a long read that no message waits for keeps no statement waiting, and sees what was written before it", () =>
  Effect.gen(function* () {
    const { client, own } = yield* store
    yield* own.use(true)
    yield* waitUntil(Effect.sync(() => client.reader !== undefined))
    const order: string[] = []
    yield* client`INSERT INTO probe (writer, seq) VALUES ('before', 1)`.pipe(
      Effect.forkChild({ startImmediately: true }),
    )
    const long = yield* StoreApart.reading(
      Effect.flatMap(client`SELECT writer FROM probe`, (rows) => Effect.as(client.unsafe(LONG), rows)),
    ).pipe(
      Effect.tap(() => Effect.sync(() => order.push("long"))),
      Effect.forkChild({ startImmediately: true }),
    )
    yield* Effect.sleep("50 millis")
    yield* client`INSERT INTO probe (writer, seq) VALUES ('meanwhile', 1)`
    order.push("meanwhile")
    expect(yield* Fiber.join(long)).toEqual([{ writer: "before" }])
    expect(order).toEqual(["meanwhile", "long"])
    // Without a thread of its own the store runs it as any other.
    yield* own.use(false)
    expect(yield* StoreApart.reading(client`SELECT count(*) AS n FROM probe`)).toEqual([{ n: 2 }])
  }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
)

for (const on of [true, false])
  live(`a transaction under way ends where it began when the store moves ${on ? "to its own thread" : "back"}`, () =>
    Effect.gen(function* () {
      const { client, own } = yield* store
      yield* own.use(!on)
      const begun = yield* Deferred.make<void>()
      const end = yield* Deferred.make<void>()
      const transaction = yield* client
        .withTransaction(
          Effect.gen(function* () {
            yield* client`INSERT INTO probe (writer, seq) VALUES ('one', 1)`
            yield* Deferred.succeed(begun, undefined)
            yield* Deferred.await(end)
            yield* client`INSERT INTO probe (writer, seq) VALUES ('one', 2)`
          }),
        )
        .pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(begun)
      const moving = yield* own.use(on).pipe(Effect.forkChild({ startImmediately: true }))
      const reading = yield* client`SELECT seq FROM probe`.pipe(Effect.forkChild({ startImmediately: true }))
      yield* Effect.sleep("300 millis")
      expect(own.on()).toBe(!on)
      yield* Deferred.succeed(end, undefined)
      yield* Fiber.join(transaction)
      yield* Fiber.join(moving)
      expect(own.on()).toBe(on)
      expect(yield* Fiber.join(reading)).toEqual([{ seq: 1 }, { seq: 2 }])
    }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  )

live("what a step read before the store moved isn't reused after it", () =>
  Effect.gen(function* () {
    const { client, own } = yield* store
    yield* client`INSERT INTO probe (writer, seq) VALUES ('one', 1)`
    yield* own.use(true)
    yield* StepReads.step(
      Effect.gen(function* () {
        const read = client`SELECT seq FROM probe`
        expect(yield* read).toEqual([{ seq: 1 }])
        yield* own.use(false)
        yield* client`UPDATE probe SET seq = 2`
        yield* own.use(true)
        expect(yield* read).toEqual([{ seq: 2 }])
      }),
    )
  }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
)

live("a connection takes over the settings of the one before", () =>
  Effect.gen(function* () {
    const { client, own } = yield* store
    const settings = Effect.gen(function* () {
      return [
        yield* client`PRAGMA synchronous`,
        yield* client`PRAGMA cache_size`,
        yield* client`PRAGMA foreign_keys`,
        yield* client`PRAGMA busy_timeout`,
      ].map((rows) => Object.values(rows[0]!)[0])
    })
    yield* client`PRAGMA synchronous = NORMAL`
    yield* client`PRAGMA cache_size = -64000`
    yield* client`PRAGMA foreign_keys = ON`
    yield* client`PRAGMA busy_timeout = 1234`
    for (const on of [true, false]) {
      yield* own.use(on)
      expect(yield* settings).toEqual([1, -64000, 1, 1234])
    }
  }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
)

live("a store that should open on its own thread opens on this one when that thread can't start", () =>
  Effect.gen(function* () {
    const before = StoreThread.entry.url
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        StoreThread.entry.url = pathToFileURL("/nowhere/store-worker.js")
        OwnThread.start.on = true
      }),
      () =>
        Effect.sync(() => {
          StoreThread.entry.url = before
          OwnThread.start.on = false
        }),
    )
    const { client, own } = yield* store
    expect(own.on()).toBe(false)
    yield* client`INSERT INTO probe (writer, seq) VALUES ('one', 1)`
    expect(yield* client`SELECT seq FROM probe`).toEqual([{ seq: 1 }])
    StoreThread.entry.url = before
    yield* own.use(true)
    expect(yield* client`SELECT seq FROM probe`).toEqual([{ seq: 1 }])
  }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
)

live("a thread that can't start leaves the store at work where it is", () =>
  Effect.gen(function* () {
    const { client, own } = yield* store
    const before = StoreThread.entry.url
    yield* Effect.acquireRelease(
      Effect.sync(() => void (StoreThread.entry.url = pathToFileURL("/nowhere/store-worker.js"))),
      () => Effect.sync(() => void (StoreThread.entry.url = before)),
    )
    expect(Exit.isFailure(yield* Effect.exit(own.use(true)))).toBe(true)
    expect(own.on()).toBe(false)
    yield* client`INSERT INTO probe (writer, seq) VALUES ('one', 1)`
    expect(yield* client`SELECT seq FROM probe`).toEqual([{ seq: 1 }])
    StoreThread.entry.url = before
    yield* own.use(true)
    expect(yield* client`SELECT seq FROM probe`).toEqual([{ seq: 1 }])
  }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
)
