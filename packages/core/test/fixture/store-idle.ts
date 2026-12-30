import { Effect } from "effect"
import { Reactivity } from "effect/reactivity"
import { OwnThread } from "@opencode/core/database/own-thread"
import { StoreSwitch } from "@opencode/core/database/store-switch"

// A store thread left idle for a second, in a process of its own: what the process spent meanwhile, both threads and
// nothing else, and the messages the two sent each other. Says when it is ready, waits for its input to end, and prints
// them as JSON.
OwnThread.usual.on = true
await Effect.runPromise(
  Effect.gen(function* () {
    const client = yield* StoreSwitch.make({ filename: process.argv[2]! }, { onStop: () => {} })
    const thread = client.thread!
    yield* client`PRAGMA synchronous = OFF`
    yield* client`CREATE TABLE probe (value TEXT)`
    yield* client`INSERT INTO probe VALUES ('one')`
    // The thread that only reads opens beside it, in the background.
    while (client.reader === undefined) yield* Effect.sleep("10 millis")
    console.log("ready")
    yield* Effect.promise(() => Bun.stdin.text())
    const messages = { count: 0 }
    const post = thread.postMessage.bind(thread)
    thread.postMessage = (message: unknown) => {
      messages.count++
      post(message)
    }
    const count = () => messages.count++
    thread.on("message", count)
    const cpu = process.cpuUsage()
    yield* Effect.sleep("1 second")
    const used = process.cpuUsage(cpu)
    thread.off("message", count)
    const idle = { messages: messages.count, cpuMillis: (used.user + used.system) / 1_000 }
    const rows = yield* client`SELECT value FROM probe`
    console.log(JSON.stringify({ ...idle, rows }))
  }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
)
