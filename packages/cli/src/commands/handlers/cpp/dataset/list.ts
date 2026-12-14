import { Effect } from "effect"
import { Commands } from "../../../commands"
import { Runtime } from "../../../../framework/runtime"
import { read } from "../inspect"

export default Runtime.handler(
  Commands.commands.cpp.commands.dataset.commands.list,
  Effect.fn("cli.cpp.dataset.list")(function* (input) {
    yield* read("datasets", {}, input.json)
  }),
)
