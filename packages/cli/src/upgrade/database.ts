// The database copies a release switch makes and restores. The CLI must not depend on Core, so this reads
// the database's own `migration` journal with SQLite directly instead of asking Core for its migrations.

import type { Database } from "bun:sqlite"
import { Context, Deferred, Effect, Exit, FileSystem, Option, Queue } from "effect"
import { randomUUID } from "node:crypto"
import path from "node:path"
import { errorMessage } from "../util/error"
import type { Copied, Finished, Go, Options, Reply, Request } from "./database-worker"
import { UpgradeError } from "./release"

// `-whole` belongs to a copy that is being folded (see database-worker.ts); it goes first, so it never outlives one.
const sidecars = ["-whole", "-wal", "-shm", "-journal"]

/**
 * The folder for files no longer needed, which the background service empties without holding anything up (removal.ts).
 * Without one they go at once, in the steps `discard` takes.
 */
export const Old = Context.Reference<string | undefined>("@opencode/cli/ReleaseDatabase/Old", {
  defaultValue: () => undefined,
})

/** The first part of a copy (see `prepare`), and its second and third. */
export type Prepared = Copied & {
  readonly finish: Effect.Effect<Finished, UpgradeError>
  readonly fold: Effect.Effect<void, UpgradeError, FileSystem.FileSystem>
}

/**
 * Copies `database` to `target` while the service still runs and writes to it; undefined when there is no database.
 * `finish`, once the service has stopped, adds what was written meanwhile: the copy then holds exactly what the service
 * left, on the disk, whatever happens after. Its time follows what was written since `prepare`, not the database's size
 * (see database-worker.ts). `fold` puts it at `target`, as one file, and lets go of `database`: it can wait until the
 * next service runs, but comes before anything replaces `database` or uses `target`. The scope's end drops a copy that
 * was not finished; one that was not folded stays for `foldLeft`.
 */
export const prepare = Effect.fn("upgrade.database.prepare")(function* (
  database: string,
  target: string,
  options: Options = {},
) {
  const fs = yield* FileSystem.FileSystem
  if (!(yield* fs.exists(database))) return undefined
  const partial = `${target}.partial`
  yield* fs.makeDirectory(path.dirname(target), { recursive: true })
  yield* remove(partial)
  // What a switch that was cut off left, removed here, while no chat waits for it.
  yield* Effect.forEach([target, database], (file) => letGo(`${file}.replaced`))
  // A copy can be as large as the database, so one that isn't finished never stays.
  let finished = false
  yield* Effect.addFinalizer(() => (finished ? Effect.void : remove(partial).pipe(Effect.ignore)))
  const job = yield* start({ type: "copy", from: database, to: partial, ...options })
  const copied = yield* job.reply("copied")
  // The copy from when this release was left before is out of date since it runs again. It goes now, so that nothing
  // can take it for the new one, in steps at the end of the scope.
  if (yield* fs.exists(target)) {
    const old = `${target}.replaced`
    yield* Effect.addFinalizer(() => letGo(old))
    yield* fs.rename(target, old)
  }
  return {
    cloned: copied.cloned,
    bytes: copied.bytes,
    finish: Effect.gen(function* () {
      job.post("finish")
      const reply = yield* job.reply("finished")
      finished = true
      return { log: reply.log, mostlyFree: reply.mostlyFree }
    }),
    fold: Effect.gen(function* () {
      job.post("fold")
      yield* job.reply("done")
      yield* keep(partial, target)
    }),
  } satisfies Prepared
})

const keep = Effect.fnUntraced(function* (partial: string, target: string) {
  const fs = yield* FileSystem.FileSystem
  yield* fs.rename(partial, target).pipe(
    Effect.andThen(remove(partial)),
    Effect.mapError((cause) => new UpgradeError({ reason: `could not keep the copy ${target}: ${cause.message}` })),
  )
})

/**
 * Folds the copy for `target` that a switch finished but was cut off before it folded, by a power cut above all. Under
 * the switch lock, before anything reads `target`.
 */
export const foldLeft = Effect.fn("upgrade.database.fold-left")(function* (target: string) {
  const fs = yield* FileSystem.FileSystem
  const partial = `${target}.partial`
  if (!(yield* fs.exists(partial))) return
  const whole = yield* Effect.scoped(
    start({ type: "fold", file: partial }).pipe(Effect.flatMap((job) => job.reply("folded"))),
  )
  if (whole.whole) yield* keep(partial, target)
})

