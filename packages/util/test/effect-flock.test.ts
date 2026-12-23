import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { writeFileSync } from "fs"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { Effect } from "effect"
import { EffectFlock } from "../src/effect-flock.js"
import { LayerNode } from "../src/effect/layer-node.js"
import { Flock } from "../src/flock.js"
import { Global } from "../src/global.js"
import { Hash } from "../src/hash.js"
import { LockOwner } from "../src/lock-owner.js"

// Runs `body` with the lock service over a fresh folder, which it gets and which is removed afterwards.
async function withLocks(
  body: (flock: EffectFlock.Interface, root: string) => Effect.Effect<void, EffectFlock.LockError>,
) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "effect-flock-held-"))
  const folder = (name: string) => path.join(root, "global", name)
  const global = Global.layerWith({
    home: root,
    data: folder("data"),
    cache: folder("cache"),
    config: folder("config"),
    state: folder("state"),
    bin: folder("bin"),
    log: folder("log"),
  })
  try {
    await Effect.runPromise(
      EffectFlock.Service.pipe(
        Effect.flatMap((flock) => body(flock, root)),
        Effect.provide(LayerNode.compile(EffectFlock.node, { replacements: [Global.node.replace(global)] })),
      ),
    )
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
}

const listing = (dir: string) => fs.readdir(dir).catch(() => undefined)

describe("EffectFlock.held", () => {
  test("is true while someone holds the lock and false once it is free, and writes nothing", () =>
    withLocks((flock, root) =>
      Effect.gen(function* () {
        const dir = path.join(root, "locks")
        expect(yield* flock.held("held:key", dir)).toBe(false)
        // Asking created no lock folder.
        expect(yield* Effect.promise(() => listing(dir))).toBeUndefined()
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* flock.acquire("held:key", dir)
            const before = yield* Effect.promise(() => listing(dir))
            expect(yield* flock.held("held:key", dir)).toBe(true)
            expect(yield* flock.held("held:other", dir)).toBe(false)
            expect(yield* Effect.promise(() => listing(dir))).toEqual(before)
          }),
        )
        expect(yield* flock.held("held:key", dir)).toBe(false)
        expect(yield* Effect.promise(() => listing(dir))).toEqual([])
      }),
    ))

  test("is false for a lock whose holder stopped refreshing it", () =>
    withLocks((flock, root) =>
      Effect.gen(function* () {
        const dir = path.join(root, "locks")
        const lockDir = path.join(dir, Hash.fast("held:stale") + ".lock")
        // A holder that died two minutes ago left its lock folder and heartbeat.
        yield* Effect.promise(async () => {
          await fs.mkdir(lockDir, { recursive: true })
          await fs.writeFile(path.join(lockDir, "heartbeat"), "")
          const old = new Date(Date.now() - 120_000)
          await fs.utimes(path.join(lockDir, "heartbeat"), old, old)
          await fs.utimes(lockDir, old, old)
        })
        expect(yield* flock.held("held:stale", dir)).toBe(false)
        // The same lock counts as held under a stale time longer than its age.
        expect(yield* flock.held("held:stale", dir, { staleMs: 600_000 })).toBe(true)
        // Nothing was broken or removed.
        expect(yield* Effect.promise(() => listing(lockDir))).toEqual(["heartbeat"])
      }),
    ))
})

