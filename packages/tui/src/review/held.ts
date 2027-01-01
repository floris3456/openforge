import { isInvalidRequestError } from "@opencode/client"
import type { OpenCodeClient, PacerReviewHeld, PacerReviewHeldSent, PacerReviewWaiting } from "@opencode/client"
import { batch, createSignal } from "solid-js"
import { namesOf } from "./lines"
import { cut } from "./parts"

// openforge (the workspace's spec `docs/specs/review-in-openforge.md`, "Held reviews"; the owner, 31 Dec 2026: "There
// should be a toggle to not notify the designated agent when reviewing tasks for me"): while his reviews are held nobody
// hears of them until he sends them, all at once. One state for all his projects and devices, which CLIProxyPacer keeps;
// it says so with what waits for him, and without that nothing of this shows. The words are the website's
// (CLIProxyPacer's `heldWords.ts` and `HeldReviews.svelte`).

export type HeldReview = PacerReviewHeld["items"][number]
type Api = OpenCodeClient["experimental"]["pacer"]["review"]
type State = NonNullable<PacerReviewWaiting["held"]>

/** What a sending, or one that failed, tells him. */
export type Said = {
  readonly title: string
  readonly text: string
  /** The same in one line, the longest first. */
  readonly lines: readonly string[]
  readonly as: "sent" | "stayed" | "failed"
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

export function createHeld(input: {
  readonly api: () => Api
  /** Sends a write once every write of his before it has its answer: what he just ended goes with the others. */
  readonly write: <T>(send: () => Promise<T>) => Promise<T>
  /** Reads what waits for him again, which comes back to `follow`. */
  readonly refresh: () => Promise<unknown>
}) {
  const [state, setState] = createSignal<State | undefined>(undefined, { equals: same })
  const [items, setItems] = createSignal<readonly HeldReview[]>([], { equals: same })
  /** The switch as he set it, until the server's word is in. */
  const [wanted, setWanted] = createSignal<boolean>()
  /** The switches and sendings under way: a press meanwhile waits behind them. */
  const [pending, setPending] = createSignal(0)
  const on = () => wanted() ?? state()?.on === true

  const act = async (send: () => Promise<PacerReviewHeldSent | undefined>, failed: string) => {
    setPending((count) => count + 1)
    const said = await input.write(send).then(
      (sent) => sent && sentWords(sent),
      (error: unknown): Said => {
        const text = reasonOf(error)
        return { title: failed, text, lines: [`${failed}: ${text}`], as: "failed" }
      },
    )
    await input.refresh()
    batch(() => {
      // The last one's answer is the word of the server.
      if (setPending((count) => count - 1) === 0) setWanted(undefined)
    })
    return said
  }

  return {
    /** Whether he may hold his reviews: the connected CLIProxyPacer says so. */
    offered: () => state() !== undefined,
    on,
    count: () => state()?.count ?? 0,
    /** The held reviews, the one he ended last first. */
    items,
    /** Whether one stayed when the others were sent. */
    stayed: () => items().some((one) => one.held.why !== undefined),
    /** A switch or a sending is under way. */
    busy: () => pending() > 0,
    /** What the server says beside what waits for him. */
    async follow(says: State | undefined) {
      setState(says)
      if (!says?.count) return void setItems([])
      await input
        .api()
        .held()
        .then(
          (list) =>
            batch(() => {
              setState({ on: list.on, count: list.count })
              setItems(list.items)
            }),
          () => undefined,
        )
    },
    /** Turns it on, or off, which sends what is held. */
    async turn() {
      const to = !on()
      setWanted(to)
      return act(
        () =>
          input
            .api()
            .hold({ on: to })
            .then((answer) => answer.sent),
        `Not turned ${to ? "on" : "off"}`,
      )
    },
    async send() {
      if (!state()?.count) return
      return act(() => input.api().sendHeld(), "Not sent")
    },
  }
}
export type Held = ReturnType<typeof createHeld>

export const reasonOf = (error: unknown) =>
  error instanceof Error || isInvalidRequestError(error) ? error.message : "CLIProxyPacer didn't answer"

const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`

/** "2 reviews held". */
export const countWords = (count: number) => `${plural(count, "review")} held`

/** The switch, and Send now. */
export type Act = "hold" | "send"

/** What a press of it would send now, in words; nothing where nothing would go out. */
export function goesOut(held: Pick<Held, "on" | "count">, act: Act) {
  if (!held.count() || (act === "hold" && !held.on())) return
  return `${act === "hold" ? "switch off and " : ""}send ${plural(held.count(), "review")}`
}

/** What went out and to how many, then what stayed, a single one with its reason; nothing when nothing was held. */
export function sentWords({ sent, chats, left }: PacerReviewHeldSent): Said | undefined {
  if (!sent && !left.length) return
  const title = sent ? `${plural(sent, "review")} sent` : "Nothing was sent"
  const told =
    sent && chats
      ? `${plural(chats, "chat")} ${chats === 1 ? "hears" : "hear"} of ${sent === 1 ? "it" : "them"} now.`
      : ""
  const many = left.length ? `${left.length} ${left.length === 1 ? "is" : "are"} still held.` : ""
  const stays = left.length === 1 ? `Still held: ${left[0]!.title}. ${left[0]!.why}` : many
  const line = (...parts: string[]) => [`${title}.`, ...parts].filter(Boolean).join(" ")
  return {
    title,
    text: [told, stays].filter(Boolean).join(" "),
    lines: [line(told, stays), line(stays || told), line(many)],
    as: left.length ? "stayed" : "sent",
  }
}

/** What a review holds: "3 pictures · 1 clip", a clip and a sound being among its pictures too. */
function kindsWords({ kinds, items }: HeldReview) {
  if (!kinds) return plural(items, "picture")
  const { picture = 0, video = 0, sound = 0, decision = 0, text = 0 } = kinds
  return Object.entries({ picture: picture - video - sound, clip: video, sound, decision, text })
    .flatMap(([kind, count]) => (count > 0 ? [plural(count, kind)] : []))
    .join(" · ")
}

/** His answers in a held review: "2 denied, 5 passed", the denials first; what it holds, where all of it passed. */
export function answersWords(one: HeldReview) {
  const { verdict, passed, denied, dismissed } = one.held
  const parts = [
    denied && `${denied} denied`,
    passed && `${passed} passed`,
    dismissed && `${dismissed} dismissed`,
  ].filter(Boolean)
  if (!parts.length) return verdict === "pass" ? "Passed" : "Denied"
  return parts.length === 1 && passed ? `${kindsWords(one)} passed` : parts.join(", ")
}

/** How he ended it, that nobody heard of it, and why it stayed when the others were sent. */
export const endWords = (end: { readonly verdict: "pass" | "deny"; readonly why?: string }) =>
  `${end.verdict === "pass" ? "Passed" : "Denied"}, ${end.why ? `still held: ${end.why}` : "held"}`

/** The fewest columns a name keeps beside why a review stayed. */
const NAME = 12
const SEPARATOR = " · "

/**
 * A held review as one line of `width` columns after its mark: its name, why it stayed, his answers, its project and its
 * age. The age is always whole; the project gives way first, then the answers, then the name, then why it stayed.
 */
export function heldLine(one: HeldReview, age: string, width: number) {
  const { name } = namesOf(one)
  const why = one.held.why ?? ""
  const taken = (parts: readonly string[]) =>
    parts.reduce((sum, part) => sum + part.length + SEPARATOR.length, age.length)
  const soft = [[answersWords(one), one.project.name], [answersWords(one)], []].find(
    (parts) => name.length + 2 + taken([why, ...parts].filter(Boolean)) <= width,
  )
  const room = width - 2 - taken(why ? [why] : [])
  const shown = soft ? name : cut(name, Math.max(Math.min(NAME, name.length), room))
  return {
    name: shown,
    why: why && cut(why, width - 2 - shown.length - SEPARATOR.length - age.length),
    soft: (soft ?? []).join(SEPARATOR),
    age,
  }
}
