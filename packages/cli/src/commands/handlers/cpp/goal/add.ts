import { Effect, Option } from "effect"
import { Commands } from "../../../commands"
import { Runtime } from "../../../../framework/runtime"
import { write } from "../inspect"
import { describe } from "../post"

export default Runtime.handler(
  Commands.commands.cpp.commands.goal.commands.add,
  Effect.fn("cli.cpp.goal.add")(function* (input) {
    const described = yield* describe(["goal", "add"], input, input.json)
    if (!described) return
    yield* write(
      "POST",
      `projects/${encodeURIComponent(input.project)}/goals`,
      {
        title: input.title,
        category: input.category,
        left: Option.getOrUndefined(input.left),
        description: described.description,
      },
      input.json,
    )
  }),
)
