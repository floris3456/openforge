// Switching the release in use, one switch at a time across every openforge process, through a lock in the data
// folder:
//   0. Copy the database next to the release it leaves, while the service runs on: a copy takes as long as the database is
//      large, and no chat should wait for that.
//   1. Pause the running service (0.0.2 and later): it stops starting model calls and tools, and every chat rests at
//      a step boundary recorded in the database.
//   2. If that takes longer than 2 minutes the service opens again by itself, and the switch tries again once the work
//      it reported has finished.
//   3. Stop the service.
//   4. Add to the copy what the service wrote since: it then holds exactly what the service left, also after a power
//      cut. Point `current` at the new release and start it paused.
//   5. Check within 10 s that it answers with the new version, reads its database and reaches the tool runners.
//   6. Resume it: every chat continues where it rested.
//   7. Make the copy one file, which takes the disk several times longer than step 4.
// If anything fails after the stop it restores the copy, points `current` back, and starts and resumes the old
// release, so the chats continue there. When the copy can't be restored, nothing starts and `current` stays: the old
// release must not run on a database the new one has changed (see `left`), and the new one failed. A service from before 0.0.2 cannot pause; the switch then waits until no chat
// is running, as those releases did.
//
// An automatic update that finds no service leaves none: the new release's starts paused for the checks of step 5 and is
// stopped again instead of resumed. After a failure the old release isn't started either.

import { Service, type Endpoint, type ServiceContender } from "@opencode/client/effect/service"
import { ServiceEnvironment } from "@opencode/client/service-environment"
import { ServiceProcess } from "@opencode/client/service-process"
import { ServiceRecord } from "@opencode/client/service-record"
import {
  ClientError,
  describeWork,
  OpenCode,
  type ContinuityWork,
  type EventSubscribeInput,
  type OpenCodeClient,
  type OpenCodeEvent,
  type SwitchWork,
} from "@opencode/client/promise"
import { Product } from "@opencode/schema/product"
import { EffectFlock } from "@opencode/util/effect-flock"
import { Logging } from "@opencode/util/observability/logging"
import { Clock, Deferred, Duration, Effect, Exit, Fiber, FileSystem, Option, Schedule, Schema } from "effect"
import path from "node:path"
import { errorMessage } from "../util/error"
import { UpgradeError } from "./release"
import { ReleaseDatabase } from "./database"
import { ReleaseLayout } from "./layout"
import { ReleaseRemoval } from "./removal"
import { SwitchLock } from "./switch-lock"
import { ReleaseVersion } from "./version"
import { OPENCODE_VERSION } from "../version"

const checkTimeout = Duration.seconds(10)
const pauseTimeout = Duration.minutes(2)
// How long one question to the running service waits for its answer, and how soon the service is asked again.
const askTimeout = Duration.seconds(2)
const askDelay = Duration.millis(250)
// How long the pause waits for its event subscription to go live before it asks the service to pause anyway.
const subscribeTimeout = Duration.seconds(2)
// How often a starting service's registration is read until it reports the version, within the check's timeout.
const registrationInterval = Duration.millis(50)
// How long a started service that failed its check gets to hand the persistent terminals back before it is stopped.
const handoffTimeout = Duration.seconds(2)
// A started service that failed its check gets this long after SIGTERM, then this long after SIGKILL.
const killGrace = Duration.seconds(3)
const reapTimeout = Duration.seconds(2)
// How soon a wait for the running service's work listens again after its event stream failed.
const relistenDelay = Duration.seconds(1)
// The switch log is cut back to its last half megabyte once it passes one megabyte.
const logSize = { max: 1024 * 1024, keep: 512 * 1024 }

export type Target = {
  readonly layout: ReleaseLayout.Layout
  /** The live database file. */
  readonly database: string
  /**
   * The managed service: its registration file, the environment it is started with, and what happens to its
   * persistent terminals when the switch stops it: they are handed to the next service.
   */
  readonly service: { readonly file: string; readonly env?: Readonly<Record<string, string>>; readonly pty: "handoff" }
  /** Append-only log of switch attempts, named in failure messages. */
  readonly log: string
  /** How long a started service gets to answer with its version; 10 s unless a test shortens it. */
  readonly timeout?: Duration.Duration
  /** How long the running service gets to pause, and to answer at all; 2 minutes unless a test shortens it. */
  readonly pause?: Duration.Duration
  /** The free bytes a copy of the database may count on; the disk's own unless a test sets it. */
  readonly free?: number
}

/** A pause that gave up after `limit` milliseconds while `waiting` still ran. */
export type Expired = { readonly limit: number; readonly waiting: ReadonlyArray<SwitchWork> }

