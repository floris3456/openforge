export * as Keys from "./keys"

import { read, readdirSync } from "node:fs"
import path from "node:path"
import type { Terminals } from "@opencode/tui/terminals"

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

/** Starts to watch; undefined where the system can't, and then a terminal's own read time has to do. */
export async function watch(): Promise<Terminals.Keys | undefined> {
  if (process.platform !== "linux") return undefined
  const inotify = await library()
  const fd = inotify?.inotify_init1(IN_CLOEXEC) ?? -1
  if (inotify === undefined || fd < 0) return undefined
  const add = (file: string, events: number) => inotify.inotify_add_watch(fd, Buffer.from(`${file}\0`), events)
  const known = new Map<number, { readonly tty: string; readonly since: number; at?: number }>()
  const terminal = (name: string) => {
    if (!/^\d+$/.test(name)) return
    const tty = path.join(FOLDER, name)
    // Another user's is refused.
    const id = add(tty, IN_ACCESS | IN_DELETE_SELF)
    if (id >= 0) known.set(id, { tty, since: Date.now() })
  }
  const folder = add(FOLDER, IN_CREATE)
  if (folder < 0) return undefined
  readdirSync(FOLDER).forEach(terminal)

  const buffer = Buffer.alloc(64 * 1024)
  const next = () =>
    read(fd, buffer, 0, buffer.length, null, (error, length) => {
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
  next()
  return (tty) => [...known.values()].find((one) => one.tty === tty)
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

async function library() {
  const { dlopen, FFIType } = await import("bun:ffi")
  for (const name of ["libc.so.6", "libc.musl-x86_64.so.1", "libc.musl-aarch64.so.1", "libc.so"])
    try {
      return dlopen(name, {
        inotify_init1: { args: [FFIType.i32], returns: FFIType.i32 },
        inotify_add_watch: { args: [FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
      }).symbols
    } catch {}
  return undefined
}
