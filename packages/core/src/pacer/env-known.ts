export * as EnvKnown from "./env-known.js"

import { randomUUID } from "node:crypto"
import { readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "path"
import { Global } from "@opencode/util/global"
import { isRecord } from "@opencode/util/record"

// Which folders of each repository are looked at for .env files, kept over a restart, so that a start looks at those
// first and walks the rest behind the chats (`PacerEnv`). Paths only, never a value or a digest of one, in a file only
// the owner of the process reads.

export const file = () => path.join(Global.Path.state, "env-folders.json")

async function all(): Promise<Record<string, ReadonlyArray<string>>> {
  const text = await readFile(file(), "utf8").catch(() => undefined)
  if (text === undefined) return {}
  try {
    const kept: unknown = JSON.parse(text)
    if (!isRecord(kept)) return {}
    return Object.fromEntries(
      Object.entries(kept).flatMap(([root, folders]) =>
        Array.isArray(folders) && folders.every((folder) => typeof folder === "string") ? [[root, folders]] : [],
      ),
    )
  } catch {
    return {}
  }
}

/** The folders known of the repository at `root`; undefined when it was never walked to its end. */
export const of = async (root: string) => {
  const kept = await all()
  return Object.hasOwn(kept, root) ? kept[root] : undefined
}

const state = { last: Promise.resolve() }

/** Keeps `folders` for the next start. One that fails leaves the ones kept before. */
export const keep = (root: string, folders: ReadonlyArray<string>) =>
  (state.last = state.last.then(async () => {
    const part = `${file()}.${randomUUID()}`
    await writeFile(part, JSON.stringify({ ...(await all()), [root]: folders }), { mode: 0o600 })
      .then(() => rename(part, file()))
      .catch(() => rm(part, { force: true }).catch(() => {}))
  }))
