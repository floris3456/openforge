import type { PacerReviewEarlier, PacerReviewItem, PacerReviewRound } from "@opencode/client"
import { TextAttributes } from "@opentui/core"
import { createEffect, createMemo, createSignal, on, Show, untrack } from "solid-js"
import { Keymap } from "../context/keymap"
import { useTheme } from "../context/theme"
import { BAR } from "./layout"
import { wrap } from "./markdown"
import { isComment, type Note } from "./notes"
import { ago, cut, type Key } from "./parts"
import type { Review } from "./store"

// openforge (the workspace's page `docs/reference/review-screen.md`, "The version before, with his answer"; the owner, 6
// Dec 2026: "make a button, where you can see the item you are currently on during a review from the previous step, make
// this toggle button r"): R shows the item on show as it was before, in its place, as large and at the same spot, with what
// he answered then, his note and his marks. CLIProxyPacer ranks an item's earlier versions over the project's rounds, as
// for its website; Shift+R shows the next of the best three. It is only looked at: every key that would write says so.

type Version = PacerReviewEarlier["versions"][number]
/** The item whose earlier versions are asked for, by its place in its own round, and that version of it. */
type Subject = { readonly key: string; readonly task: string; readonly round: number; readonly n: number }
type Found = PacerReviewEarlier | { readonly failed: string }

export const READ_ONLY = [
  "An earlier version is read only. R or Esc goes back to where you can answer.",
  "Read only: R or Esc goes back to where you can answer.",
  "Read only: R or Esc goes back.",
] as const

