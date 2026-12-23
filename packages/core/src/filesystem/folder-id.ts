export * as FolderID from "./folder-id.js"

import { type BigIntStats, statSync } from "node:fs"

// Plain Node: the daemon a machine runs reads it too (machine/worker/serve.ts).

/** Which folder stands at `directory` now; undefined when none does. */
export const at = (directory: string) => {
  const info = statSync(directory, { bigint: true, throwIfNoEntry: false })
  return info && of(info)
}

/** A folder by its number. */
export const of = (info: Pick<BigIntStats, "dev" | "ino" | "birthtimeNs">) => `${info.dev}:${info.ino}`
