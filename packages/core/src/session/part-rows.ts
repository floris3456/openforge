export * as PartRows from "./part-rows.js"

import { Context, Effect, Option } from "effect"
import type { Config } from "../config.js"

// openforge (task hwhy5dzpn3xr): `experimental.part_rows: false` is read where an event is published, from the settings
// in scope there. The store thread has none, so an event published with it runs on the publishing thread. The bus asks
// here: the settings' own module needs the bus.
const Settings = Context.Service<Config.Service, Config.Interface>("@opencode/Config")

/** Whether the settings in scope turn part rows off (`SessionProjector`). */
export const off = Effect.gen(function* () {
  const settings = yield* Effect.serviceOption(Settings)
  if (Option.isNone(settings)) return false
  const last = (yield* settings.value.entries()).findLast(
    (entry) => entry.type === "document" && entry.info.experimental !== undefined,
  )
  return last?.type === "document" && last.info.experimental?.part_rows === false
})
