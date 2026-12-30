export * as MediaArchive from "./archive.js"

import type { Worker } from "node:worker_threads"
import type { Reply, Request, Start } from "./archive-worker.js"

// openforge (spec pictures-files): a second folder for pictures' files, `media.archive_folder`, on a disk with more room
// that may be slow or away. Whoever keeps that disk moves files there, under the same names; openforge only reads them,
// and brings each back that it read, so that a chat somebody goes on with has its pictures at hand from then on. They are
// read on threads of their own (archive-worker.ts): a disk that doesn't answer would otherwise hold the pool every other
// file of the service is read in.

/** The picture is kept, but its disk doesn't answer now. */
export const AWAY = "away"

/** At most so many pictures are read at once. */
const THREADS = 4

/**
 * How long one read may take, how long a picture waits for its turn and its read together, and how long nothing is asked of
 * a disk that didn't answer in time.
 */
export const limits = { read: 10_000, wait: 30_000, rest: 30_000 }

/** Where its threads begin; a test puts one there whose disk doesn't answer. */
export const entry: { url: URL; data?: object } = { url: new URL("./archive-worker.js", import.meta.url) }

export type Use = {
  readonly folder: string
  /** Told why, each time its disk didn't answer and is left alone for a while, or couldn't give one picture. */
  readonly away?: (why: string) => void
}

type Found = Uint8Array | typeof AWAY | undefined
type Asked = { readonly hash: string; readonly answer: (found: Found) => void }
type Thread = {
  readonly worker: Worker
  asked?: Asked & { readonly timer: ReturnType<typeof setTimeout>; late: boolean }
}
type Archive = Use & { readonly threads: Set<Thread>; waiting: Asked[]; rests: number }

/** Without one, none is set; `AWAY` while the setting couldn't be read yet. */
const archives = new Map<string, Archive | typeof AWAY | undefined>()

/** Has `media`'s files read from another folder too when they aren't in `media`; from nowhere else without one. */
export function use(media: string, other: Use | undefined) {
  const before = archives.get(media)
  if (before && before !== AWAY && before.folder === other?.folder) return
  archives.set(media, other && { ...other, threads: new Set(), waiting: [], rests: 0 })
  if (!before || before === AWAY) return
  leave(before)
  for (const thread of before.threads) thread.worker.postMessage(null satisfies Request)
}

/**
 * `media`'s other folder can't be read from the config: it stays the one it was. Where none is known yet, a file that
 * isn't in `media` may lie in it, so that it is away rather than gone.
 */
export function unread(media: string) {
  if (!archives.has(media)) archives.set(media, AWAY)
}

/** The bytes of a picture that isn't in `media`: undefined when it isn't kept in its archive either, or there is none. */
export function read(media: string, hash: string): Promise<Found> {
  const archive = archives.get(media)
  if (!archive || archive === AWAY) return Promise.resolve(archive)
  const stuck = archive.threads.size === THREADS && [...archive.threads].every((one) => one.asked?.late)
  if (stuck || Date.now() < archive.rests) return Promise.resolve(AWAY)
  return new Promise((resolve) => {
    const timer = setTimeout(() => asked.answer(AWAY), limits.wait)
    const asked: Asked = {
      hash,
      answer: (found) => {
        clearTimeout(timer)
        archive.waiting = archive.waiting.filter((one) => one !== asked)
        resolve(found)
      },
    }
    archive.waiting.push(asked)
    next(media, archive)
  })
}

/** Nothing is asked of it for a while, and whoever waits goes on without his picture. */
function rest(archive: Archive, why: string) {
  archive.rests = Date.now() + limits.rest
  leave(archive)
  archive.away?.(why)
}

function leave(archive: Archive) {
  for (const one of archive.waiting) one.answer(AWAY)
}

function next(media: string, archive: Archive) {
  while (archive.waiting.length > 0) {
    const thread = [...archive.threads].find((one) => !one.asked)
    if (!thread) {
      if (archive.threads.size < THREADS) return void start(media, archive)
      return
    }
    const [asked, ...others] = archive.waiting
    archive.waiting = others
    // One that is over its time stays with its read, and is asked again only once that came back.
    const timer = setTimeout(() => {
      thread.asked!.late = true
      asked!.answer(AWAY)
      rest(archive, `no answer in ${limits.read} ms`)
    }, limits.read)
    thread.asked = { ...asked!, timer, late: false }
    thread.worker.postMessage({ hash: asked!.hash } satisfies Request)
  }
}

async function start(media: string, archive: Archive) {
  const { Worker } = await import("node:worker_threads")
  if (archive.threads.size >= THREADS) return
  const worker = new Worker(entry.url, {
    workerData: { ...entry.data, media, archive: archive.folder } satisfies Start,
  })
  const thread: Thread = { worker }
  archive.threads.add(thread)
  const done = (found: Found) => {
    const asked = thread.asked
    if (!asked) return
    thread.asked = undefined
    clearTimeout(asked.timer)
    asked.answer(found)
  }
  const gone = (why: string) => {
    if (!archive.threads.delete(thread) || archives.get(media) !== archive) return done(AWAY)
    done(AWAY)
    rest(archive, why)
  }
  worker.on("message", (reply: Reply) => {
    done("away" in reply ? AWAY : reply.found)
    if ("away" in reply && !reply.alone) return rest(archive, reply.away)
    if ("away" in reply) archive.away?.(reply.away)
    next(media, archive)
  })
  worker.on("error", (error) => gone(`its thread failed: ${error.message}`))
  worker.on("exit", (code) => gone(`its thread ended with code ${code}`))
  worker.unref()
  next(media, archive)
}
