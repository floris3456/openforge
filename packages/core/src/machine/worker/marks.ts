export * as WorkerMarks from "./marks.js"

import { createHash } from "node:crypto"
import { type BigIntStats } from "node:fs"
import { lstat, readdir } from "node:fs/promises"
import path from "node:path"
import { FolderID } from "../../filesystem/folder-id.js"
import type { ToWorkerExtension } from "../extension.js"

/** Entries one mark covers at most: a bigger folder gets none, and its reader looks again after every lost link. */
export const LIMIT = 20_000

type Watch = Pick<Extract<ToWorkerExtension, { type: "watch" }>, "target" | "kind" | "names" | "ignore">

/**
 * A mark of what a watch covers as it stands now, from names, inodes, sizes and times, never contents: two that are the
 * same say nothing changed in between. Undefined when its folder isn't there or holds more than `LIMIT`.
 */
export const take = (watch: Watch): Promise<string | undefined> => {
  // One at a time: a link that comes back asks for every watch's at once.
  const result = taking.then(() => read(watch))
  taking = result.catch(() => undefined)
  return result
}

let taking: Promise<unknown> = Promise.resolve()

const read = async (watch: Watch) => {
  const folder = watch.kind === "file" ? path.dirname(watch.target) : watch.target
  const root = await stat(folder)
  if (!root) return undefined
  const lines = [FolderID.of(root)]
  if (watch.kind !== "directory") {
    const files = watch.kind === "file" ? [watch.target] : watch.names.map((name) => path.join(folder, name))
    lines.push(...(await Promise.all(files.map(async (file) => line(file, await stat(file))))))
    return digest(lines)
  }
  const skipped = await skips(watch)
  const folders = [folder]
  for (let next = folders.pop(); next !== undefined; next = folders.pop()) {
    const parent = next
    const names = (await readdir(parent).catch(() => [])).toSorted()
    if (lines.length + names.length > LIMIT) return undefined
    const files = names.map((name) => path.join(parent, name)).filter((file) => !skipped(path.relative(folder, file)))
    const found = await Promise.all(files.map(stat))
    for (const [index, file] of files.entries()) {
      lines.push(line(file, found[index]))
      if (found[index]?.isDirectory()) folders.push(file)
    }
  }
  return digest(lines)
}

const stat = (file: string) => lstat(file, { bigint: true }).catch(() => undefined)

// A folder counts by its name and which one it is alone: its times also move with what is ignored in it.
const line = (file: string, info: BigIntStats | undefined) => {
  if (!info) return `${file}\0-`
  if (info.isDirectory()) return `${file}\0${FolderID.of(info)}`
  return `${file}\0${info.ino} ${info.size} ${info.mtimeNs} ${info.ctimeNs}`
}

const digest = (lines: ReadonlyArray<string>) =>
  createHash("sha256").update(lines.join("\n")).digest("base64url").slice(0, 22)

/** What the watch ignores, as Parcel reads it: a glob on the path below the target, else that path and all below it. */
const skips = async (watch: Watch): Promise<(relative: string) => boolean> => {
  if (watch.ignore.length === 0) return () => false
  const { Glob } = await import("@opencode/util/glob")
  const globs = watch.ignore.filter((entry) => GLOB.test(entry)).map((entry) => Glob.matcher(entry, { dot: true }))
  const paths = new Set(
    watch.ignore
      .filter((entry) => !GLOB.test(entry))
      .map((entry) => path.relative(watch.target, path.resolve(watch.target, entry))),
  )
  // A folder whose every entry a glob ignores is not looked into.
  return (relative) =>
    paths.has(relative) || globs.some((ignored) => ignored(relative) || ignored(path.join(relative, "x")))
}

const GLOB = /[*?[\]{}()!]/
