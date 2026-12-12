import { Effect, Option } from "effect"
import { Commands } from "../../../commands"
import { Runtime } from "../../../../framework/runtime"
import { write } from "../inspect"
import { describe, waitsFor } from "../post"

export default Runtime.handler(
  Commands.commands.cpp.commands.task.commands.edit,
  Effect.fn("cli.cpp.task.edit")(function* (input) {
    const described = yield* describe(["task", "edit"], input, input.json)
    if (!described) return
    const category = Option.getOrUndefined(input.category)
    yield* write(
      "PATCH",
      `tasks/${encodeURIComponent(input.id)}`,
      {
        title: Option.getOrUndefined(input.title),
        description: described.description,
        goal: Option.getOrUndefined(input.goal),
        // CLIProxyPacer clears a category given as null.
        category: category?.trim() === "none" ? null : category,
        after: waitsFor(input.after),
        note: Option.getOrUndefined(input.note),
      },
      input.json,
    )
  }),
)