// openforge: a lock whose heartbeat is two minutes old, twice the time after which it counts as abandoned, by who holds it.
describe("a lock whose holder gives no sign", () => {
  const key = "owner:key"

  // Another process, alive until the scope ends.
  const other = Effect.acquireRelease(
    Effect.sync(() => Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"])),
    (child) => Effect.promise(() => (child.kill(), child.exited)),
  )

  const silent = (root: string, meta: Record<string, unknown>) =>
    Effect.promise(async () => {
      const dir = path.join(root, "locks")
      const lockDir = path.join(dir, Hash.fast(key) + ".lock")
      await fs.mkdir(lockDir, { recursive: true })
      const old = new Date(Date.now() - 120_000)
      const written = { token: "other", hostname: os.hostname(), createdAt: old.toISOString(), ...meta }
      await fs.writeFile(path.join(lockDir, "meta.json"), JSON.stringify(written))
      await fs.writeFile(path.join(lockDir, "heartbeat"), "")
      for (const file of ["heartbeat", "meta.json", ""]) await fs.utimes(path.join(lockDir, file), old, old)
      return dir
    })

  // Whether each of the two lock modules lets somebody else in, asked in turn: a lock that lets one in is written anew.
  const taken = (flock: EffectFlock.Interface, root: string, meta: Record<string, unknown>) =>
    Effect.gen(function* () {
      const dir = yield* silent(root, meta)
      const held = yield* flock.held(key, dir)
      const effect = yield* Effect.scoped(flock.acquire(key, dir, { timeoutMs: 250 })).pipe(
        Effect.match({ onSuccess: () => "taken", onFailure: (error) => error.message }),
      )
      yield* silent(root, meta)
      const promise = yield* Effect.promise(() =>
        Flock.withLock(key, async () => "taken", { dir, timeoutMs: 250 }).catch((error: Error) => error.message),
      )
      return { held, effect, promise }
    })
  const free = { held: false, effect: "taken", promise: "taken" }

  // Only where the system tells when a process started.
  test.skipIf(process.platform === "win32")("stays its holder's while that process lives, and says who that is", () =>
    withLocks((flock, root) =>
      Effect.gen(function* () {
        const { pid } = yield* other
        const started = yield* Effect.promise(() => LockOwner.startOf(pid))
        expect(started).toBeString()
        const result = yield* taken(flock, root, { pid, started })
        expect(result.held).toBe(true)
        const message = `Timed out waiting for lock: ${key} (held by process ${pid}, since `
        expect(result.effect).toStartWith(message)
        expect(result.promise).toStartWith(message)
      }).pipe(Effect.scoped),
    ),
  )

  test("goes to the next one when its holder can't be told to live", () =>
    withLocks((flock, root) =>
      Effect.gen(function* () {
        const { pid } = yield* other
        const started = yield* Effect.promise(() => LockOwner.startOf(pid))
        const ended = Bun.spawn([process.execPath, "-e", "0"])
        yield* Effect.promise(() => ended.exited)
        const own = yield* Effect.promise(() => LockOwner.self())
        // A release before this one wrote no start.
        expect(yield* taken(flock, root, { pid })).toEqual(free)
        // Its number went to a later process.
        expect(yield* taken(flock, root, { pid, started: `${started} earlier` })).toEqual(free)
        // Another computer or container, where the number means another process.
        expect(yield* taken(flock, root, { pid, started, hostname: "elsewhere" })).toEqual(free)
        expect(yield* taken(flock, root, { pid: ended.pid, started })).toEqual(free)
        // This process gave the lock up, and its folder stayed.
        expect(yield* taken(flock, root, { ...own })).toEqual(free)
      }).pipe(Effect.scoped),
    ))

  test.skipIf(process.platform === "win32")("stays with a holder in the same process until it lets go", () =>
    withLocks((flock, root) =>
      Effect.gen(function* () {
        const dir = path.join(root, "locks")
        const meta = path.join(dir, Hash.fast(key) + ".lock", "meta.json")
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* flock.acquire(key, dir)
            expect(yield* Effect.promise(() => LockOwner.alive(meta))).toBe(true)
          }),
        )
        const lease = yield* Effect.promise(() => Flock.acquire(key, { dir }))
        const written = yield* Effect.promise(() => fs.readFile(meta, "utf8"))
        expect(yield* Effect.promise(() => LockOwner.alive(meta))).toBe(true)
        yield* Effect.promise(() => lease.release())
        const left = path.join(root, "left.json")
        yield* Effect.promise(() => fs.writeFile(left, written))
        expect(yield* Effect.promise(() => LockOwner.alive(left))).toBe(false)
      }),
    ),
  )
})

