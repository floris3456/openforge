import { readFileSync } from "node:fs"
import path from "node:path"
import { Database } from "bun:sqlite"
import { expect } from "bun:test"
import { Effect } from "effect"
import { withEnv } from "../../core/test/fixture/env"
import { it } from "../../core/test/lib/effect"
import { chat } from "./fixture/turns"

// openforge (task e6satmz6yr7f): before the model is asked, a prompt is stored, its turn starts and the prompt enters the
// history. On a slow disk each commit can wait by itself, and only one is needed.

/** The commits in a store's write-ahead log since its last checkpoint: a frame that ends one names the store's size. */
const commits = (store: string) => {
  const log = readFileSync(`${store}-wal`)
  const frame = 24 + log.readUInt32BE(8)
  return Array.from({ length: Math.floor((log.length - 32) / frame) }, (_, index) => 32 + index * frame).filter(
    // One of an earlier round of the log carries other salts.
    (at) => log.readUInt32BE(at + 4) !== 0 && log.compare(log, 16, 24, at + 8, at + 16) === 0,
  ).length
}

for (const thread of ["1", "0"])
  it.live(
    `a prompt to a chat at rest is stored in one commit before the model is asked, thread ${thread === "1" ? "on" : "off"}`,
    () =>
      withEnv({ OPENFORGE_STORE_THREAD: thread }, () =>
        Effect.gen(function* () {
          const asked: Array<{ readonly commits: number; readonly stored: number }> = []
          const { turn, settled, store, sessionID } = yield* chat(
            (tmp) => path.join(tmp, "store.db"),
            "fake",
            (text) => {
              const prompt = text.match(/turn \d+/g)?.at(-1)
              if (!prompt) return
              const db = new Database(store, { readonly: true })
              const { stored } = db
                .query(
                  "select count(*) stored from session_message where session_id = ? and json_extract(data, '$.text') = ?",
                )
                .get(sessionID, prompt) as { stored: number }
              db.close()
              asked.push({ commits: commits(store), stored })
            },
          )
          yield* turn("first")
          yield* turn("second")
          for (let n = 0; n < 3; n++) {
            yield* settled
            const before = commits(store)
            yield* turn(`turn ${n}`)
            expect(asked[n]).toEqual({ commits: before + 1, stored: 1 })
          }
        }).pipe(Effect.scoped),
      ),
    60_000,
  )
