import { isMainThread } from "node:worker_threads"
import type { SqliteClient } from "@effect/sql-sqlite-bun"
import { Layer } from "effect"
import type { SqlClient } from "effect/sql"
import { resultCode as resultCodeHere, sqliteLayer as sqliteLayerHere } from "./sqlite.bun.js"
import { StoreThread } from "./store-thread.js"

// openforge (spec database-off-main-thread): Bun's `#sqlite`. A store file opened on the main thread gets its own store
// thread, which runs all of its statements, so the main thread never waits on the disk or on another process's lock.
// An in-memory store, one opened on another thread (the media keeper's), and every store while
// OPENFORGE_STORE_ON_MAIN_THREAD=1 is set keep upstream's adapter, whose statements run on the thread that sends them.

export { supportsForeignKeyToggle, supportsTuningPragmas } from "./sqlite.bun.js"

/** The off-switch: the service's statements run on its main thread, as before the store thread. */
export const onMainThread = () => process.env.OPENFORGE_STORE_ON_MAIN_THREAD === "1"

// Opening the database can only fail on a broken file or a lock held past busyTimeout; Database.layer treats both as
// fatal.
export const sqliteLayer = (config: SqliteClient.SqliteClientConfig): Layer.Layer<SqlClient.SqlClient> =>
  isMainThread && !inMemory(config.filename) && !onMainThread()
    ? Layer.orDie(StoreThread.layer(config))
    : sqliteLayerHere(config)

export const resultCode = (cause: unknown) => StoreThread.resultCode(cause) ?? resultCodeHere(cause)

const inMemory = (filename: string) =>
  filename === ":memory:" || filename === "" || filename.startsWith("file::memory:") || filename.includes("mode=memory")
