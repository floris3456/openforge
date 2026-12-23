/* oxlint-disable */
import { EventLoop } from "@opencode/ai/route"
import { StatementTime } from "../../statement-time.js"
import { Effect, Scheduler } from "effect"
import { BeginTransaction, type SqlClient } from "effect/sql/SqlClient"
import type { SqlError } from "effect/sql/SqlError"
import type { EffectCacheShape } from "drizzle-orm/cache/core/cache-effect"
import type { WithCacheConfig } from "drizzle-orm/cache/core/types"
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors"
import type { EffectLoggerShape } from "drizzle-orm/effect-core/logger"
import type { QueryEffectHKTBase } from "drizzle-orm/effect-core/query-effect"
import { entityKind } from "drizzle-orm/entity"
import type { AnyRelations } from "drizzle-orm/relations"
import type { RelationalQueryMapperConfig } from "drizzle-orm/relations"
import type { Query } from "drizzle-orm/sql/sql"
import type { SQLiteDialect } from "drizzle-orm/sqlite-core/dialect"
import {
  SQLiteEffectPreparedQuery,
  SQLiteEffectSession,
  SQLiteEffectTransaction,
} from "../sqlite-core/effect/session.js"
import type { SelectedFieldsOrdered } from "drizzle-orm/sqlite-core/query-builders/select.types"
import type { PreparedQueryConfig, SQLiteExecuteMethod, SQLiteTransactionConfig } from "drizzle-orm/sqlite-core/session"

export interface EffectSQLiteQueryEffectHKT extends QueryEffectHKTBase {
  readonly error: EffectDrizzleQueryError
  readonly context: never
}

/**
 * A SqlClient whose runtime rejects SQL transaction statements (BEGIN/COMMIT/SAVEPOINT) and
 * manages transactions natively instead — Cloudflare Durable Object SQLite. Producers set
 * `transactionStatements: false` (see `database/sqlite.workerd.ts`) so callers skip SQLite
 * pragmas and `BeginTransaction` overrides.
 */
export interface NativeTransactionSqlClient extends SqlClient {
  readonly transactionStatements: false
}

export function managesTransactionsNatively(client: SqlClient): client is NativeTransactionSqlClient {
  return (client as SqlClient & { readonly transactionStatements?: boolean }).transactionStatements === false
}

export type EffectSQLiteRunResult = readonly never[]

export interface EffectSQLiteSessionOptions {
  logger: EffectLoggerShape
  cache: EffectCacheShape
  useJitMappers?: boolean
}

export class EffectSQLiteSession<TRelations extends AnyRelations> extends SQLiteEffectSession<
  EffectSQLiteQueryEffectHKT,
  EffectSQLiteRunResult,
  TRelations
