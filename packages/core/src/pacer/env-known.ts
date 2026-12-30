export * as EnvKnown from "./env-known.js"

import { randomUUID } from "node:crypto"
import { readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "path"
import { Global } from "@opencode/util/global"
import { isRecord } from "@opencode/util/record"

// Which folders of each repository are looked at for .env files, kept over a restart, so that a start looks at those
// first and walks the rest behind the chats (`PacerEnv`). Paths only, never a value or a digest of one, in a file only
// the owner of the process reads.

export interface Known {
  readonly folders: ReadonlyArray<string>
  /** Those of them that held a .env file with values: behind a network mount too, a request needs those. */
  readonly holding: ReadonlyArray<string>
}

/** How many repositories are kept, those used last: as many as a service has at hand (`PacerEnv`). */
export const MOST = 64

export const file = () => path.join(Global.Path.state, "env-folders.json")

const paths = (value: unknown): value is ReadonlyArray<string> =>
  Array.isArray(value) && value.every((folder) => typeof folder === "string")

async function all(): Promise<Map<string, Known>> {
  const text = await readFile(file(), "utf8").catch(() => "{}")
  try {
    const kept: unknown = JSON.parse(text)
    return new Map(
      Object.entries(isRecord(kept) ? kept : {}).flatMap(([root, known]) =>
        isRecord(known) && paths(known.folders) && paths(known.holding)
          ? [[root, { folders: known.folders, holding: known.holding }] as const]
          : [],
      ),
    )
  } catch {
    return new Map()
  }
}

/** What is known of the repository at `root`; undefined when it was never walked to its end. */
export const of = async (root: string) => (await all()).get(root)

const state = { last: Promise.resolve() }

/**
 * Keeps what is known of `root` for the next start; one that fails leaves what was kept before. `used`: the repositories
 * in use, the latest last, which stay before any other.
 */
export const keep = (root: string, known: Known, used: ReadonlyArray<string> = []) =>
  (state.last = state.last.then(async () => {
    const kept = await all()
    kept.set(root, known)
    for (const one of [...used, root]) {
      const again = kept.get(one)
      if (again && kept.delete(one)) kept.set(one, again)
    }
    const part = `${file()}.${randomUUID()}`
    await writeFile(part, JSON.stringify(Object.fromEntries([...kept].slice(-MOST))), { mode: 0o600 })
      .then(() => rename(part, file()))
      .catch(() => rm(part, { force: true }).catch(() => {}))
  }))
