import { Effect, FileSystem, Option, Schedule, Schema } from "effect"
import type { DiscoverOptions, EnsureOptions, StopOptions } from "../service.js"
import { contenderPool, spawnServiceContender } from "../service-contender.js"
import { defaultEnsureTiming, ensureTiming, withChanges, type EnsureTiming } from "../service-timing.js"
import { matchesVersion } from "../service-version.js"
import { PtyHandoff } from "../pty-handoff.js"
import { ServiceEnvironment } from "../service-environment.js"
import { ServiceProcess } from "../service-process.js"
import { ServiceRecord } from "../service-record.js"
import { unregister } from "../service-unregister.js"
import {
  decide,
  fallback,
  headers,
  probeResult,
  same,
  unanswered,
  unresponsive,
  type Unanswered,
} from "../service-probe.js"

export * from "../service.js"
export type { ServiceContender } from "../service-contender.js"
export { headers }
/** Contents of the local service registration file. */
export type Info = typeof Info.Type

// Find, start, and stop the local opencode background service.
//
// The service daemon advertises itself through a registration file in the
// user's state directory: url, pid, version, and the private password, with
// 0600 permissions. That file is the complete discovery contract — reading it
// is all a client needs to connect. The daemon's own configuration (port,
// persisted password) is CLI-owned and never read here.

const notStarted = "Timed out waiting for the background service to start"

// Read-only lookup: registration file plus health check and version gate.
// Never spawns; escalation to ensure() is the caller's policy.
/** Discover a healthy, compatible local service without starting one. */
export const discover = Effect.fn("service.discover")(function* (options: DiscoverOptions = {}) {
  const found = (yield* registered(options.file)).service
  if (found?.state !== "ready") return undefined
  if (!found.compatible) return undefined
  if (!matchesVersion(found.version, options)) return undefined
  return found.endpoint
})

/**
 * What can be told of the registered service: `none` without one, or once its process has ended; `silent` while that runs
 * but gives no answer, its main thread held up or the service not ready yet. `discover` doesn't tell these two apart, so
 * it is no way to know that nothing runs.
 */
export const look = Effect.fn("service.look")(function* (options: DiscoverOptions = {}) {
  const found = yield* registered(options.file)
  if (found.info === undefined) return { type: "none" as const }
  if (found.service === undefined || found.service.state === "waiting")
    return (yield* Effect.promise(() => ServiceProcess.lives(options.file ?? fallback(), found.info)))
      ? { type: "silent" as const }
      : { type: "none" as const }
  if (found.service.state !== "ready" || !found.service.compatible) return { type: "none" as const }
  if (!matchesVersion(found.service.version, options)) return { type: "none" as const }
  return { type: "found" as const, endpoint: found.service.endpoint }
})

/** Wait until `discover` finds a service, without starting one: for a caller that knows another process starts it. */
export const discovered = Effect.fn("service.discovered")(function* (options: DiscoverOptions = {}) {
  const timing = ensureTiming(options)
  const found = yield* discover(options).pipe(
    Effect.map(Option.fromNullishOr),
    Effect.repeat({
      until: Option.isSome,
      schedule: Schedule.spaced(timing.pollInterval).pipe(Schedule.upTo({ duration: timing.promiseTimeout })),
    }),
  )
  if (Option.isNone(found)) return yield* Effect.fail(new Error(notStarted))
  return found.value
})

/** Recognize an authenticated compatible service bound to an expected URL, including while it starts or fails. */
export const incumbent = Effect.fn("service.incumbent")(function* (
  options: DiscoverOptions & { readonly url: string },
) {
  const info = yield* read(options.file)
  if (info === undefined) return undefined
  const found = (yield* Effect.promise(() => probeResult({ ...info, url: options.url }))).service
  if (!found?.compatible) return undefined
  if (!matchesVersion(found.version, options)) return undefined
  return { endpoint: found.endpoint, state: found.state }
})

