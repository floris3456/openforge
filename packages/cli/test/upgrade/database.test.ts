// The rollback copy a release switch makes of the database: taken while the service runs, completed after its stop.
import { NodeServices } from "@effect/platform-node"
import { EffectFlock } from "@opencode/util/effect-flock"
import { Hash } from "@opencode/util/hash"
import { Database } from "bun:sqlite"
import { describe, expect } from "bun:test"
import { Effect, Exit, Fiber, Schedule, Scope } from "effect"
import { readFileSync } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { testEffect } from "../../../core/test/lib/effect"
import { ReleaseDatabase } from "../../src/upgrade/database"
import { layer, root } from "./fixture/fixture"

const it = testEffect(NodeServices.layer)

// The running service's stand-in (fixture/database-writer.ts).
const writer = Effect.fnUntraced(function* (database: string, first: number) {
  const child = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.spawn([process.execPath, path.join(import.meta.dir, "fixture/database-writer.ts"), database, String(first)], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "inherit",
      }),
    ),
    (child) => Effect.sync(() => child.kill("SIGKILL")),
  )
  const lines = child.stdout.pipeThrough(new TextDecoderStream()).getReader()
  const read = Effect.promise(async () => {
    const { value } = await lines.read()
    if (value === undefined) throw new Error("the writer ended")
    return Number(value.trim().split("\n").at(-1))
  })
  yield* read
  const say = (line: string) =>
    Effect.sync(() => {
      void child.stdin.write(`${line}\n`)
      void child.stdin.flush()
    })
  return {
    /** Commits that many rows, one by one, and gives the last one's number. */
    write: (count = 1) => say(String(count)).pipe(Effect.andThen(read)),
    end: (how: "close" | "leave") => say(how).pipe(Effect.andThen(Effect.promise(() => child.exited))),
  }
})

const files = Effect.gen(function* () {
  const directory = yield* root
  const provide = Effect.provide(layer(directory))
  return {
    directory,
    provide,
    database: path.join(directory, "opencode.db"),
    copy: path.join(directory, "releases", "0.1.0", "opencode.db"),
  }
})

const rows = (file: string) => {
  using db = new Database(file, { readonly: true })
  return db.query("SELECT id, hex(data) AS data FROM note ORDER BY id").all()
}

// The two files' pages, without what the header says about the journal mode and how often the file changed.
const pages = (file: string) => {
  const bytes = readFileSync(file)
  for (const [from, to] of [
    [18, 20],
    [24, 28],
    [92, 100],
  ] as const)
    bytes.fill(0, from, to)
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex")
}

