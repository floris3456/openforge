import { $ } from "bun"
import { describe, expect } from "bun:test"
import fsSync from "fs"
import fs from "fs/promises"
import path from "path"
import { Deferred, Duration, Effect, Exit, Fiber, Layer, Logger, Option, References, Schedule, Stream } from "effect"
import { Config } from "@opencode/core/config"
import { ConfigGlobal } from "@opencode/core/config/global"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Bus } from "@opencode/core/bus"
import { FSUtil } from "@opencode/util/fs-util"
import { LocationWatcher } from "@opencode/core/filesystem/location-watcher"
import { LocationWatcherPolicy } from "@opencode/core/filesystem/location-watcher-policy"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { FileSystem } from "@opencode/schema/filesystem"
import { Document, Event, Info, type Entry } from "@opencode/schema/config"
import { Location } from "@opencode/core/location"
import { Plugin } from "@opencode/core/plugin"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { PushRelays } from "@opencode/core/push/relays"
import { AbsolutePath } from "@opencode/core/schema"
import { ConfigObservers } from "@opencode/core/config/plugin/observers"
import { initRepo } from "../fixture/git"
import { location } from "../fixture/location"
import { tmpdir } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { host } from "../plugin/host"

type WatcherEvent = { file: string; event: "add" | "change" | "unlink" }
const describeNative = process.env.CI ? describe.skip : describe

const it = testEffect(AppNodeBuilder.build(LayerNode.group([FSUtil.node, Bus.node])))

const configLayer = Config.testLayer()

function withNative(native: Watcher.NativeInterface) {
  return Effect.provide(Watcher.layer().pipe(Layer.provide(Layer.succeed(Watcher.Native, native))))
}

function countingNative() {
  const counts = { subscribes: 0, unsubscribes: 0 }
  const native: Watcher.NativeInterface = {
    subscribe: () =>
      Effect.sync(() => {
        counts.subscribes++
        return {
          unsubscribe: () => {
            counts.unsubscribes++
            return Promise.resolve()
          },
        }
      }),
  }
  return { native, counts }
}

function parcelLikeNative(options?: {
  onSubscribe?: (call: number) => Effect.Effect<void>
  onUnsubscribe?: (call: number) => Promise<void>
}) {
  const norm = (target: string) =>
    process.platform === "win32" ? path.resolve(target).toLowerCase() : path.resolve(target)
  const openByPath = new Map<string, number>()
  const liveByPath = new Map<string, (update: Watcher.Update) => void>()
  const order: string[] = []
  const counts = { subscribes: 0, unsubscribes: 0 }
  const blindCalls: number[] = []
  const native: Watcher.NativeInterface = {
    subscribe: (input) =>
      Effect.gen(function* () {
        const call = ++counts.subscribes
        const key = norm(input.target)
        // Mimic @parcel/watcher@2.5.1: subscribing while an earlier handle on the same path
        // has not finished unsubscribing attaches onto the old handle and receives no events.
        const blind = (openByPath.get(key) ?? 0) > 0
        openByPath.set(key, (openByPath.get(key) ?? 0) + 1)
        order.push(`subscribe:${call}`)
        if (blind) {
          blindCalls.push(call)
        } else {
          liveByPath.set(key, input.publish)
        }
        if (options?.onSubscribe) yield* options.onSubscribe(call)
        return {
          unsubscribe: async () => {
            counts.unsubscribes++
            order.push(`unsubscribe:${call}:start`)
            await options?.onUnsubscribe?.(call)
            const remaining = (openByPath.get(key) ?? 1) - 1
            if (remaining <= 0) openByPath.delete(key)
            else openByPath.set(key, remaining)
            if (liveByPath.get(key) === input.publish) liveByPath.delete(key)
            order.push(`unsubscribe:${call}:end`)
          },
        }
      }),
  }
  const emit = (target: string, update: Watcher.Update) =>
    Effect.sync(() => {
      liveByPath.get(norm(target))?.(update)
    })
  return { native, order, counts, blindCalls, emit }
}

