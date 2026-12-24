// Removes what release switches no longer need: old releases, their database copies and replaced databases, which lie in
// `releases/.old` (layout.ts). The background service does it beside its work: a copy shares its blocks with the live
// database in hundreds of thousands of pieces, and removing it in one go holds up everything else on the disk. It goes in
// short steps (database-worker.ts), and a service that ends meanwhile leaves the rest to the next one.

import { EffectFlock } from "@opencode/util/effect-flock"
import { Clock, Duration, Effect, FileSystem, Option, Schedule } from "effect"
import path from "node:path"
import { ReleaseDatabase } from "./database"
import type { ReleaseLayout } from "./layout"
import { SwitchLock } from "./switch-lock"

// How long a step waits for the chats that wait for a reply. With many chats one always does, and the rest must still go.
const patience = Duration.seconds(5)
const look = Duration.millis(100)
// A smaller file is gone in one step.
const small = 1024 * 1024

export type Options = {
  /** Whether a chat waits for its reply now. */
  readonly waits?: Effect.Effect<boolean>
  readonly log?: (message: string) => Effect.Effect<void, never, FileSystem.FileSystem>
}

/** Empties `layout.old`. */
export const clear = Effect.fn("upgrade.removal.clear")(function* (
  layout: ReleaseLayout.Layout,
  options: Options = {},
) {
  const fs = yield* FileSystem.FileSystem
  const between = options.waits?.pipe(
    Effect.repeat({ while: (waits) => waits, schedule: Schedule.spaced(look) }),
    Effect.timeoutOption(patience),
    Effect.asVoid,
  )
  yield* Effect.forEach(
    yield* fs.readDirectory(layout.old).pipe(Effect.orElseSucceed(() => [])),
    Effect.fnUntraced(function* (name) {
      const from = yield* Clock.currentTimeMillis
      const entry = path.join(layout.old, name)
      const inside = yield* fs.readDirectory(entry, { recursive: true }).pipe(Effect.orElseSucceed(() => []))
      yield* Effect.forEach([entry, ...inside.map((file) => path.join(entry, file))], (file) =>
        fs.stat(file).pipe(
          Effect.option,
          Effect.flatMap((info) =>
            Option.isSome(info) && info.value.type === "File" && info.value.size > small
              ? ReleaseDatabase.discard(file, between)
              : Effect.void,
          ),
        ),
      )
      yield* fs.remove(entry, { recursive: true, force: true })
      const took = ((yield* Clock.currentTimeMillis) - from) / 1000
      yield* options.log?.(`removed ${name.slice(0, name.lastIndexOf("."))} in ${took.toFixed(1)} s`) ?? Effect.void
    }),
  )
})

/** For the background service, once it runs: `clear`, after the switch that started it has set aside what it no longer needs. */
export const run = Effect.fn("upgrade.removal.run")(function* (layout: ReleaseLayout.Layout, options: Options) {
  const flock = yield* EffectFlock.Service
  // Whatever lies there is needed by nobody, so a lock that can't be had stops nothing.
  yield* flock
    .acquire(SwitchLock.key, layout.locks, { timeoutMs: Duration.toMillis(SwitchLock.timeout) })
    .pipe(Effect.scoped, Effect.ignore)
  yield* clear(layout, options).pipe(Effect.ignore)
})

export * as ReleaseRemoval from "./removal"