// Idempotent ensure-running: reuses a healthy compatible server, replaces a
// version-mismatched one, and otherwise spawns small contenders until a server
// becomes discoverable. A contender is never killed merely for slow startup.
/** Ensure a healthy, compatible local service is running. */
export const ensure = Effect.fn("service.ensure")(function* (options: EnsureOptions = {}) {
  const timing = ensureTiming(options)
  const pool = contenderPool(timing)
  let timeouts: Unanswered | undefined
  let announced = false
  // Why a contender starts, for the service record: the service it replaces, else whether one was registered.
  let replaced: string | undefined
  const announce = (reason: "missing" | "version-mismatch", previousVersion?: string) =>
    Effect.sync(() => {
      if (announced) return
      announced = true
      options.onStart?.(reason, previousVersion)
    })
  const spawnContender = (why: string) =>
    launch({
      file: options.file,
      command: options.command ?? ["openforge", "serve", "--service"],
      env: { ...options.env, [ServiceRecord.reason]: `${why}; started by ${ServiceRecord.caller()}` },
    })
  const found = yield* Effect.gen(function* () {
    const registration = yield* registered(options.file, timing.requestTimeout)
    const info = registration.info
    const service = registration.service
    if (registration.timedOut && info !== undefined) {
      const check = unanswered(timeouts, info, registration.registeredAt, timing)
      timeouts = check.state
      if (!check.stop) {
        if (check.state.count === 1 && check.waiting > 0) {
          yield* Effect.logInfo("Background service is starting and does not answer yet; waiting for it", {
            pid: info.pid,
          })
          options.onWait?.(info.pid, check.waiting)
        }
        return Option.none()
      }
      yield* announce("missing")
      yield* Effect.logWarning("Background service is unresponsive; recovery cannot preserve persistent terminals")
      yield* Effect.tryPromise(() => PtyHandoff.clear(options.file ?? fallback()))
      yield* terminate(info, options, timing, unresponsive(check))
      replaced = `replaces ${info.pid}, which did not answer`
      pool.evict(info.pid)
      pool.recruitNow()
      timeouts = undefined
    } else timeouts = undefined
    if (service !== undefined) {
      pool.serviceAnswered()
      const decision = decide(service, options)
      if (decision._tag === "fail") return yield* Effect.fail(decision.error)
      if (decision._tag === "reuse") {
        ServiceEnvironment.forget(options.file ?? fallback())
        yield* Effect.tryPromise(() => PtyHandoff.complete(options.file ?? fallback(), service.info))
        return Option.some(service)
      }
      if (decision._tag === "replace") {
        yield* announce("version-mismatch", service.version)
        if (service.state !== "ready")
          yield* Effect.logWarning("Background service is not ready; replacement cannot preserve persistent terminals")
        yield* stop({ file: options.file, pty: decision.pty, reason: `another release (${service.version})` }).pipe(
          Effect.catch((error) =>
            error instanceof ServiceProcess.NotTheServiceError ? Effect.fail(error) : Effect.void,
          ),
        )
        replaced = `replaces ${service.info.pid} (${service.version}), another release`
        pool.evict(service.info.pid)
      }
      return Option.none()
    }

    const failed = pool.reap()
    if (failed !== undefined) return yield* Effect.fail(failed)
    if (pool.shouldRecruit(info !== undefined)) {
      yield* announce("missing")
      pool.add(
        yield* spawnContender(
          replaced ?? (info === undefined ? "none registered" : `the registered service ${info.pid} did not answer`),
        ),
      )
    }
    return Option.none()
  }).pipe(
    Effect.repeat({
      until: Option.isSome,
      // Probes run sequentially, so a slow probe stretches each iteration; bound the loop by wall clock
      // like the Promise variant rather than by attempt count.
      schedule: Schedule.spaced(timing.pollInterval).pipe(Schedule.upTo({ duration: timing.promiseTimeout })),
    }),
    Effect.ensuring(Effect.sync(() => pool.releaseAll())),
  )
  if (Option.isNone(found)) return yield* Effect.fail(pool.failure() ?? new Error(notStarted))
  return found.value.endpoint
})

/**
 * Start a service process outside this one, adopting the persistent terminals the last stop handed off. The caller
 * waits for it to register; `release` stops collecting its stderr once it no longer needs that.
 */
export const launch = Effect.fn("service.launch")(function* (options: {
  readonly file?: string
  readonly command: ReadonlyArray<string>
  readonly env?: Readonly<Record<string, string>>
}) {
  const [command, ...args] = options.command
  if (command === undefined) return yield* Effect.fail(new Error("Missing service command"))
  const env = yield* Effect.tryPromise(() => PtyHandoff.environment(options.file ?? fallback(), options.env))
  return yield* Effect.try({
    try: () => spawnServiceContender(command, args, ServiceEnvironment.variables(options.file ?? fallback(), env)),
    catch: (cause) => new Error("Failed to start server", { cause }),
  })
})

/** Stop the registered local service. */
export const stop = Effect.fn("service.stop")(function* (options: StopOptions = {}) {
  const info = yield* read(options.file)
  const timing = ensureTiming(options)
  if (info !== undefined) yield* claim(options.file ?? fallback(), info, timing)
  const replacing = options.pty === "handoff" && info !== undefined
  const environment = Effect.promise(async () =>
    replacing
      ? ServiceEnvironment.keep(options.file ?? fallback(), info, timing.handoffTimeout)
      : ServiceEnvironment.forget(options.file ?? fallback()),
  )
  // Terminal handoff is best-effort; it must never keep the old service running.
  const terminals = Effect.tryPromise(() =>
    replacing
      ? PtyHandoff.prepare(options.file ?? fallback(), info, timing.handoffTimeout, defaultEnsureTiming.requestTimeout)
      : PtyHandoff.clear(options.file ?? fallback()),
  ).pipe(Effect.catch((cause) => Effect.logWarning("Failed to prepare persistent terminals for replacement", cause)))
  yield* Effect.all([terminals, environment], { concurrency: 2 })
  if (info !== undefined) yield* terminate(info, options, timing, options.reason ?? "asked to stop")
})

