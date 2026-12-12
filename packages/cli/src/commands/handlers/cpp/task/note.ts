import { Effect } from "effect"
import { Commands } from "../../../commands"
import { Runtime } from "../../../../framework/runtime"
import { write } from "../inspect"

export default Runtime.handler(
  Commands.commands.cpp.commands.task.commands.note,
  Effect.fn("cli.cpp.task.note")(function* (input) {
    yield* write("POST", `tasks/${encodeURIComponent(input.id)}/note`, { note: input.text }, input.json)
  }),
)