describe("Watcher lifecycle", () => {
  it.live("ends the stream without logging an error when the watched directory is missing", () => {
    const errors: unknown[] = []
    const logger = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Error") errors.push(message)
    })
    return withTmp((directory) =>
      Effect.gen(function* () {
        const watcher = yield* Watcher.Service
        const updates = yield* watcher.subscribe({ path: path.join(directory, "missing", "a.ts"), type: "file" })
        expect(Option.isNone(yield* Stream.runHead(updates))).toBe(true)
        expect(errors).toEqual([])
      }).pipe(Effect.provide(AppNodeBuilder.build(Watcher.node)), Effect.provide(Logger.layer([logger]))),
    )
  })

  // openforge: such a watch saw nothing more, without an error (workspace task vctsfyhv37qh).
  for (const kind of ["directory", "file", "entries"] as const)
    for (const how of ["made again at once", "away for a while", "moved", "made again below a link"] as const)
      it.live(
        `a ${kind} watch whose folder is ${how} still sees changes, logged and its reader told if it was lost`,
        () => {
          const lines: string[] = []
          const logger = Logger.make(
            ({ logLevel, message }) => void lines.push(`${logLevel} ${JSON.stringify(message)}`),
          )
          const logged = (text: string) => lines.filter((line) => line.includes(text))
          return withTmp((directory) =>
            Effect.gen(function* () {
              const linked = path.join(directory, "linked")
              if (how === "made again below a link")
                yield* Effect.promise(async () => {
                  await fs.mkdir(path.join(directory, "real"))
                  await fs.symlink(path.join(directory, "real"), linked, "junction")
                })
              const folder = path.join(how === "made again below a link" ? linked : directory, "watched")
              const file = path.join(folder, "a.txt")
              yield* Effect.promise(() => fs.mkdir(folder))
              const watcher = yield* Watcher.Service
              const seen: string[] = []
              const updates = yield* watcher.subscribe(
                kind === "file"
                  ? { path: file, type: kind }
                  : kind === "entries"
                    ? { path: folder, type: kind, names: ["a.txt"] }
                    : { path: folder, type: kind },
              )
              yield* updates.pipe(
                Stream.runForEach((update) => Effect.sync(() => void seen.push(update.path))),
                Effect.forkScoped({ startImmediately: true }),
              )
              const until = (ready: () => boolean) =>
                Effect.gen(function* () {
                  const deadline = Date.now() + 10_000
                  while (!ready() && Date.now() < deadline) yield* Effect.sleep("20 millis")
                  expect(ready()).toBe(true)
                })
              // macOS names a file by its canonical path.
              const told = () =>
                seen.some((item) => item === file || item === file.replace(linked, `${directory}/real`))
              const live = Effect.gen(function* () {
                seen.length = 0
                const deadline = Date.now() + 5_000
                while (!told() && Date.now() < deadline) {
                  yield* Effect.promise(() => fs.writeFile(file, String(Date.now())))
                  yield* Effect.sleep("50 millis")
                }
                expect({ seen, told: told() }).toMatchObject({ told: true })
              })
              yield* live
              yield* Effect.sleep("700 millis")
              seen.length = 0
              if (how === "moved") fsSync.renameSync(folder, `${folder} away`)
              else fsSync.rmSync(folder, { recursive: true })
              if (how !== "away for a while") fsSync.mkdirSync(folder)
              // macOS watches a path, not the folder standing there: only a whole folder that stays away ends its watch.
              if (process.platform === "darwin" && (kind !== "directory" || how !== "away for a while")) {
                yield* Effect.sleep("300 millis")
                if (how === "away for a while") yield* Effect.promise(() => fs.mkdir(folder))
                yield* live
                return
              }
              yield* until(() => logged("watcher lost").length === 1)
              expect(logged("watcher lost")[0]).toContain("Warn")
              // Its reader hears that what it watched went, also while the folder stays away.
              yield* until(() => seen.length > 0)
              if (how === "away for a while") {
                yield* Effect.sleep("500 millis")
                expect(logged("watcher back")).toEqual([])
                yield* Effect.promise(() => fs.mkdir(folder))
              }
              yield* until(() => logged("watcher back").length === 1)
              yield* until(() => seen.includes(kind === "directory" ? folder : file))
              yield* live
            }).pipe(Effect.provide(AppNodeBuilder.build(Watcher.node)), Effect.provide(Logger.layer([logger]))),
          )
        },
        30_000,
      )

  it.live("still logs an error when watching fails for a reason other than ENOENT", () => {
    const errors: unknown[] = []
    const logger = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Error") errors.push(message)
    })
    return withTmp((directory) =>
      Effect.gen(function* () {
        const watcher = yield* Watcher.Service
        const updates = yield* watcher.subscribe({
          path: path.join(directory, "bad\0dir", "a.ts"),
          type: "file",
        })
        expect(Option.isNone(yield* Stream.runHead(updates))).toBe(true)
        expect(errors).toHaveLength(1)
      }).pipe(Effect.provide(AppNodeBuilder.build(Watcher.node)), Effect.provide(Logger.layer([logger]))),
    )
  })

  it.effect("signals readiness after acquisition and buffers updates published by the ready callback", () =>
    Effect.gen(function* () {
      const publish = yield* Deferred.make<(update: Watcher.Update) => void>()
      const acquired = yield* Deferred.make<void>()
      const counts = { ready: 0, closed: 0 }
      yield* Effect.gen(function* () {
        const watcher = yield* Watcher.Service
        const consumer = yield* watcher
          .subscribe(
            { path: "/shared", type: "entries", names: ["opencode.json"] },
            Effect.gen(function* () {
              counts.ready++
              const notify = yield* Deferred.await(publish)
              notify({ path: "/shared/opencode.json", type: "create" })
            }),
          )
          .pipe(Effect.flatMap(Stream.runHead), Effect.forkScoped({ startImmediately: true }))
        yield* Deferred.await(publish)
        expect(counts.ready).toBe(0)
        yield* Deferred.succeed(acquired, undefined)
        expect(Option.getOrUndefined(yield* Fiber.join(consumer))).toEqual({
          path: "/shared/opencode.json",
          type: "create",
        })
        expect(counts).toEqual({ ready: 1, closed: 1 })
      }).pipe(
        withNative({
          subscribe: (input) =>
            Deferred.succeed(publish, input.publish).pipe(
              Effect.andThen(Deferred.await(acquired)),
              Effect.as({
                unsubscribe: async () => {
                  counts.closed++
                },
              }),
            ),
        }),
      )
    }),
  )

  it.effect("does not signal readiness for an unavailable native watch", () => {
    const counts = { ready: 0 }
    return Effect.gen(function* () {
      const watcher = yield* Watcher.Service
      const stream = yield* watcher.subscribe(
        { path: "/unavailable", type: "directory" },
        Effect.sync(() => {
          counts.ready++
        }),
      )
      yield* Stream.runDrain(stream)
      expect(counts.ready).toBe(0)
    }).pipe(withNative({ subscribe: () => Effect.undefined }))
  })

  it.live("watches only named immediate entries, including missing directories", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const native = yield* Watcher.Native
          const events: Watcher.Update[] = []
          yield* Effect.acquireRelease(
            native.subscribe({
              type: "entries",
              target: tmp.path,
              names: ["opencode.json", ".opencode"],
              ignore: [],
              publish: (update) => events.push(update),
            }),
            (subscription) => Effect.promise(() => subscription?.unsubscribe() ?? Promise.resolve()),
          )
          yield* Effect.promise(async () => {
            await fs.mkdir(path.join(tmp.path, "nested"))
            await fs.writeFile(path.join(tmp.path, "nested", "opencode.json"), "ignored")
            await fs.writeFile(path.join(tmp.path, "opencode.jsonc"), "ignored")
            await fs.writeFile(path.join(tmp.path, "opencode.json"), "first")
          })
          yield* Effect.sync(() => events.length).pipe(
            Effect.filterOrFail((count) => count > 0),
            Effect.retry(Schedule.spaced("10 millis")),
            Effect.timeout("1 second"),
          )
          expect(events.every((update) => update.path === path.join(tmp.path, "opencode.json"))).toBe(true)
          yield* Effect.sleep("10 millis")
          yield* Effect.promise(() => fs.mkdir(path.join(tmp.path, ".opencode")))
          yield* Effect.sync(() => events.some((update) => update.path === path.join(tmp.path, ".opencode"))).pipe(
            Effect.filterOrFail(Boolean),
            Effect.retry(Schedule.spaced("10 millis")),
            Effect.timeout("1 second"),
          )
        }).pipe(Effect.provide(Watcher.nativeLayer)),
      ),
    ),
  )

  it.effect("interrupting a consumer interrupts a pending acquisition", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const interrupted = yield* Deferred.make<void>()
      const counts = { ready: 0 }
      yield* Effect.gen(function* () {
        const watcher = yield* Watcher.Service
        const consumer = yield* watcher
          .subscribe(
            { path: "/pending", type: "directory" },
            Effect.sync(() => {
              counts.ready++
            }),
          )
          .pipe(Effect.flatMap(Stream.runDrain), Effect.forkScoped({ startImmediately: true }))
        yield* Deferred.await(started)
        yield* Fiber.interrupt(consumer)
        expect(yield* Deferred.isDone(interrupted)).toBe(true)
        expect(counts.ready).toBe(0)
      }).pipe(
        withNative({
          subscribe: () =>
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
            ),
        }),
      )
    }),
  )

  it.effect("shares equivalent entry sets and releases exactly once after the final consumer", () => {
    const { native, counts } = countingNative()
    return Effect.gen(function* () {
      const watcher = yield* Watcher.Service
      const consume = (names: string[]) =>
        watcher
          .subscribe({ path: "/shared", type: "entries", names })
          .pipe(Effect.flatMap(Stream.runDrain), Effect.forkScoped({ startImmediately: true }))
      const first = yield* consume(["opencode.json", ".opencode", "opencode.json"])
      const second = yield* consume([".opencode", "opencode.json"])
      yield* Effect.yieldNow
      expect(counts.subscribes).toBe(1)

      yield* Fiber.interrupt(first)
      expect(counts.unsubscribes).toBe(0)

      yield* Fiber.interrupt(second)
      expect(counts.subscribes).toBe(1)
      expect(counts.unsubscribes).toBe(1)
    }).pipe(withNative(native))
  })

  it.live("invalidates a cached directory watch when the root directory is deleted and recreated", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) => {
        const root = path.join(tmp.path, "skills")
        const { native, counts } = countingNative()
        return Effect.promise(() => fs.mkdir(root, { recursive: true })).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              const watcher = yield* Watcher.Service
              const consume = (ready: Deferred.Deferred<void>) =>
                watcher
                  .subscribe({ path: root, type: "directory" }, Deferred.succeed(ready, undefined))
                  .pipe(Effect.flatMap(Stream.runDrain), Effect.forkScoped({ startImmediately: true }))
              const readyFirst = yield* Deferred.make<void>()
              const first = yield* consume(readyFirst)
              yield* Deferred.await(readyFirst)
              expect(counts).toEqual({ subscribes: 1, unsubscribes: 0 })

              // Rename the old directory aside until after creating the replacement so its inode
              // cannot be reused on any filesystem.
              const gone = `${root}.gone`
              yield* Effect.promise(() => fs.rename(root, gone))
              try {
                yield* Effect.promise(() => fs.mkdir(root, { recursive: true }))
                const readySecond = yield* Deferred.make<void>()
                const second = yield* consume(readySecond)
                yield* Deferred.await(readySecond)
                // The stale handle is unsubscribed before the replacement is subscribed.
                expect(counts).toEqual({ subscribes: 2, unsubscribes: 1 })

                // Dropping the first consumer does not unsubscribe the stale handle a second time.
                yield* Fiber.interrupt(first)
                expect(counts).toEqual({ subscribes: 2, unsubscribes: 1 })

                // Dropping the replacement consumer unsubscribes the fresh handle.
                yield* Fiber.interrupt(second)
                expect(counts).toEqual({ subscribes: 2, unsubscribes: 2 })
              } finally {
                yield* Effect.promise(() => fs.rm(gone, { recursive: true, force: true }))
              }
            }).pipe(withNative(native)),
          ),
        )
      }),
    ),
  )

  it.live("closes and re-acquires once when the root directory is replaced while subscribe is pending", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) => {
        const root = path.join(tmp.path, "skills")
        const gone = `${root}.gone`
        const counts = { subscribes: 0, unsubscribes: 0 }
        return Effect.promise(() => fs.mkdir(root, { recursive: true })).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              const started = yield* Deferred.make<void>()
              const release = yield* Deferred.make<void>()
              const ready = yield* Deferred.make<void>()
              const native: Watcher.NativeInterface = {
                subscribe: () =>
                  Effect.gen(function* () {
                    const call = ++counts.subscribes
                    if (call === 1) {
                      yield* Deferred.succeed(started, undefined)
                      yield* Deferred.await(release)
                    }
                    return {
                      unsubscribe: async () => {
                        counts.unsubscribes++
                      },
                    }
                  }),
              }
              yield* Effect.gen(function* () {
                const watcher = yield* Watcher.Service
                const consumer = yield* watcher
                  .subscribe({ path: root, type: "directory" }, Deferred.succeed(ready, undefined))
                  .pipe(Effect.flatMap(Stream.runDrain), Effect.forkScoped({ startImmediately: true }))
                yield* Deferred.await(started)
                expect(counts).toEqual({ subscribes: 1, unsubscribes: 0 })

                // Replace the root while native.subscribe #1 is still pending (keep `gone` alive across mkdir).
                yield* Effect.promise(() => fs.rename(root, gone))
                try {
                  yield* Effect.promise(() => fs.mkdir(root, { recursive: true }))
                  yield* Deferred.succeed(release, undefined)
                  yield* Deferred.await(ready)
                  expect(counts).toEqual({ subscribes: 2, unsubscribes: 1 })

                  yield* Fiber.interrupt(consumer)
                  expect(counts).toEqual({ subscribes: 2, unsubscribes: 2 })
                } finally {
                  yield* Effect.promise(() => fs.rm(gone, { recursive: true, force: true }))
                }
              }).pipe(withNative(native))
            }),
          ),
        )
      }),
    ),
  )

  it.live("invalidates a pending acquisition for a concurrent caller when the root changes", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) => {
        const root = path.join(tmp.path, "skills")
        const gone = `${root}.gone`
        const counts = { subscribes: 0, unsubscribes: 0 }
        return Effect.promise(() => fs.mkdir(root, { recursive: true })).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              const started = yield* Deferred.make<void>()
              const release = yield* Deferred.make<void>()
              const readyFirst = yield* Deferred.make<void>()
              const readySecond = yield* Deferred.make<void>()
              const native: Watcher.NativeInterface = {
                subscribe: () =>
                  Effect.gen(function* () {
                    const call = ++counts.subscribes
                    if (call === 1) {
                      yield* Deferred.succeed(started, undefined)
                      yield* Deferred.await(release)
                    }
                    return {
                      unsubscribe: async () => {
                        counts.unsubscribes++
                      },
                    }
                  }),
              }
              yield* Effect.gen(function* () {
                const watcher = yield* Watcher.Service
                const first = yield* watcher
                  .subscribe({ path: root, type: "directory" }, Deferred.succeed(readyFirst, undefined))
                  .pipe(Effect.flatMap(Stream.runDrain), Effect.forkScoped({ startImmediately: true }))
                yield* Deferred.await(started)

                yield* Effect.promise(() => fs.rename(root, gone))
                try {
                  yield* Effect.promise(() => fs.mkdir(root, { recursive: true }))
                  // Second caller sees the pending entry's stale identity, invalidates it, and waits
                  // for #1 to finish and unsubscribe before starting #2 on the same path.
                  const second = yield* watcher
                    .subscribe({ path: root, type: "directory" }, Deferred.succeed(readySecond, undefined))
                    .pipe(Effect.flatMap(Stream.runDrain), Effect.forkScoped({ startImmediately: true }))
                  yield* Effect.yieldNow
                  expect(yield* Deferred.isDone(readySecond)).toBe(false)
                  expect(counts).toEqual({ subscribes: 1, unsubscribes: 0 })

                  // Resolving #1 closes #1, unblocks #2, and lets both callers share #2.
                  yield* Deferred.succeed(release, undefined)
                  yield* Deferred.await(readySecond)
                  yield* Deferred.await(readyFirst)
                  expect(counts).toEqual({ subscribes: 2, unsubscribes: 1 })

                  yield* Fiber.interrupt(first)
                  yield* Fiber.interrupt(second)
                  expect(counts).toEqual({ subscribes: 2, unsubscribes: 2 })
                } finally {
                  yield* Effect.promise(() => fs.rm(gone, { recursive: true, force: true }))
                }
              }).pipe(withNative(native))
            }),
          ),
        )
      }),
    ),
  )

  it.live("awaits prior unsubscribe before resubscribing a replaced directory so events stay live", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) => {
        const root = path.join(tmp.path, "skills")
        const gone = `${root}.gone`
        return Effect.promise(() => fs.mkdir(root, { recursive: true })).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              const readyFirst = yield* Deferred.make<void>()
              const readySecond = yield* Deferred.make<void>()
              const unsubStarted = yield* Deferred.make<void>()
              let releaseUnsub!: () => void
              const unsubGate = new Promise<void>((resolve) => {
                releaseUnsub = resolve
              })
              const { native, order, blindCalls, emit } = parcelLikeNative({
                onUnsubscribe: async (call) => {
                  if (call === 1) {
                    Deferred.doneUnsafe(unsubStarted, Exit.void)
                    await unsubGate
                  }
                },
              })
              yield* Effect.gen(function* () {
                const watcher = yield* Watcher.Service
                const first = yield* watcher
                  .subscribe({ path: root, type: "directory" }, Deferred.succeed(readyFirst, undefined))
                  .pipe(Effect.flatMap(Stream.runDrain), Effect.forkScoped({ startImmediately: true }))
                yield* Deferred.await(readyFirst)

                yield* Effect.promise(() => fs.rename(root, gone))
                try {
                  yield* Effect.promise(() => fs.mkdir(root, { recursive: true }))
                  const second = yield* watcher
                    .subscribe({ path: root, type: "directory" }, Deferred.succeed(readySecond, undefined))
                    .pipe(Effect.flatMap(Stream.runHead), Effect.forkScoped({ startImmediately: true }))

                  yield* Deferred.await(unsubStarted)
                  yield* Effect.yieldNow
                  expect(order).toEqual(["subscribe:1", "unsubscribe:1:start"])
                  expect(yield* Deferred.isDone(readySecond)).toBe(false)

                  releaseUnsub()
                  yield* Deferred.await(readySecond)
                  expect(order).toEqual(["subscribe:1", "unsubscribe:1:start", "unsubscribe:1:end", "subscribe:2"])
                  expect(blindCalls).toEqual([])

                  const update: Watcher.Update = { path: path.join(root, "after.txt"), type: "create" }
                  yield* emit(root, update)
                  expect(Option.getOrUndefined(yield* Fiber.join(second))).toEqual(update)
                  yield* Fiber.interrupt(first)
                } finally {
                  yield* Effect.promise(() => fs.rm(gone, { recursive: true, force: true }))
                }
              }).pipe(Effect.ensuring(Effect.sync(() => releaseUnsub())), withNative(native))
            }),
          ),
        )
      }),
    ),
  )

  it.live("awaits unsubscribe of a stale pending acquisition before retrying on the replaced directory", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) => {
        const root = path.join(tmp.path, "skills")
        const gone = `${root}.gone`
        return Effect.promise(() => fs.mkdir(root, { recursive: true })).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              const started = yield* Deferred.make<void>()
              const releaseSub = yield* Deferred.make<void>()
              const unsubStarted = yield* Deferred.make<void>()
              const ready = yield* Deferred.make<void>()
              let releaseUnsub!: () => void
              const unsubGate = new Promise<void>((resolve) => {
                releaseUnsub = resolve
              })
              const { native, order, blindCalls, emit } = parcelLikeNative({
                onSubscribe: (call) =>
                  call === 1
                    ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(releaseSub)))
                    : Effect.void,
                onUnsubscribe: async (call) => {
                  if (call === 1) {
                    Deferred.doneUnsafe(unsubStarted, Exit.void)
                    await unsubGate
                  }
                },
              })
              yield* Effect.gen(function* () {
                const watcher = yield* Watcher.Service
                const consumer = yield* watcher
                  .subscribe({ path: root, type: "directory" }, Deferred.succeed(ready, undefined))
                  .pipe(Effect.flatMap(Stream.runHead), Effect.forkScoped({ startImmediately: true }))
                yield* Deferred.await(started)

                yield* Effect.promise(() => fs.rename(root, gone))
                try {
                  yield* Effect.promise(() => fs.mkdir(root, { recursive: true }))
                  yield* Deferred.succeed(releaseSub, undefined)
                  yield* Deferred.await(unsubStarted)
                  yield* Effect.yieldNow
                  expect(order).toEqual(["subscribe:1", "unsubscribe:1:start"])

                  releaseUnsub()
                  yield* Deferred.await(ready)
                  expect(order).toEqual(["subscribe:1", "unsubscribe:1:start", "unsubscribe:1:end", "subscribe:2"])
                  expect(blindCalls).toEqual([])

                  const update: Watcher.Update = { path: path.join(root, "retry.txt"), type: "create" }
                  yield* emit(root, update)
                  expect(Option.getOrUndefined(yield* Fiber.join(consumer))).toEqual(update)
                } finally {
                  yield* Effect.promise(() => fs.rm(gone, { recursive: true, force: true }))
                }
              }).pipe(
                Effect.ensuring(
                  Deferred.succeed(releaseSub, undefined).pipe(Effect.andThen(Effect.sync(() => releaseUnsub()))),
                ),
                withNative(native),
              )
            }),
          ),
        )
      }),
    ),
  )

  it.live("shares a single directory subscription across concurrent same-identity subscribers", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) => {
        const root = path.join(tmp.path, "skills")
        return Effect.promise(() => fs.mkdir(root, { recursive: true })).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              const readyFirst = yield* Deferred.make<void>()
              const readySecond = yield* Deferred.make<void>()
              const secondNext = yield* Deferred.make<void>()
              const receivedSecond: Watcher.Update[] = []
              const { native, counts, blindCalls, emit } = parcelLikeNative()
              yield* Effect.gen(function* () {
                const watcher = yield* Watcher.Service
                const first = yield* watcher
                  .subscribe({ path: root, type: "directory" }, Deferred.succeed(readyFirst, undefined))
                  .pipe(Effect.flatMap(Stream.runHead), Effect.forkScoped({ startImmediately: true }))
                const second = yield* watcher
                  .subscribe({ path: root, type: "directory" }, Deferred.succeed(readySecond, undefined))
                  .pipe(
                    Effect.flatMap(
                      Stream.runForEach((update) =>
                        Effect.sync(() => {
                          receivedSecond.push(update)
                          if (receivedSecond.length === 2) Deferred.doneUnsafe(secondNext, Exit.void)
                        }),
                      ),
                    ),
                    Effect.forkScoped({ startImmediately: true }),
                  )
                yield* Deferred.await(readyFirst)
                yield* Deferred.await(readySecond)
                expect(counts).toEqual({ subscribes: 1, unsubscribes: 0 })
                expect(blindCalls).toEqual([])

                const one: Watcher.Update = { path: path.join(root, "one.txt"), type: "create" }
                yield* emit(root, one)
                expect(Option.getOrUndefined(yield* Fiber.join(first))).toEqual(one)
                expect(counts).toEqual({ subscribes: 1, unsubscribes: 0 })

                const two: Watcher.Update = { path: path.join(root, "two.txt"), type: "create" }
                yield* emit(root, two)
                yield* Deferred.await(secondNext)
                expect(receivedSecond).toEqual([one, two])

                yield* Fiber.interrupt(second)
                expect(counts).toEqual({ subscribes: 1, unsubscribes: 1 })
              }).pipe(withNative(native))
            }),
          ),
        )
      }),
    ),
  )

  it.live("holds the path barrier until an interrupted pending subscribe finishes late unsubscribe", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) => {
        const root = path.join(tmp.path, "skills")
        return Effect.promise(() => fs.mkdir(root, { recursive: true })).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              const norm = (target: string) =>
                process.platform === "win32" ? path.resolve(target).toLowerCase() : path.resolve(target)
              const openByPath = new Map<string, number>()
              const liveByPath = new Map<string, (update: Watcher.Update) => void>()
              const order: string[] = []
              const blindCalls: number[] = []
              let calls = 0
              const sub1Started = yield* Deferred.make<void>()
              const unsubStarted = yield* Deferred.make<void>()
              const readySecond = yield* Deferred.make<void>()
              let resolveSub1!: (sub: { readonly unsubscribe: () => Promise<void> }) => void
              const sub1Promise = new Promise<{ readonly unsubscribe: () => Promise<void> }>((resolve) => {
                resolveSub1 = resolve
              })
              let releaseUnsub!: () => void
              const unsubGate = new Promise<void>((resolve) => {
                releaseUnsub = resolve
              })
              let closeSub1!: () => Promise<void>
              const native: Watcher.NativeInterface = {
                subscribe: (input) =>
                  Effect.suspend(() => {
                    const call = ++calls
                    const key = norm(input.target)
                    const blind = (openByPath.get(key) ?? 0) > 0
                    openByPath.set(key, (openByPath.get(key) ?? 0) + 1)
                    order.push(`subscribe:${call}`)
                    if (blind) blindCalls.push(call)
                    else liveByPath.set(key, input.publish)
                    const closeHandle = async () => {
                      order.push(`unsubscribe:${call}:start`)
                      if (call === 1) {
                        Deferred.doneUnsafe(unsubStarted, Exit.void)
                        await unsubGate
                      }
                      const remaining = (openByPath.get(key) ?? 1) - 1
                      if (remaining <= 0) openByPath.delete(key)
                      else openByPath.set(key, remaining)
                      if (liveByPath.get(key) === input.publish) liveByPath.delete(key)
                      order.push(`unsubscribe:${call}:end`)
                    }
                    if (call === 1) {
                      closeSub1 = closeHandle
                      Deferred.doneUnsafe(sub1Started, Exit.void)
                      return Effect.promise(() => sub1Promise).pipe(
                        Effect.onInterrupt(() =>
                          Effect.sync(() => {
                            const cleanup: Promise<void> = sub1Promise.then((sub) => sub.unsubscribe()).catch(() => {})
                            input.onPendingCleanup?.(cleanup)
                          }),
                        ),
                      )
                    }
                    return Effect.succeed({ unsubscribe: closeHandle })
                  }),
              }
              yield* Effect.gen(function* () {
                const watcher = yield* Watcher.Service
                const first = yield* watcher
                  .subscribe({ path: root, type: "directory" })
                  .pipe(Effect.flatMap(Stream.runDrain), Effect.forkScoped({ startImmediately: true }))
                yield* Deferred.await(sub1Started)
                yield* Fiber.interrupt(first)

                const second = yield* watcher
                  .subscribe({ path: root, type: "directory" }, Deferred.succeed(readySecond, undefined))
                  .pipe(Effect.flatMap(Stream.runHead), Effect.forkScoped({ startImmediately: true }))
                yield* Effect.yieldNow
                expect(order).toEqual(["subscribe:1"])
                expect(yield* Deferred.isDone(readySecond)).toBe(false)

                resolveSub1({ unsubscribe: closeSub1 })
                yield* Deferred.await(unsubStarted)
                yield* Effect.yieldNow
                expect(order).toEqual(["subscribe:1", "unsubscribe:1:start"])
                expect(yield* Deferred.isDone(readySecond)).toBe(false)

                releaseUnsub()
                yield* Deferred.await(readySecond)
                expect(order).toEqual(["subscribe:1", "unsubscribe:1:start", "unsubscribe:1:end", "subscribe:2"])
                expect(blindCalls).toEqual([])

                const update: Watcher.Update = { path: path.join(root, "late.txt"), type: "create" }
                liveByPath.get(norm(root))?.(update)
                expect(Option.getOrUndefined(yield* Fiber.join(second))).toEqual(update)
              }).pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    resolveSub1({ unsubscribe: async () => {} })
                    releaseUnsub()
                  }),
                ),
                withNative(native),
              )
            }),
          ),
        )
      }),
    ),
  )

  it.live("still shuts down the retired PubSub and completes the barrier if retirement is interrupted", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) => {
        const root = path.join(tmp.path, "skills")
        const gone = `${root}.gone`
        return Effect.promise(() => fs.mkdir(root, { recursive: true })).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              const readyFirst = yield* Deferred.make<void>()
              const readyThird = yield* Deferred.make<void>()
              const unsubStarted = yield* Deferred.make<void>()
              let releaseUnsub!: () => void
              const unsubGate = new Promise<void>((resolve) => {
                releaseUnsub = resolve
              })
              const { native, order, blindCalls, emit } = parcelLikeNative({
                onUnsubscribe: async (call) => {
                  if (call === 1) {
                    Deferred.doneUnsafe(unsubStarted, Exit.void)
                    await unsubGate
                  }
                },
              })
              yield* Effect.gen(function* () {
                const watcher = yield* Watcher.Service
                const first = yield* watcher
                  .subscribe({ path: root, type: "directory" }, Deferred.succeed(readyFirst, undefined))
                  .pipe(Effect.flatMap(Stream.runDrain), Effect.forkScoped({ startImmediately: true }))
                yield* Deferred.await(readyFirst)

                yield* Effect.promise(() => fs.rename(root, gone))
                try {
                  yield* Effect.promise(() => fs.mkdir(root, { recursive: true }))
                  const second = yield* watcher
                    .subscribe({ path: root, type: "directory" })
                    .pipe(Effect.flatMap(Stream.runDrain), Effect.forkScoped({ startImmediately: true }))
                  yield* Deferred.await(unsubStarted)

                  // Interrupting the retiring caller during async unsubscribe must still shut down
                  // the retired PubSub and keep the barrier up until unsubscribe:1 settles.
                  yield* Fiber.interrupt(second)

                  const third = yield* watcher
                    .subscribe({ path: root, type: "directory" }, Deferred.succeed(readyThird, undefined))
                    .pipe(Effect.flatMap(Stream.runHead), Effect.forkScoped({ startImmediately: true }))
                  yield* Effect.yieldNow
                  expect(order).toEqual(["subscribe:1", "unsubscribe:1:start"])
                  expect(yield* Deferred.isDone(readyThird)).toBe(false)

                  releaseUnsub()
                  // first completes without interruption only because its PubSub was shut down.
                  yield* Fiber.join(first)
                  yield* Deferred.await(readyThird)
                  expect(order).toEqual(["subscribe:1", "unsubscribe:1:start", "unsubscribe:1:end", "subscribe:2"])
                  expect(blindCalls).toEqual([])

                  const update: Watcher.Update = { path: path.join(root, "recovered.txt"), type: "create" }
                  yield* emit(root, update)
                  expect(Option.getOrUndefined(yield* Fiber.join(third))).toEqual(update)
                } finally {
                  yield* Effect.promise(() => fs.rm(gone, { recursive: true, force: true }))
                }
              }).pipe(Effect.ensuring(Effect.sync(() => releaseUnsub())), withNative(native))
            }),
          ),
        )
      }),
    ),
  )

  it.effect("logs watcher subscribe at Debug while keeping started and stopped at Info", () => {
    const { native } = countingNative()
    const entries: Array<{ level: string; message: unknown }> = []
    const logger = Logger.make(({ logLevel, message }) => {
      entries.push({ level: logLevel, message })
    })
    const logging = Logger.layer([logger]).pipe(Layer.merge(Layer.succeed(References.MinimumLogLevel, "Debug")))
    const text = (message: unknown) => (Array.isArray(message) ? message[0] : message)
    return Effect.gen(function* () {
      const watcher = yield* Watcher.Service
      const fiber = yield* watcher
        .subscribe({ path: "/logged", type: "directory" })
        .pipe(Effect.flatMap(Stream.runDrain), Effect.forkScoped({ startImmediately: true }))
      yield* Effect.yieldNow
      yield* Fiber.interrupt(fiber)
      expect(entries.find((e) => text(e.message) === "watcher subscribe")?.level).toBe("Debug")
      expect(entries.find((e) => text(e.message) === "watcher started")?.level).toBe("Info")
      expect(entries.find((e) => text(e.message) === "watcher stopped")?.level).toBe("Info")
    }).pipe(withNative(native), Effect.provide(logging))
  })

  it.effect("scope shutdown releases an active subscription exactly once", () => {
    const { native, counts } = countingNative()
    return Effect.gen(function* () {
      const consumer = yield* Effect.gen(function* () {
        const watcher = yield* Watcher.Service
        const updates = yield* watcher.subscribe({ path: "/active", type: "directory" })
        const consumer = yield* updates.pipe(Stream.runDrain, Effect.forkScoped({ startImmediately: true }))
        yield* Effect.yieldNow
        expect(counts.subscribes).toBe(1)
        expect(counts.unsubscribes).toBe(0)
        return consumer
      }).pipe(withNative(native))
      // Closing the layer scope tears the native subscription down while the
      // consumer still holds a reference; the consumer's own release as its
      // stream ends must not tear it down a second time.
      yield* Fiber.join(consumer)
      expect(counts.unsubscribes).toBe(1)
    })
  })
})

