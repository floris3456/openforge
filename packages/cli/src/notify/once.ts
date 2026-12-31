export * as Once from "./once"

import { createHash } from "node:crypto"
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"

/** How long it is known that something was told: as long as a service knows an occurrence by its key. */
export const KEPT_MS = 10 * 60_000

/** Among the players of this computer, which share `folder`: whether this one is the first to tell `part` of `key`. */
export function shared(folder: string, keptMs = KEPT_MS) {
  return (key: string, part: string) => {
    try {
      mkdirSync(folder, { recursive: true })
      for (const name of readdirSync(folder)) {
        const file = path.join(folder, name)
        const made = statSync(file, { throwIfNoEntry: false })?.mtimeMs
        if (made !== undefined && Date.now() - made >= keptMs) rmSync(file, { force: true })
      }
      writeFileSync(path.join(folder, createHash("sha256").update(`${part} ${key}`).digest("hex").slice(0, 32)), "", {
        flag: "wx",
      })
      return true
    } catch (error) {
      // A folder that can't be written: told twice is better than not at all.
      return !(error instanceof Error && "code" in error && error.code === "EEXIST")
    }
  }
}
