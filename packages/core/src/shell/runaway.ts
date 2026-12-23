export * as ShellRunaway from "./runaway.js"

import { readdir, readFile } from "node:fs/promises"
import type { Shell } from "@opencode/schema/shell"
import { Clock, Context, Duration, Effect } from "effect"

/**
 * openforge: notices a command that computes on and on without writing anything, such as a search stuck on one long
 * line. Only for a command its time limit moved to the background: nobody meant that one to run long, and nothing
 * stops it. A build or a test suite writes to files or pipes all along, so it isn't one.
 */

/** How long it has to be silent, and how much processor time it has to use in that time. */
export const SILENT = Duration.minutes(5)
export const PROCESSOR = Duration.minutes(4)
export const LOOK = Duration.seconds(30)
const COMMAND_LIMIT = 300

export type Usage = {
  /** Processor time, in milliseconds. */
  readonly processor: number
  /** Bytes written, to files and pipes alike. */
  readonly written: number
}

/** Linux counts processor time in these, 100 a second on every architecture openforge runs on. */
const TICK = 10

/**
 * What the process `pid` and every process under it have used, those that ended included, from Linux's `/proc`.
 * Undefined when it can't be told: the process is gone, or one of them is another user's.
 */
export async function usage(pid: number): Promise<Usage | undefined> {
  const processes = new Map<number, { parent: number; session: number; processor: number }>()
  for (const entry of await readdir("/proc")) {
    if (!/^\d+$/.test(entry)) continue
    const stat = await readFile(`/proc/${entry}/stat`, "utf8").catch(() => undefined)
    // The name, in parentheses, may hold spaces and parentheses of its own.
    const fields = stat?.slice(stat.lastIndexOf(")") + 2).split(" ")
    if (!fields) continue
    processes.set(Number(entry), {
      parent: Number(fields[1]),
      session: Number(fields[3]),
      processor: fields.slice(11, 15).reduce((sum, ticks) => sum + Number(ticks), 0) * TICK,
    })
  }
  if (!processes.has(pid)) return undefined
  const under = (id: number): boolean => {
    // Bounded: read one after the other, a reused PID could make a circle of them.
    for (
      let at: number | undefined = id, depth = 0;
      at && depth < processes.size;
      at = processes.get(at)?.parent, depth++
    ) {
      if (at === pid || processes.get(at)?.session === pid) return true
    }
    return false
  }
  const total = { processor: 0, written: 0 }
  for (const [id, process] of processes) {
    if (!under(id)) continue
    const io = await readFile(`/proc/${id}/io`, "utf8").catch(() => undefined)
    const written = io?.match(/^wchar: (\d+)$/m)?.[1]
    if (written === undefined) return undefined
    total.processor += process.processor
    total.written += Number(written)
  }
  return total
}

export const Usage = Context.Reference<(pid: number) => Promise<Usage | undefined>>("@opencode/ShellRunaway/Usage", {
  defaultValue: () => usage,
})

/** Waits until the process `pid` has computed in silence for too long, and says how long and how much. */
export const wait = Effect.fnUntraced(function* (pid: number) {
  const read = yield* Usage
  let since: (Usage & { at: number }) | undefined
  while (true) {
    const now = yield* Effect.promise(() => read(pid).catch(() => undefined))
    const at = yield* Clock.currentTimeMillis
    if (!now) since = undefined
    // Any change counts: a process whose parent never collected it takes its bytes with it.
    else if (!since || now.written !== since.written) since = { ...now, at }
    else {
      const silent = at - since.at
      const processor = now.processor - since.processor
      if (silent >= Duration.toMillis(SILENT) && processor >= Duration.toMillis(PROCESSOR)) return { silent, processor }
    }
    yield* Effect.sleep(LOOK)
  }
})

/** What the chat is told. */
export function message(info: Shell.Info, found: { readonly silent: number; readonly processor: number }) {
  const minutes = (time: number) => `${Math.round(time / 60_000)} minutes`
  const command =
    info.command.length > COMMAND_LIMIT ? `${info.command.slice(0, COMMAND_LIMIT).toWellFormed()}…` : info.command
  return [
    `This command of yours ran past its time limit and went on in the background (shell ID: ${info.id}, PID: ${info.pid}). In the last ${minutes(found.silent)} it has used ${minutes(found.processor)} of processor time and written nothing, to no file or pipe either, so it may be stuck.`,
    `If it is, or you no longer need it, stop it: \`kill ${info.pid}\` ends it and every process it started. If it is meant to compute this long, leave it. You are told only once.`,
    `Command: ${command}`,
  ].join("\n\n")
}