function provide(
  directory: string,
  vcs?: Location.Interface["vcs"],
  watcher?: Layer.Layer<Watcher.Service>,
  config: Layer.Layer<Config.Service> = configLayer,
  plugins?: LayerNode.Replacement,
  replacements: LayerNode.Replacements = [],
) {
  const locationLayer = Layer.succeed(
    Location.Service,
    Location.Service.of(location({ directory: AbsolutePath.make(directory) }, { vcs })),
  )
  const built = AppNodeBuilder.build(
    LayerNode.group([PluginSupervisor.node, LocationWatcher.node, LocationWatcherPolicy.node, Bus.node, Config.node]),
    [
      Config.node.replace(config),
      // openforge: a chat's execution reads global config (`running_work`), whose own watches and timers aren't what is tested.
      ConfigGlobal.node.replace(
        Layer.effect(ConfigGlobal.Service, Config.Service).pipe(Layer.provide(Config.testLayer())),
      ),
      // Its own reads the base settings, with watches of their own.
      PushRelays.node.replace(PushRelays.fixed(PushRelays.defaults)),
      Location.node.replace(locationLayer),
      plugins ?? PluginSupervisor.node.replace(Layer.empty),
      ...(watcher ? ([Watcher.node.replace(watcher)] as const) : []),
      ...replacements,
    ],
  )
  return Effect.provide(built)
}

