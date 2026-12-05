import { describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { sqliteLayer } from "@opencode/core/database/sqlite.bun"

// One turn of a chat in the load check runs 62 distinct statements (task 6aghfbm2zdq2, its statement counts). With
// Bun's default cache of 20, a statement used again after 20 others was prepared again: in a busy service 3 to 17 of a
// turn's statements, up to 0.4 ms of its main thread, and more when its chats' statements interleave differently.
describe("bun sqlite client", () => {
  test("keeps a turn's statements prepared from one turn to the next", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sqlite-statements-"))
    const original = Database.prototype.query
    const seen = new WeakSet<object>()
    const prepared = { count: 0 }
    Database.prototype.query = function (this: Database, text: string) {
      const statement = original.call(this, text)
      if (!seen.has(statement)) {
        seen.add(statement)
        prepared.count++
      }
      return statement
    } as typeof original
    try {
      const statements = Array.from({ length: 64 }, (_, index) => `SELECT id, ${index} AS n FROM probe WHERE id = ?`)
      const counts = await Effect.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          yield* sql`CREATE TABLE probe (id TEXT PRIMARY KEY)`
          const turn = Effect.forEach(statements, (text) => sql.unsafe(text, ["a"]), { discard: true })
          const before = prepared.count
          yield* turn
          const first = prepared.count - before
          yield* turn
          return { first, second: prepared.count - before - first }
        }).pipe(Effect.provide(sqliteLayer({ filename: join(dir, "probe.db") }))),
      )
      expect(counts).toEqual({ first: 64, second: 0 })
    } finally {
      Database.prototype.query = original
      await rm(dir, { recursive: true, force: true })
    }
  })
})
