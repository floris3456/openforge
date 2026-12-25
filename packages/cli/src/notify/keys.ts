export * as Keys from "./keys"

import { closeSync, read, readdirSync } from "node:fs"
import path from "node:path"
import type { Terminals } from "@opencode/tui/terminals"
import { Libc } from "./libc"

// When a key was last read in each of this user's terminals, to the millisecond. Linux moves a terminal's read time only
// every 8 s, but tells who watches the device (inotify) of each read as it happens: that something was read, never what.
// Only the last time of each is kept, in memory. A read waits in the background, so nothing runs while nobody types.

const FOLDER = "/dev/pts"
// <sys/inotify.h>
const IN_ACCESS = 0x1
const IN_CREATE = 0x100
const IN_DELETE_SELF = 0x400
const IN_IGNORED = 0x8000
const IN_CLOEXEC = 0o2000000

export type Watch = Terminals.Keys & { readonly close: () => void }

/** Starts to watch; undefined where the system can't, and then a terminal's own read time has to do. */
export async function watch(): Promise<Watch | undefined> {
  if (process.platform !== "linux") return undefined
  const inotify = await Libc.open({
    inotify_init1: { args: ["i32"], returns: "i32" },
    inotify_add_watch: { args: ["i32", "ptr", "u32"], returns: "i32" },
    inotify_rm_watch: { args: ["i32", "i32"], returns: "i32" },
  })
  const fd = inotify?.inotify_init1(IN_CLOEXEC) ?? -1
  if (inotify === undefined || fd < 0) return undefined
  const add = (file: string, events: number) => inotify.inotify_add_watch(fd, Libc.text(file), events)
  const known = new Map<number, { readonly tty: string; readonly since: number; at?: number }>()
  const terminal = (name: string) => {
    if (!/^\d+$/.test(name)) return
    const tty = path.join(FOLDER, name)
    // Another user's is refused.
    const id = add(tty, IN_ACCESS | IN_DELETE_SELF)
    if (id >= 0) known.set(id, { tty, since: Date.now() })
  }
  const folder = add(FOLDER, IN_CREATE)
  if (folder < 0) {
    try {
      closeSync(fd)
    } catch {}
    return undefined
  }
  readdirSync(FOLDER).forEach(terminal)

  const state = { closed: false, reading: false }
  const finish = () => {
    known.clear()
    try {
      closeSync(fd)
    } catch {}
  }
  const close = () => {
    if (state.closed) return
    state.closed = true
    const watches = [folder, ...known.keys()]
    known.clear()
    // Removing a watch queues IN_IGNORED on fd, waking a pending read() so its callback closes fd without racing.
    for (const wd of watches) inotify.inotify_rm_watch(fd, wd)
    if (!state.reading) finish()
  }

  const buffer = Buffer.alloc(64 * 1024)
  const next = () => {
    if (state.closed) return finish()
    state.reading = true
    read(fd, buffer, 0, buffer.length, null, (error, length) => {
      state.reading = false
      if (state.closed) return finish()
      // Without its events a time would only grow old and say no for good.
      if (error) return known.clear()
      const now = Date.now()
      for (const event of events(buffer.subarray(0, length))) {
        const one = known.get(event.watch)
        if (event.watch === folder) terminal(event.name)
        else if (event.mask & IN_IGNORED) known.delete(event.watch)
        else if (event.mask & IN_ACCESS && one !== undefined) one.at = now
      }
      next()
    })
  }
  next()
  const lookup: Terminals.Keys = (tty) => [...known.values()].find((one) => one.tty === tty)
  return Object.assign(lookup, { close })
}

/** struct inotify_event: the watch, the mask, a cookie and the length of the name, padded with zeros, that follows. */
export function events(bytes: Buffer) {
  const found: { readonly watch: number; readonly mask: number; readonly name: string }[] = []
  for (let at = 0; at + 16 <= bytes.length; ) {
    const end = at + 16 + bytes.readUInt32LE(at + 12)
    const name = bytes.toString("utf8", at + 16, end).replace(/\0+$/, "")
    found.push({ watch: bytes.readInt32LE(at), mask: bytes.readUInt32LE(at + 4), name })
    at = end
  }
  return found
}
