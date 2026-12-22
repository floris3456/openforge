export * as Watcher from "./watcher.js"

// @ts-ignore
import { createWrapper } from "@parcel/watcher/wrapper.js"
import type ParcelWatcher from "@parcel/watcher"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { FSUtil } from "@opencode/util/fs-util"
import { isRecord } from "@opencode/util/record"
import { Cause, Context, Effect, FiberSet, Layer, PubSub, Queue, RcMap, Stream } from "effect"
import { lazy } from "../util/lazy.js"
import { existsSync, realpathSync, statSync, watch } from "node:fs"
import path from "path"
import loadBinding from "./watcher-binding.js"

const SUBSCRIBE_TIMEOUT_MS = 10_000
/** openforge: the first and the longest wait before a watch that was lost is tried again. */
const LOST_RETRY = { first: 250, most: 10_000 }

const watcher = lazy((): typeof ParcelWatcher | undefined => {
  try {
    return createWrapper(loadBinding()) as typeof ParcelWatcher
  } catch {
    return
  }
})

function getBackend() {
  if (process.platform === "win32") return "windows"
  if (process.platform === "darwin") return "fs-events"
  if (process.platform === "linux") return "inotify"
}

export const hasNativeBinding = () => !!watcher()
export type Update = ParcelWatcher.Event

export type WatchInput =
  | { readonly path: string; readonly type: "file" }
  | { readonly path: string; readonly type: "entries"; readonly names: readonly string[] }
  | { readonly path: string; readonly type: "directory"; readonly ignore?: readonly string[] }

type Subscription = {
  readonly unsubscribe: () => Promise<void>
  /** Backend name for logging, e.g. "node" or "fs-events". */
  readonly backend?: string
}

type Target = {
  readonly target: string
  readonly ignore: readonly string[]
} & (
  | { readonly type: "entries"; readonly names: readonly string[] }
  | { readonly type: "file" | "directory"; readonly names?: readonly string[] }
)

export interface NativeInterface {
  readonly subscribe: (
    input: Target & {
      readonly publish: (update: Update) => void
      /** openforge: told once when the subscription stops seeing changes. */
      readonly lost?: (reason: string) => void
    },
  ) => Effect.Effect<Subscription | undefined>
}

/** Uses fs.watch for immediate entries and Parcel for recursive directories. */
export class Native extends Context.Service<Native, NativeInterface>()("@opencode/Watcher/Native") {}

export interface Interface {
  /** onReady runs after native acquisition and listener registration, when the stream is consumed. */
  readonly subscribe: (input: WatchInput, onReady?: Effect.Effect<void>) => Effect.Effect<Stream.Stream<Update>>
}

export interface Options {
  readonly enabled?: boolean
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Watcher") {}

interface TestInterface extends Interface {
  /** Delivers one update to every active watch whose target covers `update.path`. */
  readonly emit: (update: Update) => Effect.Effect<void>
  /** Returns every subscribe call observed so far, in order. */
  readonly subscriptions: () => Effect.Effect<readonly WatchInput[]>
}

export class Test extends Context.Service<Test, TestInterface>()("@opencode/Watcher/Test") {}

export const layer = (options?: Options) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      if (options?.enabled === false) {
        return Service.of({ subscribe: () => Effect.succeed(Stream.empty) })
      }
      const native = yield* Native

