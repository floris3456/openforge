export * as SessionPlace from "./place.js"

import type { SessionPlace as Schema } from "@opencode/schema/session-place"
import { Tool as ToolSchema } from "@opencode/schema/tool"
import { Effect } from "effect"
import { Database } from "../database/database.js"
import { Environments } from "../environment/environments.js"
import { Environment } from "../environment/index.js"
import { EnvironmentPath } from "../environment/path.js"
import { Flag } from "../flag.js"
import { MachineCommand } from "../machine/command.js"
import type { AbsolutePath } from "../schema.js"
import type { Tool } from "../tool.js"
import { read } from "./place-store.js"
import { toSessionError } from "./to-session-error.js"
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
  const database = yield* Database.Service
  const environments = yield* Environments.Service
  const flags = yield* Flag.Service

  const current = Effect.fn("SessionPlace.current")(function* (
    sessionID: SessionSchema.ID,
  ): Effect.fn.Return<Current | undefined> {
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

/** Where a chat whose record is at hand works: the folder it entered, bound to its machine, or undefined at home. */
export const of = Effect.fn("SessionPlace.of")(function* (session: { readonly inside?: Inside }) {
  if (!session.inside) return undefined
  const flags = yield* Flag.Service
  if (!(yield* flags.enabled("machines"))) return undefined
  const environments = yield* Environments.Service
  const environment = yield* environments.get(Environment.ID.make(session.inside.machine))
  return { absolute: session.inside.folder, environment, inside: session.inside } satisfies Current
})

/**
 * Marks a tool call's result inside a folder (spec section 6): its first line is `[machine]`, success or failure, so the
 * agent knows where every result came from, and its metadata's `place` names the machine for the TUI's tag. Nothing marks
 * a result at home.
 */
export const mark =
  (place: Current | undefined) =>
  <E, R>(execution: Effect.Effect<Tool.NormalizedResult, E, R>): Effect.Effect<Tool.NormalizedResult, E, R> => {
    if (!place) return execution
    const label = `[${place.inside.machine}]`
    return execution.pipe(
      Effect.map((result) => {
        const first = result.content[0]
        return {
          ...result,
          metadata: { ...result.metadata, place: place.inside.machine },
          content:
            first?.type === "text"
              ? [{ ...first, text: `${label}\n${first.text}` }, ...result.content.slice(1)]
              : [{ type: "text" as const, text: label }, ...result.content],
        }
      }),
      Effect.mapError((error) => {
        if (!(error instanceof ToolSchema.Error)) return error
        // What the model would read, marked; a refusal of another kind (a person's no) keeps its kind unmarked.
        const visible = toSessionError(error)
        if (visible.type !== "tool.execution") return error
        const down = unreachable(error)
        const message = down ? `${down.message} Nothing ran. Leave to keep working at home.` : visible.message
        return new ToolSchema.Error({
          ...error,
          message: `${label}
${message}`,
          metadata: { ...error.metadata, place: place.inside.machine },
        }) as E
      }),
    )
  }

/** The machine's link being down, anywhere in the chain of causes a tool's failure carries. */
const unreachable = (error: unknown, depth = 0): MachineCommand.Unreachable | undefined => {
  if (error instanceof MachineCommand.Unreachable) return error
  if (depth > 8 || typeof error !== "object" || error === null) return undefined
  const next = "error" in error && error.error !== undefined ? error.error : "cause" in error ? error.cause : undefined
  return next === undefined ? undefined : unreachable(next, depth + 1)
}
