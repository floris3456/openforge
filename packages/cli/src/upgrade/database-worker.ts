// The file work of a release switch's database copy (ReleaseDatabase), on a thread of its own: it can take long, and on
// the switch's thread it would stop the switch lock's heartbeat.
//
// `copy` makes a rollback copy that holds exactly what the service left, in two parts, so that the chats wait only for
// the second:
// 1. While the service runs: with a read transaction open, it copies the database file. The transaction keeps the
//    write-ahead log from starting over until it ends, so the log then holds every change since: a page that changed
//    in the file while it was copied is in the log too, and the service's exit neither folds the log in nor deletes it.
// 2. Once the service has stopped (`finish`): it adds the log to the copy, and SQLite folds it in. That takes as long as
//    what was written meanwhile, whatever the database's size.
//
// A file is cloned where the file system can (btrfs, XFS, APFS), else copied. Both go in steps, each written out before
// the next: one clone of a fragmented 8 GB database on btrfs, or removing one at once, held the running service's
// writes for up to 2.4 s and 0.6 s; in steps under 0.1 s, as without a copy (run/evidence/95jmp788b0zf in the workspace).
import { Database } from "bun:sqlite"
import fs from "node:fs"
import path from "node:path"
import { parentPort, workerData } from "node:worker_threads"
import { errorMessage } from "../util/error"

export type Request =
  /** Runs one statement on the database `file`. */
  | { readonly type: "statement"; readonly file: string; readonly sql: string; readonly params: ReadonlyArray<string> }
  /** Copies the file `from`, which nothing changes meanwhile, to `to`. */
  | ({ readonly type: "file"; readonly from: string; readonly to: string } & Options)
  /** Copies the live database `from` to `to`; the second part waits for `Go`. */
  | ({ readonly type: "copy"; readonly from: string; readonly to: string } & Options)
  /** Removes `file`. */
  | { readonly type: "discard"; readonly file: string }

export type Options = {
  /** Free bytes to count on instead of the disk's own, and false never clones: for tests. */
  readonly free?: number
  readonly clone?: boolean
}

/** Sent to a `copy` that has replied `copied`: `finish` once the service has stopped, or `drop` to give up, at any time. */
export type Go = "finish" | "drop"

/** The first part of a copy: how the file was copied. */
export type Copied = { readonly cloned: boolean; readonly bytes: number }
/** The whole copy: the write-ahead log's size it took in, and whether most of the database's pages are free. */
export type Finished = { readonly log: number; readonly mostlyFree: boolean }

export type Reply =
  | { readonly type: "done" }
  | ({ readonly type: "copied" } & Copied)
  | ({ readonly type: "finished" } & Finished)
  | { readonly type: "failed"; readonly error: string; readonly full?: boolean }

const step = 64 * 1024 * 1024
const buffered = 8 * 1024 * 1024
// Between two steps, for what the running service has to write.
const pause = 20
// Kept free beside the copy, for what the service writes until the switch is done.
const margin = 256 * 1024 * 1024

class Full extends Error {}
class Dropped extends Error {}

const port = parentPort
if (port) {
  const request = workerData as Request
  const heard: { go?: Go; wake?: () => void } = {}
  port.on("message", (go: Go) => {
    heard.go = go
    heard.wake?.()
  })
  const dropped = () => {
    if (heard.go === "drop") throw new Dropped()
  }
  const send = (reply: Reply) => port.postMessage(reply)
  const work = async () => {
    if (request.type === "statement") return void statement(request.file, request.sql, request.params)
    if (request.type === "discard") return discard(request.file)
    if (request.type === "file") {
      await duplicate(fs.openSync(request.from, "r"), request, dropped)
      return
    }
    await copy(request, {
      dropped,
      copied: async (value) => {
        send({ type: "copied", ...value })
        if (!heard.go) await new Promise<void>((resolve) => (heard.wake = resolve))
        dropped()
      },
      finished: (value) => send({ type: "finished", ...value }),
    })
  }
  void work()
    .then(
      () => send({ type: "done" }),
      (cause) => send({ type: "failed", error: errorMessage(cause), full: cause instanceof Full }),
    )
    // Its own end, not `process.exit`: SQLite keeps the locks of a connection that a thread leaves open.
    .finally(() => port.close())
}

