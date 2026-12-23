import path from "node:path"
import { chmod } from "node:fs/promises"
import { Database } from "bun:sqlite"
import { afterAll, beforeAll, expect } from "bun:test"
import { Cause, Deferred, Effect, Exit, Fiber, Layer } from "effect"
import { SqlClient } from "effect/sql"
import type { SqlError } from "effect/sql/SqlError"
import { Reactivity } from "effect/reactivity"
import { sqliteLayer } from "#sqlite"
import { sqliteLayer as onThisThread } from "@opencode/core/database/sqlite.bun"
import { StoreThread } from "@opencode/core/database/store-thread"
import { StorageFailure } from "@opencode/core/database/storage-failure"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"

// The service's store (spec database-off-main-thread): with its switch on, every statement on a file store runs on a
// thread of its own, in the order sent, so the main thread answers while a statement waits on the disk or on another
// process's lock. Off by default: the tests of the thread turn it on, and the last one sees it off.

const switched = { before: process.env.OPENFORGE_STORE_THREAD }
beforeAll(() => void (process.env.OPENFORGE_STORE_THREAD = "1"))
afterAll(() => {
  if (switched.before === undefined) delete process.env.OPENFORGE_STORE_THREAD
  else process.env.OPENFORGE_STORE_THREAD = switched.before
})

// No test here is about what a power cut leaves, and on a busy disk a single sync takes seconds: longer than a test's own
// limits. So nothing syncs: the store is made before the thread opens it, and each connection that writes has its syncs off
// (closing one syncs too, also when its thread dies).
const storeFile = Effect.map(tmpdirScoped("store-thread-"), (dir) => {
  const file = path.join(dir.path, "store.db")
  const db = new Database(file, { create: true })
  db.run("PRAGMA synchronous = OFF")
  db.run("PRAGMA journal_mode = WAL")
  db.close()
  return file
})

/** How many times a 20 ms timer of the main thread fired while `effect` ran. */
const ticksDuring = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const ticks = { count: 0 }
      return { ticks, timer: setInterval(() => ticks.count++, 20) }
    }),
    ({ ticks }) => Effect.map(effect, (value) => ({ value, ticks: ticks.count })),
    ({ timer }) => Effect.sync(() => clearInterval(timer)),
  )

/** Another connection holds the store's write lock for `millis`, as another process would. */
const holdWriteLock = (file: string, millis: number) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const other = new Database(file)
      other.run("PRAGMA synchronous = OFF")
      other.run("BEGIN IMMEDIATE")
      const timer = setTimeout(() => other.run("COMMIT"), millis)
      return { other, timer }
    }),
    ({ other, timer }) =>
      Effect.sync(() => {
        clearTimeout(timer)
        if (other.inTransaction) other.run("ROLLBACK")
        other.close()
      }),
  )

const withSwitchOff = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const before = process.env.OPENFORGE_STORE_THREAD
      delete process.env.OPENFORGE_STORE_THREAD
      return before
    }),
    () => effect,
    (before) =>
      Effect.sync(() => {
        if (before !== undefined) process.env.OPENFORGE_STORE_THREAD = before
      }),
  )

const createProbe = Effect.gen(function* () {
  const client = yield* SqlClient.SqlClient
  yield* client`PRAGMA synchronous = OFF`
  yield* client`CREATE TABLE IF NOT EXISTS probe (id INTEGER PRIMARY KEY, chat TEXT, seq INTEGER, value TEXT)`
  return client
})

it.live("a write that waits for another process's lock leaves the main thread free", () =>
  Effect.gen(function* () {
    const file = yield* storeFile
    yield* Effect.gen(function* () {
      const client = yield* createProbe
      yield* holdWriteLock(file, 800)
      const result = yield* ticksDuring(client`INSERT INTO probe (value) VALUES ('after the lock')`)
      // The lock went away only because the main thread ran its timer while the write waited.
      expect(result.ticks).toBeGreaterThanOrEqual(20)
      expect(yield* client`SELECT value FROM probe`).toEqual([{ value: "after the lock" }])
    }).pipe(Effect.provide(sqliteLayer({ filename: file })), Effect.scoped)
  }),
)

