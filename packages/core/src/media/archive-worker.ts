import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { parentPort, workerData } from "node:worker_threads"
import { MediaArchive } from "./archive.js"
import { MediaFiles } from "./files.js"

// Reads pictures from the second folder for `MediaArchive`, one after the other and on this thread itself: a disk that is
// slow, or a mount that never answers, holds up this thread alone.

export type Start = { readonly media: string; readonly archive: string }
export type Request = { readonly hash: string } | null
export type Reply = { readonly found: Uint8Array | typeof MediaArchive.AWAY | undefined }

export const disk = { read: (file: string): Uint8Array => readFileSync(file), exists: existsSync }

const port = parentPort
if (port) {
  const { media, archive } = workerData as Start
  const read = (hash: string) => {
    try {
      const bytes = disk.read(MediaFiles.file(archive, hash))
      return createHash("sha256").update(bytes).digest("hex") === hash ? bytes : undefined
    } catch (error) {
      // Without its folder the disk isn't there, and any other failure is the disk's.
      return (error as NodeJS.ErrnoException).code === "ENOENT" && disk.exists(archive) ? undefined : MediaArchive.AWAY
    }
  }
  port.on("message", (request: Request) => {
    if (!request) return port.close()
    const found = read(request.hash)
    port.postMessage({ found } satisfies Reply)
    // Here again for the next time; without room it stays there alone.
    if (found && found !== MediaArchive.AWAY) void MediaFiles.put(media, request.hash, found).catch(() => {})
  })
}