/** `prepare` and all that follows at once, for a database no service uses. False when there is no database. */
export const copy = (database: string, target: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const prepared = yield* prepare(database, target)
      if (prepared) yield* prepared.finish.pipe(Effect.andThen(prepared.fold))
      return prepared !== undefined
    }),
  )

/**
 * openforge (spec pictures-files): replaces a database whose pages are mostly free with a compact one, so the pages rows
 * let go of, such as the pictures that moved to files, go back to the disk. Every process using the database must have
 * stopped. The sizes before and after.
 */
export const shrink = Effect.fn("upgrade.database.shrink")(function* (database: string) {
  const fs = yield* FileSystem.FileSystem
  const compact = `${database}.restore`
  const from = Number((yield* fs.stat(database)).size)
  yield* remove(compact)
  yield* run({ type: "statement", file: database, sql: "VACUUM INTO ?", params: [compact] }).pipe(
    Effect.tapError(() => remove(compact).pipe(Effect.ignore)),
  )
  yield* use(compact, database)
  return { from, to: Number((yield* fs.stat(database)).size) }
})

/** Copies `source`, a finished copy, next to `database`, for `use`. */
export const stage = Effect.fn("upgrade.database.stage")(function* (
  source: string,
  database: string,
  options: Options = {},
) {
  const staged = `${database}.restore`
  yield* remove(staged)
  yield* Effect.addFinalizer(() => remove(staged).pipe(Effect.ignore))
  yield* run({ type: "file", from: source, to: staged, ...options })
  return staged
})

/** Puts the finished copy `source` in place of `database`. Every process using the database must have stopped. */
export const use = Effect.fn("upgrade.database.use")(function* (source: string, database: string) {
  const fs = yield* FileSystem.FileSystem
  // The sidecars belong to the database being replaced; SQLite would replay its WAL onto the new file.
  yield* Effect.forEach(sidecars, (suffix) => fs.remove(database + suffix, { force: true }))
  yield* replace(source, database)
})

/** Puts the copy `source` in place of `database` and keeps the copy: `stage` and `use` at once. */
export const restore = (source: string, database: string) =>
  Effect.scoped(stage(source, database).pipe(Effect.flatMap((staged) => use(staged, database))))

/**
 * Puts the copy `source` itself in place of `database`, at once and without needing space: for a rollback, whose release
 * makes a new copy when it is left again.
 */
export const putBack = (source: string, database: string) =>
  // Only a database on another file system than the releases can't take the file itself.
  use(source, database).pipe(Effect.catch(() => Effect.scoped(restore(source, database))))

// The file that was at `target` goes at the end of the scope, in steps: removing gigabytes at once would hold up both
// this step and, later, the running service.
const replace = Effect.fnUntraced(function* (source: string, target: string) {
  const fs = yield* FileSystem.FileSystem
  const old = `${target}.replaced`
  yield* fs.remove(old, { force: true })
  // A file system without hard links just drops it.
  yield* fs.link(target, old).pipe(Effect.ignore)
  yield* Effect.addFinalizer(() => letGo(old))
  yield* fs.rename(source, target)
})

/**
 * Removes `file`, a copy or a database that is no longer needed, in steps that don't hold up the running service, each
 * once `between` is done.
 */
export const discard = (file: string, between?: Effect.Effect<void>) =>
  Effect.gen(function* () {
    const job = yield* start({ type: "discard", file, asks: between !== undefined })
    while (between) {
      const reply = yield* job.reply("step", "done")
      if (reply.type === "done") return
      yield* between
      job.post("step")
    }
    yield* job.reply("done")
  }).pipe(Effect.scoped, Effect.ignore)

/** Moves `file`, a file or folder that is no longer needed, into the folder `old`, at once whatever its size. */
export const setAside = Effect.fn("upgrade.database.set-aside")(function* (file: string, old: string) {
  const fs = yield* FileSystem.FileSystem
  yield* fs.makeDirectory(old, { recursive: true, mode: 0o700 })
  yield* fs.rename(file, path.join(old, `${path.basename(file)}.${randomUUID()}`))
})