it.live(
  "a statement waited for in a nested run of the event loop gets its rows",
  () =>
    Effect.gen(function* () {
      const file = yield* storeFile
      yield* Effect.gen(function* () {
        const client = yield* createProbe
        // Both statements wait for another connection's lock, so their answers come by the port's message event. Right
        // after the first one's, bun:test's `resolves` runs the event loop until the second is answered.
        yield* holdWriteLock(file, 200)
        yield* client`INSERT INTO probe (value) VALUES ('one')`
        yield* Effect.sync(() => {
          const other = new Database(file)
          other.run("BEGIN IMMEDIATE")
          setTimeout(() => {
            other.run("COMMIT")
            other.close()
          }, 200)
          expect(Effect.runPromise(client`INSERT INTO probe (value) VALUES ('two')`)).resolves.toEqual([])
        })
        expect(yield* client`SELECT value FROM probe ORDER BY id`).toEqual([{ value: "one" }, { value: "two" }])
      }).pipe(Effect.provide(sqliteLayer({ filename: file })), Effect.scoped)
    }),
  10_000,
)

it.live("many chats' writes commit in the order each sent them", () =>
  Effect.gen(function* () {
    const file = yield* storeFile
    yield* Effect.gen(function* () {
      const client = yield* createProbe
      const chats = Array.from({ length: 20 }, (_, index) => `chat-${index}`)
      yield* Effect.forEach(
        chats,
        (chat, index) =>
          Effect.forEach(
            Array.from({ length: 40 }, (_, seq) => seq),
            (seq) => {
              const insert = client`INSERT INTO probe (chat, seq) VALUES (${chat}, ${seq})`
              // Some chats write in transactions of their own, interleaved with the others' single writes.
              return index % 3 === 0 && seq % 4 === 0
                ? client.withTransaction(
                    insert.pipe(
                      Effect.andThen(client`UPDATE probe SET value = 'tx' WHERE chat = ${chat} AND seq = ${seq}`),
                    ),
                  )
                : insert
            },
          ),
        { concurrency: "unbounded", discard: true },
      )
      const rows = yield* client<{ chat: string; seq: number }>`SELECT chat, seq FROM probe ORDER BY id`
      expect(rows).toHaveLength(800)
      for (const chat of chats) {
        expect(rows.filter((row) => row.chat === chat).map((row) => row.seq)).toEqual(
          Array.from({ length: 40 }, (_, seq) => seq),
        )
      }
    }).pipe(Effect.provide(sqliteLayer({ filename: file })), Effect.scoped)
  }),
)

it.live("a transaction reads its own writes, a rollback leaves nothing, and an interrupt leaves the store usable", () =>
  Effect.gen(function* () {
    const file = yield* storeFile
    yield* Effect.gen(function* () {
      const client = yield* createProbe
      const seen = yield* client.withTransaction(
        client`INSERT INTO probe (value) VALUES ('mine')`.pipe(Effect.andThen(client`SELECT value FROM probe`)),
      )
      expect(seen).toEqual([{ value: "mine" }])

      const failed = yield* client
        .withTransaction(
          client`INSERT INTO probe (value) VALUES ('rolled back')`.pipe(Effect.andThen(Effect.fail("stop" as const))),
        )
        .pipe(Effect.flip)
      expect(failed).toBe("stop")

      // Interrupted while its statement waits on the store thread for another connection's lock.
      const waiting = yield* Deferred.make<void>()
      yield* holdWriteLock(file, 600)
      const fiber = yield* client
        .withTransaction(
          Effect.gen(function* () {
            yield* client`SELECT 1`.pipe(Effect.andThen(Deferred.succeed(waiting, undefined)))
            yield* client`INSERT INTO probe (value) VALUES ('interrupted')`
            yield* Effect.never
          }),
        )
        .pipe(Effect.forkChild)
      // The transaction's BEGIN IMMEDIATE waits for the lock, so the fiber is still in its first statement here.
      yield* Effect.sleep("100 millis")
      yield* Fiber.interrupt(fiber)
      expect(yield* Deferred.isDone(waiting)).toBe(false)

      yield* client.withTransaction(client`INSERT INTO probe (value) VALUES ('after')`)
      expect(yield* client`SELECT value FROM probe ORDER BY id`).toEqual([{ value: "mine" }, { value: "after" }])
    }).pipe(Effect.provide(sqliteLayer({ filename: file })), Effect.scoped)
  }),
)

