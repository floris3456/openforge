import { Effect, Option } from "effect"
import { Commands } from "../../../commands"
import { Runtime } from "../../../../framework/runtime"
import { write } from "../inspect"
import { describe } from "../post"

export default Runtime.handler(
  Commands.commands.cpp.commands.goal.commands.edit,
  Effect.fn("cli.cpp.goal.edit")(function* (input) {
    const described = yield* describe(["goal", "edit"], input, input.json)
    if (!described) return
    yield* write(
      "PATCH",
      `goals/${encodeURIComponent(input.id)}`,
      {
        title: Option.getOrUndefined(input.title),
        description: described.description,
        category: Option.getOrUndefined(input.category),
        left: Option.getOrUndefined(input.left),
        note: Option.getOrUndefined(input.note),
      },
      input.json,
    )
  }),
)
