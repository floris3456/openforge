export * as OwnThreadSetting from "./own-thread-setting.js"

import { Effect, Layer, Stream } from "effect"
import { Event } from "@opencode/schema/config"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Bus } from "../bus.js"
import { Config } from "../config.js"
import { ConfigGlobal } from "../config/global.js"
import { Database } from "./database.js"
import { OwnThread } from "./own-thread.js"

// openforge (spec database-off-main-thread): the service's store goes by `database.own_thread` of the global config, from
// its start on and at each change of it.

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const config = yield* ConfigGlobal.Service
    const bus = yield* Bus.Service
    const store = OwnThread.of(db.$client)
    if (!store) return
    // The place it opened at is told once as well.
    let told = false
    const follow = Effect.gen(function* () {
      const on = Config.latest(yield* config.entries(), "database")?.own_thread ?? OwnThread.usual.on
      if (store.on() !== on) yield* store.use(on)
      else if (told) return
      told = true
      yield* Effect.logInfo(on ? "the database works on a thread of its own" : "the database works on the main thread")
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("database.own_thread isn't in force: the database stays as it is", { cause }),
      ),
    )
    // Subscribed before the first look, so that no change falls between the two.
    yield* bus.subscribe(Event.Updated).pipe(
      Stream.runForEach(() => follow),
      Effect.forkScoped({ startImmediately: true }),
    )
    yield* Effect.forkScoped(follow)
  }),
)

export const node = makeGlobalNode({
  name: "database-own-thread",
  layer,
  deps: [Database.node, ConfigGlobal.node, Bus.node],
})
