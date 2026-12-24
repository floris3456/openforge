import fs from "node:fs"
import path from "node:path"

// A command as agents start one: `timeout` makes a process group of its own, in the command's session. macOS has none,
// so perl does there what it does. Beside it, one started with a session of its own, to outlive the command.
const group = process.platform === "darwin" ? `perl -e 'setpgrp(0,0); system(@ARGV)'` : "timeout 600"
const session = process.platform === "darwin" ? `perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV'` : "setsid"

/** The shell script, whose processes write their numbers into `directory`. `ignore`: the inner one ignores SIGTERM. */
export function script(directory: string, options: { readonly ignore?: boolean } = {}) {
  const says = (name: string, seconds: number, before = "") =>
    `sh -c '${before}echo $$ > "${path.join(directory, name)}.new"; mv "${path.join(directory, name)}.new" "${path.join(directory, name)}"; exec sleep ${seconds}' > /dev/null 2>&1`
  return `${session} ${says("apart", 60)} & ${group} ${says("inner", 59, options.ignore ? `trap "" TERM; ` : "")}; echo after`
}

export function alive(pid: number) {
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  // One that has ended and that nobody has collected yet counts as gone.
  return !Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)])
    .stdout.toString()
    .trim()
    .startsWith("Z")
}

/** The numbers of the inner process and of the one with a session of its own, once both run. */
export async function started(directory: string, timeout = 15_000) {
  const deadline = Date.now() + timeout
  const pid = async (name: string) => {
    while (!fs.existsSync(path.join(directory, name))) {
      if (Date.now() > deadline) throw new Error(`${name} did not start within ${timeout} ms`)
      await Bun.sleep(10)
    }
    return Number(fs.readFileSync(path.join(directory, name), "utf8"))
  }
  return { inner: await pid("inner"), apart: await pid("apart") }
}

/** Whether `pid` ends within `timeout`. */
export async function ends(pid: number, timeout = 5_000) {
  const deadline = Date.now() + timeout
  while (alive(pid) && Date.now() < deadline) await Bun.sleep(20)
  return !alive(pid)
}

/** Ends what a test left, whatever became of it. */
export function sweep(...pids: ReadonlyArray<number>) {
  for (const pid of pids) if (pid > 1 && alive(pid)) process.kill(pid, "SIGKILL")
}
