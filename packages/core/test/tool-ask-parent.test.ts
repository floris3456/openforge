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

const missing = Session.ID.make("ses_ask_missing")

// Only `get` is read: whether the chat has a parent. Each read is kept in `reads`.
const sessions = (reads: Session.ID[] = []) =>
  Layer.succeed(
    Session.Service,
    // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
    {
      get: (sessionID: Session.ID) =>
        Effect.suspend(() => {
          reads.push(sessionID)
          if (sessionID === missing) return Effect.fail(new Session.NotFoundError({ sessionID }))
          return Effect.succeed({ id: sessionID, ...(sessionID === lead ? { parentID: top } : {}) })
        }),
    } as unknown as Session.Interface,
  )

/** Registers the tool's plugin with `layer` and returns its `context` hooks. */
const contextHooks = (layer: Layer.Layer<Session.Service>) =>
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
    }).pipe(Effect.provide(layer))
    return hooks
  })

/** One step's `context` hooks in `sessionID`: whether `ask_parent` stays in the step's tools. */
const offered = (hooks: ReadonlyArray<(event: SessionHooks["context"]) => Effect.Effect<void>>, sessionID: Session.ID) =>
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

describe("AskParentTool", () => {
  it.effect("is offered only in a chat with a parent, and tells the asker its parent is woken when its turn ends", () =>
    Effect.gen(function* () {
      const hooks = yield* contextHooks(sessions())
      const registry = yield* Tool.Service
      const definition = (yield* toolDefinitions(registry)).find((tool) => tool.name === "ask_parent")
      expect(definition?.description).toBe(
        "Ask the agent that started you for something only it can give: a decision across its subagents, a resource another of its subagents holds, or an answer you can't go on without. Your parent is woken when this turn ends, even while your own subagents or jobs still run; without this call, an update reaches it only as a quiet note it reads later. Don't use it for progress or to say you finished: a finish always wakes it. Ask, then end your turn: the answer comes as your next message.",
      )
      expect(definition?.inputSchema).toHaveProperty("required", ["question"])

      expect(yield* offered(hooks, top)).toBe(false)
      expect(yield* offered(hooks, lead)).toBe(true)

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

  // Task qsvpq62rk2fq: a chat's parent never changes, so a step reads nothing. 0.0.114 read the chat at every step:
  // 1.5 reads a turn in the load check's chats, some 60 µs each.
  it.effect("reads whether a chat has a parent once, not at every step", () =>
    Effect.gen(function* () {
      const reads: Session.ID[] = []
      const hooks = yield* contextHooks(sessions(reads))
      for (const _ of [1, 2, 3]) {
        expect(yield* offered(hooks, top)).toBe(false)
        expect(yield* offered(hooks, lead)).toBe(true)
      }
      expect(reads).toEqual([top, lead])

      // A chat that isn't found is read again: it may be made later.
      expect(yield* offered(hooks, missing)).toBe(false)
      expect(yield* offered(hooks, missing)).toBe(false)
      expect(reads).toEqual([top, lead, missing, missing])
    }),
  )
})
