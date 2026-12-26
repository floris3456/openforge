export * as PacerFile from "./file.js"

import { isUtf8 } from "node:buffer"
import path from "path"
import { Mime } from "../mime.js"
import type { PacerHttp } from "./http.js"

// What a file handed in for review may be, for the task tool's items and `openforge cpp hand-in`'s alike: a picture, or a
// text by its name (`.md`, `.txt`, read as UTF-8), and why one is not taken, in the words both say.

/** Why a file of `size` bytes is too big, before its bytes are read; undefined when it isn't. */
export function tooBig(written: string, size: number) {
  if (textType(written) !== undefined && size > MAX_TEXT_BYTES)
    return `${written} is ${Math.ceil(size / 1024)} KB, over 256 KB`
  if (size > MAX_PICTURE_BYTES) return `${written} is ${Math.ceil(size / MEGABYTE)} MB, over 20 MB`
  return undefined
}

/** The file's type as CPP is told it, or why it is not taken. */
export function typed(written: string, bytes: Uint8Array): { readonly mime: string } | { readonly refused: string } {
  const text = textType(written)
  if (text !== undefined && !isUtf8(bytes)) return { refused: `${written} is not UTF-8 text` }
  const mime = text ?? pictureMime(bytes, written)
  return mime === undefined ? { refused: `${written} is not a picture or a text (.md, .txt)` } : { mime }
}

/** That CPP did not take a file, and why: its answer's status, or what went wrong without one. */
export function notUploaded(written: string, error: PacerHttp.Error) {
  const reason = "status" in error && typeof error.status === "number" ? String(error.status) : error.message
  return `${written} could not be uploaded (${reason})`
}

/** The most one picture may weigh. */
const MAX_PICTURE_BYTES = 20 * 1024 * 1024
const MEGABYTE = 1024 * 1024
/** A text file's types by its name, and the most it may weigh. */
const TEXT_TYPES: Readonly<Record<string, string>> = { ".md": "text/markdown", ".txt": "text/plain" }
const MAX_TEXT_BYTES = 256 * 1024
const PICTURE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"]
const SVG = "image/svg+xml"
/** `<svg` at the start, after an optional byte-order mark, XML declaration, comments and whitespace. */
const SVG_START = /^(?:\uFEFF|\s|<\?xml[^>]*\?>|<!--[\s\S]*?-->)*<svg[\s>]/i

function textType(written: string) {
  return TEXT_TYPES[path.extname(written).toLowerCase()]
}

/** A picture's type by its bytes: PNG, JPEG, WebP or GIF, or SVG by its markup (or a `.svg` name holding text). */
function pictureMime(bytes: Uint8Array, written: string) {
  const mime = Mime.detect(bytes)
  if (PICTURE_TYPES.includes(mime)) return mime
  // `near the start`: an SVG's markup comes first, however many declarations and comments precede it.
  const start = new TextDecoder().decode(bytes.subarray(0, 4096))
  if (SVG_START.test(start) || (written.toLowerCase().endsWith(".svg") && mime === "text/plain")) return SVG
  return undefined
}
