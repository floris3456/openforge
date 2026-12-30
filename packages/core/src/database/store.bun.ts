import { isMainThread } from "node:worker_threads"
import type { SqliteClient } from "@effect/sql-sqlite-bun"
import { Layer } from "effect"
import type { SqlClient } from "effect/sql"
import { resultCode as resultCodeHere, sqliteLayer as sqliteLayerHere } from "./sqlite.bun.js"
import { StoreSwitch } from "./store-switch.js"
import { StoreThread } from "./store-thread.js"

// openforge (spec database-off-main-thread): Bun's `#sqlite`. A store file opened on the main thread can move its
// statements to a thread of their own and back while it is in use (StoreSwitch), so that the main thread never waits on
// the disk or on another process's lock. Every other store keeps upstream's adapter, whose statements run on the thread
// that sends them.

// Opening the database can only fail on a broken file or a lock held past busyTimeout; Database.layer treats both as
// fatal.
export const sqliteLayer = (config: SqliteClient.SqliteClientConfig): Layer.Layer<SqlClient.SqlClient> =>
  isMainThread && !inMemory(config.filename) ? Layer.orDie(StoreSwitch.layer(config)) : sqliteLayerHere(config)

export const resultCode = (cause: unknown) => StoreThread.resultCode(cause) ?? resultCodeHere(cause)

const inMemory = (filename: string) =>
  filename === ":memory:" || filename === "" || filename.startsWith("file::memory:") || filename.includes("mode=memory")
