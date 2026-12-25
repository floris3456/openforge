import { Permission } from "@opencode/core/permission"
import { expect } from "bun:test"
import { Automation } from "@opencode/core/automation"
import { CodeModeCatalog } from "@opencode/core/codemode/catalog"
import { CodeModeInstructions } from "@opencode/core/codemode/instructions"
import { Flag } from "@opencode/core/flag"
import { Location } from "@opencode/core/location"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginHost } from "@opencode/core/plugin/host"
import { Provider } from "@opencode/core/provider"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { ArtifactTools } from "@opencode/core/tool/plugin/artifact"
import { AutomationTools } from "@opencode/core/tool/plugin/automation"
import { McpResourceTools } from "@opencode/core/tool/plugin/mcp-resource"
import { OpenCodeTools } from "@opencode/core/tool/plugin/opencode"
import { Model } from "@opencode/schema/model"
import { Effect, Layer } from "effect"
import { testEffect } from "./lib/effect"
import { codeModeListings, toolIdentity } from "./lib/tool"
import { PluginTestLayer } from "./plugin/fixture"

// Flags read config once a config event reaches them, so the artifacts flag is turned on where the layer is built.
const it = testEffect(PluginTestLayer.pipe(Layer.provide(Layer.succeed(Flag.Overrides, "artifacts"))))

// Google's Antigravity backend answers a fake 429 to a system instruction that names `tools.opencode.`; the names the
// model sees say openforge (the owner's decision of 2026-11-05).
it.effect("the model sees openforge's own tools under openforge, never opencode", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const host = yield* PluginHost.make(plugins, "test")
    yield* OpenCodeTools.Plugin.effect(host)
    yield* McpResourceTools.Plugin.effect(host)
    yield* ArtifactTools.Plugin.effect(host)
    yield* AutomationTools.Plugin.effect(host).pipe(Effect.provide(Layer.mock(Automation.Service)({})))

    const location = yield* Location.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({ location: Location.Ref.make({ directory: location.directory }) })
    const registry = yield* Tool.Service
    const snapshot = yield* registry.snapshot()
    const catalog = snapshot.codeModeCatalog ?? { tools: [] }
    const hooks = yield* PluginHooks.Service
    const event = yield* hooks.trigger("session", "context", {
      sessionID: session.id,
      model: Model.Ref.make({ id: Model.ID.make("test"), providerID: Provider.ID.make("test") }),
      system: [],
      messages: [],
      options: {},
      agent: toolIdentity.agent,
      tools: { execute: { description: "execute", input: {} } },
    })
    const rendered = CodeModeInstructions.render(CodeModeCatalog.build(catalog, { whole: Infinity }))

    expect(catalog.tools.map((entry) => entry.name)).toContain("openforge")
    expect(catalog.tools.map((entry) => entry.name)).not.toContain("opencode")
    expect(codeModeListings(catalog).map((item) => item.path)).toEqual(
      expect.arrayContaining([
        "openforge.session.move",
        "openforge.models",
        "openforge.list_mcp_resources",
        "openforge.artifact_create",
        "automation.create",
      ]),
    )
    // openforge: since v2.6.7 a group's line has no count of its tools: a tool more or less leaves a chat's start as it
    // was.
    expect(rendered).toContain("\n- openforge // ")
    expect(rendered).not.toMatch(/\bopencode\b/)
    // These tools add nothing to the system prompt, so no name of theirs can stand there.
    expect(event.system).toEqual([])
    // Direct names, as a model without Code Mode gets them.
    const direct = (yield* registry.snapshot(
      Permission.Policy.fromRules([{ action: "execute", resource: "*", effect: "deny" }]),
    )).definitions.map((tool) => tool.name)
    expect(direct).toContain("openforge_session_move")
    expect(direct.filter((name) => name.startsWith("opencode"))).toEqual([])
  }),
)
