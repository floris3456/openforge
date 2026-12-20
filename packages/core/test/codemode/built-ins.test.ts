import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { Bus } from "@opencode/core/bus"
import { CodeModeCatalog } from "@opencode/core/codemode/catalog"
import { CodeModeInstructions } from "@opencode/core/codemode/instructions"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Job } from "@opencode/core/job"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Plugin } from "@opencode/core/plugin"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionStore } from "@opencode/core/session/store"
import { Tool } from "@opencode/core/tool"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { tempGlobalLayer } from "../fixture/global"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

// openforge's own Code Mode tools, through its real plugins: automation, cd, image, machine, openforge and the rest.
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      Job.node,
      Session.node,
      SessionExecution.node,
      LocationServiceMap.node,
      SessionStore.node,
    ]),
    [Global.node.replace(tempGlobalLayer), offlineModels],
  ),
)

const builtIns = tmpdirScoped().pipe(
  Effect.flatMap((dir) =>
    Effect.gen(function* () {
      const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
      const locations = yield* LocationServiceMap.Service
      yield* Plugin.Service.use((plugins) => plugins.awaitActivation).pipe(Effect.provide(locations.get(location)))
      const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(location)))
      return (yield* registry.snapshot()).codeModeCatalog!
    }),
  ),
)

// The workspace's task apwm0ahjafbz: TheorySnap's agents called the built-in Code Mode tools a few times a week, yet
// 0.0.119 showed six of their signatures on every request (automation's create, the four of openforge's own its
// registration pinned, and the cd tool enter and leave replaced since), 3,140 of a request's tokens for the whole catalog. They are listed by their namespace's line,
// their signatures through search.
describe("openforge's built-in Code Mode catalog", () => {
  it.live("pins none of openforge's own tools", () =>
    Effect.gen(function* () {
      const catalog = yield* builtIns
      expect(
        CodeModeCatalog.summarize(catalog, { budget: 0 }).namespaces.flatMap((namespace) =>
          namespace.entries.map((entry) => entry.path),
        ),
      ).toEqual([])
    }),
  )

  it.live("lists every built-in tool by its namespace's line, at most 1,000 tokens with search's signature", () =>
    Effect.gen(function* () {
      const summary = CodeModeCatalog.summarize(yield* builtIns)
      expect(summary.namespaces.map((namespace) => namespace.name)).toEqual(
        expect.arrayContaining(["automation", "machine", "openforge"]),
      )
      expect(summary.namespaces.every((namespace) => namespace.entries.length === 0)).toBe(true)
      const text = CodeModeInstructions.render(summary)
      expect(text).toContain("- search(query: string | {")
      expect(text).toMatch(/^- openforge \(\d+ tools, none shown\) \/\/ Tools for managing openforge itself/m)
      expect(text).not.toContain("tools.automation.create(")
      expect(text).not.toContain("tools.openforge.worktree_create(")
      expect(CodeModeCatalog.cost(text)).toBeLessThanOrEqual(1_000)
    }),
  )
})
