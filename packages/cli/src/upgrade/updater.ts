// openforge's self-upgrade: one install method (GitHub releases, see ./release.ts), checked once at startup and
// on `/update` or `openforge upgrade`. With automatic updates on, the background service also checks every 15 minutes,
// or, where none runs, another long-running openforge (./auto-update.ts).

import { headers, type Endpoint } from "@opencode/client/effect/service"
import { OpenCode, type UpgradeOutcome, type UpgradeState } from "@opencode/client/promise"
import { RunnerPaths } from "@opencode/runner/paths"
import { Product } from "@opencode/schema/product"
import { EffectFlock } from "@opencode/util/effect-flock"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { Context, Duration, Effect, FileSystem, Layer, Option, Semaphore } from "effect"
import { parse, type ParseError } from "jsonc-parser"
import path from "node:path"
import { databasePath } from "../database-path"
import { ServiceConfig } from "../services/service-config"
import { OPENCODE_LOCAL, OPENCODE_VERSION } from "../version"
import { ReleaseDatabase } from "./database"
import { ReleaseLayout } from "./layout"
import { Release, UpgradeError } from "./release"
import { ReleaseSwitch } from "./switch"
import { SwitchLock } from "./switch-lock"
import { ReleaseVersion } from "./version"

export type Policy = "disable" | "notify" | "auto"

// Several processes may install the same release at once; one downloads, the others wait and find it installed.
const installLock = { key: "openforge-release-install", timeout: Duration.minutes(15) }
// Whose turn it is to look for a release where no service runs; `file` in the lock folder is as old as the last look.
const lookLock = { key: "openforge-release-look", file: "release-looked-for" }

export type UpgradeInput = {
  /** A version to switch to, kept or downloaded; the latest release when omitted. */
  readonly target?: string
  /** Use the database copy made when `target` was left instead of the current database. */
  readonly restoreDatabase?: boolean
  readonly notify?: (state: UpgradeState) => void
  /**
   * Started by an automatic update (spec auto-update): the upgrade log says so, a service that didn't run stays stopped,
   * and any failure marks `target` as bad, so that it is not tried again on its own.
   */
  readonly automatic?: boolean
}

