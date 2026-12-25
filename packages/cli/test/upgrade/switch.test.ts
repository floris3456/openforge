import { NodeServices } from "@effect/platform-node"
import { Service } from "@opencode/client/effect/service"
import { describeWork, type SwitchWork } from "@opencode/client/promise"
import { EffectFlock } from "@opencode/util/effect-flock"
import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { Deferred, Duration, Effect, Fiber } from "effect"
import fs from "node:fs/promises"
import path from "node:path"
import { ancestors } from "../../../client/test/fixture/service-fixture"
import { testEffect } from "../../../core/test/lib/effect"
import { ReleaseDatabase } from "../../src/upgrade/database"
import { ReleaseLayout } from "../../src/upgrade/layout"
import { ReleaseSwitch } from "../../src/upgrade/switch"
import { SwitchLock } from "../../src/upgrade/switch-lock"
import {
  contender,
  fake,
  happened,
  history,
  keep,
  layer,
  migrations,
  root,
  target,
  writeMigrations,
  type Contender,
  type Serve,
} from "./fixture/fixture"

const it = testEffect(NodeServices.layer)

// An install with `from` in use and its service running, plus `to` kept beside it. What happened to the fake
// services before the test starts is left out of `happened`. With `terminals` the services hold persistent terminals,
// with `writes` they write to their database until they end (see fake-openforge.ts).
const installed = (
  from: string,
  to?: { readonly version: string; readonly serve?: Serve },
  options: { readonly pause?: Duration.Duration; readonly terminals?: boolean; readonly writes?: boolean } = {},
) =>
  Effect.gen(function* () {
    const directory = yield* root
    const base = yield* target(directory)
    const switching = {
      ...base,
      pause: options.pause,
      service: {
        ...base.service,
        env: {
          ...base.service.env,
          ...(options.terminals ? { FAKE_TERMINALS: "1" } : {}),
          ...(options.writes ? { FAKE_WRITES: "1" } : {}),
        },
      },
    }
    yield* Effect.promise(() => keep(switching.layout, from))
    if (to) yield* Effect.promise(() => keep(switching.layout, to.version, { serve: to.serve }))
    yield* ReleaseLayout.point(switching.layout, from).pipe(Effect.provide(layer(directory)))
    const started = yield* ReleaseSwitch.start(switching, from).pipe(Effect.provide(layer(directory)))
    const url = started.endpoint.url
    if (started.paused) yield* Effect.promise(() => fake(url, "/api/experimental/service/resume"))
    yield* Effect.promise(() => fs.rm(history(directory), { force: true }))
    return {
      directory,
      switching,
      url,
      provide: Effect.provide(layer(directory)),
      happened: Effect.promise(() => happened(directory)),
    }
  })

const reported = (switching: ReleaseSwitch.Target) =>
  Effect.gen(function* () {
    const endpoint = yield* Service.discover({ file: switching.service.file })
    if (!endpoint) return undefined
    const info = yield* Effect.promise(() =>
      fetch(new URL("/api/info", endpoint.url)).then((response) => response.json()),
    )
    return info as { version: string; switching?: string }
  })

// What the running service says about its pause.
const paused = (switching: ReleaseSwitch.Target) =>
  Effect.gen(function* () {
    const endpoint = yield* Service.discover({ file: switching.service.file })
    if (!endpoint) return undefined
    const body = yield* Effect.promise(() =>
      fetch(new URL("/api/experimental/service/status", endpoint.url)).then((response) => response.json()),
    )
    return (body as { data: { state: string; startedPaused: boolean } }).data
  })

// What the services wrote to a database with `writes`.
const written = (file: string) => {
  using db = new Database(file, { readonly: true })
  return db
    .query<{ text: string }, []>("SELECT text FROM written ORDER BY rowid")
    .all()
    .map((row) => row.text)
}

const tool = (sessionID: string, name = "webfetch") => ({ sessionID, kind: "tool" as const, name })

describe("pausable", () => {
  test("releases from 0.0.2 on can pause, 0.0.0 and 0.0.1 cannot", () => {
    expect(ReleaseSwitch.pausable("0.0.2")).toBe(true)
    expect(ReleaseSwitch.pausable("0.0.2-beta.1")).toBe(true)
    expect(ReleaseSwitch.pausable("0.0.3")).toBe(true)
    expect(ReleaseSwitch.pausable("0.1.0")).toBe(true)
    expect(ReleaseSwitch.pausable("1.0.0")).toBe(true)
    expect(ReleaseSwitch.pausable("0.0.1")).toBe(false)
    expect(ReleaseSwitch.pausable("0.0.1-beta.2")).toBe(false)
    expect(ReleaseSwitch.pausable("0.0.0")).toBe(false)
    expect(ReleaseSwitch.pausable("not a version")).toBe(false)
  })
})

