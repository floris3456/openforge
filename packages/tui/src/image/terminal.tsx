import type { CliRenderer } from "@opentui/core"
import { batch, createContext, createSignal, useContext, type ParentProps } from "solid-js"
import { GAP_MS } from "../passthrough-writer"
import { createTmuxPassthrough } from "../tmux-passthrough"
import { showsPlaceholders, type TmuxClient } from "../tmux-terminal"
import { imageIDs, passthrough, remove, transmit, type ImageNumber, type Pixels } from "./placeholder"

// openforge (spec image-view): where the TUI's images go. Inside tmux, when the terminal attached to it draws Kitty
// graphics through Unicode placeholders, images go to it through the renderer's own ordered output, so a frame is never
// cut by them. They go again whenever the terminal may have lost them: a resize (a client of another size attached), a
// focus change (a client attached, or the window or pane switched back) and tmux's word on the terminal's theme (below).
// Then tmux is asked again, so the images follow the client attached now: its terminal and its cell size. A TUI that can't ask tmux (no TMUX, as through `docker exec`
// or ssh from a tmux pane) asks the terminal behind it instead, through tmux's passthrough (../tmux-passthrough), at
// once and then on the same events. Everywhere else OpenTUI draws images itself.
//
// At the end of a frame tmux marks the pane to be drawn anew, and until it has done so it drops every piece of an image
// it reads. It puts that off until the terminal has read all that went before (tmux 3.7c, input.c and server-client.c).
// One piece lost of an image's many leaves its place empty. So a frame waits for the images going out, and after a frame
// the next image waits for the terminal's answer to a question for a palette colour. tmux writes that question behind all
// the terminal still has to read, and hands its answer to the pane that asked, whichever is active (tmux 3.6 and later,
// input_add_request in input.c). Three other ways did harm (workspace task d930g1095e70): asked whether it has an image,
// the terminal's answer is typed by tmux into the active pane, which may be another program's; an image sent twice
// blinks, as its first piece takes the old one away; and no fixed wait was long enough on a busy machine.

// A client that attaches changes neither size nor focus when it has the session's size and tmux's focus-events are off.
// But tmux asks its terminal for its name, then its colours, and tells every pane whether they are light or dark once
// that is known anew (tmux 3.6 and later, window_pane_send_theme_update in window.c; OpenTUI turns these reports on). An
// older tmux tells nothing: there the first key asks, which nobody can press unattached.

export type Cell = { readonly width: number; readonly height: number }

/** An image as the terminal gets it: its pixels and the placement of `columns` × `rows` cells they are fitted to. */
export type Shown = { readonly pixels: Pixels; readonly columns: number; readonly rows: number }

export type ImageTerminal = {
  /** Whether images are drawn with placeholders, now; otherwise OpenTUI draws them its own way. */
  readonly placeholders: boolean
  /** The terminal's cell in pixels. */
  readonly cell: () => Cell
  /** Puts an image in the terminal under `number`, replacing what it had there, and again after a resize or focus. */
  readonly show: (number: ImageNumber, image: Shown) => void
  /** Takes the image under `number` out of the terminal. */
  readonly hide: (number: ImageNumber) => void
}

/** The renderer's ordered output: `write` copies all bytes or refuses them under pressure; `idle` waits it out. */
export type ImageOutput = { readonly write: (bytes: Uint8Array) => boolean; readonly idle: () => Promise<void> }

/** The cell size when neither tmux nor the terminal tells it. */
export const DEFAULT_CELL: Cell = { width: 9, height: 20 }

/** How long after a resize or focus change the images go again, so a burst of them sends once. */
const SETTLE_MS = 50

/** The cell tmux gives a window none of whose clients told it theirs (`DEFAULT_XPIXEL`, `DEFAULT_YPIXEL`). */
const MADE_UP_CELL: Cell = { width: 16, height: 32 }

type Event = "resize" | "focus" | "blur" | "capabilities" | "frame"

