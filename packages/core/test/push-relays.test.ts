import path from "path"
import fs from "fs/promises"
import { describe, expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { PushRelays } from "@opencode/core/push/relays"
import { WellKnown } from "@opencode/core/wellknown"
import { emptyWellknownNode } from "./fixture/config-nodes"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(Layer.empty)

/** The origins with real config files under `root`, as the server reads them at start. */
const origins = (root: string, config?: unknown) =>
  Effect.gen(function* () {
    if (config !== undefined)
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(root, "config"), { recursive: true })
        await fs.writeFile(path.join(root, "config", "opencode.json"), JSON.stringify(config))
      })
    return yield* PushRelays.Service.pipe(
      Effect.flatMap((relays) => relays.origins()),
      Effect.provide(
        LayerNode.compile(LayerNode.group([PushRelays.node]), {
          replacements: [
            PushRelays.node.replace(PushRelays.configured({ system: false })),
            Global.node.replace(Global.layerWith({ config: path.join(root, "config"), home: path.join(root, "home") })),
            WellKnown.node.replace(emptyWellknownNode),
            Watcher.node.replace(Watcher.testLayer),
          ],
        }),
      ),
    )
  })

describe("PushRelays.normalize", () => {
  test("writes each relay as its origin and drops what is no URL", () => {
    expect(
      PushRelays.normalize(["https://relay.tailnet.ts.net/", "https://Relay.Example:443", "relay", "data:x"]),
    ).toEqual(["https://relay.tailnet.ts.net", "https://relay.example"])
  })
})

describe("PushRelays.Service", () => {
  it.live("allows Anomaly's two relays when config names none", () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped()).path
      expect(yield* origins(root)).toEqual(PushRelays.defaults)
      expect(yield* origins(root, { push: {} })).toEqual(PushRelays.defaults)
    }),
  )

  it.live("allows only the relays global config names", () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped()).path
      expect(yield* origins(root, { push: { relays: ["https://relay.tailnet.ts.net/"] } })).toEqual([
        "https://relay.tailnet.ts.net",
      ])
    }),
  )

  it.live("allows none when config names an empty list", () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped()).path
      expect(yield* origins(root, { push: { relays: [] } })).toEqual([])
    }),
  )
})
