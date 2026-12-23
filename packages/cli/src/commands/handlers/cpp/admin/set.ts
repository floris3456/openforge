import { Effect, Option, Schema } from "effect"
import { Commands } from "../../../commands"
import { Runtime } from "../../../../framework/runtime"
import { callAt, items, print, printJson } from "../cloud/call"
import { changeLine } from "./lines"

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))

/** The value as given: JSON when it reads as JSON, else the text itself. */
export function valueOf(given: string) {
  const parsed = decodeJson(given)
  return parsed._tag === "Some" ? parsed.value : given
}

export default Runtime.handler(
  Commands.commands.cpp.commands.admin.commands.set,
  Effect.fn("cli.cpp.admin.set")(function* (input) {
    const answer = yield* callAt(
      "admin/settings",
      "PATCH",
      {
        key: Option.getOrUndefined(input.key),
        project: Option.getOrUndefined(input.project),
        role: Option.getOrUndefined(input.role),
      },
      input.json,
      { why: input.why, changes: { [input.name]: valueOf(input.value) } },
    )
    if (answer === undefined) return
    if (input.json) return printJson(answer)
    print(items(answer, "changes").map(changeLine))
  }),
)
