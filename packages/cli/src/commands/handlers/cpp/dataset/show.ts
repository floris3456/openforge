import { Effect, Option } from "effect"
import { Commands } from "../../../commands"
import { Runtime } from "../../../../framework/runtime"
import { read } from "../inspect"
import { filters } from "./filters"

// A page of a dataset's items; `--cursor` is the place the page before ends with, CLIProxyPacer's `before`.
export default Runtime.handler(
  Commands.commands.cpp.commands.dataset.commands.show,
  Effect.fn("cli.cpp.dataset.show")(function* (input) {
    yield* read(
      `datasets/${encodeURIComponent(input.name)}`,
      {
        ...filters(input),
        limit: Option.getOrUndefined(input.limit),
        before: Option.getOrUndefined(input.cursor),
      },
      input.json,
    )
  }),
)
