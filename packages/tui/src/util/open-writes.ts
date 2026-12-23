// openforge (workspace task rs8ygya3dc9h): the writes to this computer's files that this process has begun and not ended.
// Whoever ends the process waits for them first: one cut off in the middle loses its change and leaves its lock behind.

const open = new Set<Promise<unknown>>()

/** How long, in milliseconds, a window that closes waits for its open writes, so that a lock someone else holds can't keep it. */
export const CLOSE_LIMIT = 1_000

/** Counts `write` as open until it ends, and gives it back. */
export function track<T>(write: Promise<T>) {
  open.add(write)
  const ended = () => void open.delete(write)
  write.then(ended, ended)
  return write
}

/** Waits for every open write, and for those they start, at most `limit` milliseconds. Returns how many are still open. */
export async function settle(limit = CLOSE_LIMIT) {
  if (open.size === 0) return 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let over = false
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      over = true
      resolve()
    }, limit)
  })
  while (open.size > 0 && !over) await Promise.race([Promise.allSettled(open), deadline])
  clearTimeout(timer)
  return open.size
}

export * as OpenWrites from "./open-writes"
