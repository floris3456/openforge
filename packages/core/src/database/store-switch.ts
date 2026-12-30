export * as StoreSwitch from "./store-switch.js"

import type { Worker } from "node:worker_threads"
import { SqliteClient } from "@effect/sql-sqlite-bun"
import { Context, Effect, Exit, Layer, Option, Scope, Semaphore } from "effect"
import { Reactivity } from "effect/reactivity"
import { SqlClient, Statement } from "effect/sql"
import type { SqlConnection } from "effect/sql"
import type { SqlError } from "effect/sql/SqlError"
import { EventCall } from "../event/store-call.js"
import { OwnThread } from "./own-thread.js"
import { StatementWaits } from "./statement-waits.js"
import { StepReads } from "./step-reads.js"
import { StoreApart } from "./store-apart.js"
import { StoreThread } from "./store-thread.js"
import { StoreUnit } from "./store-unit.js"

// openforge (spec database-off-main-thread): the service's one SQL client of a store file, whose statements run on this
// thread, on upstream's connection, or on a thread of their own (StoreThread). `OwnThread.use` changes the place while
// the store is in use. There is one permit for both, so only one of the two ever runs the store's statements: the new
// connection opens beside the old one, takes the permit once the running transaction or statement gives it back, waits
// for what was sent already, and only then the next statement goes to it. So statements keep their order, a transaction
// stays where it began, and what was confirmed is in the file before anything runs at the new place.
//
// Beside a store thread runs another one, on a connection that only reads (workspace task tsyscqmr6h05). A chat's whole
// history (`StoreUnit.wholeOf`) that was not read lately comes from the disk, for a second or more, and is read there, so
// that no other chat's statement waits for it. One read lately is in memory and goes along with the turn's events as
// before. Long reads that no message waits for (`StoreApart`) go there too. Until the other thread is ready, or without it, all are read on the store's own thread.

export interface Options {
  /** Told once when the thread in use dies. The service's default stops the service, which then starts again. */
  readonly onStop?: (error: SqlError) => void
}

export interface Client extends SqlClient.SqlClient {
  /** The store's own thread while it has one. */
  readonly thread: Worker | undefined
  /** The thread beside it that only reads, once it is ready. */
  readonly reader: Worker | undefined
}

type Held = SqlConnection.Connection & { readonly isTransaction: () => boolean }

interface Place {
  readonly connection: Held
  readonly link?: StoreThread.Link
  readonly reader?: Reader
  readonly scope: Scope.Closeable
}

interface Reader {
  link?: StoreThread.Link
  readonly scope: Scope.Closeable
}

/** For how long after a chat's history was read it counts as in memory. */
const LATELY_MS = 10 * 60_000

/** What belongs to a connection and not to the file: the next one takes it over (`Database.layer` sets it once). */
const OF_CONNECTION = ["busy_timeout", "synchronous", "cache_size", "foreign_keys"]