export type Result =
  | { readonly type: "switched"; readonly from: string; readonly to: string }
  /** Not switched yet: the pause `expired`, or a service that cannot pause runs a chat. */
  | { readonly type: "busy"; readonly expired?: Expired }
  | { readonly type: "unchanged"; readonly version: string }
  | {
      readonly type: "rolled-back"
      readonly from: string
      readonly to: string
      readonly reason: string
      /** Whether the old release answered again after the rollback. */
      readonly restored: boolean
    }
  /** Not even rolled back: the database `from` left could not be put back, so no service runs. `next` says how to go on. */
  | {
      readonly type: "stopped"
      readonly from: string
      readonly to: string
      readonly reason: string
      readonly next: string
    }

/** The database copy made in `version`'s folder when openforge last switched away from it. */
export function copyOf(target: Pick<Target, "layout" | "database">, version: string) {
  return path.join(ReleaseLayout.folder(target.layout, version), path.basename(target.database))
}

/** Finishes the copy of `version` that a switch away from it left when it was cut off, once no other switch runs. */
export const foldLeft = Effect.fn("upgrade.switch.fold-left")(function* (target: Target, version: string) {
  const fs = yield* FileSystem.FileSystem
  const copy = copyOf(target, version)
  if (!(yield* fs.exists(`${copy}.partial`))) return
  yield* Effect.scoped(locked(target).pipe(Effect.andThen(ReleaseDatabase.foldLeft(copy))))
})

/**
 * What to tell the person when `version` was left and may not start, a line for each command: its copy of the database
 * is whole but not in place, and the live database may have been changed by the release `current` names since. Undefined
 * when it may start. Given after a switch that could not put the copy back, whose next release is then marked bad, and
 * after one that was cut off once the next release had started.
 */
export const left = Effect.fn("upgrade.switch.left")(function* (
  target: Pick<Target, "layout" | "database">,
  version: string,
) {
  const fs = yield* FileSystem.FileSystem
  const current = yield* ReleaseLayout.current(target.layout)
  if (current === undefined || current === version) return undefined
  const copy = copyOf(target, version)
  const failed = (yield* ReleaseLayout.bad(target.layout))[current]
  const partial = yield* fs.exists(`${copy}.partial`)
  if (!partial && !(failed && (yield* fs.exists(copy)))) return undefined
  // The commands first: a small screen may show only the beginning.
  return [
    `${Product.name} ${version} does not start: ${current} may have changed its database.`,
    `To go back to ${version}${failed ? ", once the cause below is gone" : ""}, run:\n${goBack(target, version)}`,
    `To go on with ${current} instead, run:\n${goOn}`,
    ...(failed ? [`Why the switch to ${current} stopped: ${failed.reason}`] : []),
    `The database is ${target.database}. What ${version} left is in ${partial ? `${copy}.partial` : copy}.`,
  ].join("\n\n")
})

// The old release's own binary: `openforge` is the new one, which may not run at all.
const goBack = (target: Pick<Target, "layout">, version: string) =>
  `${ReleaseLayout.binary(target.layout, version)} upgrade ${version} --restore-database`
const goOn = `${Product.binary} service start`

const next = (
  target: Pick<Target, "layout" | "database">,
  input: { readonly from: string; readonly to: string; readonly copy: string },
) =>
  `${Product.name} ${input.from} does not start on ${target.database}, which ${input.to} may have changed. ` +
  `What ${input.from} left is in ${input.copy}. To go back to it: ` +
  `"${goBack(target, input.from)}". To go on with ${input.to} instead: "${goOn}"`

/** Holds the switch lock until the scope closes. */
const locked = Effect.fnUntraced(function* (target: Target) {
  const flock = yield* EffectFlock.Service
  yield* flock.acquire(SwitchLock.key, target.layout.locks, { timeoutMs: Duration.toMillis(SwitchLock.timeout) }).pipe(
    Effect.mapError(
      (error) =>
        new UpgradeError({
          reason: `another ${Product.name} process is still switching releases${"holder" in error && error.holder ? ` (${error.holder})` : ""}`,
        }),
    ),
  )
})

/** Whether `version`'s service can pause, start paused (`serve --paused`) and resume: 0.0.2 and later. */
export function pausable(version: string) {
  return ReleaseVersion.parse(version) !== undefined && !ReleaseVersion.newer("0.0.2-0", version)
}

/**
 * Switches from `from` to `to`, which must be installed; `restore` replaces the live database with another copy.
 * `onWaiting` hears what a pause in progress still waits for, each time that changes.
 */