function statement(file: string, sql: string, params: ReadonlyArray<string>) {
  using db = new Database(file)
  db.run(sql, [...params])
}

async function copy(
  request: Request & { type: "copy" },
  on: {
    readonly dropped: () => void
    readonly copied: (value: Copied) => Promise<void>
    readonly finished: (value: Finished) => void
  },
) {
  const live = open(request.from)
  // Closing any descriptor of the database file drops every lock this process holds on it (POSIX locks belong to the
  // process), and by those locks SQLite knows who else uses the database. So this one stays open until the connections
  // are closed.
  const source = fs.openSync(request.from, "r")
  try {
    const mode = one<{ journal_mode: string }>(live, "PRAGMA journal_mode = WAL").journal_mode
    if (mode !== "wal") throw new Error(`its journal mode is ${mode}, not wal`)
    live.run("BEGIN")
    // The transaction starts with its first read.
    one(live, "SELECT count(*) FROM sqlite_master")
    const copied = await duplicate(source, request, on.dropped)
    await on.copied(copied)

    if (fs.statSync(request.to).size !== copied.bytes) throw new Error("the copy is cut off")
    const state = whileUnwritten(request.from, (writer) => {
      const log = size(`${request.from}-wal`)
      if (log > 0) fs.copyFileSync(`${request.from}-wal`, `${request.to}-wal`)
      // Folds the log into the live database too, so the next service starts without it.
      live.run("COMMIT")
      return {
        log,
        frames: frames(live),
        pages: one<{ page_count: number }>(writer, "PRAGMA page_count").page_count,
        free: one<{ freelist_count: number }>(writer, "PRAGMA freelist_count").freelist_count,
        size: one<{ page_size: number }>(writer, "PRAGMA page_size").page_size,
      }
    })
    const taken = settle(request.to)
    if (taken.frames !== state.frames)
      throw new Error(`the copy took in ${taken.frames} of ${state.frames} changes of the write-ahead log`)
    if (taken.pages !== state.pages || fs.statSync(request.to).size !== state.pages * state.size)
      throw new Error("the copy is cut off")
    on.finished({ log: state.log, mostlyFree: state.free * 2 > state.pages })
  } finally {
    live.close(true)
    fs.closeSync(source)
  }
}

/** Folds the log beside the copy into it, on the disk; in rollback-journal mode it is later read without files beside it. */
function settle(file: string) {
  const db = open(file)
  try {
    db.run("PRAGMA synchronous = FULL")
    one(db, "SELECT count(*) FROM sqlite_master")
    const taken = frames(db)
    const mode = one<{ journal_mode: string }>(db, "PRAGMA journal_mode = DELETE").journal_mode
    if (mode !== "delete") throw new Error(`the copy's journal mode is ${mode}, not delete`)
    return { frames: taken, pages: one<{ page_count: number }>(db, "PRAGMA page_count").page_count }
  } finally {
    db.close(true)
    // Apple's SQLite leaves its index of the log.
    fs.rmSync(`${file}-shm`, { force: true })
  }
}

/** Runs `use` while no process can write to the database `file`: the service has stopped, but another may have it open. */
function whileUnwritten<A>(file: string, use: (db: Database) => A) {
  const db = open(file)
  try {
    db.run("BEGIN IMMEDIATE")
    const result = use(db)
    db.run("ROLLBACK")
    return result
  } finally {
    db.close(true)
  }
}

/** Folds the write-ahead log in as far as its readers allow, and says how many pages it holds. */
function frames(db: Database) {
  return one<{ log: number }>(db, "PRAGMA wal_checkpoint(PASSIVE)").log
}

function open(file: string) {
  const db = new Database(file, { readwrite: true, create: false })
  db.run("PRAGMA busy_timeout = 5000")
  return db
}

// Finalized at once: a statement left open would keep its connection, and its locks, past the close.
function one<Row>(db: Database, sql: string) {
  const statement = db.prepare<Row, []>(sql)
  try {
    return statement.get()!
  } finally {
    statement.finalize()
  }
}

function size(file: string) {
  return fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0
}