export interface Interface {
  /** The release `current` points at, when this openforge runs from the install layout. */
  readonly current: () => Effect.Effect<string | undefined>
  /**
   * Once at startup: tells about a newer release (`notify`). Never fails. With `auto` it does nothing: the background
   * service checks and switches by itself (spec auto-update).
   */
  readonly startup: (notify: (state: UpgradeState) => void) => Effect.Effect<void>
  /** The global config's `update`: the last of config.json, opencode.json and opencode.jsonc that sets it. */
  readonly policy: () => Effect.Effect<Policy>
  /** Why this openforge can't check for releases and upgrade itself; undefined when it can. */
  readonly unavailable: () => Effect.Effect<string | undefined>
  /** The latest release when it is newer than the one in use and did not fail before; one request for release.json. */
  readonly newer: () => Effect.Effect<string | undefined, UpgradeError>
  /**
   * Takes the turn to look for a release: whether no process of this install took it within `every`. With several of
   * them, one looks and the others take over once it is gone.
   */
  readonly turn: (every: Duration.Duration) => Effect.Effect<boolean>
  /** Installs a release and switches to it while chats run, whatever the policy. */
  readonly upgrade: (input?: UpgradeInput) => Effect.Effect<UpgradeOutcome, UpgradeError>
  /** Returns once no process is switching releases, so the service in use is the one the switch left. */
  readonly switched: () => Effect.Effect<void>
  /** Whether a process is switching releases now. */
  readonly switching: () => Effect.Effect<boolean>
  /**
   * The release another process switched the service at `endpoint` to: once no switch runs, the version that service
   * reports, when `current` names it and this process runs another. A TUI restarts on it.
   */
  readonly switchedTo: (endpoint: Endpoint) => Effect.Effect<string | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/cli/Updater") {}

export type Options = {
  readonly data: string
  /** The releases' tool runner folders; a release whose runner still runs is never removed. */
  readonly runners?: string
  readonly config: string
  readonly log: string
  readonly version: string
  readonly local: boolean
  readonly disabled: boolean
  /** Real path of the running binary. */
  readonly executable: string
  readonly platform: Release.Platform | undefined
  readonly base: string
  readonly database: string
  readonly service: Effect.Effect<ReleaseSwitch.Target["service"], UpgradeError>
  /**
   * Whether the background service is turned off (`openforge service set disabled true`). Each TUI then runs its own
   * server on the database, which a switch can't pause, and a switch would start a service beside them.
   */
  readonly serviceDisabled: Effect.Effect<boolean>
  /** How long a started service gets to answer; 10 s unless a test shortens it. */
  readonly timeout?: Duration.Duration
  /** How long the running service gets to pause; 2 minutes unless a test shortens it. */
  readonly pause?: Duration.Duration
}

export const make = Effect.fn("upgrade.updater.make")(function* (options: Options) {
  const fs = yield* FileSystem.FileSystem
  const flock = yield* EffectFlock.Service
  const context = yield* Effect.context<FileSystem.FileSystem | AppProcess.Service | EffectFlock.Service>()
  const layout = ReleaseLayout.at(options.data, options.runners)
  const running = yield* Semaphore.make(1)

  const readPolicy = Effect.fnUntraced(function* () {
    const values = yield* Effect.forEach(["config.json", "opencode.json", "opencode.jsonc"], (name) =>
      fs.readFileString(path.join(options.config, name)).pipe(
        Effect.map(decodePolicy),
        Effect.orElseSucceed(() => undefined),
      ),
    )
    return values.findLast((value) => value !== undefined) ?? "notify"
  })

  // The release this process may switch from, or why it cannot upgrade itself.
  const inspect = Effect.fnUntraced(function* () {
    if (options.local)
      return {
        type: "unavailable" as const,
        message: `This ${Product.name} runs from a source checkout. Install a release to upgrade it.`,
      }
    if (!options.platform)
      return {
        type: "unavailable" as const,
        message: `${Product.name} releases are built for ${Release.platforms.join(" and ")} only.`,
      }
    const own = yield* fs.realPath(ReleaseLayout.binary(layout, options.version)).pipe(Effect.option)
    const from = yield* ReleaseLayout.current(layout)
    if (Option.isNone(own) || own.value !== options.executable || !from)
      return {
        type: "unavailable" as const,
        message: `${Product.name} upgrades itself only when installed with install.sh into ${layout.releases}; this one runs from ${options.executable}.`,
      }
    if (yield* options.serviceDisabled)
      return {
        type: "unavailable" as const,
        message: `The background service is turned off, so every ${Product.name} runs its own server on the database and none can be switched. Turn it on with "${Product.binary} service unset disabled" to upgrade.`,
      }
    return { type: "installed" as const, from, platform: options.platform }
  })

  const target = Effect.fnUntraced(function* () {
    return {
      layout,
      database: options.database,
      service: yield* options.service,
      log: path.join(options.log, "upgrade.log"),
      timeout: options.timeout,
      pause: options.pause,
    } satisfies ReleaseSwitch.Target
  })

  // An automatic update that failed is not tried again on its own (spec auto-update), whatever step failed.
  const markAutomatic = (version: string | undefined, message: string) => {
    const to = version === undefined ? undefined : ReleaseVersion.normalize(version)
    if (to === undefined) return Effect.void
    return Effect.gen(function* () {
      // A rolled back switch marked it already, before the old release started again.
      if ((yield* ReleaseLayout.bad(layout))[to]?.automatic) return
      yield* ReleaseLayout.markBad(layout, to, {
        reason: message.replace(/^upgrade to \S+ failed: /, "").replace(/; still on \S+\. Log: .*$/s, ""),
        log: path.join(options.log, "upgrade.log"),
        automatic: true,
      })
    }).pipe(Effect.ignore)
  }

  const install = Effect.fnUntraced(function* (manifest: Release.Manifest, platform: Release.Platform) {
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* flock
          .acquire(installLock.key, layout.locks, { timeoutMs: Duration.toMillis(installLock.timeout) })
          .pipe(
            Effect.mapError(
              () => new UpgradeError({ reason: `another ${Product.name} process is still installing a release` }),
            ),
          )
        yield* ReleaseLayout.install({ layout, base: options.base, manifest, platform })
        const from = yield* ReleaseLayout.current(layout)
        yield* ReleaseLayout.prune(layout, [manifest.version, ...(from ? [from] : [])])
      }),
    )
  })

  // Which database the target release starts with: undefined keeps the current one.
  const database = Effect.fnUntraced(function* (
    switching: ReleaseSwitch.Target,
    input: { readonly from: string; readonly to: string; readonly restore: boolean },
  ) {
    const copy = ReleaseSwitch.copyOf(switching, input.to)
    const left = ReleaseSwitch.foldLeft(switching, input.to)
    if (input.restore) {
      yield* left
      if (yield* fs.exists(copy)) return copy
      return yield* new UpgradeError({
        reason: `there is no database copy from when ${Product.name} ${input.to} was left`,
      })
    }
    // A newer release migrates the database forward itself.
    if (!ReleaseVersion.newer(input.from, input.to)) return undefined
    const live = yield* ReleaseDatabase.migrations(switching.database)
    if (!live?.length) return undefined
    yield* left
    const known = yield* ReleaseDatabase.migrations(copy)
    if (!known)
      return yield* new UpgradeError({
        reason:
          `${Product.name} ${input.to} was never left on this machine, so there is no database copy that shows which ` +
          `database changes it knows; not switching, as it might not be able to read the current database`,
      })
    const unknown = live.filter((id) => !known.includes(id))
    if (unknown.length === 0) return undefined
    const at = (yield* ReleaseDatabase.madeAt(copy))?.toISOString() ?? "an unknown time"
    return yield* new UpgradeError({
      reason:
        `${Product.name} ${input.to} can't read the current database: newer releases changed its structure ` +
        `(${unknown.join(", ")}). The copy made when ${Product.name} ${input.to} was left, at ${at}, can be used ` +
        `instead, but it lacks everything stored since then: chats, messages and settings saved after ${at}. ` +
        `To switch with that copy: ${Product.binary} upgrade ${input.to} --restore-database`,
    })
  })

  const upgrade = Effect.fn("upgrade.updater.upgrade")(function* (input: UpgradeInput = {}) {
    const notify = input.notify ?? (() => {})
    const status = yield* inspect()
    if (status.type === "unavailable") return status
    const from = status.from
    const requested =
      input.target === undefined
        ? undefined
        : (ReleaseVersion.normalize(input.target) ??
          (yield* new UpgradeError({ reason: `not a version: ${input.target}` })))
    const kept = requested !== undefined && (yield* ReleaseLayout.installed(layout)).includes(requested)
    const manifest = kept ? undefined : yield* Release.manifest(options.base, requested ?? "latest")
    const to = requested ?? manifest?.version ?? from
    if (to === from || (requested === undefined && !ReleaseVersion.newer(to, from)))
      return { type: "current" as const, version: from }
    const bad = requested === undefined ? (yield* ReleaseLayout.bad(layout))[to] : undefined
    if (bad)
      return yield* new UpgradeError({
        reason: `${Product.name} ${to} failed to start before and was rolled back (${bad.reason}; log: ${bad.log}); run "${Product.binary} upgrade ${to}" to try it again`,
      })
    const switching = yield* target()
    if (input.automatic) yield* ReleaseSwitch.note(switching, { from, to }, "automatic update")
    const restore = yield* database(switching, { from, to, restore: input.restoreDatabase ?? false })
    // Every step from here on is in the upgrade log; a failed one leaves `from` in use.
    const failed = (reason: string) =>
      new UpgradeError({
        reason: `upgrade to ${to} failed: ${reason}; still on ${from}. Log: ${switching.log}`,
      })
    if (manifest) {
      notify({ type: "installing", version: to })
      yield* install(manifest, status.platform).pipe(
        Effect.tapError((error) => ReleaseSwitch.note(switching, { from, to }, `failed to install: ${error.message}`)),
        Effect.mapError((error) => failed(error.message)),
      )
    }
    // Switches at once; a pause that gave up, or a service that cannot pause, makes it try again later.
    const result = yield* Effect.gen(function* () {
      notify({ type: "switching", version: to })
      const outcome = yield* ReleaseSwitch.run(switching, {
        from,
        to,
        restore,
        automatic: input.automatic,
        onWaiting: (waiting) => notify({ type: "switching", version: to, waiting }),
      })
      if (outcome.type !== "busy") return outcome
      notify({ type: "waiting", version: to, expired: outcome.expired })
      yield* outcome.expired
        ? ReleaseSwitch.finished(switching, outcome.expired.waiting)
        : ReleaseSwitch.idle(switching)
      return outcome
    }).pipe(
      Effect.repeat({ until: (result) => result.type !== "busy" }),
      Effect.mapError((error) => failed(error.message)),
    )
    if (result.type === "stopped")
      return yield* new UpgradeError({
        reason: `upgrade to ${to} failed: ${result.reason}. No service runs now. ${result.next}. Log: ${switching.log}`,
      })
    if (result.type === "rolled-back")
      return yield* failed(
        result.restored ? result.reason : `${result.reason} (${Product.name} ${from} did not start again either)`,
      )
    if (input.automatic) yield* ReleaseSwitch.note(switching, { from, to }, "switched automatically")
    notify({ type: "switched", version: to })
    return { type: "switched" as const, from, to }
  })

  const unavailable = Effect.fnUntraced(function* () {
    if (options.disabled)
      return `OPENCODE_DISABLE_AUTOUPDATE is set in the background service's environment. Remove it with "${Product.binary} service unset env OPENCODE_DISABLE_AUTOUPDATE", or where the service is started directly.`
    const status = yield* inspect()
    return status.type === "unavailable" ? status.message : undefined
  })

  const newer = Effect.fnUntraced(function* () {
    const status = yield* inspect()
    if (status.type === "unavailable") {
      yield* Effect.logInfo("upgrade check skipped", { reason: status.message })
      return undefined
    }
    const latest = yield* Release.manifest(options.base, "latest")
    if (!ReleaseVersion.newer(latest.version, status.from)) return undefined
    if ((yield* ReleaseLayout.bad(layout))[latest.version]) {
      yield* Effect.logInfo("upgrade check skipped a release that failed before", { version: latest.version })
      return undefined
    }
    yield* Effect.logInfo("openforge release available", { current: status.from, latest: latest.version })
    return latest.version
  })

  const turn = Effect.fnUntraced(function* (every: Duration.Duration) {
    const file = path.join(layout.locks, lookLock.file)
    return yield* Effect.scoped(
      Effect.gen(function* () {
        yield* flock.acquire(lookLock.key, layout.locks)
        const looked = yield* fs.stat(file).pipe(
          Effect.map((info) => Option.getOrUndefined(info.mtime)?.getTime()),
          Effect.orElseSucceed(() => undefined),
        )
        const ago = looked === undefined ? undefined : Date.now() - looked
        // A look in the future is a clock that was set back.
        if (ago !== undefined && ago >= 0 && ago < Duration.toMillis(every)) return false
        yield* fs.writeFileString(file, "")
        return true
      }),
    ).pipe(Effect.orElseSucceed(() => false))
  })

  const startup = (notify: (state: UpgradeState) => void) =>
    Effect.gen(function* () {
      if (options.local || options.disabled) return
      // `auto` is the background service's to act on (spec auto-update); this TUI restarts once it switched.
      if ((yield* readPolicy()) !== "notify") return
      const version = yield* newer()
      if (version) notify({ type: "available", version })
    }).pipe(
      Effect.catch((error) => Effect.logWarning("upgrade check failed", { error })),
      Effect.withSpan("upgrade.updater.startup"),
    )

  return Service.of({
    current: () =>
      ReleaseLayout.current(layout).pipe(
        Effect.orElseSucceed(() => undefined),
        Effect.provide(context),
      ),
    startup: (notify) => running.withPermits(1)(startup(notify)).pipe(Effect.provide(context)),
    policy: () => readPolicy().pipe(Effect.provide(context)),
    unavailable: () => unavailable().pipe(Effect.provide(context)),
    newer: () => newer().pipe(Effect.provide(context)),
    turn: (every) => turn(every).pipe(Effect.provide(context)),
    upgrade: (input) =>
      running
        .withPermits(1)(upgrade(input))
        .pipe(
          Effect.tapError((error) => Effect.sync(() => input?.notify?.({ type: "failed", message: error.message }))),
          Effect.tapError((error) => (input?.automatic ? markAutomatic(input.target, error.message) : Effect.void)),
          Effect.mapError((cause) =>
            cause instanceof UpgradeError ? cause : new UpgradeError({ reason: cause.message }),
          ),
          Effect.provide(context),
        ),
    switched: () => SwitchLock.wait(layout.locks).pipe(Effect.provide(context)),
    switching: () => SwitchLock.held(layout.locks).pipe(Effect.provide(context)),
    switchedTo: (endpoint) =>
      Effect.gen(function* () {
        // A switch may still roll back: the new service, paused until it passes its checks, may be stopped again and
        // `current` point back. Once no switch runs, the service at `endpoint` is the one the switch left, or gone.
        if (yield* SwitchLock.held(layout.locks)) yield* SwitchLock.wait(layout.locks)
        const info = yield* Effect.tryPromise((signal) =>
          OpenCode.make({ baseUrl: endpoint.url, headers: headers(endpoint) }).server.info({ signal }),
        ).pipe(Effect.option)
        if (Option.isNone(info) || info.value.version === options.version) return undefined
        if ((yield* ReleaseLayout.current(layout).pipe(Effect.orElseSucceed(() => undefined))) !== info.value.version)
          return undefined
        return info.value.version
      }).pipe(Effect.provide(context)),
  })
})

