export * as ShellFiles from "./files.js"

import { rm, stat } from "node:fs/promises"
import path from "node:path"

const BATCH = 256
// An output that alone takes the space of a hundred ordinary ones (4 KB, one block each for it and its exit file). The
// runner writes at most 8 MiB, so what fills the space are many large ones, not a single one.
const LARGE = 1024 ** 2

export type Options = {
  /** Files of commands still known, which stay whatever their age. */
  readonly keep: ReadonlySet<string>
  /** Milliseconds a command's files stay after the last change. */
  readonly retention: number
  /** Bytes on the disk that all other commands' files may take together. */
  readonly space: number
}

type Command = { readonly files: string[]; changed: number; bytes: number }

/**
 * Removes the files of commands past the retention. When the rest takes more than the space, the large outputs go first
 * and then the others, each time the oldest, until it fits. A command's files (its output, its exit and what a stopped
 * write left) go together. Returns what stays, without what is kept.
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
  const remove = (command: Command) =>
    Promise.all(command.files.map((file) => rm(file, { force: true }).catch(() => undefined)))
  const cutoff = Date.now() - options.retention
  const left: Command[] = []
  for (const command of commands.values()) {
    if (command.files.some((file) => options.keep.has(file))) continue
    if (command.changed < cutoff) await remove(command)
    else left.push(command)
  }
  left.sort((a, b) => Number(b.bytes >= LARGE) - Number(a.bytes >= LARGE) || a.changed - b.changed)
  let bytes = left.reduce((total, command) => total + command.bytes, 0)
  let gone = 0
  while (gone < left.length && bytes > options.space) {
    const command = left[gone++]!
    await remove(command)
    bytes -= command.bytes
  }
  return { commands: left.length - gone, bytes }
}
