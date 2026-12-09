import { Effect, Option } from "effect"
import { Commands } from "../../../commands"
import { Runtime } from "../../../../framework/runtime"
import { write } from "../inspect"

export default Runtime.handler(
  Commands.commands.cpp.commands.rule.commands.add,
  Effect.fn("cli.cpp.rule.add")(function* (input) {
    yield* write(
      "POST",
      `projects/${encodeURIComponent(input.project)}/rules`,
      { title: input.title, text: input.text, for: input.for, note: Option.getOrUndefined(input.note) },
      input.json,
    )
  }),
)
