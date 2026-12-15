import { Effect, Option } from "effect"
import { Commands } from "../../../commands"
import { Runtime } from "../../../../framework/runtime"
import { fail } from "../inspect"
import { call, environmentLine, items, print, printJson } from "./call"

export default Runtime.handler(
  Commands.commands.cpp.commands.cloud.commands.envs,
  Effect.fn("cli.cpp.cloud.envs")(function* (input) {
    const account = Option.getOrUndefined(input.account)
    if (!account) return fail("Name the account: --account (openforge cpp cloud accounts lists them).", input.json)
    const answer = yield* call("GET", "environments", { account }, input.json)
    if (answer === undefined) return
    if (input.json) return printJson(answer)
    print(items(answer, "environments").map(environmentLine))
  }),
)
