export * as NearbyInstructions from "./nearby-instructions.js"

import { dirname } from "path"
import { Effect } from "effect"
import { FSUtil } from "@opencode/util/fs-util"
import { Environment } from "../environment/index.js"
import type { FileAccess } from "../file-access.js"
import { InstructionDiscovery } from "../instruction-discovery.js"
import { SessionInstructions } from "./instructions.js"
import type { SessionSchema } from "./schema.js"

/**
 * Build once inside a Location layer; gives a chat the AGENTS.md (or CLAUDE.md) files of the folders above a file or
 * folder it works on, up to the Location's own, as durable synthetic instructions, each once. The Location and its
 * ancestors are already supplied by the initial instructions. A target outside the Location gives nothing, and a
 * failure never fails the call it follows.
 */
export const loader = Effect.gen(function* () {
  const fs = yield* FSUtil.Service
  const environment = yield* Environment.Service
  const currentWorkingDirectory = yield* Environment.workingDirectoryResolver
  const discovery = yield* InstructionDiscovery.Service
  const instructions = yield* SessionInstructions.Service

  return (sessionID: SessionSchema.ID, target: FileAccess.Target, type: "file" | "directory") =>
    Effect.gen(function* () {
      if (target.externalDirectory !== undefined) return
      // Discovery walks this server's files, so it follows only a target on the Location's own environment.
      // A cwd on a paired machine brings its instructions with it in a later change.
      if (target.environment.id !== environment.id) return
      const resolved = yield* fs.resolve(target.absolute)
      const root = yield* fs.resolve((yield* currentWorkingDirectory).absolute)
      const discovered = yield* fs.up({
        targets: InstructionDiscovery.filenames(discovery),
        start: type === "directory" ? resolved : dirname(resolved),
        stop: root,
        type: "file",
      })
      // An upward walk from elsewhere in the project cannot reach root, so its ancestors are left out here.
      const candidates = (yield* Effect.forEach(InstructionDiscovery.preferAgents(discovered), fs.resolve)).filter(
        (file) => !FSUtil.contains(dirname(file), root) && file !== resolved,
      )
      if (candidates.length === 0) return
      yield* instructions.load({ sessionID, paths: candidates })
    }).pipe(
      Effect.catch(() => Effect.void),
      Effect.catchDefect(() => Effect.void),
    )
})
