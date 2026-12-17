export * as StoreThread from "./store-thread.js"

import type { Worker } from "node:worker_threads"
import type { SqliteClient } from "@effect/sql-sqlite-bun"
import { Context, Duration, Effect, Layer, Semaphore, Stream } from "effect"
import { Reactivity } from "effect/reactivity"
import { SqlClient, Statement } from "effect/sql"
import type { SqlConnection } from "effect/sql"
import { classifySqliteError, ConnectionError, SqlError } from "effect/sql/SqlError"
import type { Failure, Reply, Request, Start } from "./store-worker.js"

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

    // Replies come in the order of the requests, so each answers the oldest one waiting.
    const waiting: Array<(reply: Reply) => void> = []
    const state = { inTransaction: false, stopped: undefined as SqlError | undefined }
    const stop = (cause: unknown) => {
      if (state.stopped || closing.has(thread)) return
      const error = new SqlError({
        reason: new ConnectionError({ message: "The store thread stopped", operation: "execute", cause }),
      })
      state.stopped = error
      thread.unref()
      for (const resume of waiting.splice(0)) resume({ _tag: "Failed", failure: stoppedFailure, inTransaction: false })
      onStop(error)
    }
    // A reply resumes its statement's fiber after the message event, never inside it: Bun dispatches no other message
    // while a handler runs, so code that ran from there and then waited inside a nested run of the event loop (bun:test's
    // `expect(…).rejects` does) would never see its next statement's reply.
    thread.on("message", (reply: Reply) => {
      const resume = waiting.shift()
      if (waiting.length === 0) thread.unref()
      setImmediate(() => resume?.(reply))
    })
    thread.on("error", (error) => stop(error))
    thread.on("messageerror", (error) => stop(error))
    thread.on("exit", (code) => stop(new Error(`the store thread exited with code ${code}`)))

    const run = (sql: string, params: ReadonlyArray<unknown>, values: boolean, operation: string) =>
      Effect.withFiber<Array<any>, SqlError>((fiber) => {
        if (state.stopped) return Effect.fail(state.stopped)
        const safeIntegers = Context.get(fiber.context, SqlClient.SafeIntegers)
        return Effect.uninterruptible(
          Effect.callback<Array<any>, SqlError>((resume) => {
            waiting.push((reply) => {
              if (reply._tag === "Rows") {
                state.inTransaction = reply.inTransaction
                return resume(Effect.succeed(reply.rows as Array<any>))
              }
              if (reply._tag !== "Failed") return resume(Effect.die(new Error(`unexpected ${reply._tag}`)))
              if (state.stopped) return resume(Effect.fail(state.stopped))
              state.inTransaction = reply.inTransaction
              const cause = new SqliteFailure(reply.failure)
              resume(
                Effect.fail(
                  new SqlError({
                    reason: classifySqliteError(cause, { message: "Failed to execute statement", operation }),
                  }),
                ),
              )
            })
            thread.ref()
            thread.postMessage({ _tag: "Run", sql, params, values, safeIntegers } satisfies Request)
          }),
        )
      })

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
    const acquirers = SqlClient.makeSqliteAcquirers({
      connection: Effect.succeed(connection),
      semaphore: yield* Semaphore.make(1),
      isTransaction: () => state.inTransaction,
    })
    const client = yield* SqlClient.make({
      ...acquirers,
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
      if (ready._tag === "Unopened") throw new Unopened(ready.failure, ready.stage)
      throw new Error(`unexpected ${ready._tag}`)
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
    thread.postMessage({ _tag: "Close" } satisfies Request)
  })

// The service can't go on without its store: it logs why and exits, and starts again as after any crash.
const stopService = (context: Context.Context<never>) => (error: SqlError) =>
  void Effect.runPromiseWith(context)(
    Effect.logFatal("the store thread stopped: the service stops and starts again", { cause: error.reason.cause }),
  ).finally(() => process.exit(1))
