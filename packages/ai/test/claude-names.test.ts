import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { ai, Message } from "../src/effect.js"
import { AnthropicMessages } from "../src/protocols/anthropic-messages.js"
import { claudeVersion } from "../src/protocols/utils/claude-model.js"
import { amazonBedrock, anthropic } from "../src/providers.js"
import { compileRequest, prepareTransport } from "../src/route/client.js"
import { it } from "./lib/effect.js"

// What a name carries after its version: a snapshot date, Claude Code's `[1m]` window, CLIProxyPacer's `(high)`.
const ENDINGS = ["", "-20261101", "[1m]", "(high)", "[1m](high)", "-20261101[1m]", "-20261101(high)"]
const PREFIXES = ["", "anthropic/", "auto/anthropic/", "us.anthropic."]
const names = (...versions: readonly string[]) =>
  versions.flatMap((version) =>
    PREFIXES.flatMap((prefix) => ENDINGS.map((ending) => `${prefix}claude-${version}${ending}`)),
  )

describe("claudeVersion", () => {
  test.each(names("opus-5-6", "opus-5.6"))("%s is Opus 5.6", (id) => {
    expect(claudeVersion(id)).toMatchObject({ family: "opus", major: 5, minor: 6 })
  })

  test.each(names("sonnet-5"))("%s is Sonnet 5", (id) => {
    expect(claudeVersion(id)).toMatchObject({ family: "sonnet", major: 5, minor: 0 })
  })

  test.each([
    ["claude-opus-4-20250514", 4, 0],
    ["claude-opus-4-6-thinking", 4, 6],
    ["claude-opus-5-5-fast", 5, 5],
    ["claude-opus-5-6@default", 5, 6],
    ["claude-opus-4-5@20251101", 4, 5],
    ["anthropic/claude-opus-4.6:thinking:low", 4, 6],
    ["us.anthropic.claude-opus-4-6-v1[1m]", 4, 6],
  ] as const)("%s is Opus %i.%i", (id, major, minor) => {
    expect(claudeVersion(id)).toMatchObject({ family: "opus", major, minor })
  })

  test.each([
    "claude-opus-latest",
    "claude-opus-latest[1m]",
    "claude-mythos-preview",
    "claude-3-5-haiku-20241022",
    "kimi-k3[1m]",
    "gpt-5.5(high)",
    "qwen/qwen3.8-27b-fable",
    "opus-5-6[1m]",
    "notclaude-opus-5-6[1m]",
    "gemma-4-31b-claude-4.6-opus-reasoning-distilled",
  ])("%s has no version", (id) => {
    expect(claudeVersion(id)).toBeUndefined()
  })
})

describe("the request on a name with an ending", () => {
  const provider = anthropic({ apiKey: "test" })
  const compile = (id: string, messages: readonly Message[]) =>
    compileRequest(ai.request({ model: provider.model(id), messages, cache: "none" })).pipe(
      Effect.map((compiled) => compiled.body as AnthropicMessages.AnthropicMessagesBody),
    )
  const updated = [Message.user("Before."), Message.system("Update."), Message.assistant("After.")]

  for (const id of names("opus-5-6", "sonnet-5-5"))
    it.effect(`${id} drops thinking bound to a changed start`, () =>
      Effect.gen(function* () {
        const request = ai.request({ model: provider.model(id), prompt: "Hello" })
        const compiled = yield* compileRequest(request)
        const prepared = yield* prepareTransport(
          AnthropicMessages.api,
          compiled.body as AnthropicMessages.AnthropicMessagesBody,
          request,
        )
        expect(compiled.body).toMatchObject({
          model: id,
          thinking: { type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } },
        })
        expect(prepared.request.headers["anthropic-beta"]).toContain("thinking-binding-controls-2026-08-01")
      }),
    )

  for (const id of names("opus-4-8", "sonnet-5", "opus-5-6"))
    it.effect(`${id} takes system updates in mid-chat`, () =>
      Effect.gen(function* () {
        const body = yield* compile(id, updated)
        expect(body.messages.map((message) => message.role)).toEqual(["user", "system", "assistant"])
      }),
    )

  for (const id of [...names("opus-4-7", "sonnet-4-6"), "kimi-k3[1m]", "claude-opus-latest[1m]"])
    it.effect(`${id} takes neither`, () =>
      Effect.gen(function* () {
        const body = yield* compile(id, updated)
        expect(body.thinking).toBeUndefined()
        expect(body.messages.map((message) => message.role)).toEqual(["user", "assistant"])
      }),
    )

  for (const ending of ["", "-v1:0", "-v1[1m]", "[1m]"])
    it.effect(`Bedrock's us.anthropic.claude-opus-5-6${ending} drops thinking bound to a changed start`, () =>
      Effect.gen(function* () {
        const model = amazonBedrock({ baseURL: "https://bedrock-runtime.test", apiKey: "test-bearer" }).model(
          `us.anthropic.claude-opus-5-6${ending}`,
        )
        const compiled = yield* compileRequest(ai.request({ model, prompt: "Hello", cache: "none" }))
        expect(compiled.body).toMatchObject({
          additionalModelRequestFields: {
            thinking: { type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } },
          },
        })
      }),
    )
})
