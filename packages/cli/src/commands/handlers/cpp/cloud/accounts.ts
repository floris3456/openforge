import { Effect } from "effect"
import { Commands } from "../../../commands"
import { Runtime } from "../../../../framework/runtime"
import { accountLine, call, items, print, printJson } from "./call"

export default Runtime.handler(
  Commands.commands.cpp.commands.cloud.commands.accounts,
  Effect.fn("cli.cpp.cloud.accounts")(function* (input) {
    const answer = yield* call("GET", "accounts", {}, input.json)
    if (answer === undefined) return
    if (input.json) return printJson(answer)
    const accounts = items(answer, "accounts")
    if (!accounts.length) return print(["No Claude account this key may use for cloud sessions."])
    print(accounts.map(accountLine))
  }),
)
