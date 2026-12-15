import { Effect, Option } from "effect"
import { Commands } from "../../../commands"
import { Runtime } from "../../../../framework/runtime"
import { nextPage } from "../inspect"
import { call, eventLine, items, print, printJson, sequence, textOf } from "./call"

// A page of a session's events: the newest page first, each page oldest first; --cursor reads the page before.
export default Runtime.handler(
  Commands.commands.cpp.commands.cloud.commands.transcript,
  Effect.fn("cli.cpp.cloud.transcript")(function* (input) {
    const answer = yield* call(
      "GET",
      `sessions/${encodeURIComponent(input.id)}/transcript`,
      {
        account: Option.getOrUndefined(input.account),
        limit: Option.getOrUndefined(input.limit),
        cursor: Option.getOrUndefined(input.cursor),
      },
      input.json,
    )
    if (answer === undefined) return
    if (input.json) return printJson(answer)
    const next = textOf(answer, "next")
    print([
      ...items(answer, "events")
        .toSorted((a, b) => sequence(a) - sequence(b))
        .map(eventLine),
      ...(next ? [nextPage("--cursor", next)] : []),
    ])
  }),
)
