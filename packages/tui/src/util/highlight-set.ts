import {
  EditBufferRenderable,
  MouseButton,
  RGBA,
  Renderable,
  TextBufferRenderable,
  type CliRenderer,
  type MouseEvent,
  type OptimizedBuffer,
  type Selection,
} from "@opentui/core"
import type { ClipboardSelections, ClipboardService } from "../context/clipboard"
import { stringWidth } from "./string-width"

/** A stretch of one text, in opentui's selection offsets: display columns, a line break counting one. */
export type Span = { readonly start: number; readonly end: number }

/** One text's highlights in order, whether the first starts the text and the last ends it, and the row it starts on. */
export type Block = {
  readonly texts: readonly string[]
  readonly opens: boolean
  readonly closes: boolean
  readonly row: number
}

type Point = { readonly target: TextBufferRenderable; readonly offset: number }

/** The highlight added last: where it began and what it holds of each text. */
type Last = { readonly anchor: Point; readonly spans: ReadonlyMap<TextBufferRenderable, Span> }

type Gesture =
  /** A plain press on a highlight: released there, it puts the highlights into the composer. */
  | { readonly kind: "insert"; readonly x: number; readonly y: number }
  /**
   * A press with Ctrl, Alt or Shift: a word (Ctrl, not dragged) or the dragged range is added, or removed when pressed on
   * a highlight; Shift not dragged extends the last highlight.
   */
  | {
      readonly kind: "modified"
      readonly ctrl: boolean
      readonly shift: boolean
      readonly remove: boolean
      readonly at: Point
      readonly x: number
      readonly y: number
      moved: boolean
    }

type Toast = {
  show: (input: { message: string; variant: "info" }) => void
  error: (err: unknown) => void
}

// How long a copy waits for the desktop to say what its clipboard held before.
const PREVIOUS_WAIT = 150
const TRANSPARENT = RGBA.fromValues(0, 0, 0, 0)
const BLACK = Uint16Array.of(0, 0, 0, 255)
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" })

/**
 * The highlights of the transcript: a plain selection, which Ctrl+click (a word) and Shift, Alt or Ctrl+drag (a
 * range) add to or take from while the others stay, and Shift+click extends the last one of. They are copied joined
 * after each change; a click on one puts them into the composer and gives the clipboard back what it held before.
 */
