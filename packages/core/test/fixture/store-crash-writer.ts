import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { sqliteLayer } from "#sqlite"

// Writes rows to the store at argv[2] through the service's seam, with the service's pragmas, until it is killed. Each
// id it prints has been acknowledged: its statement or its transaction came back committed. Every tenth write is a
// transaction of three rows.
await Effect.runPromise(
  Effect.gen(function* () {
    const client = yield* SqlClient.SqlClient
    yield* client`PRAGMA journal_mode = WAL`
    yield* client`PRAGMA synchronous = NORMAL`
    yield* client`CREATE TABLE IF NOT EXISTS acknowledged (id INTEGER PRIMARY KEY, body TEXT NOT NULL)`
    const body = "x".repeat(2_000)
    for (let id = 0; ; id += 3) {
      if (id % 30 === 0) {
        yield* client.withTransaction(
          Effect.forEach([id, id + 1, id + 2], (row) => client`INSERT INTO acknowledged VALUES (${row}, ${body})`),
        )
        process.stdout.write(`${id}\n${id + 1}\n${id + 2}\n`)
        continue
      }
      yield* client`INSERT INTO acknowledged VALUES (${id}, ${body})`
      process.stdout.write(`${id}\n`)
    }
  }).pipe(Effect.provide(sqliteLayer({ filename: process.argv[2]! }))),
)
