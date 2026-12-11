import { expect } from "bun:test"
import { SystemPart } from "@opencode/ai/effect"
import { Agent } from "@opencode/core/agent"
import { IdentityPlugin } from "@opencode/core/plugin/identity"
import { Location } from "@opencode/core/location"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginHost } from "@opencode/core/plugin/host"
import { Session } from "@opencode/core/session"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/core/provider"
import { Effect } from "effect"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)

const identity = (name: string, id: string) =>
  ["# Your Model", `- Name: ${name}`, "- Provider ID: test", `- Model ID: ${id}`].join("\n")

const tool = { description: "a tool", input: {} }

const context = (
  id: string,
  tools: SessionHooks["context"]["tools"] = { edit: tool },
  sessionID = Session.ID.make("ses_model_identity"),
): SessionHooks["context"] => ({
  sessionID,
  agent: Agent.ID.make("build"),
  model: Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make(id) }),
  system: [SystemPart.make("Agent prompt"), SystemPart.make("Initial context")],
  messages: [],
  tools,
  options: {},
})

it.effect("inserts the structured model block after the agent prompt", () =>
  Effect.gen(function* () {
    const catalog = yield* Provider.Service
    const hooks = yield* PluginHooks.Service
    const plugins = yield* Plugin.Service
    const pluginHost = yield* PluginHost.make(plugins, "test")
    yield* catalog.transform((editor) => {
      editor.models.update(Provider.ID.make("test"), Model.ID.make("meta/muse-spark-1.1"), (model) => {
        model.name = "Muse Spark"
      })
    })
    yield* IdentityPlugin.Plugin.effect(pluginHost)

    const named = context("meta/muse-spark-1.1")
    yield* hooks.trigger("session", "context", named)
    expect(named.system.map((part) => part.text)).toEqual([
      "Agent prompt",
      identity("Muse Spark", "meta/muse-spark-1.1"),
      "Initial context",
    ])

    const fallback = context("unknown-model")
    yield* hooks.trigger("session", "context", fallback)
    expect(fallback.system.map((part) => part.text)).toEqual([
      "Agent prompt",
      identity("unknown-model", "unknown-model"),
      "Initial context",
    ])
  }),
)

// Workspace spec `docs/specs/standing-text.md`, rule 6: the block goes only where something reads it. An agent that
// writes files names its model in what it writes (an OKF document's `generated.by`), and the models tool and the image
// and video tools' model fields send it to its own provider first; a read-only agent such as explore has neither.
it.effect("gives the model block only to an agent that writes files or may call the models tool", () =>
  Effect.gen(function* () {
    const hooks = yield* PluginHooks.Service
    const plugins = yield* Plugin.Service
    const location = yield* Location.Service
    const sessions = yield* Session.Service
    yield* IdentityPlugin.Plugin.effect(yield* PluginHost.make(plugins, "test"))
    const system = (event: SessionHooks["context"]) =>
      hooks.trigger("session", "context", event).pipe(Effect.map((done) => done.system.map((part) => part.text)))
    const block = identity("test-model", "test-model")
    const without = ["Agent prompt", "Initial context"]

    // Direct tools: one that writes files, or the models tool itself, brings it; reading and searching don't.
    expect(yield* system(context("test-model", { write: tool }))).toContain(block)
    expect(yield* system(context("test-model", { patch: tool }))).toContain(block)
    expect(yield* system(context("test-model", { openforge_models: tool }))).toContain(block)
    expect(yield* system(context("test-model", { read: tool, grep: tool, shell: tool }))).toEqual(without)

    // Inside Code Mode the models tool is there while the chat's rules leave it; denied, the block goes.
    const open = yield* sessions.create({ location: Location.Ref.make({ directory: location.directory }) })
    expect(yield* system(context("test-model", { read: tool, execute: tool }, open.id))).toContain(block)
    const closed = yield* sessions.create({
      location: Location.Ref.make({ directory: location.directory }),
      permissions: [{ action: "openforge_*", resource: "*", effect: "deny" }],
    })
    expect(yield* system(context("test-model", { read: tool, execute: tool }, closed.id))).toEqual(without)
  }),
)
