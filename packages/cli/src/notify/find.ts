export * as Find from "./find"

import { execFile } from "node:child_process"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { Terminals } from "@opencode/tui/terminals"
import type { Install } from "./install"
import { Relay } from "./relay"

// `openforge notify --install --find <machine>`: the way to that machine, read off the command that shows openforge in a
// terminal of this computer right now (`ssh host`, `docker exec -it box …`). The person needn't know or type it.

export const CONTAINERS = ["docker", "podman"]
/** How long another machine may take to answer. */
const ANSWER_MS = 20_000

/** Options of `docker` before its command, and of `docker exec`, that take a value in the next word. */
const DOCKER_VALUES = ["--context", "-c", "--config", "--host", "-H", "--log-level", "-l"]
const EXEC_VALUES = ["--env", "-e", "--env-file", "--workdir", "-w", "--detach-keys"]
/** Options of `ssh` that take a value, by their letter. */
const SSH_VALUES = "BbcDEeFIiJLlmOopPQRSWw"
/** Of these, what only the terminal's own connection needs: forwards, which a second one can't have again, and escapes. */
const SSH_DROPPED = "DeLORWw"

/** The route of a command that shows another machine in a terminal, without its terminal; undefined when it leads nowhere. */
export function route(command: readonly string[]): Install.Route | undefined {
  const program = path.basename(command[0] ?? "")
  const found = program === "ssh" ? ssh(command) : CONTAINERS.includes(program) ? exec(command) : undefined
  if (found === undefined) return undefined
  // `--via` is split at spaces again.
  if (found.some((word) => /\s/.test(word) || word === "")) return undefined
  const [, target, ...more] = found
  if (program === "ssh" && target !== undefined && more.length === 0) return { type: "ssh", target }
  return { type: "via", command: found }
}

/** `docker [options] exec -it [options] <container> …` as `docker [options] exec -i [-u user] <container>`. */
function exec(command: readonly string[]) {
  const before = options(command.slice(1), (option) => DOCKER_VALUES.includes(option))
  if (before.rest[0] !== "exec") return undefined
  const after = options(before.rest.slice(1), (option) => ["--user", "-u", ...EXEC_VALUES].includes(option))
  const container = after.rest[0]
  if (container === undefined) return undefined
  const user = after.options.filter(([option]) => /^(-u|--user)/.test(option!))
  return [command[0]!, ...before.options.flat(), "exec", "-i", ...user.flat(), container]
}

/** The options at the start of `words`, each with its value, and the words after them. */
function options(words: readonly string[], valued: (option: string) => boolean) {
  const found: string[][] = []
  for (let index = 0; index < words.length; index++) {
    const word = words[index]!
    if (!word.startsWith("-")) return { options: found, rest: words.slice(index) }
    if (valued(word)) found.push([word, words[++index] ?? ""])
    else found.push([word])
  }
  return { options: found, rest: [] }
}

/** `ssh [options] <target> [docker exec …]` without what belongs to its terminal. */
function ssh(command: readonly string[]) {
  const kept: string[] = []
  const words = command.slice(1)
  while (words[0]?.startsWith("-")) {
    const word = words.shift()!
    // `-tp 22`: letters without a value, then at most one with, whose value follows or is the next word.
    const at = [...word].findIndex((letter, index) => index > 0 && SSH_VALUES.includes(letter))
    const flags = (at === -1 ? word.slice(1) : word.slice(1, at)).replace(/[^46ACKkq]/g, "")
    if (flags) kept.push(`-${flags}`)
    if (at === -1) continue
    const value = word.slice(at + 1) || (words.shift() ?? "")
    if (!SSH_DROPPED.includes(word[at]!)) kept.push(`-${word[at]}`, value)
  }
  const target = words.shift()
  if (target === undefined) return undefined
  const there = words.join(" ").split(/\s+/).filter(Boolean)
  const start = there.findIndex((word) => CONTAINERS.includes(path.basename(word)))
  const inside = start === -1 ? undefined : exec(there.slice(start))
  return [command[0]!, ...kept, target, ...(inside ?? [])]
}

/** The routes of the commands that run in this computer's terminals, each once. */
export function routes(commands: readonly (readonly string[])[]) {
  const found = new Map(
    commands.flatMap((command) => {
      const one = route(command)
      return one === undefined ? [] : [[JSON.stringify(one), one] as const]
    }),
  )
  return [...found.values()]
}

/** What runs in the terminals of this computer and may lead to another machine, in words. */
export async function commands() {
  const running = (await Terminals.list()).filter(
    (process) => process.tty !== undefined && ["ssh", ...CONTAINERS].includes(process.program),
  )
  return Promise.all(running.map((process) => words(process.pid)))
}

/** The command a process runs, in words; none when it is gone. */
export async function words(pid: number) {
  if (process.platform === "linux")
    return (await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "")).split("\0").slice(0, -1)
  return new Promise<string[]>((resolve) =>
    execFile("ps", ["-ww", "-o", "args=", "-p", String(pid)], { encoding: "utf8" }, (error, stdout) =>
      resolve(error ? [] : stdout.trim().split(/\s+/)),
    ),
  )
}

/**
 * The route to `place`, `<host>:<home>`: the first of `routes` whose other end is there, else one to that machine with
 * the home named on the way.
 */
export async function to(place: string, routes: readonly Install.Route[], ask: typeof placeOf = placeOf) {
  const places = await Promise.all(routes.map((route) => ask(route)))
  const there = routes[places.indexOf(place)]
  if (there !== undefined) return there
  const host = (at: string) => at.slice(0, at.indexOf(":"))
  const near = routes[places.findIndex((at) => at !== undefined && host(at) === host(place))]
  if (near === undefined) return undefined
  const named = inHome(near, place.slice(host(place).length + 1))
  return named !== undefined && (await ask(named)) === place ? named : undefined
}

/** The same way with another home there. */
function inHome(route: Install.Route, home: string): Install.Route | undefined {
  if (route.type === "local" || /\s/.test(home)) return undefined
  const way = route.type === "ssh" ? ["ssh", route.target] : route.command
  return { type: "via", command: [...way, "env", `HOME=${home}`] }
}

/** The machine and home at the end of a route; undefined when it doesn't answer without a question to the person. */
async function placeOf(route: Install.Route) {
  if (route.type === "local") return undefined
  const [program, ...rest] = Relay.command(route.type === "ssh" ? { target: route.target } : { via: route.command }, [])
  // As the installed player will run: nobody there to type a password.
  const silent = path.basename(program!) === "ssh" ? ["-o", "BatchMode=yes"] : []
  return new Promise<string | undefined>((resolve) => {
    const child = execFile(program!, [...silent, ...rest], { timeout: ANSWER_MS }, () => resolve(undefined))
    const said = { text: "" }
    child.stdout?.on("data", (part: string) => {
      said.text += part
      const hello = said.text
        .split("\n")
        .map(Relay.decode)
        .find((line) => line?.type === "hello")
      if (hello?.type !== "hello") return
      resolve(hello.at)
      child.kill()
    })
  })
}
