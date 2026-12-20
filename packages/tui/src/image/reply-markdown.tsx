import type { OpenCodeClient } from "@opencode/client"
import { BoxRenderable, TextRenderable, type MarkdownOptions, type MarkdownRenderable } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import { createMemo, onCleanup, splitProps, useContext } from "solid-js"
import { ClientContext } from "../context/client"
import { useTheme } from "../context/theme"
import { useDialog } from "../ui/dialog"
import {
  missingLine,
  pictureLocation,
  pictureName,
  pictureParagraph,
  separatePictures,
  type ReplyPicture,
} from "./reply"
import { pictureLine, readPicture, type ReadPicture } from "./reply-read"
import { DialogImage } from "./viewer"

// openforge (task hn2qhg4f38ze): a reply's Markdown with its local pictures shown as chat images are (spec image-view):
// each picture is a line, `[Image: <name>, <width>×<height>]`, that opens the viewer on a click; one that can't be read
// is a muted one-line notice with its path. A picture that shares a line with text gets a paragraph of its own.

// One reader per connection, so that every reply shares what it has read.
const readers = new WeakMap<object, ReadPicture>()
const unconnected: ReadPicture = async () => {
  throw new Error("no server")
}

function serverRead(client: { readonly api: OpenCodeClient } | undefined) {
  if (!client) return unconnected
  const kept = readers.get(client)
  if (kept) return kept
  const read: ReadPicture = (location) =>
    client.api.file.read({ path: location.path, location: { directory: location.directory } })
  readers.set(client, read)
  return read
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
  const read: ReadPicture = own.read ?? serverRead(client)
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
        text.content = pictureLine(picture, done)
        return
      }
      const name = pictureName(picture.path)
      text.content = pictureLine(picture, done)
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
