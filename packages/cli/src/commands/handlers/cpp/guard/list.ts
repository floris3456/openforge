import { Effect } from "effect"
import { Commands } from "../../../commands"
import { Runtime } from "../../../../framework/runtime"
import { when } from "../admin/lines"
import { callAt, items, print, printJson } from "../cloud/call"
import { allowedLines } from "./answer"

export default Runtime.handler(
  Commands.commands.cpp.commands.guard.commands.list,
  Effect.fn("cli.cpp.guard.list")(function* (input) {
    const answer = yield* callAt("guard", "GET", {}, input.json)
    if (answer === undefined) return
    if (input.json) return printJson(answer)
    const all = items(answer, "allowed")
    print(all.length ? all.flatMap((one) => allowedLines(one, when)) : ["Nothing was allowed yet."])
  }),
)