export const run = Effect.fn("upgrade.switch.run")(function* (
  target: Target,
  input: {
    readonly from: string
    readonly to: string
    readonly restore?: string
    readonly onWaiting?: (waiting: ReadonlyArray<SwitchWork>) => void
    /** An automatic update (spec auto-update): any failure marks `to` as bad, before the old release starts again. */
    readonly automatic?: boolean
  },
) {
  const fs = yield* FileSystem.FileSystem
  const log = (message: string) => note(target, input, message)
  // A failure that changed nothing; `from` stays in use.
  const fail = (reason: string) => Effect.fail(new UpgradeError({ reason }))
  yield* Logging.trim(target.log, logSize).pipe(Effect.ignore)
  let alone = false
  const result = yield* Effect.scoped(
    Effect.gen(function* () {
      yield* locked(target)
      const current = yield* ReleaseLayout.current(target.layout)
      if (current === input.to) return { type: "unchanged" as const, version: input.to }
      if (current !== input.from)
        return yield* fail(`${Product.name} changed from ${input.from} to ${current ?? "nothing"} meanwhile`)
      // Another process tried it while this one waited or downloaded.
      const failed = input.automatic ? (yield* ReleaseLayout.bad(target.layout))[input.to] : undefined
      if (failed?.automatic) return yield* fail(failed.reason)
      if (!(yield* fs.exists(ReleaseLayout.binary(target.layout, input.to))))
        return yield* fail(`${Product.name} ${input.to} is not installed`)

      // Once the service has paused the switch runs to its end, even if this process is asked to exit meanwhile;
      // asked while it pauses, the service opens again.
      return yield* Effect.uninterruptibleMask((interruptible) =>
        Effect.gen(function* () {
          // Before anything pauses: a copy that can't be made, on a full disk above all, leaves the service running.
          const copying = yield* time
          const prepared = yield* interruptible(
            ReleaseDatabase.prepare(target.database, copyOf(target, input.from), { free: target.free }),
          )
          const staged = input.restore
            ? yield* interruptible(ReleaseDatabase.stage(input.restore, target.database, { free: target.free }))
            : undefined
          if (prepared)
            yield* log(
              `${prepared.cloned ? "cloned" : "copied"} the database beside the running service: ${ReleaseDatabase.amount(prepared.bytes)} in ${yield* copying}`,
            )
          const held = yield* interruptible(hold(target, input.to, input.onWaiting ?? (() => {}), log))
          if (held.type === "busy") return held
          const old = "endpoint" in held ? held.endpoint : undefined
          const none = input.automatic === true && held.type === "none" && !(yield* registeredRuns(target))
          alone = none
          yield* log("stopping the background service")
          const waited = yield* time
          const stopping = yield* time
          const stopped = yield* Service.stop(
            Service.withChanges(target.service, { reason: `release switch to ${input.to}` }),
          ).pipe(Effect.exit)

          if (Exit.isFailure(stopped)) {
            // Not the new release's fault, so it is not remembered as bad. A paused service that is still there
            // carries on.
            if (old) yield* reopen(old)
            return yield* fail(`the background service did not stop: ${failureMessage(stopped)}`)
          }
          yield* log(`the background service stopped in ${yield* stopping}`)
          const existed = yield* fs.exists(target.database)
          const progress = { copied: false, starting: false, folded: false }
          const fold = Effect.gen(function* () {
            if (!prepared || !progress.copied || progress.folded) return
            yield* prepared.fold
            progress.folded = true
          })
          const switched = yield* Effect.gen(function* () {
            const finishing = yield* time
            const finished = prepared ? yield* prepared.finish : undefined
            progress.copied = finished !== undefined
            if (finished)
              yield* log(
                `the database copy took in the last changes in ${yield* finishing} (${ReleaseDatabase.amount(finished.log)} of write-ahead log)`,
              )
            // The copy lets go of the database before another file takes its place.
            if (staged || finished?.mostlyFree) yield* fold
            if (staged) {
              yield* ReleaseDatabase.use(staged, target.database)
              yield* log(
                `restored the database copy ${input.restore}; the database used until now is kept at ${copyOf(target, input.from)}`,
              )
            } else if (finished?.mostlyFree) {
              const shrinking = yield* time
              const shrunk = yield* ReleaseDatabase.shrink(target.database)
              yield* log(
                `the database had mostly free space; a compact copy replaced it in ${yield* shrinking} (${shrunk.from} -> ${shrunk.to} bytes)`,
              )
            }
            yield* ReleaseLayout.point(target.layout, input.to)
            yield* log(`current now points at ${input.to}; starting its service`)
            progress.starting = true
            const starting = yield* time
            const started = yield* start(target, input.to)
            yield* log(`the service of ${input.to} passed its checks in ${yield* starting}`)
            if (!none) return yield* resume(started)
            yield* log("no service ran before this update, so none does after it")
            yield* Service.stop(
              Service.withChanges(target.service, { reason: "the automatic update found no service running" }),
            )
          }).pipe(Effect.exit)
          if (Exit.isSuccess(switched)) {
            ServiceEnvironment.forget(target.service.file)
            yield* log(none ? "switched; no service runs, as before" : `switched; the service reports ${input.to}`)
            if (!none) yield* log(`no service answered for ${yield* waited}`)
            const folding = yield* time
            const folded = yield* fold.pipe(Effect.exit)
            yield* log(
              Exit.isSuccess(folded)
                ? `the database copy is one file after ${yield* folding}`
                : `the database copy of ${input.from} could not be made one file: ${failureMessage(folded)}`,
            )
            yield* ReleaseLayout.clearBad(target.layout, input.to)
            const removed = yield* ReleaseLayout.prune(target.layout, [input.to, input.from])
            if (removed.length) yield* log(`old releases ${removed.join(", ")} are set aside, to be removed`)
            return { type: "switched" as const, from: input.from, to: input.to }
          }

          const reason = failureMessage(switched)
          yield* log(`failed: ${reason}`)
          yield* log(`rolling back to ${input.from}`)
          // With no service registered there is nothing to stop, and a stop would throw away the ticket the old
          // service handed its persistent terminals on with. A new service that never registered never took them
          // over, so the old release takes them back with that ticket.
          if (yield* fs.exists(target.service.file).pipe(Effect.orElseSucceed(() => true)))
            yield* Service.stop(target.service).pipe(Effect.ignore)
          // Only a release whose own service failed is remembered as bad; a full disk is not its fault. An automatic
          // update that failed is remembered either way, before the old release starts again: that service tells
          // the TUIs that reconnect to it.
          const markBad = (reason: string) =>
            ReleaseLayout.markBad(target.layout, input.to, {
              reason,
              log: target.log,
              ...(input.automatic ? { automatic: true } : {}),
            }).pipe(
              // On a full disk above all: the way back matters more than the mark.
              Effect.catch((error) => log(`could not mark ${input.to} as bad: ${errorMessage(error)}`)),
            )
          if (progress.starting || input.automatic) yield* markBad(reason)
          const copy = copyOf(target, input.from)
          // Before the new service started, only a database that took another's place changed, and its copy is folded.
          if (progress.copied && (progress.starting || progress.folded)) {
            const back = yield* fold.pipe(Effect.andThen(ReleaseDatabase.putBack(copy, target.database)), Effect.exit)
            if (Exit.isFailure(back)) {
              // Not tried again here: what a fold fails on, a full or a failing disk, needs the person first, and the
              // chats rest in the copy meanwhile.
              const failure = `the database could not be put back: ${failureMessage(back)}`
              const steps = next(target, {
                from: input.from,
                to: input.to,
                copy: (yield* fs.exists(copy)) ? copy : `${copy}.partial`,
              })
              yield* log(`not rolled back, no service runs: ${failure}. ${steps}`)
              // For `left`: this release was left, whatever got done before the failure, and why.
              yield* ReleaseLayout.point(target.layout, input.to).pipe(Effect.ignore)
              yield* markBad(`${reason}; ${failure}`)
              return {
                type: "stopped" as const,
                from: input.from,
                to: input.to,
                reason: `${reason}; ${failure}`,
                next: steps,
              }
            }
          } else yield* ReleaseDatabase.remove(`${copy}.partial`).pipe(Effect.ignore)
          // Without a database before the switch, whatever the new release created goes. A database whose copy
          // failed was not touched yet.
          if (!existed) yield* ReleaseDatabase.remove(target.database)
          yield* ReleaseLayout.point(target.layout, input.from)
          // The chats that rested on the old release continue there.
          const restarted = none
            ? Exit.void
            : yield* start(target, input.from).pipe(Effect.flatMap(resume), Effect.exit)
          if (Exit.isSuccess(restarted)) ServiceEnvironment.forget(target.service.file)
          yield* log(
            Exit.isSuccess(restarted)
              ? `rolled back; ${none ? "no service runs, as before" : `the service reports ${input.from}`}`
              : `rolled back, but ${input.from} did not start either: ${failureMessage(restarted)}`,
          )
          return {
            type: "rolled-back" as const,
            from: input.from,
            to: input.to,
            reason,
            restored: Exit.isSuccess(restarted),
          }
        }),
      )
    }),
  ).pipe(
    Effect.provideService(ReleaseDatabase.Old, target.layout.old),
    Effect.tapError((error) => log(`failed: ${error.message}`)),
  )
  // The service that runs now removes what was set aside. Without one, and for one older than this release, which may
  // not know how, it is done here.
  const runs = result.type === "switched" ? input.to : result.type === "rolled-back" ? input.from : undefined
  if (runs !== undefined && (alone || ReleaseVersion.newer(OPENCODE_VERSION, runs)))
    yield* ReleaseRemoval.clear(target.layout, { log }).pipe(Effect.ignore)
  return result
})

