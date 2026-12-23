export * as FolderID from "./folder-id.js"

import { type BigIntStats, statSync } from "node:fs"

// Plain Node: the daemon a machine runs reads it too (machine/worker/serve.ts).

/** Which folder stands at `directory` now; undefined when none does. */
export const at = (directory: string) => {
  const info = statSync(directory, { bigint: true, throwIfNoEntry: false })
  return info && of(info)
}

/**
 * A folder by its number, and on Linux by its creation time too: some file systems there, ext4 among them, give a new
 * folder the number of the one just deleted. Elsewhere the number alone tells: on a Mac an old date set on a folder moves
 * its creation time back with it. The time is 0 where the file system keeps none; without `statx` (Linux before 4.11)
 * Bun and Node give that of the last change instead, and a changed folder then counts as another: watched anew.
 */
export const of = (
  info: Pick<BigIntStats, "dev" | "ino" | "birthtimeNs">,
  platform: NodeJS.Platform = process.platform,
) => (platform === "linux" ? `${info.dev}:${info.ino}:${info.birthtimeNs}` : `${info.dev}:${info.ino}`)
