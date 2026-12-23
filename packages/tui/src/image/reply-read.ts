import { fallbackLine } from "./chat"
import { missingLine, pictureName, type MissingReason, type ReplyPicture } from "./reply"

// openforge (task hn2qhg4f38ze): reading a reply's local picture through the server, shared by the full view
// (`reply-markdown.tsx`) and the mini view's scrollback: what it shows and the line that stands in its place.

/** Where the server reads a picture. */
export type PictureLocation = { readonly directory: string; readonly path: string }

/** A picture's bytes as the server reads them; a missing file throws `FileNotFoundError`, a missing folder
 *  `LocationNotFoundError`. */
export type ReadPicture = (location: PictureLocation) => Promise<Uint8Array>

export type PictureRead =
  | { readonly status: "shown"; readonly uri: string; readonly width: number; readonly height: number }
  | { readonly status: "missing"; readonly reason: MissingReason }

type Entry = { at: number; result: Promise<PictureRead>; done?: PictureRead }

// A picture is read once per reader (a server connection) while the TUI runs; a failed read again after a while, as
// the file may come.
const readers = new WeakMap<ReadPicture, Map<string, Entry>>()
const readsOf = (read: ReadPicture) => {
  const kept = readers.get(read)
  if (kept) return kept
  const reads = new Map<string, Entry>()
  readers.set(read, reads)
  return reads
}
const RETRY_MS = 10_000
// A server that doesn't answer leaves the picture unread rather than holding the reply back.
const READ_LIMIT_MS = 5_000

const TYPES: Record<string, string> = { png: "image/png", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" }

const key = (location: PictureLocation) => `${location.directory}\0${location.path}`

export function readPicture(read: ReadPicture, location: PictureLocation): Promise<PictureRead> {
  const reads = readsOf(read)
  const kept = reads.get(key(location))
  if (kept && Date.now() - kept.at < RETRY_MS) return kept.result
  const entry: Entry = {
    at: Date.now(),
    result: Promise.resolve({ status: "missing", reason: "can't be read" }),
  }
  entry.result = (async (): Promise<PictureRead> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject("can't be read"), READ_LIMIT_MS)
    })
    const bytes = await Promise.race([
      read(location).catch((error: unknown) => {
        const tag = (error as { _tag?: string } | undefined)?._tag
        throw tag === "FileNotFoundError" || tag === "LocationNotFoundError" ? "not found" : "can't be read"
      }),
      late,
    ]).finally(() => clearTimeout(timer))
    const meta = await new Bun.Image(bytes).metadata().catch(() => undefined)
    if (!meta) return { status: "missing", reason: "not a picture" }
    const type = TYPES[String(meta.format).toLowerCase()] ?? "image/png"
    return {
      status: "shown",
      uri: `data:${type};base64,${Buffer.from(bytes).toString("base64")}`,
      width: meta.width,
      height: meta.height,
    }
  })().catch((reason: MissingReason) => ({ status: "missing", reason }) as const)
  reads.set(key(location), entry)
  void entry.result.then((done) => {
    entry.done = done
    if (done.status === "shown") entry.at = Number.POSITIVE_INFINITY
  })
  return entry.result
}

/** A picture's read by `read` once it has finished; none while it runs or before it starts. */
export function finishedRead(read: ReadPicture, location: PictureLocation) {
  return readers.get(read)?.get(key(location))?.done
}

/** The line in a picture's place: its name and size once shown, else the notice with its path and why. */
export function pictureLine(picture: ReplyPicture, read: PictureRead) {
  return read.status === "shown"
    ? fallbackLine(pictureName(picture.path), read)
    : missingLine(picture.path, read.reason)
}
