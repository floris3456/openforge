export * as MediaArchive from "./archive.js"

import type { ChildProcess } from "node:child_process"
import path from "node:path"

// openforge (spec pictures-files): a second folder for pictures' files, `media.archive_folder`, on a disk with more room
// that may be slow or away. Whoever keeps that disk moves files there, under the same names; openforge only reads them,
// and brings each back that it read (`MediaFiles.read`), so that a chat somebody goes on with has its pictures at hand from
// then on. They are read in processes of their own: a disk that doesn't answer would otherwise hold the pool every other
// file of the service is read in, and no thread will do, as the kernel ends no process while one of its threads waits for
// an answer of a network mount: the service couldn't end, and the next one not take its port.

/** The picture is kept, but its disk doesn't answer now. */
export const AWAY = "away"

/** At most so many pictures are read at once. */
const READERS = 4

/**
 * How long one read may take, how long a picture waits for its turn and its read together, and how long nothing is asked of
 * a disk that didn't answer in time.
 */
export const limits = { read: 10_000, wait: 30_000, rest: 30_000 }

type Request = { readonly file: string; readonly hash: string } | { readonly end: true }
/** `alone`: the disk is there, and this picture alone can't be read from it. */
type Reply = { readonly found: Uint8Array | undefined } | { readonly away: string; readonly alone: boolean }

/**
 * What a reader runs, given the folder: one picture after the other, until it is told to end or the service is gone. As
 * text, since the executable starts it as plain Bun, which finds no module of ours. A test puts a disk before it that
 * doesn't answer.
 */
export const program = {
  text: `
const fs = require("node:fs")
const { createHash } = require("node:crypto")
const folder = process.argv.at(-1)
process.on("disconnect", () => process.exit())
process.on("message", (request) => {
  if (request.end) return process.disconnect()
  process.send(read(request))
})
function read({ file, hash }) {
  try {
    const bytes = fs.readFileSync(file)
    return { found: createHash("sha256").update(bytes).digest("hex") === hash ? bytes : undefined }
  } catch (error) {
    // Without its folder the disk isn't there.
    const alone = fs.existsSync(folder)
    return error.code === "ENOENT" && alone ? { found: undefined } : { away: error.message, alone }
  }
}
`,
}

export type Use = {
  readonly folder: string
  /** Told why, each time its disk didn't answer and is left alone for a while, or couldn't give one picture. */
  readonly away?: (why: string) => void
}

type Found = Uint8Array | typeof AWAY | undefined
type Asked = { readonly file: string; readonly hash: string; readonly answer: (found: Found) => void }
type Reader = {
  readonly process: ChildProcess
  asked?: Asked & { readonly timer: ReturnType<typeof setTimeout>; late: boolean }
}
type Archive = Use & { readonly readers: Set<Reader>; waiting: Asked[]; rests: number }

/** Without one, none is set; `AWAY` while the setting couldn't be read yet. */
const archives = new Map<string, Archive | typeof AWAY | undefined>()

/** Has `media`'s files read from another folder too when they aren't in `media`; from nowhere else without one. */
export function use(media: string, other: Use | undefined) {
  const before = archives.get(media)
  if (before && before !== AWAY && before.folder === other?.folder) return
  archives.set(media, other && { ...other, readers: new Set(), waiting: [], rests: 0 })
  if (!before || before === AWAY) return
  leave(before)
  for (const reader of before.readers) reader.process.send({ end: true } satisfies Request)
}

/**
 * `media`'s other folder can't be read from the config: it stays the one it was. Where none is known yet, a file that
 * isn't in `media` may lie in it, so that it is away rather than gone.
 */
export function unread(media: string) {
  if (!archives.has(media)) archives.set(media, AWAY)
}

/**
 * The bytes of a picture that isn't in `media`, at `file` of its archive: undefined when it isn't kept there either, or
 * there is none.
 */
export function read(media: string, file: string, hash: string): Promise<Found> {
  const archive = archives.get(media)
  if (!archive || archive === AWAY) return Promise.resolve(archive)
  const stuck = archive.readers.size === READERS && [...archive.readers].every((one) => one.asked?.late)
  if (stuck || Date.now() < archive.rests) return Promise.resolve(AWAY)
  return new Promise((resolve) => {
    const timer = setTimeout(() => asked.answer(AWAY), limits.wait)
    const asked: Asked = {
      file: path.join(archive.folder, file),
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
    const reader = [...archive.readers].find((one) => !one.asked)
    if (!reader) {
      if (archive.readers.size < READERS) return void start(media, archive)
      return
    }
    const [asked, ...others] = archive.waiting
    archive.waiting = others
    // One that is over its time stays with its read, and is asked again only once that came back.
    const timer = setTimeout(() => {
      reader.asked!.late = true
      asked!.answer(AWAY)
      rest(archive, `no answer in ${limits.read} ms`)
    }, limits.read)
    reader.asked = { ...asked!, timer, late: false }
    reader.process.send({ file: asked!.file, hash: asked!.hash } satisfies Request)
  }
}

async function start(media: string, archive: Archive) {
  const { spawn } = await import("node:child_process")
  if (archives.get(media) !== archive || archive.readers.size >= READERS) return
  const child = spawn(process.execPath, ["-e", program.text, archive.folder], {
    // Away from the settings Bun reads in the folder it starts in.
    cwd: path.dirname(process.execPath),
    env: { ...process.env, BUN_BE_BUN: "1" },
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    serialization: "advanced",
    windowsHide: true,
  })
  const reader: Reader = { process: child }
  archive.readers.add(reader)
  const done = (found: Found) => {
    const asked = reader.asked
    if (!asked) return
    reader.asked = undefined
    clearTimeout(asked.timer)
    asked.answer(found)
  }
  const gone = (why: string) => {
    if (!archive.readers.delete(reader) || archives.get(media) !== archive) return done(AWAY)
    done(AWAY)
    rest(archive, why)
  }
  child.on("message", (message) => {
    const reply = message as Reply
    done("away" in reply ? AWAY : reply.found)
    if ("away" in reply && !reply.alone) return rest(archive, reply.away)
    if ("away" in reply) archive.away?.(reply.away)
    next(media, archive)
  })
  child.on("error", (error) => gone(`its reader failed: ${error.message}`))
  child.on("exit", (code) => gone(`its reader ended with code ${code}`))
  child.unref()
  child.channel?.unref?.()
  next(media, archive)
}
