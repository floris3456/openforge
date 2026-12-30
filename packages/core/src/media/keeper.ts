export * as MediaKeeper from "./keeper.js"

import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Event } from "@opencode/schema/config"
import { inArray } from "drizzle-orm"
import { Clock, Context, Deferred, Duration, Effect, Layer, Option, Queue, Stream } from "effect"
import { Bus } from "../bus.js"
import { ConfigGlobal } from "../config/global.js"
import { SessionContinuity } from "../continuity.js"
import { DatabaseBatch } from "../database/batch.js"
import { Checkpoints } from "../database/checkpoints.js"
import { Database } from "../database/database.js"
import { KV } from "../kv.js"
import { SessionKept } from "../session/kept-history.js"
import { LegacyBlobTable } from "../session/sql.js"
import { MediaArchive } from "./archive.js"
import { MediaExpiry } from "./expiry.js"
import { MediaFiles } from "./files.js"
import { MediaGate } from "./gate.js"
import { MediaMove } from "./move.js"
import { MediaWorker } from "./worker.js"

// openforge (spec pictures-files): the background work on a database's media, in the service.

/** The `kv` key set once a database's media has all moved to files, so later starts skip the scan. */
export const MOVED = "media.moved"

/** How old a file no row names, or a write or removal left behind, must be before the sweep deletes it. */
export const LEFTOVER_AGE = 24 * 60 * 60 * 1000

const SETTING = "subagent_picture_days"
const DAY = 24 * 60 * 60 * 1000

export interface Interface {
  /**
   * Removes the pictures of chats untouched for 30 days, a subagent's for `media.subagent_picture_days` of the global
   * config, moves the media still in rows into files (once per database), and deletes leftover files; then again at the
   * moment the next chat reaches its age, or when that setting changes. Started once the service runs; while it is
   * paused, it waits before its next chat or row. A changed setting ends a round under way before its next chat, and the
   * next round goes by the new one.
   */
  readonly run: Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/MediaKeeper") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const kv = yield* KV.Service
    const continuity = yield* SessionContinuity.Service
    const config = yield* ConfigGlobal.Service
    const bus = yield* Bus.Service
    const folder = MediaFiles.folder(db)
    const database = MediaFiles.database(db)
    const between = continuity.awaitOpen

    const logged = <A>(what: string, effect: Effect.Effect<A>) =>
      effect.pipe(
        Effect.catchCause((cause) => Effect.logError(`could not ${what}`, { cause }).pipe(Effect.as(undefined))),
      )

    const away = Effect.runForkWith(yield* Effect.context<never>())
    // What the config couldn't read may hold this setting of `media`.
    const refused = (setting: string) =>
      Effect.map(config.refused?.() ?? Effect.succeed([]), (all) =>
        all.some(
          ({ path: [top, key] }) =>
            top === "$" || ((top === "media" || top === "attachment") && (key ?? setting) === setting),
        ),
      )

    // Known before the first chat is read. While the config can't be read, the folder stays the one it was.
    const archive = Effect.gen(function* () {
      if (!folder) return
      if (yield* refused("archive_folder")) return MediaArchive.unread(folder)
      const other = (yield* config.entries())
        .flatMap((entry) => (entry.type === "document" ? [entry.info.media?.archive_folder] : []))
        .findLast((one) => one !== undefined)
      MediaArchive.use(
        folder,
        other && {
          folder: other,
          away: (why) =>
            void away(Effect.logWarning("the pictures' second folder doesn't answer", { folder: other, why })),
        },
      )
    })
    yield* archive
    yield* bus.subscribe(Event.Updated).pipe(
      Stream.runForEach(() => archive),
      Effect.forkScoped({ startImmediately: true }),
    )

    // A round's work on the rows (task ze433w6fask0): on a worker thread over a connection of its own, so that it
    // never holds the service's thread; here when the database is no file or the worker can't start.
    const here: MediaWorker.Handle = {
      expire: (now, subagents, known, before) =>
        MediaExpiry.run(db, folder, now, MediaGate.here(db, before), subagents, known),
      move: () =>
        folder ? MediaMove.run(db, folder, MediaGate.here(db, between)) : Effect.succeed({ blobs: 0, rows: 0 }),
    }
    const rows = Effect.gen(function* () {
      if (!folder || !database) return here
      // Its writes hold the service's connection, the way a transaction of the service's holds it, and it makes the
      // checkpoints the service's connection would, off the service's thread, until the round ends.
      // They have no event either, so what chats at work keep of their history goes first.
      const hold = SessionKept.holdUnrecorded(db).pipe(
        Effect.andThen(db.$client.reserve),
        // A store on a thread of its own may still run what was sent before: this one waits for it, as the worker's
        // write, or that one, would otherwise find the database locked.
        Effect.andThen((connection) => connection.executeValues("SELECT 1", [])),
      )
      return yield* MediaWorker.open({ database, folder }, hold).pipe(
        Effect.tap(() => Checkpoints.handOver(db)),
        Effect.catch((error) =>
          Effect.logWarning("the media keeper works on the service's thread: its worker didn't start", {
            cause: String(error.cause),
          }).pipe(Effect.as(here)),
        ),
      )
    })

