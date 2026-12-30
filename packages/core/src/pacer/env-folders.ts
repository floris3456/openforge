export * as EnvFolders from "./env-folders.js"

import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync, type Stats } from "node:fs"
import { lstat, readdir, readFile, readlink, realpath, stat } from "node:fs/promises"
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
  /** The mark of what stands there itself, `link` when that is a link: where it leads isn't asked. */
  readonly own: (file: string) => Now<Mark | "link" | undefined>
  /** Where a link leads, as it says; undefined for anything else. */
  readonly link: (file: string) => Now<string | undefined>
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
/** As many links on a path as Linux follows: more is a circle. */
const MAX_LINKS = 40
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

const marked = (stats: Stats): Mark => ({ size: stats.size, mtime: stats.mtimeMs, ino: stats.ino })
const ownOf = (stats: Stats) => (stats.isSymbolicLink() ? ("link" as const) : marked(stats))

/** Holds up the thread that asks. */
export const held = {
  list: (folder: string): ReadonlyArray<Entry> => attempt(() => readdirSync(folder, { withFileTypes: true })) ?? [],
  mark: (file: string) => {
    const stats = attempt(() => statSync(file, { throwIfNoEntry: false }))
    return stats && marked(stats)
  },
  own: (file: string) => {
    const stats = attempt(() => lstatSync(file, { throwIfNoEntry: false }))
    return stats && ownOf(stats)
  },
  link: (file: string) => attempt(() => readlinkSync(file)),
  real: (file: string) => attempt(() => realpathSync(file)),
  text: (file: string) => attempt(() => readFileSync(file, "utf8")),
} satisfies Disk

/** Holds up one of Bun's threads for file calls. */
export const pooled: Disk = {
  list: (folder) => readdir(folder, { withFileTypes: true }).catch(() => []),
  mark: (file) => stat(file).then(marked, missing),
  own: (file) => lstat(file).then(ownOf, missing),
  link: (file) => readlink(file).catch(missing),
  real: (file) => realpath(file).catch(missing),
  text: (file) => readFile(file, "utf8").catch(missing),
}

/**
 * Whether `folder`, below `root`, lies behind a link or is one, asked from the top down: nothing behind a link is asked,
 * which may lead to a network mount. `known` keeps the answers.
 */
export async function behindLink(
  disk: Disk,
  root: string,
  folder: string,
  known: Map<string, boolean>,
): Promise<boolean> {
  if (folder.length <= root.length) return false
  const before = known.get(folder)
  if (before !== undefined) return before
  const behind = (await behindLink(disk, root, path.dirname(folder), known)) || (await disk.own(folder)) === "link"
  known.set(folder, behind)
  return behind
}

/**
 * Where a folder behind a link lies within `root`, by its own path there; undefined when the link leads out of it, which
 * isn't followed. Nothing on a network mount is asked.
 */
export async function placeOf(disk: Disk, root: string, folder: string) {
  const points = await (process.platform === "linux" ? linuxMounts() : macMounts())
  const start = path.parse(folder).root
  const steps = (file: string) => file.slice(start.length).split(path.sep).filter(Boolean)
  let [at, left, links] = [start, steps(folder), 0]
  while (left.length > 0) {
    const next = path.join(at, left.shift()!)
    if (points.some((point) => FSUtil.contains(point, next))) {
      at = path.join(next, ...left)
      break
    }
    const leads = await disk.link(next)
    if (leads === undefined) {
      at = next
      continue
    }
    if (++links > MAX_LINKS) return undefined
    left = [...steps(path.resolve(at, leads)), ...left]
    at = start
  }
  const home = (await disk.real(root)) ?? root
  return FSUtil.contains(home, at) ? path.join(root, path.relative(home, at)) : undefined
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

/**
 * Looks at what is known again: a folder is listed when it changed, a file read when it did; what is gone is left out. So
 * is what lies behind a link now, as a walk finds nothing there; where that leads to another place within `root`, the
 * folder there is looked at instead.
 */
export async function look(disk: Disk, root: string, seen: Seen): Promise<Found> {
  const folders = new Map<string, Mark>()
  const links = new Map<string, boolean>()
  const files = new Map<string, Mark | undefined>()
  for (const [file, before] of seen.files)
    if (!(await behindLink(disk, root, path.dirname(file), links))) files.set(file, before)
  for (const [known, before] of seen.folders) {
    const moved = await behindLink(disk, root, known, links)
    const folder = moved ? await placeOf(disk, root, known) : known
    if (folder === undefined || folders.has(folder)) continue
    const mark = await disk.mark(folder)
    if (!mark) continue
    folders.set(folder, mark)
    if (!moved && before && same(mark, before)) continue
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
  return { files: taken, folders: [...folders] }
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
