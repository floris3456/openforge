export * as MachineBuilds from "./builds.js"

import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Context, Effect, Layer } from "effect"

// openforge: the program a machine of another system gets as its worker: this release's, built for that system. Who
// fetches it lives with the upgrade in the CLI, which knows where releases are published and how they are checked.

/** A system as Node names it, so `linux` and `x64`. */
export interface System {
  readonly os: string
  readonly arch: string
}

export interface Unavailable {
  /** A clause without a closing period: it follows "the machine runs …, and ". */
  readonly reason: string
  /** There is no such build, so no later try finds one. */
  readonly never: boolean
  /** When it is fetched again at the earliest; absent when this service doesn't try again. */
  readonly next?: number
}

export interface Interface {
  /** The checked program for `system`, on this computer: fetched once, then kept with the release. */
  readonly get: (system: System) => Effect.Effect<string, Unavailable>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/MachineBuilds") {}

export const configured = (builds: Interface) =>
  makeGlobalNode({ service: Service, layer: Layer.succeed(Service, Service.of(builds)), deps: [] })

export const node = configured({
  get: () => Effect.fail({ reason: "this openforge can bring only its own system's worker", never: true }),
})