/** Takes `file` out of the way: into `Old`, or in steps where there is none or it lies on another file system. */
const letGo = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem
  if (!(yield* fs.exists(file).pipe(Effect.orElseSucceed(() => true)))) return
  const old = yield* Old
  if (old !== undefined && Exit.isSuccess(yield* setAside(file, old).pipe(Effect.exit))) return
  yield* discard(file)
})

/**
 * Deletes `database` and its sidecars: for a rollback to a release that ran before any database existed, and for what a
 * copy left.
 */
export const remove = Effect.fn("upgrade.database.remove")(function* (database: string) {
  const fs = yield* FileSystem.FileSystem
  yield* letGo(database)
  yield* Effect.forEach(["", ...sidecars], (suffix) => fs.remove(database + suffix, { force: true }))
})

/** The ids recorded in the database's `migration` journal; undefined when the file does not exist. */
export const migrations = Effect.fn("upgrade.database.migrations")(function* (database: string) {
  const fs = yield* FileSystem.FileSystem
  if (!(yield* fs.exists(database))) return undefined
  return yield* sqlite(database, (db) => {
    const table = db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'migration'").get()
    if (!table) return []
    return db
      .query<{ id: string }, []>("SELECT id FROM migration")
      .all()
      .map((row) => row.id)
  })
})

/** A size in words, for the upgrade log and messages. */
export function amount(bytes: number) {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`
  return `${Math.round(bytes / 1e6)} MB`
}

/** When the copy at `file` was made, or undefined when there is none. */
export const madeAt = Effect.fn("upgrade.database.made-at")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem
  const info = yield* fs.stat(file).pipe(Effect.option)
  return Option.getOrUndefined(Option.flatMap(info, (value) => value.mtime))
})

// bun:sqlite loads only when a switch needs it, so the CLI's startup never pays for it.
function sqlite<A>(file: string, use: (db: Database) => A) {
  return Effect.tryPromise({
    try: async () => {
      const { Database } = await import("bun:sqlite")
      using db = new Database(file)
      return use(db)
    },
    catch: (cause) => new UpgradeError({ reason: `could not use the database ${file}: ${errorMessage(cause)}` }),
  })
}

/** Runs `request` on a thread of its own (database-worker.ts) until it is done. */
function run(request: Request) {
  return Effect.scoped(start(request).pipe(Effect.flatMap((job) => job.reply("done"))))
}

// Starts `request` on its thread. The scope's end drops what still runs and waits until the thread has closed its
// connections: SQLite would keep the locks of one that was cut off.
const start = Effect.fnUntraced(function* (request: Request) {
  const file = request.type === "copy" || request.type === "file" ? request.from : request.file
  const failed = (cause: unknown) =>
    new UpgradeError({ reason: `could not use the database ${file}: ${errorMessage(cause)}` })
  const { Worker } = yield* Effect.promise(() => import("node:worker_threads"))
  const replies = yield* Queue.unbounded<Reply>()
  const ended = yield* Deferred.make<void>()
  const worker = yield* Effect.acquireRelease(
    Effect.try({
      try: () => {
        const worker = new Worker(new URL("./database-worker.js", import.meta.url), { workerData: request })
        const over = (error: string) => {
          Queue.offerUnsafe(replies, { type: "failed", error })
          Deferred.doneUnsafe(ended, Exit.void)
        }
        worker.on("message", (reply: Reply) => Queue.offerUnsafe(replies, reply))
        worker.once("error", (error) => over(errorMessage(error)))
        worker.once("exit", (code) => over(`its worker exited with code ${code}`))
        return worker
      },
      catch: failed,
    }),
    (worker) => Effect.sync(() => worker.postMessage("drop" satisfies Go)).pipe(Effect.andThen(Deferred.await(ended))),
  )
  return {
    post: (go: Go) => worker.postMessage(go),
    /** Its next reply, which must be one of `types`. */
    reply: <Type extends Reply["type"]>(...types: ReadonlyArray<Type>) =>
      Queue.take(replies).pipe(
        Effect.flatMap((reply) => {
          if (types.some((type) => type === reply.type)) return Effect.succeed(reply as Extract<Reply, { type: Type }>)
          if (reply.type !== "failed") return Effect.fail(failed(`its worker replied ${reply.type}`))
          return Effect.fail(reply.full ? new UpgradeError({ reason: reply.error }) : failed(reply.error))
        }),
      ),
  }
})

export * as ReleaseDatabase from "./database"
