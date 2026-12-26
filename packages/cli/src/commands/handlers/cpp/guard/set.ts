import { Effect, Option } from "effect"
import { Commands } from "../../../commands"
import { Runtime } from "../../../../framework/runtime"
import { valueOf } from "../admin/set"
import { callAt } from "../cloud/call"
import { answered } from "./answer"

export default Runtime.handler(
  Commands.commands.cpp.commands.guard.commands.set,
  Effect.fn("cli.cpp.guard.set")(function* (input) {
    const answer = yield* callAt("guard/set", "POST", {}, input.json, {
      setting: input.setting,
      value: valueOf(input.value),
      words: Option.getOrUndefined(input.words),
    })
    if (answer !== undefined) answered(answer, input.json)
  }),
)
