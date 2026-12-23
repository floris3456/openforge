// openforge (task hn2qhg4f38ze): a reply's local pictures, `![alt](/path.png)`. OpenTUI's Markdown shows a picture as its
// alt text, which reads as a stray word of the reply; the TUI shows each local picture as a chat image's line instead
// (`reply-markdown.tsx`). Here: which Markdown is a local picture, and where it is read.

/** A local picture of a reply: its alt text and its path as written (decoded). */
export type ReplyPicture = { readonly alt: string; readonly path: string }

// `![alt](src)` or `![alt](src "title")`, the source bare or in angle brackets.
const PICTURE = /!\[([^\]\n]*)\]\(\s*(<[^>\n]*>|[^\s)]+)(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g

/** The local file a picture's source names: a path, or a `file:` URL of this machine; none for any other URL. */
export function localPicturePath(source: string) {
  const value = source.trim().replace(/^<(.*)>$/, "$1")
  if (!value || /[\u0000-\u001f\u007f]/.test(value) || value.startsWith("//")) return
  if (/^file:/i.test(value)) {
    if (!URL.canParse(value)) return
    const url = new URL(value)
    if (url.hostname && url.hostname !== "localhost") return
    return decoded(url.pathname)
  }
  // A scheme (`https:`, `data:`, `media:`) is not a local file.
  if (/^[a-z][a-z\d+.-]*:/i.test(value)) return
  return decoded(value)
}

function decoded(value: string) {
  try {
    const path = decodeURIComponent(value)
    return /[\u0000-\u001f\u007f]/.test(path) ? undefined : path
  } catch {
    return value
  }
}

/** The pictures of a paragraph that holds nothing but local pictures, in order; otherwise none. */
export function pictureParagraph(raw: string): ReplyPicture[] | undefined {
  const pictures: ReplyPicture[] = []
  const rest = raw.replace(PICTURE, (whole, alt: string, source: string) => {
    const path = localPicturePath(source)
    if (path === undefined) return whole
    pictures.push({ alt, path })
    return ""
  })
  if (pictures.length === 0 || rest.trim() !== "") return
  return pictures
}

/**
 * The reply with each local picture that shares a line with text moved into a paragraph of its own, so that every
 * local picture is a paragraph of pictures (`pictureParagraph`). Code blocks and code spans stay as they are.
 */
export function separatePictures(text: string) {
  let fence: string | undefined
  return text
    .split("\n")
    .map((line) => {
      const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1]
      if (marker && (fence === undefined || (marker[0] === fence[0] && marker.length >= fence.length))) {
        fence = fence === undefined ? marker : undefined
        return line
      }
      if (fence !== undefined || pictureParagraph(line)) return line
      return splitLine(line)
    })
    .join("\n")
}

/** A line's local pictures outside its code spans, each set apart by blank lines. */
function splitLine(line: string) {
  const parts = line.split(/(`+[^`]*`+)/)
  const out = parts
    .map((part, index) =>
      index % 2 === 1
        ? part
        : part.replace(PICTURE, (whole, _alt: string, source: string) =>
            localPicturePath(source) === undefined ? whole : `\n\n${whole}\n\n`,
          ),
    )
    .join("")
  if (out === line) return line
  return out
    .split("\n")
    .map((piece) => piece.trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^\n+|\n+$/g, "")
}

/**
 * Where the server reads a picture: an absolute path in its own folder, on the chat's machine when the chat runs on
 * one (`devbox:/root/x`); a relative path in the chat's folder.
 */
export function pictureLocation(path: string, chatDirectory: string | undefined) {
  const machine = chatDirectory ? /^([A-Za-z0-9_.-]+):\//.exec(chatDirectory)?.[1] : undefined
  if (path.startsWith("/")) {
    const slash = path.lastIndexOf("/")
    const folder = path.slice(0, slash) || "/"
    return { directory: machine ? `${machine}:${folder}` : folder, path: path.slice(slash + 1) }
  }
  if (!chatDirectory) return
  return { directory: chatDirectory, path: path.replace(/^\.\//, "") }
}

/** A picture's name: the last part of its path. */
export function pictureName(path: string) {
  return path.slice(path.lastIndexOf("/") + 1) || path
}

/** Why a picture isn't shown, in a word or two. */
export type MissingReason = "not found" | "not a picture" | "can't be read"

/** The one line a picture that can't be shown is in the reply's place. */
export function missingLine(path: string, reason: MissingReason) {
  return `Picture not shown: ${path} (${reason})`
}
