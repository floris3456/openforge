import { createContext, createEffect, createSignal, on, onCleanup, useContext, type Accessor } from "solid-js"
import { Keymap } from "../context/keymap"
import { useTheme } from "../context/theme"
import { useSidebarState } from "../context/sidebar-state"
import { SESSION_CONTENT_MIN_WIDTH, SESSION_SIDEBAR_MAX_WIDTH, SESSION_SIDEBAR_WIDTH } from "../ui/layout"
import { createPaneResize } from "../ui/pane-resize"

// openforge: the sidebar's width (workspace spec sidebar-width). Its left edge is dragged as a docked panel's is, a
// double click putting the default back; Ctrl+X Shift+B starts a resize by keys, where ← widens and → narrows it and
// each press is kept at once, as a change in Settings is, so Enter and Esc both only end it. Kept per chat on this
// client (context/sidebar-state.ts), 30 to 72 columns, and never so wide that the session keeps fewer than its 44.

export const SIDEBAR_MIN_WIDTH = 30
const STEP = 2
const MODE = "sidebar-resize"

/** The width the sidebar is shown at for `width` as set, beside a session pane of `available` columns. */
export function clampSidebarWidth(width: number, available: number) {
  return Math.max(SIDEBAR_MIN_WIDTH, Math.min(width, SESSION_SIDEBAR_MAX_WIDTH, available - SESSION_CONTENT_MIN_WIDTH))
}

const Resizing = createContext<Accessor<boolean>>(() => false)

/** Gives the chat's screen whether its sidebar is resized by keys, for the line of hints. */
export const SidebarResizingProvider = Resizing.Provider

/** Whether the sidebar of the chat on screen is resized by keys: the line of hints says how. */
export function useSidebarResizing() {
  return useContext(Resizing)
}

/** The line of hints while the sidebar is resized by keys: the prompt's, or the composer's in its place. */
export function SidebarResizeHint() {
  const theme = useTheme()
  return (
    <text fg={theme.text.base} wrapMode="none" truncate flexShrink={1}>
      ← →<span style={{ fg: theme.text.muted }}> width · </span>Enter or Esc
      <span style={{ fg: theme.text.muted }}> done</span>
    </text>
  )
}

export function createSidebarWidth(props: {
  sessionID: Accessor<string>
  /** The columns of the session and its right pane, the vertical tabs left out. */
  available: Accessor<number>
  /** The window's columns: the sidebar lies against its right edge. */
  columns: Accessor<number>
  /** Whether the sidebar shows, beside the session or over it. */
  shown: Accessor<boolean>
  /** Whether a dialog has the keys. */
  dialog: Accessor<boolean>
}) {
  const state = useSidebarState()
  // The width last kept here, until the store has it: a press while the previous one is still being written must not
  // see the store's older width, nor bring it back on screen. The writes go one after another, in the order of the
  // presses: the storage's file lock lets a later one in first.
  const [kept, setKept] = createSignal<{ sessionID: string; width: number }>()
  let writes = Promise.resolve()
  const keep = (width: number) => {
    const change = { sessionID: props.sessionID(), width }
    setKept(change)
    writes = writes
      .then(() => state.set(change.sessionID, { width }))
      .catch((error) => console.error("Failed to keep the sidebar's width", error))
      .finally(() => {
        if (kept() === change) setKept(undefined)
      })
  }
  const resize = createPaneResize({
    value: () => {
      const width = kept()
      return width?.sessionID === props.sessionID() ? width.width : state.width(props.sessionID())
    },
    defaultValue: () => SESSION_SIDEBAR_WIDTH,
    clamp: (width) => clampSidebarWidth(width, props.available()),
    fromMouse: (event) => props.columns() - event.x - 1,
    contains: (event, width) => event.x >= props.columns() - width - 1 && event.x <= props.columns() - width,
    onCommit: keep,
    // The default as set, as a narrow window shows a wider width it keeps: a wider window shows it whole.
    onReset: () => keep(SESSION_SIDEBAR_WIDTH),
  })
  const [keys, setKeys] = createSignal(false)
  const keymap = Keymap.use()
  createEffect(() => {
    if (keys()) onCleanup(keymap.mode.push(MODE))
  })
  // A resize by keys ends with the sidebar, the chat or the keys going elsewhere.
  createEffect(() => {
    if (!props.shown() || props.dialog()) setKeys(false)
  })
  createEffect(on(props.sessionID, () => setKeys(false), { defer: true }))
  const step = (columns: number) => resize.commit(resize.size() + columns)
  // A command that returns false hands its key on to the next binding: Enter would send the prompt.
  const stop = () => {
    setKeys(false)
  }
  Keymap.createLayer(() => ({
    mode: MODE,
    priority: 10,
    enabled: keys,
    commands: [
      { bind: "left", title: "Widen sidebar", group: "Sidebar", run: () => step(STEP) },
      { bind: "right", title: "Narrow sidebar", group: "Sidebar", run: () => step(-STEP) },
      { bind: "return,escape", title: "Done resizing sidebar", group: "Sidebar", run: stop },
    ],
  }))
  return {
    resize,
    /** The width the sidebar is shown at. */
    size: resize.size,
    /** Whether it shows, beside the session or over it. */
    shown: props.shown,
    /** Whether it is resized by keys. */
    keys,
    /** Starts a resize by keys while the sidebar shows, or ends one. */
    toggle: () => {
      setKeys((value) => !value && props.shown())
    },
    /** Ends a resize by keys, as a click elsewhere does. */
    stop,
  }
}