const decodeRegistration = Schema.decodeUnknownOption(Schema.fromJsonString(Service.Info))

/** Whether the registered service's process runs, also one that failed to start and so has nothing to pause. */
const registeredRuns = Effect.fnUntraced(function* (target: Target) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(target.service.file).pipe(Effect.orElseSucceed(() => ""))
  const info = Option.getOrUndefined(decodeRegistration(text))
  return info !== undefined && (yield* Effect.promise(() => ServiceProcess.lives(target.service.file, info)))
})

/**
 * Asks the running service `question`, and asks again while its process runs but gives no answer, for at most `limit`:
 * its main thread can be held up for seconds while chats run. `silent` when it gave none in all that time, `none` when
 * there is no service to ask. `onSilent` runs the first time an answer stays out.
 */
const ask = Effect.fnUntraced(function* <A>(
  target: Target,
  question: (api: OpenCodeClient, signal: AbortSignal) => Promise<A>,
  options: {
    readonly limit: Duration.Duration
    readonly each?: Duration.Duration
    readonly onSilent?: Effect.Effect<void, never, FileSystem.FileSystem>
  },
) {
  let told = false
  const silent = Effect.suspend(() => {
    if (told) return Effect.succeed({ type: "silent" as const })
    told = true
    return Effect.as(options.onSilent ?? Effect.void, { type: "silent" as const })
  })
  const attempt = Effect.gen(function* () {
    const found = yield* Service.look({ file: target.service.file })
    if (found.type === "none") return found
    if (found.type === "silent") return yield* silent
    const endpoint = found.endpoint
    const answer = yield* Effect.tryPromise({
      try: (signal) => question(client(endpoint), signal),
      catch: (cause) => cause,
    }).pipe(
      Effect.map((value) => ({ type: "answered" as const, endpoint, value })),
      Effect.catch((error) => Effect.succeed({ type: "refused" as const, endpoint, error })),
      Effect.timeoutOption(options.each ?? options.limit),
    )
    if (Option.isNone(answer) || (answer.value.type === "refused" && unreached(answer.value.error)))
      return yield* silent
    return answer.value
  })
  const last = yield* attempt.pipe(
    Effect.repeat({ until: (result) => result.type !== "silent", schedule: Schedule.spaced(askDelay) }),
    Effect.timeoutOption(options.limit),
  )
  return Option.getOrElse(last, () => ({ type: "silent" as const }))
})

