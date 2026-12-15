import { Effect, Option } from "effect"
import { Commands } from "../../../commands"
import { Runtime } from "../../../../framework/runtime"
import { fail } from "../inspect"
import { call, print, printJson } from "./call"

export default Runtime.handler(
  Commands.commands.cpp.commands.cloud.commands.send,
  Effect.fn("cli.cpp.cloud.send")(function* (input) {
    const text = Option.isSome(input.text) ? input.text.value : yield* Effect.promise(() => Bun.stdin.text())
    if (!text.trim()) return fail("Give the message, as an argument or on stdin.", input.json)
    const answer = yield* call(
      "POST",
      `sessions/${encodeURIComponent(input.id)}/messages`,
      { account: Option.getOrUndefined(input.account) },
      input.json,
      { text },
    )
    if (answer === undefined) return
    if (input.json) return printJson(answer)
    print([`Queued for ${input.id}.`])
  }),
)