> {
  static override readonly [entityKind]: string = "EffectSQLiteSession"

  constructor(
    private client: SqlClient,
    dialect: SQLiteDialect,
    protected relations: TRelations,
    private options: EffectSQLiteSessionOptions,
  ) {
    super(dialect)
  }

  override prepareQuery<T extends PreparedQueryConfig = PreparedQueryConfig>(
    query: Query,
    fields: SelectedFieldsOrdered | undefined,
    executeMethod: SQLiteExecuteMethod,
    customResultMapper?: (rows: unknown[][], mapColumnValue?: (value: unknown) => unknown) => unknown,
    queryMetadata?: {
      type: "select" | "update" | "delete" | "insert"
      tables: string[]
    },
    cacheConfig?: WithCacheConfig,
  ): SQLiteEffectPreparedQuery<T, EffectSQLiteQueryEffectHKT> {
    return new SQLiteEffectPreparedQuery<T, EffectSQLiteQueryEffectHKT>(
      (params, method) => this.execute(query, params, method),
      query,
      this.options.logger,
      this.options.cache,
      queryMetadata,
      cacheConfig,
      fields,
      executeMethod,
      this.options.useJitMappers,
      customResultMapper,
      undefined,
      undefined,
      this.isInTransaction(),
    )
  }

  override prepareRelationalQuery<T extends PreparedQueryConfig = PreparedQueryConfig>(
    query: Query,
    fields: SelectedFieldsOrdered | undefined,
    executeMethod: SQLiteExecuteMethod,
    customResultMapper: (rows: Record<string, unknown>[], mapColumnValue?: (value: unknown) => unknown) => unknown,
    config: RelationalQueryMapperConfig,
  ): SQLiteEffectPreparedQuery<T, EffectSQLiteQueryEffectHKT, true> {
    return new SQLiteEffectPreparedQuery<T, EffectSQLiteQueryEffectHKT, true>(
      (params, method) => this.execute(query, params, method),
      query,
      this.options.logger,
      this.options.cache,
      undefined,
      undefined,
      fields,
      executeMethod,
      this.options.useJitMappers,
      customResultMapper,
      true,
      config,
      this.isInTransaction(),
    )
  }

  private execute(query: Query, params: unknown[], method: SQLiteExecuteMethod | "values") {
    const statement = this.client.unsafe(query.sql, params)
    if (method === "values") return inOneGo(afterSlow(statement.values.pipe(Effect.withTracerEnabled(false))))
    if (method === "get")
      return inOneGo(
        afterSlow(
          statement.withoutTransform.pipe(
            Effect.map((rows) => rows[0]),
            Effect.withTracerEnabled(false),
          ),
        ),
      )
    return inOneGo(afterSlow(statement.withoutTransform.pipe(Effect.withTracerEnabled(false))))
  }

  private isInTransaction() {
    return Effect.serviceOption(this.client.transactionService).pipe(Effect.map((option) => option._tag === "Some"))
  }

  // The client's own withTransaction serializes sibling savepoints on the transaction's connection, waits for that
  // connection interruptibly, and skips a rollback once SQLite has already rolled the transaction back itself. Its
  // default BEGIN is the client's: BEGIN IMMEDIATE, so a writer never fails with SQLITE_BUSY_SNAPSHOT on upgrade.
  override transaction<A, E, R>(
    transaction: (tx: EffectSQLiteTransaction<TRelations>) => Effect.Effect<A, E, R>,
    config?: SQLiteTransactionConfig,
  ): Effect.Effect<A, E | SqlError, R> {
    // openforge (task 6aghfbm2zdq2): the transaction holds the one connection, so work in it does not give way.
    const body = Effect.suspend(() =>
      transaction(new EffectSQLiteTransaction(this.dialect, this, this.relations)),
    ).pipe(Effect.provideService(EventLoop.Holding, true))
    // openforge (task 7vj4w2mryg37): nor does Effect put it aside after 2,048 operations (TRANSACTION_OPERATIONS).
    if (config?.behavior === undefined || managesTransactionsNatively(this.client)) {
      return this.client
        .withTransaction(body)
        .pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, TRANSACTION_OPERATIONS))
    }
    return this.client
      .withTransaction(Effect.provideService(body, BeginTransaction, undefined))
      .pipe(
        Effect.provideService(BeginTransaction, `BEGIN ${config.behavior.toUpperCase()}`),
        Effect.provideService(Scheduler.MaxOpsBeforeYield, TRANSACTION_OPERATIONS),
      )
  }
}

export class EffectSQLiteTransaction<TRelations extends AnyRelations> extends SQLiteEffectTransaction<
  EffectSQLiteQueryEffectHKT,
  EffectSQLiteRunResult,
  TRelations
> {
  static override readonly [entityKind]: string = "EffectSQLiteTransaction"
}

/**
 * After how many operations in one go Effect puts a fiber aside inside a transaction. One begins with at most 2,048
 * behind it, so one of up to 2,048 of its own runs through wherever it begins. Counted on 23 Dec 2026: the ordinary ones
 * take 55 to 251, loading 5,000 messages for a step 1,084. Forking a chat of 5,000 messages takes 87,800, which without
 * a limit held the main thread for 210 ms, so there is one.
 */