/** How many statements `effect` sent to the store thread. */
const sentDuring = <A, E, R>(client: SqlClient.SqlClient, effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const thread = (client as StoreThread.Client).thread
      const post = thread.postMessage
      const sent = { count: 0 }
      thread.postMessage = (...args: Parameters<typeof post>) => {
        sent.count++
        return post.apply(thread, args)
      }
      return { thread, post, sent }
    }),
    ({ sent }) => Effect.map(effect, (value) => ({ value, sent: sent.count })),
    ({ thread, post }) => Effect.sync(() => void (thread.postMessage = post)),
  )

it.live("a transaction's BEGIN goes to the store thread with its first statement", () =>
  Effect.gen(function* () {
    const file = yield* storeFile
    yield* Effect.gen(function* () {
      const client = yield* createProbe
      // BEGIN with the INSERT, the SELECT, then COMMIT: three round trips, not four.
      const two = yield* sentDuring(
        client,
        client.withTransaction(
          client`INSERT INTO probe (value) VALUES ('mine')`.pipe(Effect.andThen(client`SELECT value FROM probe`)),
        ),
      )
      expect(two).toEqual({ value: [{ value: "mine" }], sent: 3 })
      // A transaction that runs no statement sends nothing.
      expect((yield* sentDuring(client, client.withTransaction(Effect.void))).sent).toBe(0)
      // Interrupted before its first statement: nothing began, and the next statements are no transaction's.
      const started = yield* Deferred.make<void>()
      const fiber = yield* client
        .withTransaction(
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.andThen(client`INSERT INTO probe (value) VALUES ('never')`),
          ),
        )
        .pipe(Effect.forkChild)
      yield* Deferred.await(started)
      yield* Fiber.interrupt(fiber)
      yield* client`INSERT INTO probe (value) VALUES ('after')`
      const other = new Database(file)
      other.run("BEGIN IMMEDIATE")
      other.run("ROLLBACK")
      other.close()
      expect(yield* client`SELECT value FROM probe ORDER BY id`).toEqual([{ value: "mine" }, { value: "after" }])
    }).pipe(Effect.provide(sqliteLayer({ filename: file })), Effect.scoped)
  }),
)

