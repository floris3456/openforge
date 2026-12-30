export * as EnvFolders from "./env-folders.js"

import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import { readdir, readFile, realpath, stat } from "node:fs/promises"
import path from "path"
import { FSUtil } from "@opencode/util/fs-util"

// How a repository's .env files are found on the disk (`PacerEnv`): on a thread of its own (env-worker.ts), or here,
// one folder after the other, where no thread starts.
//
// Every folder of a repository is listed. All at once, in the threads Bun keeps for file calls, they kept those from
// everybody else: each chat's step and each folder's loading waited behind them, up to 202 s after a start on a
// workspace with a network mount (workspace task jcvhh2g2yveh).

/** What a look compares: a file's or a folder's size, modification time and inode. */
export interface Mark {
  readonly size: number
  readonly mtime: number
  readonly ino: number
}

export interface Entry {
  readonly name: string
  isDirectory(): boolean
  isFile(): boolean
  isSymbolicLink(): boolean
}

type Now<A> = A | Promise<A>

/** The disk as a walk asks it, one question after the other. What can't be read is empty or undefined. */
export interface Disk {
  readonly list: (folder: string) => Now<ReadonlyArray<Entry>>
  readonly mark: (file: string) => Now<Mark | undefined>
  readonly real: (file: string) => Now<string | undefined>
  readonly text: (file: string) => Now<string | undefined>
}

/** A .env file whose values are handed over; without its text when it is as it was seen. */
export interface File {
  readonly file: string
  readonly mark: Mark
  readonly text?: string
}

export interface Found {
  readonly files: ReadonlyArray<File>
  /** The folders to look at again, with what was seen of them before they were listed. */
  readonly folders: ReadonlyArray<readonly [folder: string, mark: Mark]>
}

/** A .env file larger than this is no configuration and is not read. */
export const MAX_FILE = 1024 * 1024
/** Folders the walk never enters. */
const SKIPPED = new Set([".git", "node_modules"])

/** Whether a file named `name` holds values CPP is handed: `.env` and `.env.<anything>`, not an example. */
export function valueFile(name: string) {
  return (
    (name === ".env" || (name.startsWith(".env.") && name.length > 5)) && !/\.(example|sample|template)$/.test(name)
  )
}

/** Whether `name` is a .env file's, its values handed over or not: a folder holding one is looked at. */
function envName(name: string) {
  return name === ".env" || name.startsWith(".env.")
}

export const same = (a: Mark, b: Mark) => a.size === b.size && a.mtime === b.mtime && a.ino === b.ino

const missing = () => undefined
const attempt = <A>(read: () => A) => {
  try {
    return read()
  } catch {
    return undefined
  }
}

/** A path's size, modification time and inode; undefined when it is gone or cannot be read. */
export const markOf = (file: string): Mark | undefined => {
  const stats = attempt(() => statSync(file, { throwIfNoEntry: false }))
  return stats && { size: stats.size, mtime: stats.mtimeMs, ino: stats.ino }
}

/** Holds up the thread that asks. */
export const held: Disk = {
  list: (folder) => attempt(() => readdirSync(folder, { withFileTypes: true })) ?? [],
  mark: markOf,
  real: (file) => attempt(() => realpathSync(file)),
  text: (file) => attempt(() => readFileSync(file, "utf8")),
}

/** Holds up one of Bun's threads for file calls. */
export const pooled: Disk = {
  list: (folder) => readdir(folder, { withFileTypes: true }).catch(() => []),
  mark: (file) => stat(file).then((stats) => ({ size: stats.size, mtime: stats.mtimeMs, ino: stats.ino }), missing),
  real: (file) => realpath(file).catch(missing),
  text: (file) => readFile(file, "utf8").catch(missing),
}

/** One .env file, when it lies within `root` (a link out of it is not followed). */
export async function take(disk: Disk, root: string, file: string, seen?: Mark): Promise<File | undefined> {
  const mark = await disk.mark(file)
  if (!mark) return undefined
  if (seen && same(mark, seen)) return { file, mark }
  if (mark.size > MAX_FILE) return undefined
  const [real, home] = [await disk.real(file), await disk.real(root)]
  if (real === undefined || !FSUtil.contains(home ?? root, real)) return undefined
  const text = await disk.text(file)
  return text === undefined ? undefined : { file, mark, text }
}

/**
 * The .env files under `from`, `root` or a folder below it, and the folders to look at again. Only those are marked,
 * which reads more of the disk. The folders of `without` are left to somebody else.
 */
