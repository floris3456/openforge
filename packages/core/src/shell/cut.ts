export * as ShellCut from "./cut.js"

import { isUtf8 } from "node:buffer"

// Upstream's cut of an output too long for the limits (its shell.ts): the start and the end are shown, and a note
// between them names the lines left out.

// The character crossing this byte offset.
function splitCharacter(bytes: Buffer, cut: number) {
  for (let start = cut - 1; start >= Math.max(0, cut - 3); start--) {
    const lead = bytes[start]
    if ((lead & 0xc0) === 0x80) continue
    if (lead < 0xc2 || lead > 0xf4) return
    const end = start + (lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4)
    if (end <= cut) return
    const char = bytes.subarray(start, end)
    if (end <= bytes.length) return isUtf8(char) ? { start, end } : undefined
    return
  }
}

function formatSize(bytes: number) {
  const kb = bytes / 1024
  if (kb < 1) return bytes === 1 ? "1 byte" : `${bytes} bytes`
  return kb > 1024 ? `${(kb / 1024).toFixed(1)} MB` : `${Math.round(kb)} KB`
}

// The start and end of an output too long for the limits, each up to half of both. `head` holds its first bytes and
// `tail` its last ones from `tailFrom`.
export function keepEnds(
  head: Buffer,
  tail: Buffer,
  tailFrom: number,
  size: number,
  maxBytes: number,
  maxLines: number,
) {
  const headSize = Math.min(size, Math.ceil(maxBytes / 2))
  const tailStart = Math.max(0, size - Math.floor(maxBytes / 2))
  const start = head.subarray(0, startEnd(head, headSize, Math.ceil(maxLines / 2), headSize === size, tailStart))
  const from = endStart(tail, tailStart - tailFrom, Math.floor(maxLines / 2))
  const end = tail.subarray(from)
  // Whether the end starts inside a line, part of which was cut.
  const endCutsLine = end.length > 0 && tailFrom + from > 0 && tail[from - 1] !== 10
  return { start, end, endCutsLine, cut: Math.max(0, size - start.length - end.length) }
}

// "[lines 1001-2000 of 3000 cut (10 KB); …]", "part of …" when a cut falls inside a line, or only the size when the
// line count is unknown.
export function cutNote(ends: ReturnType<typeof keepEnds>, total: number | undefined, file: string) {
  const size = formatSize(ends.cut)
  if (total === undefined) return `[${size} cut; full output saved to ${file}]`
  const first = newlinesIn(ends.start) + 1
  const endLines = newlinesIn(ends.end) + (ends.end.length > 0 && ends.end.at(-1) !== 10 ? 1 : 0)
  const last = total - endLines + (ends.endCutsLine ? 1 : 0)
  const partly = (ends.start.length > 0 && ends.start.at(-1) !== 10) || ends.endCutsLine
  const range = first === last ? `line ${first}` : `lines ${first}-${last}`
  return `[${partly ? "part of " : ""}${range} of ${total} cut (${size}); full output saved to ${file}]`
}

// Where the kept start of an output ends: after its first `count` lines, within `limit` bytes of `bytes`. A longer start
// ends after a line break, or a whole character when that would drop more than half of it. `tailStart` is where the
// kept end can start, so a line break just past the limit can join the start without overlapping it.
function startEnd(bytes: Buffer, limit: number, count: number, whole: boolean, tailStart: number) {
  const bound = Math.min(limit, bytes.length)
  if (bound <= 0) return 0
  let end = 0
  for (let line = 0; line < count; line++) {
    const next = bytes.indexOf(10, end)
    if (next === -1 || next >= bound) {
      if (whole) return bound
      if (bytes[bound] === 10 && bound + 1 < tailStart) return bound + 1
      const lineEnd = bytes.lastIndexOf(10, bound - 1) + 1
      if (lineEnd > bound / 2) return lineEnd
      if (bytes[bound - 1] === 13 && bytes[bound] === 10) return bound - 1
      return splitCharacter(bytes, bound)?.start ?? bound
    }
    end = next + 1
  }
  return end
}

// Where the kept end of an output starts, at `from` or later in `bytes`: before its last `count` lines. A longer end
// starts after a line break, or a whole character when that would drop more than half of it.
function endStart(bytes: Buffer, from: number, count: number) {
  const minFrom = Math.min(Math.max(0, from), bytes.length)
  if (count === 0 || minFrom >= bytes.length) return bytes.length
  let start = bytes.length - (bytes.at(-1) === 10 ? 1 : 0)
  for (let line = 0; line < count; line++) {
    const previous = start > 0 ? bytes.lastIndexOf(10, start - 1) : -1
    if (previous < minFrom - 1) {
      if (minFrom === 0 || bytes[minFrom - 1] === 10) return minFrom
      const lineStart = bytes.indexOf(10, minFrom) + 1
      if (lineStart > 0 && lineStart < bytes.length && lineStart - minFrom < (bytes.length - minFrom) / 2)
        return lineStart
      return splitCharacter(bytes, minFrom)?.end ?? minFrom
    }
    start = previous
  }
  return start + 1
}

export function newlinesIn(bytes: Buffer) {
  let count = 0
  for (let index = bytes.indexOf(10); index !== -1; index = bytes.indexOf(10, index + 1)) count++
  return count
}
