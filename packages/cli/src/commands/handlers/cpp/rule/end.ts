import { Effect } from "effect"
import { Commands } from "../../../commands"
import { Runtime } from "../../../../framework/runtime"
import { write } from "../inspect"

export default Runtime.handler(
  Commands.commands.cpp.commands.rule.commands.end,
  Effect.fn("cli.cpp.rule.end")(function* (input) {
    yield* write(
      "POST",
      `projects/${encodeURIComponent(input.project)}/rules/${encodeURIComponent(input.id)}/end`,
      { note: input.note },
      input.json,
    )
  }),
)
