import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { parentPort, workerData } from "node:worker_threads"
import { MediaFiles } from "./files.js"

// Reads pictures from the second folder for `MediaArchive`, one after the other and on this thread itself: a disk that is
// slow, or a mount that never answers, holds up this thread alone.

export type Start = { readonly media: string; readonly archive: string }
export type Request = { readonly hash: string } | null
/** `alone`: the disk is there, and this picture alone can't be read from it. */
export type Reply = { readonly found: Uint8Array | undefined } | { readonly away: string; readonly alone: boolean }

export const disk = { read: (file: string): Uint8Array => readFileSync(file), exists: existsSync }

const port = parentPort
if (port) {
  const { media, archive } = workerData as Start
  const read = (hash: string): Reply => {
    try {
      const bytes = disk.read(MediaFiles.file(archive, hash))
      return { found: createHash("sha256").update(bytes).digest("hex") === hash ? bytes : undefined }
    } catch (error) {
      // Without its folder the disk isn't there.
      const { code, message } = error as NodeJS.ErrnoException
      const alone = disk.exists(archive)
      return code === "ENOENT" && alone ? { found: undefined } : { away: message, alone }
    }
  }
  port.on("message", (request: Request) => {
    if (!request) return port.close()
    const reply = read(request.hash)
    port.postMessage(reply)
    // Here again for the next time; without room it stays there alone.
    if ("found" in reply && reply.found) void MediaFiles.put(media, request.hash, reply.found).catch(() => {})
  })
}