      // Keys compare structurally (effect Equal), so equivalent watches share one entry.
      const watchers = yield* RcMap.make({
        lookup: (key: Target) =>
          Effect.gen(function* () {
            const pubsub = yield* Effect.acquireRelease(PubSub.unbounded<Update>(), (pubsub) => PubSub.shutdown(pubsub))
            const publish = (update: Update) => PubSub.publishUnsafe(pubsub, update)
            const losses = yield* Queue.unbounded<string>()
            const start = Effect.suspend(() =>
              native.subscribe({ ...key, publish, lost: (reason) => Queue.offerUnsafe(losses, reason) }),
            )
            const held: { subscription?: Subscription } = {}
            const subscription = yield* Effect.acquireRelease(
              start.pipe(Effect.tap((subscription) => Effect.sync(() => (held.subscription = subscription)))),
              () =>
                held.subscription
                  ? Effect.promise(async () => held.subscription?.unsubscribe()).pipe(
                      Effect.ignoreCause,
                      Effect.andThen(Effect.logInfo("watcher stopped", { path: key.target, type: key.type })),
                    )
                  : Effect.void,
              // Native subscription may stay pending up to SUBSCRIBE_TIMEOUT_MS;
              // scope shutdown must not wait behind an uninterruptible acquisition.
              { interruptible: true },
            )
            if (!subscription) {
              // Unsupported backend: end subscriber streams instead of hanging them.
              yield* PubSub.shutdown(pubsub)
              return pubsub
            }
            yield* Effect.logInfo("watcher started", {
              path: key.target,
              type: key.type,
              backend: subscription.backend,
              ignores: key.ignore.length,
            })
            // openforge: a folder deleted or moved takes its watch along: what comes to stand there is watched anew.
            yield* Queue.take(losses).pipe(
              Effect.flatMap((reason) =>
                Effect.gen(function* () {
                  yield* Effect.logWarning("watcher lost", { path: key.target, type: key.type, reason })
                  const ended = held.subscription
                  held.subscription = undefined
                  yield* Effect.promise(async () => ended?.unsubscribe()).pipe(Effect.ignoreCause)
                  for (let tries = 0; !held.subscription; tries++) {
                    yield* Effect.sleep(Math.min(LOST_RETRY.most, LOST_RETRY.first * 2 ** tries))
                    if (!existsSync(key.type === "file" ? path.dirname(key.target) : key.target)) continue
                    yield* Effect.uninterruptibleMask((restore) =>
                      restore(start).pipe(Effect.tap((next) => Effect.sync(() => (held.subscription = next)))),
                    )
                  }
                  yield* Effect.logInfo("watcher back", { path: key.target, type: key.type })
                  // What changed meanwhile is unknown: its readers look again.
                  const changed =
                    key.type === "entries" ? key.names.map((name) => path.join(key.target, name)) : [key.target]
                  for (const file of changed) publish({ path: file, type: "update" })
                }),
              ),
              Effect.forever,
              Effect.forkScoped,
            )
            return pubsub
          }),
      })

      const subscribe = Effect.fnUntraced(function* (input: WatchInput, onReady: Effect.Effect<void> = Effect.void) {
        const target = path.resolve(input.path)
        const ignore = [...new Set(input.type === "directory" ? (input.ignore ?? []) : [])].toSorted()
        const names = [...new Set(input.type === "entries" ? input.names : [])].toSorted()
        yield* Effect.logInfo("watcher subscribe", {
          path: target,
          type: input.type,
          ignores: ignore.length,
        })
        return Stream.unwrap(
          Effect.gen(function* () {
            const pubsub = yield* RcMap.get(watchers, { type: input.type, target, ignore, names })
            const subscription = yield* PubSub.subscribe(pubsub)
            if (yield* PubSub.isShutdown(pubsub)) return Stream.empty
            yield* onReady
            return Stream.fromSubscription(subscription)
          }),
        )
      })

      return Service.of({ subscribe })
    }),
  )

/** Real subscription lifecycle with in-memory, path-filtered event delivery. */
export const testLayer = Layer.effectContext(
  Effect.gen(function* () {
    const subscriptions: WatchInput[] = []
    const active = new Map<(update: Update) => void, (path: string) => boolean>()
    const native = Native.of({
      subscribe: (input) =>
        Effect.sync(() => {
          subscriptions.push(
            input.type === "file"
              ? { path: input.target, type: "file" }
              : input.type === "entries"
                ? { path: input.target, type: "entries", names: input.names }
                : input.ignore.length > 0
                  ? { path: input.target, type: "directory", ignore: input.ignore }
                  : { path: input.target, type: "directory" },
          )
          // Ignore entries resolve against the target like the parcel wrapper's
          // literal paths. Glob entries resolve to paths nothing lives under, so
          // they are inert here rather than compiled the way parcel compiles them.
          const ignored = input.ignore.map((entry) => path.resolve(input.target, entry))
          active.set(input.publish, (target) => {
            if (input.type === "file") return target === input.target
            if (input.type === "entries")
              return path.dirname(target) === input.target && input.names.includes(path.basename(target))
            return FSUtil.contains(input.target, target) && !ignored.some((entry) => FSUtil.contains(entry, target))
          })
          return {
            unsubscribe: () => {
              active.delete(input.publish)
              return Promise.resolve()
            },
          }
        }),
    })
    const context = yield* Layer.build(layer().pipe(Layer.provide(Layer.succeed(Native, native))))
    const test = Test.of({
      subscribe: Context.get(context, Service).subscribe,
      emit: (update) =>
        Effect.sync(() => {
          const target = path.resolve(update.path)
          active.forEach((matches, publish) => {
            if (matches(target)) publish(update)
          })
        }),
      subscriptions: () => Effect.sync(() => [...subscriptions]),
    })
    return Context.empty().pipe(Context.add(Service, test), Context.add(Test, test))
  }),
)

