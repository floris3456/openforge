export * as StoreStart from "./store-start"

import { Effect, FileSystem } from "effect"
import { parse } from "jsonc-parser"
import path from "node:path"

// openforge (spec database-off-main-thread): where a server's store opens. The config is loaded over the store, which
// keeps its credentials, so the one value needed before that comes from the global config's files alone. What else has
// a say, such as a managed config, counts once the config is loaded: the store then moves (OwnThreadSetting).

/** `database.own_thread` of the last of the global config's files that sets it, else "usual". */
export const ownThread = Effect.fnUntraced(function* (config: string) {
  const fs = yield* FileSystem.FileSystem
  const values = yield* Effect.forEach(["config.json", "opencode.json", "opencode.jsonc"], (name) =>
    fs.readFileString(path.join(config, name)).pipe(
      Effect.map((text): unknown => parse(text, [], { allowTrailingComma: true })?.database?.own_thread),
      Effect.orElseSucceed(() => undefined),
    ),
  )
  return values.findLast((value) => typeof value === "boolean") ?? "usual"
})