export function createHighlightSet(input: {
  renderer: CliRenderer
  clipboard: ClipboardService
  toast: Toast
  /** Copy on select is on and no dialog covers the chat. */
  enabled: () => boolean
  /** Where a copy goes: the clipboard, and the primary selection where the setting names it. */
  selections: () => ClipboardSelections
  /** The composer a click puts the highlights into; its `insert` says false when it takes no input. */
  composer: () => { insert(text: string): boolean } | undefined
}) {
  const renderer = input.renderer
  let spans = new Map<TextBufferRenderable, Span[]>()
  // Until a Ctrl, Alt or Shift gesture, the highlights are opentui's own plain selection `native`; then openforge
  // paints them.
  let painted = false
  let native: Selection | undefined
  let copied: { text: string; previous: Promise<string | undefined>; written: Promise<void> } | undefined
  let gesture: Gesture | undefined
  let last: Last | undefined
  // The selection before this frame, to see a Ctrl press opentui kept to itself.
  let rest: { selection: Selection | null; dragging: boolean } = { selection: null, dragging: false }
  const hidden = new Map<TextBufferRenderable, RGBA | undefined>()

  const frame = async () => {
    adopt()
    const selection = renderer.getSelection()
    // Something else cleared or replaced the plain selection the highlights were.
    if (native && selection !== native && !gesture) clear()
    rest = { selection, dragging: selection?.isDragging ?? false }
  }
  renderer.setFrameCallback(frame)
  renderer.addPostProcessFn(paint)

  return {
    /** The clipboard a plain selection's copy goes through: the copy starts a new set of highlights. */
    clipboard: {
      read: () => input.clipboard.read(),
      write(text: string, selections?: ClipboardSelections) {
        const selection = renderer.getSelection()
        // Text being edited, and text in a dialog, stays outside the highlights.
        const editing = selection?.selectedRenderables.some((target) => target instanceof EditBufferRenderable)
        spans = new Map(
          selection && !editing && input.enabled()
            ? [...ranges(selection)].map(([target, span]) => [target, [span]] as const)
            : [],
        )
        painted = false
        native = spans.size > 0 ? (selection ?? undefined) : undefined
        const anchor = native && (locate(native.anchor.x, native.anchor.y) ?? first(spans))
        last = native && anchor ? { anchor, spans: ranges(native) } : undefined
        if (!native) {
          copied = undefined
          return input.clipboard.write(text, selections)
        }
        return write(text, before())
      },
    } satisfies ClipboardService,
    down,
    drag,
    up,
    key,
    dispose() {
      renderer.removeFrameCallback(frame)
      renderer.removePostProcessFn(paint)
      clear()
    },
  }

  function down(event: MouseEvent) {
    if (event.button !== MouseButton.LEFT) return
    // A gesture whose release never came: a terminal kept it (Ghostty opens a link on Ctrl+click).
    unhide()
    gesture = undefined
    if (!input.enabled()) return clear()
    const at = locate(event.x, event.y)
    if (event.modifiers.ctrl || event.modifiers.alt || event.modifiers.shift) {
      if (!at) return
      start({ ctrl: event.modifiers.ctrl, shift: event.modifiers.shift, at, x: event.x, y: event.y })
      // opentui clears a selection after a press nothing claimed.
      event.preventDefault()
      return
    }
    const selection = renderer.getSelection()
    const single = selection?.isStart && selection.behavior === "cell"
    if (single && at && inside(at) && input.composer()) {
      show()
      // Two selected cells under the pointer, both highlighted where they can be, keep the rows below from taking the
      // click as theirs; a drag stretches them from the pressed one.
      const back = !inside({ target: at.target, offset: at.offset + 1 }) && inside({ ...at, offset: at.offset - 1 })
      renderer.updateSelection(at.target, back ? event.x - 1 : event.x + 1, event.y)
      gesture = { kind: "insert", x: event.x, y: event.y }
      return
    }
    clear()
  }

  function drag(event: MouseEvent) {
    adopt()
    const current = gesture
    if (!current || (event.x === current.x && event.y === current.y)) return
    if (current.kind === "insert") {
      // A drag from a highlight selects anew from where it was pressed, as before.
      clear()
      return
    }
    current.moved = true
    if (current.remove) [...ranges(renderer.getSelection())].forEach(([target]) => hide(target))
  }

  /** True when the release was the highlights' own: no link opens and nothing is copied. */
  function up(event: MouseEvent) {
    if (event.button !== MouseButton.LEFT) return false
    adopt()
    const current = gesture
    gesture = undefined
    if (!current) return false
    if (current.kind === "insert") {
      renderer.clearSelection()
      const set = copied
      const text = set?.text ?? joined()
      clear()
      if (event.x !== current.x || event.y !== current.y || !text) return true
      if (input.composer()?.insert(text)) giveBack(set)
      return true
    }
    const live = current.moved ? ranges(renderer.getSelection()) : undefined
    unhide()
    renderer.clearSelection()
    if (live) {
      live.forEach((span, target) => change(target, span, current.remove))
      if (!current.remove) last = { anchor: current.at, spans: live }
    }
    if (!live && current.ctrl) {
      const span = word(current.at.target.plainText, current.at.offset)
      if (span) change(current.at.target, span, current.remove)
      if (span && !current.remove)
        last = { anchor: { ...current.at, offset: span.start }, spans: new Map([[current.at.target, span]]) }
    }
    if (!live && !current.ctrl && current.shift) extend(current.at, event.x, event.y)
    renderer.requestRender()
    recopy()
    return true
  }

  /** Any key takes the highlights away, as it does a plain selection; Esc does nothing else. */
  function key(event: { name: string; preventDefault(): void; stopPropagation(): void }) {
    if (spans.size === 0 && !gesture) return
    const shown = painted && spans.size > 0
    clear()
    if (!shown || event.name !== "escape") return
    event.preventDefault()
    event.stopPropagation()
  }

  /** A press with Ctrl, Alt or Shift on text. */
  function start(press: { ctrl: boolean; shift: boolean; at: Point; x: number; y: number }) {
    show()
    const remove = inside(press.at)
    // A selection from the pressed cell, the word under it for Ctrl: the release comes as a drag's end, the rows below
    // don't take it as theirs, and a drag stretches it.
    if (press.ctrl) renderer.startSelection(press.at.target, press.x, press.y, "word")
    else {
      renderer.startSelection(press.at.target, press.x, press.y)
      renderer.updateSelection(press.at.target, press.x + 1, press.y)
    }
    if (remove) hide(press.at.target)
    gesture = {
      kind: "modified",
      ctrl: press.ctrl,
      shift: press.shift,
      remove,
      at: press.at,
      x: press.x,
      y: press.y,
      moved: false,
    }
  }

  // opentui stretches a resting selection to a Ctrl press and tells no one: take the press back before it is drawn.
  function adopt() {
    const selection = renderer.getSelection()
    if (!selection || selection !== rest.selection || rest.dragging || !selection.isDragging) return
    rest = { selection, dragging: true }
    if (!input.enabled()) return
    const point = selection.focus
    const at = locate(point.x, point.y)
    if (!at) return
    renderer.clearSelection()
    start({ ctrl: true, shift: false, at, x: point.x, y: point.y })
  }

  function locate(x: number, y: number): Point | undefined {
    const target = Renderable.renderablesByNumber.get(renderer.hitTest(x, y))
    if (!(target instanceof TextBufferRenderable) || !target.selectable) return
    const info = target.lineInfo
    const row = y - target.y + target.scrollY
    const column = x - target.x + target.scrollX
    const start = info.lineStartCols[row]
    if (start === undefined || column < 0 || column >= (info.lineWidthCols[row] ?? 0)) return
    return { target, offset: start + column }
  }

  /**
   * The last highlight becomes what a drag from where it began to the clicked character highlights, as opentui's
   * selection draws a drag; the other highlights stay.
   */
  function extend(at: Point, x: number, y: number) {
    const from = last && !last.anchor.target.isDestroyed ? place(last.anchor) : undefined
    if (!last || !from) return
    renderer.startSelection(last.anchor.target, from.x, from.y)
    renderer.updateSelection(at.target, x, y)
    const range = ranges(renderer.getSelection())
    renderer.clearSelection()
    if (range.size === 0) return
    last.spans.forEach((span, target) => change(target, span, true))
    range.forEach((span, target) => change(target, span, false))
    last = { anchor: last.anchor, spans: range }
  }

  /** Where `point` is drawn now. */
  function place(point: Point) {
    const info = point.target.lineInfo
    const line = info.lineStartCols.findLastIndex((start) => start <= point.offset)
    if (line === -1) return
    return {
      x: point.target.x + point.offset - info.lineStartCols[line]! - point.target.scrollX,
      y: point.target.y + line - point.target.scrollY,
    }
  }

  function inside(point: Point) {
    return spans.get(point.target)?.some((span) => point.offset >= span.start && point.offset < span.end) ?? false
  }

  function change(target: TextBufferRenderable, span: Span, take: boolean) {
    const next = take ? remove(spans.get(target) ?? [], span) : add(spans.get(target) ?? [], span)
    if (next.length > 0) spans.set(target, next)
    else spans.delete(target)
  }

  // The highlights are drawn by openforge from here on: opentui's selection is about to change.
  function show() {
    painted = true
    native = undefined
    renderer.requestRender()
  }

  function clear() {
    unhide()
    if (painted && spans.size > 0) renderer.requestRender()
    spans = new Map()
    painted = false
    native = undefined
    copied = undefined
    gesture = undefined
    last = undefined
  }

  // While a drag takes highlight away, opentui's selection along it shows nothing.
  function hide(target: TextBufferRenderable) {
    if (hidden.has(target)) return
    hidden.set(target, target.selectionBg)
    target.selectionBg = TRANSPARENT
  }

  function unhide() {
    hidden.forEach((background, target) => {
      if (!target.isDestroyed) target.selectionBg = background
    })
    hidden.clear()
  }

  function joined() {
    return join(
      [...spans]
        .filter(([target, list]) => !target.isDestroyed && list.length > 0)
        .toSorted(([a], [b]) => a.y - b.y || a.x - b.x)
        .map(([target, list]) => {
          const text = target.plainText
          return {
            texts: list.map((span) => slice(text, span)),
            opens: list[0]!.start === 0,
            closes: list.at(-1)!.end >= (columns(text).at(-1)?.end ?? 0),
            row: target.y,
          }
        }),
    )
  }

  function recopy() {
    const text = joined()
    if (!text) {
      const set = copied
      clear()
      giveBack(set)
      return
    }
    if (copied?.text === text) return
    write(text, copied?.previous ?? before())
      .then(() => input.toast.show({ message: "Copied to clipboard", variant: "info" }))
      .catch(input.toast.error)
  }

  function before() {
    return (input.clipboard.text?.(AbortSignal.timeout(PREVIOUS_WAIT)) ?? Promise.resolve(undefined)).catch(
      () => undefined,
    )
  }

  function write(text: string, previous: Promise<string | undefined>) {
    const written = previous.then(() => input.clipboard.write(text, input.selections()))
    copied = { text, previous, written }
    return written
  }

  /** The clipboard gets back what it held before the highlights, or is cleared when that is not known. */
  function giveBack(set: typeof copied) {
    if (!set) return
    void set.written
      .catch(() => {})
      .then(() => set.previous)
      .then(async (previous) => {
        if (previous) {
          await input.clipboard.write(previous)
          return "Clipboard restored"
        }
        if (!input.clipboard.clear) return
        await input.clipboard.clear()
        return "Clipboard cleared"
      })
      .then((message) => message && input.toast.show({ message, variant: "info" }))
      .catch(input.toast.error)
  }

  // Swaps each highlighted cell's colours as opentui shows a selection: the text's colour behind black.
  function paint(buffer: OptimizedBuffer) {
    if (!painted || spans.size === 0) return
    const live = ranges(renderer.getSelection())
    const cells = [...spans].flatMap(([target, list]) => {
      if (target.isDestroyed) return []
      const info = target.lineInfo
      const own = live.get(target)
      return info.lineStartCols.flatMap((lineStart, line) => {
        const y = target.y + line - target.scrollY
        const lineEnd = lineStart + (info.lineWidthCols[line] ?? 0)
        return list.flatMap((span) =>
          Array.from(
            { length: Math.max(0, Math.min(span.end, lineEnd) - Math.max(span.start, lineStart)) },
            (_, index) => {
              const offset = Math.max(span.start, lineStart) + index
              // opentui draws its own selection there.
              if (own && offset >= own.start && offset < own.end) return []
              const x = target.x + offset - lineStart - target.scrollX
              return renderer.hitTest(x, y) === target.num ? [y * buffer.width + x] : []
            },
          ).flat(),
        )
      })
    })
    if (cells.length === 0) return
    buffer.withBuffers((planes) =>
      cells.forEach((cell) => {
        planes.bg.set(planes.fg.subarray(cell * 4, cell * 4 + 4), cell * 4)
        planes.fg.set(BLACK, cell * 4)
      }),
    )
  }
}