it.live(
  "a service killed while it writes keeps every write it acknowledged, and the store passes its integrity check",
  () =>
    Effect.gen(function* () {
      const file = yield* storeFile
      const acknowledged = yield* Effect.promise(async () => {
        const child = Bun.spawn({
          cmd: [process.execPath, path.join(import.meta.dir, "fixture", "store-crash-writer.ts"), file],
          stdout: "pipe",
          stderr: "inherit",
        })
        const ids: number[] = []
        const decoder = new TextDecoder()
        const pending = { text: "" }
        for await (const chunk of child.stdout) {
          pending.text += decoder.decode(chunk)
          const lines = pending.text.split("\n")
          pending.text = lines.pop() ?? ""
          ids.push(...lines.map(Number))
          if (ids.length >= 400) break
        }
        child.kill("SIGKILL")
        await child.exited
        return ids
      })
      const store = new Database(file)
      const rows = new Set(
        store
          .query<{ id: number }, []>("SELECT id FROM acknowledged")
          .all()
          .map((row) => row.id),
      )
      expect(acknowledged.filter((id) => !rows.has(id))).toEqual([])
      expect(store.query("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }])
      store.close()
    }),
  30_000,
)

type Failure = {
  readonly tag: string
  readonly cause: { readonly name: unknown; readonly message: unknown; readonly code: unknown; readonly errno: unknown }
  readonly storage: string | undefined
}

const failure = (error: SqlError): Failure => {
  const cause = error.reason.cause as Record<string, unknown>
  return {
    tag: error.reason._tag,
    cause: { name: cause.name, message: cause.message, code: cause.code, errno: cause.errno },
    storage: StorageFailure.fromSqlError(error),
  }
}

/** The failures of a read-only, a full and a locked store, a constraint and a bad statement, through `layer`. */
const failures = (file: string, layer: typeof onThisThread) =>
  Effect.gen(function* () {
    const found = yield* Effect.gen(function* () {
      const client = yield* createProbe
      yield* client`INSERT INTO probe (id, value) VALUES (1, 'one')`
      const constraint = yield* client`INSERT INTO probe (id, value) VALUES (1, 'again')`.pipe(Effect.flip)
      const statement = yield* client`SELECT * FROM missing`.pipe(Effect.flip)
      const values = yield* client`SELECT * FROM missing`.values.pipe(Effect.flip)
      yield* client`PRAGMA max_page_count = 1`
      const full = yield* client`INSERT INTO probe (value) VALUES (${"x".repeat(60_000)})`.pipe(Effect.flip)
      yield* client`PRAGMA max_page_count = 1073741823`
      yield* client`PRAGMA busy_timeout = 100`
      yield* holdWriteLock(file, 10_000)
      const locked = yield* client`INSERT INTO probe (value) VALUES ('locked')`.pipe(Effect.flip)
      const transaction = yield* client.withTransaction(client`SELECT 1`).pipe(Effect.flip)
      return { constraint, statement, values, full, locked, transaction }
    }).pipe(Effect.provide(layer({ filename: file })), Effect.scoped)
    const readonly = yield* Effect.gen(function* () {
      const client = yield* SqlClient.SqlClient
      return yield* client`INSERT INTO probe (value) VALUES ('read-only')`.pipe(Effect.flip)
    }).pipe(Effect.provide(layer({ filename: file, readonly: true })), Effect.scoped)
    return Object.fromEntries(Object.entries({ ...found, readonly }).map(([key, error]) => [key, failure(error)]))
  })

it.live("a read-only, full or locked store, a constraint and a bad statement fail as they do on the main thread", () =>
  Effect.gen(function* () {
    const here = yield* failures(yield* storeFile, onThisThread)
    const there = yield* failures(yield* storeFile, sqliteLayer)
    expect(there).toEqual(here)
    expect(here.full?.storage).toBe("Storage is full")
    expect(here.locked?.storage).toBe("Storage is in use by another process")
    expect(here.readonly?.storage).toBe("Storage is read-only")
    expect(here.constraint?.tag).toBe("ConstraintError")
  }),
)

it.live("a store that can't be opened fails as it does on the main thread", () =>
  Effect.gen(function* () {
    const dir = yield* tmpdirScoped("store-thread-")
    yield* Effect.promise(() => chmod(dir.path, 0o500))
    yield* Effect.addFinalizer(() => Effect.promise(() => chmod(dir.path, 0o700)))
    const open = (layer: typeof onThisThread) =>
      Effect.gen(function* () {
        const exit = yield* Layer.build(layer({ filename: path.join(dir.path, "store.db") })).pipe(
          Effect.scoped,
          Effect.exit,
        )
        if (Exit.isSuccess(exit)) return "opened"
        return String(Cause.squash(exit.cause))
      })
    const here = yield* open(onThisThread)
    expect(here).not.toBe("opened")
    expect(yield* open(sqliteLayer)).toBe(here)
  }),
)

it.live("when the store thread dies, every statement fails within a second and the service is told to stop", () =>
  Effect.gen(function* () {
    const file = yield* storeFile
    const stopped: SqlError[] = []
    const client = yield* StoreThread.make({ filename: file }, { onStop: (error) => stopped.push(error) })
    yield* client`PRAGMA synchronous = OFF`
    yield* client`CREATE TABLE probe (value TEXT)`
    // Statements on their way to the thread and waiting behind each other when it dies.
    const sent = yield* Effect.forEach(
      Array.from({ length: 200 }, (_, index) => index),
      (index) => client`INSERT INTO probe VALUES (${index})`.pipe(Effect.exit, Effect.forkChild),
    )
    const started = performance.now()
    yield* Effect.promise(() => client.thread.terminate())
    const exits = yield* Fiber.joinAll(sent)
    const after = yield* client`SELECT 1`.pipe(Effect.exit)
    expect(performance.now() - started).toBeLessThan(1_000)
    const failed = [...exits, after].filter(Exit.isFailure)
    expect(failed.length).toBeGreaterThan(0)
    expect(Exit.isFailure(after)).toBe(true)
    for (const exit of failed) expect(String(Cause.squash(exit.cause))).toContain("store thread stopped")
    expect(stopped).toHaveLength(1)
  }).pipe(Effect.provide(Reactivity.layer)),
)

/**
 * The idle store thread's measure, taken in a process of its own (fixture/store-idle.ts), while this one is busy for about
 * 60 % of a core, as an earlier test's leftover would be. The busy work begins only once that process is ready to measure:
 * begun before, it takes CPU time from that process's start, which on a full machine is long enough by itself.
 */
const idleMeasure = (file: string) =>
  Effect.promise(async () => {
    const child = Bun.spawn({
      cmd: [process.execPath, path.join(import.meta.dir, "fixture", "store-idle.ts"), file],
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    })
    const output = child.stdout.pipeThrough(new TextDecoderStream()).getReader()
    expect((await output.read()).value).toBe("ready\n")
    const busy = setInterval(() => {
      const until = performance.now() + 6
      while (performance.now() < until);
    }, 10)
    child.stdin.end()
    const measured = await output.read().finally(() => clearInterval(busy))
    expect(await child.exited).toBe(0)
    return JSON.parse(measured.value!) as { messages: number; cpuMillis: number; rows: unknown }
  })

// The CPU is the whole process's, both threads': a timer or a poll in either would show. It is taken in a process of
// its own, since a test process that ran other tests before keeps their leftover work going (a full core run failed
// this check that way, with 217 ms in the second).
it.live("nothing runs while nothing is written, whatever the test process does meanwhile", () =>
  Effect.gen(function* () {
    const idle = yield* idleMeasure(yield* storeFile)
    expect(idle.messages).toBe(0)
    expect(idle.cpuMillis).toBeLessThan(100)
    expect(idle.rows).toEqual([{ value: "one" }])
  }),
)

it.live("by default, without its switch, the store stays on the main thread", () =>
  withSwitchOff(
    Effect.gen(function* () {
      const file = yield* storeFile
      yield* Effect.gen(function* () {
        const client = yield* createProbe
        yield* client`PRAGMA busy_timeout = 300`
        yield* holdWriteLock(file, 10_000)
        const result = yield* ticksDuring(client`INSERT INTO probe (value) VALUES ('locked')`.pipe(Effect.flip))
        // Today's behaviour: the wait for the lock holds the main thread, so its timer never ran.
        expect(result.ticks).toBe(0)
        expect(StorageFailure.fromSqlError(result.value)).toBe("Storage is in use by another process")
      }).pipe(Effect.provide(sqliteLayer({ filename: file })), Effect.scoped)
    }),
  ),
)

it.live("a statement queued behind others' doesn't hold the main thread while it waits its turn", () =>
  Effect.gen(function* () {
    const file = yield* storeFile
    yield* Effect.gen(function* () {
      const client = yield* createProbe
      // About 300 ms of work on the store thread, ahead of everything sent after it.
      const slow =
        yield* client`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000000) SELECT count(*) AS c FROM n`.pipe(
          Effect.forkChild,
        )
      yield* Effect.sleep("5 millis")
      // 2,000 chats' statements, each sent behind it: none may hold the main thread for its answer. A 1 ms timer
      // counts how often the main thread was free meanwhile; before, each held it up to 0.25 ms, about all the wait.
      const ticks = { count: 0 }
      const timer = setInterval(() => ticks.count++, 1)
      const answered = yield* Effect.forEach(
        Array.from({ length: 2_000 }, (_, i) => i),
        (i) => client`SELECT ${i} AS i`,
        { concurrency: "unbounded" },
      ).pipe(Effect.ensuring(Effect.sync(() => clearInterval(timer))))
      yield* Fiber.join(slow)
      expect(answered).toHaveLength(2_000)
      expect(ticks.count).toBeGreaterThanOrEqual(50)
    }).pipe(Effect.provide(sqliteLayer({ filename: file })), Effect.scoped)
  }),
)
