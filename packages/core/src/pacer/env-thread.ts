export * as EnvThread from "./env-thread.js"

import type { Worker } from "node:worker_threads"
import { EnvFolders } from "./env-folders.js"
import type { Reply, Request, Start } from "./env-worker.js"

// The service's side of env-worker.ts.

/** Where the thread begins; a test puts one there whose disk doesn't answer, with what that one needs. */
export const entry: { url: URL; data?: object } = { url: new URL("./env-worker.js", import.meta.url) }

export interface Thread {
  /**
   * What is found, asked one after the other; where the thread doesn't start or ends early, here, one folder after the
   * other. `awaited`: a process with nothing else to do stays for the answer.
   */
  readonly ask: (ask: EnvFolders.Ask, awaited?: boolean) => Promise<EnvFolders.Found>
  /** Ends it after what it was asked. One held up by its disk is left behind, and keeps no process from ending. */
  readonly end: () => void
}

export function open(root: string): Thread {
  const asked = new Map<number, { readonly answer: (found: EnvFolders.Found | undefined) => void }>()
  const state: { number: number; awaited: number; gone: boolean } = { number: 0, awaited: 0, gone: false }
  const started = import("node:worker_threads").then(
    ({ Worker }) => {
      const worker = new Worker(entry.url, { workerData: { ...entry.data, root } satisfies Start })
      const gone = () => {
        state.gone = true
        for (const one of asked.values()) one.answer(undefined)
        asked.clear()
      }
      worker.on("message", (reply: Reply) => {
        asked.get(reply.id)?.answer(reply.found)
        asked.delete(reply.id)
      })
      worker.on("error", gone)
      worker.on("exit", gone)
      worker.unref()
      return worker
    },
    () => undefined,
  )
  const send = (worker: Worker, ask: EnvFolders.Ask) =>
    new Promise<EnvFolders.Found | undefined>((answer) => {
      const id = state.number++
      asked.set(id, { answer })
      worker.postMessage({ id, ask } satisfies Request)
    })
  return {
    ask: async (ask, awaited = false) => {
      const worker = await started.catch(() => undefined)
      if (awaited && state.awaited++ === 0) worker?.ref()
      const found = worker && !state.gone ? await send(worker, ask) : undefined
      if (awaited && --state.awaited === 0) worker?.unref()
      return found ?? EnvFolders.answer(EnvFolders.pooled, root, ask)
    },
    end: () => void started.then((worker) => worker?.postMessage(null satisfies Request)).catch(() => {}),
  }
}
