export * as SessionPlaceFolder from "./place-folder.js"

import { Context, Effect, Option } from "effect"
import { Agent } from "../agent.js"
import { Environment } from "../environment/index.js"
import { EnvironmentPath } from "../environment/path.js"
import { Location } from "../location.js"
import { Service as Plugins } from "../plugin/service.js"
import type { LocationServiceMap } from "../location-service-map.js"
import { AbsolutePath } from "../schema.js"
import type { SessionPlace } from "./place.js"

// openforge (workspace spec `docs/specs/enter-remote-folder.md`, section 4): the folder a chat is inside is a Location
// of its own, on its machine, as a chat started there has it. Its instructions, skills, agents and commands are read
// from it; a skill or subagent of the folder is loaded or started by its name from it.

/** How long the folder's Location may take to answer, as a call inside may. */
export const WAIT = "10 seconds"

/** The Location of the folder a chat is inside, on its machine. */
export const locationOf = (inside: SessionPlace.Inside) =>
  Location.Ref.make({
    directory: AbsolutePath.make(EnvironmentPath.format(Environment.ID.make(inside.machine), inside.folder)),
  })

/**
 * The services of the folder's Location, or undefined at home and when they can't be had within {@link WAIT}, such
 * as while the machine is down.
 */
export const services = Effect.fnUntraced(function* (
  locations: LocationServiceMap.Interface,
  inside: SessionPlace.Inside | undefined,
) {
  if (!inside) return undefined
  // Its plugins read the folder's config, skills, agents and commands: what it holds counts once they have.
  const found = yield* Effect.scoped(locations.contextEffect(locationOf(inside))).pipe(
    Effect.tap((there) => Context.get(there, Plugins).awaitActivation),
    Effect.timeout(WAIT),
    Effect.option,
  )
  return Option.getOrUndefined(found)
})

/** The folder's agent of that name, when the chat is inside and the folder has one. */
export const agent = Effect.fnUntraced(function* (
  locations: LocationServiceMap.Interface,
  inside: SessionPlace.Inside | undefined,
  id: string,
) {
  const there = yield* services(locations, inside)
  if (!there) return undefined
  const agents = Context.get(there, Agent.Service)
  return yield* agents.resolve(id)
})
