import type { PacerActiveTasks } from "@opencode/client"
import { BoxRenderable } from "@opentui/core"
import { Portal } from "@opentui/solid"
import { createEffect, createSignal, For, onCleanup, Show } from "solid-js"
import { useTheme } from "../context/theme"
import { useOpenLinked } from "../names/open"
import { useDialog } from "../ui/dialog"
import { stringWidth } from "../util/string-width"
import { useTerminalDimensions } from "../util/terminal-dimensions"
import { shorten } from "./names"
import { openReview } from "./open"
import { useReview, type Review } from "./store"

// openforge (the workspace's task kndbbxemjtaq): the sidebar's Tasks, under the Review and Questions lines: the active
// tasks of the chat and the chats under it, each with where its number is and where that is good enough, or what the
// person will see when it is done, or its steps; and under it, only once a lot went in, that nothing was shown. Names
// are cut to fit, numbers never; the mouse on a task shows all of it beside the sidebar, and a click opens it.

type Task = PacerActiveTasks["items"][number]

/** A number as it was written, whatever its decimals. */
const written = new Intl.NumberFormat("en-US", { maximumFractionDigits: 20 })
/** The sidebar's room for a line, until the list has measured its own. */
const ROOM = 37
/** What is said under a task's name stands in from it, so that the names stand out. */
const INDENT = 2
/** The widest the whole of a task is shown. */
const CARD = 54

/** How much went in, rounded down, in the two parts it breaks into where it doesn't fit one line. */
export const meterWords = (times: number) => [`${Math.floor(times)}× a normal result, `, "nothing shown yet"] as const

export function SidebarTasks(props: { sessionID: string }) {
  const review = useReview()
  return <Show when={review?.on() && review}>{(review) => <List review={review()} sessionID={props.sessionID} />}</Show>
}

function List(props: { review: Review; sessionID: string }) {
  const theme = useTheme()
  const dialog = useDialog()
  const openLinked = useOpenLinked()
  const [width, setWidth] = createSignal(ROOM)
  const [hovered, setHovered] = createSignal<{ id: string; x: number; y: number }>()
  createEffect(() => onCleanup(props.review.list(props.sessionID)))
  const success = () => theme.text.feedback.success.base
  const tasks = () => props.review.tasks(props.sessionID) ?? []
  const whole = () => {
    const at = hovered()
    const task = at && tasks().find((task) => task.id === at.id)
    return task && { ...at, task }
  }
  const open = (task: Task) => {
    const { sessionID } = props
    openLinked(sessionID, task.id, () => openReview(dialog, { sessionID, task: task.id, linked: true }))
  }
  return (
    <Show when={tasks().length > 0}>
      <box
        onSizeChange={function (this: BoxRenderable) {
          setWidth(this.width)
        }}
      >
        <box flexDirection="row" justifyContent="space-between">
          <text fg={theme.text.base} wrapMode="none" flexShrink={0}>
            <b>Tasks</b>
          </text>
          <Show when={tasks().some((task) => task.number)}>
            <text fg={theme.text.muted} wrapMode="none">
              now → good enough
            </text>
          </Show>
        </box>
        <For each={tasks()}>
          {(task) => (
            <box
              onMouseOver={function (this: BoxRenderable) {
                setHovered({ id: task.id, x: this.screenX, y: this.screenY })
              }}
              onMouseOut={() => setHovered((at) => (at?.id === task.id ? undefined : at))}
              onMouseUp={() => open(task)}
            >
              <box flexDirection="row" justifyContent="space-between">
                <text fg={theme.text.base} wrapMode="none">
                  {shorten(task.title, Math.max(1, width() - stringWidth(standing(task).join("")) - 1))}
                </text>
                <text fg={task.number?.reached ? success() : theme.text.muted} wrapMode="none" flexShrink={0}>
                  {standing(task)[0]}
                  <b style={{ fg: task.number?.reached ? success() : theme.text.base }}>{standing(task)[1]}</b>
                  {standing(task)[2]}
                </text>
              </box>
              <Show when={!task.number && task.shows}>
                {(shows) => (
                  <text fg={theme.text.muted} wrapMode="none" paddingLeft={INDENT}>
                    {shorten(shows().replace(/\s+/g, " "), width() - INDENT)}
                  </text>
                )}
              </Show>
              <box paddingLeft={INDENT}>
                <Meter task={task} />
              </box>
            </box>
          )}
        </For>
      </box>
      <Show when={whole()}>{(at) => <Whole {...at()} />}</Show>
    </Show>
  )
}

/** What stands at the right of a task's name: what is before its number, the number, and what is after it. */
function standing(task: Task): readonly [string, string, string] {
  if (task.number)
    return [task.number.reached ? "✓ " : "", written.format(task.number.now), ` → ${written.format(task.number.good)}`]
  return ["", "", task.shows ? "" : stepsOf(task)]
}

const stepsOf = (task: Task) => (task.steps.total > 0 ? `${task.steps.done} of ${task.steps.total} steps` : "")

function Meter(props: { task: Task }) {
  const theme = useTheme()
  return (
    <Show when={props.task.meter}>
      {(meter) => (
        <box flexDirection="row" flexWrap="wrap">
          <For each={meterWords(meter().times)}>
            {(words) => (
              <text fg={theme.text.feedback.warning.base} wrapMode="none" flexShrink={0}>
                {words}
              </text>
            )}
          </For>
        </box>
      )}
    </Show>
  )
}

/** All of a task, beside its line in the sidebar, which stays free of it; under the line where the window is narrow. */
function Whole(props: { task: Task; x: number; y: number }) {
  const theme = useTheme()
  const dimensions = useTerminalDimensions()
  const [height, setHeight] = createSignal(1)
  // The sidebar's padding stands between them.
  const room = () => props.x - 2
  const beside = () => room() >= dimensions().width / 3
  const width = () => Math.min(CARD, beside() ? room() : dimensions().width)
  const left = () => (beside() ? room() - width() : dimensions().width - width())
  const top = () => Math.max(0, Math.min(beside() ? props.y : props.y + 1, dimensions().height - height()))
  const number = () => props.task.number
  return (
    <Portal
      ref={(container) => {
        if (!(container instanceof BoxRenderable)) return
        // Portal's wrapper otherwise follows the full-height app in root layout.
        container.position = "absolute"
        container.left = 0
        container.top = 0
        container.zIndex = 2000
      }}
    >
      <box
        position="absolute"
        left={left()}
        top={top()}
        width={width()}
        paddingX={1}
        backgroundColor={theme.background.raised.high}
        onSizeChange={function (this: BoxRenderable) {
          setHeight(this.height)
        }}
      >
        <text fg={theme.text.base}>
          <b>{props.task.title}</b>
        </text>
        <Show when={number()}>
          {(number) => (
            <text fg={number().reached ? theme.text.feedback.success.base : theme.text.base}>
              {number().reached ? "✓ " : ""}
              {`${written.format(number().from)} → ${written.format(number().now)}, good enough at ${written.format(number().good)}`}
            </text>
          )}
        </Show>
        <Show when={number()?.counts}>{(counts) => <text fg={theme.text.muted}>{counts()}</text>}</Show>
        <Show when={!number() && props.task.shows}>{(shows) => <text fg={theme.text.muted}>{shows()}</text>}</Show>
        <Show when={props.task.steps.total > 0}>
          <text fg={theme.text.muted}>
            {stepsOf(props.task)}
            {props.task.step ? ` done · now: ${props.task.step.title}` : " done"}
          </text>
        </Show>
        <Meter task={props.task} />
      </box>
    </Portal>
  )
}
