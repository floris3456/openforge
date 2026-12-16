import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { Bus } from "@opencode/core/bus"
import { Credential } from "@opencode/core/credential"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Integration } from "@opencode/core/integration"
import { Location } from "@opencode/core/location"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { location } from "./fixture/location"
import { testEffect } from "./lib/effect"

// A start rebuilds every provider about 50 times, and each rebuild copied all of the catalog's 329 providers (task
// b0vtwejpw7w2 in the QuettaForge workspace). A provider is now copied only when a transform updates it.

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Provider.node, Bus.node, Credential.node, Integration.node, Database.node]), [
    Location.node.replace(
      Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make("test") }))),
    ),
  ]),
)

it.effect("a provider's definition is shared until a transform updates it, and then only the copy changes", () =>
  Effect.gen(function* () {
    const providers = yield* Provider.Service
    const plain = { ...Provider.Info.empty(Provider.ID.make("plain")), name: "Plain" }
    const edited = { ...Provider.Info.empty(Provider.ID.make("edited")), name: "Edited" }
    yield* providers.transform((editor) => {
      editor.add({ info: plain, models: [] })
      editor.add({ info: edited, models: [] })
    })
    yield* providers.transform((editor) => editor.update(edited.id, (provider) => (provider.name = "Changed")))

    const records = (yield* providers.snapshot()).records
    expect(records.get(plain.id)?.provider).toBe(plain)
    expect(Object.isFrozen(plain)).toBe(true)
    expect(records.get(edited.id)?.provider).not.toBe(edited)
    expect(records.get(edited.id)?.provider.name).toBe("Changed")
    expect(edited.name).toBe("Edited")
  }),
)
