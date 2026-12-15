import { Effect, Option } from "effect"
import { Commands } from "../../../commands"
import { Runtime } from "../../../../framework/runtime"
import { call, items, print, printJson, sessionLine } from "./call"

export default Runtime.handler(
  Commands.commands.cpp.commands.cloud.commands.list,
  Effect.fn("cli.cpp.cloud.list")(function* (input) {
    const answer = yield* call(
      "GET",
      "sessions",
      {
        account: Option.getOrUndefined(input.account),
        archived: input.archived,
        limit: Option.getOrUndefined(input.limit),
      },
      input.json,
    )
    if (answer === undefined) return
    if (input.json) return printJson(answer)
    const sessions = items(answer, "sessions")
    if (!sessions.length) return print(["No cloud sessions."])
    print(sessions.map(sessionLine))
  }),
)