export function decodePolicy(text: string): Policy | undefined {
  // The CLI only projects this host-level preference instead of initializing
  // the location-scoped server configuration graph.
  const errors: ParseError[] = []
  const input: unknown = parse(text, errors, { allowTrailingComma: true })
  if (errors.length || typeof input !== "object" || input === null) return
  if ("update" in input) {
    const value = input.update
    if (value === "disable" || value === "notify" || value === "auto") return value
    return
  }
  if (!("autoupdate" in input)) return
  if (input.autoupdate === false) return "disable"
  if (input.autoupdate === "notify") return "notify"
  if (input.autoupdate === true) return "auto"
}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const global = yield* Global.Service
    const context = yield* Effect.context<FileSystem.FileSystem | Global.Service>()
    return yield* make({
      data: global.data,
      runners: RunnerPaths.root(global.state),
      config: global.config,
      log: global.log,
      version: OPENCODE_VERSION,
      local: OPENCODE_LOCAL,
      disabled: ["1", "true"].includes(process.env.OPENCODE_DISABLE_AUTOUPDATE?.toLowerCase() ?? ""),
      executable: yield* fs.realPath(process.execPath).pipe(Effect.orElseSucceed(() => process.execPath)),
      platform: Release.platform(),
      base: Release.base(),
      database: databasePath(global.data),
      service: ServiceConfig.options().pipe(
        Effect.map((options) => ({ file: options.file, env: options.env, pty: "handoff" as const })),
        Effect.mapError(
          (cause) => new UpgradeError({ reason: `could not read the service configuration: ${cause.message}` }),
        ),
        Effect.provide(context),
      ),
      serviceDisabled: ServiceConfig.read().pipe(
        Effect.map((config) => config.disabled === true),
        Effect.orElseSucceed(() => false),
        Effect.provide(context),
      ),
    })
  }),
)

export * as Updater from "./updater"
