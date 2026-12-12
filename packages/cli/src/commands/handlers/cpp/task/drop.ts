import { Effect } from "effect"
import { Commands } from "../../../commands"
import { Runtime } from "../../../../framework/runtime"
import { write } from "../inspect"

export default Runtime.handler(
  Commands.commands.cpp.commands.task.commands.drop,
  Effect.fn("cli.cpp.task.drop")(function* (input) {
    yield* write("POST", `tasks/${encodeURIComponent(input.id)}/drop`, { note: input.reason }, input.json)
  }),
)
