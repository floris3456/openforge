import { createMemo, createSignal, For, Show, createEffect, onMount, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { CliRenderEvents, TextAttributes, ScrollBoxRenderable } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import type { SessionInfo } from "@opencode/client"
import { useRoute, useRouteData, type SessionRoute } from "../../../context/route"
import { useData } from "../../../context/data"
import { useClient } from "../../../context/client"
import { useTheme } from "../../../context/theme"
import { useStorage } from "../../../context/storage"
import { Locale } from "../../../util/locale"
import { Keymap } from "../../../context/keymap"
import { useComposerTab } from "./context"
import { useDialog } from "../../../ui/dialog"
import { openRowHelp } from "../../../ui/row-help"
import { withTimestampedFallback } from "@opencode/util/session-title-fallback"
import { useRetryWait } from "../../../util/retry-wait"
import { useTitleColour } from "../../../pacer/title-colour"
import { jobsBySession } from "../../../util/session"

interface SubagentEntry {
  sessionID: string
  agent: string
  title: string
  status: string
  // Running jobs in its tree. A subagent stays active while any of them runs.
  jobs: string[]
  // openforge (workspace spec `docs/specs/replies-to-parent.md`): it ended idle, nothing running, its reply without a
  // header: its parent was sent nothing.
  unsent: boolean
}

// The list's height in rows.
const ROWS = 5

// openforge (workspace spec `docs/specs/nested-agents.md`, section 3): the list holds the shown chat's own children, one
// level. Enter goes down into one, Backspace (and Escape, the session route's) goes up to the parent's list with the
// chat it came from selected, and ↑ on the top row closes the list (`onClose`: in a subagent's chat, its message box).

export function SubagentsTab(props: { sessionID: string }) {
  const renderer = useRenderer()
  const route = useRouteData("session")
  const data = useData()
  const client = useClient()
  const theme = useTheme()
  const navigate = useRoute().navigate
  const composer = useComposerTab()
  const shortcuts = Keymap.useShortcuts()
  const dialog = useDialog()
  const titleColour = useTitleColour()

  // openforge (task 6aghfbm2zdq2): the chat whose children the list holds. It is the route's, except between a key that
  // moves up or down the tree and the route's move, which remounts the whole session route (60-150 ms on a Planner
  // with hundreds of chats below it): the list shows where the key goes in the frame after it, and the chat follows.
  const [shown, setShown] = createSignal(props.sessionID)
  const session = createMemo(() => data.session.get(shown()))
  const [store, setStore] = createStore({ selected: 0 })
  // The session route remounts on navigation, so the filter lives in TUI memory and only ctrl+a changes it.
  const [filter, updateFilter] = useStorage().memory("subagents-filter", { initial: { active: true } })

  // A closed composer, or another tab, lists nothing, so it never reads every session (upstream 2.4).
  const children = createMemo(() =>
    composer.active("subagents") ? data.session.list().filter((child: SessionInfo) => child.parentID === shown()) : [],
  )
  const entries = createMemo<SubagentEntry[]>(() => {
    const owned = jobsBySession(data.job.list(data.session.root(shown())), (id) => data.session.get(id)?.parentID)
    return children()
      .map((child): SubagentEntry => {
        const title = withTimestampedFallback(child)
        const agentMatch = title.match(/@(\w+) subagent/)
        return {
          sessionID: child.id,
          agent: child.agent
            ? Locale.titlecase(child.agent)
            : agentMatch
              ? Locale.titlecase(agentMatch[1])
              : "Subagent",
          title: agentMatch ? title.replace(agentMatch[0], "").trim() || title : title,
          status: data.session.status(child.id),
          jobs: (owned.get(child.id) ?? []).map((job) => job.id),
          unsent: child.unsent === true,
        }
      })
      .filter((entry) => filter.active === (entry.status === "running" || entry.jobs.length > 0))
  })

  let selectedSessionID = ""
  let wasActive = false
  let scroll: ScrollBoxRenderable | undefined

  const selectedEntry = createMemo(() => entries()[store.selected])

  createEffect(() => {
    const active = composer.active("subagents")
    if (!active) {
      if (wasActive) {
        selectedSessionID = ""
        setStore("selected", 0)
      }
      wasActive = false
      return
    }
    const list = entries()
    if (selectedSessionID !== route.sessionID && list.length > 0) {
      const currentIdx = list.findIndex((e) => e.sessionID === route.subagent)
      const next = currentIdx >= 0 ? currentIdx : 0
      selectedSessionID = route.sessionID
      setStore("selected", next)
      centre(next)
    }
    wasActive = true
    if (store.selected >= list.length) moveTo(Math.max(0, list.length - 1))
  })

  function moveTo(next: number, center = false) {
    setStore("selected", next)
    scrollToIndex(next, center)
  }

  /**
   * Shows row `index` in the list's middle from the next frame on. Rows drawn since the last frame have no place yet;
   * the request goes with the next frame's layout, which places them. A callback after that layout (`afterLayout`) would
   * wait a frame more when a key lands while a frame is being prepared, and that frame would show the new rows at the
   * old offset.
   */
  function centre(index: number) {
    const entry = entries()[index]
    if (entry) scroll?.scrollChildIntoView(rowID(entry.sessionID), { align: "start", inset: Math.floor(ROWS / 2) })
  }

  function scrollToIndex(index: number, center: boolean) {
    if (!scroll) return
    if (center) {
      scroll.scrollTo(Math.max(0, index - Math.floor(scroll.viewport.height / 2)))
      return
    }
    if (index >= scroll.scrollTop + scroll.viewport.height) {
      scroll.scrollTo(index - scroll.viewport.height + 1)
    }
    if (index < scroll.scrollTop) {
      scroll.scrollTo(index)
      if (index === 0) scroll.scrollTo(0)
    }
  }

  /** One level up, to the parent's list with this agent selected; nothing in the top chat (spec nested-agents, 3.3). */
  function up() {
    const parentID = session()?.parentID
    if (parentID) go({ type: "session", sessionID: parentID, subagent: shown() })
  }

  let latest: object | undefined
  let pending: (() => void) | undefined
  let moving: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => {
    latest = undefined
    if (pending) renderer.off(CliRenderEvents.FRAME, pending)
    clearTimeout(moving)
  })
  /**
   * Lists the children of the chat `next` opens, with the agent it came from selected, and opens it once that frame is
   * drawn. Known children are listed before the next frame; a chat whose children were never loaded waits for them,
   * so its list never reads "No subagents" while they load.
   */
  function go(next: SessionRoute) {
    const move = {}
    latest = move
    void data.session
      .sync(next.sessionID, { children: true })
      .catch(() => undefined)
      .then(() => {
        if (latest !== move) return
        // The selection is made here, so the effect above does not make the route's first one.
        selectedSessionID = route.sessionID
        setShown(next.sessionID)
        const index = Math.max(
          0,
          entries().findIndex((entry) => entry.sessionID === next.subagent),
        )
        setStore("selected", index)
        centre(index)
        if (pending) renderer.off(CliRenderEvents.FRAME, pending)
        pending = () => {
          pending = undefined
          moving = setTimeout(() => navigate(next))
        }
        renderer.once(CliRenderEvents.FRAME, pending)
        renderer.requestRender()
      })
  }

  onMount(() => {
    const cleanup = composer.register({
      id: "subagents",
      label: "Subagents",
      hints: () => {
        const entry = selectedEntry()
        return [
          ...(entry && (entry.status === "running" || entry.jobs.length > 0)
            ? [{ label: "interrupt", shortcut: shortcuts.get("composer.subagent.interrupt") ?? "" }]
            : []),
          {
            label: `show ${filter.active ? "inactive" : "active"}`,
            shortcut: shortcuts.get("composer.subagent.toggle-activity") ?? "",
          },
          ...(session()?.parentID ? [{ label: "up", shortcut: shortcuts.get("composer.subagent.back") ?? "" }] : []),
        ]
      },
    })
    onCleanup(cleanup)
  })

  Keymap.createLayer(() => ({
    mode: "composer",
    enabled: () => composer.active("subagents"),
    priority: 1,
    commands: [
      {
        id: "composer.subagent.up",
        title: "Previous subagent",
        group: "Composer",
        run() {
          if (store.selected === 0) {
            composer.close()
            return
          }
          moveTo(store.selected - 1, true)
        },
      },
      {
        id: "composer.subagent.down",
        title: "Next subagent",
        group: "Composer",
        run() {
          const list = entries()
          if (list.length === 0) return
          moveTo((store.selected + 1) % list.length, true)
        },
      },
      {
        id: "composer.subagent.select",
        title: "Navigate to subagent",
        group: "Composer",
        run() {
          const entry = entries()[store.selected]
          if (entry) go({ type: "session", sessionID: entry.sessionID })
        },
      },
      {
        id: "composer.subagent.back",
        title: "Go up to the parent's subagent list",
        group: "Composer",
        run: up,
      },
      {
        id: "row.help",
        title: "Show help for the subagent",
        group: "Composer",
        run() {
          const entry = selectedEntry()
          if (!entry) return
          openRowHelp(dialog, {
            title: entry.agent,
            description: [entry.title, entry.status === "running" ? "Running" : ""].filter(Boolean).join(" · "),
          })
        },
      },
      {
        id: "composer.subagent.toggle-activity",
        title: "Toggle active subagents",
        group: "Composer",
        bind: "ctrl+a",
        run() {
          updateFilter((draft) => (draft.active = !draft.active))
          setStore("selected", 0)
          scroll?.scrollTo(0)
        },
      },
      {
        id: "composer.subagent.interrupt",
        title: "Interrupt subagent",
        group: "Composer",
        run() {
          const entry = selectedEntry()
          if (!entry) return
          if (entry.status === "running") void client.api.session.interrupt({ sessionID: entry.sessionID })
          entry.jobs.forEach((id) => void client.api.experimental.job.cancel({ id }))
        },
      },
    ],
  }))
  // Escape in the list does what Backspace does, before the composer's own Escape closes it.
  Keymap.createLayer(() => ({
    mode: "composer",
    enabled: () => composer.active("subagents"),
    priority: 2,
    commands: [{ bind: "escape", title: "Go up to the parent's subagent list", group: "Composer", run: up }],
  }))

  return (
    <Show when={composer.active("subagents")}>
      <scrollbox scrollbarOptions={{ visible: false }} maxHeight={ROWS} ref={(r: ScrollBoxRenderable) => (scroll = r)}>
        <Show
          when={entries().length > 0}
          fallback={
            <text fg={theme.text.muted}>
              {children().length === 0 ? " No subagents" : ` No ${filter.active ? "active" : "inactive"} subagents`}
            </text>
          }
        >
          <For each={entries()}>
            {(entry, index) => {
              const active = createMemo(() => index() === store.selected)
              const wait = useRetryWait(() => data.session.retry(entry.sessionID))
              const status = createMemo(() => {
                if (entry.status !== "running") return entry.unsent && entry.jobs.length === 0 ? UNSENT : ""
                // A child waiting on a retry says so, so it does not look like one that never started.
                return wait() ?? "Running"
              })
              const background = () =>
                active() ? theme.background.action.primary.focused : theme.background.action.primary.base
              return (
                <box
                  id={rowID(entry.sessionID)}
                  flexDirection="row"
                  paddingLeft={1}
                  paddingRight={1}
                  backgroundColor={background()}
                  onMouseMove={() => setStore("selected", index())}
                  onMouseUp={() => go({ type: "session", sessionID: entry.sessionID })}
                >
                  <box flexGrow={1} minWidth={0} flexDirection="row">
                    <text
                      fg={active() ? theme.text.action.primary.focused : theme.text.action.primary.base}
                      attributes={active() ? TextAttributes.BOLD : undefined}
                      wrapMode="none"
                    >
                      {entry.agent}:{" "}
                      {/* openforge (workspace spec agent-badges, 3.3): the title in its chat's agent's colour. */}
                      <span style={{ fg: titleColour(entry.sessionID, background()) }}>{entry.title}</span>
                    </text>
                  </box>
                  <Show when={status()}>
                    <text
                      fg={
                        active()
                          ? theme.text.action.primary.focused
                          : entry.status === "running" && wait()
                            ? theme.text.feedback.warning.base
                            : theme.text.muted
                      }
                      wrapMode="none"
                    >
                      {status()}
                    </text>
                  </Show>
                </box>
              )
            }}
          </For>
        </Show>
      </scrollbox>
    </Show>
  )
}

/** The mark of a subagent idle with nothing running whose last reply, without a header, stayed in its chat. */
export const UNSENT = "idle · nothing sent up"

function rowID(sessionID: string) {
  return `subagent-${sessionID}`
}