/**
 * Steps 1 and 2: pauses the running service, reporting what it still waits for. `busy` when the pause expired, or
 * when a service that cannot pause runs a chat; `legacy` when such a service runs none. `silent` when it gave no answer
 * for as long as a pause may take: a service that hangs has to stay replaceable, so it is switched without a pause.
 * Interrupted before it answers, the service opens again. The pause names `to`, so open screens say which release they
 * will reconnect to.
 */
const hold = Effect.fnUntraced(function* (
  target: Target,
  to: string,
  onWaiting: (waiting: ReadonlyArray<SwitchWork>) => void,
  log: (message: string) => Effect.Effect<void, never, FileSystem.FileSystem>,
) {
  const timeout = target.pause ?? pauseTimeout
  const limit = Duration.format(timeout)
  const patience = {
    limit: timeout,
    onSilent: log(`the running service does not answer; asking it again for at most ${limit}`),
  }
  const hung = log(
    `the running service gave no answer for ${limit}; switching without a pause, which cuts its running chats short`,
  )
  const status = yield* ask(target, (api, signal) => api.experimental.service.status({ signal }), {
    ...patience,
    each: askTimeout,
  })
  // Without a service nothing runs that a switch could cut short.
  if (status.type === "none") return { type: "none" as const }
  if (status.type === "silent") return yield* Effect.as(hung, { type: "silent" as const })
  if (status.type === "refused") {
    // A service without the pause routes is from before 0.0.2. One that refuses them cannot pause either;
    // both are switched as those releases were, once no chat runs, rather than cutting a chat short.
    const active = yield* ask(target, (api, signal) => api.session.active({ signal }), {
      ...patience,
      each: askTimeout,
    })
    if (active.type === "silent") return yield* Effect.as(hung, { type: "silent" as const })
    if (active.type !== "answered" || Object.keys(active.value).length === 0) return { type: "legacy" as const }
    yield* log(
      missing(status.error)
        ? "the running service cannot pause; switching once no chat is running"
        : `the running service did not say whether it can pause (${errorMessage(status.error)}); switching once no chat is running`,
    )
    return { type: "busy" as const }
  }
  const endpoint = status.endpoint
  const api = client(endpoint)
  yield* log(`pausing the background service (at most ${limit})`)
  const titled = titles(api)
  const live = yield* Deferred.make<void>()
  const watching = yield* Effect.tryPromise(async (signal) => {
    for await (const event of api.event.subscribe({ types: ["service.pausing"], signal })) {
      Deferred.doneUnsafe(live, Effect.void)
      if (event.type === "service.pausing") onWaiting(await titled(event.data.waiting, signal))
    }
  }).pipe(Effect.ensuring(Deferred.done(live, Exit.void)), Effect.ignore, Effect.forkChild({ startImmediately: true }))
  // The first report of what it waits for comes right after the pause starts; listen before asking.
  yield* Deferred.await(live).pipe(Effect.timeoutOption(subscribeTimeout))
  // The service gives up by itself after `timeout`, and its answer can be as late again as any other. Asked twice it
  // pauses once. The request is not aborted: a service held up would still read it, and pause for nobody.
  const until = (yield* Clock.currentTimeMillis) + Duration.toMillis(timeout)
  const asked: Array<Promise<{ readonly paused: boolean }>> = []
  const result = yield* ask(
    target,
    (current) => {
      const pausing = current.experimental.service.pause({ timeout: Math.max(0, until - Date.now()), version: to })
      asked.push(pausing)
      return pausing
    },
    { limit: Duration.times(timeout, 2), onSilent: patience.onSilent },
  ).pipe(
    Effect.onExit((exit) =>
      Exit.isSuccess(exit) && exit.value.type !== "refused" ? Effect.void : reopen(endpoint, asked),
    ),
    Effect.ensuring(Fiber.interrupt(watching)),
  )
  if (result.type === "none") return { type: "none" as const }
  if (result.type === "silent") return yield* Effect.as(hung, { type: "silent" as const, endpoint })
  if (result.type === "refused")
    return yield* new UpgradeError({
      reason: `the background service did not pause: ${errorMessage(result.error)}`,
    })
  const answer = result.value
  if (answer.paused) {
    yield* log(`paused; ${answer.rested.length} chat(s) rest`)
    return { type: "paused" as const, endpoint }
  }
  const waiting = yield* Effect.promise((signal) => titled(answer.waiting, signal))
  yield* log(
    `the pause gave up after ${limit} and the service carries on; switching once this has finished: ${describeWork(waiting)}`,
  )
  return { type: "busy" as const, expired: { limit: Duration.toMillis(timeout), waiting } }
})