export const make = (config: SqliteClient.SqliteClientConfig, options: Options = {}) =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope
    const reactivity = yield* Reactivity.Reactivity
    const permit = Semaphore.makeUnsafe(1)
    const onStop = options.onStop ?? StoreThread.stopService(yield* Effect.context<never>())

    const here = Effect.map(
      SqliteClient.make(config).pipe(
        Effect.provideService(Reactivity.Reactivity, reactivity),
        Effect.flatMap((client) => Effect.scoped(client.reserve)),
      ),
      (connection) => ({ connection: connection as Held }),
    )
    const elsewhere: StoreThread.Options["elsewhere"] = (sql, params, values) =>
      acquirers.borrower((connection) =>
        values ? connection.executeValues(sql, params) : connection.execute(sql, params, undefined),
      )
    // When each chat's whole history was last read.
    const reads = new Map<string, number>()
    /** The other thread, for a chat's whole history that was not read lately; notes that it is read now. */
    const fromDisk = (call: StoreUnit.Call) => {
      const sessionID = StoreUnit.wholeOf(call)
      if (sessionID === undefined) return undefined
      const last = reads.get(sessionID)
      const link = state.place.reader?.link
      if (last === undefined || performance.now() - last > LATELY_MS) return link?.usable() ? link : undefined
      reads.set(sessionID, performance.now())
      return undefined
    }
    const there = Effect.gen(function* () {
      const link: StoreThread.Link = yield* StoreThread.open(config, {
        permit,
        // One that dies before it is in use only fails its opening.
        onStop: (error) => state.place.link === link && onStop(error),
        elsewhere,
        apart: (call) => fromDisk(call) !== undefined,
      })
      const reader: Reader = { scope: yield* Scope.fork(scope) }
      yield* Effect.addFinalizer(() => Effect.forkIn(Scope.close(reader.scope, Exit.void), scope))
      yield* StoreThread.open(
        { ...config, readonly: true },
        {
          permit: Semaphore.makeUnsafe(1),
          onStop: () => void (reader.link = undefined),
          elsewhere,
          place: "reader",
        },
      ).pipe(
        Effect.tap((opened) => opened.warm),
        Effect.tap((opened) => Effect.sync(() => void (reader.link = opened))),
        Effect.catch((error) => Effect.logWarning("whole histories are read on the store's own thread", { error })),
        Scope.provide(reader.scope),
        Effect.forkIn(reader.scope),
      )
      return { connection: link.connection, link, reader }
    })
    const open = (own: boolean): Effect.Effect<Place, SqlError> =>
      Effect.gen(function* () {
        const inner = yield* Scope.fork(scope)
        const place: Omit<Place, "scope"> = yield* (own ? there : here).pipe(
          Scope.provide(inner),
          Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : Scope.close(inner, exit))),
        )
        return { ...place, scope: inner }
      })
    const close = (place: Place) => Scope.close(place.scope, Exit.void)
    const state: { place: Place } = {
      place: yield* open(OwnThread.start.on).pipe(
        Effect.catch((error) =>
          OwnThread.start.on
            ? Effect.logWarning("the store opens on the main thread: its own can't", { error }).pipe(
                Effect.andThen(open(false)),
              )
            : Effect.fail(error),
        ),
      ),
    }

    const acquirers = SqlClient.makeSqliteAcquirers({
      // Asked for once the permit is held.
      connection: Effect.sync(() => state.place.connection),
      semaphore: permit,
      isTransaction: (connection) => connection.isTransaction(),
    })
    // A connection left in a transaction (a statement BEGIN of its own) keeps its statements one at a time.
    const borrower: SqlConnection.Borrower = (f) =>
      Effect.withFiber((fiber) => {
        const { connection, link, reader } = state.place
        if (link && reader?.link?.usable() && Context.get(fiber.context, StoreApart.Reads))
          return Effect.andThen(
            StatementWaits.asking(link.settled),
            StatementWaits.asking(f(reader.link.pipelined), "reader"),
          )
        return StatementWaits.asking(link && !connection.isTransaction() ? f(link.pipelined) : acquirers.borrower(f))
      })
    const client: SqlClient.SqlClient = yield* SqlClient.make({
      ...acquirers,
      borrower,
      transactionAcquirer: Effect.suspend(() => StatementWaits.asking(acquirers.transactionAcquirer)),
      driver: "sqlite-bun",
      compiler: Statement.makeCompilerSqlite(config.transformQueryNames),
      releaseSavepoint: (name) => `RELEASE SAVEPOINT ${name}`,
      beginTransaction: StoreThread.beginOf(config),
      spanAttributes: [
        ...(config.spanAttributes ? Object.entries(config.spanAttributes) : []),
        ["db.system.name", "sqlite"],
      ],
      transformRows: config.transformResultNames
        ? Statement.defaultTransforms(config.transformResultNames).array
        : undefined,
    })

    const takeOver = Effect.fnUntraced(function* (next: Place) {
      const before = state.place
      for (const name of OF_CONNECTION) {
        const [row] = yield* before.connection.executeValues(`PRAGMA ${name}`, [])
        yield* next.connection.execute(`PRAGMA ${name} = ${Number(row![0])}`, [], undefined)
      }
      if (before.link) yield* before.link.retire
      // What a step or a request read at the old place isn't followed at the new one.
      StepReads.unseen()
      state.place = next
      return before
    })
    const switching = Semaphore.makeUnsafe(1)
    const on = () => state.place.link !== undefined
    const use = (own: boolean) =>
      Effect.suspend(() => {
        if (on() === own) return Effect.void
        return Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const next = yield* restore(open(own))
            const before = yield* restore(Effect.andThen(next.link?.warm ?? Effect.void, permit.take(1))).pipe(
              Effect.andThen(Effect.ensuring(takeOver(next), permit.release(1))),
              Effect.onError(() => close(next)),
            )
            yield* close(before)
          }),
        )
      }).pipe(switching.withPermit)

    // A fiber in a transaction of its own keeps its events and its reads in that transaction, statement by statement.
    const available = Effect.withFiber((fiber) =>
      Effect.succeed(
        state.place.link?.usable() === true &&
          Option.isNone(Context.getOption(fiber.context, client.transactionService)),
      ),
    )
    EventCall.offer(client, {
      available,
      run: (...call) =>
        Effect.suspend(() => StatementWaits.asking(state.place.link?.events.run(...call) ?? Effect.succeed(undefined))),
      opened: (...event) => Effect.suspend(() => state.place.link?.events.opened(...event) ?? Effect.void),
    })
    StoreUnit.offer(client, {
      available,
      run: (call) =>
        Effect.suspend(() => {
          const { link } = state.place
          const apart = fromDisk(call)
          const sessionID = StoreUnit.wholeOf(call)
          if (sessionID !== undefined) reads.set(sessionID, performance.now())
          // It sees what was sent before it, as on the one connection.
          if (link && apart)
            return Effect.andThen(
              StatementWaits.asking(link.settled),
              StatementWaits.asking(apart.units.alone(call), "reader"),
            )
          return StatementWaits.asking(link?.units.run(call) ?? Effect.succeed(undefined))
        }),
    })
    OwnThread.offer(client, { on, use })
    return Object.defineProperties(client, {
      thread: { get: () => state.place.link?.thread },
      reader: { get: () => state.place.reader?.link?.thread },
    }) as Client
  })

export const layer = (
  config: SqliteClient.SqliteClientConfig,
  options?: Options,
): Layer.Layer<SqlClient.SqlClient, SqlError> =>
  Layer.effect(SqlClient.SqlClient, make(config, options)).pipe(Layer.provide(Reactivity.layer))
