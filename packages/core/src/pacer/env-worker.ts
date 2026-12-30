import { parentPort, workerData } from "node:worker_threads"
import { EnvFolders } from "./env-folders.js"

// Looks for a repository's .env files on a thread of its own (`EnvThread`), one folder after the other: a disk that is
// slow, or a mount that never answers, holds up this thread alone. It answers one request after the other.

export type Start = { readonly root: string }
export type Request = { readonly id: number; readonly ask: EnvFolders.Ask } | null
export type Reply = { readonly id: number; readonly found: EnvFolders.Found }

const port = parentPort
if (port) {
  const { root } = workerData as Start
  const state = { last: Promise.resolve() }
  port.on("message", (request: Request) => {
    if (!request) return port.close()
    state.last = state.last.then(async () =>
      port.postMessage({
        id: request.id,
        found: await EnvFolders.answer(EnvFolders.held, root, request.ask),
      } satisfies Reply),
    )
  })
}