describe("the rollback copy", () => {
  for (const clone of [true, false])
    for (const how of ["close", "leave"] as const)
      it.live(
        `${clone ? "cloned where it can be" : "copied"}, holds exactly what the service left when it ${how === "close" ? "stopped" : "was killed"}, its write-ahead log included`,
        () =>
          Effect.gen(function* () {
            const test = yield* files
            const service = yield* writer(test.database, 300)
            const prepared = yield* ReleaseDatabase.prepare(test.database, test.copy, { clone }).pipe(test.provide)
            if (!prepared) throw new Error("no copy")
            // Writes after the copy was taken, twice what SQLite lets a write-ahead log hold before it folds it in and
            // starts it over: only the log has them.
            expect(yield* service.write(700)).toBe(1000)
            expect(yield* Effect.promise(() => fs.exists(test.copy))).toBe(false)
            yield* service.end(how)
            const log = yield* Effect.promise(() => fs.stat(`${test.database}-wal`))
            expect(log.size).toBeGreaterThan(700 * 9000)

            yield* prepared.finish.pipe(test.provide)

            expect(rows(test.copy)).toHaveLength(1000)
            expect(rows(test.copy)).toEqual(rows(test.database))
            expect(pages(test.copy)).toBe(pages(test.database))
            // It can be read later without files beside it, and only its owner can.
            expect(yield* Effect.promise(() => fs.readdir(path.dirname(test.copy)))).toEqual(["opencode.db"])
            expect((yield* Effect.promise(() => fs.stat(test.copy))).mode & 0o777).toBe(0o600)
          }),
      )

  it.live("leaves the service's writes going on while it is taken, and the database whole when it is dropped", () =>
    Effect.gen(function* () {
      const test = yield* files
      const service = yield* writer(test.database, 100)
      const scope = yield* Scope.make()
      yield* ReleaseDatabase.prepare(test.database, test.copy).pipe(test.provide, Scope.provide(scope))
      expect(yield* service.write()).toBe(101)
      yield* Scope.close(scope, Exit.void)
      expect(yield* service.write()).toBe(102)
      yield* service.end("close")
      expect(rows(test.database)).toHaveLength(102)
      expect(yield* Effect.promise(() => fs.readdir(path.dirname(test.copy)))).toEqual([])
    }),
  )

  // The switch lock counts as abandoned once its heartbeat stops for 60 s, and a copy can take longer than that. The copy
  // stands here, on a pipe nobody has written to yet, until the lock's heartbeat went on beside it.
  it.live("is made on a thread of its own, so the switch lock's heartbeat goes on meanwhile", () =>
    Effect.gen(function* () {
      if (process.platform === "win32") return
      const test = yield* files
      const pipe = path.join(test.directory, "pipe")
      yield* Effect.promise(() => Bun.$`mkfifo ${pipe}`)
      const locks = path.join(test.directory, "locks")
      const flock = yield* EffectFlock.Service.pipe(test.provide)
      // Its heartbeat comes every third of the time it may be old.
      yield* flock.acquire("copy", locks, { staleMs: 300 })
      const heartbeat = path.join(locks, `${Hash.fast("copy")}.lock`, "heartbeat")
      const beat = Effect.promise(async () => (await fs.stat(heartbeat)).mtimeMs)
      // Ends the copy even when it holds up this thread, on which the test's own timeout runs too.
      yield* Effect.acquireRelease(
        Effect.sync(() => Bun.spawn(["sh", "-c", 'sleep 20; : > "$0"', pipe])),
        (child) => Effect.sync(() => child.kill()),
      )
      const copying = yield* ReleaseDatabase.stage(pipe, test.database).pipe(
        test.provide,
        Effect.forkChild({ startImmediately: true }),
      )
      const before = yield* beat
      yield* beat.pipe(Effect.repeat({ until: (now) => now > before, schedule: Schedule.spaced("20 millis") }))
      expect(copying.pollUnsafe()).toBeUndefined()
      yield* Effect.promise(() => fs.writeFile(pipe, ""))
      yield* Fiber.join(copying)
    }),
  )

  it.live("is never taken for a good one when it was cut off", () =>
    Effect.gen(function* () {
      const test = yield* files
      const service = yield* writer(test.database, 100)
      const prepared = yield* ReleaseDatabase.prepare(test.database, test.copy).pipe(test.provide)
      yield* service.write()
      yield* service.end("close")
      const partial = path.join(path.dirname(test.copy), "opencode.db.partial")
      yield* Effect.promise(async () => fs.truncate(partial, (await fs.stat(partial)).size - 4096))
      const error = yield* prepared!.finish.pipe(test.provide, Effect.flip)
      expect(error.message).toContain("the copy is cut off")
      expect(yield* Effect.promise(() => fs.exists(test.copy))).toBe(false)
      expect(rows(test.database)).toHaveLength(101)
    }),
  )

  it.live("is never taken for a good one when the last changes could not be added", () =>
    Effect.gen(function* () {
      const test = yield* files
      const service = yield* writer(test.database, 100)
      const prepared = yield* ReleaseDatabase.prepare(test.database, test.copy).pipe(test.provide)
      yield* service.write()
      yield* service.end("close")
      // A folder where the log's copy goes, so it can't be written.
      yield* Effect.promise(() => fs.mkdir(path.join(path.dirname(test.copy), "opencode.db.partial-wal")))
      yield* prepared!.finish.pipe(test.provide, Effect.flip)
      expect(yield* Effect.promise(() => fs.exists(test.copy))).toBe(false)
      expect(rows(test.database)).toHaveLength(101)
    }),
  )

  it.live("says how much space is missing before it writes anything", () =>
    Effect.gen(function* () {
      const test = yield* files
      const service = yield* writer(test.database, 100)
      const error = yield* ReleaseDatabase.prepare(test.database, test.copy, { free: 1_000_000 }).pipe(
        Effect.scoped,
        test.provide,
        Effect.flip,
      )
      expect(error.message).toMatch(
        /^not enough free disk space for the copy of the database: it needs .+ and .+ has 1 MB$/,
      )
      expect(yield* Effect.promise(() => fs.readdir(path.dirname(test.copy)))).toEqual([])
      expect(yield* service.write()).toBe(101)
    }),
  )

  it.live("replaces the copy of an earlier switch and leaves nothing else behind", () =>
    Effect.gen(function* () {
      const test = yield* files
      const service = yield* writer(test.database, 10)
      yield* service.end("close")
      const copy = ReleaseDatabase.copy(test.database, test.copy).pipe(test.provide)
      expect(yield* copy).toBe(true)
      yield* Effect.sync(() => {
        using db = new Database(test.database)
        db.run("DELETE FROM note WHERE id > 5")
      })
      expect(yield* copy).toBe(true)
      expect(rows(test.copy)).toHaveLength(5)
      expect(yield* Effect.promise(() => fs.readdir(path.dirname(test.copy)))).toEqual(["opencode.db"])
    }),
  )

  it.live("never harms the live database through a second name that a switch cut off half-way left it", () =>
    Effect.gen(function* () {
      const test = yield* files
      const service = yield* writer(test.database, 10)
      yield* service.end("close")
      yield* Effect.sync(() => {
        using db = new Database(test.database)
        db.run("CREATE TABLE filler (data BLOB)")
        db.run("INSERT INTO filler VALUES (zeroblob(140000000))")
        db.run("PRAGMA wal_checkpoint(TRUNCATE)")
      })
      const before = pages(test.database)
      yield* Effect.promise(() => fs.link(test.database, `${test.database}.replaced`))
      expect(yield* ReleaseDatabase.copy(test.database, test.copy).pipe(test.provide)).toBe(true)
      expect(yield* Effect.promise(() => fs.exists(`${test.database}.replaced`))).toBe(false)
      expect(pages(test.database)).toBe(before)
      expect(pages(test.copy)).toBe(before)
    }),
  )
})
