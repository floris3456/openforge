export * as WorkerFiles from "./files.js"

import fs from "node:fs/promises"
import path from "node:path"

// The worker's file calls, as the local environment does them (`environment/local.ts`): raw node:fs, with lstat
// semantics for `stat`. Plain promises rather than Effect, so the daemon that runs them stays small.

export type FileType = "file" | "directory" | "symlink" | "other"
export interface FileInfo {
  readonly type: FileType
  readonly size: number
  readonly mtimeMs: number
}

/** What a call failed with, as the wire's `fs` reply says it. */
export type Failure =
  | { readonly kind: "not_found"; readonly message: string }
  | { readonly kind: "wrong_kind"; readonly message: string; readonly actual: FileType }
  | { readonly kind: "failed"; readonly message: string }

export class Refused extends Error {
  constructor(readonly failure: Failure) {
    super(failure.message)
  }
}

export const read = async (file: string, range?: { readonly offset: number; readonly length: number }) => {
  const info = await stat(file, true)
  if (info.type !== "file") throw wrong(info.type)
  if (range === undefined) return { info, bytes: new Uint8Array(await attempt(() => fs.readFile(file), true)) }
  if (range.length === 0) return { info, bytes: new Uint8Array(0) }
  const bytes = await attempt(async () => {
    const handle = await fs.open(file, "r")
    try {
      const buffer = new Uint8Array(range.length)
      const result = await handle.read(buffer, 0, range.length, range.offset)
      return buffer.subarray(0, result.bytesRead)
    } finally {
      await handle.close()
    }
  }, true)
  return { info, bytes }
}

export const list = async (directory: string) => {
  const info = await stat(directory, true)
  if (info.type !== "directory") throw wrong(info.type)
  const entries = await attempt(() => fs.readdir(directory, { withFileTypes: true }), true)
  return entries.map((entry) => ({ name: entry.name, type: fileType(entry) }))
}

export const write = (file: string, bytes: Uint8Array) =>
  attempt(async () => {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, bytes)
  })

export const append = (file: string, bytes: Uint8Array) => attempt(() => fs.appendFile(file, bytes))

export const remove = (file: string) => attempt(() => fs.rm(file, { recursive: true, force: true }))

export const mkdir = (directory: string) =>
  attempt(() => fs.mkdir(directory, { recursive: true }).then(() => undefined))

export const move = async (from: string, to: string) => {
  await stat(from, false)
  const destination = await stat(to, false).then(
    (info) => (info.type === "directory" ? path.join(to, path.basename(from)) : to),
    (error) => {
      if (error instanceof Refused && error.failure.kind === "not_found") return to
      throw error
    },
  )
  await attempt(() => fs.rename(from, destination))
}

export const stat = async (file: string, follow: boolean): Promise<FileInfo> => {
  const stats = await attempt(() => (follow ? fs.stat(file) : fs.lstat(file)), true)
  return { type: fileType(stats), size: stats.size, mtimeMs: stats.mtimeMs }
}

const fileType = (entry: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }): FileType => {
  if (entry.isFile()) return "file"
  if (entry.isDirectory()) return "directory"
  if (entry.isSymbolicLink()) return "symlink"
  return "other"
}

const wrong = (actual: FileType) => new Refused({ kind: "wrong_kind", message: "wrong kind", actual })

const attempt = <A>(run: () => Promise<A>, missing = false) =>
  run().catch((cause: unknown) => {
    if (missing && isMissing(cause)) throw new Refused({ kind: "not_found", message: "not found" })
    throw new Refused({ kind: "failed", message: cause instanceof Error ? cause.message : String(cause) })
  })

export const isMissing = (cause: unknown) =>
  typeof cause === "object" &&
  cause !== null &&
  "code" in cause &&
  (cause.code === "ENOENT" || cause.code === "ENOTDIR")