/** Adds each chat's title to the work a pause waits for; a chat is read once, and one that can't be read has none. */
function titles(api: OpenCodeClient) {
  const known = new Map<string, Promise<string | undefined>>()
  const title = (sessionID: string, signal: AbortSignal) => {
    const found =
      known.get(sessionID) ??
      api.session.get({ sessionID }, { signal }).then(
        (session) => session.title || undefined,
        () => undefined,
      )
    known.set(sessionID, found)
    return found
  }
  return (waiting: ReadonlyArray<ContinuityWork>, signal: AbortSignal) =>
    Promise.all(
      waiting.map(async (work): Promise<SwitchWork> => {
        if (!work.sessionID) return work
        const name = await title(work.sessionID, signal)
        return name ? { ...work, title: name } : work
      }),
    )
}

/** Starts a watch: the effect it gives says how long ago that was, for the upgrade log. */
const time = Effect.map(Clock.currentTimeMillis, (from) =>
  Effect.map(Clock.currentTimeMillis, (to) => `${((to - from) / 1000).toFixed(2)} s`),
)

/**
 * Lifts a pause; a service that is gone or never paused is left alone. A service held up can read this before the pauses
 * `asked` of it, so it is told again until each of those has its answer, and once more after them.
 */
const reopen = Effect.fnUntraced(function* (
  endpoint: Endpoint,
  asked: ReadonlyArray<Promise<{ readonly paused: boolean }>> = [],
) {
  const resumed = Effect.tryPromise((signal) => client(endpoint).experimental.service.resume({ signal })).pipe(
    Effect.ignore,
  )
  let open = asked.length
  const paused = asked.map((pausing) =>
    pausing
      .then(
        (result) => result.paused,
        () => false,
      )
      .finally(() => open--),
  )
  yield* resumed.pipe(
    Effect.repeat({ until: () => open === 0, schedule: Schedule.spaced(askDelay) }),
    Effect.andThen(Effect.promise(() => Promise.all(paused))),
    Effect.flatMap((all) => (all.some(Boolean) ? resumed : Effect.void)),
    Effect.timeoutOption(pauseTimeout),
  )
})

/**
 * Step 4's start: starts the service from `current`, paused when the release can be, and requires it to pass the
 * checks of step 5 within 10 s. The switch starts exactly one service and stops it by its PID when a check fails, so
 * no attempt of a failed release is left starting up once a rollback restores the database.
 */
