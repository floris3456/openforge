import { Effect } from "effect"
import { Commands } from "../../../commands"
import { Runtime } from "../../../../framework/runtime"
import { read } from "../inspect"

export default Runtime.handler(
  Commands.commands.cpp.commands.rule.commands.list,
  Effect.fn("cli.cpp.rule.list")(function* (input) {
    yield* read(`projects/${encodeURIComponent(input.project)}/rules`, { all: input.all }, input.json)
  }),
)
