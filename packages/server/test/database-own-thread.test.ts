import path from "node:path"
import { Worker } from "node:worker_threads"
import { Database } from "bun:sqlite"
import { expect } from "bun:test"
import { Effect, Fiber } from "effect"
import { it } from "../../core/test/lib/effect"
import { waitUntil } from "../../core/test/lib/eventually"
import { chat } from "./fixture/turns"

// `database.own_thread` in the service's global config: on where it says nothing, and in force at once, both ways, while
// a chat goes on.

/** Counts what is sent to a store's own thread. */
const sentToThreads = Effect.acquireRelease(
  Effect.sync(() => {
    const original = Worker.prototype.postMessage
    const sent = { count: 0 }
    Worker.prototype.postMessage = function (this: Worker, ...message: Parameters<typeof original>) {
      sent.count++
      return original.apply(this, message)
    } as typeof original
    return { sent, original }
  }),
  ({ original }) => Effect.sync(() => void (Worker.prototype.postMessage = original)),
)

it.live(
  "without the setting the database moves to a thread of its own; the setting moves it back and there again while a chat goes on, and refuses a wrong value",
  () =>
    Effect.gen(function* () {
      const { sent } = yield* sentToThreads
      const { turn, settled, fetch, store, sessionID } = yield* chat(
        (tmp) => path.join(tmp, "store.db"),
        "fake",
        undefined,
        { watch: true },
      )
      const write = (own_thread: unknown) =>
        Effect.promise(() =>
          fetch("http://opencode.local/api/experimental/config", {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ database: { own_thread } }),
          }),
        )
      /** What a turn sends to a thread, once what the turns before sent has settled. */
      const ofTurn = (text: string) =>
        Effect.gen(function* () {
          yield* settled
          const before = sent.count
          yield* turn(text)
          yield* settled
          return sent.count - before
        })
      const prompts: string[] = []
      /** Turns, until one has the database where it should be. */
      const works = (on: boolean) =>
        waitUntil(
          Effect.gen(function* () {
            prompts.push(`now ${on} ${prompts.length}`)
            return (yield* ofTurn(prompts.at(-1)!)) > 0 === on
          }),
        )
      yield* works(true)
      for (const on of [false, true, false, true]) {
        // Turns go on all the while.
        const going = yield* Effect.gen(function* () {
          for (let n = 0; n < 5; n++) {
            prompts.push(`${on} ${prompts.length}`)
            yield* turn(prompts.at(-1)!)
          }
        }).pipe(Effect.forkChild({ startImmediately: true }))
        expect((yield* write(on)).status).toBe(204)
        yield* Fiber.join(going)
        yield* works(on)
      }
      const refused = yield* write("yes")
      expect(refused.status).toBe(400)
      expect(yield* Effect.promise(() => refused.text())).toContain("own_thread")

      const db = new Database(store, { readonly: true })
      const stored = db
        .query(
          "select type, json_extract(data, '$.text') text, json_extract(data, '$.finish') finish from session_message where session_id = ? and type in ('user', 'assistant') order by seq",
        )
        .all(sessionID)
      db.close()
      expect(stored).toEqual(
        prompts.flatMap((text) => [
          { type: "user", text, finish: null },
          { type: "assistant", text: null, finish: "stop" },
        ]),
      )
    }).pipe(Effect.scoped),
  60_000,
)

it.live(
  "a service whose setting says off keeps the database on the main thread",
  () =>
    Effect.gen(function* () {
      const { sent } = yield* sentToThreads
      const { turn, settled } = yield* chat((tmp) => path.join(tmp, "store.db"), "fake", undefined, {
        watch: true,
        settings: { database: { own_thread: false } },
      })
      for (const text of ["one", "two", "three"]) yield* turn(text)
      yield* settled
      expect(sent.count).toBe(0)
    }).pipe(Effect.scoped),
  60_000,
)
