import { Service, type Endpoint, type EnsureOptions } from "@opencode/client/effect/service"
import { ClientError, isUnauthorizedError, OpenCode } from "@opencode/client/promise"
import { OPENCODE_VERSION } from "../version"
import { Global } from "@opencode/util/global"
import { Effect, Fiber, FileSystem, Option, Redacted } from "effect"
import { Server, Standalone } from "../commands/commands"
import { Env } from "../env"
import { Updater } from "../upgrade/updater"
import { ServiceConfig } from "./service-config"
import { start } from "./standalone"
import { errorMessage } from "../util/error"
import { databasePath } from "../database-path"
import { ReleaseLayout } from "../upgrade/layout"
import { UpgradeError } from "../upgrade/release"
import { ReleaseSwitch } from "../upgrade/switch"

export type Args = {
  readonly server?: string
  readonly standalone?: boolean
  readonly mismatch?: "replace" | "ignore" | "error"
  /** Start the background service when none is running. When false, use a standalone server instead. */
  readonly autostart?: boolean
  readonly onStart?: EnsureOptions["onStart"]
  readonly onWait?: EnsureOptions["onWait"]
}

export type Resolved = {
  readonly endpoint: Endpoint
  readonly service?: Effect.Success<ReturnType<typeof managedService>>
  /** The computer an explicit server says it runs on; undefined for one found or started here. */
  readonly hostname?: string
  /** A private server started for this command alone. */
  readonly standalone?: boolean
}

export const resolve = Effect.fn("cli.server-connection.resolve")(function* (args: Args = {}) {
  const serverFlag = yield* Effect.serviceOption(Server).pipe(Effect.map(Option.flatten))
  const standaloneFlag = yield* Effect.serviceOption(Standalone)
  const server = args.server ?? Option.getOrUndefined(serverFlag)
  const standalone = args.standalone ?? Option.getOrElse(standaloneFlag, () => false)
  if (server !== undefined && standalone)
    return yield* Effect.fail(new Error("--server and --standalone cannot be combined"))
  if (server !== undefined) {
    const password = yield* Env.password
    // Any server: openforge's take openforge and opencode, older ones (0.0.3 and before) and upstream's only opencode.
    const endpoint = {
      url: server,
      auth: password ? { type: "basic" as const, username: "opencode", password: Redacted.value(password) } : undefined,
    } satisfies Endpoint
    const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
    const health = yield* Effect.tryPromise({
      try: () => client.server.info({ signal: AbortSignal.timeout(5_000) }),
      catch: (cause) => connectError(endpoint, cause),
    })
    if (health.version !== OPENCODE_VERSION)
      process.stderr.write(
        `Warning: Server at ${endpoint.url} has version ${health.version}; this client is ${OPENCODE_VERSION}. Continuing anyway.\n`,
      )
    return { endpoint, hostname: health.hostname } satisfies Resolved
  }
  if (standalone || (yield* ServiceConfig.read()).disabled === true) {
    return { endpoint: yield* start(), standalone: true } satisfies Resolved
  }

  const mismatch = args.mismatch ?? "ignore"
  const options = yield* ServiceConfig.options({ checkVersion: mismatch !== "ignore" })
  // A release switch stops the service and starts the next one. A client that started one of its own meanwhile would
  // start the release it runs, the old one, so until the switch is done it only looks for the service the switch
  // starts. Every command of the CLI has the updater (see cli.ts); a caller without it does not wait.
  const updater = yield* Effect.serviceOption(Updater.Service)
  const switched = Option.match(updater, { onNone: () => Effect.void, onSome: (updater) => updater.switched() })
  const switching = yield* Option.match(updater, {
    onNone: () => Effect.succeed(false),
    onSome: (updater) => updater.switching(),
  })
  if (args.autostart === false) {
    const endpoint = yield* Service.discover({ ...options, version: undefined })
    if (!endpoint) return { endpoint: yield* start(), standalone: true } satisfies Resolved
    return { endpoint, service: yield* managedService(options, switched) } satisfies Resolved
  }
  return {
    // One that starts during a switch does the same, rather than replace the service the switch started because it
    // runs another version.
    endpoint: switching
      ? yield* duringSwitch({ ...options, version: undefined, onStart: args.onStart, onWait: args.onWait }, switched)
      : yield* resolveManaged({ ...options, onStart: args.onStart, onWait: args.onWait }, mismatch),
    service: yield* managedService(options, switched),
  } satisfies Resolved
})

