import { NativeImage, RGBA, type Clock } from "@opentui/core"
import { createEffect, createMemo, createSignal, Index, on, onCleanup, Show } from "solid-js"
import { promisify } from "node:util"
import { deflate } from "node:zlib"
import { cells, LIMIT, randomNumber } from "../image/placeholder"
import { useTheme } from "../context/theme"
import { useImageTerminal } from "../image/terminal"
import { decodeImage } from "../image/view"
import { paint, REDRAW_MS, throttle, type Size, type Stroke, type View } from "./marks"

// openforge (the workspace's spec `docs/specs/review-in-openforge.md`, second version): a picture under review in a
// room of cells, at the view the screen gives (its zoom and place), with its marks drawn into the pixels the terminal
// gets. Inside tmux the pixels go through Kitty's Unicode placeholders (../image/placeholder), elsewhere OpenTUI draws
// them. While its marks change (a box dragged, an outline drawn) the picture goes again at most every REDRAW_MS; a new
// view or room goes at once.

const pack = promisify(deflate)

const UNREADABLE = "This picture can't be shown: its file is damaged."

export function MarkedPicture(props: {
  /** The picture's file, or one colour in its place. */
  readonly bytes: Uint8Array | RGBA
  /** The picture's size in the pixels its marks are in (CLIProxyPacer's), which the bytes may show smaller. */
  readonly picture: Size
  readonly columns: number
  readonly rows: number
  readonly view: View
  readonly strokes: readonly Stroke[]
  /** Pixels left clear on every side, where the cells' own ground shows; the view is then that of the room inside. */
  readonly edge?: number
  readonly clock: Clock
  /** Called with each picture sent to the terminal, its pixels' size: tests count them. */
  readonly onSend?: (size: Size) => void
}) {
  const terminal = useImageTerminal()
  const theme = useTheme().surface("dialog")
  const [image, setImage] = createSignal<NativeImage | "unreadable">()

  // The same bytes given again (a parent drawn anew) are not decoded and sent again.
  const bytes = createMemo(() => props.bytes, undefined, {
    equals: (a, b) => a === b || (a instanceof RGBA && b instanceof RGBA && a.equals(b)),
  })
  createEffect(
    on(
      bytes,
      (bytes) => {
        setImage(undefined)
        let active = true
        let decoded: NativeImage | undefined
        onCleanup(() => {
          active = false
          decoded?.dispose()
        })
        if (bytes instanceof RGBA) {
          decoded = NativeImage.fromRgba(new Uint8Array(bytes.toInts()), 1, 1)
          return setImage(decoded)
        }
        decodeImage(bytes).then(
          (result) => {
            if (!active) return result.dispose()
            decoded = result
            setImage(result)
          },
          () => {
            if (active) setImage("unreadable")
          },
        )
      },
    ),
  )

  const room = createMemo(
    () => {
      const cell = terminal.cell()
      const columns = Math.min(LIMIT, props.columns)
      const rows = Math.min(LIMIT, props.rows)
      return { columns, rows, width: Math.round(columns * cell.width), height: Math.round(rows * cell.height) }
    },
    undefined,
    { equals: (a, b) => a.columns === b.columns && a.rows === b.rows && a.width === b.width && a.height === b.height },
  )

  const picture = createMemo(() => props.picture, undefined, {
    equals: (a, b) => a.width === b.width && a.height === b.height,
  })
  const view = createMemo(() => props.view, undefined, {
    equals: (a, b) => a.scale === b.scale && a.left === b.left && a.top === b.top,
  })

  // The picture without its marks: the part the view shows, at its scale, in the room's pixels. A damaged file can have
  // a sound header, which is all that decoding it reads: only its pixels, asked for here, tell, and by throwing.
  const frame = createMemo(() => {
    const decoded = image()
    const current = room()
    if (!decoded || current.columns <= 0 || current.rows <= 0) return
    if (decoded === "unreadable") return decoded
    try {
      return { rgba: framed(decoded, picture(), view(), current, props.edge ?? 0), room: current }
    } catch {
      return "unreadable" as const
    }
  })
  const base = createMemo(() => {
    const current = frame()
    return current === "unreadable" ? undefined : current
  })

  const [placed, setPlaced] = createSignal<{ readonly columns: number; readonly rows: number }>()
  const [drawn, setDrawn] = createSignal<NativeImage>()
  const number = randomNumber()
  const color = RGBA.fromIndex(number.index)
  onCleanup(() => terminal.hide(number))
  let sending = 0

  const send = throttle(props.clock, REDRAW_MS, (shown: NonNullable<ReturnType<typeof base>>, strokes: readonly Stroke[]) => {
    const rgba = shown.rgba.slice()
    paint(rgba, shown.room.width, shown.room.height, strokes)
    props.onSend?.({ width: shown.room.width, height: shown.room.height })
    if (!terminal.placeholders) {
      const next = NativeImage.fromRgba(rgba, shown.room.width, shown.room.height)
      setDrawn((previous) => {
        previous?.dispose()
        return next
      })
      return
    }
    const ticket = ++sending
    void pack(rgba).then(
      (deflated) => {
        if (ticket !== sending) return
        terminal.show(number, {
          pixels: { width: shown.room.width, height: shown.room.height, deflated },
          columns: shown.room.columns,
          rows: shown.room.rows,
        })
        setPlaced({ columns: shown.room.columns, rows: shown.room.rows })
      },
      () => {},
    )
  })
  onCleanup(() => {
    send.cancel()
    drawn()?.dispose()
  })

  // A new picture, view or room goes at once, and so does the picture when the terminal turns out to draw images another
  // way than thought, as once a client attached to tmux; only marks that changed wait their turn.
  const placeholders = createMemo(() => terminal.placeholders)
  let last: { readonly shown: ReturnType<typeof base>; readonly placeholders: boolean } | undefined
  createEffect(() => {
    const now = { shown: base(), placeholders: placeholders() }
    const strokes = props.strokes
    if (!now.shown) return
    send(now.shown, strokes)
    if (now.shown !== last?.shown || now.placeholders !== last.placeholders) send.flush()
    last = now
  })

  const lines = createMemo(() => {
    const current = placed()
    if (!current) return []
    return Array.from({ length: current.rows }, (_, row) => cells(number, row, 0, current.columns))
  })

  return (
    <Show
      when={frame() !== "unreadable"}
      fallback={
        <box width={room().columns} height={room().rows} alignItems="center" justifyContent="center">
          <text fg={theme.text.feedback.error.base} wrapMode="word" selectable={false}>
            {room().columns < UNREADABLE.length ? "Damaged" : UNREADABLE}
          </text>
        </box>
      }
    >
      <Show
        when={terminal.placeholders}
        fallback={
          <Show when={drawn()}>
            {(current) => (
              <image source={current()} fit="fit" protocol="auto" width={room().columns} height={room().rows} />
            )}
          </Show>
        }
      >
        <Index each={lines()}>
          {(line) => (
            <text fg={color} wrapMode="none" selectable={false} flexShrink={0}>
              {line()}
            </text>
          )}
        </Index>
      </Show>
    </Show>
  )
}

