import { Effect } from "effect"
import { Commands } from "../../../commands"
import { Runtime } from "../../../../framework/runtime"
import { write } from "../inspect"
import { items } from "./given"

export default Runtime.handler(
  Commands.commands.cpp.commands.dataset.commands.import,
  Effect.fn("cli.cpp.dataset.import")(function* (input) {
    const given = yield* items(input.file, input.json)
    if (!given) return
    yield* write("POST", `datasets/${encodeURIComponent(input.name)}/import`, { items: given }, input.json)
  }),
)