describe("switch steps", () => {
  it.live("restores a copy and keeps it", () =>
    Effect.gen(function* () {
      const directory = yield* root
      const database = path.join(directory, "opencode.db")
      const copy = path.join(directory, "releases", "0.1.0", "opencode.db")
      const db = new Database(database)
      db.run("PRAGMA journal_mode = WAL")
      db.run("CREATE TABLE note (text TEXT)")
      db.run("INSERT INTO note VALUES ('before')")
      // The open connection keeps the row in the WAL; the copy must still contain it.
      expect(yield* ReleaseDatabase.copy(database, copy).pipe(Effect.provide(layer(directory)))).toBe(true)
      db.run("INSERT INTO note VALUES ('after')")
      db.close()
      yield* ReleaseDatabase.restore(copy, database).pipe(Effect.provide(layer(directory)))
      using restored = new Database(database, { readonly: true })
      expect(restored.query("SELECT text FROM note").all()).toEqual([{ text: "before" }])
      expect(yield* Effect.promise(() => fs.exists(`${database}-wal`))).toBe(false)
      expect(yield* Effect.promise(() => fs.readdir(path.dirname(copy)))).toEqual(["opencode.db"])
      expect(
        yield* ReleaseDatabase.copy(path.join(directory, "missing.db"), copy).pipe(Effect.provide(layer(directory))),
      ).toBe(false)
    }),
  )

  // openforge (spec pictures-files): rows that let go of their pictures leave their pages free in the live file.
  it.live("replaces a database that is mostly free space with a compact one, and leaves any other", () =>
    Effect.gen(function* () {
      const directory = yield* root
      const database = path.join(directory, "opencode.db")
      const copy = path.join(directory, "releases", "0.1.0", "opencode.db")
      yield* Effect.sync(() => {
        using db = new Database(database)
        db.run("PRAGMA journal_mode = WAL")
        db.run("CREATE TABLE picture (id INTEGER PRIMARY KEY, data BLOB NOT NULL)")
        db.run(
          "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100) INSERT INTO picture (data) SELECT randomblob(40000) FROM n",
        )
      })
      const shrink = () =>
        Effect.gen(function* () {
          const prepared = yield* ReleaseDatabase.prepare(database, copy)
          const finished = yield* prepared!.finish
          yield* prepared!.fold
          return finished.mostlyFree ? yield* ReleaseDatabase.shrink(database) : undefined
        }).pipe(Effect.scoped, Effect.provide(layer(directory)))
      // Full: it stays.
      expect(yield* shrink()).toBeUndefined()

      yield* Effect.sync(() => {
        using db = new Database(database)
        db.run("UPDATE picture SET data = x'' WHERE id > 1")
      })
      const before = (yield* Effect.promise(() => fs.stat(database))).size
      const shrunk = yield* shrink()
      expect(shrunk?.from).toBe(before)
      // The rollback copy stays as the service left the database, free pages included.
      expect((yield* Effect.promise(() => fs.stat(copy))).size).toBe(before)
      expect(shrunk!.to * 4).toBeLessThan(shrunk!.from)
      expect((yield* Effect.promise(() => fs.stat(database))).size).toBe(shrunk!.to)
      using shrunkDatabase = new Database(database, { readonly: true })
      expect(shrunkDatabase.query("SELECT count(*) AS rows, sum(length(data)) AS bytes FROM picture").get()).toEqual({
        rows: 100,
        bytes: 40000,
      })
    }),
  )

  it.live("reads the migration journal of a database", () =>
    Effect.gen(function* () {
      const directory = yield* root
      const database = path.join(directory, "opencode.db")
      yield* Effect.promise(async () => writeMigrations(database, ["20260101_a", "20260202_b"]))
      const read = (file: string) => ReleaseDatabase.migrations(file).pipe(Effect.provide(layer(directory)))
      expect((yield* read(database))?.toSorted()).toEqual(["20260101_a", "20260202_b"])
      expect(yield* read(path.join(directory, "missing.db"))).toBeUndefined()
      yield* Effect.sync(() => new Database(path.join(directory, "empty.db")).close())
      expect(yield* read(path.join(directory, "empty.db"))).toEqual([])
    }),
  )

  it.live(
    "starts the service from current paused and requires it to report the version",
    () =>
      Effect.gen(function* () {
        const test = yield* installed("0.1.0", { version: "0.1.1", serve: "wrong-version" })
        const info = yield* reported(test.switching)
        expect(info?.version).toBe("0.1.0")
        // The service a switch starts skips the switch lock it would otherwise wait for.
        expect(info?.switching).toBe("1")
        yield* Service.stop(test.switching.service)
        expect(yield* Service.discover({ file: test.switching.service.file })).toBeUndefined()
        yield* ReleaseLayout.point(test.switching.layout, "0.1.1").pipe(test.provide)
        const error = yield* ReleaseSwitch.start(test.switching, "0.1.1").pipe(test.provide, Effect.flip)
        expect(error.message).toContain("did not answer with that version within 4s")
        expect(yield* test.happened).toEqual(["0.1.0 stopped", "0.1.1 started paused", "0.1.1 stopped"])
      }),
    15_000,
  )

  it.live("starts a release from before 0.1.0 without pausing it, as it has no such flag", () =>
    Effect.gen(function* () {
      const directory = yield* root
      const switching = yield* target(directory)
      yield* Effect.promise(() => keep(switching.layout, "0.0.1"))
      yield* ReleaseLayout.point(switching.layout, "0.0.1").pipe(Effect.provide(layer(directory)))
      const started = yield* ReleaseSwitch.start(switching, "0.0.1").pipe(Effect.provide(layer(directory)))
      expect(started.paused).toBe(false)
      expect(yield* Effect.promise(() => happened(directory))).toEqual(["0.0.1 started"])
    }),
  )

  it.live("fails the check of a service that cannot read its database and stops it", () =>
    Effect.gen(function* () {
      const test = yield* installed("0.1.0", { version: "0.1.1", serve: "unreadable" })
      yield* Service.stop(test.switching.service)
      yield* ReleaseLayout.point(test.switching.layout, "0.1.1").pipe(test.provide)
      const error = yield* ReleaseSwitch.start(test.switching, "0.1.1").pipe(test.provide, Effect.flip)
      expect(error.message).toContain("failed its check: it could not read its database")
      expect(yield* test.happened).toEqual(["0.1.0 stopped", "0.1.1 started paused", "0.1.1 stopped"])
    }),
  )

  // The TUI that switches replaces itself with the new release next and would never reap a child.
  it.live("starts the service outside the switching process", () =>
    Effect.gen(function* () {
      const test = yield* installed("0.1.0")
      const info = yield* Effect.promise(() => Bun.file(test.switching.service.file).json())
      expect(ancestors(info.pid)).not.toContain(process.pid)
    }),
  )
})