/** The start of the first highlight on screen. */
function first(spans: ReadonlyMap<TextBufferRenderable, readonly Span[]>): Point | undefined {
  const [target, list] = [...spans].toSorted(([a], [b]) => a.y - b.y || a.x - b.x)[0] ?? []
  return target && list?.[0] ? { target, offset: list[0].start } : undefined
}

/** What opentui's selection holds of each text. */
function ranges(selection: Selection | null) {
  return new Map(
    (selection?.selectedRenderables ?? []).flatMap((target) => {
      if (!(target instanceof TextBufferRenderable)) return []
      const range = target.getSelection()
      return range && range.end > range.start ? [[target, { start: range.start, end: range.end }] as const] : []
    }),
  )
}

/** Each character of `text` with the selection offsets it spans. */
function columns(text: string) {
  return Array.from(graphemes.segment(text)).reduce<{ char: string; start: number; end: number }[]>((cells, part) => {
    const start = cells.at(-1)?.end ?? 0
    cells.push({ char: part.segment, start, end: start + (part.segment === "\n" ? 1 : stringWidth(part.segment)) })
    return cells
  }, [])
}

/** `text` between two selection offsets. */
export function slice(text: string, span: Span) {
  return columns(text)
    .filter((cell) => cell.start >= span.start && cell.start < span.end)
    .map((cell) => cell.char)
    .join("")
}

