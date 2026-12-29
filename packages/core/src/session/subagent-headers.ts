export * as SubagentHeaders from "./subagent-headers.js"

import { Effect, Schema } from "effect"
import { Instructions } from "../instructions/index.js"

// openforge: what a subagent in a project is told of the header its reply opens with, which decides what reaches the
// agent that started it (workspace spec `docs/specs/replies-to-parent.md`), as a rule of the harness whatever the
// agent's role. A top-level chat's for the person are in `PersonHeaders`.

/** The name running chats have it stored under. */
export const key = Instructions.Key.make("core/subagent-questions")

export const text = [
  "You are a subagent. Your reply reaches the agent that started you, and wakes it, only when its first line opens with a header:",
  "- `[parent: done]` your work is finished or handed in;",
  "- `[parent: blocked]` you can't go on, and say what you need;",
  "- `[parent: decision]` a choice only it can make, with your recommendation;",
  "- `[parent: question]` an answer you can't go on without; end your turn after it.",
  "Any other reply stays in your chat's log; when nothing of yours still runs, that agent is only told you are idle.",
].join("\n")

/** `told`: what a running chat was told, which it keeps until its start is recorded anew. */
export const instructions = (told = text): Instructions.List =>
  Instructions.make({
    key,
    codec: Schema.toCodecJson(Schema.String),
    read: Effect.succeed(told),
    render: { initial: String, changed: (_previous, current) => current },
  })
