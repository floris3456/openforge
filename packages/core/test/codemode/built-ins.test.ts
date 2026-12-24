import { describe, expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Effect } from "effect"
import { Bus } from "@opencode/core/bus"
import { CodeModeCatalog } from "@opencode/core/codemode/catalog"
import { CodeModeInstructions } from "@opencode/core/codemode/instructions"
import { Token } from "@opencode/core/util/token"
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
import { codeModeListed, toolIdentity } from "../lib/tool"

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

const registryIn = Effect.fnUntraced(function* (location: Location.Ref) {
  const locations = yield* LocationServiceMap.Service
  yield* Plugin.Service.use((plugins) => plugins.awaitActivation).pipe(Effect.provide(locations.get(location)))
  return yield* Tool.Service.pipe(Effect.provide(locations.get(location)))
})

const builtIns = tmpdirScoped().pipe(
  Effect.flatMap((dir) =>
    Effect.gen(function* () {
      const registry = yield* registryIn(Location.Ref.make({ directory: AbsolutePath.make(dir.path) }))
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
      expect(codeModeListed(catalog, { whole: 0 })).toEqual([])
    }),
  )

  it.live("lists every built-in tool by its namespace's line, at most 1,000 tokens with search's signature", () =>
    Effect.gen(function* () {
      const catalog = yield* builtIns
      expect(catalog.tools.map((entry) => entry.name)).toEqual(
        expect.arrayContaining(["automation", "machine", "openforge"]),
      )
      expect(codeModeListed(catalog)).toEqual([])
      const text = CodeModeInstructions.render(CodeModeCatalog.build(catalog))
      expect(text).toContain("- search(query: string | {")
      // openforge: since v2.6.7 a group's line has no count of its tools: a tool more or less leaves a chat's start as
      // it was.
      expect(text).toMatch(/^- openforge \/\/ Tools for managing openforge itself/m)
      expect(text).not.toContain("tools.automation.create(")
      expect(text).not.toContain("tools.openforge.worktree_create(")
      expect(Token.estimate(text)).toBeLessThanOrEqual(1_000)
    }),
  )
})

// The workspace's task bdcekjsbeavj: 0.0.160 refused an unknown field in a registry without plugins, as the tests built
// it, and dropped it live: the built-in plugin that repairs inputs took it out first. So these run with every plugin.
describe("a program's call with a field its tool doesn't have", () => {
  it.live("is refused by the built-in tools, in one line that names their fields", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(dir.path, "opencode.json"),
          JSON.stringify({ media: { image: { optimize: true } }, experimental: { machines: true } }),
        ),
      )
      const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
      const registry = yield* registryIn(location)
      const session = yield* (yield* Session.Service).create({ location, agent: toolIdentity.agent })
      const snapshot = yield* registry.snapshot()
      const said = (call: string) =>
        snapshot
          .execute({
            ...toolIdentity,
            sessionID: session.id,
            call: {
              type: "tool-call",
              id: "call-built-in",
              name: "execute",
              input: {
                code: `try { return JSON.stringify(await tools.${call}) } catch (error) { return error.message }`,
              },
            },
          })
          .pipe(Effect.map((result) => (result.content[0]?.type === "text" ? result.content[0].text : "")))

      const noPath = "image_show did not run: it has no field `path`. Its fields are `id` and `zoom`."
      expect(yield* said('image.show({ path: "/tmp/x.png" })')).toBe(noPath)
      expect(yield* said('image.show({ id: 1, path: "/tmp/x.png" })')).toBe(noPath)
      // Its id needs a repair too, which doesn't hide the field.
      expect(yield* said('image.show({ id: "1", path: "/tmp/x.png" })')).toBe(noPath)
      expect(yield* said("machine.list({ nonsense: true })")).toBe(
        "machine_list did not run: it takes no fields, not `nonsense`.",
      )
      const nested = yield* said("image.show({ id: 1, zoom: { x: 0, y: 0, width: 9, height: 9, scale: 2 } })")
      expect(nested).toContain("- zoom.scale: Unknown field")
      // openforge: since v2.6.7 by the input the tool takes, where ours wrote out the call: a program needs just that.
      expect(nested).toContain("Expected input: { id?: number; zoom?: {")
      expect(yield* said("machine.list({})")).toBe('{"machines":[]}')
    }),
  )
})
