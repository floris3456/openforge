import { Database, SQLiteError } from "bun:sqlite"
import { SqliteClient } from "@effect/sql-sqlite-bun"
import { Layer } from "effect"
import type { SqlClient } from "effect/sql"

/**
 * openforge (task 6aghfbm2zdq2): how many statements a connection keeps prepared. The client prepares every statement
 * through `Database.query`, whose cache keeps the most recently used ones, 20 by Bun's default. One turn of a chat runs
 * about 60 distinct statements (62 in the load check), so with 20 most were prepared again at each use, and how many
 * depended on the order in which busy chats ran theirs: 3 to 17 a turn in the load check's runs, and up to 0.4 ms of
 * the main thread. A turn's statements, and the service's other regular ones, fit well within this many.
 */
export const STATEMENTS_KEPT = 256

if (Database.MAX_QUERY_CACHE_SIZE < STATEMENTS_KEPT) Database.MAX_QUERY_CACHE_SIZE = STATEMENTS_KEPT

export const supportsTuningPragmas = true

// Foreign keys default OFF and can be toggled per connection.
export const supportsForeignKeyToggle = true

// Opening the database can only fail on a broken file or a lock held past
// busyTimeout; Database.layer treats both as fatal.
export const sqliteLayer = (config: SqliteClient.SqliteClientConfig): Layer.Layer<SqlClient.SqlClient> =>
  Layer.orDie(SqliteClient.layer(config))

// bun:sqlite throws SQLiteError, whose errno is SQLite's extended result code.
export const resultCode = (cause: unknown) => (cause instanceof SQLiteError ? cause.errno : undefined)
