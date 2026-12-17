export * as StoreThread from "./store-thread.js"

import type { Worker } from "node:worker_threads"
import type { SqliteClient } from "@effect/sql-sqlite-bun"
import { Context, Duration, Effect, type Fiber, Layer, Semaphore, Stream } from "effect"
import { Reactivity } from "effect/reactivity"
import { SqlClient, Statement } from "effect/sql"
import type { SqlConnection } from "effect/sql"
import { classifySqliteError, ConnectionError, SqlError } from "effect/sql/SqlError"
import {
  type Answer,
  type Failure,
  type Reply,
  type Request,
  SAFE_INTEGERS,
  type Start,
  VALUES,
} from "./store-worker.js"

// openforge (spec database-off-main-thread): the service's client of a store file whose statements all run on the
// store thread (store-worker.ts). The client is @effect/sql-sqlite-bun's, but each statement is a round trip: it is
// sent to the thread, and the main thread goes on with other work until its rows come back. Statements are sent and
// answered in order, one at a time on the one connection, as before; a transaction holds that connection until it
// ends. A round trip, once sent, is waited for whatever interrupts its fiber, as a synchronous statement was.

export interface Options {
  /** The store thread's entrypoint: `store-worker.js` beside this module, a sibling of index.js in a build. */
  readonly url?: URL
  /** Told once when the thread dies. The service's default stops the service, which then starts again. */
  readonly onStop?: (error: SqlError) => void
}

export interface Client extends SqlClient.SqlClient {
  readonly thread: Worker
}

/** A storage error rebuilt from the thread's, with the same name, message and SQLite result code. */
export class SqliteFailure extends Error {
  readonly code?: string
  readonly errno?: number
  readonly byteOffset?: number
  constructor(failure: Failure) {
    super(failure.message)
    this.name = failure.name
    this.code = failure.code
    this.errno = failure.errno
    this.byteOffset = failure.byteOffset
  }
}

/** How long a closed store gets to finish its statement and close its connection. */
const CLOSE_MILLIS = 5_000

const MAX_BUSY_TIMEOUT = 2_147_483_647

