import { Effect, Option } from "effect"
import { Commands } from "../../../commands"
import { Runtime } from "../../../../framework/runtime"
import { call, print, printJson } from "./call"

export default Runtime.handler(
  Commands.commands.cpp.commands.cloud.commands.stop,
  Effect.fn("cli.cpp.cloud.stop")(function* (input) {
    const answer = yield* call(
      "POST",
      `sessions/${encodeURIComponent(input.id)}/interrupt`,
      { account: Option.getOrUndefined(input.account) },
      input.json,
      {},
    )
    if (answer === undefined) return
    if (input.json) return printJson(answer)
    print([`Stopped what ${input.id} was doing; it stays open.`])
  }),
)
