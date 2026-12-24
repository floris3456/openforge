import { expect } from "bun:test"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Bus } from "@opencode/core/bus"
import { CodeModeTool } from "@opencode/core/codemode/tool"
import { Database } from "@opencode/core/database/database"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-services"
import { Plugin } from "@opencode/core/plugin"
import { AbsolutePath } from "@opencode/core/schema"
import { Tool } from "@opencode/core/tool"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Effect } from "effect"
import path from "path"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, LocationServiceMap.node]), [
    Global.node.replace(tempGlobalLayer),
    offlineModels,
  ]),
)

// Upstream's tools that create other chats and write to them (`experimental.session_tools`): openforge doesn't offer
// them, whatever the setting says. The whole list of built-in plugins runs here, as in the service.
it.live("offers no tools that create or write to other chats, even when the setting asks for them", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped("opencode-cross-session-")
    yield* Effect.promise(() =>
      Bun.write(path.join(directory.path, "opencode.json"), JSON.stringify({ experimental: { session_tools: true } })),
    )
    const names = yield* Effect.gen(function* () {
      yield* (yield* Plugin.Service).awaitActivation
      return (yield* (yield* Tool.Service).list()).map(CodeModeTool.qualifiedName)
    }).pipe(
      Effect.scoped,
      Effect.provide(
        LocationServiceMap.Service.get(Location.Ref.make({ directory: AbsolutePath.make(directory.path) })),
      ),
    )
    expect(names).toContain("openforge.session.rename")
    expect(names.filter((name) => /^open\w+\.session\.(create|prompt)$/.test(name))).toEqual([])
  }),
)
