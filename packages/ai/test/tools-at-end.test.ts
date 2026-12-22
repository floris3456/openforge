import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { HttpClientRequest } from "effect/http"
import { ai, LanguageModel, Message, ToolCallPart, ToolDefinition } from "../src/effect.js"
import { OpenAICompatibleResponses } from "../src/protocols/openai-compatible-responses.js"
import { AnthropicCompatible, OpenAI, OpenAICompatibleResponses as Compatible } from "../src/providers.js"
import { compileRequest } from "../src/route/client.js"
import { it } from "./lib/effect.js"
import { dynamicResponse } from "./lib/http.js"

// openforge (the workspace's spec `docs/specs/frozen-prefix.md`, rule 4): a tool that comes, changes or goes mid-chat
// is sent at the end, by the model's version and with no entry in a catalog, so that each request begins with the one before.

const defineTool = (name: string, description = `${name} tool`) =>
  ToolDefinition.make({ name, description, inputSchema: { type: "object" } })
const read = defineTool("read")
const edit = defineTool("edit")
const track = defineTool("track")
const base = { baseURL: "https://cpp.test/v1", provider: "cliproxypacer", apiKey: "test" }
const gpt = Compatible.configure(base).model("gpt-6.2-sol")
const claude = AnthropicCompatible.configure(base).model("claude-haiku-5-5")

const turns = [
  [Message.user("One."), Message.assistant("First.")],
  [Message.user("Two."), Message.tools({ add: [track] })],
  [
    Message.assistant([ToolCallPart.make({ id: "call-1", name: "track", input: {} })]),
    Message.tool({ id: "call-1", name: "track", result: "Utrecht" }),
    Message.tools({ add: [defineTool("edit", "edit v2")], remove: ["track"] }),
  ],
  [Message.assistant("Third."), Message.user("Four.")],
]
const bodies = (model: LanguageModel) =>
  Effect.forEach(turns, (_, index) =>
    compileRequest(
      ai.request({ model, tools: [read, edit], messages: turns.slice(0, index + 1).flat(), cache: "none" }),
    ).pipe(Effect.map((compiled) => compiled.body as Record<string, any>)),
  )
const beginsWith = (next: ReadonlyArray<unknown>, before: ReadonlyArray<unknown>) =>
  expect(JSON.stringify(next.slice(0, before.length))).toBe(JSON.stringify(before))

describe("tools at the end, by the model's version", () => {
  it.effect("GPT on an OpenAI-compatible endpoint: additional_tools items, its first tools staying in tools", () =>
    Effect.gen(function* () {
      const sent = yield* bodies(gpt)
      for (const [index, body] of sent.entries()) {
        expect(body.tools.map((tool: any) => [tool.name, tool.description])).toEqual([
          ["read", "read tool"],
          ["edit", "edit tool"],
        ])
        if (index > 0) beginsWith(body.input, sent[index - 1]!.input)
      }
      const added = sent[3]!.input.filter((item: any) => item.type === "additional_tools")
      expect(added.map((item: any) => item.tools.map((tool: any) => tool.description))).toEqual([
        ["track tool"],
        ["edit v2"],
      ])
      expect(JSON.stringify(sent[3]!.input)).toContain("These tools are no longer available. Do not call them: track.")
    }),
  )

  it.effect("GPT on OpenAI's own endpoint: the same, so an upgrade leaves a chat's start as it was", () =>
    Effect.gen(function* () {
      const sent = yield* bodies(OpenAI.configure({ apiKey: "test" }).responses("gpt-6.2-sol"))
      for (const [index, body] of sent.entries()) {
        expect(body.tools.map((tool: any) => tool.name)).toEqual(["read", "edit"])
        if (index > 0) beginsWith(body.input, sent[index - 1]!.input)
      }
    }),
  )

  it.effect("Claude: tool_addition and tool_removal in a system message", () =>
    Effect.gen(function* () {
      const sent = yield* bodies(claude)
      for (const [index, body] of sent.entries()) {
        expect(body.tools.map((tool: any) => tool.name)).toEqual(["read", "edit"])
        if (index > 0) beginsWith(body.messages, sent[index - 1]!.messages)
      }
      const blocks = sent[3]!.messages.flatMap((message: any) => (message.role === "system" ? message.content : []))
      expect(blocks.map((block: any) => [block.type, block.tool.definition?.description ?? block.tool.name])).toEqual([
        ["tool_addition", "track tool"],
        ["tool_addition", "edit v2"],
        ["tool_removal", "track"],
      ])
    }),
  )

  it.effect("a model that takes none has them in its tools, as before", () =>
    Effect.gen(function* () {
      for (const model of [
        Compatible.configure(base).model("gemini-4-neon-xhigh"),
        Compatible.configure(base).model("gpt-6.1"),
      ]) {
        const last = (yield* bodies(model))[3]!
        expect(last.tools.map((tool: any) => tool.description)).toEqual(["read tool", "edit v2"])
        expect(JSON.stringify(last.input)).not.toContain("additional_tools")
      }
    }),
  )

  it.effect("a summary's request to CLIProxyPacer keeps them where the turn has them", () =>
    Effect.gen(function* () {
      const messages = turns.flat()
      const turn = (yield* bodies(gpt))[3]!
      const seen: any[] = []
      const http = dynamicResponse((input) =>
        Effect.gen(function* () {
          const web = yield* HttpClientRequest.toWeb(input.request).pipe(Effect.orDie)
          seen.push(JSON.parse(yield* Effect.promise(() => web.text())))
          return input.respond(
            JSON.stringify({
              object: "response.compaction",
              output: [{ type: "compaction", id: "cmp_1", encrypted_content: "x" }],
            }),
            { headers: { "content-type": "application/json" } },
          )
        }),
      )
      const route = gpt.route.with({ provider: "cliproxypacer", endpoint: { baseURL: base.baseURL } })
      for (const [endpoint, id] of [
        [OpenAICompatibleResponses.compact, "gpt-6.2-sol"],
        [OpenAICompatibleResponses.compactSystemParts, "claude-haiku-5-5"],
      ] as const) {
        const request = ai.request({
          // A Messages chat's own model says what its turns carry (openforge's `pacer/summaries.ts`).
          model: route
            .with({ compact: { endpoint } })
            .model({ id, capabilities: { tools: { updates: ["add", "replace", "remove"] } } }),
          tools: [read, edit],
          messages,
        })
        if (!ai.canCompact(request)) throw new Error("the route compacts")
        yield* ai.compact(request).pipe(Effect.provide(http))
      }
      expect(seen).toHaveLength(2)
      for (const body of seen) {
        expect(body.tools.map((tool: any) => tool.description)).toEqual(["read tool", "edit tool"])
        expect(body.input).toEqual(turn.input)
      }
    }),
  )
})
