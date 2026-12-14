import { Effect } from "effect"
import { Commands } from "../../../commands"
import { Runtime } from "../../../../framework/runtime"
import { write } from "../inspect"
import { item } from "./given"

export default Runtime.handler(
  Commands.commands.cpp.commands.dataset.commands.add,
  Effect.fn("cli.cpp.dataset.add")(function* (input) {
    const given = yield* item(input.file, input.json)
    if (!given) return
    yield* write("POST", `datasets/${encodeURIComponent(input.name)}/items`, given, input.json)
  }),
)
