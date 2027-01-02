import { isInvalidRequestError, type PacerReview, type PacerReviewItem } from "@opencode/client"
import { batch, createEffect, createMemo, createSignal, on, onCleanup, untrack } from "solid-js"
import { Keymap } from "../context/keymap"
import { useDialog } from "../ui/dialog"
import { useToast } from "../ui/toast"
import { coveredWords } from "./asked"
import type { useKept, Whose } from "./keep"
import { onOf, standing, type Word } from "./kept"
import type { Part } from "./needs"
import { bodyOf } from "./notes"
import { answersFirst, nextFor, partsAfter, type Answer, type From, type Given, type Row } from "./onward"
import { openReview } from "./open"
import { heldBy, namedBy, type Ended } from "./parts"
import { keyOf } from "./stays"
import type { Review } from "./store"
import { passedOf, waitingOf } from "./two"

// openforge (workspace task k3az8f5vxj6k): the review screen's way through his reviews. The ones he steps through, and
// where he is led once he is done with the one on show, by every way that happens (onward.ts has which): at once, its
// save behind him, which says so only if it fails, with all he entered there kept (kept.ts).

/**
 * What the screen shows: `task`'s review, reached from `entry`, the review of the list it belongs to. A task whose steps
 * have items waiting shows those, part by part (`parts`, `at` the one on show). `round` is the round asked for; with
 * `from`, one CPP named as having a closed round's items, and the rounds it was reached through. `n` is the item it
 * starts at, else the first unanswered; `item` the one a link names, by the number people know it by. `part` is the step
 * to begin with among those that wait.
 */
export type Target = {
  readonly entry: string
  readonly task: string
  readonly round?: number
  readonly parts?: readonly Part[]
  readonly at?: number
  readonly from?: readonly string[]
  readonly n?: number
  readonly item?: number
  readonly part?: string
}

export const partOf = (entry: string, parts: readonly Part[], at: number): Target => ({
  entry,
  task: parts[at]!.task,
  parts,
  at,
})

/** The reviews he steps through from `task`, which he opened or was led to: a `list` of his, else its part of his list. */
export type Walk = { readonly task: string; readonly list?: readonly string[]; readonly held?: boolean }

/** An end of his, to take back; `saved` the round it ended once the server has it, none when it didn't take it. */
export type EndUndo = {
  readonly kind: "verdict"
  readonly target: Target
  readonly walk: Walk
  readonly title: string
  readonly saved: Promise<{ readonly round: number } | undefined>
}

/** An answer as CLIProxyPacer takes it. */
export const answerBody = ({ verdict, choice }: Answer) => ({ verdict, ...(choice === undefined ? {} : { choice }) })
const versionOf = (one: { readonly version?: number }) => (one.version === undefined ? {} : { version: one.version })

export const reasonOf = (error: unknown) =>
  error instanceof Error || isInvalidRequestError(error) ? error.message : "CLIProxyPacer didn't answer"

/** The screen as this needs it: what it shows, and what it does. */
type Screen = {
  readonly sessionID: () => string
  /** The review he opened, and whether by a link. */
  readonly opened: Walk & { readonly linked?: boolean }
  readonly target: () => Target
  readonly show: (target: Target) => void
  readonly review: () => PacerReview | undefined
  /** Counts the reviews shown. */
  readonly visit: () => number
  /** Whether he has pressed or clicked anything since the review opened. */
  readonly begun: () => boolean
  /** Leaves what is in hand, which Ctrl+Z brings back. */
  readonly leave: () => void
  readonly remember: (end: EndUndo) => void
  readonly forget: (end: EndUndo) => void
  /** What was just ended, over the small pictures. */
  readonly said: () => Ended | undefined
  readonly say: (ended: Ended | undefined) => void
  readonly told: () => string | undefined
  readonly tell: (words: string) => void
  readonly fail: (error: unknown) => void
  /** Takes away what was said there, for what the line tells next. */
  readonly quiet: () => void
}

