import { selfCommand } from "./util/process"

declare const OPENCODE_VERSION: string

// Read here rather than from `./version`, which loads Effect: a link's relay stays small.
const version = typeof OPENCODE_VERSION === "string" ? OPENCODE_VERSION : "local"

/**
 * `openforge worker stdio`: one link to this release's worker daemon on this machine, started over a machine's command
 * (ssh, docker exec) by an openforge service elsewhere. `openforge worker serve`: the daemon itself.
 */
export async function run(args: ReadonlyArray<string>) {
  if (args[0] === "stdio") {
    const { WorkerStdio } = await import("@opencode/core/machine/worker/stdio")
    return WorkerStdio.main({ version, self: selfCommand() })
  }
  if (args[0] === "serve") {
    const { WorkerServe } = await import("@opencode/core/machine/worker/serve")
    return WorkerServe.main({ version })
  }
  process.stderr.write("usage: openforge worker stdio|serve\n")
  return 2
}
