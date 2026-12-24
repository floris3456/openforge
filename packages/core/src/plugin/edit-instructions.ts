export * as EditInstructionsPlugin from "./edit-instructions.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
import { Environment } from "../environment/index.js"
import { FileAccess } from "../file-access.js"
import { InstructionDiscovery } from "../instruction-discovery.js"
import { SessionInstructions } from "../session/instructions.js"
import { TaskFilesPlugin } from "./task-files.js"

// A chat that opens files with the shell never gets the AGENTS.md of the folders it works in, which the read tool adds.
// So the first edit, write or patch there adds them too.
export const Plugin = {
  id: "opencode.edit-instructions",
  effect: Effect.fn("EditInstructionsPlugin")(function* (ctx: Context) {
    const access = yield* FileAccess.Service
    const currentWorkingDirectory = yield* Environment.workingDirectoryResolver
    const discovery = yield* InstructionDiscovery.Service
    const instructions = yield* SessionInstructions.Service

    yield* ctx.tool.hook("execute.after", (event) =>
      Effect.gen(function* () {
        if (event.status !== "completed") return
        const workingDirectory = yield* currentWorkingDirectory
        const files = TaskFilesPlugin.paths(
          event.tool,
          { input: event.input, metadata: event.result.metadata },
          workingDirectory.absolute,
        )
        yield* Effect.forEach(
          files,
          (path) =>
            access.resolve({ path, kind: "file" }).pipe(
              Effect.flatMap((target) =>
                instructions.discover({
                  sessionID: event.sessionID,
                  target,
                  workingDirectory,
                  isDirectory: false,
                  names: InstructionDiscovery.filenames(discovery),
                }),
              ),
              Effect.catch(() => Effect.void),
              Effect.catchDefect(() => Effect.void),
            ),
          { discard: true },
        )
      }),
    )
  }),
}
