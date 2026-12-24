export * as CommandPath from "./command-path.js"

import fs from "node:fs"
import path from "node:path"
import type { Entry } from "@opencode/schema/config"

// openforge (the workspace's spec `docs/specs/command-path.md`): the folders of a project that `command_path` names come
// first on the PATH of its agents' commands. Which copy of a folder counts is worked out where the command runs, by this
// service or by a machine's worker: that of the checkout it runs in when that is one of the project's, else the project's.

/** What the config names. */
export interface Named {
  /** The folder the config is for, which `folders` are relative to. */
  readonly base: string
  readonly folders: ReadonlyArray<string>
  /** Those left out: only a folder inside the project, by its path, that can stand on a PATH counts. */
  readonly refused: ReadonlyArray<string>
}

/** Which folders one command gets, where it runs. */
export interface Asked {
  /** The folder the config is for, on the command's computer; none when only a checkout there can have them. */
  readonly base?: string
  /** Where in a checkout that folder is, when `base` doesn't tell. */
  readonly within?: string
  readonly folders: ReadonlyArray<string>
}

/** What the nearest config that has the setting names; undefined when none does, or names nothing. */
export const named = (
  entries: ReadonlyArray<Entry>,
  location: { readonly directory: string; readonly project: { readonly directory: string } },
): Named | undefined => {
  const found = entries.findLast((entry) => entry.type === "document" && entry.info.command_path !== undefined)
  if (found?.type !== "document" || !found.info.command_path?.length) return undefined
  const all = found.info.command_path
  return {
    base: folderOf(found.path, location),
    folders: all.filter(allowed).map((folder) => path.normalize(folder).replace(/[\\/]+$/, "")),
    refused: all.filter((folder) => !allowed(folder)),
  }
}

/** The folder a config file is for, or the project when it isn't above the chat's folder, as the global one. */
const folderOf = (
  file: string | undefined,
  location: { readonly directory: string; readonly project: { readonly directory: string } },
) => {
  if (file === undefined) return location.project.directory
  const own = path.dirname(file)
  const folder = path.basename(own) === ".opencode" ? path.dirname(own) : own
  return inside(folder, location.directory) ? folder : location.project.directory
}

const inside = (folder: string, item: string) => {
  const relative = path.relative(folder, item)
  return !leaves(relative) && !path.isAbsolute(relative)
}

const leaves = (relative: string) => relative === ".." || relative.startsWith(`..${path.sep}`)

const allowed = (folder: string) =>
  folder !== "" && !path.isAbsolute(folder) && !folder.includes(path.delimiter) && !leaves(path.normalize(folder))

/** Where `base` is in its checkout: what another checkout of the project is asked for. */
export const within = (base: string) => {
  const found = checkout(base)
  return found ? path.relative(found.root, real(base)) : ""
}

/** The folders that are there for a command that starts in `cwd`, in the order named. */
export const resolve = (input: Asked & { readonly cwd: string }) => {
  const own = checkout(input.cwd)
  const project = input.base === undefined ? undefined : checkout(input.base)
  const copy =
    own && (input.base === undefined || (own.store === project?.store && own.root !== project.root))
      ? path.join(own.root, input.within ?? within(input.base!))
      : undefined
  const bases = [copy, input.base].filter((folder) => folder !== undefined)
  return input.folders.flatMap((folder) => bases.map((base) => path.join(base, folder)).find(isFolder) ?? [])
}

/** `env` with `folders` first on its PATH; as it is without any, or without a PATH. */
export const first = <Value extends string | undefined>(
  env: Record<string, Value>,
  folders: ReadonlyArray<string>,
): Record<string, Value | string> => {
  // Windows names it Path, and tells no case apart.
  const name =
    process.platform === "win32" ? (Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH") : "PATH"
  if (folders.length === 0 || !env[name]) return env
  return { ...env, [name]: [...folders, env[name]].join(path.delimiter) }
}

/** The git checkout `folder` is in: its top folder, and the repository's store, which its worktrees share. */
const checkout = (folder: string) => {
  let root = real(folder)
  while (true) {
    const git = path.join(root, ".git")
    const found = fs.statSync(git, { throwIfNoEntry: false })
    if (found?.isDirectory()) return { root, store: real(git) }
    if (found?.isFile()) return { root, store: storeOf(git) }
    const parent = path.dirname(root)
    if (parent === root) return undefined
    root = parent
  }
}

/** The store a worktree's `.git` file leads to; the file itself when it can't be read, so it is no other's. */
const storeOf = (file: string) => {
  try {
    const target = /^gitdir: (.+)$/m.exec(fs.readFileSync(file, "utf8"))?.[1]?.trim()
    if (!target) return file
    const own = path.resolve(path.dirname(file), target)
    const common = path.join(own, "commondir")
    return real(fs.existsSync(common) ? path.resolve(own, fs.readFileSync(common, "utf8").trim()) : own)
  } catch {
    return file
  }
}

const real = (item: string) => {
  try {
    return fs.realpathSync(item)
  } catch {
    return path.resolve(item)
  }
}

const isFolder = (item: string) => fs.statSync(item, { throwIfNoEntry: false })?.isDirectory() === true
