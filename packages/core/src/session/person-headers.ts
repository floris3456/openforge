export * as PersonHeaders from "./person-headers.js"

import { Effect, Schema } from "effect"
import { Instructions } from "../instructions/index.js"

// openforge: what a top-level chat in a project is told of the header its reply can open with for the person (the
// workspace's spec `docs/specs/replies-to-person.md`), as a rule of the harness whatever the agent's role. A subagent's
// for its parent are in `SubagentHeaders`. `SessionContext` gives it to a running chat only where its start is
// recorded anew. Behind `replies_to_person`.

export const key = Instructions.Key.make("core/person-headers")

export const text = [
  "A reply carries a label when its first line opens with one, as `[person: question]`, and the outcome in a few words beside it. A label rings the person's phone:",
  "- `question`: you need his answer and his earlier decisions don't give it; ask once, the options numbered.",
  "- `blocked`: something he ordered stands still until he acts.",
  "- `done`: something he ordered is finished, whole.",
  "- `look`: he has to see or do something now, it needs no answer, and later would cost him.",
  "What you hand in for review rings by itself. Progress, numbers and an answer to what he just wrote carry no label.",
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
