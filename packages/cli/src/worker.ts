import { selfCommand } from "./util/process"

declare const OPENCODE_VERSION: string

// Read here rather than from `./version`, which loads Effect: a link's relay stays small. Run from source (the tests'
// machines), `OPENFORGE_WORKER_VERSION` names the release it stands for, so a test can upgrade one.
const version =
  typeof OPENCODE_VERSION === "string" ? OPENCODE_VERSION : process.env.OPENFORGE_WORKER_VERSION || "local"

/**
 * `openforge worker stdio --for <service> --machine <name>`: one link to the worker daemon of this release, that service
 * and that machine of it on this machine, started over a machine's command (ssh, docker exec) by an openforge service elsewhere, which names itself.
 * `openforge worker serve --for <service> --machine <name>`: the daemon itself.
 */
export async function run(args: ReadonlyArray<string>) {
  const service = args[1] === "--for" ? args[2] : undefined
  // openforge: `--machine <name>`, the machine's name in that service, which every process the daemon starts gets in
  // OPENFORGE_MACHINE (a CLI run there names its folders on this machine).
  const machine = args[3] === "--machine" ? args[4] : undefined
  if (service && args[0] === "stdio") {
    const { WorkerStdio } = await import("@opencode/server/worker-stdio")
    return WorkerStdio.main({ version, service, machine, self: selfCommand() })
  }
  if (service && args[0] === "serve") {
    const { WorkerServe } = await import("@opencode/server/worker-serve")
    return WorkerServe.main({ version, service, machine })
  }
  process.stderr.write("usage: openforge worker stdio|serve --for <service> [--machine <name>]\n")
  return 2
}