export function createEarlier(
  store: Review,
  sessionID: () => string,
  screen: {
    readonly task: () => string
    readonly round: () => PacerReviewRound | undefined
    readonly item: () => PacerReviewItem | undefined
    /** The item on show has left the row or has a newer version: its number there isn't its round's any more. */
    readonly held: () => boolean
    /** Whether the item on show is on the screen: what it was before is read only then. */
    readonly drawn: () => boolean
    /** Whether the keys are the screen's: no field is open. */
    readonly keys: () => boolean
    /** Leaves what is in hand, an open field with its words kept. */
    readonly leave: () => void
    readonly tell: (words: readonly string[]) => void
    readonly reason: (error: unknown) => string
  },
) {
  const [wanted, setWanted] = createSignal(false)
  const [place, setPlace] = createSignal(0)
  const [found, setFound] = createSignal<ReadonlyMap<string, Found>>(new Map())
  const asked = new Set<string>()

  const subject = createMemo<Subject | undefined>((was) => {
    const one = screen.item()
    const round = screen.round()?.round
    if (!store.earlier() || !one || round === undefined) return
    // Held as he sees it, whatever came in its place since.
    if (screen.held()) return was
    const key = [screen.task(), round, one.n, one.version ?? one.file?.sha256].join()
    return was?.key === key ? was : { key, task: screen.task(), round, n: one.n }
  })
  createEffect(on(subject, () => setPlace(0), { defer: true }))

  const read = ({ key, task, round, n }: Subject) => {
    if (asked.has(key)) return
    asked.add(key)
    const keep = (value: Found) => setFound((all) => new Map(all).set(key, value))
    store
      .api()
      .earlier({ sessionID: sessionID(), task, round: String(round), n: String(n) })
      .then(keep, (error: unknown) => {
        // Asked again the next time R is pressed.
        asked.delete(key)
        keep({ failed: screen.reason(error) })
      })
  }
  createEffect(() => {
    const one = subject()
    if (!one) return
    const failed = untrack(() => "failed" in (found().get(one.key) ?? {}))
    if (wanted() || (screen.drawn() && !failed)) read(one)
  })

  const isOn = () => wanted() && subject() !== undefined
  const now = () => {
    const one = subject()
    return one && found().get(one.key)
  }
  const versions = () => {
    const all = now()
    return all && "versions" in all ? all.versions : []
  }
  const best = (): Version | undefined => versions()[place() % (versions().length || 1)]
  const version = () => (isOn() ? best() : undefined)
  const item = () => version()?.round.items[0]

  const set = (value: boolean) => {
    screen.leave()
    setWanted(value)
    screen.tell([])
  }
  const refuse = () => screen.tell(READ_ONLY)
  const toggle = () => {
    if (isOn()) return set(false)
    if (subject()) set(true)
  }
  const next = () => {
    if (!isOn()) return toggle()
    if (versions().length === 1) return screen.tell(["This is its only earlier version."])
    setPlace((value) => value + 1)
  }

  // Over every key of the screen that answers, writes, draws, takes back or ends.
  const writing = ["p", "d", "x", "1", "2", "3", "4", "c", "n", "k", "return", "delete", "backspace", "ctrl+z"]
  Keymap.createLayer(() => ({
    mode: "modal",
    enabled: screen.keys() && isOn(),
    priority: 5,
    commands: writing.map((bind) => ({ bind, title: "Read only", group: "Review", run: refuse })),
  }))

  return {
    /** Whether the item on show may have one: nothing shows or is asked without it. */
    offered: () => subject() !== undefined,
    on: isOn,
    /** The version on show; none while it is off, looked for, or where there is none. */
    version,
    item,
    /** His marks and the agents' notes on it, without his comment. */
    notes: (): readonly Note[] | undefined => version()?.round.notes.filter((note) => !isComment(note)),
    /** The files of the version that R shows now or would show. */
    files: () => {
      const one = best()?.round.items[0]
      return [one?.file, one?.compare]
    },
    /** Why there is none to show, in words. */
    none: () => {
      const all = isOn() ? now() : undefined
      if (!all) return
      if ("failed" in all) return `The earlier versions couldn't be read: ${all.failed}`
      return all.versions.length === 0
        ? "No earlier version: nothing earlier has a name or a picture like it."
        : undefined
    },
    /** What he wrote on it, and on the whole review it was in. */
    words: () => {
      const one = version()
      return one && { own: one.round.notes.find(isComment)?.text.trim() ?? "", whole: one.round.comment?.trim() ?? "" }
    },
    /** Which one it is, as the mark over it says. */
    mark: () => {
      const all = now()
      const shown = version()
      const likely = all && "versions" in all && all.likely
      return {
        task: subject()?.task,
        version: shown,
        ...(versions().length > 1 && (likely || place() % versions().length > 0)
          ? { place: `${likely ? "likely " : ""}${(place() % versions().length) + 1} of ${versions().length}` }
          : {}),
      }
    },
    toggle,
    next,
    off: () => set(false),
    refuse,
    keys: (): Key[] => [
      { keys: ["R"], words: isOn() ? "current version" : "earlier version", run: toggle },
      ...(isOn() && versions().length > 1 ? [{ keys: ["Shift R"], words: "next earlier one", run: next }] : []),
    ],
  }
}

/** What he wrote then, for the comment's box in `width` columns: its title and text, and what of it has no room there. */
export function wordsThen(words: { readonly own: string; readonly whole: string }, width: number) {
  const fits = (text: string) => wrap(text, width - 2, "break").length <= BAR - 3
  const whole = `You, on the whole review: ${words.whole}`
  if (!words.own && words.whole)
    return { title: "Your comment on that whole review", text: words.whole, rest: fits(words.whole) ? [] : [whole] }
  return {
    title: "Your comment on it then",
    text: words.own || "You wrote none.",
    rest: [...(fits(words.own) ? [] : [`You: ${words.own}`]), ...(words.whole ? [whole] : [])],
  }
}

const SAID = { pass: "passed", deny: "denied", dismiss: "dismissed" } as const
const SIGN = { pass: "✓", deny: "✕", dismiss: "–" } as const

