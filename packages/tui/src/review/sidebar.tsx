import { createMemo, For, onCleanup, Show, createEffect, on } from "solid-js"
import { useSidebarState } from "../context/sidebar-state"
import { useTheme } from "../context/theme"
import { Keymap } from "../context/keymap"
import { useRoute } from "../context/route"
import { useDialog } from "../ui/dialog"
import { openReview } from "./open"
import { useReview } from "./store"

// openforge (the workspace's spec `docs/specs/review-in-openforge.md`, section 3): the sidebar's Review section, under
// the usage bars: the tasks waiting for the person's review that this chat or the chats under it made or handed in,
// the one waiting longest first. A click opens one; Ctrl+X Shift+R the first. No section while none waits; while
// CLIProxyPacer doesn't answer, the last list dimmed with its time.

function waited(since: number, now: number) {
  const minutes = Math.max(0, Math.round((now - since) / 60_000))
  if (minutes < 60) return `${minutes}m`
  const hours = Math.round(minutes / 60)
  return hours < 48 ? `${hours}h` : `${Math.round(hours / 24)}d`
}

function clock(at: number) {
  const date = new Date(at)
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`
}

export function SidebarReview(props: { sessionID: string; width: number }) {
  const review = useReview()
  const theme = useTheme()
  const dialog = useDialog()
  const sidebar = useSidebarState()
  const open = () => sidebar.open(props.sessionID, "review")

  createEffect(
    on([() => props.sessionID, () => review?.on()], ([sessionID, on]) => {
      if (!review || !on) return
      onCleanup(review.watch(sessionID))
    }),
  )

  const held = () => review?.waiting(props.sessionID)
  const items = createMemo(() => held()?.list.items ?? [])
  const stale = () => held()?.failed === true
  const fg = () => (stale() ? theme.text.muted : theme.text.base)
  // The sidebar's padding and the scrollbar's column: what a line has.
  const room = () => Math.max(10, props.width - 5)

  return (
    <Show when={items().length > 0}>
      <box>
        <box
          flexDirection="row"
          gap={1}
          onMouseDown={() => {
            void sidebar.set(props.sessionID, { review: !open() }).catch(() => undefined)
          }}
        >
          <text fg={theme.text.base}>{open() ? "▼" : "▶"}</text>
          <text fg={theme.text.base} wrapMode="none">
            <b>Review</b>
            <span style={{ fg: theme.text.muted }}>
              {" "}
              {items().length} waiting{stale() ? ` · as of ${clock(held()!.asOf)}` : ""}
            </span>
          </text>
        </box>
        <Show when={open()}>
          <For each={items()}>
            {(item) => {
              const tail = () => ` ${item.waiting} · ${waited(item.since, review?.now() ?? Date.now())}`
              const title = () => {
                const space = room() - tail().length
                return item.task.title.length <= space
                  ? item.task.title
                  : `${item.task.title.slice(0, Math.max(1, space - 1))}…`
              }
              return (
                <box
                  flexDirection="row"
                  justifyContent="space-between"
                  onMouseUp={() =>
                    openReview(dialog, {
                      sessionID: props.sessionID,
                      task: item.task.id,
                      list: items().map((one) => one.task.id),
                    })
                  }
                >
                  <text fg={fg()} wrapMode="none">
                    {title()}
                  </text>
                  <text fg={theme.text.muted} wrapMode="none" flexShrink={0}>
                    {tail()}
                  </text>
                </box>
              )
            }}
          </For>
        </Show>
      </box>
    </Show>
  )
}

/**
 * Ctrl+X Shift+R: opens the review waiting longest for the shown chat's tree, while CLIProxyPacer serves reviews and
 * nothing else is open over the chat. Mounted once, in App.
 */
export function ReviewKeys() {
  const review = useReview()
  const dialog = useDialog()
  const route = useRoute()
  const chat = () => (route.data.type === "session" ? route.data.sessionID : undefined)
  // The shown chat's list is read whether its sidebar shows or not, so the key always has it.
  createEffect(
    on([chat, () => review?.on()], ([sessionID, on]) => {
      if (!review || !on || !sessionID) return
      onCleanup(review.watch(sessionID))
    }),
  )
  Keymap.createLayer(() => ({
    mode: "global",
    commands: [
      {
        id: "pacer.review.open",
        title: "Open the review waiting longest for this chat",
        group: "CLIProxyPacer",
        enabled: review?.on() === true && chat() !== undefined && dialog.stack.length === 0,
        run() {
          const sessionID = chat()
          const items = sessionID ? (review?.waiting(sessionID)?.list.items ?? []) : []
          const first = items[0]
          if (!sessionID || !first) return
          openReview(dialog, { sessionID, task: first.task.id, list: items.map((one) => one.task.id) })
        },
      },
    ],
  }))
  return null
}
