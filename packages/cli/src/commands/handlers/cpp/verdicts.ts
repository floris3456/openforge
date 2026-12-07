import { Effect, Option } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { read } from "./inspect"

export default Runtime.handler(
  Commands.commands.cpp.commands.verdicts,
  Effect.fn("cli.cpp.verdicts")(function* (input) {
    yield* read(
      `projects/${encodeURIComponent(input.project)}/verdicts`,
      {
        goal: Option.getOrUndefined(input.goal),
        key: Option.getOrUndefined(input.key),
        tags: Option.getOrUndefined(input.tags),
        state: Option.getOrUndefined(input.state),
        since: Option.getOrUndefined(input.since),
        until: Option.getOrUndefined(input.until),
        list: input.list,
      },
      input.json,
    )
  }),
)