/** Copies the open file `source`, named `from`, to the new file `to`, on the disk once it returns. */
async function duplicate(source: number, request: { from: string; to: string } & Options, dropped: () => void) {
  const bytes = fs.fstatSync(source).size
  const clones = request.clone !== false && bytes > 0
  if (clones && process.platform === "darwin" && cloneWhole(request.from, request.to)) {
    fs.chmodSync(request.to, 0o600)
    room(request, 0)
    return { cloned: true, bytes: fs.statSync(request.to).size }
  }
  const target = fs.openSync(request.to, "wx", 0o600)
  try {
    const clone = clones && process.platform === "linux" ? await cloneRange() : undefined
    const cloned = clone?.(target, source, 0, Math.min(step, bytes)) ?? false
    room(request, cloned ? 0 : bytes)
    const buffer = cloned ? undefined : Buffer.allocUnsafe(buffered)
    for (let at = cloned ? Math.min(step, bytes) : 0; at < bytes; ) {
      const end = Math.min(at + step, bytes)
      if (!buffer) {
        if (!clone!(target, source, at, end - at)) throw new Error(`could not clone it past ${amount(at)}`)
        at = end
      }
      while (buffer && at < end) {
        const read = fs.readSync(source, buffer, 0, Math.min(buffer.length, end - at), at)
        if (read === 0) throw new Error("the copy is cut off")
        write(target, buffer, read, at)
        at += read
      }
      fs.fsyncSync(target)
      if (at < bytes) await Bun.sleep(pause)
      dropped()
    }
    fs.fsyncSync(target)
    return { cloned, bytes }
  } finally {
    fs.closeSync(target)
  }
}

function write(target: number, buffer: Buffer, length: number, position: number) {
  for (let done = 0; done < length; ) done += fs.writeSync(target, buffer, done, length - done, position + done)
}

/** Requires room for `bytes` beside the copy, and the margin. */
function room(request: { to: string } & Options, bytes: number) {
  const folder = path.dirname(request.to)
  const disk = fs.statfsSync(folder)
  const free = request.free ?? disk.bavail * disk.bsize
  if (free < bytes + margin)
    throw new Full(
      `not enough free disk space for the copy of the database: it needs ${amount(bytes + margin)} and ${folder} has ${amount(free)}`,
    )
}

export function amount(bytes: number) {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`
  return `${Math.round(bytes / 1e6)} MB`
}

// clonefile(2) takes names, so it opens no descriptor here whose close would drop the locks.
function cloneWhole(from: string, to: string) {
  try {
    fs.copyFileSync(from, to, fs.constants.COPYFILE_FICLONE_FORCE)
    return true
  } catch {
    fs.rmSync(to, { force: true })
    return false
  }
}

// FICLONERANGE of <linux/fs.h>, the same number on x64 and arm64.
const FICLONERANGE = 0x4020940dn

async function cloneRange() {
  const ffi = await import("bun:ffi")
  for (const name of ["libc.so.6", "libc.musl-x86_64.so.1", "libc.musl-aarch64.so.1", "libc.so"]) {
    try {
      const { ioctl } = ffi.dlopen(name, {
        ioctl: { args: [ffi.FFIType.i32, ffi.FFIType.u64, ffi.FFIType.ptr], returns: ffi.FFIType.i32 },
      }).symbols
      return (target: number, source: number, at: number, length: number) =>
        // struct file_clone_range: the source, its offset, the length and the target's offset, 64 bits each.
        ioctl(
          target,
          FICLONERANGE,
          ffi.ptr(BigInt64Array.of(BigInt(source), BigInt(at), BigInt(length), BigInt(at))),
        ) === 0
    } catch {}
  }
  return undefined
}

async function discard(file: string) {
  const info = fs.statSync(file, { throwIfNoEntry: false })
  const left = info?.size ?? 0
  // A file with a second name is still in use under it: a switch that ended between linking the live database to its
  // `.replaced` name and renaming the new one over it leaves both. Only the name goes then.
  if (info?.nlink === 1 && left > step) {
    const target = fs.openSync(file, "r+")
    try {
      for (let at = left - step; at > 0; at -= step) {
        fs.ftruncateSync(target, at)
        fs.fsyncSync(target)
        await Bun.sleep(pause)
      }
    } finally {
      fs.closeSync(target)
    }
  }
  fs.rmSync(file, { force: true })
}
