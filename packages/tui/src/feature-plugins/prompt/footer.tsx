import { Plugin } from "@opencode/plugin/tui"
import { createMemo, createSignal, Match, Show, Switch } from "solid-js"
import { contextUsage, formatContextUsage } from "../../util/session"
import { useTerminalDimensions } from "../../util/terminal-dimensions"
import { TextAttributes } from "@opentui/core"
import { useInteractivity } from "../../context/interactivity"
import { stringWidth } from "../../util/string-width"
import { createGoal, GoalStatus } from "./goal"
import { PacerCacheItem, usePacerCache } from "../../pacer/cache-item"
import { endsCompacted } from "../../pacer/format"
import { busyCounts, busyTab } from "../../routes/session/composer/tabs"
import { useConfig } from "../../config"

const money = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
})

export function PromptFooter(props: {
  context: Plugin.Context
  sessionID?: string
  mode: "normal" | "shell"
  showDetails: boolean
  /** The columns of the row it shares with the folder; until they are known, the window's count. */
  width?: number
  hints?: boolean
}) {
  const dimensions = useTerminalDimensions()
  const [liveHovered, setLiveHovered] = createSignal(false)
  const counts = createMemo(() =>
    props.sessionID
      ? busyCounts({ data: props.context.data, sessionID: props.sessionID, location: props.context.location })
      : { scripts: 0, images: 0, videos: 0, subagents: 0, shells: 0 },
  )
  const scripts = createMemo(() => label(counts().scripts, "script"))
  const images = createMemo(() => label(counts().images, "image"))
  const videos = createMemo(() => label(counts().videos, "video"))
  const subagents = createMemo(() => label(counts().subagents, "subagent"))
  const shells = createMemo(() => label(counts().shells, "shell"))
  const status = createMemo(() => {
    if (!props.sessionID) return { core: [] as string[], extras: [] as string[] }
    const session = props.context.data.session.get(props.sessionID)
    if (!session) return { core: [] as string[], extras: [] as string[] }
    const usage = contextUsage(
      props.context.data.session.message.list(props.sessionID),
      props.context.data.location.model.list(session.location),
      session.revert?.messageID,
    )
    const totalCost = props.context.data.session.cost(props.sessionID)
    const subagentCost = session.parentID ? 0 : Math.max(0, totalCost - (session.cost ?? 0))
    const core = [
      usage ? formatContextUsage(usage.tokens, usage.percent) : undefined,
      totalCost > 0 ? money.format(totalCost) : undefined,
    ].filter((item): item is string => Boolean(item))
    const extras = [
      usage?.cacheHitPercent !== undefined && !usage.coldStart ? `${usage.cacheHitPercent}% cache` : undefined,
      subagentCost > 0 ? `${money.format(subagentCost)} sub` : undefined,
    ].filter((item): item is string => Boolean(item))
    return { core, extras }
  })
  const live = createMemo(() =>
    [scripts(), images(), videos(), subagents(), shells()].filter((item): item is string => Boolean(item)),
  )
  const cache = usePacerCache(
    () => props.sessionID,
    () => {
      if (!props.sessionID) return false
      return endsCompacted(
        props.context.data.session.message.list(props.sessionID),
        props.context.data.session.get(props.sessionID)?.revert?.messageID,
      )
    },
  )
  const goal = createGoal(props.context, () => props.sessionID)
  // Prompt hints read as disabled while the session does not own input, e.g. while a side panel is focused.
  const interactive = useInteractivity()
  const shortcut = (id: string) => props.context.keymap.shortcuts(id)[0]
  const layout = createMemo(() => {
    const hints = props.hints !== false
    const command = hints ? shortcut("command.palette.show") : undefined
    const items = status()
    if (items.core.length === 0 && items.extras.length === 0 && !cache())
      return { usage: [] as string[], cache: false, shortcuts: hints && dimensions().width >= 44 }
    // Beside the sidebar the row is shorter than the window, and what runs, before the usage, takes of its room.
    const whole = dimensions().width - 8
    const beside = props.width !== undefined && props.width < whole ? props.width : undefined
    const running =
      live().length > 0 ? stringWidth(`${shortcut("session.child.first") ?? ""} ${live().join(" · ")} · `) : 0
    return promptFooterLayout({
      width: Math.max(0, beside === undefined ? whole : beside - running),
      // Beside the sidebar, which names the folder too, the extras leave it 16 columns; what stood there before them
      // takes more of it, so that a timer a digit longer drops no item.
      folder: beside === undefined ? { core: 28, extras: 28 } : { core: 8, extras: 16 },
      core: items.core,
      extras: items.extras,
      cache: cache()?.text,
      shortcuts: command ? [`${command} commands`] : [],
    })
  })

  return (
    <Switch>
      <Match when={props.mode === "normal"}>
        <Switch>
          <Match
            when={goal() || live().length > 0 || status().core.length > 0 || status().extras.length > 0 || cache()}
          >
            <box
              flexDirection="row"
              flexShrink={props.showDetails && (layout().usage.length > 0 || layout().cache) ? 0 : 1}
              minWidth={0}
            >
              <Show when={live().length > 0}>
                <box
                  flexShrink={0}
                  onMouseOver={() => setLiveHovered(true)}
                  onMouseOut={() => setLiveHovered(false)}
                  onMouseUp={() => props.context.keymap.dispatch("session.child.first", busyTab(counts()))}
                >
                  <text
                    fg={liveHovered() ? props.context.theme.text.base : props.context.theme.text.muted}
                    wrapMode="none"
                  >
                    <Show when={shortcut("session.child.first")}>
                      {(value) => <span style={{ fg: props.context.theme.text.base }}>{value()} </span>}
                    </Show>
                    {live().join(" · ")}
                  </text>
                </box>
              </Show>
              <Show when={props.sessionID && goal()}>
                <Show when={live().length > 0}>
                  <text fg={props.context.theme.text.muted} wrapMode="none" flexShrink={0}>
                    {" · "}
                  </text>
                </Show>
                <GoalStatus context={props.context} sessionID={props.sessionID ?? ""} goal={goal} />
              </Show>
              <Show when={props.showDetails && layout().usage.length > 0}>
                <text fg={props.context.theme.text.muted} wrapMode="none" flexShrink={0}>
                  <Show when={live().length > 0 || goal()}> · </Show>
                  {layout().usage.join(" · ")}
                </text>
              </Show>
              <Show when={props.showDetails && layout().cache && cache()}>
                {(item) => (
                  <PacerCacheItem
                    sessionID={props.sessionID}
                    item={item()}
                    separated={Boolean(live().length > 0 || goal() || layout().usage.length > 0)}
                  />
                )}
              </Show>
            </box>
          </Match>
          <Match when={props.showDetails && layout().shortcuts}>
            <text
              fg={interactive() ? props.context.theme.text.base : props.context.theme.text.action.primary.disabled}
              attributes={interactive() ? 0 : TextAttributes.DIM}
              flexShrink={0}
            >
              {shortcut("agent.cycle")}{" "}
              <span style={interactive() ? { fg: props.context.theme.text.muted } : {}}>agents</span>
            </text>
          </Match>
        </Switch>
        <Show when={props.showDetails && layout().shortcuts}>
          <text
            fg={interactive() ? props.context.theme.text.base : props.context.theme.text.action.primary.disabled}
            attributes={interactive() ? 0 : TextAttributes.DIM}
            wrapMode="none"
            flexShrink={0}
          >
            {shortcut("command.palette.show")}{" "}
            <span style={interactive() ? { fg: props.context.theme.text.muted } : {}}>commands</span>
          </text>
        </Show>
      </Match>
      <Match when={props.mode === "shell"}>
        <text fg={props.context.theme.text.base} flexShrink={0}>
          esc{" "}
          <span style={{ fg: props.context.theme.text.muted }}>
            {dimensions().width < 44 ? "shell" : "exit shell mode"}
          </span>
        </text>
      </Match>
    </Switch>
  )
}

