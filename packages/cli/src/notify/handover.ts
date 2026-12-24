export * as Handover from "./handover"

import { existsSync, watch } from "node:fs"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { selfCommand } from "../util/process"
import { Install } from "./install"

// How an installed player restarts on a new release without missing a notification. A stand-in, the same player started
// once more, follows first; then the player becomes the new release in place, and once that one follows, the stand-in
// ends. While both follow, a sound may play twice. They tell each other through one file: the player makes it, the
// stand-in writes that it follows, the new player removes it.

/** The longest a player waits for its stand-in, whose service may not be reachable: then there is nothing to miss. */
export const WAIT_MS = 20_000
/** The longest a stand-in stays, should no new player come. */
export const STAY_MS = 60_000
/** How long a player that stopped following stays for the sound it plays. */
export const LINGER_MS = 3_000
const FOLLOWING = "following"

export function file(machine: Pick<Install.Machine, "state">, route: Install.Route) {
  return path.join(machine.state, `notify-${Install.slug(route)}.handover`)
}

/** What this player runs as its stand-in: itself, with the same words. */
export function standIn(args = process.argv.slice(2)) {
  return [...selfCommand(), ...args.filter((arg) => arg !== "--installed"), "--stand-in"]
}

/** Starts the stand-in and returns once it follows, or after WAIT_MS. */
export async function begin(file: string, command: readonly string[], waitMs = WAIT_MS) {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, "")
  // Through a shell that ends at once: the player becomes another program, which would never collect an ended child.
  await Bun.spawn(["/bin/sh", "-c", '"$@" &', "sh", ...command], {
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  }).exited
  const deadline = performance.now() + waitMs
  while (performance.now() < deadline) {
    if ((await readFile(file, "utf8").catch(() => "")) === FOLLOWING) return true
    await Bun.sleep(50)
  }
  return false
}

/** The stand-in follows. */
export async function follows(file: string) {
  if (existsSync(file)) await writeFile(file, FOLLOWING)
}

/** The new player follows: the stand-in, if there is one, ends. */
export async function end(file: string) {
  await rm(file, { force: true })
}

/** For the stand-in: resolves once the new player follows, or after STAY_MS. */
export function ended(file: string, stayMs = STAY_MS) {
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer)
      watcher.close()
      resolve()
    }
    const timer = setTimeout(done, stayMs)
    const gone = () => {
      if (!existsSync(file)) done()
    }
    const watcher = watch(path.dirname(file), gone)
    gone()
  })
}