describe("switch", () => {
  it.live("pauses the old service, stops it, starts the new one paused, checks it and resumes it", () =>
    Effect.gen(function* () {
      const test = yield* installed("0.1.0", { version: "0.1.1" })
      const result = yield* ReleaseSwitch.run(test.switching, { from: "0.1.0", to: "0.1.1" }).pipe(test.provide)
      expect(result).toEqual({ type: "switched", from: "0.1.0", to: "0.1.1" })
      expect(yield* test.happened).toEqual(["0.1.0 paused", "0.1.0 stopped", "0.1.1 started paused", "0.1.1 resumed"])
      expect(yield* ReleaseLayout.current(test.switching.layout).pipe(test.provide)).toBe("0.1.1")
      expect((yield* reported(test.switching))?.version).toBe("0.1.1")
      expect(yield* paused(test.switching)).toMatchObject({ state: "running", startedPaused: false })
      expect(migrations(ReleaseSwitch.copyOf(test.switching, "0.1.0"))).toEqual(["m-0.1.0"])
      expect(migrations(test.switching.database)).toEqual(["m-0.1.0", "m-0.1.1"])
      expect(yield* ReleaseLayout.bad(test.switching.layout).pipe(test.provide)).toEqual({})
      const log = yield* Effect.promise(() => fs.readFile(test.switching.log, "utf8"))
      expect(log).toContain("0.1.0 -> 0.1.1: pausing the background service (at most 2m)")
      expect(log).toContain("0.1.0 -> 0.1.1: paused; 1 chat(s) rest")
    }),
  )

  it.live("removes nothing itself: old releases and copies are set aside for the service that runs next", () =>
    Effect.gen(function* () {
      const test = yield* installed("0.1.0", { version: "0.1.1" })
      const { layout } = test.switching
      yield* Effect.promise(() => Promise.all(["0.0.7", "0.0.8", "0.0.9"].map((version) => keep(layout, version))))
      const copy = ReleaseSwitch.copyOf(test.switching, "0.0.8")
      yield* Effect.promise(() => fs.writeFile(copy, "the database 0.0.8 left"))
      yield* Effect.promise(() => fs.writeFile(ReleaseSwitch.copyOf(test.switching, "0.1.0"), "an earlier copy"))
      const result = yield* ReleaseSwitch.run(test.switching, { from: "0.1.0", to: "0.1.1" }).pipe(test.provide)
      expect(result).toEqual({ type: "switched", from: "0.1.0", to: "0.1.1" })
      expect(yield* ReleaseLayout.installed(layout).pipe(test.provide)).toEqual(["0.1.1", "0.1.0", "0.0.9"])
      const old = (yield* Effect.promise(() => fs.readdir(layout.old))).toSorted()
      expect(old.map((name) => name.slice(0, name.lastIndexOf(".")))).toEqual([
        "0.0.7",
        "0.0.8",
        "opencode.db.replaced",
      ])
      expect(
        yield* Effect.promise(() => fs.readFile(path.join(layout.old, old[1]!, path.basename(copy)), "utf8")),
      ).toBe("the database 0.0.8 left")
      expect(migrations(ReleaseSwitch.copyOf(test.switching, "0.1.0"))).toEqual(["m-0.1.0"])
    }),
  )

  it.live("replaces a database that is mostly free space with a compact one, which keeps every row", () =>
    Effect.gen(function* () {
      const test = yield* installed("0.1.0", { version: "0.1.1" })
      yield* Effect.sync(() => {
        using db = new Database(test.switching.database)
        db.run("CREATE TABLE picture (id INTEGER PRIMARY KEY, data BLOB NOT NULL)")
        db.run(
          "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100) INSERT INTO picture (data) SELECT randomblob(40000) FROM n",
        )
        db.run("UPDATE picture SET data = x''")
      })
      const before = (yield* Effect.promise(() => fs.stat(test.switching.database))).size

      const result = yield* ReleaseSwitch.run(test.switching, { from: "0.1.0", to: "0.1.1" }).pipe(test.provide)

      expect(result).toEqual({ type: "switched", from: "0.1.0", to: "0.1.1" })
      expect((yield* Effect.promise(() => fs.stat(test.switching.database))).size * 4).toBeLessThan(before)
      expect(migrations(test.switching.database)).toEqual(["m-0.1.0", "m-0.1.1"])
      using live = new Database(test.switching.database, { readonly: true })
      expect(live.query("SELECT count(*) AS rows FROM picture").get()).toEqual({ rows: 100 })
      const log = yield* Effect.promise(() => fs.readFile(test.switching.log, "utf8"))
      expect(log).toContain("0.1.0 -> 0.1.1: the database had mostly free space; a compact copy replaced it in ")
    }),
  )

  it.live("switches while a tool runs, once the tool has returned, reporting what it waits for", () =>
    Effect.gen(function* () {
      const test = yield* installed("0.1.0", { version: "0.1.1" })
      yield* Effect.promise(() => fake(test.url, "/fake/work", [tool("ses_a"), tool("ses_untitled", "bash")]))
      const reports = yield* Deferred.make<ReadonlyArray<SwitchWork>>()
      const running = yield* ReleaseSwitch.run(test.switching, {
        from: "0.1.0",
        to: "0.1.1",
        onWaiting: (waiting) => Deferred.doneUnsafe(reports, Effect.succeed(waiting)),
      }).pipe(test.provide, Effect.forkChild({ startImmediately: true }))
      const reported = yield* Deferred.await(reports).pipe(Effect.timeout("5 seconds"))
      // Each chat is read for its title.
      expect(reported).toEqual([{ ...tool("ses_a"), title: "Fix the tests" }, tool("ses_untitled", "bash")])
      expect(describeWork(reported)).toBe('webfetch in "Fix the tests", bash in an untitled chat')
      // Nothing has stopped while the tool runs.
      expect(yield* test.happened).toEqual([])
      // The pause names the release it is for, so the open screens can say what they will reconnect to.
      expect(yield* paused(test.switching)).toMatchObject({ state: "pausing", version: "0.1.1" })
      yield* Effect.promise(() => fake(test.url, "/fake/finish?sessionID=ses_a"))
      yield* Effect.promise(() => fake(test.url, "/fake/finish?sessionID=ses_untitled"))
      expect(yield* Fiber.join(running).pipe(Effect.timeout("10 seconds"))).toEqual({
        type: "switched",
        from: "0.1.0",
        to: "0.1.1",
      })
      expect(yield* test.happened).toEqual(["0.1.0 paused", "0.1.0 stopped", "0.1.1 started paused", "0.1.1 resumed"])
    }),
  )

  it.live("leaves the service running when the pause gives up, and switches once the work it reported finished", () =>
    Effect.gen(function* () {
      const test = yield* installed("0.1.0", { version: "0.1.1" }, { pause: Duration.seconds(1) })
      yield* Effect.promise(() => fake(test.url, "/fake/work", [tool("ses_a")]))
      const busy = yield* ReleaseSwitch.run(test.switching, { from: "0.1.0", to: "0.1.1" }).pipe(test.provide)
      expect(busy).toEqual({
        type: "busy",
        expired: { limit: 1_000, waiting: [{ ...tool("ses_a"), title: "Fix the tests" }] },
      })
      expect(yield* test.happened).toEqual(["0.1.0 pause expired"])
      expect((yield* reported(test.switching))?.version).toBe("0.1.0")
      expect(yield* paused(test.switching)).toMatchObject({ state: "running" })
      const log = yield* Effect.promise(() => fs.readFile(test.switching.log, "utf8"))
      expect(log).toContain(
        'the pause gave up after 1s and the service carries on; switching once this has finished: webfetch in "Fix the tests"',
      )

      const before = Number(yield* Effect.promise(() => fake(test.url, "/fake/reads?of=status")))
      const finished = yield* ReleaseSwitch.finished(test.switching, [tool("ses_a")]).pipe(
        test.provide,
        Effect.forkChild({ startImmediately: true }),
      )
      // It reads the status once it listens, and again after each event while it waits.
      const reads = (count: number) =>
        Effect.promise(() => fake(test.url, `/fake/reads?of=status&count=${before + count}`)).pipe(
          Effect.timeout("5 seconds"),
        )
      yield* reads(1)
      // The chat's step ends while its tool keeps running: the switch keeps waiting, so it reads again after the next.
      yield* Effect.promise(() => fake(test.url, "/fake/step?sessionID=ses_a"))
      yield* reads(2)
      yield* Effect.promise(() => fake(test.url, "/fake/step?sessionID=ses_a"))
      yield* reads(3)
      yield* Effect.promise(() => fake(test.url, "/fake/finish?sessionID=ses_a"))
      yield* Fiber.join(finished).pipe(Effect.timeout("5 seconds"))

      const result = yield* ReleaseSwitch.run(test.switching, { from: "0.1.0", to: "0.1.1" }).pipe(test.provide)
      expect(result).toEqual({ type: "switched", from: "0.1.0", to: "0.1.1" })
      expect((yield* test.happened).slice(1)).toEqual([
        "0.1.0 paused",
        "0.1.0 stopped",
        "0.1.1 started paused",
        "0.1.1 resumed",
      ])
    }),
  )

  it.live("opens the old service again when the switch is dropped while it pauses", () =>
    Effect.gen(function* () {
      const test = yield* installed("0.1.0", { version: "0.1.1" })
      yield* Effect.promise(() => fake(test.url, "/fake/work", [tool("ses_a")]))
      const reports = yield* Deferred.make<void>()
      const running = yield* ReleaseSwitch.run(test.switching, {
        from: "0.1.0",
        to: "0.1.1",
        onWaiting: () => Deferred.doneUnsafe(reports, Effect.void),
      }).pipe(test.provide, Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(reports).pipe(Effect.timeout("5 seconds"))
      yield* Fiber.interrupt(running)
      expect(yield* test.happened).toEqual(["0.1.0 resumed"])
      expect(yield* paused(test.switching)).toMatchObject({ state: "running" })
      expect(yield* ReleaseLayout.current(test.switching.layout).pipe(test.provide)).toBe("0.1.0")
    }),
  )

  // The main thread of a service at work stood still for 5.3 s as a switch asked for it: it was taken for no service,
  // and three chats were cut short.
  describe("a service whose main thread is held up", () => {
    const stall = (url: string, at: string, late = 0) =>
      Effect.promise(() => fake(url, `/fake/stall?at=${at}&ms=5000&late=${late}`))
    const logged = (switching: ReleaseSwitch.Target) =>
      Effect.promise(() => fs.readFile(switching.log, "utf8")).pipe(
        Effect.map(
          (text) => text.split("\n").filter((line) => line.includes("does not answer; asking it again")).length,
        ),
      )

    for (const at of ["info", "status", "pause"])
      it.live(`is asked again and pauses: ${at}`, () =>
        Effect.gen(function* () {
          const test = yield* installed("0.1.0", { version: "0.1.1" })
          yield* stall(test.url, at)
          const result = yield* ReleaseSwitch.run(test.switching, { from: "0.1.0", to: "0.1.1" }).pipe(test.provide)
          expect(result).toEqual({ type: "switched", from: "0.1.0", to: "0.1.1" })
          expect(yield* test.happened).toEqual([
            "0.1.0 stalls",
            "0.1.0 paused",
            "0.1.0 stopped",
            "0.1.1 started paused",
            "0.1.1 resumed",
          ])
          // The pause may take its time, so only the questions before it say that an answer stays out.
          expect(yield* logged(test.switching)).toBe(at === "pause" ? 0 : 1)
        }),
      )

    it.live("hands its persistent terminals on", () =>
      Effect.gen(function* () {
        const test = yield* installed("0.1.0", { version: "0.1.1" }, { terminals: true })
        yield* stall(test.url, "handoff")
        yield* ReleaseSwitch.run(test.switching, { from: "0.1.0", to: "0.1.1" }).pipe(test.provide)
        expect((yield* test.happened).slice(0, 5)).toEqual([
          "0.1.0 paused",
          "0.1.0 stalls",
          "0.1.0 handoff ticket-0.1.0",
          "0.1.0 stopped",
          "0.1.1 adopts ticket-0.1.0",
        ])
      }),
    )

    it.live("is open again when the switch was dropped before it read the pause", () =>
      Effect.gen(function* () {
        const test = yield* installed("0.1.0", { version: "0.1.1" })
        yield* Effect.promise(() => fake(test.url, "/fake/work", [tool("ses_a")]))
        yield* stall(test.url, "pause", 500)
        const running = yield* ReleaseSwitch.run(test.switching, { from: "0.1.0", to: "0.1.1" }).pipe(
          test.provide,
          Effect.forkChild({ startImmediately: true }),
        )
        yield* Effect.promise(async () => {
          while (!(await happened(test.directory)).includes("0.1.0 stalls")) await Bun.sleep(20)
        }).pipe(Effect.timeout("10 seconds"))
        yield* Fiber.interrupt(running)
        // Longer than the service takes to read the pause it was asked for before.
        yield* Effect.promise(() => Bun.sleep(1_000))
        yield* Effect.promise(() => fake(test.url, "/fake/finish?sessionID=ses_a"))
        expect(yield* paused(test.switching)).toMatchObject({ state: "running" })
        expect(yield* test.happened).toEqual(["0.1.0 stalls", "0.1.0 resumed"])
      }),
    )

    it.live("is still waited for while a chat runs on it that it can't pause", () =>
      Effect.gen(function* () {
        const test = yield* installed("0.0.1", { version: "0.1.0" })
        yield* Effect.promise(() => fake(test.url, "/fake/busy"))
        const before = Number(yield* Effect.promise(() => fake(test.url, "/fake/reads?of=active")))
        yield* stall(test.url, "info")
        const idle = yield* ReleaseSwitch.idle(test.switching).pipe(
          test.provide,
          Effect.forkChild({ startImmediately: true }),
        )
        yield* Effect.promise(() => fake(test.url, `/fake/reads?of=active&count=${before + 1}`)).pipe(
          Effect.timeout("12 seconds"),
        )
        yield* Effect.promise(() => fake(test.url, "/fake/idle"))
        yield* Fiber.join(idle).pipe(Effect.timeout("5 seconds"))
      }),
    )

    it.live(
      "is replaced without a pause when it never answers, and the log says what that costs",
      () =>
        Effect.gen(function* () {
          const test = yield* installed("0.1.0", { version: "0.1.1" }, { pause: Duration.seconds(1) })
          yield* Effect.promise(() => fake(test.url, "/fake/hang"))
          const result = yield* ReleaseSwitch.run(test.switching, { from: "0.1.0", to: "0.1.1" }).pipe(test.provide)
          expect(result).toEqual({ type: "switched", from: "0.1.0", to: "0.1.1" })
          expect(yield* test.happened).toEqual(["0.1.0 stopped", "0.1.1 started paused", "0.1.1 resumed"])
          const log = yield* Effect.promise(() => fs.readFile(test.switching.log, "utf8"))
          expect(log).toContain(
            "the running service gave no answer for 1s; switching without a pause, which cuts its running chats short",
          )
        }),
      40_000,
    )
  })

  it.live("switches at once when the registered service's process is gone", () =>
    Effect.gen(function* () {
      const test = yield* installed("0.1.0", { version: "0.1.1" })
      // The request ends with the process that got it.
      yield* Effect.promise(() => fake(test.url, "/fake/die").catch(() => undefined))
      const result = yield* ReleaseSwitch.run(test.switching, { from: "0.1.0", to: "0.1.1" }).pipe(test.provide)
      expect(result).toEqual({ type: "switched", from: "0.1.0", to: "0.1.1" })
      const log = yield* Effect.promise(() => fs.readFile(test.switching.log, "utf8"))
      expect(log).not.toContain("does not answer")
    }),
  )

  describe("an automatic update without a running service", () => {
    // Stopped on purpose, or ended in a crash that left its registration.
    for (const how of ["stopped", "crashed"] as const)
      it.live(`checks the new release and leaves no service, one that ${how} before`, () =>
        Effect.gen(function* () {
          const test = yield* installed("0.1.0", { version: "0.1.1" })
          if (how === "stopped") yield* Service.stop({ file: test.switching.service.file }).pipe(test.provide)
          else yield* Effect.promise(() => fake(test.url, "/fake/die").catch(() => undefined))
          yield* Effect.promise(() => fs.rm(history(test.directory), { force: true }))
          const result = yield* ReleaseSwitch.run(test.switching, { from: "0.1.0", to: "0.1.1", automatic: true }).pipe(
            test.provide,
          )
          expect(result).toEqual({ type: "switched", from: "0.1.0", to: "0.1.1" })
          // Never resumed: no chat goes on meanwhile.
          expect(yield* test.happened).toEqual(["0.1.1 started paused", "0.1.1 stopped"])
          expect(yield* ReleaseLayout.current(test.switching.layout).pipe(test.provide)).toBe("0.1.1")
          expect(yield* reported(test.switching)).toBeUndefined()
          const log = yield* Effect.promise(() => fs.readFile(test.switching.log, "utf8"))
          expect(log).toContain("switched; no service runs, as before")
        }),
      )

    it.live("goes back to the old release when the new one fails, and starts none either", () =>
      Effect.gen(function* () {
        const test = yield* installed("0.1.0", { version: "0.1.1", serve: "crash" })
        yield* Service.stop({ file: test.switching.service.file }).pipe(test.provide)
        yield* Effect.promise(() => fs.rm(history(test.directory), { force: true }))
        const result = yield* ReleaseSwitch.run(test.switching, { from: "0.1.0", to: "0.1.1", automatic: true }).pipe(
          test.provide,
        )
        expect(result).toMatchObject({ type: "rolled-back", from: "0.1.0", to: "0.1.1", restored: true })
        expect(yield* test.happened).toEqual([])
        expect(yield* ReleaseLayout.current(test.switching.layout).pipe(test.provide)).toBe("0.1.0")
        expect(yield* reported(test.switching)).toBeUndefined()
        expect(migrations(test.switching.database)).toEqual(["m-0.1.0"])
        expect(Object.keys(yield* ReleaseLayout.bad(test.switching.layout).pipe(test.provide))).toEqual(["0.1.1"])
      }),
    )

    it.live("two at once try a release that fails once, and by hand it is tried again", () =>
      Effect.gen(function* () {
        const test = yield* installed("0.1.0", { version: "0.1.1", serve: "wrong-version" })
        yield* Service.stop({ file: test.switching.service.file }).pipe(test.provide)
        yield* Effect.promise(() => fs.rm(history(test.directory), { force: true }))
        const input = { from: "0.1.0", to: "0.1.1", automatic: true }
        const both = yield* Effect.all(
          [1, 2].map(() => ReleaseSwitch.run(test.switching, input).pipe(test.provide, Effect.result)),
          { concurrency: "unbounded" },
        )
        expect(both.map((result) => result._tag).toSorted()).toEqual(["Failure", "Success"])
        const starts = Effect.map(test.happened, (lines) => lines.filter((line) => line.includes("started")).length)
        expect(yield* starts).toBe(1)
        yield* ReleaseSwitch.run(test.switching, { from: "0.1.0", to: "0.1.1" }).pipe(test.provide)
        expect(yield* starts).toBe(3)
      }),
    )

    it.live("by hand it starts the service, as before", () =>
      Effect.gen(function* () {
        const test = yield* installed("0.1.0", { version: "0.1.1" })
        yield* Service.stop({ file: test.switching.service.file }).pipe(test.provide)
        yield* ReleaseSwitch.run(test.switching, { from: "0.1.0", to: "0.1.1" }).pipe(test.provide)
        expect((yield* reported(test.switching))?.version).toBe("0.1.1")
      }),
    )
  })

  it.live("switches a service from before 0.1.0 once no chat runs on it, as those releases did", () =>
    Effect.gen(function* () {
      const test = yield* installed("0.0.1", { version: "0.1.0" })
      yield* Effect.promise(() => fake(test.url, "/fake/busy"))
      const busy = yield* ReleaseSwitch.run(test.switching, { from: "0.0.1", to: "0.1.0" }).pipe(test.provide)
      expect(busy).toEqual({ type: "busy" })
      expect(yield* test.happened).toEqual([])
      const log = yield* Effect.promise(() => fs.readFile(test.switching.log, "utf8"))
      expect(log).toContain("0.0.1 -> 0.1.0: the running service cannot pause; switching once no chat is running")

      const before = Number(yield* Effect.promise(() => fake(test.url, "/fake/reads?of=active")))
      const idle = yield* ReleaseSwitch.idle(test.switching).pipe(
        test.provide,
        Effect.forkChild({ startImmediately: true }),
      )
      // It reads the running chats once it listens, and again after each execution that ends while it waits.
      const reads = (count: number) =>
        Effect.promise(() => fake(test.url, `/fake/reads?of=active&count=${before + count}`)).pipe(
          Effect.timeout("5 seconds"),
        )
      yield* reads(1)
      // Another chat's execution ends while one still runs: it keeps waiting, so it reads again after the next.
      yield* Effect.promise(() => fake(test.url, "/fake/executed"))
      yield* reads(2)
      yield* Effect.promise(() => fake(test.url, "/fake/executed"))
      yield* reads(3)
      yield* Effect.promise(() => fake(test.url, "/fake/idle"))
      yield* Fiber.join(idle).pipe(Effect.timeout("5 seconds"))

      const result = yield* ReleaseSwitch.run(test.switching, { from: "0.0.1", to: "0.1.0" }).pipe(test.provide)
      expect(result).toEqual({ type: "switched", from: "0.0.1", to: "0.1.0" })
      expect(yield* test.happened).toEqual(["0.0.1 stopped", "0.1.0 started paused", "0.1.0 resumed"])
    }),
  )

  it.live("rolls back the link, the database and the service when the new service crashes", () =>
    Effect.gen(function* () {
      const test = yield* installed("0.1.0", { version: "0.1.1", serve: "crash" })
      const result = yield* ReleaseSwitch.run(test.switching, { from: "0.1.0", to: "0.1.1" }).pipe(test.provide)
      expect(result).toMatchObject({ type: "rolled-back", from: "0.1.0", to: "0.1.1", restored: true })
      if (result.type !== "rolled-back") return
      expect(result.reason).toContain("exited (code 3)")
      expect(result.reason).toContain("fake openforge 0.1.1 crashed on start")
      // The old release starts paused and resumes, so the chats that rested continue there.
      expect(yield* test.happened).toEqual(["0.1.0 paused", "0.1.0 stopped", "0.1.0 started paused", "0.1.0 resumed"])
      expect(yield* ReleaseLayout.current(test.switching.layout).pipe(test.provide)).toBe("0.1.0")
      expect((yield* reported(test.switching))?.version).toBe("0.1.0")
      expect(yield* paused(test.switching)).toMatchObject({ state: "running", startedPaused: false })
      // The crashed release had already migrated the database; the restored copy has no trace of it.
      expect(migrations(test.switching.database)).toEqual(["m-0.1.0"])
      const bad = yield* ReleaseLayout.bad(test.switching.layout).pipe(test.provide)
      expect(Object.keys(bad)).toEqual(["0.1.1"])
      expect(bad["0.1.1"].log).toBe(test.switching.log)
      const log = yield* Effect.promise(() => fs.readFile(test.switching.log, "utf8"))
      expect(log).toContain("0.1.0 -> 0.1.1: failed: ")
      expect(log).toContain("rolled back; the service reports 0.1.0")
    }),
  )

  it.live("rolls back when the new release can't be marked bad either, as on a full disk", () =>
    Effect.gen(function* () {
      const test = yield* installed("0.1.0", { version: "0.1.1", serve: "crash" })
      // A folder where the mark is written.
      yield* Effect.promise(() => fs.mkdir(`${test.switching.layout.state}.${process.pid}.tmp`))
      const result = yield* ReleaseSwitch.run(test.switching, { from: "0.1.0", to: "0.1.1" }).pipe(test.provide)
      expect(result).toMatchObject({ type: "rolled-back", from: "0.1.0", to: "0.1.1", restored: true })
      expect((yield* reported(test.switching))?.version).toBe("0.1.0")
      const log = yield* Effect.promise(() => fs.readFile(test.switching.log, "utf8"))
      expect(log).toContain("could not mark 0.1.1 as bad: ")
    }),
  )

  it.live("hands the persistent terminals on to the new release", () =>
    Effect.gen(function* () {
      const test = yield* installed("0.1.0", { version: "0.1.1" }, { terminals: true })
      const result = yield* ReleaseSwitch.run(test.switching, { from: "0.1.0", to: "0.1.1" }).pipe(test.provide)
      expect(result).toEqual({ type: "switched", from: "0.1.0", to: "0.1.1" })
      expect(yield* test.happened).toEqual([
        "0.1.0 paused",
        "0.1.0 handoff ticket-0.1.0",
        "0.1.0 stopped",
        "0.1.1 adopts ticket-0.1.0",
        "0.1.1 started paused",
        "0.1.1 resumed",
      ])
    }),
  )

  it.live(
    "gives the persistent terminals back to the old release when the new service crashed before it registered",
    () =>
      Effect.gen(function* () {
        const test = yield* installed("0.1.0", { version: "0.1.1", serve: "crash" }, { terminals: true })
        const result = yield* ReleaseSwitch.run(test.switching, { from: "0.1.0", to: "0.1.1" }).pipe(test.provide)
        expect(result).toMatchObject({ type: "rolled-back", restored: true })
        // 0.1.1 crashed before it took the terminals over, so the ticket 0.1.0 handed them on with is still good.
        expect(yield* test.happened).toEqual([
          "0.1.0 paused",
          "0.1.0 handoff ticket-0.1.0",
          "0.1.0 stopped",
          "0.1.1 adopts ticket-0.1.0",
          "0.1.0 adopts ticket-0.1.0",
          "0.1.0 started paused",
          "0.1.0 resumed",
        ])
      }),
  )

  for (const serve of ["unreadable", "runner-lost", "unresumable"] as const)
    it.live(
      `gives the persistent terminals back to the old release when the new service took them and then failed (${serve})`,
      () =>
        Effect.gen(function* () {
          const test = yield* installed("0.1.0", { version: "0.1.1", serve }, { terminals: true })
          const result = yield* ReleaseSwitch.run(test.switching, { from: "0.1.0", to: "0.1.1" }).pipe(test.provide)
          expect(result).toMatchObject({ type: "rolled-back", restored: true })
          // 0.1.1 took the terminals over as it started; asked before it stops, it hands them back with its own ticket.
          expect(yield* test.happened).toEqual([
            "0.1.0 paused",
            "0.1.0 handoff ticket-0.1.0",
            "0.1.0 stopped",
            "0.1.1 adopts ticket-0.1.0",
            "0.1.1 started paused",
            "0.1.1 handoff ticket-0.1.1",
            "0.1.1 stopped",
            "0.1.0 adopts ticket-0.1.1",
            "0.1.0 started paused",
            "0.1.0 resumed",
          ])
        }),
    )

  it.live("rolls back when the new service can't reach a tool runner that holds commands", () =>
    Effect.gen(function* () {
      const test = yield* installed("0.1.0", { version: "0.1.1", serve: "runner-lost" })
      const result = yield* ReleaseSwitch.run(test.switching, { from: "0.1.0", to: "0.1.1" }).pipe(test.provide)
      expect(result).toMatchObject({ type: "rolled-back", restored: true })
      if (result.type !== "rolled-back") return
      expect(result.reason).toContain(
        "failed its check: it can't reach the tool runner of openforge 0.1.0 (it speaks no protocol this release knows)",
      )
      expect(yield* test.happened).toEqual([
        "0.1.0 paused",
        "0.1.0 stopped",
        "0.1.1 started paused",
        "0.1.1 stopped",
        "0.1.0 started paused",
        "0.1.0 resumed",
      ])
      expect((yield* reported(test.switching))?.version).toBe("0.1.0")
      expect(Object.keys(yield* ReleaseLayout.bad(test.switching.layout).pipe(test.provide))).toEqual(["0.1.1"])
    }),
  )

  it.live("rolls back when the new service cannot read its database", () =>
    Effect.gen(function* () {
      const test = yield* installed("0.1.0", { version: "0.1.1", serve: "unreadable" })
      const result = yield* ReleaseSwitch.run(test.switching, { from: "0.1.0", to: "0.1.1" }).pipe(test.provide)
      expect(result).toMatchObject({ type: "rolled-back", restored: true })
      if (result.type !== "rolled-back") return
      expect(result.reason).toContain("failed its check: it could not read its database")
      expect(yield* test.happened).toEqual([
        "0.1.0 paused",
        "0.1.0 stopped",
        "0.1.1 started paused",
        "0.1.1 stopped",
        "0.1.0 started paused",
        "0.1.0 resumed",
      ])
      expect((yield* reported(test.switching))?.version).toBe("0.1.0")
      expect(migrations(test.switching.database)).toEqual(["m-0.1.0"])
      expect(Object.keys(yield* ReleaseLayout.bad(test.switching.layout).pipe(test.provide))).toEqual(["0.1.1"])
    }),
  )

  it.live(
    "rolls back when the new service answers with another version",
    () =>
      Effect.gen(function* () {
        const test = yield* installed("0.1.0", { version: "0.1.1", serve: "wrong-version" })
        const result = yield* ReleaseSwitch.run(test.switching, { from: "0.1.0", to: "0.1.1" }).pipe(test.provide)
        expect(result).toMatchObject({ type: "rolled-back", restored: true })
        expect(yield* ReleaseLayout.current(test.switching.layout).pipe(test.provide)).toBe("0.1.0")
        expect((yield* reported(test.switching))?.version).toBe("0.1.0")
        expect(yield* paused(test.switching)).toMatchObject({ state: "running" })
        expect(migrations(test.switching.database)).toEqual(["m-0.1.0"])
      }),
    15_000,
  )

  it.live("copies the database while the old service runs, and adds what it wrote since once it has stopped", () =>
    Effect.gen(function* () {
      const test = yield* installed("0.1.0", { version: "0.1.1" }, { writes: true })
      yield* Effect.sync(() => {
        using db = new Database(test.switching.database)
        db.run("CREATE TABLE filler (data BLOB)")
        db.run("INSERT INTO filler VALUES (randomblob(3000000))")
        db.run("PRAGMA wal_checkpoint(TRUNCATE)")
      })
      const result = yield* ReleaseSwitch.run(test.switching, { from: "0.1.0", to: "0.1.1" }).pipe(test.provide)
      expect(result).toEqual({ type: "switched", from: "0.1.0", to: "0.1.1" })
      // The service saw the copy already there when it was stopped: no chat waited for it.
      const [paused, sees, ...rest] = yield* test.happened
      expect(paused).toBe("0.1.0 paused")
      expect(sees).toStartWith("0.1.0 sees ")
      expect(Number(sees?.split(" ").at(-1))).toBeGreaterThan(3_000_000)
      expect(rest).toEqual(["0.1.0 stopped", "0.1.1 started paused", "0.1.1 resumed"])
      const copy = ReleaseSwitch.copyOf(test.switching, "0.1.0")
      expect(written(copy)).toEqual(["0.1.0 started", "0.1.0 paused", "0.1.0 stopped"])
      expect((yield* Effect.promise(() => fs.readdir(path.dirname(copy)))).toSorted()).toEqual([
        "opencode.db",
        "openforge",
      ])
      expect(written(test.switching.database)).toEqual([
        "0.1.0 started",
        "0.1.0 paused",
        "0.1.0 stopped",
        "0.1.1 started",
      ])
    }),
  )

  it.live("puts back exactly what the old service left when the new one fails, its last writes included", () =>
    Effect.gen(function* () {
      const test = yield* installed("0.1.0", { version: "0.1.1", serve: "unresumable" }, { writes: true })
      const result = yield* ReleaseSwitch.run(test.switching, { from: "0.1.0", to: "0.1.1" }).pipe(test.provide)
      expect(result).toMatchObject({ type: "rolled-back", restored: true })
      // Nothing of 0.1.1, which had written and migrated; everything of 0.1.0, which then started again.
      expect(written(test.switching.database)).toEqual([
        "0.1.0 started",
        "0.1.0 paused",
        "0.1.0 stopped",
        "0.1.0 started",
      ])
      expect(migrations(test.switching.database)).toEqual(["m-0.1.0"])
      const data = path.dirname(test.switching.database)
      expect((yield* Effect.promise(() => fs.readdir(data))).filter((name) => /replaced|restore/.test(name))).toEqual(
        [],
      )
    }),
  )

  it.live("says how long each part of the switch took", () =>
    Effect.gen(function* () {
      const test = yield* installed("0.1.0", { version: "0.1.1" }, { writes: true })
      yield* ReleaseSwitch.run(test.switching, { from: "0.1.0", to: "0.1.1" }).pipe(test.provide)
      const log = yield* Effect.promise(() => fs.readFile(test.switching.log, "utf8"))
      const steps = log
        .trim()
        .split("\n")
        .map((line) => line.replace(/^\S+ 0\.1\.0 -> 0\.1\.1: /, "").replace(/\d+\.\d\d s/, "N s"))
      expect(steps).toEqual([
        expect.stringMatching(/^(cloned|copied) the database beside the running service: \d+ MB in N s$/),
        "pausing the background service (at most 2m)",
        "paused; 1 chat(s) rest",
        "stopping the background service",
        "the background service stopped in N s",
        expect.stringMatching(/^the database copy took in the last changes in N s \(\d+ MB of write-ahead log\)$/),
        "current now points at 0.1.1; starting its service",
        "the service of 0.1.1 passed its checks in N s",
        "switched; the service reports 0.1.1",
        "no service answered for N s",
        "the database copy is one file after N s",
      ])
    }),
  )

  it.live("leaves the service running when the disk has no room for the copy, and says so", () =>
    Effect.gen(function* () {
      const test = yield* installed("0.1.0", { version: "0.1.1" })
      const error = yield* ReleaseSwitch.run(
        { ...test.switching, free: 1_000_000 },
        { from: "0.1.0", to: "0.1.1" },
      ).pipe(test.provide, Effect.flip)
      expect(error.message).toStartWith("not enough free disk space for the copy of the database: it needs ")
      // Never paused, never stopped.
      expect(yield* test.happened).toEqual([])
      expect((yield* reported(test.switching))?.version).toBe("0.1.0")
      expect(yield* paused(test.switching)).toMatchObject({ state: "running", startedPaused: false })
    }),
  )

  // Only Linux tells a process that started after the registration was written.
  const onLinux = process.platform === "linux" ? it.live : it.live.skip
  onLinux("ends no process that has the PID of a service gone by now", () =>
    Effect.gen(function* () {
      const test = yield* installed("0.1.0", { version: "0.1.1" })
      yield* Service.stop({ file: test.switching.service.file })
      const other = yield* Effect.acquireRelease(
        Effect.sync(() => Bun.spawn(["sleep", "600"])),
        (child) =>
          Effect.promise(() => {
            child.kill("SIGKILL")
            return child.exited
          }),
      )
      const file = test.switching.service.file
      yield* Effect.promise(async () => {
        await fs.writeFile(
          file,
          JSON.stringify({ id: "gone", version: "0.1.0", url: "http://127.0.0.1:1", pid: other.pid }),
        )
        const past = new Date(Date.now() - 3_600_000)
        await fs.utimes(file, past, past)
      })
      const error = yield* ReleaseSwitch.run(test.switching, { from: "0.1.0", to: "0.1.1" }).pipe(
        test.provide,
        Effect.flip,
      )
      expect(error.message).toStartWith(
        `the background service did not stop: Process ${other.pid} is not the openforge server registered in ${file}`,
      )
      expect([other.exitCode, other.signalCode]).toEqual([null, null])
      expect(yield* ReleaseLayout.current(test.switching.layout).pipe(test.provide)).toBe("0.1.0")
      expect(yield* ReleaseLayout.bad(test.switching.layout).pipe(test.provide)).toEqual({})
    }),
  )

  it.live("leaves the service running and marks nothing bad when the copy fails", () =>
    Effect.gen(function* () {
      const test = yield* installed("0.1.0", { version: "0.1.1" })
      const folder = ReleaseLayout.folder(test.switching.layout, "0.1.0")
      // The copy goes beside 0.1.0's binary; a read-only folder makes it fail.
      yield* Effect.acquireRelease(
        Effect.promise(() => fs.chmod(folder, 0o555)),
        () => Effect.promise(() => fs.chmod(folder, 0o755)),
      )
      const error = yield* ReleaseSwitch.run(test.switching, { from: "0.1.0", to: "0.1.1" }).pipe(
        test.provide,
        Effect.flip,
      )
      expect(error.message).toStartWith("could not use the database")
      expect(yield* test.happened).toEqual([])
      expect((yield* reported(test.switching))?.version).toBe("0.1.0")
      expect(yield* ReleaseLayout.bad(test.switching.layout).pipe(test.provide)).toEqual({})
    }),
  )

  it.live("restarts the old release, keeps its database and marks nothing bad when the copy can't be finished", () =>
    Effect.gen(function* () {
      const test = yield* installed("0.1.0", { version: "0.1.1" }, { writes: true })
      // Only the original database holds this row; a recreated one would not.
      writeMigrations(test.switching.database, ["user-data"])
      const partial = `${ReleaseSwitch.copyOf(test.switching, "0.1.0")}.partial`
      yield* Effect.promise(() => fake(test.url, "/fake/work", [tool("ses_a")]))
      const reports = yield* Deferred.make<void>()
      const switching = yield* ReleaseSwitch.run(test.switching, {
        from: "0.1.0",
        to: "0.1.1",
        onWaiting: () => Deferred.doneUnsafe(reports, Effect.void),
      }).pipe(test.provide, Effect.forkChild({ startImmediately: true }))
      // While the switch waits for the tool, the copy loses its end.
      yield* Deferred.await(reports)
      yield* Effect.promise(async () => fs.truncate(partial, (await fs.stat(partial)).size - 4096))
      yield* Effect.promise(() => fake(test.url, "/fake/finish?sessionID=ses_a"))
      const result = yield* Fiber.join(switching)
      expect(result).toMatchObject({ type: "rolled-back", restored: true })
      if (result.type !== "rolled-back") return
      expect(result.reason).toContain("the copy is cut off")
      expect(yield* ReleaseLayout.current(test.switching.layout).pipe(test.provide)).toBe("0.1.0")
      expect((yield* reported(test.switching))?.version).toBe("0.1.0")
      expect(migrations(test.switching.database)).toEqual(["m-0.1.0", "user-data"])
      expect(yield* Effect.promise(() => fs.readdir(path.dirname(partial)))).toEqual(["openforge"])
      expect(yield* ReleaseLayout.bad(test.switching.layout).pipe(test.provide)).toEqual({})
    }),
  )

  it.live("removes the database a failed release created when there was none before", () =>
    Effect.gen(function* () {
      const test = yield* installed("0.1.0", { version: "0.1.1", serve: "crash" })
      yield* Effect.promise(() => fs.rm(test.switching.database))
      const result = yield* ReleaseSwitch.run(test.switching, { from: "0.1.0", to: "0.1.1" }).pipe(test.provide)
      expect(result).toMatchObject({ type: "rolled-back", restored: true })
      // Only 0.1.0, started again, wrote to the database that is there now.
      expect(migrations(test.switching.database)).toEqual(["m-0.1.0"])
    }),
  )

  it.live("leaves everything alone when another process already switched", () =>
    Effect.gen(function* () {
      const test = yield* installed("0.1.0", { version: "0.1.1" })
      yield* ReleaseLayout.point(test.switching.layout, "0.1.1").pipe(test.provide)
      const unchanged = yield* ReleaseSwitch.run(test.switching, { from: "0.1.0", to: "0.1.1" }).pipe(test.provide)
      expect(unchanged).toEqual({ type: "unchanged", version: "0.1.1" })
      expect(yield* test.happened).toEqual([])
      expect((yield* reported(test.switching))?.version).toBe("0.1.0")
      expect(yield* Effect.promise(() => fs.exists(ReleaseSwitch.copyOf(test.switching, "0.1.0")))).toBe(false)
    }),
  )
})

describe("waiting", () => {
  it.live("a starting service waits while another process holds the switch lock", () =>
    Effect.gen(function* () {
      const directory = yield* root
      const layout = ReleaseLayout.at(path.join(directory, "data"))
      const flock = yield* EffectFlock.Service.pipe(Effect.provide(layer(directory)))
      const acquired = yield* Deferred.make<void>()
      const held = yield* Effect.forkChild(
        Effect.scoped(
          flock
            .acquire(SwitchLock.key, layout.locks)
            .pipe(Effect.andThen(Deferred.succeed(acquired, undefined)), Effect.andThen(Effect.never)),
        ),
        { startImmediately: true },
      )
      yield* Deferred.await(acquired)
      // The starting service asks for the switch lock, and gets it once the holder lets go.
      const asked = yield* Deferred.make<{ readonly key: string; readonly dir?: string }>()
      const waiting = yield* SwitchLock.wait(layout.locks).pipe(
        Effect.provideService(EffectFlock.Service, {
          ...flock,
          acquire: (key, dir, options) =>
            Deferred.succeed(asked, { key, dir }).pipe(Effect.andThen(flock.acquire(key, dir, options))),
        }),
        Effect.provide(layer(directory)),
        Effect.forkChild({ startImmediately: true }),
      )
      expect(yield* Deferred.await(asked)).toEqual({ key: SwitchLock.key, dir: layout.locks })
      yield* Fiber.interrupt(held)
      yield* Fiber.join(waiting).pipe(Effect.timeout("5 seconds"))
    }),
  )

  it.live(
    "tells whether a switch holds its lock, and shows none where the lock folder is missing or can't be read",
    () =>
      Effect.gen(function* () {
        const directory = yield* root
        const provide = Effect.provide(layer(directory))
        const locks = ReleaseLayout.at(path.join(directory, "data")).locks
        expect(yield* SwitchLock.held(locks).pipe(provide)).toBe(false)
        // Asking wrote nothing.
        expect(yield* Effect.promise(() => fs.exists(locks))).toBe(false)
        const flock = yield* EffectFlock.Service.pipe(provide)
        yield* flock.acquire(SwitchLock.key, locks, { timeoutMs: 1_000 })
        expect(yield* SwitchLock.held(locks).pipe(provide)).toBe(true)
        const sealed = path.join(directory, "sealed")
        yield* Effect.acquireRelease(
          Effect.promise(() => fs.mkdir(sealed, { mode: 0o000 })),
          () => Effect.promise(() => fs.chmod(sealed, 0o755)),
        )
        expect(yield* SwitchLock.held(sealed).pipe(provide)).toBe(false)
      }),
  )

  describe("while a switch is under way", () => {
    // A switch from 0.1.0 to 0.1.1 that stands in its pause, its lock held, until `finish`: so what another process
    // does meanwhile comes in the middle of it, however slow this machine is.
    const midway = Effect.gen(function* () {
      const test = yield* installed("0.1.0", { version: "0.1.1" })
      yield* Effect.promise(() => fake(test.url, "/fake/work", [tool("ses_a")]))
      const pausing = yield* Deferred.make<void>()
      const running = yield* ReleaseSwitch.run(test.switching, {
        from: "0.1.0",
        to: "0.1.1",
        onWaiting: () => Deferred.doneUnsafe(pausing, Effect.void),
      }).pipe(test.provide, Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(pausing)
      return {
        ...test,
        others: (mode: Contender["mode"]) => contender({ directory: test.directory, mode, from: "0.1.0", to: "0.1.1" }),
        finish: Effect.promise(() => fake(test.url, "/fake/finish?sessionID=ses_a")).pipe(
          Effect.andThen(Fiber.join(running)),
        ),
      }
    })

    it.live("it keeps its lock throughout", () =>
      Effect.gen(function* () {
        const test = yield* midway
        const watching = yield* test.others("watch")
        expect(yield* test.finish).toEqual({ type: "switched", from: "0.1.0", to: "0.1.1" })
        // Another process sees the lock held until 0.1.1 is in use, never free between.
        expect((yield* watching).lines).toEqual(["held 0.1.0", "free 0.1.1"])
      }),
    )

    it.live("a starting service and a second switch wait until it is done", () =>
      Effect.gen(function* () {
        const test = yield* midway
        const starting = yield* test.others("wait")
        const second = yield* test.others("switch")
        expect(yield* test.finish).toEqual({ type: "switched", from: "0.1.0", to: "0.1.1" })
        // `serve --service` goes on only once 0.1.1 is in use, and the second switch then finds nothing to do.
        expect((yield* starting).lines).toEqual(["0.1.1"])
        expect((yield* second).lines).toEqual([JSON.stringify({ type: "unchanged", version: "0.1.1" })])
        expect(yield* test.happened).toEqual(["0.1.0 paused", "0.1.0 stopped", "0.1.1 started paused", "0.1.1 resumed"])
        expect(migrations(ReleaseSwitch.copyOf(test.switching, "0.1.0"))).toEqual(["m-0.1.0"])
      }),
    )
  })

  it.live("the service a switch starts does not wait for the switch's lock", () =>
    Effect.gen(function* () {
      const directory = yield* root
      const flock = yield* EffectFlock.Service.pipe(Effect.provide(layer(directory)))
      yield* Effect.acquireRelease(
        Effect.sync(() => (process.env[SwitchLock.variable] = "1")),
        () => Effect.sync(() => delete process.env[SwitchLock.variable]),
      )
      const locks = ReleaseLayout.at(path.join(directory, "data")).locks
      yield* flock.acquire(SwitchLock.key, locks)
      yield* SwitchLock.wait(locks).pipe(Effect.provide(layer(directory)), Effect.timeout("2 seconds"))
      expect(process.env[SwitchLock.variable]).toBeUndefined()
    }),
  )
})