export default Plugin.define({
  id: "opencode.prompt.footer",
  setup(context) {
    context.ui.slot({
      append: "prompt.footer",
      render: (props) => {
        const config = useConfig().data
        return (
          <PromptFooter
            context={context}
            sessionID={props.sessionID}
            mode={props.mode}
            showDetails={props.showDetails}
            width={props.width}
            hints={config.prompt?.hints}
          />
        )
      },
    })
  },
})

function promptFooterLayout(input: {
  width: number
  /** The most columns kept for the folder beside it, with the extras shown and without. */
  folder: { core: number; extras: number }
  core: string[]
  extras: string[]
  cache?: string
  shortcuts: string[]
}) {
  const shortcuts = input.shortcuts.join(" · ")
  // In a narrow window the extras go first (the subagents' share, then the cache's), then the shortcuts, whose room the
  // extras may take, then the usage; CLIProxyPacer's cache item goes last.
  const cache = input.cache ?? ""
  const room = (folder: number) => Math.max(0, input.width - Math.min(folder, Math.floor(input.width / 2)))
  const fits = (...parts: string[]) => stringWidth(parts.filter(Boolean).join(" · ")) <= room(input.folder.core)
  const usageFits = (items: string[], ...parts: string[]) =>
    items.length > input.core.length
      ? stringWidth([...items, ...parts].filter(Boolean).join(" · ")) <= room(input.folder.extras)
      : fits(...items, ...parts)
  const candidates = Array.from({ length: input.extras.length + 1 }, (_, shed) => [
    ...input.core,
    ...input.extras.slice(0, input.extras.length - shed),
  ]).filter((items) => items.length > 0)
  const beside = shortcuts ? candidates.find((items) => usageFits(items, cache, shortcuts)) : undefined
  if (beside) return { usage: beside, cache: Boolean(cache), shortcuts: true }
  const alone = candidates.find((items) => usageFits(items, cache))
  if (alone) return { usage: alone, cache: Boolean(cache), shortcuts: false }
  if (candidates.length === 0 && shortcuts && fits(cache, shortcuts))
    return { usage: [], cache: Boolean(cache), shortcuts: true }
  return { usage: [], cache: Boolean(cache) && fits(cache), shortcuts: false }
}

function label(count: number, noun: string) {
  return count ? `${count} ${noun}${count === 1 ? "" : "s"}` : undefined
}
