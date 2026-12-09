import { Effect, Option } from "effect"
import { Commands } from "../../../commands"
import { Runtime } from "../../../../framework/runtime"
import { write } from "../inspect"

export default Runtime.handler(
  Commands.commands.cpp.commands.rule.commands.edit,
  Effect.fn("cli.cpp.rule.edit")(function* (input) {
    yield* write(
      "PATCH",
      `projects/${encodeURIComponent(input.project)}/rules/${encodeURIComponent(input.id)}`,
      {
        title: Option.getOrUndefined(input.title),
        text: Option.getOrUndefined(input.text),
        for: Option.getOrUndefined(input.for),
        note: Option.getOrUndefined(input.note),
      },
      input.json,
    )
  }),
)
