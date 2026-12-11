export * as SubagentQuestions from "./subagent-questions.js"

import { Effect, Schema } from "effect"
import { Instructions } from "../instructions/index.js"
import type { Tool } from "../tool.js"
import { QuestionTool } from "../tool/plugin/question.js"
import { SubagentNote } from "./execution/subagent-note.js"
import type { SessionSchema } from "./schema.js"

// openforge: the question tool shows its question on the person's screen, so a chat with a parent, whatever agent it
// runs, is offered none (the workspace's task qty37j716xs8). Its instructions say only that, and name `ask_parent`
// where the chat has it: whom a subagent asks is its role's rule (workspace spec `docs/specs/standing-text.md`).

export const text = "You are a subagent, so you have no question tool."

export const asks = `You are a subagent, so you have no question tool; \`${SubagentNote.ASK}\` asks the agent that started you.`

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

/** The chat's note that it has no question tool: a subagent's, naming `ask_parent` where its tools hold it. */
export function instructions(session: SessionSchema.Info, snapshot: Tool.Snapshot): Instructions.List {
  if (session.parentID === undefined) return Instructions.empty
  return Instructions.make({
    key: Instructions.Key.make("core/subagent-questions"),
    codec: Schema.toCodecJson(Schema.String),
    read: Effect.succeed(snapshot.definitions.some((tool) => tool.name === SubagentNote.ASK) ? asks : text),
    render: { initial: String, changed: (_previous, current) => current },
  })
}