    // What a round removes doesn't come back, so subagents' chats keep their pictures until the setting is read again.
    const subagentAge = Effect.gen(function* () {
      if (yield* refused(SETTING)) return Infinity
      // Each document may set its own part of `media`.
      const days = (yield* config.entries())
        .flatMap((entry) => (entry.type === "document" ? [entry.info.media?.[SETTING]] : []))
        .findLast((days) => days !== undefined)
      return days === undefined ? MediaExpiry.AGE : days * DAY
    })

    // Before the move, so the pictures of chats already past their age are never written to files. None once the
    // subagents' age changed: the worker then waits before its next chat, holding nothing, until its scope stops it.
    const expire = (work: MediaWorker.Handle, subagents: number, known: MediaExpiry.Persons) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const changed = yield* Deferred.make<void>()
        const before = between.pipe(
          Effect.andThen(subagentAge),
          Effect.flatMap((age) =>
            age === subagents ? Effect.void : Deferred.succeed(changed, undefined).pipe(Effect.andThen(Effect.never)),
          ),
        )
        return yield* work
          .expire(now, subagents, known, before)
          .pipe(Effect.asSome, Effect.raceFirst(Deferred.await(changed).pipe(Effect.as(Option.none()))))
      })

    const move = (work: MediaWorker.Handle) =>
      Effect.gen(function* () {
        if (!folder || (yield* kv.get(MOVED)) !== undefined) return
        const started = yield* Clock.currentTimeMillis
        yield* Effect.logInfo("moving stored media out of the database into files", { folder })
        const moved = yield* work.move(between)
        const at = yield* Clock.currentTimeMillis
        yield* kv.set(MOVED, { at, ...moved })
        yield* Effect.logInfo("moved stored media into files", { ...moved, ms: at - started })
      })

    const sweep = Effect.gen(function* () {
      if (!folder) return
      const before = (yield* Clock.currentTimeMillis) - LEFTOVER_AGE
      const files = yield* Effect.promise(() => MediaFiles.list(folder))
      yield* Effect.forEach(files.leftovers, (file) => Effect.promise(() => MediaFiles.removeLeftover(file, before)), {
        discard: true,
      })
      for (const batch of DatabaseBatch.batches(files.hashes, 1)) {
        const named = new Set(
          (yield* db
            .select({ hash: LegacyBlobTable.hash })
            .from(LegacyBlobTable)
            .where(inArray(LegacyBlobTable.hash, batch))
            .all()
            .pipe(Effect.orDie)).map((row) => row.hash),
        )
        yield* Effect.forEach(
          batch.filter((hash) => !named.has(hash)),
          (hash) => Effect.promise(() => MediaFiles.remove(folder, hash, before)),
          { discard: true },
        )
      }
    })

    return Service.of({
      run: Effect.gen(function* () {
        const state = { first: true, persons: new Map() as MediaExpiry.Persons }
        const updated = yield* Queue.sliding<void>(1)
        yield* bus.subscribe(Event.Updated).pipe(
          Stream.runForEach(() => Queue.offer(updated, undefined)),
          Effect.forkScoped({ startImmediately: true }),
        )
        // No polling: each round sleeps until the next chat reaches its age, or as long as one made now has to its own,
        // unless the subagents' age changes before.
        while (true) {
          const subagents = yield* subagentAge
          if (subagents === Infinity)
            yield* Effect.logWarning(
              `the global config can't be read whole: subagents' chats keep their pictures until media.${SETTING} is known`,
            )
          const round = yield* Effect.scoped(
            Effect.gen(function* () {
              const work = yield* rows
              const next = yield* logged("remove the pictures of old chats", expire(work, subagents, state.persons))
              if (next && Option.isNone(next)) return next
              if (state.first) yield* logged("move stored media into files", move(work))
              return next
            }),
          )
          if (round && Option.isNone(round)) continue
          const next = round?.value.next
          if (round) state.persons = round.value.persons
          state.first = false
          yield* logged("delete leftover media files", sweep)
          const now = yield* Clock.currentTimeMillis
          const longest = Math.min(MediaExpiry.AGE, subagents)
          yield* Effect.sleep(Duration.millis(Math.max(0, Math.min((next ?? Infinity) - now, longest)))).pipe(
            Effect.raceFirst(
              Queue.take(updated).pipe(
                Effect.andThen(subagentAge),
                Effect.repeat({ until: (age) => age !== subagents }),
              ),
            ),
          )
          yield* between
        }
      }).pipe(Effect.scoped),
    })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [Database.node, KV.node, SessionContinuity.node, ConfigGlobal.node, Bus.node],
})
