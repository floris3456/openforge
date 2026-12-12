import { Effect, Option } from "effect"
import { Commands } from "../../../commands"
import { Runtime } from "../../../../framework/runtime"
import { write } from "../inspect"
import { describe, waitsFor } from "../post"

export default Runtime.handler(
  Commands.commands.cpp.commands.task.commands.add,
  Effect.fn("cli.cpp.task.add")(function* (input) {
    const described = yield* describe(["task", "add"], input, input.json)
    if (!described) return
    yield* write(
      "POST",
      `projects/${encodeURIComponent(input.project)}/tasks`,
      {
        title: input.title,
        description: described.description,
        goal: Option.getOrUndefined(input.goal),
        category: Option.getOrUndefined(input.category),
        after: waitsFor(input.after),
        subtasks: input.step.length ? input.step.map(step) : undefined,
      },
      input.json,
    )
  }),
)

/** A `--step`'s title and description, "Title: description"; without a colon, a title alone. */
function step(given: string) {
  const at = given.indexOf(":")
  const description = at < 0 ? "" : given.slice(at + 1).trim()
  const title = (at < 0 ? given : given.slice(0, at)).trim()
  return description ? { title, description } : { title }
}
