import { Effect, Option } from "effect"
import { Commands } from "../../../commands"
import { Runtime } from "../../../../framework/runtime"
import { callAt } from "../cloud/call"
import { answered } from "./answer"

export default Runtime.handler(
  Commands.commands.cpp.commands.guard.commands.ask,
  Effect.fn("cli.cpp.guard.ask")(function* (input) {
    const answer = yield* callAt("guard/ask", "POST", {}, input.json, {
      action: input.action,
      what: input.what,
      cost: input.cost,
      words: Option.getOrUndefined(input.words),
    })
    if (answer !== undefined) answered(answer, input.json)
  }),
)