export const start = Effect.fn("upgrade.switch.start")(function* (target: Target, version: string) {
  const timeout = target.timeout ?? checkTimeout
  const paused = pausable(version)
  // Started outside this process, which may replace itself with the new release and could then never reap it.
  const service = yield* Service.launch({
    file: target.service.file,
    command: [path.join(target.layout.current, Product.binary), "serve", "--service", ...(paused ? ["--paused"] : [])],
    env: {
      ...target.service.env,
      [SwitchLock.variable]: "1",
      [ServiceRecord.reason]: `release switch to ${version}; started by ${ServiceRecord.caller()}`,
    },
  }).pipe(
    Effect.mapError(
      (cause) => new Error(`could not start ${Product.name} ${version}: ${errorMessage(cause.cause ?? cause)}`),
    ),
  )
  const detail = () => (service.stderr() ? `\n${service.stderr()}` : "")

  const ready = Service.discover({ file: target.service.file, version }).pipe(
    Effect.flatMap((endpoint) => (endpoint ? Effect.succeed(endpoint) : Effect.fail(new Error("not ready")))),
    Effect.retry(Schedule.spaced(registrationInterval)),
  )
  const checked = ready.pipe(
    Effect.flatMap((endpoint) =>
      check(endpoint, paused).pipe(
        Effect.as({ type: "ready" as const, endpoint, paused }),
        Effect.catch((error: Error) => Effect.succeed({ type: "failed" as const, reason: error.message })),
      ),
    ),
  )
  const outcome = yield* Effect.raceFirst(
    checked,
    exited(service).pipe(Effect.map((reason) => ({ type: "exited" as const, reason }))),
  ).pipe(Effect.timeoutOption(timeout))
  const result = Option.getOrUndefined(outcome)
  if (result?.type === "ready") {
    // The service outlives this process; its stderr is drained from now on so it never blocks on a full pipe.
    service.release()
    return { endpoint: result.endpoint, paused: result.paused }
  }
  if (result?.type === "exited")
    return yield* Effect.fail(
      new Error(`the service of ${Product.name} ${version} exited (${result.reason})${detail()}`),
    )
  // One that answered with its version has taken the persistent terminals over; the release a rollback starts next
  // takes them back with the ticket it hands them on with. A paused start answers that request too.
  if (result?.type === "failed")
    yield* Service.handoff({ file: target.service.file, timeout: Duration.toMillis(handoffTimeout) })
  yield* kill(service)
  if (result?.type === "failed")
    return yield* Effect.fail(new Error(`the service of ${Product.name} ${version} failed its check: ${result.reason}`))
  return yield* Effect.fail(
    new Error(
      `the service of ${Product.name} ${version} did not answer with that version within ${Duration.format(timeout)}${detail()}`,
    ),
  )
})

/** Step 5, once the service answers with the expected version. A failure rolls the switch back. */
const check = Effect.fnUntraced(function* (endpoint: Endpoint, paused: boolean) {
  // The service opens and migrates its database before it answers at all; this read proves it can use it.
  yield* Effect.tryPromise({
    try: (signal) => client(endpoint).session.list({ limit: 1 }, { signal }),
    catch: (cause) => new Error(`it could not read its database: ${errorMessage(cause)}`),
  })
  // The tool runner came with the pause, in 0.0.2; an earlier release has neither. Every runner holding commands must
  // answer the new service, so those commands reach the same tool calls after the resume.
  if (!paused) return
  const status = yield* Effect.tryPromise({
    try: (signal) => client(endpoint).experimental.service.status({ signal }),
    catch: (cause) => new Error(`it did not say whether it reaches the tool runners: ${errorMessage(cause)}`),
  })
  const lost = (status.runners ?? []).filter((runner) => !runner.reachable)
  if (lost.length === 0) return
  return yield* Effect.fail(
    new Error(
      `it can't reach the tool runner of ${lost
        .map((runner) => `${Product.name} ${runner.version}${runner.reason ? ` (${runner.reason})` : ""}`)
        .join(", ")}`,
    ),
  )
})

/** Step 6: every chat continues where it rested. A release that cannot pause was started running. */
const resume = Effect.fnUntraced(function* (started: { readonly endpoint: Endpoint; readonly paused: boolean }) {
  if (!started.paused) return
  const status = yield* Effect.tryPromise({
    try: (signal) => client(started.endpoint).experimental.service.resume({ signal }),
    catch: (cause) => new Error(`the new service did not resume: ${errorMessage(cause)}`),
  })
  if (status.state !== "running")
    return yield* Effect.fail(new Error(`the new service is ${status.state} after resuming`))
})

/** Why a started service ended: its exit code or signal, or why it could not start. */
const exited = (service: ServiceContender) =>
  Effect.promise(() => service.child.exited).pipe(
    Effect.map(() => {
      const failed = service.error()
      if (failed) return errorMessage(failed.cause ?? failed)
      if (service.child.signalCode) return service.child.signalCode
      return service.child.exitCode === null ? "status unknown" : `code ${service.child.exitCode}`
    }),
  )

