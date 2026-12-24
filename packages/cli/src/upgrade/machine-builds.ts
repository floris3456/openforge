// openforge: this release's program for a machine of another system, from the same published release and with the same
// checks as an upgrade (`ReleaseLayout.fetched`). It can't be run here to print its version, so what is kept is told by
// its own checksum. Kept in the release's folder, it goes when that release does.

import { Product } from "@opencode/schema/product"
import type { MachineBuilds } from "@opencode/server/machine-builds"
import { AppProcess } from "@opencode/util/process"
import { Clock, Duration, Effect, FileSystem, Semaphore } from "effect"
import path from "node:path"
import { ReleaseLayout, type Layout } from "./layout"
import { Release, UpgradeError } from "./release"

/** The waits before a failed download is tried again; after the last, not before the service starts anew. */
const retries = [Duration.minutes(1), Duration.minutes(5), Duration.minutes(30)]

/** Where the program for `platform` is kept, its SHA-256 beside it as `<file>.sha256`. */
export const file = (layout: Layout, version: string, platform: Release.Platform) =>
  path.join(ReleaseLayout.folder(layout, version), "machines", platform, Product.binary)

export const make = Effect.fn("upgrade.machine-builds.make")(function* (options: {
  readonly layout: Layout
  readonly base: string
  readonly version: string
}) {
  const fs = yield* FileSystem.FileSystem
  const appProcess = yield* AppProcess.Service
  const failures = new Map<Release.Platform, { readonly tries: number; readonly error: MachineBuilds.Unavailable }>()
  const lock = Semaphore.makeUnsafe(1)
  const name = `${Product.name} ${options.version}`

  const fetch = Effect.fnUntraced(function* (platform: Release.Platform, target: string) {
    const manifest = yield* Release.manifest(options.base, options.version).pipe(
      Effect.mapError((error) =>
        error.status === 404 ? never(`${name} was never published, so there is no build of it for that system`) : error,
      ),
    )
    if (!manifest.assets[platform])
      return yield* Effect.fail(never(`${name} was published without a build for that system`))
    yield* Effect.logInfo("fetching the program for a machine of another system", {
      version: options.version,
      platform,
    })
    yield* ReleaseLayout.fetched({ layout: options.layout, base: options.base, manifest, platform }, (unpacked) =>
      Effect.gen(function* () {
        yield* fs.makeDirectory(path.dirname(target), { recursive: true })
        yield* fs.writeFileString(`${target}.sha256`, `${yield* digest(unpacked)}\n`)
        yield* fs.rename(unpacked, target)
      }),
    )
  })

  const kept = Effect.fnUntraced(function* (target: string) {
    const listed = yield* fs.readFileString(`${target}.sha256`).pipe(Effect.orElseSucceed(() => ""))
    if (!listed) return false
    return (yield* digest(target).pipe(Effect.orElseSucceed(() => undefined))) === listed.trim()
  })

  const get = Effect.fn("upgrade.machine-builds.get")(function* (system: MachineBuilds.System) {
    const platform = Release.platform(system.os, system.arch)
    if (!platform) return yield* Effect.fail(never(`no ${Product.name} release is built for that system`))
    const target = file(options.layout, options.version, platform)
    if (yield* kept(target)) return target
    const failed = failures.get(platform)
    const now = yield* Clock.currentTimeMillis
    if (failed && (failed.error.next === undefined || now < failed.error.next)) return yield* Effect.fail(failed.error)
    return yield* fetch(platform, target).pipe(
      Effect.as(target),
      Effect.tap(() => Effect.sync(() => failures.delete(platform))),
      Effect.catch((cause) =>
        Effect.gen(function* () {
          const tries = (failed?.tries ?? 0) + 1
          const wait = retries[tries - 1]
          const error: MachineBuilds.Unavailable = unavailable(cause)
            ? cause
            : {
                reason: `the build of ${name} for that system could not be fetched: ${cause.message}`,
                never: false,
                ...(wait ? { next: (yield* Clock.currentTimeMillis) + Duration.toMillis(wait) } : {}),
              }
          failures.set(platform, { tries, error })
          return yield* Effect.fail(error)
        }),
      ),
    )
  })

  return {
    // One at a time: two machines of one system share a download.
    get: (system) =>
      lock
        .withPermits(1)(get(system))
        .pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.provideService(AppProcess.Service, appProcess)),
  } satisfies MachineBuilds.Interface
})

const never = (reason: string): MachineBuilds.Unavailable => ({ reason, never: true })
const unavailable = (cause: object): cause is MachineBuilds.Unavailable => "never" in cause

const digest = (file: string) =>
  Effect.tryPromise({
    try: async () => {
      const hasher = new Bun.CryptoHasher("sha256")
      for await (const chunk of Bun.file(file).stream()) hasher.update(chunk)
      return hasher.digest("hex")
    },
    catch: (cause) => new UpgradeError({ reason: `could not read ${file}: ${String(cause)}` }),
  })

export * as ReleaseMachineBuilds from "./machine-builds"
