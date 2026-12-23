import { Context, Effect, Layer, Schema } from "effect"
import { Info, Ref, response } from "@opencode/schema/location"
import { FSUtil } from "@opencode/util/fs-util"
import { EnvironmentHost } from "./environment/host.js"
import { Project } from "./project.js"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { makeLocationNode, tags } from "@opencode/util/effect/app-node"
import { MachinePlacePath } from "./machine/place-path.js"
import { AbsolutePath } from "./schema.js"

export * as Location from "./location.js"

export { Info, Ref, response }

export interface Interface extends Info {
  readonly vcs?: Project.Vcs
  /** The project's normalised `origin` remote (`Project.Resolved`), worked out once with the location. */
  readonly remote?: string
  /**
   * openforge: the machine the Location is on (`MachinePlace`); its `directory` and project paths are then that
   * machine's own. Its ref names the machine (`devbox:/root/x`).
   */
  readonly machine?: string
}

/** openforge: a Location's folder that may be there but can't be opened: its machine can't be reached, or it can't be read. */
export class UnavailableError extends Schema.TaggedError<UnavailableError>()("Location.UnavailableError", {
  directory: AbsolutePath,
  /** The machine that can't be reached, when that is why. */
  machine: Schema.optional(Schema.String),
  reason: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message() {
    if (this.machine) return `${this.machine} can't be reached (${this.reason}).`
    return `${this.directory} can't be opened (${this.reason}).`
  }
}

/** A folder on this computer the service has no right to read. */
export const unreadable = (directory: AbsolutePath, cause: unknown) =>
  new UnavailableError({ directory, reason: "openforge has no permission to read it", cause })

/** What a client is told of a Location: on a machine, its paths are named on the machine (`devbox:/root/x`). */
export const named = (location: Pick<Interface, "directory" | "machine" | "project">) => {
  const name = (directory: AbsolutePath) =>
    location.machine ? AbsolutePath.make(MachinePlacePath.format(location.machine, directory)) : directory
  return new Info({
    directory: name(location.directory),
    project: {
      id: location.project.id,
      directory: name(location.project.directory),
      canonical: name(location.project.canonical),
    },
  })
}

/** The ref a Location answers to: its directory, named on its machine when it is on one. */
export const ref = (location: Pick<Interface, "directory" | "workspaceID" | "machine">) =>
  Ref.make({
    directory: location.machine
      ? AbsolutePath.make(MachinePlacePath.format(location.machine, location.directory))
      : location.directory,
    workspaceID: location.workspaceID,
  })

/**
 * Whether the Location's own processes (git, formatters, snapshots) run on `environment`'s computer: the service's for
 * a local Location, its machine's for one on a machine.
 */
export const processesOn = (
  location: Pick<Interface, "machine">,
  environment: { readonly id: string; readonly local: boolean },
) => (location.machine ? environment.id === location.machine : environment.local)

export class Service extends Context.Service<Service, Interface>()("@opencode/Location") {}

export const node = LayerNode.unbound(Service, tags.values.location)

const layer = (ref: Ref) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      const project = yield* Project.Service
      const host = yield* EnvironmentHost.Service
      const local = ref.workspaceID === undefined && host.available
      // Location.node builds alongside FileSystem.node, so avoid creating or unarchiving
      // a Project row for a local path that FileSystem.node is about to reject.
      const persist = ref.workspaceID !== undefined || (local && (yield* fs.isDir(ref.directory)))
      const resolved = yield* project.resolve(ref.directory, { persist, local })
      return Service.of({
        directory: ref.directory,
        workspaceID: ref.workspaceID,
        project: { id: resolved.id, directory: resolved.directory, canonical: resolved.canonical },
        vcs: resolved.vcs,
        ...(resolved.remote ? { remote: resolved.remote } : {}),
      })
    }),
  )

// What every bound Location stands on, whatever its directory.
export const dependencies = [EnvironmentHost.node, FSUtil.node, Project.node] as const

export const boundNode = (ref: Ref) =>
  makeLocationNode({
    service: Service,
    layer: layer(ref),
    deps: dependencies,
  })