export const nativeLayer = Layer.effect(
  Native,
  Effect.gen(function* () {
    // Native callbacks log through the layer's context, and their fibers end with it.
    const runFork = yield* FiberSet.makeRuntime()
    return Native.of({
      subscribe: (input) => {
        if (input.type === "file" || input.type === "entries") {
          const directory = input.type === "file" ? path.dirname(input.target) : input.target
          const names = new Set(input.type === "file" ? [path.basename(input.target)] : input.names)
          return Effect.try({
            try: () => {
              const watched = folderID(directory)
              const lost = once(input.lost)
              const subscription = watch(directory, { recursive: false }, (_event, file) => {
                // openforge: the folder itself deleted or moved is told by its own name; what stands there now isn't
                // watched.
                if ((!file || file === path.basename(directory)) && folderID(directory) !== watched) {
                  for (const name of names) input.publish({ path: path.join(directory, name), type: "update" })
                  return lost(WENT)
                }
                if (file && !names.has(file)) return
                for (const name of file ? [file] : names) {
                  input.publish({ path: path.join(directory, name), type: "update" })
                }
              })
              subscription.on("error", (error) => lost(String(error)))
              return subscription
            },
            catch: (error) => error,
          }).pipe(
            Effect.map((subscription): Subscription => {
              subscription.on("error", (error: unknown) =>
                runFork(Effect.logError("watcher callback failed", { path: directory, error })),
              )
              return { unsubscribe: () => Promise.resolve(subscription.close()), backend: "node" }
            }),
            // A missing directory (ENOENT) ends subscriber streams instead of crashing the watch.
            Effect.catch((error) =>
              isRecord(error) && error.code === "ENOENT"
                ? Effect.undefined
                : Effect.logError("failed to watch directory", { path: directory, error }).pipe(Effect.as(undefined)),
            ),
          )
        }
        return subscribeDirectory(
          watcher(),
          getBackend(),
          input.target,
          input.ignore,
          input.publish,
          runFork,
          once(input.lost),
        )
      },
    })
  }),
)

const nativeNode = makeGlobalNode({ service: Native, layer: nativeLayer, deps: [] })

export function configured(options?: Options) {
  return makeGlobalNode({ service: Service, layer: layer(options), deps: [nativeNode] })
}

export const node = configured()

function subscribeDirectory(
  native: typeof ParcelWatcher | undefined,
  backend: ParcelWatcher.BackendType | undefined,
  directory: string,
  ignore: readonly string[],
  publish: (update: Update) => void,
  runFork: (effect: Effect.Effect<void>) => unknown,
  lost: (reason: string) => void,
): Effect.Effect<Subscription | undefined> {
  if (!native || !backend) {
    return Effect.logError("watcher backend not supported", { directory, platform: process.platform }).pipe(
      Effect.as(undefined),
    )
  }
  // openforge: the backend may name the folder by its canonical path, which can't be looked up once it is gone.
  const real = existsSync(directory) ? realpathSync(directory) : directory
  const callback: ParcelWatcher.SubscribeCallback = (error, updates) => {
    if (error) runFork(Effect.logError("watcher callback failed", { error }))
    for (const update of updates) publish(update)
    // openforge: Parcel calls a subscription no more after an error, nor once its folder is deleted or moved.
    if (error) return lost(String(error))
    if (updates.some((update) => update.type === "delete" && (update.path === directory || update.path === real)))
      lost(WENT)
  }
  // Copy `ignore`: it aliases the RcMap key, whose structural hash is cached,
  // so the array handed to native code must never be the mutable original.
  const pending = native.subscribe(directory, callback, { ignore: [...ignore], backend })
  return Effect.promise(() => pending).pipe(
    Effect.map((subscription) => ({ unsubscribe: () => subscription.unsubscribe(), backend })),
    // Interruption (including the timeout below) abandons the pending native
    // subscription, so close it once it eventually resolves.
    Effect.onInterrupt(() =>
      Effect.sync(() => {
        pending.then((subscription) => subscription.unsubscribe()).catch(() => {})
      }),
    ),
    Effect.timeout(SUBSCRIBE_TIMEOUT_MS),
    Effect.catchCause((cause) =>
      Effect.logError("failed to subscribe", {
        directory,
        cause: Cause.pretty(cause),
      }).pipe(Effect.as(undefined)),
    ),
  )
}

const WENT = "the folder was deleted or moved"

/** Which folder stands at `directory` now; undefined when none does. */
const folderID = (directory: string) => {
  const info = statSync(directory, { throwIfNoEntry: false })
  return info && `${info.dev}:${info.ino}`
}

const once = (tell: ((reason: string) => void) | undefined) => {
  let told = false
  return (reason: string) => {
    if (told) return
    told = true
    tell?.(reason)
  }
}
