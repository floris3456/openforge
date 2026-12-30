export * as FolderTimes from "./folder-times.js"

import { StatementWaits } from "./database/statement-waits.js"
import { PromptTimes } from "./session/prompt-times.js"

// openforge (workspace task jcvhh2g2yveh): each folder whose loading took long, for the service's record: whoever asked
// for something there waited for it.

export interface Times {
  readonly folder: string
  /** In milliseconds. */
  readonly took: number
  /** The longest statement on the service's database meanwhile. */
  readonly statement?: StatementWaits.Statement
}

const listener: { hear?: (times: Times) => void } = {}

/** Has `hear` told of each; what it gives back ends that. */
export const listen = (hear: (times: Times) => void) => {
  listener.hear = hear
  return () => {
    if (listener.hear === hear) listener.hear = undefined
  }
}

/** A folder is loaded, `took` ms after it began. */
export const loaded = (folder: string, took: number) => {
  if (!listener.hear || took < PromptTimes.LONG_MS) return
  const statement = StatementWaits.longestSince(Date.now() - took)
  listener.hear({ folder, took, ...(statement ? { statement } : {}) })
}
