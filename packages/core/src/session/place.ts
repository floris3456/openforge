export * as SessionPlace from "./place.js"

import type { SessionPlace as Schema } from "@opencode/schema/session-place"
import { Effect, Option } from "effect"
import { Database } from "../database/database.js"
import { Environments } from "../environment/environments.js"
import { Environment } from "../environment/index.js"
import { EnvironmentPath } from "../environment/path.js"
import { Flag } from "../flag.js"
import type { AbsolutePath } from "../schema.js"
import { read } from "./place-store.js"
import type { SessionSchema } from "./schema.js"

// openforge (workspace spec `docs/specs/enter-remote-folder.md`): where a chat's tools work. Every chat is home, in its
// Location, unless it entered a folder on a machine (`session.place.updated`); then files, search, the shell and
// background commands work in that folder through the machine's environment, from the chat's next step.

export type Inside = Schema.Inside
export type Project = Schema.Project

/** A folder bound to its environment: where it is, and the files and commands it resolves against. */
export interface Resolved {
  readonly absolute: AbsolutePath
  readonly environment: Environment.Interface
}

/** Where the chat's tools work while it is inside: the entered folder, its machine's environment, and its project. */
export interface Current extends Resolved {
  readonly inside: Inside
}

/** A path in a folder's environment as the model writes it: plain at home, `machine:/path` on a machine. */
export const format = (place: Resolved, path: string, homeEnvironmentID: Environment.ID) =>
  place.environment.id === homeEnvironmentID ? path : EnvironmentPath.format(place.environment.id, path)

/** The folder as the model writes it, naming the machine when it is on one. */
export const describe = (place: Resolved, homeEnvironmentID: Environment.ID) => ({
  path: format(place, place.absolute, homeEnvironmentID),
  machine: place.environment.id === homeEnvironmentID ? undefined : place.environment.id,
})

/**
 * Build once in a Location layer (or call {@link current} where Location services are in context). `current` is the
 * folder the chat has entered, bound to its machine's environment, or `undefined` while it is home or the `machines`
 * flag is off.
 */
export const make = Effect.gen(function* () {
  const database = Option.getOrUndefined(yield* Effect.serviceOption(Database.Service))
  const environments = Option.getOrUndefined(yield* Effect.serviceOption(Environments.Service))
  const flags = Option.getOrUndefined(yield* Effect.serviceOption(Flag.Service))

  const current = Effect.fn("SessionPlace.current")(function* (
    sessionID: SessionSchema.ID,
  ): Effect.fn.Return<Current | undefined> {
    if (!database || !environments || !flags) return undefined
    if (!(yield* flags.enabled("machines"))) return undefined
    const inside = yield* read(database.db, sessionID)
    if (!inside) return undefined
    const environment = yield* environments.get(Environment.ID.make(inside.machine))
    return { absolute: inside.folder, environment, inside }
  })

  return { current }
})

export const current = Effect.fn("SessionPlace.current")(function* (sessionID: SessionSchema.ID) {
  const resolver = yield* make
  return yield* resolver.current(sessionID)
})
