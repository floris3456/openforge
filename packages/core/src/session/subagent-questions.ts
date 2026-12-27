export * as SubagentQuestions from "./subagent-questions.js"

import { Effect, Schema } from "effect"
import { Instructions } from "../instructions/index.js"
import type { Tool } from "../tool.js"
import { QuestionTool } from "../tool/plugin/question.js"
import type { SessionSchema } from "./schema.js"

// openforge: the question tool shows its question on the person's screen, so a chat with a parent, whatever agent it
// runs, is offered none (the workspace's task qty37j716xs8). Its instructions say that. In a project, where a reply's
// header decides what reaches the agent that started it (workspace spec `docs/specs/replies-to-parent.md`), they also
// name the headers, as a rule of the harness whatever the agent's role.

export const text = "You are a subagent, so you have no question tool."

/** What a subagent in a project is told of its reply. */
export const headers = [
  "Your reply reaches the agent that started you, and wakes it, only when its first line opens with a header:",
  "- `[parent: done]` your work is finished or handed in;",
  "- `[parent: blocked]` you can't go on, and say what you need;",
  "- `[parent: decision]` a choice only it can make, with your recommendation;",
  "- `[parent: question]` an answer you can't go on without; end your turn after it.",
  "Any other reply stays in your chat's log; when nothing of yours still runs, that agent is only told you are idle.",
].join("\n")

/**
 * The chat's tools: a subagent's without the question tool. A start recorded before may still offer it
 * (`SessionPromptStart`); its call then finds the tool unavailable. A main chat's only while `question.main_chats` isn't
 * false; one whose start still offers it can still ask with it.
 */
export function tools(session: SessionSchema.Info, snapshot: Tool.Snapshot, main = true): Tool.Snapshot {
  if (session.parentID === undefined && main) return snapshot
  const definitions = snapshot.definitions.filter((tool) => tool.name !== QuestionTool.name)
  if (session.parentID === undefined) return { ...snapshot, definitions }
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

/** A subagent's note that it has no question tool and, in a project, how its reply reaches its parent. */
export function instructions(session: SessionSchema.Info, project = false): Instructions.List {
  if (session.parentID === undefined) return Instructions.empty
  return Instructions.make({
    key: Instructions.Key.make("core/subagent-questions"),
    codec: Schema.toCodecJson(Schema.String),
    read: Effect.succeed(project ? `${text} ${headers}` : text),
    render: { initial: String, changed: (_previous, current) => current },
  })
}
