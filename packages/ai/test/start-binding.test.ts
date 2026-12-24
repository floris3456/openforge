import { expect, test } from "bun:test"
import { StartBinding } from "../src/protocols/start-binding.js"
import {
  amazonBedrock,
  anthropic,
  anthropicCompatible,
  azure,
  googleVertex,
  openaiCompatible,
  vercelAIGateway,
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
  const messages = anthropicCompatible({ baseURL: "https://cpp.test/v1", provider: "cliproxypacer" })
  const cpp = openaiCompatible({ baseURL: "https://cpp.test/v1", provider: "cliproxypacer" })
  expect(StartBinding.of(messages.model("claude-opus-5-6"))).toEqual({ maker: "anthropic", tools: true })
  expect(StartBinding.of(cpp.model("gpt-6.2-sol", { api: "responses" }))).toEqual({ maker: "openai", tools: true })
  expect(StartBinding.of(cpp.model("gemini-4-neon-xhigh", { api: "responses" }))).toEqual({
    maker: "google",
    tools: false,
  })
  expect(StartBinding.of(anthropic({ apiKey: "test" }).model("claude-opus-5-6"))).toEqual({
    maker: "anthropic",
    tools: true,
  })
  expect(StartBinding.of(cpp.model("deepseek/deepseek-v4.1-flash", { api: "responses" }))).toBeUndefined()
})

test("a cloud or a gateway that runs Claude gets no tools at the end by the model's version alone", () => {
  // They speak Anthropic's protocol, whose name their routes carry, and may lack the beta: a catalog's entry says so.
  for (const model of [
    googleVertex({ accessToken: "test", location: "global", project: "test" }).model("claude-opus-5-6", {
      api: "messages",
    }),
    amazonBedrock({ apiKey: "test", region: "us-east-1" }).model("claude-opus-5-6", { api: "messages" }),
    azure({ apiKey: "test", baseURL: "https://azure.test/v1" }).model("claude-opus-5-6", { api: "messages" }),
    vercelAIGateway({ apiKey: "test" }).model("anthropic/claude-opus-5-6", { api: "messages" }),
  ])
    expect([model.provider, StartBinding.of(model)]).toEqual([model.provider, { maker: "anthropic", tools: false }])
})
