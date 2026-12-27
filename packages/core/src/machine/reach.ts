export * as MachineReach from "./reach.js"

import { Effect } from "effect"
import { Environment } from "../environment/index.js"
import { Location } from "../location.js"
import type { MachineCommand } from "./command.js"

/**
 * Runs `open`, which opens a chat's folder, and again each time the folder's machine couldn't be reached, once its link
 * is back, however long that takes: what the chat has there is as it was. `wait` runs around each wait. A folder that
 * can't be opened for another reason, or whose machine was removed, fails as it did.
 */
export const opening = <A, E, R, R2 = never>(
  commands: Pick<MachineCommand.Interface, "reached"> | undefined,
  open: Effect.Effect<A, E, R>,
  wait: (
    reached: Effect.Effect<void, MachineCommand.Unreachable>,
  ) => Effect.Effect<void, MachineCommand.Unreachable, R2> = (reached) => reached,
): Effect.Effect<A, E, R | R2> =>
  Effect.catch(open, (error): Effect.Effect<A, E, R | R2> => {
    if (!commands || !(error instanceof Location.UnavailableError) || error.machine === undefined)
      return Effect.fail(error)
    return wait(commands.reached(Environment.ID.make(error.machine))).pipe(
      Effect.mapError(() => error),
      Effect.andThen(Effect.suspend(() => opening(commands, open, wait))),
    )
  })