/**
 * What of the renderer the image terminal reads: its frames, its resize, focus and capability events, its colours,
 * whether it runs inside tmux, its pixel size, and its input, where answers through tmux's passthrough come back and
 * keys show that its pane is the active one.
 */
type Renderer = {
  on(event: Event, listener: () => void): unknown
  off(event: Event, listener: () => void): unknown
  readonly capabilities: Pick<NonNullable<CliRenderer["capabilities"]>, "ansi256" | "multiplexer"> | null
  readonly resolution: { readonly width: number; readonly height: number } | null
  readonly terminalWidth: number
  readonly terminalHeight: number
  setFrameCallback(callback: () => Promise<void>): void
  removeFrameCallback(callback: () => Promise<void>): void
  prependInputHandler(handler: (sequence: string) => boolean): void
  removeInputHandler(handler: (sequence: string) => boolean): void
  readonly keyInput: {
    on(event: "keypress" | "paste", listener: () => void): unknown
    off(event: "keypress" | "paste", listener: () => void): unknown
  }
}

export function createImageTerminal(input: {
  readonly renderer: Renderer
  readonly output?: ImageOutput
  /** What tmux said about its client when the TUI started; undefined outside tmux, or when tmux couldn't be asked. */
  readonly client?: TmuxClient
  /** Asks tmux again, when the terminal may have changed. */
  readonly ask?: () => Promise<TmuxClient | undefined>
  /** How long after a resize or focus change the images go again; tests shorten it. */
  readonly settleMs?: number
  /** How long a question through tmux's passthrough waits for its answers; tests shorten it. */
  readonly passthroughMs?: number
  /** How long the question whether the terminal has read everything waits for its answer; tests shorten it. */
  readonly readMs?: number
}): ImageTerminal & { readonly drained: () => Promise<void>; readonly dispose: () => void } {
  const output = input.output
  const [client, setClient] = createSignal(input.client)
  const [version, setVersion] = createSignal(0)
  const shown = new Map<string, { readonly number: ImageNumber; readonly image: Shown; readonly ids: number[] }>()
  let queue = Promise.resolve()
  let timer: ReturnType<typeof setTimeout> | undefined
  let again: Promise<void> = Promise.resolve()
  let through: ReturnType<typeof createTmuxPassthrough> | undefined

  const placeholders = () => {
    const current = client()
    return Boolean(output && current?.passthrough && current.graphics !== false && showsPlaceholders(current.termtype))
  }

  const cell = () => {
    version()
    const known = client()?.cell
    if (known) return known
    const resolution = input.renderer.resolution
    const columns = input.renderer.terminalWidth
    const rows = input.renderer.terminalHeight
    if (!resolution || resolution.width <= 0 || resolution.height <= 0 || columns <= 0 || rows <= 0) return DEFAULT_CELL
    const found = { width: resolution.width / columns, height: resolution.height / rows }
    // Inside tmux the terminal's pixel size is tmux's answer: real once a client told tmux its cell (tmux 3.6 and later
    // ask a terminal whose pty doesn't say), made up for a window whose clients didn't, as ones that came in by
    // `docker exec` to an older tmux.
    const inside = input.client !== undefined || through !== undefined
    if (inside && found.width === MADE_UP_CELL.width && found.height === MADE_UP_CELL.height) return DEFAULT_CELL
    return found
  }

  /** Sends the sequences in their turn, as they are then. */
  const send = (sequences: () => readonly string[]) => {
    if (!output) return
    queue = queue
      .then(async () => {
        const bytes = sequences().map((sequence) => Buffer.from(passthrough(sequence), "latin1"))
        await writeAll(output, bytes, apart)
      })
      .catch(() => {})
      .then(() => {
        flowing = false
      })
  }

  /** Whether an image's pieces are going out now, or wait for the terminal. */
  let flowing = false
  /** Whether a frame began since the terminal last had read everything. */
  let framed = false
  /** The frame being drawn: when it began, and what tells that it is out. Its event comes only after its bytes. */
  let drawing: { readonly from: number; readonly out: PromiseWithResolvers<void> } | undefined
  const onFrame = () => {
    framed = true
    drawing?.out.resolve()
    drawing = undefined
  }
  /** Resolves once the last frame is out and tmux has drawn it; frames without end hold nothing up for good. */
  const apart = async () => {
    flowing = true
    for (let attempt = 0; framed && attempt < RETRIES; attempt++) {
      // One that turned out to have nothing to draw has no event.
      const left = drawing ? drawing.from + DRAW_MS - performance.now() : 0
      if (drawing && left > 0) await Promise.race([drawing.out.promise, Bun.sleep(left)])
      framed = false
      await output?.idle()
      await read()
    }
  }
  /** Before each frame: lets the images going out go first, but not for long; from then on none goes until it is out. */
  const hold = async () => {
    const until = performance.now() + HOLD_MS
    for (let left = HOLD_MS; flowing && left > 0; left = until - performance.now()) {
      await Promise.race([queue, Bun.sleep(left)])
    }
    framed = true
    drawing = { from: performance.now(), out: Promise.withResolvers<void>() }
  }

  let answered: (() => void) | undefined
  /** The questions left before it counts as a tmux that doesn't pass them on; an answer lifts that. */
  let left = ASKS
  /** Resolves once the terminal has read all that was written; where it never answers, after a quiet gap. */
  const read = async () => {
    for (let attempt = 0; attempt < ASKS && left > 0; attempt++) {
      const { promise, resolve } = Promise.withResolvers<boolean>()
      answered = () => resolve(true)
      const timer = setTimeout(() => resolve(false), input.readMs ?? READ_MS)
      const found = output?.write(Buffer.from(READ_QUESTION, "latin1")) && (await promise)
      clearTimeout(timer)
      answered = undefined
      if (found) {
        left = Infinity
        return
      }
      left--
    }
    await Bun.sleep(GAP_MS)
  }
  const onAnswer = (sequence: string) => {
    if (!sequence.startsWith(READ_ANSWER)) return false
    answered?.()
    return true
  }

  const show = (number: ImageNumber, image: Shown) => {
    if (!placeholders()) return
    const ids = imageIDs(number, input.renderer.capabilities?.ansi256 === true)
    const entry = { number, image, ids }
    shown.set(key(number), entry)
    // Replaced or gone by its turn, as under a drag, it doesn't go at all.
    send(() =>
      shown.get(key(number)) === entry
        ? ids.flatMap((id) => transmit(id, image.pixels, image.columns, image.rows))
        : [],
    )
  }

  const hide = (number: ImageNumber) => {
    const entry = shown.get(key(number))
    if (!entry) return
    shown.delete(key(number))
    send(() => entry.ids.map(remove))
  }

  const resend = async () => {
    left = Math.max(left, ASKS)
    learn(await (through ? through.ask() : input.ask?.()))
  }

  /** Takes what is known of the client now, and sends the images again. */
  const learn = (next: TmuxClient | undefined) => {
    const before = { placeholders: placeholders(), cell: cell() }
    batch(() => {
      if (next) setClient(next)
      setVersion((value) => value + 1)
    })
    // Another terminal or cell size: each image's view draws it the new way, or fits it again, and shows it itself.
    const after = cell()
    if (placeholders() !== before.placeholders) return
    if (after.width !== before.cell.width || after.height !== before.cell.height) return
    shown.forEach((entry) => show(entry.number, entry.image))
  }

  /** Whether a key has asked since anything else did: a client whose terminal has no name is asked for once. */
  let keyed = false
  const event = () => {
    keyed = false
    changed()
  }
  const onTheme = (sequence: string) => {
    if (!THEME.test(sequence)) return false
    through?.doubt()
    event()
    return false
  }
  const onKey = () => {
    if (through || keyed || client()?.termtype !== "") return
    keyed = true
    changed()
  }
  const changed = () => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      again = resend()
    }, input.settleMs ?? SETTLE_MS)
  }

  const watch = () => {
    input.renderer.setFrameCallback(hold)
    input.renderer.on("frame", onFrame)
    input.renderer.prependInputHandler(onAnswer)
    input.renderer.prependInputHandler(onTheme)
    input.renderer.on("resize", event)
    input.renderer.on("focus", event)
    input.renderer.keyInput.on("keypress", onKey)
    input.renderer.keyInput.on("paste", onKey)
  }

  // Without tmux's answer, once OpenTUI knows it runs inside tmux (from TERM, or from tmux's own answer to XTVERSION,
  // which can come after the start), the terminal behind tmux is asked through the passthrough, at once.
  const enter = () => {
    if (through || input.renderer.capabilities?.multiplexer !== "tmux") return
    input.renderer.off("capabilities", enter)
    through = createTmuxPassthrough({
      renderer: input.renderer,
      send: (sequence) => send(() => [sequence]),
      again: changed,
      late: learn,
      limitMs: input.passthroughMs,
    })
    watch()
    again = resend()
  }

  // Inside tmux only, where the client attached may change.
  if (input.client && output) watch()
  if (!input.client && output) {
    input.renderer.on("capabilities", enter)
    enter()
  }

  return {
    get placeholders() {
      return placeholders()
    },
    cell,
    show,
    hide,
    /** Resolves once a pending re-send and every write so far went out. */
    drained: () => again.then(() => queue),
    dispose: () => {
      if (timer) clearTimeout(timer)
      through?.dispose()
      input.renderer.off("capabilities", enter)
      input.renderer.off("resize", event)
      input.renderer.off("focus", event)
      input.renderer.keyInput.off("keypress", onKey)
      input.renderer.keyInput.off("paste", onKey)
      input.renderer.off("frame", onFrame)
      input.renderer.removeFrameCallback(hold)
      input.renderer.removeInputHandler(onAnswer)
      input.renderer.removeInputHandler(onTheme)
    },
  }
}

