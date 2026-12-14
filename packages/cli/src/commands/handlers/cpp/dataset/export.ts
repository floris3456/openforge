import { Effect } from "effect"
import { Commands } from "../../../commands"
import { Runtime } from "../../../../framework/runtime"
import { read } from "../inspect"
import { filters } from "./filters"

// JSON lines, no text form: as `openforge cpp dataset import` reads them back.
export default Runtime.handler(
  Commands.commands.cpp.commands.dataset.commands.export,
  Effect.fn("cli.cpp.dataset.export")(function* (input) {
    yield* read(`datasets/${encodeURIComponent(input.name)}/export`, filters(input), false, { text: false })
  }),
)
