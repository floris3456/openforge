import { Config } from "@opencode/core/config"
import { ConfigGlobal } from "@opencode/core/config/global"
import { ShellSelect } from "@opencode/core/shell/select"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"

export const ConfigHandler = HttpApiBuilder.group(Api, "server.config", (handlers) =>
  Effect.gen(function* () {
    const globalConfig = yield* ConfigGlobal.Service
    return handlers
      .handle("config.get", () => Config.Service.use((config) => config.entries()))
      .handle(
        "config.update",
        Effect.fnUntraced(function* (ctx) {
          const config = yield* Config.Service
          if (!config.update) return yield* Effect.die(new Error("Config updates are unavailable"))
          yield* config.update(ctx.payload).pipe(Effect.orDie)
          // openforge: the process-wide config too, before the answer: what follows it, such as the removal of old
          // pictures, goes by the written value from here on rather than once its watcher noticed the file.
          yield* globalConfig.rescan?.() ?? Effect.void
        }),
      )
      .handle(
        "config.shells",
        Effect.fnUntraced(function* () {
          const shell = yield* ShellSelect.Service
          if (!shell.list) return yield* Effect.die(new Error("Shell discovery is unavailable"))
          return yield* shell.list()
        }),
      )
  }),
)