const TRANSACTION_OPERATIONS = 4_096

/** More than the operations a statement takes from here until it gave the connection back: 23 to 27, counted 23 Dec 2026. */
const STATEMENT_OPERATIONS = 128

/**
 * After how many operations in one go a chat gives way to the others at work, before its next statement. Without these
 * pauses each chat's work ran in long goes, and the same work missed the processor's cache more often: 0.0.162 took 4.5 %
 * more of the main thread than 0.0.160 at 200 chats. With them a turn of some 9,000 operations hands over 20 times
 * instead of 8 (26 in 0.0.160, where chats queued up for a connection somebody held while put aside). Measured on 23 Dec
 * 2026 against 0.0.160: 160 took 5 to 9 % less of the main thread, 256 took 3 % less.
 */
const TURN_OPERATIONS = 160

/** The fiber whose statement ran last, and another that used a database since that one last gave way, by their ids. */
let last: number | undefined
let other: number | undefined

/**
 * openforge (task 7vj4w2mryg37): Effect puts a fiber aside after 2,048 operations in one go. While it holds the one
 * connection, every other chat then queues up for it, and that queue moves by one chat a turn of the event loop: each
 * step on a busy service waited for all the others, and whether it did depended on how many operations a step happened to
 * take before (0.0.161's load check: one more statement a step, tool turns 23 % slower). So a fiber takes its turn before
 * a statement, holding nothing: near that limit always, and after TURN_OPERATIONS while others are at work too. A
 * transaction holds the connection throughout, so there it goes on, with a higher limit (TRANSACTION_OPERATIONS).
 */
function inOneGo<A, E, R>(statement: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
  return Effect.withFiber((fiber) => {
    const limit = fiber.cache.maxOpsBeforeYield
    if (last !== fiber.id) {
      other = last
      last = fiber.id
    }
    if (fiber.currentOpCount >= limit - STATEMENT_OPERATIONS) return Effect.andThen(Effect.yieldNow, statement)
    if (other === undefined || fiber.currentOpCount < TURN_OPERATIONS || limit === TRANSACTION_OPERATIONS)
      return statement
    return Effect.andThen(
      Effect.yieldNow,
      Effect.suspend(() => {
        // Nobody came meanwhile: it is alone, and pauses no more until somebody does.
        if (last === fiber.id) other = undefined
        return statement
      }),
    )
  })
}

/**
 * openforge (task b0vtwejpw7w2): a statement runs synchronously on the main thread, and one that took a slice or more
 * then lets the event loop have its turn. On a busy disk every read waits for it: on a Mac whose disk another process
 * kept busy, a start's statements took 2-4 s each, 96 % of that waiting, and the service answered nothing for 48-63 s.
 *
 * The driver times each statement's own call (`StatementTime`), and the turn comes before the next statement, so a
 * fast statement, as nearly all are, runs exactly as it did before this: wrapping every statement in a timing effect
 * cost a busy service 60-230 ms before each step under 20 to 200 chats at once (0.0.137's load check, QuettaForge task
 * jfgmtzk9prrs), from the extra steps of every statement alone. A driver that times nothing gives way nowhere.
 */
export function afterSlow<A, E, R>(statement: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
  const took = StatementTime.slow
  if (took < EventLoop.SLICE_MS) return statement
  StatementTime.slow = -1
  slowStatements.yields++
  // Inside a transaction too: a turn there only queues the database's other users behind it, which costs little next
  // to a disk this slow. The same start then answered within 3.7-9.1 s.
  const turn = took >= DISK_WAIT_MS ? Effect.yieldNow.pipe(Effect.andThen(Effect.yieldNow)) : EventLoop.giveWay
  return turn.pipe(Effect.andThen(statement))
}

/** How many statements gave way after a slow one: for tests. */
export const slowStatements = { yields: 0 }

/** A statement this slow waited on the disk: computing, SQLite's longest here took 10-40 ms. */
const DISK_WAIT_MS = 50
