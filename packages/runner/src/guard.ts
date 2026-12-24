export * as RunnerGuard from "./guard.js"

import fs from "node:fs"

// What an agent's command can end by a mistake in a number, such as a variable that is empty, 0 or 1 in
// `kill -- -$pid`: -1 is every process of the user, and in a container whose first process is the user's too, 1 is the
// container itself, with the service and all its chats (24 Dec 2026). A shell has `kill` built in and every language its
// own, so the kernel refuses it: a filter the runner puts on itself, on all its threads, which every command inherits from
// whichever starts it and none can take off.
// The command goes on with "Operation not permitted". A chat's own commands are signalled as before, by number, parent
// and group, whichever runner started them. The service's own number is not refused: `openforge service stop` and an
// update started from a chat signal it on purpose.

/** Programs that no command could use any more: the filter needs `no_new_privs`, which keeps a set-uid program's rights. */
const RAISING = ["sudo", "doas"]

/** The line a command's output ends with when one of its signals may have been refused. */
export const NOTE =
  "[openforge refuses a signal to process 1, to -1 (every process) and to its command runner, which would end every chat's work. Check the number: signal your own process by its pid, or its group with kill -- -<pid>.]"

/** Whether what a command printed says that a signal was refused. */
export const refused = (chunk: Uint8Array) => {
  const text = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
  // Every chunk of every command comes by here: the words are looked for only where the refusal stands.
  if (!text.includes("peration not permitted") && !text.includes("EPERM")) return false
  return /\bkill\b/.test(text.toString("latin1"))
}

export type Native = {
  readonly installFilterOnThreads: (program: Uint8Array) => void
  readonly noNewPrivileges: () => void
}

/**
 * Puts the filter on this process where its user is also the first process's, and says whether it is on. Elsewhere the
 * first process is out of a command's reach already.
 */
export async function install(options: {
  readonly warn: (line: string) => void
  readonly native?: Native
  /** The user of the first process, or undefined where that can't be told. */
  readonly first?: number
  readonly has?: (program: string) => boolean
}) {
  if (process.platform !== "linux") return false
  if ((options.first ?? firstUser()) !== process.getuid?.()) return false
  try {
    const { Seccomp } = await import("@opencode/sandbox/seccomp")
    const native = options.native ?? (await import("@opencode/sandbox/native.bun"))
    const filter = Seccomp.signals([1, -1, process.pid])
    try {
      // Root needs nothing else for it.
      native.installFilterOnThreads(filter)
    } catch {
      const raising = RAISING.find(options.has ?? ((program) => Bun.which(program) !== null))
      if (raising) {
        options.warn(`commands can signal process 1 and -1: refusing that would keep them from using ${raising}`)
        return false
      }
      native.noNewPrivileges()
      native.installFilterOnThreads(filter)
    }
    return true
  } catch (cause) {
    options.warn(`commands can signal process 1 and -1: ${cause instanceof Error ? cause.message : String(cause)}`)
    return false
  }
}

function firstUser() {
  try {
    return fs.statSync("/proc/1").uid
  } catch {
    return undefined
  }
}
