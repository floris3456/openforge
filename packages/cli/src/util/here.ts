// openforge: the folder a command runs in, as the service names it. A CLI on one of the service's machines (a computer
// that reaches the service on another one, as TheorySnap's box reaches its service through a tunnel) has the machine's
// name in OPENFORGE_MACHINE, which the machine's worker gives every process it starts (`worker serve --machine`), and
// the folders it names are that machine's (`devbox:/root/x`); named by their bare
// path, the service looked for them on its own disk (17 Dec 2026: `openforge cpp` in the box answered 500 on
// `/root/theorysnap`). Without the variable, or for a folder already named on a machine, the folder as it is. Only for
// what the CLI sends the service; a file the CLI reads itself stays on its own disk.

export const MACHINE_VARIABLE = "OPENFORGE_MACHINE"

/** A machine's name as the service's machines take it (core's `MachinePlacePath`): never `local`. */
const NAME = /^[a-z][a-z0-9-]{1,62}$/
const ON_MACHINE = /^[a-z][a-z0-9-]{1,62}:\//

/** The machine this CLI runs on, as OPENFORGE_MACHINE names it; undefined for none or a name no machine can have. */
export function machine(env: NodeJS.ProcessEnv = process.env) {
  const name = env[MACHINE_VARIABLE]?.trim()
  return name && name !== "local" && NAME.test(name) ? name : undefined
}

/** `directory` (by default the one the command runs in) as the service names it. */
export function here(directory: string = process.cwd(), env: NodeJS.ProcessEnv = process.env) {
  const name = machine(env)
  if (!name || ON_MACHINE.test(directory) || !directory.startsWith("/")) return directory
  return `${name}:${directory}`
}
