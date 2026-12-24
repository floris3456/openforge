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
import { RequestsTab } from "./requests-tab"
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
    select: tabs.setActive,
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
      <box flexShrink={0} visible={props.open}>
        <box
          {...SplitBorder}
          border={["left"]}
          borderColor={theme.border.base}
          backgroundColor={theme.background.raised.base}
          paddingLeft={1}
          paddingRight={2}
          paddingTop={1}
          paddingBottom={1}
        >
          <box gap={1}>
            <box flexDirection="row" justifyContent="space-between" paddingLeft={1}>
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
            <SubagentsTab sessionID={props.sessionID} />
            <ShellTab sessionID={props.sessionID} />
            <JobsTab sessionID={props.sessionID} />
            <Show when={props.terminals}>
              <TerminalsTab sessionID={props.sessionID} visibleTerminalID={props.visibleTerminalID} />
            </Show>
            <RequestsTab sessionID={props.sessionID} />
            <box flexDirection="row" gap={2} paddingLeft={1} flexShrink={0}>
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