// openforge (workspace task rs8ygya3dc9h): a lock whose holder ended without letting go, as when it is killed.
describe("a lock whose holder has ended", () => {
  const key = "ended:key"
  const system = test.skipIf(process.platform === "win32")

  afterEach(() => {
    spyOn(process, "kill").mockRestore()
  })

  // Takes the lock in a process of its own, which is killed while it holds it. Returns the lock's folder.
  const killed = (dir: string) =>
    Effect.promise(async () => {
      const code = `
        const { Flock } = await import(${JSON.stringify(path.join(import.meta.dir, "../src/flock.ts"))})
        await Flock.acquire(${JSON.stringify(key)}, { dir: ${JSON.stringify(dir)} })
        console.log("held")
        setInterval(() => {}, 1000)`
      const child = Bun.spawn([process.execPath, "-e", code], { stdout: "pipe" })
      await child.stdout.getReader().read()
      child.kill("SIGKILL")
      await child.exited
      return path.join(dir, Hash.fast(key) + ".lock")
    })

  const written = (lockDir: string, change: Record<string, unknown> = {}) =>
    Effect.promise(async () => {
      const meta = path.join(lockDir, "meta.json")
      const value = { ...JSON.parse(await fs.readFile(meta, "utf8")), ...change }
      await fs.writeFile(meta, JSON.stringify(value))
      return meta
    })

  system("goes to the next one at once, in both lock modules", () =>
    withLocks((flock, root) =>
      Effect.gen(function* () {
        const dir = path.join(root, "locks")
        yield* killed(dir)
        expect(yield* flock.held(key, dir)).toBe(false)
        yield* Effect.scoped(flock.acquire(key, dir, { timeoutMs: 5_000 }))
        yield* killed(dir)
        yield* Effect.promise(() => Flock.withLock(key, async () => {}, { dir, timeoutMs: 5_000 }))
        expect(yield* Effect.promise(() => listing(dir))).toEqual([])
      }),
    ),
  )

  system("keeps its time where the holder's end can't be told", () =>
    withLocks((flock, root) =>
      Effect.gen(function* () {
        const dir = path.join(root, "locks")
        const lockDir = yield* killed(dir)
        const left = yield* Effect.promise(() => fs.readFile(path.join(lockDir, "meta.json"), "utf8"))
        const own = yield* Effect.promise(() => LockOwner.self())
        const cases: Record<string, Record<string, unknown>> = {
          "a release that named no space": { space: undefined },
          "a container with the same host name": { space: `${own.space} other` },
          "another computer": { hostname: "elsewhere" },
          "this process, which let go of it": { pid: process.pid, started: own.started },
          "a living process that named no start": { pid: process.pid, started: undefined },
        }
        for (const [name, change] of Object.entries(cases)) {
          const meta = yield* written(lockDir, change)
          expect({ name, dead: yield* Effect.promise(() => LockOwner.dead(meta)) }).toEqual({ name, dead: false })
          expect({ name, held: yield* flock.held(key, dir) }).toEqual({ name, held: true })
          yield* Effect.promise(() => fs.writeFile(meta, left))
        }
        // Its number went to a later process.
        const meta = yield* written(lockDir, { pid: process.pid })
        expect(yield* Effect.promise(() => LockOwner.dead(meta))).toBe(true)
      }),
    ),
  )

  system("is the next holder's when it changed hands while its holder was looked for", () =>
    withLocks((flock, root) =>
      Effect.gen(function* () {
        const dir = path.join(root, "locks")
        const lockDir = yield* killed(dir)
        const meta = path.join(lockDir, "meta.json")
        const next = JSON.stringify({ ...(yield* Effect.promise(() => LockOwner.self())), token: "next" })
        const kill = process.kill.bind(process)
        // The holder lets go and ends, and the next one takes the lock, right after its first reading.
        spyOn(process, "kill").mockImplementation((pid, signal) => {
          writeFileSync(meta, next)
          return kill(pid, signal)
        })
        expect(yield* Effect.promise(() => LockOwner.dead(meta))).toBe(false)
        expect(yield* flock.held(key, dir)).toBe(true)
      }),
    ),
  )
})
