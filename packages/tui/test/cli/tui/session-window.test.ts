import { expect, test } from "bun:test"
import type { SessionMessageAssistant, SessionMessageInfo } from "@opencode/client"
import { messageBoundaryIDs, reduceSessionRows } from "../../../src/routes/session/rows"
import { rowBoundaryAt } from "../../../src/routes/session/window"
import { sessionTodos } from "../../../src/util/todo"

const model = { id: "model", providerID: "provider" }

test("a row's boundary read from its neighbours is the one read from every row", () => {
  // Turns of reads that group across steps, thoughts, answers, notes and prompts without text.
  const messages: SessionMessageInfo[] = Array.from({ length: 12 }, (_, turn) => [
    {
      type: "user" as const,
      id: `msg_${turn}_0`,
      text: turn % 4 === 3 ? " " : `Question ${turn}`,
      time: { created: turn },
    },
    assistant(`msg_${turn}_1`, [{ type: "reasoning", text: "Thinking" }, tool(`read-${turn}-a`, "read")]),
    assistant(`msg_${turn}_2`, [tool(`read-${turn}-b`, "grep"), { type: "text", text: "Found it" }]),
    ...(turn % 3 === 0
      ? [
          {
            type: "synthetic" as const,
            id: `msg_${turn}_3`,
            text: "note",
            description: "A note",
            time: { created: turn },
          },
        ]
      : []),
    assistant(`msg_${turn}_4`, [tool(`bash-${turn}`, "bash"), { type: "text", text: "Done" }], "stop"),
  ]).flat()
  const byID = new Map(messages.map((message) => [message.id, message]))
  for (const verbosity of ["low", "medium", "high"] as const) {
    const rows = reduceSessionRows(messages, new Set(), false, verbosity)
    expect(rows.map((_, index) => rowBoundaryAt(rows, index, (id) => byID.get(id)))).toEqual(
      messageBoundaryIDs(rows, messages),
    )
  }
})

test("the to-do list is the newest finished list before the revert boundary", () => {
  const todos = (id: string, content: string, status = "completed") =>
    assistant(id, [
      {
        type: "tool",
        id: `todo-${id}`,
        name: "todowrite",
        time: { created: 0, completed: 0 },
        state:
          status === "completed"
            ? {
                status: "completed",
                input: { todos: [{ content, status: "pending" }] },
                content: [{ type: "text", text: "ok" }],
                metadata: {},
              }
            : { status: "running", input: { todos: [{ content, status: "pending" }] }, metadata: {} },
      },
    ])
  const messages = [
    todos("msg_1", "First"),
    { type: "user" as const, id: "msg_2", text: "Go on", time: { created: 0 } },
    todos("msg_3", "Second"),
    todos("msg_4", "Unfinished", "running"),
    assistant("msg_5", [{ type: "text", text: "No list here" }]),
  ]
  expect(sessionTodos(messages)).toEqual([{ content: "Second", status: "pending" }])
  expect(sessionTodos(messages, "msg_3")).toEqual([{ content: "First", status: "pending" }])
  expect(sessionTodos(messages.slice(1, 2))).toEqual([])
})

function assistant(
  id: string,
  content: SessionMessageAssistant["content"],
  finish: SessionMessageAssistant["finish"] = "tool-calls",
): SessionMessageAssistant {
  return { type: "assistant", id, agent: "build", model, time: { created: 0, completed: 0 }, finish, content }
}

function tool(id: string, name: string): SessionMessageAssistant["content"][number] {
  return {
    type: "tool",
    id,
    name,
    time: { created: 0, completed: 0 },
    state: { status: "completed", input: {}, content: [{ type: "text", text: "ok" }], metadata: {} },
  }
}