function withTmp<A, E, R>(
  f: (directory: string, vcs?: Location.Interface["vcs"]) => Effect.Effect<A, E, R>,
  options?: {
    vcs?: "git" | "hg"
    init?: (directory: string) => Promise<void>
    watcher?: Layer.Layer<Watcher.Service>
    config?: Layer.Layer<Config.Service>
    plugins?: LayerNode.Replacement
    replacements?: LayerNode.Replacements
  },
) {
  return Effect.acquireRelease(
    Effect.promise(async () => {
      const tmp = await tmpdir()
      if (options?.vcs === "hg") {
        await fs.mkdir(path.join(tmp.path, ".hg"))
        return { tmp, vcs: { type: "hg" as const, store: AbsolutePath.make(path.join(tmp.path, ".hg")) } }
      }
      if (options?.vcs !== "git") return { tmp, vcs: undefined }
      await initRepo(tmp.path)
      await options.init?.(tmp.path)
      return { tmp, vcs: { type: "git" as const, store: AbsolutePath.make(path.join(tmp.path, ".git")) } }
    }),
    ({ tmp }) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
  ).pipe(
    Effect.flatMap(({ tmp, vcs }) =>
      f(tmp.path, vcs).pipe(
        provide(
          tmp.path,
          vcs,
          options?.watcher,
          options?.config ?? configLayer,
          options?.plugins,
          options?.replacements,
        ),
      ),
    ),
  )
}

