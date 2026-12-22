import { expect, test } from "bun:test"
import { StartBinding } from "../src/protocols/start-binding.js"
import { AnthropicCompatible, GoogleVertexMessages, OpenAICompatibleResponses } from "../src/providers.js"

test("names the maker of every model whose reasoning is tied to the chat's start, newer versions included", () => {
  const table: ReadonlyArray<readonly [string, StartBinding.Maker | undefined]> = [
    ["claude-opus-5-6", "anthropic"],
    ["claude-opus-5-6(high)", "anthropic"],
    ["claude-haiku-5-5-20261001", "anthropic"],
    ["claude-fable-5-1", "anthropic"],
    ["anthropic/claude-sonnet-6", "anthropic"],
    ["claude-opus-5", undefined],
    ["claude-haiku-4-5-20251001", undefined],
    ["gpt-6.2-sol", "openai"],
    ["gpt-6.2-sol(xhigh)", "openai"],
    ["openai/gpt-6.10", "openai"],
    ["gpt-7-astra", "openai"],
    ["gpt-6.1", undefined],
    ["gpt-6-astra", undefined],
    ["gpt-5.6-sol", undefined],
    ["gemini-4-neon-xhigh", "google"],
    ["gemini-3.8-flash-tiered", "google"],
    ["deepseek/deepseek-v4.1-flash", undefined],
    ["kimi-k3", undefined],
  ]
  expect(table.map(([id]) => [id, StartBinding.maker(id)])).toEqual(table.map((row) => [...row]))
})

test("tells whether the model takes tools at the end by the route it is called by", () => {
  const messages = AnthropicCompatible.configure({ baseURL: "https://cpp.test/v1", provider: "cliproxypacer" })
  const responses = OpenAICompatibleResponses.configure({ baseURL: "https://cpp.test/v1", provider: "cliproxypacer" })
  const vertex = GoogleVertexMessages.configure({ accessToken: "test", location: "global", project: "test" })
  expect(StartBinding.of(messages.model("claude-opus-5-6"))).toEqual({ maker: "anthropic", tools: true })
  expect(StartBinding.of(responses.model("gpt-6.2-sol"))).toEqual({ maker: "openai", tools: true })
  expect(StartBinding.of(responses.model("gemini-4-neon-xhigh"))).toEqual({ maker: "google", tools: false })
  // Google runs it, whose platform has no tool defined in a message.
  expect(StartBinding.of(vertex.model("claude-opus-5-6"))).toEqual({ maker: "anthropic", tools: false })
  expect(StartBinding.of(responses.model("deepseek/deepseek-v4.1-flash"))).toBeUndefined()
})
