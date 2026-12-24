// The file work of a release switch's database copy (ReleaseDatabase), on a thread of its own: it can take long, and on
// the switch's thread it would stop the switch lock's heartbeat.
//
// `copy` makes a rollback copy that holds exactly what the service left, in three parts, so that the chats wait only
// for the second, which waits for the disk once:
// 1. While the service runs: with a read transaction open, it copies the database file and the write-ahead log beside
//    it. The transaction keeps the log from starting over until it ends, so the log then holds every change since: a
//    page that changed in the file while it was copied is in the log too, and the service's exit neither folds the log
//    in nor deletes it.
// 2. Once the service has stopped (`finish`): it adds what the log got since, with a last record that says the log is
//    whole, and writes that out. From then on the copy holds everything, on the disk, also after a power cut.
// 3. Once the next service runs (`fold`): it ends the transaction, folds the live database's log in, and folds the
//    copy's log into the copy. Until then the next service's commits find nothing they could fold in and never start
//    the log over, so none of them waits for the disk either.
// A copy that was cut off after the second part is folded later (`fold` as a request of its own).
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
  /** Copies the live database `from` to `to`; the second and third part wait for `Go`. */
  | ({ readonly type: "copy"; readonly from: string; readonly to: string } & Options)
  /** Folds the copy `file` that was cut off after its second part; replies `folded` whether there is one. */
  | { readonly type: "fold"; readonly file: string }
  /** Removes `file`. */
  | { readonly type: "discard"; readonly file: string }

export type Options = {
  /** Free bytes to count on instead of the disk's own, and false never clones: for tests. */
  readonly free?: number
  readonly clone?: boolean
}

/**
 * Sent to a `copy`: `finish` after `copied`, once the service has stopped; `fold` after `finished`, once the next one
 * runs. To any: `drop` to give up, at any time.
 */
export type Go = "finish" | "fold" | "drop"

/** The first part of a copy: how the file was copied. */
export type Copied = { readonly cloned: boolean; readonly bytes: number }
/** The whole copy: the write-ahead log's size it took in, and whether most of the database's pages are free. */
export type Finished = { readonly log: number; readonly mostlyFree: boolean }

export type Reply =
  | { readonly type: "done" }
  | ({ readonly type: "copied" } & Copied)
  | ({ readonly type: "finished" } & Finished)
  | { readonly type: "folded"; readonly whole: boolean }
  | { readonly type: "failed"; readonly error: string; readonly full?: boolean }

// A step's size follows the time the one before took, as what holds up everything else on the disk is a file's pieces,
// not its bytes: a database cloned at every switch lies in hundreds of thousands, 64 MB of it in thousands. After every
// `flush` steps what they did goes to the disk (`flusher`), so that no large part of it is written at once. The first
// steps read what of the file system isn't in memory yet, while others wait: so they begin with the least, and flush
// after 1 step, then 2, 4, up to `flush`. After each step comes a rest of a `share` times as long as it took, its flush
// included: a busy disk is left alone longer. A removal takes its time; for a copy somebody waits, and the write-ahead
// log grows meanwhile. Times in milliseconds.
// Measured with 570,000 pieces on a disk with the pace of a busy PC's, another program's longest wait while a copy is
// removed: 0.2 s, with the removal taking about a minute; 0.4 to 0.8 s when it began with 16 steps from 1 MB on; 4.7 s
// in steps of 64 MB, each with an fsync (workspace task ds393szv547t).
const steps = {
  least: 64 * 1024,
  most: 64 * 1024 * 1024,
  flush: 16,
  aim: 5,
  share: { copy: 1, removal: 3 },
  rest: 5,
  longest: 30_000,
}
const buffered = 8 * 1024 * 1024
// Kept free beside the copy, for what the service writes until the switch is done, three times as with the log in `copy`.
const margin = 256 * 1024 * 1024

// The write-ahead log's file format (sqlite.org/fileformat2.html#walformat): a header, then frames, each with a header
// of its own; numbers are big-endian. A frame belongs to the log while its salts are the header's, and a commit's last
// frame has the database's size in pages.
const logHeader = 32
const frameHeader = 24
// The last record of a copy that is whole: these letters, then the frames up to the last commit and the database's
// pages. Shorter than a frame, so SQLite takes no notice of it.
const wholeMark = "ofwhole1"
const wholeSize = wholeMark.length + 8

