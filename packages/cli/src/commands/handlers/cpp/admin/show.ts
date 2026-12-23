import { Effect } from "effect"
import { Commands } from "../../../commands"
import { Runtime } from "../../../../framework/runtime"
import { callAt, items, print, printJson, textOf } from "../cloud/call"
import { changeLine, statusLine } from "./lines"

export default Runtime.handler(
  Commands.commands.cpp.commands.admin.commands.show,
  Effect.fn("cli.cpp.admin.show")(function* (input) {
    const answer = yield* callAt("admin", "GET", {}, input.json)
    if (answer === undefined) return
    if (input.json) return printJson(answer)
    const changes = items(answer, "changes")
    print([
      statusLine(answer),
      `May change: ${textOf(answer, "may")}.`,
      `Stays the owner's: ${textOf(answer, "stays")}.`,
      ...(changes.length ? ["", "Changes made as admin, newest first:", ...changes.map(changeLine)] : []),
    ])
  }),
)
