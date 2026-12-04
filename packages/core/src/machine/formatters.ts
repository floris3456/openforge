export * as MachineFormatters from "./formatters.js"

import { posix } from "node:path"
import type { FSUtil } from "@opencode/util/fs-util"
import type { Npm } from "@opencode/util/npm"
import type { AppProcess } from "@opencode/util/process"
import { Effect } from "effect"
import { ChildProcess } from "effect/process"

// The formatters of a chat on a machine are found on that machine: an executable on its PATH, and a package's binary in
// the project's own node_modules there (nothing is installed on the machine for it).

/** Lists every executable on the machine's PATH, first match first, as `which` would find them. */
const LIST = `IFS=:; for d in $PATH; do [ -d "$d" ] && for f in "$d"/*; do [ -f "$f" ] && [ -x "$f" ] && printf '%s\\n' "$f"; done; done`

export const tools = Effect.fnUntraced(function* (input: {
  readonly processes: AppProcess.Interface
  readonly fs: FSUtil.Interface
  readonly npm: Npm.Interface
  readonly directory: string
  readonly worktree: string
}) {
  // Run in the Location's folder, so it runs on the machine.
  const listed = yield* input.processes
    .run(ChildProcess.make("sh", ["-c", LIST], { cwd: input.directory, stdin: "ignore" }), {
      maxOutputBytes: 4 * 1024 * 1024,
    })
    .pipe(
      Effect.map((result) => result.stdout.toString("utf8").split("\n").filter(Boolean)),
      Effect.orElseSucceed((): string[] => []),
    )
  const found = new Map<string, string>()
  for (const file of listed) if (!found.has(posix.basename(file))) found.set(posix.basename(file), file)
  return {
    which: (name: string) => found.get(name) ?? null,
    npm: {
      ...input.npm,
      which: (pkg: string, bin?: string) =>
        input.fs
          .findUp(posix.join("node_modules", ".bin", bin ?? posix.basename(pkg)), input.directory, input.worktree)
          .pipe(
            Effect.map((files) => files[0]),
            Effect.orElseSucceed(() => undefined),
          ),
    } satisfies Npm.Interface,
  }
})
