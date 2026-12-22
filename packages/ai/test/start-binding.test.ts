import { expect, test } from "bun:test"
import { StartBinding } from "../src/protocols/start-binding.js"
import {
  AmazonBedrockMantle,
  Anthropic,
  AnthropicCompatible,
  Azure,
  GoogleVertexMessages,
  OpenAICompatibleResponses,
  VercelAIGateway,
} from "../src/providers.js"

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
  expect(StartBinding.of(messages.model("claude-opus-5-6"))).toEqual({ maker: "anthropic", tools: true })
  expect(StartBinding.of(responses.model("gpt-6.2-sol"))).toEqual({ maker: "openai", tools: true })
  expect(StartBinding.of(responses.model("gemini-4-neon-xhigh"))).toEqual({ maker: "google", tools: false })
  expect(StartBinding.of(Anthropic.configure({ apiKey: "test" }).model("claude-opus-5-6"))).toEqual({
    maker: "anthropic",
    tools: true,
  })
  expect(StartBinding.of(responses.model("deepseek/deepseek-v4.1-flash"))).toBeUndefined()
})

test("a cloud or a gateway that runs Claude gets no tools at the end by the model's version alone", () => {
  // They speak Anthropic's protocol, whose name their routes carry, and may lack the beta: a catalog's entry says so.
  for (const model of [
    GoogleVertexMessages.configure({ accessToken: "test", location: "global", project: "test" }).model(
      "claude-opus-5-6",
    ),
    AmazonBedrockMantle.configure({ apiKey: "test", region: "us-east-1" }).messages("claude-opus-5-6"),
    Azure.configure({ apiKey: "test", baseURL: "https://azure.test/v1" }).messages("claude-opus-5-6"),
    VercelAIGateway.configure({ apiKey: "test" }).messages("anthropic/claude-opus-5-6"),
  ])
    expect([model.route.id, StartBinding.of(model)]).toEqual([model.route.id, { maker: "anthropic", tools: false }])
})
