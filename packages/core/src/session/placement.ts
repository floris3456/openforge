export * as SessionPlacement from "./placement.js"

import path from "path"
import { Effect } from "effect"
import { Location } from "../location.js"
import type { LocationServiceMap } from "../location-service-map.js"
import { MachinePlacePath } from "../machine/place-path.js"
import type { Project } from "../project.js"
import { RelativePath } from "../schema.js"

/**
 * The project a chat in `location` is stored under, and its subpath in it. openforge: a folder on a machine
 * (`devbox:/root/x`) takes its Location's, worked out on the machine, which the TUI lists the folder's chats by; this
 * computer's lookup would take the path for a folder of its own under the service's working folder. A folder there
 * that can't be reached or isn't there fails as its Location does.
 */
export const resolve = Effect.fnUntraced(function* (
  services: { readonly projects: Project.Interface; readonly locations: LocationServiceMap.Interface },
  location: Location.Ref,
) {
  if (MachinePlacePath.isMachinePath(location.directory)) {
    const placed = yield* Location.Service.pipe(Effect.provide(services.locations.get(location)), Effect.orDie)
    return {
      projectID: placed.project.id,
      subpath: RelativePath.make(path.posix.relative(placed.project.directory, placed.directory)),
    }
  }
  const project = yield* services.projects.resolve(location.directory)
  return {
    projectID: project.id,
    subpath: RelativePath.make(path.relative(project.directory, location.directory).replaceAll("\\", "/")),
  }
})