/** The word at `offset` (a run of characters other than spaces and line breaks), with the space after it, else the one before it. */
export function word(text: string, offset: number): Span | undefined {
  const cells = columns(text)
  const index = cells.findIndex((cell) => offset >= cell.start && offset < cell.end)
  const blank = (at: number) => /\s/.test(cells[at]!.char)
  if (index === -1 || blank(index)) return
  const first = cells.findLastIndex((_, at) => at < index && blank(at)) + 1
  const after = cells.findIndex((_, at) => at > index && blank(at))
  const last = after === -1 ? cells.length - 1 : after - 1
  if (cells[last + 1]?.char === " ") return { start: cells[first]!.start, end: cells[last + 1]!.end }
  if (cells[first - 1]?.char === " ") return { start: cells[first - 1]!.start, end: cells[last]!.end }
  return { start: cells[first]!.start, end: cells[last]!.end }
}

/** `spans` with `span` added, merged where they touch or overlap. */
export function add(spans: readonly Span[], span: Span) {
  return [...spans, span]
    .toSorted((a, b) => a.start - b.start)
    .reduce<Span[]>((merged, next) => {
      const last = merged.at(-1)
      if (!last || next.start > last.end) return [...merged, next]
      return [...merged.slice(0, -1), { start: last.start, end: Math.max(last.end, next.end) }]
    }, [])
}

/** `spans` without `cut`. */
export function remove(spans: readonly Span[], cut: Span) {
  return spans.flatMap((span) =>
    [
      { start: span.start, end: Math.min(span.end, cut.start) },
      { start: Math.max(span.start, cut.end), end: span.end },
    ].filter((part) => part.end > part.start),
  )
}

/**
 * Highlights joined in screen order: one space between two of them, none added next to a space or a line break and
 * one of two that meet dropped; a range that runs on into the next text joins it with a line break, as opentui's
 * selection does.
 */
export function join(blocks: readonly Block[]) {
  return blocks.reduce((text, block, index) => {
    const own = block.texts.reduce(spaced, "")
    const before = blocks[index - 1]
    if (!before) return own
    if (before.closes && block.opens) return text + (block.row > before.row ? "\n" : "") + own
    return spaced(text, own)
  }, "")
}

function spaced(left: string, right: string) {
  if (!left || !right) return left + right
  if (left.endsWith(" ") && right.startsWith(" ")) return left + right.slice(1)
  if (/\s$/.test(left) || /^\s/.test(right)) return left + right
  return `${left} ${right}`
}
