export * as MachineLocations from "./locations.js"

import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Effect, Layer } from "effect"
import { LocationServiceMap } from "../location-service-map.js"
import { MachineCommand } from "./command.js"
import { MachinePlacePath } from "./place-path.js"
import { MachinePlace } from "./place.js"

// The Locations of a machine stand on its services (`MachinePlace.host`), so they end with them: one opened again on a
// machine added under the same name is built on the new one (workspace task 579984dtj3v5). `MachinePlace` comes first
// among the dependencies, as it must let go first: a Location built in between would stand on the old services.

export const node = makeGlobalNode({
  name: "machine-locations",
  layer: Layer.effectDiscard(
    Effect.gen(function* () {
      const commands = yield* MachineCommand.Service
      const locations = yield* LocationServiceMap.Service
      yield* commands.onForget((id) =>
        Effect.gen(function* () {
          const refs = yield* locations.keys
          yield* Effect.forEach(
            refs.filter((ref) => MachinePlacePath.parse(ref.directory)?.machine === id),
            locations.invalidate,
            { discard: true, concurrency: "unbounded" },
          )
        }),
      )
    }),
  ),
  deps: [MachinePlace.node, MachineCommand.node, LocationServiceMap.node],
})
