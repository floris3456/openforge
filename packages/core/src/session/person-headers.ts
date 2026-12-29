export * as PersonHeaders from "./person-headers.js"

import { Effect, Schema } from "effect"
import { Instructions } from "../instructions/index.js"

// openforge: what a top-level chat in a project is told of the header its reply can open with for the person (the
// workspace's spec `docs/specs/replies-to-person.md`), as a rule of the harness whatever the agent's role. A subagent's
// for its parent are in `SubagentHeaders`. `SessionContext` gives it to a running chat only where its start is
// recorded anew. Behind `replies_to_person`.

export const key = Instructions.Key.make("core/person-headers")

export const text = [
  "The person is told of the reply that ends your turn when its first line opens with a header, which shows as a label. Use one only for a reply they need to see now, with the outcome in a few words beside it:",
  "- `[person: done]` what they asked for is finished, even if something still runs in the background;",
  "- `[person: look]` something worth seeing now, while the work goes on;",
  "- `[person: decision]` a choice only they can make, with your recommendation, while you work on;",
  "- `[person: question]` an answer you need from them;",
  "- `[person: blocked]` you can't go on without them, and say what you need.",
  "Never two in one reply, and none for ordinary progress. Number the options you offer: they answer with a number or in their own words.",
].join("\n")

export const gone =
  "Your replies no longer take a header for the person: `[person: …]` would show as written and tell them nothing."

/**
 * The note as the chat has it from now on: none, and told so where it had one, once its replies take no header. `told`
 * is what a running chat was told, which it keeps until its start is recorded anew.
 */
export function instructions(on: boolean, told = text): Instructions.List {
  return Instructions.make({
    key,
    codec: Schema.toCodecJson(Schema.String),
    read: Effect.succeed(on ? told : Instructions.removed),
    render: { initial: String, changed: (_previous, current) => current, removed: () => gone },
  })
}