export function createEnding(store: Review, kept: ReturnType<typeof useKept>, screen: Screen) {
  const dialog = useDialog()
  const toast = useToast()
  const keymap = Keymap.use()
  const { onward } = store
  const { opened, target, visit } = screen
  let left = false
  onCleanup(() => (left = true))
  /** The review whose end he has sent, or that he leaves: no key is for it any more. */
  let sent: number | undefined
  const waiting = () => store.waiting(screen.sessionID())?.list
  const rows = () => onward.rows(screen.sessionID())
  const held = (entry: string) => store.held.items().some((one) => one.task.id === entry)

  const [walk, setWalk] = createSignal<Walk>(opened)
  const go = (to: Target, on: Walk) =>
    batch(() => {
      setWalk(on)
      screen.show(to)
    })
  const linked = (entry: string) => opened.linked === true && entry === opened.task
  /** The part of his list the walk began in, while he sees two: he stays in it though the review leaves it. */
  const stood = createMemo<
    { readonly walk: Walk; readonly passed: boolean; readonly tasks: readonly string[] } | undefined
  >((was) => {
    const now = walk()
    if (was?.walk === now) return was
    const own = waiting()
    return [own?.inTwo ? own : undefined, linked(now.task) ? undefined : onward.near()].flatMap((list) => {
      if (!list) return []
      const passed = passedOf(list)
      return [passed, waitingOf(list)].flatMap((part) => {
        const tasks = part.map((item) => item.task.id)
        return tasks.includes(now.task) ? [{ walk: now, passed: part === passed, tasks }] : []
      })
    })[0]
  })
  const list = () => {
    const own = waiting()
    return walk().list ?? stood()?.tasks ?? (own ? waitingOf(own).map((item) => item.task.id) : [])
  }
  const place = () => list().indexOf(target().entry)
  /** Opened by a link, and none of this chat's list: no review comes before or after it. */
  const alone = () => linked(target().entry) && place() === -1
  /** To `entry`, in the walk he is on where that has it. */
  const walkTo = (entry: string): Walk => (!walk().held && list().includes(entry) ? walk() : { task: entry })

  /** The entry of his lists on show, as it was when he came to it. */
  const entry = createMemo<{ readonly id: string; readonly row?: Row }>((was) => {
    const { entry: id } = target()
    if (was?.id === id && was.row) return was
    return { id, row: store.held.items().find((one) => one.task.id === id) ?? onward.listed(screen.sessionID(), id) }
  })
  createEffect(() => {
    if (store.on()) onCleanup(onward.follow())
  })
  // What else waits in another project comes first from there.
  createEffect(() => {
    const read = screen.review()
    const own = waiting()?.items
    const { entry: id } = target()
    if (!read || !own || own.some((one) => one.task.id === id || one.project?.id === read.project.id)) return
    untrack(() => onward.beside(screen.sessionID(), id, read.project.id))
  })

  /** The review that waits for him after the one on show, by the lists as they are known. */
  const next = () => {
    const { id, row } = entry()
    const read = screen.review()
    const parent = row?.task.parent ?? (target().task === id ? read?.task.parent : undefined)
    const from: From = {
      task: id,
      top: parent?.id ?? id,
      goal: row?.goal?.id ?? read?.goal?.id,
      project: read?.project.id ?? row?.project?.id,
      row,
    }
    return nextFor(rows(), from, waiting()?.inTwo === true)?.task.id
  }

  /**
   * On at once from the review on show: `to` a part of it that is left; of the held ones the next held one; else the next
   * that waits for him. With none left back to his list, where Send now is. `said` is what he ended, `words` what was told
   * of a sending.
   */
  async function leadOn(to?: Target, said?: Ended, words?: string) {
    const at = visit()
    const find = (): { readonly to: Target; readonly on: Walk; readonly waits?: boolean } | undefined => {
      if (to) return { to, on: walk() }
      const after = walk().held
        ? list()
            .slice(place() + 1)
            .find(held)
        : undefined
      if (after) return { to: { entry: after, task: after }, on: walk() }
      const id = next()
      return id === undefined ? undefined : { to: { entry: id, task: id }, on: walkTo(id), waits: true }
    }
    const known = find()
    if (!known && !onward.known(screen.sessionID())) {
      sent = at
      await store.refresh(screen.sessionID())
      if (left || at !== visit()) return
    }
    const found = known ?? find()
    if (found) {
      go(found.to, found.on)
      // Over the strip: a toast would cover the answer buttons, just when he wants to answer this one.
      screen.say(said)
      if (words) screen.tell(words)
      if (found.waits) void stillWaits(() => !screen.begun())
      return
    }
    sent = at
    dialog.clear()
    keymap.dispatch("session.child.first", "review")
    if (said) toast.show(toastOf(said))
    if (words) toast.show({ variant: "success", message: words, duration: 10_000 })
  }

  /** Further from the review on show when it waits for him no more by the lists as they are now, while `free` says so. */
  async function stillWaits(free: () => boolean) {
    const at = visit()
    const came = await store.refresh(screen.sessionID())
    if (!came || left || at !== visit() || sent === at || !free()) return
    if (rows().some((row) => row.task.id === target().entry)) return
    const words = screen.told()
    screen.leave()
    void leadOn(undefined, undefined, words)
  }
  // One that was held and is sent, here or on another device.
  createEffect(
    on(
      () => ({ id: target().entry, held: held(target().entry) }),
      (now, was) => {
        if (was?.held && !now.held && was.id === now.id) void stillWaits(() => !held(now.id))
      },
    ),
  )
  createEffect(on(onward.failures, screen.quiet, { defer: true }))

  /** The last end he can take back: in the chat Ctrl+Z is the terminal's own, so the toast's button does it. */
  let last: EndUndo | undefined
  /** An end in words, for where no review shows; what was told so last. */
  let told = ""
  function toastOf({ verdict, covered, held, stays, title }: Ended) {
    const end = last
    const list = store.waiting(screen.sessionID())
    told = [
      `${verdict === "pass" ? "Passed" : "Denied"}${coveredWords(covered, Number.POSITIVE_INFINITY)}${heldBy({ held, covered })}${namedBy(covered)}${title}.`,
      ...(typeof covered === "object" && "part" in covered ? [`${covered.rest}.`] : []),
      ...(stays ? [`Stays ${stays}.`] : []),
      ...(!list || list.failed
        ? []
        : [rows().length === 0 ? "Nothing is left to review." : "That was the last one that waits for you."]),
    ].join(" ")
    return {
      variant: verdict === "pass" ? ("success" as const) : ("info" as const),
      message: told,
      duration: 20_000,
      ...(end ? { action: { label: "Take back", run: () => void takeBack(end) } } : {}),
    }
  }

  /** His end of the review on show: sent after his answers before it, while he goes on. */
  function end(input: {
    readonly of: Whose
    readonly verdict: "pass" | "deny"
    /** His comment on the whole review, and as what is kept of it. */
    readonly text: string
    readonly words: readonly Word[]
    readonly unexplained: boolean
    readonly covered: Ended["covered"]
    readonly round: number | undefined
    readonly items: readonly PacerReviewItem[]
    readonly given: Iterable<Given>
    readonly answered: ReadonlyMap<string, ReadonlySet<number>>
  }) {
    const { of, verdict, items } = input
    const ended = target()
    const { entry: id, task, parts, at = 0 } = ended
    const on = walk()
    const api = store.api()
    const sessionID = screen.sessionID()
    sent = visit()
    const after = on.held ? (parts ?? []).slice(at + 1) : partsAfter(parts, at, input.answered)
    const said: Ended = {
      verdict,
      title: of.title,
      covered: input.covered,
      held: on.held === true || store.held.on(),
    }
    const given = [...input.given]
    const numberOf = (one: Parameters<typeof keyOf>[0]) => items.find((item) => keyOf(item) === keyOf(one))?.n
    const again = async ({ on, answer }: Given) => {
      const n = numberOf(on)
      if (n !== undefined) await api.mark({ sessionID, task, n: String(n), ...answerBody(answer), ...versionOf(on) })
    }
    /** What got no answer goes again before the end: the server refuses a deny whose reason it never got. */
    const wordsAgain = async () => {
      for (const one of kept.list().filter((one) => one.on && one.task === task && one.said === undefined)) {
        if (standing(one, task, items) !== "refused") continue
        for (const { note } of one.words)
          await api
            .note({
              sessionID,
              task,
              note: note.id,
              ...bodyOf({ ...note, item: numberOf(one.on!) ?? note.item }),
              ...versionOf(one.on!),
            })
            .then(
              () => kept.saved({ ...of, on: one.on }, note.id),
              () => undefined,
            )
      }
    }
    const saved = store
      .write(() =>
        answersFirst(given, again, async () => {
          await wordsAgain()
          return api.verdict({
            sessionID,
            task,
            verdict,
            comment: input.text,
            ...(input.unexplained ? { unexplained: true } : {}),
            ...(parts?.[at]?.his ? { needed: true } : {}),
          })
        }),
      )
      .then(
        (written) => {
          kept.ended(of)
          const stays = written.moved === false && !written.held ? written.state : undefined
          const now = { ...said, held: written.held, ...(stays ? { stays } : {}) }
          if (screen.said() === said) screen.say(now)
          else if (left && (stays || !now.held !== !said.held) && toast.currentToast?.message === told)
            toast.show(toastOf(now))
          onward.saved(id)
          void store.refresh(sessionID)
          // Nothing attached: his verdict opened the round it ended.
          return { round: written.round ?? input.round ?? 1 }
        },
        (error: unknown) => {
          const answers = given.filter((one) => one.lost).map(({ on, answer }) => ({ on: onOf(on), answer }))
          kept.notEnded(of, { verdict, answers }, input.words, isInvalidRequestError(error) ? error.message : undefined)
          screen.forget(undo)
          if (sent === visit() && !left) sent = undefined
          onward.back(id)
          onward.failed()
          if (!onward.showing())
            toast.show({
              variant: "error",
              title: `Not saved: ${of.title}`,
              message: `${reasonOf(error).replace(/\.$/, "")}. What you answered and wrote there is kept.`,
              duration: 20_000,
              action: { label: "Open it", run: () => openReview(dialog, { sessionID, task: id }) },
            })
          return undefined
        },
      )
    const undo: EndUndo = { kind: "verdict", target: ended, walk: on, title: of.title, saved }
    last = undo
    screen.remember(undo)
    if (after.length === 0) onward.end(id)
    void leadOn(after.length === 0 ? undefined : partOf(id, after, 0), said)
  }

  /** Takes an end of his back, one on its way once the server has it, and shows that review again. */
  async function takeBack(end: EndUndo) {
    const sessionID = screen.sessionID()
    const { entry: id, task } = end.target
    const at = visit()
    if (!left && onward.saving(id)) screen.tell(`Taking back: ${end.title}`)
    try {
      const saved = await end.saved
      if (saved)
        await store.write(() =>
          store.api().undo({ sessionID, ...(end.walk.held ? { task: id, held: true } : { task, round: saved.round }) }),
        )
      onward.back(id)
      void store.refresh(sessionID)
      if (left) {
        // Read again, so the screen shows the round as the take-back left it, the whole comment included.
        await store.read(sessionID, task, true)
        return openReview(dialog, { sessionID, task })
      }
      if (at !== visit()) return screen.tell(`Taken back: ${end.title}`)
      if (end.walk.held) return go({ entry: id, task: id }, { task: id })
      go({ ...end.target }, end.walk)
    } catch (error) {
      if (!left) return screen.fail(error)
      toast.show({ variant: "error", message: `Not taken back: ${reasonOf(error)}` })
    }
  }

  return {
    walk,
    go,
    list,
    place,
    alone,
    /** Whether the walk is among what its reviewer passed. */
    passed: () => stood()?.passed === true,
    /** No key is for the review on show any more. */
    sent: () => sent !== undefined && sent === visit(),
    end,
    takeBack,
    /** To a review something is kept of. */
    toKept: ({ entry, task }: { readonly entry: string; readonly task: string }) =>
      go({ entry, task: entry, part: task }, held(entry) ? { task: entry, held: true } : walkTo(entry)),
    /** The review beside the one on show; out of those he steps through, the next that waits for him. */
    beside(direction: number): { readonly to: Target; readonly on: Walk } | undefined {
      if (alone()) return
      const { entry: id } = target()
      const out = place() === -1 || (walk().held === true && !held(id))
      const other = out ? next() : list()[place() + direction]
      return other === undefined ? undefined : { to: { entry: other, task: other }, on: out ? walkTo(other) : walk() }
    },
  }
}
