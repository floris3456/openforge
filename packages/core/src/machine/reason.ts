export * as MachineReason from "./reason.js"

// openforge: why a machine's command didn't reach it, in plain words. Only what ssh or the container program says itself
// is named; anything else is passed on as it came.

/** A container's id says nothing to a person; a name does. */
const container = (name: string) => (/^[0-9a-f]{12,64}$/.test(name) ? "its container" : `its container ${name}`)

const known: ReadonlyArray<readonly [RegExp, (match: RegExpMatchArray) => string]> = [
  [
    /ssh: connect to host (\S+) port (\d+): Connection refused/i,
    (match) => `ssh: ${match[1]} refused the connection on port ${match[2]}`,
  ],
  [
    /ssh: connect to host (\S+) port \d+: (?:Connection timed out|Operation timed out)/i,
    (match) => `ssh: no answer from ${match[1]}`,
  ],
  [
    /ssh: connect to host (\S+) port \d+: (?:No route to host|Network is unreachable|Host is down)/i,
    (match) => `ssh: no way to ${match[1]} over the network`,
  ],
  [/ssh: Could not resolve hostname (\S+?):/i, (match) => `ssh: no computer named ${match[1]} was found`],
  [/^(?:(\S+): )?Permission denied \((.+)\)/i, (match) => `ssh: ${match[1] ?? "it"} refused the login (${match[2]})`],
  [/Host key verification failed/i, () => "ssh: its host key isn't the one known here"],
  [/container (\S+) is not running/i, (match) => `${container(match[1]!)} is stopped`],
  [/container (\S+) is paused/i, (match) => `${container(match[1]!)} is paused`],
  [/No such container: (\S+)/i, (match) => `there is no container ${match[1]}`],
  [/Cannot connect to the Docker daemon/i, () => "docker isn't running there"],
]

/** The reason the last line of a failed command's stderr gives; undefined when it wrote nothing. */
export const said = (stderr: string) => {
  const line = stderr
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1)
  if (line === undefined) return undefined
  for (const [pattern, say] of known) {
    const match = line.match(pattern)
    if (match) return say(match)
  }
  return line
}

/** What a command that ended without a word did: what was tried, and what came back. */
export const silent = (argv: ReadonlyArray<string>, code: number) =>
  `\`${argv.join(" ")}\` ended with code ${code} and said nothing`
