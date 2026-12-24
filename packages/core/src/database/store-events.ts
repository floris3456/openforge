import type { Database as SqliteDatabase } from "bun:sqlite"
import { Context, Effect, Exit, Layer, ManagedRuntime, Schema, Semaphore, Stream } from "effect"
import { Reactivity } from "effect/reactivity"
import { SqlClient, Statement } from "effect/sql"
import type { SqlConnection } from "effect/sql"
import { classifySqliteError, isSqlError, SqlError } from "effect/sql/SqlError"
import { Durable } from "@opencode/schema/durable-event-manifest"
import { Event } from "@opencode/schema/event"
import { Bus } from "../bus.js"
import { EventCommit } from "../event/commit.js"
import type { EventCall } from "../event/store-call.js"
import { StoredCommit } from "../event/stored-commit.js"
import { CodeModeRepl } from "../codemode/repl.js"
import { MediaFiles } from "../media/files.js"
// Defines the store-only commit steps the thread runs by name.
import "../session/store-commits.js"
// Defines the units the thread runs by name.
import "../session/history.js"
import { SessionEvent } from "../session/event.js"
import { SessionProjector } from "../session/projector.js"
import { Database } from "./database.js"
import { EffectDrizzleSqlite } from "./drizzle.js"
import { StoreUnit } from "./store-unit.js"
import { SAFE_INTEGERS, VALUES, type Answer } from "./store-protocol.js"

// openforge (task evak8bv5tsq2): the store thread's side of an event sent to it whole (EventCall). Loaded the first
// time one comes: the thread's own connection as an @effect/sql client, drizzle over it as the service's Database, and
// the session projectors registered on a bus that only keeps them. An event runs as Bus.publish runs it on the main
// thread: EventCommit.run in a BEGIN IMMEDIATE transaction, at once and synchronously, before the thread's next message.
// Its answer is its sequence; one it declines or that fails is rolled back and answered with none, and the main thread
// runs it itself, so it fails there as it always did, with the same errors. Several of one aggregate run one after the
// other in one transaction: all of them are stored, or none.

// What these do to a chat's scripts, the main thread holds in memory: it runs them itself.
const MAIN: ReadonlySet<Event.Definition> = new Set([
  SessionEvent.Deleted,
  SessionEvent.Forked,
  SessionEvent.RevertEvent.Staged,
  SessionEvent.RevertEvent.Cleared,
  SessionEvent.RevertEvent.Committed,
])

export interface Events {
  readonly run: (calls: ReadonlyArray<EventCall.Call>) => Answer
  readonly unit: (call: StoreUnit.Call) => Answer
}

