import { BoxRenderable, TextRenderable, type MarkdownOptions, type MarkdownRenderable } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import { createMemo, onCleanup, splitProps, useContext } from "solid-js"
import { ClientContext } from "../context/client"
import { useTheme } from "../context/theme"
import { useDialog } from "../ui/dialog"
import { fallbackLine } from "./chat"
import {
  missingLine,
  pictureLocation,
  pictureName,
  pictureParagraph,
  separatePictures,
  type MissingReason,
  type ReplyPicture,
} from "./reply"
import { DialogImage } from "./viewer"

// openforge (task hn2qhg4f38ze): a reply's Markdown with its local pictures shown as chat images are (spec image-view):
// each picture is a line, `[Image: <name>, <width>×<height>]`, that opens the viewer on a click; one that can't be read
// is a muted one-line notice with its path. A picture that shares a line with text gets a paragraph of its own.

/** Where the server reads a picture. */
export type PictureLocation = { readonly directory: string; readonly path: string }

/** A picture's bytes as the server reads them; a missing file throws `FileNotFoundError`, a missing folder
 *  `LocationNotFoundError`. */
export type ReadPicture = (location: PictureLocation) => Promise<Uint8Array>

type Read =
  | { readonly status: "shown"; readonly uri: string; readonly width: number; readonly height: number }
  | { readonly status: "missing"; readonly reason: MissingReason }

// A picture is read once while the TUI runs; a failed read again after a while, as the file may come.
const reads = new Map<string, { at: number; result: Promise<Read> }>()
const RETRY_MS = 10_000

const TYPES: Record<string, string> = { png: "image/png", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" }

function readPicture(read: ReadPicture, location: PictureLocation) {
  const key = `${location.directory}\0${location.path}`
  const kept = reads.get(key)
  if (kept && Date.now() - kept.at < RETRY_MS) return kept.result
  const result = (async (): Promise<Read> => {
    const bytes = await read(location).catch((error: unknown) => {
      const tag = (error as { _tag?: string } | undefined)?._tag
      throw tag === "FileNotFoundError" || tag === "LocationNotFoundError" ? "not found" : "can't be read"
    })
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
  reads.set(key, { at: Date.now(), result })
  void result.then((done) => {
    if (done.status === "shown") reads.set(key, { at: Number.POSITIVE_INFINITY, result })
  })
  return result
}

export function ReplyMarkdown(
  props: Omit<MarkdownOptions, "content"> & {
    content: string
    /** The chat's folder, in which a relative picture is read. */
    directory: string | undefined
    /** Reads a picture; the server's file read by default. */
    read?: ReadPicture
    ref?: (renderable: MarkdownRenderable) => void
  },
) {
  const [own, rest] = splitProps(props, ["content", "directory", "read", "renderBlock", "ref"])
  const renderer = useRenderer()
  const theme = useTheme()
  const dialog = useDialog()
  const client = useContext(ClientContext)
  const read: ReadPicture =
    own.read ??
    (async (location) => {
      if (!client) throw new Error("no server")
      return client.api.file.read({ path: location.path, location: { directory: location.directory } })
    })
  let alive = true
  onCleanup(() => {
    alive = false
  })

  const line = (picture: ReplyPicture) => {
    const location = pictureLocation(picture.path, own.directory)
    const text = new TextRenderable(renderer, {
      content: `[Image: ${pictureName(picture.path)}]`,
      fg: theme.text.muted,
      wrapMode: "word",
    })
    if (!location) {
      text.content = missingLine(picture.path, "can't be read")
      return text
    }
    void readPicture(read, location).then((done) => {
      if (!alive || text.isDestroyed) return
      if (done.status === "missing") {
        text.content = missingLine(picture.path, done.reason)
        return
      }
      const name = pictureName(picture.path)
      text.content = fallbackLine(name, done)
      text.fg = theme.text.action.secondary.base
      text.onMouseOver = () => {
        text.fg = theme.text.action.secondary.hovered
      }
      text.onMouseOut = () => {
        text.fg = theme.text.action.secondary.base
      }
      text.onMouseUp = (event) => {
        if (event.button !== 0) return
        event.stopPropagation()
        dialog.replace(() => <DialogImage images={[{ uri: done.uri, name }]} initial={0} />)
      }
    })
    return text
  }

  // In raw Markdown (`conceal` off) a picture stays as written.
  const shown = () => rest.conceal !== false
  const renderBlock = createMemo((): MarkdownOptions["renderBlock"] => {
    const others = own.renderBlock
    if (!shown()) return others
    return (block, context) => {
      const pictures = block.kind === "paragraph" ? pictureParagraph(block.raw) : undefined
      if (!pictures) return others?.(block, context)
      const box = new BoxRenderable(renderer, { flexDirection: "column" })
      for (const picture of pictures) box.add(line(picture))
      return box
    }
  })

  return (
    <markdown
      {...rest}
      ref={(renderable: MarkdownRenderable) => own.ref?.(renderable)}
      content={shown() ? separatePictures(own.content) : own.content}
      renderBlock={renderBlock()}
    />
  )
}