/** The room's RGBA pixels: the part of the picture the view shows, at its scale, transparent around it and in `edge`. */
function framed(image: NativeImage, picture: Size, view: View, whole: Size, edge: number) {
  const rgba = new Uint8Array(whole.width * whole.height * 4)
  const room = { width: whole.width - 2 * edge, height: whole.height - 2 * edge }
  // The picture's part in the room, in its own pixels and in the room's.
  const from = { x: Math.max(0, -view.left / view.scale), y: Math.max(0, -view.top / view.scale) }
  const to = {
    x: Math.min(picture.width, (room.width - view.left) / view.scale),
    y: Math.min(picture.height, (room.height - view.top) / view.scale),
  }
  const left = Math.max(0, Math.round(view.left))
  const top = Math.max(0, Math.round(view.top))
  const width = Math.min(room.width - left, Math.round((to.x - from.x) * view.scale))
  const height = Math.min(room.height - top, Math.round((to.y - from.y) * view.scale))
  if (width <= 0 || height <= 0) return rgba
  // The bytes may be a smaller copy of the picture.
  const kx = image.width / picture.width
  const ky = image.height / picture.height
  const sx = Math.min(image.width - 1, Math.floor(from.x * kx))
  const sy = Math.min(image.height - 1, Math.floor(from.y * ky))
  const part = image.extract({
    left: sx,
    top: sy,
    width: Math.max(1, Math.min(image.width - sx, Math.ceil(to.x * kx) - sx)),
    height: Math.max(1, Math.min(image.height - sy, Math.ceil(to.y * ky) - sy)),
  })
  const sized = part.resize({ width, height, kernel: width < part.width ? "area" : "catmull-rom" })
  part.dispose()
  const own = new Uint8Array(width * height * 4)
  sized.copyTo(own, { stride: width * 4, format: "rgba8" })
  sized.dispose()
  for (let row = 0; row < height; row++)
    rgba.set(
      own.subarray(row * width * 4, (row + 1) * width * 4),
      ((edge + top + row) * whole.width + edge + left) * 4,
    )
  return rgba
}