export const load = async (
  connection: SqliteDatabase,
  file: string,
  execute: (sql: string, params: ReadonlyArray<unknown>, flags: number) => Array<unknown>,
): Promise<Events> => {
  const projectors = new Map<string, Bus.Subscriber[]>()
  // The projectors' layer asks the bus to keep them, and subscribes for what it publishes after a commit, which the
  // main thread's own projector layer does: here nothing is ever published.
  const bus = {
    project: (definition: Event.Definition, projector: Bus.Subscriber) =>
      Effect.sync(() => {
        if (MAIN.has(definition)) return Effect.void
        const key = definition.durable
          ? Event.versionedType(definition.type, definition.durable.version)
          : definition.type
        projectors.set(key, [...(projectors.get(key) ?? []), projector])
        return Effect.void
      }),
    subscribe: () => Stream.never,
  } as unknown as Bus.Interface
  // A run may touch the connection only while it runs: one whose transaction waits is declined and goes on alone, and
  // its later statements, the ROLLBACK or COMMIT of its transaction among them, would land in another transaction on
  // this connection. Refused, they end it.
  const gate = { open: false }
  const client = Layer.effect(SqlClient.SqlClient, makeClient(connection, execute, gate)).pipe(
    Layer.provide(Reactivity.layer),
  )
  const database = Layer.effect(
    Database.Service,
    Effect.gen(function* () {
      const db = yield* EffectDrizzleSqlite.makeWithDefaults()
      MediaFiles.register(db, MediaFiles.folderFor(file), file)
      return { db }
    }),
  ).pipe(Layer.provide(client))
  const runtime = ManagedRuntime.make(
    SessionProjector.layer.pipe(
      Layer.provideMerge(database),
      Layer.provide(Layer.succeed(Bus.Service, bus)),
      Layer.provide(Layer.succeed(CodeModeRepl.Service, {} as CodeModeRepl.Interface)),
    ),
  )
  const db = (await runtime.runPromise(Database.Service)).db
  // Runs what may touch the connection now, at once: one that waits is over for the store.
  const atOnce = <A, E>(effect: Effect.Effect<A, E>) => {
    gate.open = true
    const exit = runtime.runSyncExit(effect)
    gate.open = false
    // A transaction that suspended would let the thread's next message run inside it: it is undone at once.
    if (connection.inTransaction) connection.run("ROLLBACK")
    return exit
  }
  return {
    unit: (call) => {
      const body = StoreUnit.bodyOf(call.name)
      if (!body) return [[], false]
      const exit = atOnce(
        db.transaction(() => body(db, ...(call.args as ReadonlyArray<never>)), { behavior: "deferred" }),
      )
      return [Exit.isSuccess(exit) ? [exit.value] : [], false]
    },
    run: (calls) => {
      // An event whose projectors aren't all here (a type it doesn't know, or one projected elsewhere too) is declined:
      // no rows, and the main thread runs it.
      const events = calls.map((call) => {
        const definition = Durable.get(call.type)
        const list = definition?.durable ? (projectors.get(call.type) ?? []) : undefined
        if (!definition?.durable || list?.length !== call.projectors) return undefined
        const event = {
          id: call.id,
          created: call.created,
          type: definition.type,
          ...(call.location ? { location: call.location } : {}),
          ...(call.metadata ? { metadata: call.metadata } : {}),
          data: Schema.decodeUnknownSync(definition.data)(call.data),
        } as Event.Payload
        return EventCommit.run(db, {
          definition,
          event,
          encoded: call.data as Record<string, unknown>,
          aggregateID: call.aggregateID,
          persist: call.persist,
          projectors: list,
          prepareRoutes: () => Effect.void,
          ...(call.commit ? { commit: () => StoredCommit.run(db, call.commit!) } : {}),
          ...(call.check ? { check: () => StoredCommit.run(db, call.check!) } : {}),
        })
      })
      if (!events.every((event) => event !== undefined)) return [[], false]
      const exit = atOnce(
        db
          .transaction(() => Effect.forEach(events, (event) => event), { behavior: "immediate" })
          .pipe(Effect.catchIf(isSqlError, Effect.die)),
      )
      return [Exit.isSuccess(exit) ? exit.value.map((committed) => committed!.seq) : [], false]
    },
  }
}

// The thread's connection as an @effect/sql client: every statement runs at once on it, as @effect/sql-sqlite-bun's do.
const makeClient = (
  connection: SqliteDatabase,
  execute: (sql: string, params: ReadonlyArray<unknown>, flags: number) => Array<unknown>,
  gate: { readonly open: boolean },
) =>
  Effect.gen(function* () {
    const run = (sql: string, params: ReadonlyArray<unknown>, values: boolean, operation: string) =>
      Effect.withFiber<Array<any>, SqlError>((fiber) =>
        Effect.try({
          try: () => {
            if (!gate.open) throw new Error("a declined event's run touched the store after it was declined")
            return execute(
              sql,
              params,
              (values ? VALUES : 0) | (Context.get(fiber.context, SqlClient.SafeIntegers) ? SAFE_INTEGERS : 0),
            ) as Array<any>
          },
          catch: (cause) =>
            new SqlError({ reason: classifySqliteError(cause, { message: "Failed to execute statement", operation }) }),
        }),
      )
    const sqlConnection: SqlConnection.Connection = {
      execute: (sql, params, transformRows) => {
        const rows = run(sql, params, false, "execute")
        return transformRows ? Effect.map(rows, transformRows) : rows
      },
      executeRaw: (sql, params) => run(sql, params, false, "execute"),
      executeValues: (sql, params) => run(sql, params, true, "executeValues"),
      executeValuesUnprepared: (sql, params) => run(sql, params, true, "executeValues"),
      executeUnprepared: (sql, params, transformRows) => sqlConnection.execute(sql, params, transformRows),
      executeStream: () => Stream.die("executeStream not implemented"),
    }
    const acquirers = SqlClient.makeSqliteAcquirers({
      connection: Effect.succeed(sqlConnection),
      semaphore: Semaphore.makeUnsafe(1),
      isTransaction: () => connection.inTransaction,
    })
    return yield* SqlClient.make({
      ...acquirers,
      driver: "sqlite-bun",
      compiler: Statement.makeCompilerSqlite(),
      releaseSavepoint: (name) => `RELEASE SAVEPOINT ${name}`,
      beginTransaction: "BEGIN IMMEDIATE",
      spanAttributes: [["db.system.name", "sqlite"]],
    })
  })