/**
 * Ask the registered service to hand its persistent terminals on to the next service it is replaced by, without
 * stopping it. Best-effort, as in `stop`: a service that does not answer within `timeout` ms shuts them down.
 */
export const handoff = Effect.fn("service.handoff")(function* (options: {
  readonly file?: string
  readonly timeout: number
}) {
  const info = yield* read(options.file)
  if (info === undefined) return
  yield* Effect.tryPromise(() => PtyHandoff.prepare(options.file ?? fallback(), info, options.timeout)).pipe(
    Effect.catch((cause) => Effect.logWarning("Failed to prepare persistent terminals for replacement", cause)),
  )
})

/** Schema for the local service registration file. */
export const Info = Schema.Struct({
  id: Schema.optional(Schema.String),
  version: Schema.optional(Schema.String),
  url: Schema.String,
  pid: Schema.Int.check(Schema.isGreaterThan(0)),
  started: Schema.optional(Schema.String),
  password: Schema.optional(Schema.String),
})

const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(Info))
// A missing or corrupt file means no valid info; callers treat both
// the same (the registering server self-evicts, clients rediscover).
const read = Effect.fnUntraced(function* (file?: string) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(file ?? fallback()).pipe(Effect.option)
  if (Option.isNone(text)) return undefined
  return yield* decode(text.value).pipe(Effect.option, Effect.map(Option.getOrUndefined))
})

const registered = Effect.fnUntraced(function* (file?: string, timeout?: number) {
  const info = yield* read(file)
  if (info === undefined) return { info: undefined, service: undefined, timedOut: false }
  // The service writes its registration once, when it starts listening: its time is the service's start.
  const fs = yield* FileSystem.FileSystem
  const registeredAt = yield* fs.stat(file ?? fallback()).pipe(
    Effect.map((stat) => Option.getOrUndefined(stat.mtime)?.getTime()),
    Effect.orElseSucceed(() => undefined),
  )
  return { info, registeredAt, ...(yield* Effect.promise(() => probeResult(info, timeout))) }
})

// 50ms cadence bounded by wall clock: stopTimeout after SIGTERM, killTimeout after SIGKILL.
const poll = (timing: EnsureTiming, limit: number) =>
  Schedule.spaced(timing.stopPollInterval).pipe(Schedule.upTo({ duration: limit }))

const signal = (pid: number, name: NodeJS.Signals) =>
  Effect.try({ try: () => process.kill(pid, name), catch: (cause) => cause }).pipe(Effect.ignore)

const stopped = Effect.fnUntraced(function* (pid: number) {
  const running = yield* Effect.try({ try: () => process.kill(pid, 0), catch: () => false }).pipe(
    Effect.orElseSucceed(() => false),
  )
  if (!running) return true
  return yield* Effect.fail(new Error(`Server process ${pid} is still running`))
})

const claim = (file: string, info: Info, timing: EnsureTiming) =>
  Effect.tryPromise({
    try: () => ServiceProcess.claim(file, info, timing.requestTimeout),
    catch: (cause) => (cause instanceof Error ? cause : new Error("Failed to look at the server process", { cause })),
  })

const terminate = Effect.fnUntraced(function* (
  info: Info,
  options: { readonly file?: string },
  timing: EnsureTiming,
  why: string,
) {
  const current = yield* read(options.file)
  if (current === undefined || !same(current, info)) return
  const registration = options.file ?? fallback()
  const claimed = yield* claim(registration, info, timing)
  ServiceRecord.write(registration, info.pid, "stopping", `${why}; SIGTERM from ${ServiceRecord.caller()}`)
  if (claimed === undefined) return yield* Effect.tryPromise(() => unregister(registration, info)).pipe(Effect.ignore)
  yield* signal(info.pid, "SIGTERM")
  const done = yield* stopped(info.pid).pipe(Effect.retry(poll(timing, timing.stopTimeout)), Effect.option)
  // The registration can disappear or change hands before this process exits. Only the PID we
  // signalled can tell us whether it has stopped, so escalate based on that process.
  // By then the PID can be another process's, and the service gone.
  const holder = Option.isSome(done) ? "gone" : yield* Effect.promise(() => ServiceProcess.holder(claimed))
  if (holder !== "gone") {
    if (holder === "service") {
      ServiceRecord.write(
        registration,
        info.pid,
        "killing",
        `still running ${timing.stopTimeout / 1000} s after SIGTERM; SIGKILL from ${ServiceRecord.caller()}`,
      )
      yield* signal(info.pid, "SIGKILL")
    }

    yield* stopped(info.pid).pipe(Effect.retry(poll(timing, timing.killTimeout)))
  }
  yield* Effect.tryPromise(() => unregister(registration, info)).pipe(Effect.ignore)
})

/** Effect-based local service lifecycle operations. */
export const Service = {
  discover,
  look,
  discovered,
  incumbent,
  ensure,
  launch,
  stop,
  handoff,
  headers,
  Info,
  withChanges,
}
