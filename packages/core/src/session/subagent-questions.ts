export * as SubagentQuestions from "./subagent-questions.js"

import { Effect, Schema } from "effect"
import { Instructions } from "../instructions/index.js"
import type { Tool } from "../tool.js"
import { QuestionTool } from "../tool/plugin/question.js"
import type { SessionSchema } from "./schema.js"

// openforge: the question tool shows its question on the person's screen, so a chat with a parent, whatever agent it
// runs, is offered none (the workspace's task qty37j716xs8). Its instructions say that, and how its reply reaches the
// agent that started it (workspace spec `docs/specs/replies-to-parent.md`): when it opens with a header.

export const text = [
  "You are a subagent, so you have no question tool. Your reply reaches the agent that started you, and wakes it, only when its first line opens with a header:",
  "- `[parent: done]` your work is finished or handed in;",
  "- `[parent: blocked]` you can't go on, and say what you need;",
  "- `[parent: decision]` a choice only it can make, with your recommendation;",
  "- `[parent: question]` an answer you can't go on without; end your turn after it.",
  "Any other reply stays in your chat, logged: write progress without a header.",
].join("\n")

/**
 * The chat's tools: a subagent's without the question tool. A start recorded before may still offer it
 * (`SessionPromptStart`); its call then finds the tool unavailable.
 */
export function tools(session: SessionSchema.Info, snapshot: Tool.Snapshot): Tool.Snapshot {
  if (session.parentID === undefined) return snapshot
  const definitions = snapshot.definitions.filter((tool) => tool.name !== QuestionTool.name)
  return {
    ...snapshot,
    definitions,
    execute: (input) =>
      snapshot.execute({
        ...input,
        definitions: new Map(
          Array.from(input.definitions ?? definitions.map((tool) => [tool.name, tool] as const)).filter(
            ([, tool]) => tool.name !== QuestionTool.name,
          ),
        ),
      }),
  }
}

/** A subagent's note that it has no question tool, and how its reply reaches its parent. */
export function instructions(session: SessionSchema.Info): Instructions.List {
  if (session.parentID === undefined) return Instructions.empty
  return Instructions.make({
    key: Instructions.Key.make("core/subagent-questions"),
    codec: Schema.toCodecJson(Schema.String),
    read: Effect.succeed(text),
    render: { initial: String, changed: (_previous, current) => current },
  })
}
