export * as SessionPlaceProject from "./place-project.js"

import { posix } from "node:path"
import { ConfigMemory } from "@opencode/schema/config/memory"
import { Effect, Option, Schema } from "effect"
import type { Environment } from "../environment/index.js"
import { MachinePlace } from "../machine/place.js"
import { Project } from "../project.js"
import type { SessionPlace } from "./place.js"

// openforge (workspace spec `docs/specs/enter-remote-folder.md`, section 5): the project a folder entered on a machine
// is, worked out on the machine as a chat started there would have it (`MachinePlace.resolve`), so that the agent inside
// gets that project's treatment from CLIProxyPacer. As at home, only a folder in a git repository with an identity (a
// commit or a remote) is a project (`PacerProject`).

const identity = Schema.is(ConfigMemory.Project)

/** The folder's project, or undefined when it is none or the machine can't tell. */
export const resolve = Effect.fn("SessionPlaceProject.resolve")(function* (
  machine: Environment.ID,
  folder: string,
): Effect.fn.Return<SessionPlace.Project | undefined> {
  const places = Option.getOrUndefined(yield* Effect.serviceOption(MachinePlace.Service))
  if (!places) return undefined
  const resolved = yield* places.resolve(machine, folder).pipe(Effect.orElseSucceed(() => undefined))
  if (!resolved || resolved.vcs?.type !== "git") return undefined
  const id = resolved.project.id
  const path = MachinePlace.parse(resolved.project.canonical)?.path ?? resolved.project.canonical
  if (!identity(id) || id === Project.ID.global) return undefined
  if (id === Project.directoryID(path) || id === Project.directoryID(resolved.project.canonical)) return undefined
  return {
    id,
    name: posix.basename(path),
    ...(resolved.remote ? { remote: resolved.remote } : {}),
  }
})

/** The line of `enter`'s result that says whose memory, tasks and reviews the agent works with inside. */
export const said = (project: SessionPlace.Project | undefined) =>
  project
    ? `This folder is CLIProxyPacer project ${project.name}: memory, tasks and reviews go there until you leave.`
    : "This folder isn't a CLIProxyPacer project, so memory, tasks and reviews stay with your home's project."