describe("LocationWatcher subscriptions", () => {
  it.live("watches only exact Git branch metadata", () => {
    const subscriptions: Watcher.WatchInput[] = []
    const watcher = Layer.succeed(
      Watcher.Service,
      Watcher.Service.of({
        subscribe: (input) => Effect.sync(() => subscriptions.push(input)).pipe(Effect.as(Stream.empty)),
      }),
    )
    return withTmp(
      (directory) =>
        Effect.gen(function* () {
          yield* LocationWatcher.Service
          yield* Effect.sync(() => subscriptions.length).pipe(
            Effect.filterOrFail((count) => count > 0),
            Effect.retry(Schedule.spaced("10 millis")),
          )
          yield* Effect.sleep("10 millis")
          expect(subscriptions).toEqual([{ path: path.join(directory, ".git", "HEAD"), type: "file" }])
        }),
      { vcs: "git", watcher },
    )
  })

  it.live("watches only exact Hg branch metadata", () => {
    const subscriptions: Watcher.WatchInput[] = []
    const watcher = Layer.succeed(
      Watcher.Service,
      Watcher.Service.of({
        subscribe: (input) => Effect.sync(() => subscriptions.push(input)).pipe(Effect.as(Stream.empty)),
      }),
    )
    return withTmp(
      (directory) =>
        Effect.gen(function* () {
          yield* LocationWatcher.Service
          yield* Effect.sync(() => subscriptions.length).pipe(
            Effect.filterOrFail((count) => count > 0),
            Effect.retry(Schedule.spaced("10 millis")),
          )
          yield* Effect.sleep("10 millis")
          expect(subscriptions).toEqual([{ path: path.join(directory, ".hg", "branch"), type: "file" }])
        }),
      { vcs: "hg", watcher },
    )
  })

  it.live("reconciles config without duplicate subscriptions", () => {
    const entries = { current: [] as Entry[] }
    const subscriptions: Watcher.WatchInput[] = []
    const counts = { active: 0, released: 0 }
    const watcher = Layer.succeed(
      Watcher.Service,
      Watcher.Service.of({
        subscribe: (input) =>
          Effect.sync(() => {
            subscriptions.push(input)
            counts.active++
            return Stream.never.pipe(
              Stream.ensuring(
                Effect.sync(() => {
                  counts.active--
                  counts.released++
                }),
              ),
            )
          }),
      }),
    )
    const config = Layer.succeed(
      Config.Service,
      Config.Service.of({
        entries: () => Effect.sync(() => entries.current),
        changes: () => Stream.never,
      }),
    )
    return Effect.gen(function* () {
      yield* withTmp(
        () =>
          Effect.gen(function* () {
            const policy = yield* LocationWatcherPolicy.Service
            const bus = yield* Bus.Service
            yield* Effect.sync(() => subscriptions.length).pipe(
              Effect.filterOrFail((count) => count === 1),
              Effect.retry(Schedule.spaced("10 millis")),
            )
            expect(counts.active).toBe(1)

            entries.current = [new Document({ type: "document", info: new Info({ watcher: { ignore: [".git"] } }) })]
            yield* ConfigObservers.locationWatcher.effect(
              host({ event: { subscribe: () => bus.subscribe(Event.Updated) } }),
            )
            yield* Effect.sync(() => counts.active).pipe(
              Effect.filterOrFail((count) => count === 0),
              Effect.retry(Schedule.spaced("10 millis")),
            )
            expect(counts.released).toBe(1)

            entries.current = []
            yield* bus.publish(Event.Updated, {})
            yield* Effect.sync(() => subscriptions.length).pipe(
              Effect.filterOrFail((count) => count === 2),
              Effect.retry(Schedule.spaced("10 millis")),
            )
            expect(counts.active).toBe(1)

            yield* policy.reload()
            expect(subscriptions).toHaveLength(2)
          }),
        { vcs: "git", watcher, config },
      )
      expect(counts.active).toBe(0)
      expect(counts.released).toBe(2)
    })
  })

  it.live("uses the policy changed while target discovery was suspended", () =>
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      const discovering = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const subscribed = yield* Deferred.make<void>()
      const subscriptions: Watcher.WatchInput[] = []
      let released = 0
      yield* withTmp(
        (directory) =>
          Effect.gen(function* () {
            const policy = yield* LocationWatcherPolicy.Service
            yield* Deferred.await(discovering)
            const update = yield* policy
              .transform((editor) => editor.add([".hg"]))
              .pipe(Effect.forkScoped({ startImmediately: true }))
            expect(policy.current()).toEqual([".hg"])
            yield* Deferred.succeed(release, undefined)
            const registration = yield* Fiber.join(update)
            expect(subscriptions).toEqual([])

            yield* registration.dispose
            yield* Deferred.await(subscribed)
            yield* policy.reload()
            expect(subscriptions).toEqual([{ path: path.join(directory, ".hg", "branch"), type: "file" }])
            expect(released).toBe(0)
          }),
        {
          vcs: "hg",
          replacements: [
            Plugin.node.replace(Layer.mock(Plugin.Service, { awaitActivation: Effect.void })),
            FSUtil.node.replace(
              Layer.succeed(FSUtil.Service, {
                ...fs,
                realPath: (target) =>
                  Deferred.succeed(discovering, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                    Effect.andThen(fs.realPath(target)),
                  ),
              }),
            ),
          ],
          watcher: Layer.succeed(
            Watcher.Service,
            Watcher.Service.of({
              subscribe: (input) =>
                Effect.sync(() => subscriptions.push(input)).pipe(
                  Effect.andThen(Deferred.succeed(subscribed, undefined)),
                  Effect.as(Stream.never.pipe(Stream.ensuring(Effect.sync(() => released++)))),
                ),
            }),
          ),
        },
      )
      expect(released).toBe(1)
    }),
  )

  it.live("does not start before configured policy is ready", () => {
    const subscriptions: Watcher.WatchInput[] = []
    const watcher = Layer.succeed(
      Watcher.Service,
      Watcher.Service.of({
        subscribe: (input) => Effect.sync(() => subscriptions.push(input)).pipe(Effect.as(Stream.never)),
      }),
    )
    const plugins = makeLocationNode({
      name: "test/watcher-plugins",
      layer: Layer.effectDiscard(
        Effect.gen(function* () {
          const policy = yield* LocationWatcherPolicy.Service
          yield* policy.transform((editor) => editor.add([".git"]))
        }),
      ),
      deps: [LocationWatcherPolicy.node],
    })
    return withTmp(
      () =>
        Effect.gen(function* () {
          yield* LocationWatcher.Service
          yield* Effect.sleep("50 millis")
          expect(subscriptions).toEqual([])
        }),
      { vcs: "git", watcher, plugins: PluginSupervisor.node.replace(plugins) },
    )
  })
})

