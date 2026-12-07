import { Effect, Option, Schema } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { nextPage, read } from "./inspect"

const decodeEvent = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ id: Schema.Number })))

// The verdict feed (workspace spec docs/specs/cpp-inspect-cli.md, change of 2026-12-07): NDJSON, no text form. Plain,
// its lines are followed by the project's largest id and, while the last line's id is below it, the next page.
export default Runtime.handler(
  Commands.commands.cpp.commands.feed,
  Effect.fn("cli.cpp.feed")(function* (input) {
    yield* read(
      `projects/${encodeURIComponent(input.project)}/feed`,
      { since: Option.getOrUndefined(input.since), limit: Option.getOrUndefined(input.limit) },
      input.json,
      {
        text: false,
        after: (headers, body) => {
          const head = headers.get("x-feed-head")
          if (head === null) return []
          const last = decodeEvent(body.trimEnd().split("\n").at(-1))
          return [
            `Head: ${head}`,
            ...(last._tag === "Some" && last.value.id < Number(head)
              ? [nextPage("--since", String(last.value.id))]
              : []),
          ]
        },
      },
    )
  }),
)
