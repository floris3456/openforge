export * as OomRank from "./oom-rank.js"

import fs from "node:fs"

// When memory runs out, Linux ends the process with the most points: its share of the memory, and its own
// `oom_score_adj` in thousandths of it, which every process passes on to what it starts. Without a difference the
// largest process goes first, and that can be the service with all its chats. So a chat's command, a terminal and what
// the service starts rank above the service, the runner and the shells that start those, which stay at 0. Raising a rank
// takes no privilege, nor does taking back one that was raised. Elsewhere, and where a rank can't be set, nothing
// happens: a command runs the same without it.

/** The rank of what goes before the service. One for all: among them the largest goes first. */
export const COMMAND = 500

function change(pid: number | "self", rank: number, when: (now: number) => boolean) {
  if (process.platform !== "linux") return false
  const file = `/proc/${pid}/oom_score_adj`
  try {
    if (!when(Number(fs.readFileSync(file, "utf8")))) return false
    fs.writeFileSync(file, String(rank))
    return true
  } catch {
    return false
  }
}

function children(pid: number) {
  try {
    return fs
      .readdirSync(`/proc/${pid}/task`)
      .flatMap((thread) => fs.readFileSync(`/proc/${pid}/task/${thread}/children`, "utf8").split(" "))
      .filter(Boolean)
      .map(Number)
  } catch {
    return []
  }
}

/**
 * Ranks a process above the service. One that ranks higher already keeps its rank. What it starts from now on gets the
 * same rank by itself; what it had started before, in the moment since its own start, is raised here.
 */
export function raise(pid: number) {
  if (change(pid, COMMAND, (now) => now < COMMAND)) children(pid).forEach(raise)
}

/** Gives up the rank of a command, for a service, a runner or a notifier that one started. One set on purpose stays. */
export const takeBack = () => void change("self", 0, (now) => now === COMMAND)

let raising = false

/** What this process starts through `CrossSpawnSpawner` ranks above it from now on, as for a service. */
export const raiseChildren = (on = true) => void (raising = on)

export const started = (pid: number) => void (raising && raise(pid))
