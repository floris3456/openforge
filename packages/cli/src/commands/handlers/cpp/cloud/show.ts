import { Effect, Option } from "effect"
import { Commands } from "../../../commands"
import { Runtime } from "../../../../framework/runtime"
import { call, print, printJson, sessionLines } from "./call"

export default Runtime.handler(
  Commands.commands.cpp.commands.cloud.commands.show,
  Effect.fn("cli.cpp.cloud.show")(function* (input) {
    const answer = yield* call(
      "GET",
      `sessions/${encodeURIComponent(input.id)}`,
      { account: Option.getOrUndefined(input.account) },
      input.json,
    )
    if (answer === undefined) return
    if (input.json) return printJson(answer)
    print(sessionLines(answer))
  }),
)
