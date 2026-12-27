import { Flag } from "@opencode/core/flag"
import { App } from "@opencode/core/app"
import { ConfigGlobal } from "@opencode/core/config/global"
import { ConfigFlag } from "@opencode/schema/config/flag"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { response } from "../location"

export const FlagHandler = HttpApiBuilder.group(Api, "server.flag", (handlers) =>
  Effect.gen(function* () {
    const app = yield* App.Service
    const globalConfig = yield* ConfigGlobal.Service
    const overrides = yield* Flag.Overrides
    return handlers.handle(
      "experimental.flag.get",
      Effect.fn("server.flag.get")(function* () {
        const flags = yield* Flag.Service
        const base = Flag.resolve({ entries: yield* globalConfig.entries(), channel: app.channel, overrides })
        return yield* response(
          flags.all.pipe(
            Effect.map((all) =>
              Object.fromEntries(
                ConfigFlag.ui.map((key) => [key, (ConfigFlag.globalOnly.has(key) ? base : all)[key].enabled]),
              ),
            ),
          ),
        )
      }),
    )
  }),
)