const context = createContext<ImageTerminal>()

export function ImageTerminalProvider(props: ParentProps<{ value: ImageTerminal }>) {
  return <context.Provider value={props.value}>{props.children}</context.Provider>
}

/** The TUI's image terminal; without one, OpenTUI draws every image. */
export function useImageTerminal(): ImageTerminal {
  return useContext(context) ?? FALLBACK
}

const FALLBACK: ImageTerminal = {
  placeholders: false,
  cell: () => DEFAULT_CELL,
  show: () => {},
  hide: () => {},
}

function key(number: ImageNumber) {
  return `${number.high}:${number.index}`
}

/**
 * Writes each sequence whole and in order, waiting while the renderer's output is full. It never fills it by itself: what
 * the renderer has to say meanwhile, such as the window's title, throws when it finds no room.
 */
async function writeAll(output: ImageOutput, bytes: readonly Uint8Array[], apart: () => Promise<void>) {
  let ahead = 0
  for (const chunk of bytes) {
    if (ahead + chunk.length > AHEAD) {
      ahead = 0
      await output.idle()
    }
    ahead += chunk.length
    await apart()
    // Output that stays refused after it went idle (a suspended or closing terminal) drops the image.
    for (let attempt = 0; !output.write(chunk); attempt++) {
      if (attempt === RETRIES) return
      await output.idle()
    }
  }
}

const RETRIES = 50

/** The most bytes of images that wait in the renderer's output at once. */
const AHEAD = 65_536

/** The longest a frame waits for the images going out, or for the terminal to read what is before them. */
const HOLD_MS = 500
/** The longest an image waits for a frame that has begun to be out. */
const DRAW_MS = 200

/** tmux's word that the terminal's colours are dark (1) or light (2). */
const THEME = /^\x1b\[\?997;[12]n$/

/** The question whose answer shows that the terminal has read everything before it: the last colour of its palette. */
const READ_ANSWER = "\x1b]4;255;"
const READ_QUESTION = `${READ_ANSWER}?\x1b\\`
/** How long an answer may take: tmux drops one that comes after 500 ms. */
const READ_MS = 550
/** How often it is asked for one image, and in all while no answer ever came, as from a tmux before 3.6. */
const ASKS = 3