export const make = (config: SqliteClient.SqliteClientConfig, options: Options = {}) =>
  Effect.gen(function* () {
    const readonly = config.readonly === true
    const start: Start = {
      filename: config.filename,
      readonly,
      readwrite: readonly ? false : (config.readwrite ?? true),
      create: readonly ? false : (config.create ?? true),
      disableWAL: config.disableWAL === true,
      busyTimeout: Math.min(
        MAX_BUSY_TIMEOUT,
        Math.max(0, Math.round(Duration.toMillis(config.busyTimeout ?? Duration.seconds(5)))),
      ),
    }
    const thread = yield* Effect.acquireRelease(spawn(start, options.url), close)
    const onStop = options.onStop ?? stopService(yield* Effect.context<never>())

    // Replies come in the order of the requests, so each answers the oldest one sent.
    const sent: Array<Slot> = []
    const state = { inTransaction: false, stopped: undefined as SqlError | undefined }
    const stop = (cause: unknown) => {
      if (state.stopped || closing.has(thread)) return
      const error = new SqlError({
        reason: new ConnectionError({ message: "The store thread stopped", operation: "execute", cause }),
      })
      state.stopped = error
      thread.unref()
      for (const slot of sent.splice(0)) answer(slot, [null, false, stoppedFailure])
      onStop(error)
    }
    // Replies resume their statements' fibers after the message event, never inside it: Bun dispatches no other message
    // while a handler runs, so code that ran from there and then waited inside a nested run of the event loop (bun:test's
    // `expect(…).rejects` does) would never see its next statement's reply. The replies that came meanwhile go together.
    const arrived: Array<[Slot, Answer]> = []
    const deliver = () => {
      for (const [slot, reply] of arrived.splice(0)) answer(slot, reply)
    }
    thread.on("message", (reply: Answer) => {
      const slot = sent.shift()
      if (!slot) return
      state.inTransaction = reply[1]
      if (sent.length === 0) thread.unref()
      if (arrived.push([slot, reply]) === 1) setImmediate(deliver)
    })
    thread.on("error", (error) => stop(error))
    thread.on("messageerror", (error) => stop(error))
    thread.on("exit", (code) => stop(new Error(`the store thread exited with code ${code}`)))

    const answer = (slot: Slot, reply: Answer) => {
      slot.reply = reply
      slot.resume?.(reply)
    }
    // Sends a statement; its slot gets the reply.
    const send = (request: NonNullable<Request>): Slot => {
      const slot: Slot = {}
      if (sent.push(slot) === 1) thread.ref()
      thread.postMessage(request)
      return slot
    }
    const rowsOf = (slot: Slot, operation: string) =>
      Effect.callback<Array<any>, SqlError>((resume) => {
        const settle = (reply: Answer) => {
          if (reply[0] !== null) return resume(Effect.succeed(reply[0] as Array<any>))
          if (state.stopped) return resume(Effect.fail(state.stopped))
          const cause = new SqliteFailure(reply[2])
          resume(
            Effect.fail(
              new SqlError({
                reason: classifySqliteError(cause, { message: "Failed to execute statement", operation }),
              }),
            ),
          )
        }
        if (slot.reply) return settle(slot.reply)
        slot.resume = settle
      })
    const request = (
      fiber: Fiber.Fiber<unknown, unknown>,
      sql: string,
      params: ReadonlyArray<unknown>,
      values: boolean,
    ): NonNullable<Request> => [
      sql,
      params,
      (values ? VALUES : 0) | (Context.get(fiber.context, SqlClient.SafeIntegers) ? SAFE_INTEGERS : 0),
    ]

    // On the connection a transaction or a reservation holds: sent at once, and its rows waited for whatever
    // interrupts the fiber, as a synchronous statement was.
    const held = (sql: string, params: ReadonlyArray<unknown>, values: boolean, operation: string) =>
      Effect.withFiber<Array<any>, SqlError>((fiber) =>
        state.stopped
          ? Effect.fail(state.stopped)
          : Effect.uninterruptible(Effect.suspend(() => rowsOf(send(request(fiber, sql, params, values)), operation))),
      )
    // A statement of its own: sent once no transaction or reservation holds the connection, which is then free again
    // at once. The thread runs statements in the order sent, so the next one can go while this one runs.
    const permit = yield* Semaphore.make(1)
    const borrowed = (sql: string, params: ReadonlyArray<unknown>, values: boolean, operation: string) =>
      Effect.withFiber<Array<any>, SqlError>((fiber) => {
        const slot: { sent?: Slot } = {}
        return permit
          .withPermit(
            Effect.sync(() => {
              if (!state.stopped) slot.sent = send(request(fiber, sql, params, values))
            }),
          )
          .pipe(
            Effect.andThen(
              Effect.suspend(() =>
                slot.sent ? Effect.uninterruptible(rowsOf(slot.sent, operation)) : Effect.fail(state.stopped!),
              ),
            ),
          )
      })

    const connectionOf = (run: typeof held): SqlConnection.Connection => {
      const connection: SqlConnection.Connection = {
        execute: (sql, params, transformRows) => {
          const rows = run(sql, params, false, "execute")
          return transformRows ? Effect.map(rows, transformRows) : rows
        },
        executeRaw: (sql, params) => run(sql, params, false, "execute"),
        executeValues: (sql, params) => run(sql, params, true, "executeValues"),
        executeValuesUnprepared: (sql, params) => run(sql, params, true, "executeValues"),
        executeUnprepared: (sql, params, transformRows) => connection.execute(sql, params, transformRows),
        executeStream: () => Stream.die("executeStream not implemented"),
      }
      return connection
    }
    const acquirers = SqlClient.makeSqliteAcquirers({
      connection: Effect.succeed(connectionOf(held)),
      semaphore: permit,
      isTransaction: () => state.inTransaction,
    })
    const pipelined = connectionOf(borrowed)
    // A connection left in a transaction (a statement BEGIN of its own) keeps its statements one at a time.
    const borrower: SqlConnection.Borrower = (f) => (state.inTransaction ? acquirers.borrower(f) : f(pipelined))
    const client = yield* SqlClient.make({
      ...acquirers,
      borrower,
      driver: "sqlite-bun",
      compiler: Statement.makeCompilerSqlite(config.transformQueryNames),
      releaseSavepoint: (name) => `RELEASE SAVEPOINT ${name}`,
      beginTransaction: readonly ? "BEGIN" : "BEGIN IMMEDIATE",
      spanAttributes: [
        ...(config.spanAttributes ? Object.entries(config.spanAttributes) : []),
        ["db.system.name", "sqlite"],
      ],
      transformRows: config.transformResultNames
        ? Statement.defaultTransforms(config.transformResultNames).array
        : undefined,
    })
    return Object.assign(client, { thread }) satisfies Client
  })

