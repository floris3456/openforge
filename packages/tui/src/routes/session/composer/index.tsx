import { createEffect, createMemo, For, onCleanup, Show, useContext } from "solid-js"
import { TextAttributes } from "@opentui/core"
import { useTerminalDimensions } from "../../../util/terminal-dimensions"
import { useTheme } from "../../../context/theme"
import { SplitBorder } from "../../../ui/border"
import { Keymap } from "../../../context/keymap"
import { SubagentsTab } from "./subagents-tab"
import { ShellTab } from "./shell-tab"
import { JobsTab } from "./jobs-tab"
import { TerminalsTab } from "./terminals-tab"
import { RepliesTab } from "./replies-tab"
import { ReviewTab } from "./review-tab"
import { createToolbarHeight } from "./height"
import { ComposerContext } from "./context"
import { createComposerTabs } from "./tabs"
import { ActiveTab, COMPOSER_FRAME, composerBar } from "./bar"
import { context as sessionContext } from "../render-context"
import { SidebarResizeHint, useSidebarResizing } from "../../../component/sidebar-width"

export type ComposerProps = {
  sessionID: string
  open: boolean
  defaultTab?: string
  /** ↑ on a tab's top row, and a tab done with: the composer closes. */
  onClose?: () => void
  /** openforge: Escape, ctrl+c and its esc; `onClose` without it. */
  onEscape?: () => void
  terminals?: boolean
  visibleTerminalID?: string
}

export function Composer(props: ComposerProps) {
  const theme = useTheme()

  const tabs = createComposerTabs({ open: () => props.open, defaultTab: () => props.defaultTab })
  const tabList = tabs.list
  const height = createToolbarHeight(() => props.open)
  const activeTab = createMemo(() => tabList().find((t) => t.id === tabs.active()))
  const footerHints = createMemo(() => activeTab()?.hints?.() ?? [])
  const session = useContext(sessionContext)
  const dimensions = useTerminalDimensions()
  // openforge: while the sidebar is resized by keys, ← and → are its, and the hints say so (workspace spec sidebar-width).
  const sidebarResizing = useSidebarResizing()
  const bar = createMemo(() =>
    composerBar({
      width: (session?.width ?? dimensions().width - 4) - COMPOSER_FRAME,
      labels: tabList().map((t) => t.label),
      hints: footerHints(),
    }),
  )

  function close() {
    props.onClose?.()
  }

  function escape() {
    if (props.onEscape) return props.onEscape()
    close()
  }

  const ctx = {
    register: tabs.register,
    active(id: string) {
      return props.open && tabs.active() === id
    },
    rows: height.list,
    close,
  }

  const keymap = Keymap.use()
  createEffect(() => {
    if (!props.open) return
    const popMode = keymap.mode.push("composer")
    onCleanup(popMode)
  })

  const switchTab = (dir: number) => {
    const list = tabList()
    if (list.length <= 1) return
    const idx = list.findIndex((t) => t.id === tabs.active())
    tabs.setActive(list[(idx + dir + list.length) % list.length].id)
  }

  Keymap.createLayer(() => ({
    mode: "composer",
    enabled: () => props.open,
    priority: 1,
    commands: [
      { bind: "left", title: "Previous tab", group: "Composer", run: () => switchTab(-1) },
      { bind: "right", title: "Next tab", group: "Composer", run: () => switchTab(1) },
      { bind: "escape", title: "Close composer", group: "Composer", run: escape },
      { bind: "ctrl+c", title: "Close composer", group: "Composer", run: escape },
    ],
  }))

  return (
    <ComposerContext.Provider value={ctx}>
      <box flexShrink={0} height={height.rows()} visible={props.open}>
        <box
          {...SplitBorder}
          border={["left"]}
          borderColor={theme.border.base}
          backgroundColor={theme.background.raised.base}
          paddingLeft={1}
          paddingRight={2}
          paddingTop={1}
          height="100%"
        >
          <box height="100%">
            <box flexDirection="row" justifyContent="space-between" paddingLeft={1} height={1} flexShrink={0}>
              <Show
                when={tabList().length > 1 && bar().all}
                fallback={
                  <ActiveTab label={activeTab()?.label ?? tabList()[0]?.label ?? ""} more={tabList().length > 1} />
                }
              >
                <box flexDirection="row" gap={2}>
                  <For each={tabList()}>
                    {(t) => {
                      const isActive = createMemo(() => tabs.active() === t.id)
                      return (
                        <text
                          fg={isActive() ? theme.text.base : theme.text.muted}
                          attributes={isActive() ? TextAttributes.BOLD : undefined}
                          onMouseUp={() => tabs.setActive(t.id)}
                        >
                          {t.label}
                        </text>
                      )
                    }}
                  </For>
                </box>
              </Show>
              <text fg={theme.text.muted} onMouseUp={escape}>
                esc
              </text>
            </box>
            <box height={height.list()} flexShrink={0}>
              <SubagentsTab sessionID={props.sessionID} />
              <RepliesTab sessionID={props.sessionID} />
              <ShellTab sessionID={props.sessionID} />
              <JobsTab sessionID={props.sessionID} />
              <Show when={props.terminals}>
                <TerminalsTab sessionID={props.sessionID} visibleTerminalID={props.visibleTerminalID} />
              </Show>
              <ReviewTab sessionID={props.sessionID} />
            </box>
            <box flexDirection="row" gap={2} paddingLeft={1} height={1} flexShrink={0}>
              <Show when={sidebarResizing()}>
                <SidebarResizeHint />
              </Show>
              <For each={sidebarResizing() ? [] : bar().hints}>
                {(hint) => (
                  <text>
                    <span style={{ fg: theme.text.base }}>
                      <b>{hint.label}</b>{" "}
                    </span>
                    <span style={{ fg: theme.text.muted }}>{hint.shortcut}</span>
                  </text>
                )}
              </For>
              <Show when={bar().tabs && !sidebarResizing()}>
                <text>
                  <span style={{ fg: theme.text.base }}>
                    <b>tabs</b>{" "}
                  </span>
                  <span style={{ fg: theme.text.muted }}>←/→</span>
                </text>
              </Show>
            </box>
          </box>
        </box>
      </box>
    </ComposerContext.Provider>
  )
}