export async function walk(
  disk: Disk,
  root: string,
  from = root,
  without: ReadonlySet<string> = new Set(),
): Promise<Found> {
  const files: File[] = []
  const folders: Array<readonly [string, Mark]> = []
  const left = [from]
  while (left.length > 0) {
    const folder = left.pop()!
    const first = await disk.list(folder)
    const looked = folder === root || first.some((entry) => entry.name === ".git" || envName(entry.name))
    const mark = looked ? await disk.mark(folder) : undefined
    if (mark) folders.push([folder, mark])
    // Listed again after its mark: a file made between the first list and the mark would never show as a change.
    for (const entry of mark ? await disk.list(folder) : first) {
      if (SKIPPED.has(entry.name)) continue
      const file = path.join(folder, entry.name)
      if (entry.isDirectory()) {
        if (!without.has(file)) left.push(file)
      } else if ((entry.isFile() || entry.isSymbolicLink()) && valueFile(entry.name)) {
        const taken = await take(disk, root, file)
        if (taken) files.push(taken)
      }
    }
  }
  return { files, folders }
}

/** What an earlier look or walk found: undefined marks for a folder only known by name. */
export interface Seen {
  readonly files: ReadonlyArray<readonly [file: string, mark: Mark]>
  readonly folders: ReadonlyArray<readonly [folder: string, mark: Mark | undefined]>
}

/** Looks at what is known again: a folder is listed when it changed, a file read when it did; what is gone is left out. */
export async function look(disk: Disk, root: string, seen: Seen): Promise<Found> {
  const folders: Array<readonly [string, Mark]> = []
  const files = new Map<string, Mark | undefined>(seen.files)
  for (const [folder, before] of seen.folders) {
    const mark = await disk.mark(folder)
    if (!mark) continue
    folders.push([folder, mark])
    if (before && same(mark, before)) continue
    for (const entry of await disk.list(folder)) {
      const file = path.join(folder, entry.name)
      if (valueFile(entry.name) && !files.has(file)) files.set(file, undefined)
    }
  }
  const taken: File[] = []
  for (const [file, before] of files) {
    const found = await take(disk, root, file, before)
    if (found) taken.push(found)
  }
  return { files: taken, folders }
}

export type Ask =
  | { readonly _tag: "Look"; readonly seen: Seen }
  | { readonly _tag: "Walk"; readonly from: string; readonly without: ReadonlyArray<string> }

export const answer = (disk: Disk, root: string, ask: Ask) =>
  ask._tag === "Look" ? look(disk, root, ask.seen) : walk(disk, root, ask.from, new Set(ask.without))

/** File systems whose answers come over a network, or from a program: they can take long, or never come. */
const DISTANT =
  /^(?:fuse(?:\..*)?|macfuse|osxfuse|nfs\d*|cifs|smb\d*|smbfs|9p|afs|afpfs|ceph|glusterfs|lustre|davfs|webdav|virtiofs)$/

/** Where Linux lists this process' mounts; a test names a list of its own. */
export const mounts = { file: "/proc/self/mountinfo" }

/** The mounts of such file systems, as Linux's /proc/self/mountinfo lists them. */
export function distantIn(mountinfo: string) {
  return mountinfo.split("\n").flatMap((line) => {
    const [before, after] = line.split(" - ")
    const point = before?.split(" ")[4]
    if (!point || !DISTANT.test(after?.split(" ")[0] ?? "")) return []
    return [point.replace(/\\([0-7]{3})/g, (_, code: string) => String.fromCharCode(Number.parseInt(code, 8)))]
  })
}

/** The same out of what macOS' `mount` prints: `//me@host/share on /Volumes/share (smbfs, nodev)`. */
export function distantOut(mounts: string) {
  return mounts.split("\n").flatMap((line) => {
    const [, point, type] = /^.* on (\/.*) \(([^,)]+)/.exec(line) ?? []
    return point && type && DISTANT.test(type) ? [point] : []
  })
}

/** The network mounts below `root`, whose real path is `real`; `before` where asking again would start a program. */
export async function mountsBelow(root: string, real: string, before?: ReadonlyArray<string>) {
  const points = await (process.platform === "linux" ? linuxMounts() : (before ?? macMounts()))
  if (points === before) return before!
  return points.flatMap((point) =>
    point !== real && FSUtil.contains(real, point) ? [path.join(root, path.relative(real, point))] : [],
  )
}

const mounted: { text?: string; points: ReadonlyArray<string> } = { points: [] }

/** The kernel answers this one itself, whatever the mounts do. */
function linuxMounts() {
  try {
    const text = readFileSync(mounts.file, "utf8")
    if (text !== mounted.text) Object.assign(mounted, { text, points: distantIn(text) })
  } catch {}
  return mounted.points
}

async function macMounts() {
  if (process.platform !== "darwin") return []
  const { execFile } = await import("node:child_process")
  return new Promise<ReadonlyArray<string>>((resolve) =>
    execFile("/sbin/mount", (_, text) => resolve(distantOut(text ?? ""))),
  )
}