export const layer = (
  config: SqliteClient.SqliteClientConfig,
  options?: Options,
): Layer.Layer<SqlClient.SqlClient, SqlError> =>
  Layer.effect(SqlClient.SqlClient, make(config, options)).pipe(Layer.provide(Reactivity.layer))

/** The SQLite result code of a storage error rebuilt from the thread's. */
export const resultCode = (cause: unknown) => (cause instanceof SqliteFailure ? cause.errno : undefined)

type Slot = { reply?: Answer; resume?: (reply: Answer) => void }

const stoppedFailure: Failure = { name: "Error", message: "The store thread stopped" }

// Resolves once the thread has opened the store; a store it can't open fails as it does on the main thread.
const spawn = (start: Start, url = new URL("./store-worker.js", import.meta.url)) =>
  Effect.tryPromise({
    try: async () => {
      const { Worker } = await import("node:worker_threads")
      const thread = new Worker(url, { workerData: start })
      const ready = await new Promise<Reply>((resolve, reject) => {
        thread.once("message", resolve)
        thread.once("error", reject)
        thread.once("exit", (code) => reject(new Error(`the store thread exited with code ${code}`)))
      }).finally(() => thread.removeAllListeners())
      if (ready._tag === "Ready") {
        thread.once("exit", () => exited.add(thread))
        thread.unref()
        return thread
      }
      void thread.terminate()
      throw new Unopened(ready.failure, ready.stage)
    },
    catch: (cause) =>
      cause instanceof Unopened
        ? new SqlError({
            reason: classifySqliteError(new SqliteFailure(cause.failure), {
              message: cause.stage === "open" ? "Failed to open database" : "Failed to configure database",
              operation: "connect",
            }),
          })
        : new SqlError({
            reason: new ConnectionError({ message: "The store thread didn't start", operation: "connect", cause }),
          }),
  })

class Unopened {
  constructor(
    readonly failure: Failure,
    readonly stage: "open" | "configure",
  ) {}
}

const closing = new WeakSet<Worker>()
const exited = new WeakSet<Worker>()

// The thread closes the connection after the statements already sent. It is never terminated while it may hold a
// transaction, since SQLite keeps the locks of a connection that was never closed; one that doesn't end in time is left
// to end with the process.
const close = (thread: Worker) =>
  Effect.callback<void>((resume) => {
    closing.add(thread)
    if (exited.has(thread)) return resume(Effect.void)
    const timer = setTimeout(() => {
      thread.unref()
      resume(Effect.void)
    }, CLOSE_MILLIS)
    thread.once("exit", () => {
      clearTimeout(timer)
      resume(Effect.void)
    })
    thread.ref()
    thread.postMessage(null satisfies Request)
  })

// The service can't go on without its store: it logs why and exits, and starts again as after any crash.
const stopService = (context: Context.Context<never>) => (error: SqlError) =>
  void Effect.runPromiseWith(context)(
    Effect.logFatal("the store thread stopped: the service stops and starts again", { cause: error.reason.cause }),
  ).finally(() => process.exit(1))
