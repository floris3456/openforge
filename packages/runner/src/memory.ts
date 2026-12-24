export * as RunnerMemory from "./memory.js"

import fs from "node:fs"
import path from "node:path"

// When memory runs out, Linux ends a process with SIGKILL and tells nobody. The command's result then says 137, which
// reads like a kill by someone, and the same command is started again to end the same way. The kernel does count such
// ends: for each control group with those below it, and for the whole machine. A command that ended by a SIGKILL nobody
// here sent, while the count of a group of its own rose, was ended for memory. In a group it shares with others, as every
// command does without an admission service that moves it, one of theirs may have raised the count: then it probably was.

const SIGKILL = 137

export type Where = { readonly process: string; readonly groups: string; readonly machine: string }
const WHERE: Where = { process: "/proc", groups: "/sys/fs/cgroup", machine: "/proc/vmstat" }

/** How often the kernel had ended a process for memory when a command began, the file that counts it, and whether it
 *  counts for that command alone. */
export type Before = { readonly file: string; readonly count: number; readonly own: boolean }

/** Read once the command is in the group it runs in (an admission service may have moved it), right before it runs. */
export function before(pid: number, where: Partial<Where> = {}): Before | undefined {
  if (process.platform !== "linux") return undefined
  const { process: processes, groups, machine } = { ...WHERE, ...where }
  const groupOf = (which: string) => /^0::(\/.*)$/m.exec(read(path.join(processes, which, "cgroup")) ?? "")?.[1]
  const group = groupOf(String(pid))
  const file = path.join(groups, group ?? "", "memory.events")
  const count = group === undefined ? undefined : counted(file)
  if (count !== undefined) return { file, count, own: group !== groupOf("self") }
  const whole = counted(machine)
  return whole === undefined ? undefined : { file: machine, count: whole, own: false }
}

/**
 * What to say of a command that ended so, on a line of its own; undefined when memory had no part in it. With 137 as
 * its exit code a shell passes on how a command of its own ended, which can also be a `kill` in the script.
 */
export function note(
  started: Before | undefined,
  status: { readonly code: number | null; readonly signal: string | null },
) {
  const itself = status.signal === "SIGKILL"
  if (!started || (!itself && status.code !== SIGKILL)) return undefined
  const now = counted(started.file)
  if (now === undefined || now <= started.count) return undefined
  return `[the system ${itself && started.own ? "" : "probably "}ended this command because memory ran out; the same command will probably end the same way here]`
}

const counted = (file: string) => {
  const found = /^oom_kill (\d+)$/m.exec(read(file) ?? "")?.[1]
  return found === undefined ? undefined : Number(found)
}

function read(file: string) {
  try {
    return fs.readFileSync(file, "utf8")
  } catch {
    return undefined
  }
}