/** What he answered to it, and when. */
function answerThen({ round, answered }: Version, now: number) {
  const item = round.items[0]
  if (!item?.verdict) return { words: "You didn't answer it" }
  const said =
    item.kind === "decision" && item.verdict === "pass" ? `took option ${item.choice ?? 1}` : `${SAID[item.verdict]} it`
  return {
    verdict: item.verdict,
    words: `${SIGN[item.verdict]} You ${said}${answered === undefined ? "" : ` ${ago(answered, now)}`}`,
  }
}

/** In the panel's upper frame line: that this is an earlier version, which one, what he answered to it and when, and the way back. */
export function EarlierMark(props: {
  readonly earlier: ReturnType<typeof createEarlier>
  readonly now: number
  /** The panel's first row and its columns. */
  readonly top: number
  readonly width: number
}) {
  const theme = useTheme().surface("dialog")
  const mark = () => props.earlier.mark()
  const answer = () => {
    const one = mark().version
    return one && answerThen(one, props.now)
  }
  const ground = () => {
    const verdict = answer()?.verdict
    if (verdict === "pass") return theme.text.feedback.success.base
    if (verdict === "deny") return theme.text.feedback.error.base
    return theme.text.muted
  }
  const TITLE = " Earlier version "
  const BACK = " Back R "
  /** Its version, its round, the task where it is another's and its place among them: as much as the line has room for. */
  const which = () => {
    const { version, task, place } = mark()
    if (!version) return props.earlier.none() ? "" : " Looking for it… "
    const own = version.own ? version.round.items[0]?.version : undefined
    const round = `Round ${version.round.round}`
    const at = own === undefined ? round : `v${own} · ${round}`
    const room = props.width - 5 - TITLE.length - BACK.length - ((answer()?.words.length ?? 0) + 2) - 2
    const end = place ? ` · ${place}` : ""
    const left = room - at.length - end.length - " of ".length
    const other = version.own && version.task === task ? "" : left > 3 ? ` of ${cut(version.title, left)}` : ""
    const short = place ? ` · ${place.replace("likely ", "")}` : ""
    const forms = [`${at}${other}${end}`, `${at}${end}`, `${at}${short}`, `${round}${short}`]
    return ` ${forms.find((form) => form.length <= room) ?? round} `
  }
  return (
    <Show when={props.earlier.on()}>
      <box position="absolute" top={props.top} left={2} height={1} zIndex={2} flexDirection="row">
        <text
          wrapMode="none"
          flexShrink={0}
          selectable={false}
          fg={theme.background.base}
          bg={theme.text.base}
          attributes={TextAttributes.BOLD}
        >
          {TITLE}
        </text>
        <text wrapMode="none" flexShrink={0} selectable={false} fg={theme.text.base} bg={theme.background.raised.high}>
          {which()}
        </text>
        <Show when={answer()}>
          {(given) => (
            <text
              wrapMode="none"
              flexShrink={0}
              selectable={false}
              fg={theme.background.base}
              bg={ground()}
              attributes={TextAttributes.BOLD}
            >
              {` ${given().words} `}
            </text>
          )}
        </Show>
      </box>
      <text
        position="absolute"
        top={props.top}
        right={2}
        height={1}
        zIndex={2}
        wrapMode="none"
        selectable={false}
        fg={theme.text.base}
        bg={theme.background.raised.high}
        onMouseUp={() => props.earlier.off()}
      >
        {BACK}
      </text>
    </Show>
  )
}

/** In place of the panes, on an item that has none. */
export function EarlierNone(props: { readonly words: string }) {
  const theme = useTheme().surface("dialog")
  return (
    <box flexGrow={1} alignItems="center" justifyContent="center" paddingX={2}>
      <text fg={theme.text.base} attributes={TextAttributes.BOLD} wrapMode="word">
        {props.words}
      </text>
      <text fg={theme.text.muted}>R or Esc goes back to where you can answer.</text>
    </box>
  )
}