class Full extends Error {}
class Dropped extends Error {}

const port = parentPort
if (port) {
  const request = workerData as Request
  const heard: { go?: Go; wake?: () => void } = {}
  // Until the switch says `go`; `drop` may come at any time.
  const until = async (go: Go) => {
    while (heard.go !== go) {
      dropped()
      await new Promise<void>((resolve) => (heard.wake = resolve))
    }
  }
  // Ends early when the switch drops it.
  const rest = async (time: number) => {
    await Promise.race([Bun.sleep(time), new Promise<void>((resolve) => (heard.wake = resolve))])
    dropped()
  }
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
    if (request.type === "discard") return discard(request.file, rest)
    if (request.type === "file") {
      await duplicate(fs.openSync(request.from, "r"), request, rest)
      return
    }
    if (request.type === "fold") return send({ type: "folded", whole: foldLeft(request.file) })
    await copy(request, {
      rest,
      copied: async (value) => {
        send({ type: "copied", ...value })
        await until("finish")
      },
      finished: async (value) => {
        send({ type: "finished", ...value })
        await until("fold")
      },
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
    readonly rest: Rest
    readonly copied: (value: Copied) => Promise<void>
    readonly finished: (value: Finished) => Promise<void>
  },
) {
  const live = open(request.from)
  const writer = open(request.from)
  // Closing any descriptor of the database file drops every lock this process holds on it (POSIX locks belong to the
  // process), and by those locks SQLite knows who else uses the database. So this one stays open until the connections
  // are closed.
  const source = fs.openSync(request.from, "r")
  let log: LogCopy | undefined
  try {
    const mode = one<{ journal_mode: string }>(live, "PRAGMA journal_mode = WAL").journal_mode
    if (mode !== "wal") throw new Error(`its journal mode is ${mode}, not wal`)
    live.run("BEGIN")
    // The transaction starts with its first read.
    one(live, "SELECT count(*) FROM sqlite_master")
    // The log needs room three times: for its copy, and for its pages where they are folded in, in the copy and in the
    // live database, whose blocks a clone keeps in use.
    const copied = await duplicate(source, { ...request, beside: 3 * size(`${request.from}-wal`) }, on.rest)
    log = openLog(`${request.from}-wal`, `${request.to}-wal`)
    // It also folds in what the log held when the transaction began. No commit can fold in more until that ends.
    await log.ahead(() => counted(writer))
    log.sync()
    syncFolder(path.dirname(request.to))
    await on.copied(copied)

    if (fs.statSync(request.to).size !== copied.bytes) throw new Error("the copy is cut off")
    // No process can write to the database meanwhile: the service has stopped, but another may have it open.
    writer.run("BEGIN IMMEDIATE")
    const pages = one<{ page_count: number }>(writer, "PRAGMA page_count").page_count
    const free = one<{ freelist_count: number }>(writer, "PRAGMA freelist_count").freelist_count
    const bytes = log.rest()
    log.end(pages)
    log.sync()
    writer.run("ROLLBACK")
    await on.finished({ log: bytes, mostlyFree: free * 2 > pages })

    live.run("COMMIT")
    // On this thread, before a commit of the service would do it on the service's.
    frames(writer)
  } finally {
    log?.close()
    live.close(true)
    writer.close(true)
    fs.closeSync(source)
  }
  if (!foldLeft(request.to)) throw new Error("the copy is cut off")
}

type LogCopy = ReturnType<typeof openLog>

/** The copy at `to` of the write-ahead log `from`. */
function openLog(from: string, to: string) {
  const source = fs.openSync(from, "r")
  const target = fs.openSync(to, "wx+", 0o600)
  const buffer = Buffer.allocUnsafe(buffered)
  // The header and the number of frames, up to a commit, that the copy has for good.
  let head = Buffer.alloc(0)
  let count = 0
  let end = 0
  const header = () => {
    const now = Buffer.alloc(logHeader)
    return fs.readSync(source, now, 0, logHeader, 0) === logHeader ? now : Buffer.alloc(0)
  }
  const frame = () => frameHeader + head.readUInt32BE(8)
  const add = (at: number, to: number) => {
    while (at < to) {
      const read = fs.readSync(source, buffer, 0, Math.min(buffer.length, to - at), at)
      if (read === 0) throw new Error("the write-ahead log is cut off")
      write(target, buffer, read, at)
      at += read
    }
  }
  return {
    /** Copies the frames that `committed` counts, which stay as they are, while the service writes more. */
    async ahead(committed: () => Promise<number>) {
      head = header()
      count = await committed()
      if (head.length) add(0, logHeader + count * frame())
      // The log can start over once, when all of it was in the database before the transaction began.
      if (head.length && header().equals(head)) return
      head = Buffer.alloc(0)
      count = 0
    },
    /** Copies the rest, which no process may write to meanwhile; the log's size. */
    rest() {
      const now = header()
      if (!now.equals(head)) count = 0
      head = now
      end = fs.fstatSync(source).size
      add(count && logHeader + count * frame(), end)
      const one = Buffer.alloc(frameHeader)
      for (let n = count; head.length && logHeader + (n + 1) * frame() <= end; n++) {
        fs.readSync(source, one, 0, frameHeader, logHeader + n * frame())
        if (one.compare(head, 16, 24, 8, 16) !== 0) break
        if (one.readUInt32BE(4) > 0) count = n + 1
      }
      fs.ftruncateSync(target, end)
      return end
    },
    /** Says that the copy is whole, with the `pages` its database has. */
    end(pages: number) {
      const mark = Buffer.alloc(wholeSize)
      mark.write(wholeMark, "latin1")
      mark.writeUInt32BE(count, wholeMark.length)
      mark.writeUInt32BE(pages, wholeMark.length + 4)
      write(target, mark, mark.length, end)
    },
    sync: () => fs.fsyncSync(target),
    close: () => {
      fs.closeSync(source)
      fs.closeSync(target)
    },
  }
}

/** What the last record of the copy's log says, or undefined when the copy is not whole. */
function wholeLog(file: string) {
  const log = `${file}-wal`
  const at = size(log) - wholeSize
  if (at < 0) return undefined
  const mark = Buffer.alloc(wholeSize)
  const target = fs.openSync(log, "r")
  try {
    fs.readSync(target, mark, 0, wholeSize, at)
  } finally {
    fs.closeSync(target)
  }
  if (mark.toString("latin1", 0, wholeMark.length) !== wholeMark) return undefined
  return { frames: mark.readUInt32BE(wholeMark.length), pages: mark.readUInt32BE(wholeMark.length + 4) }
}

/** Requires that the first `frames` frames of the log are as SQLite wrote them, by the checksums it keeps in it. */
function checkLog(log: string, frames: number) {
  if (frames === 0) return
  const source = fs.openSync(log, "r")
  try {
    const head = Buffer.alloc(logHeader)
    fs.readSync(source, head, 0, logHeader, 0)
    // Its first number says in which byte order the sums were taken.
    const little = head.readUInt32BE(0) === 0x377f0682
    const size = frameHeader + head.readUInt32BE(8)
    let first = 0
    let second = 0
    const add = (part: Buffer) => {
      const view = new DataView(part.buffer, part.byteOffset, part.length)
      for (let at = 0; at < part.length; at += 8) {
        first = (first + view.getUint32(at, little) + second) >>> 0
        second = (second + view.getUint32(at + 4, little) + first) >>> 0
      }
    }
    const matches = (part: Buffer, at: number) =>
      part.readUInt32BE(at) === first && part.readUInt32BE(at + 4) === second
    add(head.subarray(0, 24))
    let whole = matches(head, 24) ? 0 : -1
    const frame = Buffer.alloc(size)
    while (whole >= 0 && whole < frames) {
      if (fs.readSync(source, frame, 0, size, logHeader + whole * size) !== size) break
      add(frame.subarray(0, 8))
      add(frame.subarray(frameHeader))
      if (!matches(frame, 16) || frame.compare(head, 16, 24, 8, 16) !== 0) break
      whole++
    }
    if (whole < frames)
      throw new Error(`its last changes are damaged: ${Math.max(0, whole)} of ${frames} in ${log} can be read`)
  } finally {
    fs.closeSync(source)
  }
}

/**
 * Folds the log beside the copy `file` into it, on the disk; false when there is no whole copy. Cut off at any point, it
 * can be done again: SQLite deletes the log once it is folded in, so a file beside it says from before that until the
 * copy is in use that it is whole.
 */
function foldLeft(file: string) {
  if (!size(file)) return false
  const whole = `${file}-whole`
  const state = wholeLog(file)
  if (!state) return fs.existsSync(whole) && settle(file) !== undefined
  // Before SQLite opens it, which folds in what it can read of a damaged log and deletes the rest.
  checkLog(`${file}-wal`, state.frames)
  const mark = fs.openSync(whole, "w", 0o600)
  try {
    fs.fsyncSync(mark)
  } finally {
    fs.closeSync(mark)
  }
  syncFolder(path.dirname(file))
  const taken = settle(file)
  if (taken.frames !== state.frames || taken.pages !== state.pages) {
    fs.rmSync(whole, { force: true })
    throw new Error(
      `the copy took in ${taken.frames} of ${state.frames} changes of the write-ahead log, and has ${taken.pages} of ${state.pages} pages`,
    )
  }
  return true
}

/** Folds the log beside the copy into it, on the disk; in rollback-journal mode it is later read without files beside it. */
function settle(file: string) {
  const db = open(file)
  let state: { frames: number; pages: number; bytes: number }
  try {
    db.run("PRAGMA synchronous = FULL")
    one(db, "SELECT count(*) FROM sqlite_master")
    const taken = frames(db)
    const mode = one<{ journal_mode: string }>(db, "PRAGMA journal_mode = DELETE").journal_mode
    if (mode !== "delete") throw new Error(`the copy's journal mode is ${mode}, not delete`)
    const pages = one<{ page_count: number }>(db, "PRAGMA page_count").page_count
    state = { frames: taken, pages, bytes: pages * one<{ page_size: number }>(db, "PRAGMA page_size").page_size }
  } finally {
    db.close(true)
    // Apple's SQLite leaves its index of the log.
    fs.rmSync(`${file}-shm`, { force: true })
  }
  if (size(file) !== state.bytes) throw new Error("the copy is cut off")
  return state
}

/** Writes out which names a folder holds. */
function syncFolder(folder: string) {
  // Windows can't open one.
  if (process.platform === "win32") return
  const target = fs.openSync(folder, "r")
  try {
    fs.fsyncSync(target)
  } finally {
    fs.closeSync(target)
  }
}

/**
 * `frames`, also when the service folds the log in at that moment. 0 when it doesn't get its turn within a second: none
 * is copied ahead then, and the copy's second part takes them all.
 */
async function counted(db: Database) {
  for (let tries = 0; tries < 50; tries++) {
    const found = frames(db)
    if (found >= 0) return found
    await Bun.sleep(20)
  }
  return 0
}

/** Folds the write-ahead log in as far as its readers allow, and says how many pages it holds; -1 while another does. */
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

type Rest = (time: number) => Promise<void>

/** Has `work` do `bytes` bytes, a step at a time, each short enough to hold nothing else up for long. */
export async function paced(
  bytes: number,
  kind: keyof typeof steps.share,
  on: { readonly work: (at: number, length: number) => void; readonly flush: () => void; readonly rest: Rest },
) {
  let step = steps.least
  let group = 1
  for (let at = 0, unflushed = 1; at < bytes; unflushed++) {
    const length = Math.min(step, bytes - at)
    const from = performance.now()
    on.work(at, length)
    const worked = performance.now() - from
    at += length
    if (unflushed === group || at === bytes) {
      on.flush()
      unflushed = 0
      group = Math.min(steps.flush, group * 2)
    }
    const next = step * Math.min(2, Math.max(0.25, steps.aim / worked))
    // Whole 64 KB, as a clone takes only whole blocks.
    step = Math.min(steps.most, Math.max(1, Math.round(next / steps.least)) * steps.least)
    const took = performance.now() - from
    if (at < bytes) await on.rest(Math.min(steps.longest, Math.max(steps.rest, took * steps.share[kind])))
  }
}

/** Copies the open file `source`, named `from`, to the new file `to`, on the disk once it returns. */
async function duplicate(source: number, request: { from: string; to: string; beside?: number } & Options, rest: Rest) {
  const bytes = fs.fstatSync(source).size
  const clones = request.clone !== false && bytes > 0
  if (clones && process.platform === "darwin" && cloneWhole(request.from, request.to)) {
    fs.chmodSync(request.to, 0o600)
    room(request, 0)
    return { cloned: true, bytes: fs.statSync(request.to).size }
  }
  const target = fs.openSync(request.to, "wx", 0o600)
  try {
    const system = process.platform === "linux" ? await linux() : undefined
    const clone = clones ? system?.clone : undefined
    // The first block says whether this file system clones; the steps then clone it once more with the rest.
    const cloned = clone?.(target, source, 0, Math.min(steps.least, bytes)) ?? false
    room(request, cloned ? 0 : bytes)
    const buffer = cloned ? undefined : Buffer.allocUnsafe(buffered)
    await paced(bytes, "copy", {
      work: (at, length) => {
        const end = at + length
        if (!buffer && !clone!(target, source, at, length)) throw new Error(`could not clone it past ${amount(at)}`)
        while (buffer && at < end) {
          const read = fs.readSync(source, buffer, 0, Math.min(buffer.length, end - at), at)
          if (read === 0) throw new Error("the copy is cut off")
          write(target, buffer, read, at)
          at += read
        }
      },
      flush: flusher(target, cloned ? system : undefined),
      rest,
    })
    return { cloned, bytes }
  } finally {
    fs.closeSync(target)
  }
}

function write(target: number, buffer: Buffer, length: number, position: number) {
  for (let done = 0; done < length; ) done += fs.writeSync(target, buffer, done, length - done, position + done)
}

/** Requires room for `bytes`, for what comes `beside` the copy, and the margin. */
function room(request: { to: string; beside?: number } & Options, copied: number) {
  const bytes = copied + (request.beside ?? 0)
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

// Of <linux/fs.h> and <linux/btrfs.h>, the same numbers on x64 and arm64.
const FICLONERANGE = 0x4020940dn
const BTRFS_IOC_START_SYNC = 0x80089418n
const BTRFS_IOC_WAIT_SYNC = 0x40089416n

type Linux = NonNullable<Awaited<ReturnType<typeof linux>>>

/**
 * Puts on the disk what was done to `target`, whose data is there already. On btrfs that is a commit of the file
 * system: its fsync of a file that was cloned or cut writes down all the pieces the file has, and every other fsync
 * waits for that, for seconds with hundreds of thousands of them.
 */
function flusher(target: number, system: Linux | undefined) {
  return () => {
    if (!system?.commit(target)) fs.fsyncSync(target)
  }
}

async function linux() {
  const ffi = await import("bun:ffi")
  for (const name of ["libc.so.6", "libc.musl-x86_64.so.1", "libc.musl-aarch64.so.1", "libc.so"]) {
    try {
      const { ioctl } = ffi.dlopen(name, {
        ioctl: { args: [ffi.FFIType.i32, ffi.FFIType.u64, ffi.FFIType.ptr], returns: ffi.FFIType.i32 },
      }).symbols
      return {
        clone: (target: number, source: number, at: number, length: number) =>
          // struct file_clone_range: the source, its offset, the length and the target's offset, 64 bits each.
          ioctl(
            target,
            FICLONERANGE,
            ffi.ptr(BigInt64Array.of(BigInt(source), BigInt(at), BigInt(length), BigInt(at))),
          ) === 0,
        /** Commits btrfs's running transaction and waits for it; false on another file system. */
        commit(target: number) {
          const transaction = new BigUint64Array(1)
          return (
            ioctl(target, BTRFS_IOC_START_SYNC, ffi.ptr(transaction)) === 0 &&
            ioctl(target, BTRFS_IOC_WAIT_SYNC, ffi.ptr(transaction)) === 0
          )
        },
      }
    } catch {}
  }
  return undefined
}

/** Removes `file` from its end, a step at a time; cut off, it leaves a shorter file, which the next one goes on with. */
async function discard(file: string, rest: Rest) {
  const info = fs.statSync(file, { throwIfNoEntry: false })
  const left = info?.size ?? 0
  // A file with a second name is still in use under it: a switch that ended between linking the live database to its
  // `.replaced` name and renaming the new one over it leaves both. Only the name goes then.
  if (info?.nlink === 1 && left > steps.least) {
    const target = fs.openSync(file, "r+")
    try {
      const system = process.platform === "linux" ? await linux() : undefined
      await paced(left, "removal", {
        work: (at, length) => fs.ftruncateSync(target, left - at - length),
        flush: flusher(target, system),
        rest,
      })
    } finally {
      fs.closeSync(target)
    }
  }
  fs.rmSync(file, { force: true })
}
