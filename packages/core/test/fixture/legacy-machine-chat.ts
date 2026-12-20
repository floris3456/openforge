import os from "node:os"
import { Effect } from "effect"
import { Bus } from "@opencode/core/bus"
import { Location } from "@opencode/core/location"
import { MachinePlace } from "@opencode/core/machine/place"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionPlacement } from "@opencode/core/session/placement"

/**
 * A chat an earlier release placed in a folder on a machine (`box:/work`), stored under that folder's project as that
 * release stored it. No chat starts or moves there now (workspace spec `docs/specs/enter-remote-folder.md`, section
 * 10); the ones placed before go on there until `session move` takes them to a home.
 */
export const legacyMachineChat = Effect.fn("legacyMachineChat")(function* (
  directory: string,
  input: Omit<Parameters<Session.Interface["create"]>[0], "location" | "parentID"> = {},
) {
  const sessions = yield* Session.Service
  const bus = yield* Bus.Service
  const location = Location.Ref.make({ directory: AbsolutePath.make(directory) })
  const placed = yield* SessionPlacement.resolve(
    { projects: yield* Project.Service, places: yield* MachinePlace.Service },
    location,
  )
  const chat = yield* sessions.create({ ...input, location: { directory: AbsolutePath.make(os.tmpdir()) } })
  yield* bus.publish(SessionEvent.Moved, { sessionID: chat.id, location, ...placed })
  return yield* sessions.get(chat.id)
})
