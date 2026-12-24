import { describe, expect, test } from "bun:test"
import { Message, ReasoningPart, TextPart, ToolCallPart } from "@opencode/ai/effect"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { SessionMessage } from "@opencode/schema/session-message"
import { SessionHookMessage } from "@opencode/core/session/hook-message"
import { toLLMMessages } from "@opencode/core/session/runner/to-llm-message"
import { DateTime } from "effect"

const signed = { anthropic: { signature: "stored" } }
const thought = () =>
  Message.assistant([ReasoningPart.make({ text: "Think", native: signed }), TextPart.make("Answer")])

describe("SessionHookMessage", () => {
  test("a message no hook changed comes back as itself", () => {
    const messages = [
      Message.user("Hello"),
      thought(),
      { ...thought(), metadata: { source: "test" } },
      Message.make({ role: "assistant", content: [TextPart.make("Done")], native: signed }),
    ]
    const hooked = messages.map(SessionHookMessage.toHook)
    expect(hooked[1]!.content[0]).toEqual({ type: "reasoning", text: "Think", providerMetadata: signed })
    // Each hook's messages are put in shape again for the next.
    const again = hooked.map(SessionHookMessage.toHook)
    expect(again.map(SessionHookMessage.fromHook).map((message, index) => message === messages[index])).toEqual([
      true,
      true,
      true,
      true,
    ])
  })

  test("what a hook changes in place, in the message or in a part, is kept", () => {
    const change = (edit: (message: any) => void) => {
      const message = thought()
      const hooked = SessionHookMessage.toHook(message)
      edit(hooked)
      return SessionHookMessage.fromHook(hooked)
    }
    expect(change((message) => (message.content[0].text = "Edited")).content[0]).toEqual({
      type: "reasoning",
      text: "Edited",
      native: signed,
    })
    expect(
      change((message) => (message.content[0].providerMetadata = { anthropic: { signature: "new" } })),
    ).toMatchObject({ content: [{ native: { anthropic: { signature: "new" } } }, { text: "Answer" }] })
    expect(change((message) => (message.content[0].native = { set: true })).content[0]).toMatchObject({
      native: { set: true },
    })
    expect(change((message) => delete message.content[0].providerMetadata).content[0]).not.toHaveProperty("native")
    expect(change((message) => message.content.push(TextPart.make("More"))).content).toHaveLength(3)
    expect(change((message) => message.content.reverse()).content.map((part) => part.type)).toEqual([
      "text",
      "reasoning",
    ])
    expect(change((message) => (message.content = [])).content).toEqual([])
    expect(change((message) => (message.id = "msg_other"))).toMatchObject({ id: "msg_other" })
  })

  test("a call and its result without provider state are shown to hooks as they are", () => {
    const time = { created: DateTime.makeUnsafe(0), completed: DateTime.makeUnsafe(0) }
    const ref = { providerID: Provider.ID.make("test"), id: Model.ID.make("model") }
    const messages = toLLMMessages(
      [
        SessionMessage.Assistant.make({
          id: SessionMessage.ID.create(),
          type: "assistant",
          agent: Agent.defaultID,
          model: ref,
          content: [
            SessionMessage.AssistantText.make({ type: "text", text: "Reading" }),
            SessionMessage.AssistantTool.make({
              type: "tool",
              id: "call_read",
              name: "read",
              state: { status: "completed", input: {}, content: [{ type: "text", text: "read" }] },
              time,
            }),
          ],
          time,
        }),
      ],
      ref,
      "test",
    )
    expect(messages.map((message) => message.role)).toEqual(["assistant", "tool"])
    for (const message of messages) expect(SessionHookMessage.toHook(message)).toBe(message)
  })

  test("a call's parts keep what they hold", () => {
    const call = Message.assistant([
      ToolCallPart.make({ id: "call", name: "read", input: { path: "a" }, native: signed }),
    ])
    const hooked = SessionHookMessage.toHook(call)
    expect(SessionHookMessage.fromHook({ ...hooked })).toEqual({ ...call })
    expect(SessionHookMessage.fromHook(hooked)).toBe(call)
  })
})
