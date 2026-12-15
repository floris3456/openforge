import { Effect, Option } from "effect"
import { Commands } from "../../../commands"
import { Runtime } from "../../../../framework/runtime"
import { call, print, printJson } from "./call"

export default Runtime.handler(
  Commands.commands.cpp.commands.cloud.commands.unarchive,
  Effect.fn("cli.cpp.cloud.unarchive")(function* (input) {
    const answer = yield* call(
      "POST",
      `sessions/${encodeURIComponent(input.id)}/unarchive`,
      { account: Option.getOrUndefined(input.account) },
      input.json,
      {},
    )
    if (answer === undefined) return
    if (input.json) return printJson(answer)
    print([`${input.id} is back and takes messages again.`])
  }),
)
