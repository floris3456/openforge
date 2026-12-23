import { Effect } from "effect"
import { Reactivity } from "effect/reactivity"
import { StoreThread } from "@opencode/core/database/store-thread"

// A store thread left idle for a second, in a process of its own: what the process spent meanwhile, both threads and
// nothing else, and the messages the two sent each other. Says when it is ready, waits for its input to end, and prints
// them as JSON.
await Effect.runPromise(
  Effect.gen(function* () {
    const client = yield* StoreThread.make({ filename: process.argv[2]! }, { onStop: () => {} })
    yield* client`PRAGMA synchronous = NORMAL`
    yield* client`CREATE TABLE probe (value TEXT)`
    yield* client`INSERT INTO probe VALUES ('one')`
    console.log("ready")
    yield* Effect.promise(() => Bun.stdin.text())
    const messages = { count: 0 }
    const post = client.thread.postMessage.bind(client.thread)
    client.thread.postMessage = (message: unknown) => {
      messages.count++
      post(message)
    }
    const count = () => messages.count++
    client.thread.on("message", count)
    const cpu = process.cpuUsage()
    yield* Effect.sleep("1 second")
    const used = process.cpuUsage(cpu)
    client.thread.off("message", count)
    const idle = { messages: messages.count, cpuMillis: (used.user + used.system) / 1_000 }
    const rows = yield* client`SELECT value FROM probe`
    console.log(JSON.stringify({ ...idle, rows }))
  }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
)
