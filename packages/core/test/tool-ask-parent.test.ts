import { describe, expect } from "bun:test"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { AskParentTool } from "@opencode/core/tool/plugin/ask-parent"
import { testEffect } from "./lib/effect"
import { executeTool, registerToolPlugin, toolDefinitions, toolIdentity, toolNodeReplacements } from "./lib/tool"

// Workspace spec nested-agents, section 3.1: `ask_parent` is offered only in a chat with a parent, and a turn that
// called it wakes the parent when it ends.

const it = testEffect(AppNodeBuilder.build(Tool.node, toolNodeReplacements()))

const top = Session.ID.make("ses_ask_top")
const lead = Session.ID.make("ses_ask_lead")

const sessions = Layer.succeed(
  Session.Service,
  // Only `get` is read: whether the chat has a parent.
  // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
  {
    get: (sessionID: Session.ID) => Effect.succeed({ id: sessionID, ...(sessionID === lead ? { parentID: top } : {}) }),
  } as unknown as Session.Interface,
)

describe("AskParentTool", () => {
  it.effect("is offered only in a chat with a parent, and tells the asker its parent is woken when its turn ends", () =>
    Effect.gen(function* () {
      const hooks: Array<(event: SessionHooks["context"]) => Effect.Effect<void>> = []
      yield* registerToolPlugin(AskParentTool.Plugin, {
        session: {
          hook: (name, callback) =>
            Effect.sync(() => {
              if (name === "context") hooks.push(callback as (event: SessionHooks["context"]) => Effect.Effect<void>)
              return { dispose: Effect.void }
            }),
        },
      }).pipe(Effect.provide(sessions))
      const registry = yield* Tool.Service
      const definition = (yield* toolDefinitions(registry)).find((tool) => tool.name === "ask_parent")
      expect(definition?.description).toBe(
        "Ask the agent that started you for something only it can give: a decision across its subagents, a resource another of its subagents holds, or an answer you can't go on without. Your parent is woken when this turn ends, even while your own subagents or jobs still run; without this call, an update reaches it only as a quiet note it reads later. Don't use it for progress or to say you finished: a finish always wakes it. Ask, then end your turn: the answer comes as your next message.",
      )
      expect(definition?.inputSchema).toHaveProperty("required", ["question"])

      const offered = (sessionID: Session.ID) =>
        Effect.gen(function* () {
          const event = {
            sessionID,
            agent: toolIdentity.agent,
            system: [],
            messages: [],
            tools: { ask_parent: { description: AskParentTool.description, input: {} } },
            options: {},
          } as unknown as SessionHooks["context"]
          yield* Effect.forEach(hooks, (hook) => hook(event), { discard: true })
          return "ask_parent" in event.tools
        })
      expect(yield* offered(top)).toBe(false)
      expect(yield* offered(lead)).toBe(true)

      expect(
        yield* executeTool(registry, {
          sessionID: lead,
          ...toolIdentity,
          call: {
            type: "tool-call",
            id: "call-ask",
            name: "ask_parent",
            input: { question: "Can I take the GPU lock?" },
          },
        }),
      ).toMatchObject({
        status: "completed",
        content: [{ type: "text", text: "Your parent is woken with this question when your turn ends. End your turn now." }],
      })
    }),
  )
})
