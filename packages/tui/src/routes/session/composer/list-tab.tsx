import { TextAttributes, type ScrollBoxRenderable } from "@opentui/core"
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show, useContext, type JSX } from "solid-js"
import { Keymap } from "../../../context/keymap"
import { useTheme } from "../../../context/theme"
import { useDialog } from "../../../ui/dialog"
import { openRowHelp, type RowHelpContent } from "../../../ui/row-help"
import { useTerminalDimensions } from "../../../util/terminal-dimensions"
import { context as sessionContext } from "../render-context"
import { COMPOSER_FRAME } from "./bar"
import { useComposerTab, type ComposerHint } from "./context"
import { followCursor } from "./follow"

/** What a row is drawn with: its columns, and its text's colours, which the row under the cursor changes. */
export type RowInk = {
  readonly width: () => number
  readonly active: () => boolean
  readonly fg: () => ReturnType<typeof useTheme>["text"]["base"]
  readonly soft: () => ReturnType<typeof useTheme>["text"]["base"]
}

/**
 * openforge: a toolbar tab that lists what came in, the newest first, a line each. It opens on the newest and stays on
 * it as others come; moved to another, the cursor stays with that one. Enter or a click opens it.
 */
export function ListTab<Entry extends { readonly id: string }>(props: {
  tab: string
  label: string
  /** The keys' commands: `composer.<command>.up`, `.down` and `.select`. */
  command: "reply" | "review"
  entries: readonly Entry[]
  /** A line over the list, which stays as the list scrolls. */
  head?: JSX.Element
  /** Said beside the list's own keys. */
  hints?: readonly ComposerHint[]
  /** Said in place of the list while it is empty. */
  empty: string
  open: (entry: Entry) => void
  help: (entry: Entry) => RowHelpContent
  children: (entry: Entry, ink: RowInk) => JSX.Element
}) {
  const composer = useComposerTab()
  const theme = useTheme()
  const dialog = useDialog()
  const shortcuts = Keymap.useShortcuts()
  const [held, setHeld] = createSignal<string>()
  let scroll: ScrollBoxRenderable | undefined

  const active = () => composer.active(props.tab)
  const index = createMemo(() =>
    Math.max(
      0,
      props.entries.findIndex((entry) => entry.id === held()),
    ),
  )
  const selected = () => props.entries[index()]
  const moveTo = (next: number) => setHeld(next === 0 ? undefined : props.entries[next]?.id)

  onMount(() => {
    onCleanup(
      composer.register({
        id: props.tab,
        label: props.label,
        hints: () => [
          ...(selected()
            ? [
                { label: "open", shortcut: shortcuts.get(`composer.${props.command}.select`) ?? "" },
                { label: "help", shortcut: shortcuts.get("row.help") ?? "" },
              ]
            : []),
          ...(props.hints ?? []),
        ],
      }),
    )
  })
  createEffect(() => {
    if (!active()) setHeld(undefined)
  })
  followCursor({ active, selected: index, scroll: () => scroll })
  const session = useContext(sessionContext)
  const dimensions = useTerminalDimensions()
  // The frame has the row's indent; its last column stays free.
  const width = () => (session?.width ?? dimensions().width - 4) - COMPOSER_FRAME - 1

  Keymap.createLayer(() => ({
    mode: "composer",
    enabled: active,
    priority: 1,
    commands: [
      {
        id: `composer.${props.command}.up`,
        title: `Previous ${props.command}`,
        group: "Composer",
        run() {
          if (index() === 0) return composer.close()
          moveTo(index() - 1)
        },
      },
      {
        id: `composer.${props.command}.down`,
        title: `Next ${props.command}`,
        group: "Composer",
        run() {
          if (props.entries.length > 0) moveTo((index() + 1) % props.entries.length)
        },
      },
      {
        id: `composer.${props.command}.select`,
        title: `Open the ${props.command}`,
        group: "Composer",
        run() {
          const entry = selected()
          if (entry) props.open(entry)
        },
      },
      {
        id: "row.help",
        title: `Show help for the ${props.command}`,
        group: "Composer",
        run() {
          const entry = selected()
          if (entry) openRowHelp(dialog, props.help(entry))
        },
      },
    ],
  }))

  return (
    <Show when={active()}>
      {props.head}
      <scrollbox scrollbarOptions={{ visible: false }} ref={(value: ScrollBoxRenderable) => (scroll = value)}>
        <For each={props.entries} fallback={<text fg={theme.text.muted}> {props.empty}</text>}>
          {(entry, at) => {
            const lit = createMemo(() => at() === index())
            const ink: RowInk = {
              active: lit,
              fg: () => (lit() ? theme.text.action.primary.focused : theme.text.action.primary.base),
              width,
              soft: () => (lit() ? theme.text.action.primary.focused : theme.text.muted),
            }
            return (
              <box
                flexDirection="row"
                gap={1}
                height={1}
                paddingLeft={1}
                paddingRight={1}
                backgroundColor={lit() ? theme.background.action.primary.focused : theme.background.action.primary.base}
                onMouseMove={() => moveTo(at())}
                onMouseUp={() => props.open(entry)}
              >
                {props.children(entry, ink)}
              </box>
            )
          }}
        </For>
      </scrollbox>
    </Show>
  )
}

/** A row's text, bold under the cursor. */
export const rowWeight = (ink: RowInk) => (ink.active() ? TextAttributes.BOLD : undefined)
