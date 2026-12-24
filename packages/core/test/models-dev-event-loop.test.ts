import { expect } from "bun:test"
import { ModelsDev } from "@opencode/core/models-dev"
import { Effect } from "effect"
import snapshotText from "../src/models-dev/snapshot.txt" with { type: "text" }
import { it } from "./lib/effect"

// Normalizing the bundled catalog's 11,000 models in one go held a starting service's event loop for 4.7-5.9 s on a
// starved Mac, so it answered nothing (task b0vtwejpw7w2 in the QuettaForge workspace).
it.live("normalizing the catalog gives the event loop turns", () =>
  Effect.gen(function* () {
    const turns = { count: 0 }
    const timer = setInterval(() => turns.count++, 1)
    const snapshots = yield* ModelsDev.decodeSnapshot(snapshotText).pipe(
      Effect.ensuring(Effect.sync(() => clearInterval(timer))),
    )
    expect(snapshots.length).toBeGreaterThan(100)
    expect(turns.count).toBeGreaterThan(2)
  }),
)

// The provider index deep-freezes the models it is given; prepared frozen, between the turns above, that costs nothing
// later, where it took 25-34 ms at once the first time a Location read its providers.
it.live("prepares the catalog's models frozen", () =>
  Effect.gen(function* () {
    const models = (yield* ModelsDev.decodeSnapshot(snapshotText)).flatMap((provider) => provider.models)
    expect(models.length).toBeGreaterThan(1000)
    expect(models.filter((model) => !Object.isFrozen(model) || !Object.isFrozen(model.cost))).toEqual([])
  }),
)

// openforge: what a build or the cache holds is read back in one JSON, then shared and frozen model by model.
it.live("gives the event loop turns and frozen models when the catalog is read back too", () =>
  Effect.gen(function* () {
    const parsed = JSON.parse(JSON.stringify(yield* ModelsDev.decodeSnapshot(snapshotText)))
    const turns = { count: 0 }
    const timer = setInterval(() => turns.count++, 1)
    const models = (yield* ModelsDev.shared(parsed).pipe(
      Effect.ensuring(Effect.sync(() => clearInterval(timer))),
    )).flatMap((provider) => [...provider.models, ...(provider.speeds ?? [])])
    expect(turns.count).toBeGreaterThan(2)
    expect(models.filter((model) => !Object.isFrozen(model) || !Object.isFrozen(model.cost))).toEqual([])
  }),
)
