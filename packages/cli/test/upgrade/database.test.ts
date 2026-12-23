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

            yield* prepared.finish
            yield* prepared.fold.pipe(test.provide)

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
      const error = yield* prepared!.finish.pipe(Effect.flip)
      expect(error.message).toContain("the copy is cut off")
      expect(yield* Effect.promise(() => fs.exists(test.copy))).toBe(false)
      expect(rows(test.database)).toHaveLength(101)
    }),
  )

  // Folding the log in waits for the disk several times, up to seconds each on a busy one (the workspace's task
  // t50zxwsy385v), so neither the finish does it nor a commit of the service that starts next.
  it.live("lets the next service write without folding the log in, until it is folded itself", () =>
    Effect.gen(function* () {
      const test = yield* files
      const service = yield* writer(test.database, 300)
      const prepared = yield* ReleaseDatabase.prepare(test.database, test.copy).pipe(test.provide)
      yield* service.write(700)
      yield* service.end("close")
      const left = rows(test.database)
      const [file, log] = [pages(test.database), yield* Effect.promise(() => fs.stat(`${test.database}-wal`))]
      yield* prepared!.finish
      expect(yield* Effect.promise(() => fs.exists(test.copy))).toBe(false)

      const next = yield* writer(test.database, 700)
      expect(pages(test.database)).toBe(file)
      expect((yield* Effect.promise(() => fs.stat(`${test.database}-wal`))).size).toBeGreaterThan(log.size)

      yield* prepared!.fold.pipe(test.provide)
      expect(pages(test.database)).not.toBe(file)
      expect(rows(test.copy)).toEqual(left)
      yield* next.write()
      yield* next.end("close")
      expect(rows(test.database)).toHaveLength(1701)
    }),
  )

  // A switch cut off, by a power cut or a kill, after `finish`: what is on the disk at each point until the copy is one
  // file. The next release has written to the live database since.
  const cutOff = Effect.gen(function* () {
    const test = yield* files
    const service = yield* writer(test.database, 300)
    const scope = yield* Scope.make()
    const prepared = yield* ReleaseDatabase.prepare(test.database, test.copy).pipe(test.provide, Scope.provide(scope))
    yield* service.write(200)
    yield* service.end("close")
    const left = rows(test.database)
    yield* prepared!.finish
    yield* Scope.close(scope, Exit.void)
    const next = yield* writer(test.database, 100)
    yield* next.end("close")
    return { ...test, left, partial: `${test.copy}.partial` }
  })
  const points: Record<string, (partial: string) => Promise<void>> = {
    "before any of it was folded": async () => {},
    "with part of it folded": async (partial) => {
      const aside = `${partial}.aside`
      {
        using db = new Database(partial)
        db.query("PRAGMA wal_checkpoint(PASSIVE)").get()
        await fs.copyFile(partial, aside)
        await fs.copyFile(`${partial}-wal`, `${aside}-wal`)
      }
      await fs.rename(aside, partial)
      await fs.rename(`${aside}-wal`, `${partial}-wal`)
      await fs.writeFile(`${partial}-whole`, "")
    },
    "with its log folded and gone": async (partial) => {
      await fs.writeFile(`${partial}-whole`, "")
      const db = new Database(partial)
      db.query("SELECT count(*) FROM note").get()
      db.close(true)
      expect(await fs.exists(`${partial}-wal`)).toBe(false)
    },
  }
  for (const [point, reach] of Object.entries(points))
    it.live(`holds exactly what the service left when the switch was cut off ${point}`, () =>
      Effect.gen(function* () {
        const test = yield* cutOff
        yield* Effect.promise(() => reach(test.partial))
        yield* ReleaseDatabase.foldLeft(test.copy).pipe(test.provide)
        expect(rows(test.copy)).toHaveLength(500)
        expect(rows(test.copy)).toEqual(test.left)
        expect(yield* Effect.promise(() => fs.readdir(path.dirname(test.copy)))).toEqual(["opencode.db"])
      }),
    )

  it.live("is not taken from a switch that was cut off before it held the last changes", () =>
    Effect.gen(function* () {
      const test = yield* files
      const service = yield* writer(test.database, 300)
      yield* ReleaseDatabase.prepare(test.database, test.copy).pipe(test.provide)
      yield* service.write(200)
      // What is on the disk now.
      const cut = path.join(test.directory, "cut", "opencode.db")
      yield* Effect.promise(() => fs.cp(path.dirname(test.copy), path.dirname(cut), { recursive: true }))
      expect(yield* Effect.promise(() => fs.exists(`${cut}.partial-wal`))).toBe(true)
      yield* ReleaseDatabase.foldLeft(cut).pipe(test.provide)
      expect(yield* Effect.promise(() => fs.exists(cut))).toBe(false)
      yield* service.end("close")
    }),
  )

  it.live("takes in a log that started over while the service ran on", () =>
    Effect.gen(function* () {
      const test = yield* files
      const service = yield* writer(test.database, 300)
      // All of the log is in the database before the copy starts, so the next commit starts it over.
      yield* Effect.sync(() => {
        using db = new Database(test.database)
        db.query("PRAGMA wal_checkpoint(PASSIVE)").get()
      })
      const prepared = yield* ReleaseDatabase.prepare(test.database, test.copy).pipe(test.provide)
      yield* service.write(5)
      yield* service.end("close")
      yield* prepared!.finish
      yield* prepared!.fold.pipe(test.provide)
      expect(rows(test.copy)).toHaveLength(305)
      expect(rows(test.copy)).toEqual(rows(test.database))
    }),
  )

  // The service folds the log in every so often, and SQLite then gives another checkpoint no count of the log's pages.
  it.live("holds exactly what the service left when it folded its log in as the copy was taken", () =>
    Effect.gen(function* () {
      const test = yield* files
      const service = yield* writer(test.database, 300)
      const reader = yield* Effect.acquireRelease(
        Effect.sync(() => new Database(test.database)),
        (db) => Effect.sync(() => db.close()),
      )
      reader.run("BEGIN")
      reader.query("SELECT count(*) FROM note").get()
      yield* service.write(20)
      const folder = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.spawn([process.execPath, path.join(import.meta.dir, "fixture/database-folder.ts"), test.database], {
            stderr: "inherit",
          }),
        ),
        (child) => Effect.sync(() => child.kill("SIGKILL")),
      )
      const taken = () => {
        using db = new Database(test.database)
        return db.query<{ log: number }, []>("PRAGMA wal_checkpoint(PASSIVE)").get()!.log === -1
      }
      yield* Effect.sync(taken).pipe(
        Effect.filterOrFail(
          (is) => is,
          () => new Error("the log isn't taken"),
        ),
        Effect.retry(Schedule.max([Schedule.spaced("20 millis"), Schedule.recurs(500)])),
      )

      const prepared = yield* ReleaseDatabase.prepare(test.database, test.copy).pipe(test.provide)
      if (!prepared) throw new Error("no copy")
      expect(taken()).toBe(true)
      folder.kill("SIGKILL")
      yield* Effect.promise(() => folder.exited)
      reader.run("ROLLBACK")
      expect(yield* service.write(30)).toBe(350)
      yield* service.end("leave")
      yield* prepared.finish
      yield* prepared.fold.pipe(test.provide)
      expect(rows(test.copy)).toHaveLength(350)
      expect(rows(test.copy)).toEqual(rows(test.database))
      expect(pages(test.copy)).toBe(pages(test.database))
    }),
  )

  it.live("is never taken for a good one when its last changes were damaged", () =>
    Effect.gen(function* () {
      const test = yield* files
      const service = yield* writer(test.database, 100)
      const prepared = yield* ReleaseDatabase.prepare(test.database, test.copy).pipe(test.provide)
      yield* service.write()
      yield* service.end("close")
      yield* prepared!.finish
      const partial = `${test.copy}.partial`
      const whole = readFileSync(`${partial}-wal`)
      const damaged = Buffer.from(whole)
      damaged.fill(0xff, whole.length - 2100, whole.length - 100)
      yield* Effect.promise(() => fs.writeFile(`${partial}-wal`, damaged))
      const file = readFileSync(partial)
      const error = yield* prepared!.fold.pipe(test.provide, Effect.flip)
      expect(error.message).toMatch(/its last changes are damaged: \d+ of \d+ in .+ can be read/)
      expect(yield* Effect.promise(() => fs.exists(test.copy))).toBe(false)
      expect(rows(test.database)).toHaveLength(101)
      // Nothing of it was touched, so what can still be saved is.
      expect(readFileSync(partial).equals(file)).toBe(true)
      expect(readFileSync(`${partial}-wal`).equals(damaged)).toBe(true)
      yield* Effect.promise(() => fs.writeFile(`${partial}-wal`, whole))
      yield* ReleaseDatabase.foldLeft(test.copy).pipe(test.provide)
      expect(rows(test.copy)).toEqual(rows(test.database))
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

  it.live("counts the room its log needs, for the log's copy and for folding it into both files", () =>
    Effect.gen(function* () {
      const test = yield* files
      yield* writer(test.database, 900)
      const size = (file: string) => Effect.promise(async () => (await fs.stat(file)).size)
      const log = yield* size(`${test.database}-wal`)
      const margin = 256 * 1024 * 1024
      const prepare = (free: number) =>
        ReleaseDatabase.prepare(test.database, test.copy, { free, clone: false }).pipe(Effect.scoped, test.provide)
      const file = yield* size(test.database)
      expect((yield* prepare(margin + file + 3 * log - 1).pipe(Effect.flip)).message).toContain("not enough free")
      expect(yield* prepare(margin + file + 3 * log)).toBeDefined()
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
