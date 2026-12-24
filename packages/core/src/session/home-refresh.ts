export * as SessionHomeRefresh from "./home-refresh.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Global } from "@opencode/util/global"
import { Clock, Context, DateTime, Deferred, Duration, Effect, Fiber, Layer, Ref } from "effect"
import { Bus } from "../bus.js"
import { Config } from "../config.js"
import { Database } from "../database/database.js"
import type { Environment } from "../environment/index.js"
import { Git } from "../git.js"
import { Location } from "../location.js"
import { MachineServerAccess } from "../machine/server-access.js"
import { SessionEvent } from "./event.js"
import { SessionHistory } from "./history.js"
import type { SessionSchema } from "./schema.js"
import { SessionStore } from "./store.js"

// openforge (workspace spec `docs/specs/enter-remote-folder.md`, section 9, "Kept current"): a home that stands for a
// folder on a machine holds that repository's instructions, agents and skills. An enter of its machine and a chat's
// start each bring them to the remote's newest commit. Whatever stops that leaves them, and the home's own changes and
// commits, as they were, and is said.

/** How long the home's own files may take to be fetched and checked out. */
const REFRESH = "30 seconds"

/** How long a chat's first request waits for them; a refresh that takes longer goes on behind the chat. */
const WAIT = "3 seconds"

/** How long after a refresh ended a chat that was created before then may still count it as its own. */
const RECENT = Duration.toMillis("1 minute")

interface Failure {
  /** What failed: the fetch, or the checkout after it. */
  readonly step: string
  readonly why: string
}

const said = (home: string, failure: Failure) =>
  `${home} own files ${failure.step} (${failure.why}); they stay as they were.`

export interface Interface {
  /**
   * An enter's: refreshes the home when `machine` is the one its folder is on. The sentence that says what failed, or
   * undefined when there was nothing to do or it went well. The chat's start needs no refresh of its own after it.
   */
  readonly enter: (machine: Environment.ID, sessionID: SessionSchema.ID) => Effect.Effect<string | undefined>
  /**
   * A step's, before its agent and instructions are read: at the chat's first, refreshes the home and waits for it, at
   * most {@link WAIT}. Costs nothing at a later step, or where the Location is no such home.
   */
  readonly start: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  /** A step's, before its history is read: puts what failed for the chat's start at the chat's end, once. */
  readonly tell: (sessionID: SessionSchema.ID) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionHomeRefresh") {}

export interface Options {
  /** How long a chat's first request waits for a refresh; 3 seconds. */
  readonly wait?: Duration.Input
}

const layer = (options: Options) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const config = yield* Config.Service
      const db = (yield* Database.Service).db
      const git = yield* Git.Service
      const global = yield* Global.Service
      const location = yield* Location.Service
      const store = yield* SessionStore.Service
      const scope = yield* Effect.scope
      const state: { running?: Deferred.Deferred<Failure | undefined>; last?: { at: number; failure?: Failure } } = {}
      const started = new Set<SessionSchema.ID>()
      const failures = new Map<SessionSchema.ID, Failure>()

      const home = Effect.gen(function* () {
        if (location.machine !== undefined) return undefined
        return MachineServerAccess.home(yield* config.entries(), global, location.directory)
      })

      const update = Effect.gen(function* (): Effect.fn.Return<Failure | undefined> {
        const repository = yield* git.repo.discover(location.directory)
        if (!repository) return undefined
        const unfetched = "couldn't be fetched again"
        const branch = yield* git.history.branch(repository)
        if (!branch) return { step: unfetched, why: "it is on no branch" }
        const step = yield* Ref.make(unfetched)
        const before = yield* git.history.head(repository)
        const failure = yield* git.sync.fetchBranch(repository, { branch }).pipe(
          Effect.andThen(Ref.set(step, "were fetched again but couldn't be checked out")),
          Effect.andThen(git.sync.fastForward(repository, { branch })),
          Effect.as(undefined),
          Effect.mapError((error) => gitReason(error.message)),
          Effect.timeoutOrElse({ duration: REFRESH, orElse: () => Effect.fail(`not done within ${REFRESH}`) }),
          Effect.catch((why) => Ref.get(step).pipe(Effect.map((step) => ({ step, why })))),
        )
        if (failure) return failure
        // Read again here, so that who waits for the refresh has the new files, not the ones before the watcher's report.
        if ((yield* git.history.head(repository)) !== before) yield* config.rescan?.() ?? Effect.void
        return undefined
      })

