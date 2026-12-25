import type { PacerReviewWaiting } from "@opencode/client"
import type { BoxRenderable, MouseEvent } from "@opentui/core"
import { createMemo, createSignal, For, onCleanup, Show, createEffect, on } from "solid-js"
import { useSidebarState } from "../context/sidebar-state"
import { useTheme } from "../context/theme"
import { Keymap } from "../context/keymap"
import { useRoute } from "../context/route"
import { useDialog } from "../ui/dialog"
import { openReview } from "./open"
import { cut } from "./parts"
import { useReview } from "./store"

// openforge (the workspace's spec `docs/specs/review-in-openforge.md`, section 3): the sidebar's Review section, under
// the usage bars: the tasks and steps waiting for the person's review that this chat or the chats under it made or handed
// in, with or without items, the one waiting longest first. A click opens one; Ctrl+X Shift+R the first. No section while
// none waits; while CLIProxyPacer doesn't answer, the last list dimmed with its time, or a line that it couldn't be read.

type Item = PacerReviewWaiting["items"][number]

/** What names a line, the loudest first: the step that alone waits, else the task with how many of its steps do. */
export function namesOf(item: Item): { readonly name: string; readonly steps?: string; readonly task?: string } {
  const step = item.step ?? (item.task.parent ? item.task : undefined)
  if (step) return { name: step.title, task: item.step ? item.task.title : item.task.parent!.title }
  return { name: item.task.title, ...((item.steps ?? 0) > 1 ? { steps: `${item.steps} steps` } : {}) }
}

/** The fewest columns a step's task is worth being named in. */
const TASK_COLUMNS = 6

/** A line in `width` columns: its age, and its count or that there is a note to read, always whole; the task goes first. */
export function lineOf(item: Item, age: string, width: number) {
  const { name, steps, task } = namesOf(item)
  const tail = ` ${item.waiting === 0 ? "note" : item.waiting} · ${age}`
  const beside = steps ? ` ${steps}` : ""
  const room = Math.max(1, width - tail.length - beside.length)
  const shown = cut(name, room)
  const left = room - shown.length - 1
  const parent = task && shown === name && left >= Math.min(TASK_COLUMNS, task.length) ? ` ${cut(task, left)}` : ""
  return { name: shown, soft: `${beside}${parent}`, tail, whole: shown === name && (!task || parent === ` ${task}`) }
}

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
    <Show
      when={items().length > 0}
      fallback={
        <Show when={review?.unread(props.sessionID)}>
          <text fg={theme.text.muted} wrapMode="none">
            Reviews couldn't be read
          </text>
        </Show>
      }
    >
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
              const [hovered, setHovered] = createSignal(false)
              let row: BoxRenderable | undefined
              // The card with the whole names lies over the lines below, which stay theirs: it goes once he is on them.
              const mine = (event: MouseEvent) => event.y === row?.screenY
              const line = createMemo(() => lineOf(item, waited(item.since, review?.now() ?? Date.now()), room()))
              // Read anew: the list's rows stay as it changes, so another review can come to stand in this one.
              const names = createMemo(() => namesOf(item))
              return (
                <box
                  ref={(box: BoxRenderable) => (row = box)}
                  flexDirection="row"
                  justifyContent="space-between"
                  zIndex={hovered() ? 1 : 0}
                  onMouseOver={(event: MouseEvent) => setHovered(mine(event))}
                  onMouseMove={(event: MouseEvent) => setHovered(mine(event))}
                  onMouseOut={() => setHovered(false)}
                  onMouseUp={(event: MouseEvent) => {
                    if (!mine(event)) return
                    openReview(dialog, {
                      sessionID: props.sessionID,
                      task: item.task.id,
                      list: items().map((one) => one.task.id),
                    })
                  }}
                >
                  <text fg={fg()} wrapMode="none">
                    {line().name}
                    <span style={{ fg: theme.text.muted }}>{line().soft}</span>
                  </text>
                  <text fg={theme.text.muted} wrapMode="none" flexShrink={0}>
                    {line().tail}
                  </text>
                  {/* Cut names whole while the pointer is on the line; under it, as a card below the pointer itself would
                      take the line from it, and go, and come again. */}
                  <Show when={hovered() && !line().whole}>
                    <box position="absolute" top={1} left={0} right={0} backgroundColor={theme.background.raised.high}>
                      <text fg={theme.text.base} wrapMode="word">
                        {names().name}
                        <span style={{ fg: theme.text.muted }}>
                          {names().steps ? ` ${names().steps}` : names().task ? ` in ${names().task}` : ""}
                        </span>
                      </text>
                    </box>
                  </Show>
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
