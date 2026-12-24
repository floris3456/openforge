export * as ShellFiles from "./files.js"

import { rm, stat } from "node:fs/promises"
import path from "node:path"

const BATCH = 256

export type Options = {
  /** Files of commands still known, which stay whatever their age. */
  readonly keep: ReadonlySet<string>
  /** Milliseconds a command's files stay after the last change. */
  readonly retention: number
  /** Bytes on the disk that all commands' files may take together. */
  readonly space: number
}

type Command = { readonly files: string[]; changed: number; bytes: number }

/**
 * Removes the files of commands past the retention, then those of the oldest until all of them fit in the space. A
 * command's files (its output, its exit and what a stopped write left) go together. Returns what stays.
 */
export async function clean(files: ReadonlyArray<string>, options: Options) {
  const commands = new Map<string, Command>()
  // In batches, so the event loop stays free with tens of thousands of files.
  for (let at = 0; at < files.length; at += BATCH) {
    const batch = files.slice(at, at + BATCH)
    const infos = await Promise.all(batch.map((file) => stat(file).catch(() => undefined)))
    infos.forEach((info, index) => {
      if (!info) return
      const file = batch[index]!
      const key = path.join(path.dirname(file), path.basename(file).split(".", 1)[0]!)
      const command = commands.get(key) ?? { files: [], changed: 0, bytes: 0 }
      commands.set(key, command)
      command.files.push(file)
      command.changed = Math.max(command.changed, info.mtimeMs)
      // What a small file takes is its block, not its length. Windows tells no blocks.
      command.bytes += info.blocks ? info.blocks * 512 : info.size
    })
  }
  const cutoff = Date.now() - options.retention
  const oldest = [...commands.values()].sort((a, b) => a.changed - b.changed)
  const left = { commands: oldest.length, bytes: oldest.reduce((total, command) => total + command.bytes, 0) }
  for (const command of oldest) {
    if (command.changed >= cutoff && left.bytes <= options.space) break
    if (command.files.some((file) => options.keep.has(file))) continue
    await Promise.all(command.files.map((file) => rm(file, { force: true }).catch(() => undefined)))
    left.commands--
    left.bytes -= command.bytes
  }
  return left
}