      /**
       * The refresh under way, the last one when `shares` takes it, or a new one: it runs in the Location, whoever stops
       * waiting for it. All three are looked at in one go, so that one which ends meanwhile isn't missed by both.
       */
      const refresh = (shares: (last: { readonly at: number }) => boolean) =>
        Effect.uninterruptibleMask((restore) =>
          Effect.suspend(() => {
            if (state.running) return restore(Deferred.await(state.running))
            if (state.last && shares(state.last)) return Effect.succeed(state.last.failure)
            const running = Deferred.makeUnsafe<Failure | undefined>()
            state.running = running
            return Effect.interruptible(update).pipe(
              Effect.onExit((exit) =>
                Clock.currentTimeMillis.pipe(
                  Effect.tap((at) =>
                    Effect.sync(() => {
                      state.running = undefined
                      if (exit._tag === "Success") state.last = { at, ...(exit.value ? { failure: exit.value } : {}) }
                    }),
                  ),
                  Effect.andThen(Deferred.done(running, exit)),
                ),
              ),
              Effect.forkIn(scope),
              Effect.andThen(restore(Deferred.await(running))),
            )
          }),
        )

      return Service.of({
        enter: Effect.fn("SessionHomeRefresh.enter")(function* (machine, sessionID) {
          if ((yield* home)?.machine !== machine) return undefined
          started.add(sessionID)
          const failure = yield* refresh(() => false)
          return failure && said("Its home's", failure)
        }),
        start: Effect.fn("SessionHomeRefresh.start")(function* (sessionID) {
          if (started.has(sessionID)) return
          started.add(sessionID)
          if (!(yield* home) || (yield* SessionHistory.answered(db, sessionID))) return
          const session = yield* store.get(sessionID)
          if (!session) return
          // Chats that start together get to their first steps one after another: one refresh is all of theirs.
          const now = yield* Clock.currentTimeMillis
          const created = DateTime.toEpochMillis(session.time.created)
          const waiting = yield* refresh((last) => last.at >= created && now - last.at < RECENT).pipe(
            Effect.tap((failure) =>
              Effect.sync(() => {
                if (failure) failures.set(sessionID, failure)
              }),
            ),
            Effect.forkIn(scope),
          )
          // Awaited, not joined: whatever becomes of it, the chat starts.
          yield* Fiber.await(waiting).pipe(Effect.timeoutOption(options.wait ?? WAIT))
        }),
        tell: Effect.fn("SessionHomeRefresh.tell")(function* (sessionID) {
          const failure = failures.get(sessionID)
          if (!failure) return
          failures.delete(sessionID)
          const text = said("This home's", failure)
          yield* bus.publish(SessionEvent.Synthetic, {
            sessionID,
            text,
            description: text,
            metadata: { source: "home" },
          })
        }),
      })
    }),
  )

export const configured = (options: Options = {}) =>
  makeLocationNode({
    service: Service,
    layer: layer(options),
    deps: [Bus.node, Config.node, Database.node, Git.node, Global.node, Location.node, SessionStore.node],
  })

export const node = configured()

/** Git's own reason, on one line: its first error, with the files listed under it, and without its hints. */
const gitReason = (message: string) => {
  const lines = message.split("\n").filter((line) => line.trim() !== "" && !line.startsWith("hint:"))
  const start = Math.max(
    lines.findIndex((line) => /^(fatal|error):/.test(line)),
    0,
  )
  const rest = lines.slice(start + 1)
  const end = rest.findIndex((line) => !line.startsWith("\t"))
  const files = end === -1 ? rest : rest.slice(0, end)
  return [lines[start] ?? "failed", files.map((line) => line.trim()).join(", ")].filter(Boolean).join(" ")
}