function wait(check: (event: WatcherEvent) => boolean) {
  return Effect.gen(function* () {
    const bus = yield* Bus.Service
    const deferred = yield* Deferred.make<WatcherEvent>()
    const fiber = yield* bus.subscribe(FileSystem.Event.Changed).pipe(
      Stream.runForEach((event) => {
        if (!check(event.data)) return Effect.void
        return Deferred.succeed(deferred, event.data).pipe(Effect.asVoid)
      }),
      Effect.forkScoped,
    )
    yield* Effect.yieldNow
    return { deferred, fiber }
  })
}

function maybeNextUpdate<E>(
  check: (event: WatcherEvent) => boolean,
  trigger: Effect.Effect<void, E>,
  timeout: Duration.Input = "5 seconds",
) {
  return Effect.acquireUseRelease(
    wait(check),
    ({ deferred }) => trigger.pipe(Effect.andThen(Deferred.await(deferred)), Effect.timeoutOption(timeout)),
    ({ fiber }) => Fiber.interrupt(fiber),
  )
}

function nextUpdate<E>(check: (event: WatcherEvent) => boolean, trigger: Effect.Effect<void, E>) {
  return Effect.gen(function* () {
    const result = yield* maybeNextUpdate(check, trigger)
    if (Option.isSome(result)) return result.value
    return yield* Effect.fail(new Error("timed out waiting for file watcher update"))
  })
}