const kill = Effect.fnUntraced(function* (service: ServiceContender) {
  yield* Effect.sync(() => service.child.kill("SIGTERM"))
  if (Option.isSome(yield* exited(service).pipe(Effect.timeoutOption(killGrace)))) return
  yield* Effect.sync(() => service.child.kill("SIGKILL"))
  yield* exited(service).pipe(Effect.timeoutOption(reapTimeout))
})

/** For a service that cannot pause: waits until no chat runs on it. */
export const idle = Effect.fn("upgrade.switch.idle")(function* (target: Target) {
  yield* listen(
    target,
    ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"],
    async (api, _event, signal) => Object.keys(await api.session.active({ signal })).length === 0,
  )
})

type Events = NonNullable<EventSubscribeInput["types"]>

// Events after which work a pause reported may have finished.
const ended = [
  "session.step.streamed",
  "session.step.ended",
  "session.step.failed",
  "session.tool.success",
  "session.tool.failed",
  "session.compaction.ended",
  "session.compaction.failed",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
] as const satisfies Events

/**
 * After a pause expired: waits until the work it reported has finished. A step counts as finished once its chat's
 * step or execution ends, so the next step of the same chat does not hold the switch back; a tool or model call once
 * the service no longer lists it as running.
 */
export const finished = Effect.fn("upgrade.switch.finished")(function* (
  target: Target,
  waiting: ReadonlyArray<SwitchWork>,
) {
  let left = [...waiting]
  yield* listen(target, ended, async (api, event, signal) => {
    const sessionID = "sessionID" in event.data ? event.data.sessionID : undefined
    if (event.type.startsWith("session.execution.")) left = left.filter((work) => work.sessionID !== sessionID)
    if (event.type.startsWith("session.step."))
      left = left.filter((work) => work.sessionID !== sessionID || work.kind === "tool")
    const running = await api.experimental.service.status({ signal }).then(
      (status) => status.waiting,
      (error: unknown) => {
        // A service that cannot pause took over; the next attempt finds out.
        if (missing(error)) return []
        throw error
      },
    )
    left = left.filter((work) => running.some((item) => same(item, work)))
    return left.length === 0
  })
})

/**
 * Listens to the running service's `types` events, instead of polling it, until `done` holds after one. The stream
 * opens with `server.connected`, so the first check runs once the subscription is live. A service that restarts
 * meanwhile is looked up again; without one, nothing runs that could still hold the switch back. One that gives no
 * answer for as long as a pause may take ends the wait too: the next attempt says what happens to it.
 */
const listen = Effect.fnUntraced(function* (
  target: Target,
  types: Events,
  done: (api: OpenCodeClient, event: OpenCodeEvent, signal: AbortSignal) => Promise<boolean>,
) {
  const attempt = Effect.gen(function* () {
    const found = yield* ask(target, () => Promise.resolve(), { limit: target.pause ?? pauseTimeout })
    if (found.type !== "answered") return
    const api = client(found.endpoint)
    yield* Effect.tryPromise(async (signal) => {
      for await (const event of api.event.subscribe({ types, signal })) if (await done(api, event, signal)) return
      throw new Error("the event stream ended")
    })
  })
  yield* attempt.pipe(Effect.retry(Schedule.spaced(relistenDelay)))
})

function same(left: ContinuityWork, right: ContinuityWork) {
  return left.sessionID === right.sessionID && left.kind === right.kind && left.name === right.name
}

/** The service has no such route: a release from before 0.0.2, which cannot pause. */
function missing(error: unknown) {
  return (
    error instanceof ClientError &&
    error.reason === "UnexpectedStatus" &&
    typeof error.cause === "object" &&
    error.cause !== null &&
    "status" in error.cause &&
    error.cause.status === 404
  )
}

/** The question got no answer at all: the connection broke, or none was made. */
function unreached(error: unknown) {
  return error instanceof ClientError && error.reason === "Transport"
}

function client(endpoint: Endpoint) {
  return OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
}

function failureMessage(exit: Exit.Exit<unknown, unknown>) {
  if (Exit.isSuccess(exit)) return ""
  const error = Option.getOrUndefined(Exit.findErrorOption(exit))
  return error === undefined ? "the service stopped unexpectedly" : errorMessage(error)
}

/** Adds a line about going from `from` to `to` to the upgrade log; never fails. */
export const note = (target: Target, input: { readonly from: string; readonly to: string }, message: string) =>
  append(target.log, `${input.from} -> ${input.to}: ${message}`)

export const append = Effect.fnUntraced(
  function* (file: string, line: string) {
    const fs = yield* FileSystem.FileSystem
    yield* fs.makeDirectory(path.dirname(file), { recursive: true })
    yield* fs.writeFileString(file, `${new Date().toISOString()} ${line}\n`, { flag: "a" })
  },
  (effect) => Effect.ignore(effect),
)

export * as ReleaseSwitch from "./switch"
