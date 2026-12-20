import { isMainThread } from "node:worker_threads"
import type { SqliteClient } from "@effect/sql-sqlite-bun"
import { Layer } from "effect"
import type { SqlClient } from "effect/sql"
import { resultCode as resultCodeHere, sqliteLayer as sqliteLayerHere } from "./sqlite.bun.js"
import { StoreThread } from "./store-thread.js"

// openforge (spec database-off-main-thread): Bun's `#sqlite`. While OPENFORGE_STORE_THREAD=1 is set, a store file
// opened on the main thread gets its own store thread, which runs all of its statements, so the main thread never waits
// on the disk or on another process's lock. Off by default since 0.0.147: with it, 50 chats' turns took up to 79 % longer
// than in 0.0.141 (task yqb6fzdcez1z). Every other store keeps upstream's adapter, whose statements run on the thread
// that sends them.

export { supportsForeignKeyToggle, supportsTuningPragmas } from "./sqlite.bun.js"

/** The switch: the service's statements run on a store thread of their own. */
export const onStoreThread = () => process.env.OPENFORGE_STORE_THREAD === "1"

// Opening the database can only fail on a broken file or a lock held past busyTimeout; Database.layer treats both as
// fatal.
export const sqliteLayer = (config: SqliteClient.SqliteClientConfig): Layer.Layer<SqlClient.SqlClient> =>
  isMainThread && !inMemory(config.filename) && onStoreThread()
    ? Layer.orDie(StoreThread.layer(config))
    : sqliteLayerHere(config)

export const resultCode = (cause: unknown) => StoreThread.resultCode(cause) ?? resultCodeHere(cause)

const inMemory = (filename: string) =>
  filename === ":memory:" || filename === "" || filename.startsWith("file::memory:") || filename.includes("mode=memory")