/**
 * The native watcher, telling `started` the path it watches once the watch is acquired and its listener registered
 * (`onReady`). Tests wait for that, not for a probe write's event: Bun's fs.watch drops an event with the path and
 * type of the one before it within a millisecond (`ChangeEvent::should_emit` in its path_watcher.rs), so a probe
 * write's event can swallow the next write's.
 */
const startedWatcher = Effect.gen(function* () {
  const started = yield* Deferred.make<string>()
  const watcher = Layer.effect(
    Watcher.Service,
    Effect.gen(function* () {
      const service = yield* Watcher.Service
      return Watcher.Service.of({
        subscribe: (input, onReady) =>
          service.subscribe(input, Deferred.succeed(started, input.path).pipe(Effect.andThen(onReady ?? Effect.void))),
      })
    }),
  ).pipe(Layer.provide(AppNodeBuilder.build(Watcher.node)))
  return { started, watcher }
})

describeNative("LocationWatcher", () => {
  it.live("limits file watches to the exact target", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const fs = yield* FSUtil.Service
        const watcher = yield* Watcher.Service
        const target = path.join(directory, "opencode.json")
        const sibling = path.join(directory, "other.json")
        const updates = yield* watcher.subscribe({ path: target, type: "file" })
        const update = yield* updates.pipe(
          Stream.take(1),
          Stream.runHead,
          Effect.forkScoped({ startImmediately: true }),
        )
        yield* fs.writeFileString(sibling, "sibling")
        const writes = yield* Effect.suspend(() => fs.writeFileString(target, `target-${Math.random()}`)).pipe(
          Effect.repeat(Schedule.spaced("10 millis")),
          Effect.forkScoped,
        )
        const event = yield* Fiber.join(update).pipe(Effect.ensuring(Fiber.interrupt(writes)))

        expect(event.valueOrUndefined?.path).toBe(target)
      }).pipe(Effect.provide(AppNodeBuilder.build(Watcher.node))),
    ),
  )

  it.live("detects creation of a missing directory target", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const fs = yield* FSUtil.Service
        const watcher = yield* Watcher.Service
        const target = path.join(directory, "generated")
        const updates = yield* watcher.subscribe({ path: target, type: "file" })
        const update = yield* updates.pipe(
          Stream.take(1),
          Stream.runHead,
          Effect.forkScoped({ startImmediately: true }),
        )
        const creates = yield* Effect.suspend(() =>
          fs.remove(target, { recursive: true, force: true }).pipe(Effect.andThen(fs.ensureDir(target))),
        ).pipe(Effect.repeat(Schedule.spaced("10 millis")), Effect.forkScoped)
        const event = yield* Fiber.join(update).pipe(Effect.ensuring(Fiber.interrupt(creates)))

        expect(event.valueOrUndefined?.path).toBe(target)
      }).pipe(Effect.provide(AppNodeBuilder.build(Watcher.node))),
    ),
  )

  it.live("publishes .git/HEAD events", () =>
    Effect.gen(function* () {
      const watch = yield* startedWatcher
      return yield* withTmp(
        (directory) =>
          Effect.gen(function* () {
            const fs = yield* FSUtil.Service
            const head = path.join(directory, ".git", "HEAD")
            const branch = `watch-${Math.random().toString(36).slice(2)}`
            expect(yield* Deferred.await(watch.started)).toBe(head)
            yield* Effect.promise(() => $`git branch ${branch}`.cwd(directory).quiet())
            expect(
              yield* nextUpdate(
                (event) => event.file === head,
                fs.writeFileString(head, `ref: refs/heads/${branch}\n`),
              ),
            ).toEqual({ file: head, event: "change" })
          }),
        { vcs: "git", watcher: watch.watcher },
      )
    }),
  )

  const describeSymlink = process.platform !== "win32" ? describe : describe.skip
  describeSymlink("symlinked .git", () => {
    it.live("publishes .git/HEAD events through a symlinked .git directory", () =>
      Effect.gen(function* () {
        const watch = yield* startedWatcher
        return yield* withTmp(
          (directory) =>
            Effect.gen(function* () {
              const afs = yield* FSUtil.Service
              const actual = path.join(directory, "..", `actual_${path.basename(directory)}`)
              yield* Effect.addFinalizer(() => Effect.promise(() => fs.rm(actual, { recursive: true, force: true })))
              const head = path.join(directory, ".git", "HEAD")
              expect(yield* Deferred.await(watch.started)).toBe(path.join(actual, "HEAD"))
              const branch = `watch-${Math.random().toString(36).slice(2)}`
              yield* Effect.promise(() => $`git branch ${branch}`.cwd(directory).quiet())
              expect(
                yield* nextUpdate(
                  (event) => event.file === path.join(actual, "HEAD"),
                  afs.writeFileString(head, `ref: refs/heads/${branch}\n`),
                ),
              ).toEqual({ file: path.join(actual, "HEAD"), event: "change" })
            }),
          {
            vcs: "git",
            watcher: watch.watcher,
            init: async (directory) => {
              const actual = path.join(directory, "..", `actual_${path.basename(directory)}`)
              await fs.rename(path.join(directory, ".git"), actual)
              await fs.symlink(actual, path.join(directory, ".git"))
            },
          },
        )
      }),
    )
  })

  it.live("publishes .hg/branch events", () =>
    Effect.gen(function* () {
      const watch = yield* startedWatcher
      return yield* withTmp(
        (directory) =>
          Effect.gen(function* () {
            const fs = yield* FSUtil.Service
            const branch = path.join(directory, ".hg", "branch")
            expect(yield* Deferred.await(watch.started)).toBe(branch)
            expect(
              yield* nextUpdate((event) => event.file === branch, fs.writeFileString(branch, "feature\n")),
            ).toMatchObject({ file: branch })
          }),
        { vcs: "hg", watcher: watch.watcher },
      )
    }),
  )
})
