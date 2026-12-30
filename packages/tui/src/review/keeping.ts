import type { PacerReviewItem } from "@opencode/client"
import { createEffect, createSignal, untrack } from "solid-js"
import { useClipboard } from "../context/clipboard"
import type { useKept } from "./keep"
import { along, keptID, keptLine, standing, taskNoteOf, textOf, type Kept, type Word } from "./kept"
import type { Note } from "./notes"
import type { Key } from "./parts"
import { keyOf, sameVersion } from "./stays"
import type { Review } from "./store"

// openforge (workspace task y7spq6trwn4h): what he wrote that isn't on the server, on the review screen. A line over the
// small pictures tells it, on every item and in every review, until it is saved, sent or thrown away by him; K is its way
// on, Y copies it, Del throws it away.

/** The screen as this needs it: what it shows, and what it does. */
export type Shown = {
  readonly task: () => string
  readonly item: () => PacerReviewItem | undefined
  readonly items: () => readonly PacerReviewItem[]
  /** The item on show left the review or has a new version. */
  readonly held: () => boolean
  /** The round on show is over; `open` when another of this review isn't. */
  readonly over: () => boolean
  readonly open: () => boolean
  /** Whether the item on show can be seen, by what the terminal was sent; `failed` when it never will. */
  readonly seen: () => boolean | "failed"
  /** His comment on item `n`. */
  readonly comment: (n: number) => string
  readonly reload: () => Promise<unknown>
  /** Goes to an item, or to the review that something is kept of. */
  readonly show: (at: number) => void
  readonly goTo: (kept: Kept) => void
  readonly send: (word: Word, on?: PacerReviewItem) => void
  /** Puts a new mark, or a comment in the place of the one there, on item `on`; Ctrl+Z takes it back. */
  readonly mark: (note: Note) => void
  readonly say: (on: PacerReviewItem, text: string) => void
  readonly thrown: (kept: Kept) => void
  readonly tell: (words: string) => void
  readonly refuse: (words: string) => void
  readonly reason: (error: unknown) => string
}

export function createKeeping(kept: ReturnType<typeof useKept>, store: Review, sessionID: () => string, screen: Shown) {
  const clipboard = useClipboard()
  /** What goes to the new version of its item, once that one can be seen. */
  const [taking, setTaking] = createSignal<string>()
  const here = (one: Kept) => one.task === screen.task() && !(screen.over() && screen.open())
  const how = (one: Kept) =>
    !here(one) ? one.why : screen.over() ? "left" : standing(one, screen.task(), screen.items())
  /** Whether it is the item's on show, in the version on show. */
  const own = (one: Kept) => {
    const shown = screen.item()
    return shown !== undefined && one.id === keptID(screen.task(), shown)
  }
  /** What the line tells: the item's on show, else this review's, else the first. */
  const first = () => kept.list().find(own) ?? kept.list().find(here) ?? kept.list()[0]
  const nowOf = ({ on }: Kept) => screen.items().findIndex((now) => on && keyOf(now) === keyOf(on))

  async function takeAlong(one: Kept, again = false): Promise<void> {
    const at = nowOf(one)
    if (at === -1) return
    // The server has a version that this read is from before of.
    if (sameVersion(screen.items()[at]!, one.on!)) {
      if (again) return
      await screen.reload()
      return takeAlong(one, true)
    }
    screen.show(at)
    setTaking(one.id)
  }
  createEffect(() => {
    const id = taking()
    const shown = screen.item()
    if (!id || !shown || screen.held() || !screen.seen()) return
    untrack(() => {
      setTaking(undefined)
      if (screen.seen() === "failed") return screen.refuse("Not taken along: the new version can't be shown")
      const one = kept.list().find((one) => one.id === id)
      if (!one?.on || keyOf(one.on) !== keyOf(shown) || screen.over()) return
      const to = along(one.words, shown, screen.comment(shown.n))
      to.marks.forEach(screen.mark)
      if (to.comment !== undefined) screen.say(shown, to.comment)
      kept.drop(one)
      screen.tell("What you wrote is on the new version now")
    })
  })

  function sendAgain(one: Kept) {
    const now = screen.items()[nowOf(one)]
    one.words.forEach((word) => {
      if (word.as === "whole") return screen.send(word)
      if (now) screen.send({ ...word, note: { ...word.note, item: now.n } }, now)
    })
  }

  const sending = new Set<string>()
  function sendAsNote(one: Kept) {
    if (sending.has(one.id)) return
    sending.add(one.id)
    void store
      .write(() => store.api().taskNote({ sessionID: sessionID(), task: one.task, note: taskNoteOf(one) }))
      .then(
        () => {
          kept.drop(one)
          screen.tell("Sent as a note on its task")
        },
        (error: unknown) => screen.refuse(`Not sent: ${screen.reason(error)}`),
      )
      .finally(() => sending.delete(one.id))
  }

  /** Along to the new version, sent again or as a note on its task, or first to its review. */
  const wayOn = (one: Kept): { readonly words: string; readonly run: () => void } | undefined => {
    if (how(one) === "left")
      return store.notesTasks() ? { words: "send it as a note on its task", run: () => sendAsNote(one) } : undefined
    if (!here(one)) return { words: "open what you wrote on", run: () => screen.goTo(one) }
    if (how(one) === "newer") return { words: "take it to the new version", run: () => void takeAlong(one) }
    return { words: "send again", run: () => sendAgain(one) }
  }
  const copy = (one: Kept) =>
    void clipboard.write(textOf(one.words)).then(
      () => screen.tell("Copied what you wrote"),
      (error: unknown) => screen.refuse(`Not copied: ${screen.reason(error)}`),
    )
  function throwAway(one: Kept) {
    kept.drop(one)
    screen.thrown(one)
    screen.tell("Thrown away: Ctrl+Z brings it back")
  }
  const on = (run: (one: Kept) => void) => () => {
    const one = first()
    if (one) run(one)
  }

  return {
    /** He goes on, or the item changed again: nothing is taken along any more. */
    leave: () => setTaking(undefined),
    /** What got no answer is sent again before the end: the server refuses a deny whose reason it never got. */
    beforeEnd: () =>
      kept
        .list()
        .filter((one) => one.on && here(one) && how(one) === "refused" && one.said === undefined)
        .forEach(sendAgain),
    wayOn: on((one) => wayOn(one)?.run()),
    copy: on(copy),
    throwAway: on(throwAway),
    /** The keys for the line of keys, the way on first. */
    keys(): Key[] {
      const one = first()
      if (!one) return []
      const way = wayOn(one)
      return [
        ...(way ? [{ keys: ["K"], words: way.words, run: way.run }] : []),
        { keys: ["Y"], words: "copy it", run: () => copy(one) },
        { keys: ["Del"], words: "throw it away", run: () => throwAway(one) },
      ]
    },
    /** The line; none for the item on show once that is out of the row, whose own words tell it. */
    line() {
      const one = first()
      if (!one || (screen.held() && own(one))) return
      return {
        line: (width: number) => keptLine(one, how(one), width, kept.list().length),
        refused: how(one) === "refused",
      }
    },
  }
}
