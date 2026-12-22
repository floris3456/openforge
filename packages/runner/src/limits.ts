export * as RunnerLimits from "./limits.js"

import os from "node:os"
import { RunnerProtocol } from "./protocol.js"

// What a command may take of this machine, given to it while it is still parked (`RunnerAdmission.gated`), so that
// everything it starts inherits it. Never the runner's own: it delivers every command's output, also when the commands
// fill what they may use.

const SCHED_IDLE = 5
const IOPRIO_WHO_PROCESS = 1
// An I/O priority: the class (2 best effort, 3 idle) in the top bits, the level in the class below them.
const DISK = { low: (2 << 13) | 7, idle: 3 << 13 }
// By number, since musl's own sched_setscheduler refuses every call and no libc has ioprio_set.
const NUMBERS: Record<string, { readonly affinity: number; readonly scheduler: number; readonly ioprio: number }> = {
  x64: { affinity: 203, scheduler: 144, ioprio: 251 },
  arm64: { affinity: 122, scheduler: 119, ioprio: 30 },
}

export type Syscall = (number: number, a: number, b: number, c: Uint8Array | number) => number

let syscall: Promise<Syscall | undefined> | undefined

const load = () =>
  (syscall ??= import("bun:ffi").then(
    (ffi) => {
      if (process.platform !== "linux") return undefined
      const { i32, i64, ptr } = ffi.FFIType
      for (const name of ["libc.so.6", "libc.musl-x86_64.so.1", "libc.musl-aarch64.so.1", "libc.so"]) {
        try {
          const pointer = ffi.dlopen(name, { syscall: { args: [i64, i64, i64, ptr], returns: i32 } })
          const plain = ffi.dlopen(name, { syscall: { args: [i64, i64, i64, i64], returns: i32 } })
          return (number, a, b, c) =>
            typeof c === "number" ? plain.symbols.syscall(number, a, b, c) : pointer.symbols.syscall(number, a, b, c)
        } catch {}
      }
      return undefined
    },
    () => undefined,
  ))

/** The CPUs `list` names ("0-3,8") as the kernel's bit mask. */
function mask(list: string) {
  const bits = new Uint8Array(1024)
  for (const range of list.split(",")) {
    const [first, last = first] = range.split("-").map(Number)
    for (let cpu = first; cpu <= last && cpu < bits.length * 8; cpu++) bits[cpu >> 3] |= 1 << (cpu & 7)
  }
  return bits
}

/**
 * Gives a parked command its limits. A limit this machine can't apply is left out and said once per runner: the
 * command runs without it.
 */
export async function make(options: { readonly warn: (line: string) => void; readonly syscall?: Syscall }) {
  const call = options.syscall ?? (await load())
  const numbers = NUMBERS[process.arch]
  const said = new Set<string>()
  const refused = (what: string) => {
    if (said.has(what)) return
    said.add(what)
    options.warn(`commands run without their limit ${what}, which this machine does not apply; this is said only once`)
  }
  const nice = (pid: number, value: number) => {
    try {
      // Lowered only: raising it back takes a privilege, and a runner that is lower itself is as asked already.
      if (os.getPriority(pid) < value) os.setPriority(pid, value)
    } catch {
      refused(`priority ${value}`)
    }
  }

  return (pid: number, limits: RunnerProtocol.Limits) => {
    if (limits.cpus !== undefined) {
      const bits = mask(limits.cpus)
      if (!call || !numbers || call(numbers.affinity, pid, bits.length, bits) < 0) refused(`cpus ${limits.cpus}`)
    }
    if (typeof limits.priority === "number") nice(pid, limits.priority)
    // The idle class is the scheduler's own, so a daemon that only sets processes' nice, as one may by their names,
    // doesn't undo it. One that sets their class does, and then the command runs at the priority it gives.
    if (
      limits.priority === "idle" &&
      (!call || !numbers || call(numbers.scheduler, pid, SCHED_IDLE, new Uint8Array(4)) < 0)
    )
      nice(pid, 19)
    if (limits.disk !== undefined) {
      if (!call || !numbers || call(numbers.ioprio, IOPRIO_WHO_PROCESS, pid, DISK[limits.disk]) < 0)
        refused(`disk ${limits.disk}`)
    }
  }
}