const managedService = Effect.fnUntraced(function* (options: EnsureOptions, switched: Effect.Effect<void>) {
  const context = yield* Effect.context<FileSystem.FileSystem | Global.Service>()
  // This client may outlive a change of the service's settings, so a service it starts later gets those of then.
  const current = ServiceConfig.options().pipe(
    Effect.map((now) => ({ ...options, env: now.env, version: undefined })),
    Effect.orElseSucceed(() => ({ ...options, version: undefined })),
    Effect.provide(context),
  )
  return {
    options: current,
    reconnect: () =>
      current.pipe(
        Effect.flatMap((options) => duringSwitch(options, switched)),
        Effect.provide(context),
      ),
    restart: () =>
      Effect.gen(function* () {
        yield* switched
        // Before the stop: the service that runs would have no successor.
        const left = yield* leftBehind()
        if (left) return yield* new UpgradeError({ reason: left })
        yield* Service.stop({ file: options.file, pty: "handoff" })
        yield* Service.ensure(yield* current)
      }).pipe(Effect.provide(context)),
  }
})

/**
 * Connects while a release switch may run, to a service of any version. The service a switch starts is taken as soon
 * as it is registered, while it is still paused, so that the writes a client resends reach it the moment it resumes.
 * The wait for the switch's lock cannot be interrupted, so it runs on its own and ends with the switch.
 */
const duringSwitch = (options: EnsureOptions, switched: Effect.Effect<void>) =>
  Effect.gen(function* () {
    const switching = yield* Effect.forkDetach(switched)
    const found = yield* Effect.raceFirst(
      Service.discovered(options).pipe(Effect.map(Option.some)),
      Fiber.join(switching).pipe(Effect.as(Option.none<Endpoint>())),
    )
    if (Option.isSome(found)) return found.value
    return yield* ensure(options)
  })

/**
 * Finds a service, or starts one. A client of a release that was left starts none, as its service would refuse to run:
 * it says how to go on instead, and finds the service the person then starts, whichever release that is.
 */
const ensure = Effect.fnUntraced(function* (options: EnsureOptions) {
  const left = yield* leftBehind()
  if (left === undefined) return yield* Service.ensure(options)
  const running = yield* Service.discover({ ...options, version: undefined })
  if (running === undefined) return yield* new UpgradeError({ reason: left })
  return running
})

const leftBehind = Effect.fnUntraced(function* () {
  const global = yield* Global.Service
  return yield* ReleaseSwitch.left(
    { layout: ReleaseLayout.at(global.data), database: databasePath(global.data) },
    OPENCODE_VERSION,
  )
})

export const shutdownPersistentPty = Effect.fn("cli.server-connection.shutdown-persistent-pty")(function* (
  options: EnsureOptions,
) {
  const endpoint = yield* Service.discover({ ...options, version: undefined })
  if (!endpoint) return
  const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
  yield* Effect.tryPromise(() => client.experimental.persistentPty.shutdown())
})

const resolveManaged = Effect.fnUntraced(function* (options: EnsureOptions, mismatch: NonNullable<Args["mismatch"]>) {
  if (mismatch === "replace") return yield* ensure(options)
  if (mismatch === "ignore") return yield* ensure({ ...options, version: undefined })

  const compatible = yield* Service.discover(options)
  if (compatible !== undefined) return compatible
  const existing = yield* Service.discover({ ...options, version: undefined })
  if (existing !== undefined)
    return yield* Effect.fail(new Error("Background server version does not match this client"))
  return yield* ensure(options)
})

function connectError(endpoint: Endpoint, cause: unknown) {
  if (isUnauthorizedError(cause)) {
    return new Error(
      endpoint.auth === undefined
        ? `Server at ${endpoint.url} requires a password; set OPENCODE_PASSWORD`
        : `Server at ${endpoint.url} rejected the password`,
      { cause },
    )
  }
  if (cause instanceof ClientError && cause.reason === "Transport")
    return new Error(`Could not reach server at ${endpoint.url}: ${errorMessage(cause.cause ?? cause)}`, { cause })
  return new Error(
    `Server at ${endpoint.url} did not provide a compatible V2 health response: ${errorMessage(cause)}`,
    { cause },
  )
}

export * as ServerConnection from "./server-connection"
