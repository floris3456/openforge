import { isInvalidRequestError } from "@opencode/client"
import type {
  PacerReview,
  PacerReviewAnswer,
  PacerReviewFile,
  PacerReviewItem,
  PacerReviewRound,
} from "@opencode/client"
import { TextAttributes, type ScrollBoxRenderable, type TimerHandle } from "@opentui/core"
import { useTerminalDimensions } from "../util/terminal-dimensions"
import { batch, createEffect, createMemo, createSignal, For, on, onCleanup, Show, untrack } from "solid-js"
import { createStore, produce, reconcile } from "solid-js/store"
import { useConfig } from "../config"
import { Keymap } from "../context/keymap"
import { useTheme } from "../context/theme"
import { useImageTerminal } from "../image/terminal"
import { useDialog } from "../ui/dialog"
import { useToast } from "../ui/toast"
import { createEarlier, EarlierMark, EarlierNone, wordsThen } from "./earlier"
import { createField } from "./field"
import { endWidth, HeldOnReview, takeBackHeld } from "./held-view"
import { refusalOf, useKept, type Whose } from "./keep"
import { createKeeping } from "./keeping"
import { commentNote, outOf, textOf, wordsOn, type Kept, type Word } from "./kept"
import { BAR, reviewLayout, rowFrom } from "./layout"
import {
  cellBox,
  cellPoint,
  cover,
  gridStep,
  inCell,
  markAt,
  nudge,
  outline,
  pan,
  POINTS_MAX,
  REDRAW_MS,
  wholePixels,
  zoomAt,
  viewOf,
  zoomed,
  ZOOM_STEP,
  type Box,
  type Point,
  type Shape,
  type View,
} from "./marks"
import { NotePane } from "./note"
import { isComment, linesOf, noteID, numbered, placed, shapeOf, type Note, type Pane } from "./notes"
import { askedOf, coveredBy, coveredIn, coveredLines, coveredWords, passesPart, restWords } from "./asked"
import { AskedBlock } from "./asked-block"
import { hisFirst, othersIn, othersWords, partsIn, type Part } from "./needs"
import { openReview } from "./open"
import { passedOf, reasonOf as whyOf, waitingOf as waitsFor } from "./two"
import { keyOf, numberOf, placeOf, roundNow, sameVersion } from "./stays"
import { DecisionPane, PicturePane, TextPane, type MouseKind } from "./panes"
import { ago, Comment, Count, countWords, cut, Header, KeysLine, heldBy, namedBy, Others, Strip, StripLine, type Button, type Ended, type Key } from "./parts"
import { edges, reached, slid, speed } from "./slide"
import { useReview } from "./store"
import { decisionView, sizeWords, wordsLonger, wordsSize, wordsWhole, type Words } from "./words"

// openforge (the workspace's spec `docs/specs/review-in-openforge.md`, and its second version, which the owner passed
// on 2026-12-19): the person's review of a task's round over the whole window, in the theme's colours, laid out and
// keyed as CLIProxyPacer's dashboard: the header with its answer buttons, the panel of a picture beside its comparison
// (a text, a decision), the bar of the large count, the strip of items and the comment box, and the line of keys. P, D
// and X answer the item on show and go on to the next without an answer; C its comment; after the last, the comment on
// the whole review, and Enter ends it. Notes go on a picture as boxes (a drag) and outlines (clicks), by keys through
// N's grid, and on a text's lines; each is kept at once, its words typed in a box under it. Every write goes to CPP in
// the order made while the screen shows it at once, and names the item's version he saw; an answer that fails is put
// back, his words and marks are kept (keep.ts). An answer or a move works whatever is in hand: an open field's words are
// kept, a drawing is dropped, and Ctrl+Z brings an outline back.

type Answer = { readonly verdict: PacerReviewAnswer | null; readonly choice?: number }
type Undo = { readonly target: Target } & (
  | { readonly kind: "answer"; readonly on: PacerReviewItem; readonly previous: Answer; readonly outline?: Begun }
  | { readonly kind: "outline"; readonly on: PacerReviewItem; readonly outline: Begun }
  | { readonly kind: "verdict"; readonly round: number }
  | { readonly kind: "note"; readonly on?: PacerReviewItem; readonly before?: Note; readonly after?: Note }
  | { readonly kind: "comment"; readonly on: PacerReviewItem; readonly text: string }
  | { readonly kind: "kept"; readonly kept: Kept }
)

/** The number of the item he is on while it is out of the row: what is kept by an item's number is kept by this. */
const HELD = 0

/**
 * What the screen shows: `task`'s review, reached from `entry`, the review of the list it belongs to. A task whose steps
 * have items waiting shows those, part by part (`parts`, `at` the one on show). `round` is the round asked for; with
 * `from`, one CPP named as having a closed round's items, and the rounds it was reached through. `n` is the item it
 * starts at, else the first unanswered; `item` the one a link names, by the number people know it by. `part` is the step
 * to begin with among those that wait.
 */
type Target = {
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

type Outline = { readonly kind: "outline"; readonly pane: "result" | "compare"; readonly points: readonly Point[] }

/** An outline let go, and how its picture was on show. */
type Begun = Outline & { readonly zoom: number; readonly place: { readonly x: number; readonly y: number } }

/**
 * What is being drawn: a box dragged, from what its first cell covers of the picture to the cell the pointer is in, in
 * place of an outline of one point (`over`); an outline (the picture's pixels), N's grid, or a text's lines.
 */
type Draft =
  | {
      readonly kind: "box"
      readonly pane: "result" | "compare"
      readonly from: Box
      readonly to: Point
      readonly over?: Outline
    }
  | Outline
  | { readonly kind: "grid"; readonly pane: "result" | "compare"; readonly box: Box }
  | { readonly kind: "lines"; readonly pane: Pane; readonly from: number; readonly to: number; readonly keys: boolean }

const WORD = { picture: "picture", text: "text", decision: "decision" } as const

export function DialogReview(props: {
  readonly sessionID: string
  readonly task: string
  readonly round?: number
  readonly item?: number
  readonly linked?: boolean
  readonly held?: boolean
  readonly list?: readonly string[]
}) {
  const store = useReview()!
  const dialog = useDialog()
  const toast = useToast()
  const theme = useTheme().surface("dialog")
  const terminal = useImageTerminal()
  const config = useConfig()
  const dimensions = useTerminalDimensions()

  const [target, setTarget] = createSignal<Target>({
    entry: props.task,
    task: props.task,
    ...(props.round === undefined ? {} : { round: props.round }),
    ...(props.item === undefined ? {} : { item: props.item }),
  })
  const task = () => target().task
  const part = () => target().parts?.[target().at ?? 0]
  const [review, setReview] = createSignal<PacerReview>()
  /** Whether what shows is what CPP says now, not what was read ahead. */
  const [current, setCurrent] = createSignal(false)
  /** Whether the picture on show has gone to the terminal: the small ones out of view go only after it. */
  const [drawn, setDrawn] = createSignal(false)
  const [failed, setFailed] = createSignal<string>()
  const [index, setIndex] = createSignal(0)
  /** The item he is on as he saw it, while the review no longer has it (`gone`) or has a newer version of it. */
  const [held, setHeld] = createSignal<{ readonly item: PacerReviewItem; readonly gone: boolean }>()
  const kept = useKept()
  /** Whether he wrote or drew something on the item on show since it left the review or got a new version. */
  let fresh = false
  /** The picture the terminal has last been sent. */
  const [seen, setSeen] = createSignal<string>()
  /** Counts the reviews shown: a write's answer is for the one it was made in. */
  const [visit, setVisit] = createSignal(0)
  /** Whether he has pressed or clicked anything since the review opened. */
  let begun = false
  /** The review whose end he has sent: what comes of it is the end's to show. */
  let sent: number | undefined
  /** Whether the screen has closed: a review read by then changes nothing. */
  let left = false
  onCleanup(() => (left = true))
  /** What needed him in the entry on show when he opened it, by which one he answers stays where it is ({@link partsIn}). */
  let needed: { readonly entry: string; readonly keys?: ReadonlySet<string> } | undefined
  /** The item he went to the others from. */
  let leftAt: { readonly task: string; readonly n: number } | undefined
  const [answers, setAnswers] = createStore<Record<number, Answer>>({})
  const [comments, setComments] = createStore<Record<number, { id?: string; text: string }>>({})
  const [notes, setNotes] = createSignal<readonly Note[]>([])
  const [whole, setWhole] = createSignal("")
  /** The comment box is the whole review's: from its end being asked for until he looks at an item again. */
  const [ending, setEnding] = createSignal(false)
  /** The end was asked for once on this review: Enter asks for it again, on a round answered anew after its end too. */
  const [askedEnd, setAskedEnd] = createSignal(false)
  const [askedWhy, setAskedWhy] = createSignal(false)
  const [wholeVerdict, setWholeVerdict] = createSignal<"pass" | "deny">()
  const [field, setField] = createSignal<"item" | "whole" | "note">()
  const [single, setSingle] = createSignal<"result" | "compare">()
  const [zoom, setZoom] = createSignal(1)
  const [place, setPlace] = createSignal({ x: 0.5, y: 0.5 })
  const [draft, setDraft] = createSignal<Draft>()
  const [selected, setSelected] = createSignal<string>()
  const [editing, setEditing] = createSignal<string>()
  const [menu, setMenu] = createSignal<{ id: string; pane: Pane; at: Point }>()
  const [hovered, setHovered] = createSignal<string>()
  const [texts, setTexts] = createSignal(true)
  // The words longer than their few lines, all of them shown (W), and how many lines down.
  const [opened, setOpened] = createSignal(false)
  const [down, setDown] = createSignal(0)
  const [agents, setAgents] = createSignal(true)
  const [files, setFiles] = createStore<Record<string, Uint8Array | "failed">>({})
  const undo: Undo[] = []
  /** Whether the held reviews are listed over the panel. */
  const [listing, setListing] = createSignal(false)
  /** The reviews he ended here, held or not: his end never comes back to one. */
  const put = new Set<string>()
  const views = new Map<string, View>()
  const scrolls = new Map<string, ScrollBoxRenderable>()
  let press: { pane: "result" | "compare"; at: Point; from: Box; dragged: boolean } | undefined
  /** Where the pointer is while a mark is made, and from how far each edge of the pane slides the picture. */
  let pointer: { pane: "result" | "compare"; at: Point; from: readonly number[] } | undefined
  let sliding: TimerHandle | undefined
  const now = () => store.now()

  /** The part of his list this review stood in when it opened, while he sees two: he stays in it though the review leaves it. */
  const stood = createMemo<{ readonly passed: boolean; readonly tasks: readonly string[] } | undefined>((was) => {
    if (was) return was
    const list = store.waiting(props.sessionID)?.list
    if (!list?.inTwo) return
    const passed = passedOf(list)
    return [passed, waitsFor(list)].flatMap((part) => {
      const tasks = part.map((item) => item.task.id)
      return tasks.includes(props.task) ? [{ passed: part === passed, tasks }] : []
    })[0]
  })
  const list = () => {
    const held = store.waiting(props.sessionID)
    return props.list ?? stood()?.tasks ?? (held ? waitsFor(held.list).map((item) => item.task.id) : [])
  }
  const place_ = () => list().indexOf(target().entry)
  /** Opened by a link, and none of this chat's list: no review comes before or after it. */
  const alone = () => props.linked === true && place_() === -1

  // Each opening reads the review again: the one read ahead shows meanwhile, as it was then, and gives way to what CPP
  // keeps now (a round handed in since, a note made elsewhere or before the screen last closed).
  let landed: Promise<PacerReview> | undefined
  /** The parts of an entry that wait, by its own read. */
  const partsNow = (entry: string, read: PacerReview) => {
    const { parts, keys } = partsIn(read, needed?.entry === entry ? needed.keys : undefined)
    needed = { entry, keys }
    return parts
  }
  /** The review as CPP has it now, under the item he is on. */
  const reload = () => {
    const shown = untrack(target)
    return store.reread(props.sessionID, shown.parts ? [shown.task, shown.entry] : [shown.task], props.held).then(
      ([read, entry]) => {
        if (left || shown !== untrack(target) || sent === untrack(visit)) return
        const whole = entry ?? (shown.task === shown.entry ? read : undefined)
        stay(shown, read!, whole && partsNow(shown.entry, whole))
      },
      () => undefined,
    )
  }
  let stayed: Target | undefined
  let taken: PacerReviewRound | undefined
  function stay(shown: Target, read: PacerReview, waiting?: readonly Part[]) {
    const was = untrack(items)
    const before = was.slice(0, untrack(index)).map(keyOf)
    const on = untrack(item)
    const old = untrack(round)
    const answered = new Set(was.filter((one) => untrack(() => answers[one.n]?.verdict)).map(keyOf))
    // Nothing is there any more to show the item on: what he types is his words on it all the same.
    if (!roundOf(read)) untrack(letGo)
    batch(() => {
      setCurrent(true)
      setFailed(undefined)
      stayed = stillAt(shown, read, untrack(round), waiting)
      setTarget(stayed)
      setReview(read)
      taken = untrack(round)
      if (!taken) return outOf(was, [], (one) => answered.has(keyOf(one))).forEach(keepLeft)
      const judged = read.rounds.some((one) => one.round === old?.round && one.verdict !== undefined)
      const out = judged ? [] : outOf(was, waitingOf(taken), (one) => answered.has(keyOf(one)))
      take(taken, on && { item: on, before, out })
    })
  }
  const open = (shown: Target) => {
    landed = undefined
    const ahead = store.ahead(props.sessionID, shown.task, props.held)
    if (ahead) void show(shown, ahead, true)
    return show(shown, store.read(props.sessionID, shown.task, true, props.held))
  }
  const show = (shown: Target, reading: Promise<PacerReview>, early = false) =>
    reading.then(
      (read) => {
        if (left || shown !== untrack(target) || (early && landed)) return
        if (!early) landed = reading
        const was = untrack(review)
        if (was && JSON.stringify(was) === JSON.stringify(read)) return void setCurrent(!early)
        if (was && begun) return void reload()
        // Goes on only by what CPP says now: a part read ahead may have been ended since.
        const whole = shown.parts === undefined && shown.task === shown.entry
        const next = onward(shown, read, whole ? partsNow(shown.entry, read) : undefined)
        if (next) return early ? undefined : void setTarget(next)
        batch(() => {
          setCurrent(!early)
          setReview(read)
          setFailed(undefined)
        })
      },
      (error: unknown) => {
        if (shown === untrack(target) && !early) setFailed(error instanceof Error ? error.message : String(error))
      },
    )

  const resetView = () =>
    batch(() => {
      setDraft(undefined)
      setSelected(undefined)
      setEditing(undefined)
      setMenu(undefined)
      setHovered(undefined)
      setZoom(1)
      setPlace({ x: 0.5, y: 0.5 })
      press = undefined
    })

  createEffect(
    on(target, (shown) => {
      if (shown === stayed) return
      begun = false
      fresh = false
      if (!shown.parts) needed = leftAt = undefined
      batch(() => {
        setVisit((value) => value + 1)
        setListing(false)
        setHeld(undefined)
        setRefusal(undefined)
        setTold(undefined)
        keeping.leave()
        openWords(false)
        setReview(undefined)
        setCurrent(false)
        setDrawn(false)
        setFailed(undefined)
        setJustEnded(undefined)
        setDropped(false)
        setIndex(0)
        setAnswers(reconcile({}))
        setComments(reconcile({}))
        setNotes([])
        setWhole("")
        setEnding(false)
        setAskedEnd(false)
        setAskedWhy(false)
        setWholeVerdict(undefined)
        setField(undefined)
        written.left()
        setSingle(undefined)
        resetView()
      })
      void open(shown)
    }),
  )

  const wanted = createMemo((): Wanted => {
    const read = review()
    return read ? wantedOf(read, target(), part()?.round) : {}
  })
  const round = () => wanted().round
  /** What the round says to the person, where the layout has it: a hint, so in the colour of one. */
  const notice = () => {
    const said = layout().notice
    return { frame: said && "frame" in said ? said.frame : undefined, rows: said && "rows" in said ? said.rows : [] }
  }
  /**
   * Set while the round on show ended without a verdict: it is looked at, and takes no answers, notes or comments. One an
   * agent passed closes with its step while its items still wait for the person: CPP names it as such a part.
   */
  const closed = () => (part()?.round === round()?.round ? undefined : round()?.closed)
  /** Set while the note alone is what he judges: nothing is attached, and his verdict is on the task or step whole. */
  const noted = () => (round()?.items.length ? undefined : ended() ? undefined : review()?.unattached)
  /** Set while nothing is handed in yet: there is no round that could keep an answer or a comment. */
  const empty = () => review() !== undefined && round() === undefined && !noted()
  /** His end of the review on show that is held, of the round before a newer one too. */
  const heldEnd = () => {
    const own = round()?.held
    if (own || (target().round !== undefined && !target().from)) return own
    return (
      review()?.rounds.findLast((one) => one.held)?.held ??
      (props.held ? store.held.items().find((one) => one.task.id === target().entry)?.held : undefined)
    )
  }
  /** How the round on show ended, while it did. */
  const ended = () => {
    if (closed()) return "closed"
    const verdict = round()?.verdict
    return verdict && (verdict === "pass" ? "passed" : "denied")
  }
  /** What the passes of the round on show cover, each as he answered it. */
  const covered = () => coveredIn(judging().map((one) => ({ item: one, verdict: answers[one.n]?.verdict })))
  /**
   * Set while there is only something to look at: the round on show is decided or closed, or there is none (`done`), or an
   * earlier version is on show. An answer names no round, and CPP takes it for the task's open one, so one given here
   * would land on an item of that.
   */
  const done = () => empty() || ended() !== undefined
  const over = () => earlier.on() || done()
  /** Set while the item on show takes no answer from him: it has left the review, or the round is over. */
  const locked = () => over() || held()?.gone === true
  /** Where to go on to from a closed round: the newer version of the item on show, else the round CPP names. */
  const moved = (): { readonly task: string; readonly round?: number; readonly n?: number } | undefined => {
    const to = closed()
    const newer = to && item()?.newer
    if (newer) return newer
    if (!to?.task || (to.task === task() && (to.round === undefined || to.round === round()?.round))) return
    return { task: to.task, round: to.round }
  }
  function follow() {
    const to = moved()
    const read = review()
    if (to) setTarget((shown) => goneOn(shown, to, read && partsNow(shown.entry, read)))
  }

  // What the round says, as the screen starts from: its answers, the person's comments, the notes and the whole comment.
  createEffect(
    on(round, (shown) => {
      if (shown && shown !== taken) take(shown)
    }),
  )
  /** With the item he is `on`, that one stays, with its notes; else it is the one asked for or the first unanswered. */
  function take(
    shown: PacerReviewRound,
    on?: {
      readonly item: PacerReviewItem
      readonly before: readonly string[]
      readonly out: readonly PacerReviewItem[]
    },
  ) {
    const waiting = waitingOf(shown)
    const stands = on && placeOf(waiting, on.item, on.before)
    const now = stands && !stands.gone ? waiting[stands.at] : undefined
    on?.out.filter((one) => keyOf(one) !== keyOf(on.item)).forEach(keepLeft)
    const holds = on !== undefined && (!now || !sameVersion(on.item, now))
    const comment = holds ? untrack(() => comments[on.item.n]) : undefined
    // Its own notes while it is out of the row; else the one he is typing, should the round not have it.
    const own = untrack(notes).flatMap((note) =>
      note.item !== on?.item.n || !(holds || (note.id === editing() && !shown.notes.some((one) => one.id === note.id)))
        ? []
        : [{ ...note, item: holds ? HELD : now!.n }],
    )
    // What the server didn't take stays on the version it was written on.
    const unsaved = untrack(ended) ? [] : untrack(() => unsavedOn(waiting))
    const marks = unsaved.filter((note) => !isComment(note) && !own.some((one) => one.id === note.id))
    const known = new Set([...own, ...marks].map((note) => note.id))
    const wrote = kept.of({ entry: "", task: untrack(task), title: "" })
    batch(() => {
      setAnswers(
        reconcile(
          Object.fromEntries(
            waiting.map((item) => [
              item.n,
              { verdict: item.verdict ?? null, ...(item.choice === undefined ? {} : { choice: item.choice }) },
            ]),
          ),
        ),
      )
      setComments(
        reconcile(
          Object.fromEntries([
            ...[...shown.notes, ...unsaved]
              .filter(isComment)
              .map((note) => [note.item, { id: note.id, text: note.text }]),
            ...(comment ? [[HELD, { ...comment }]] : []),
          ]),
        ),
      )
      setNotes([...shown.notes.filter((note) => !isComment(note) && !known.has(note.id)), ...marks, ...own])
      setWhole(wrote?.words[0]?.note.text ?? shown.comment ?? (on ? untrack(whole) : ""))
      if (on && stands) {
        setHeld(holds ? { item: { ...on.item, n: HELD, place: numberOf(on.item) }, gone: stands.gone } : undefined)
        if (holds) {
          setRefusal(undefined)
          keeping.leave()
          if (!stands.gone || on.out.some((one) => keyOf(one) === keyOf(on.item))) fresh = true
          holdNow()
        }
        if (!holds) fresh = false
        return setIndex(stands.at)
      }
      const asked = untrack(target)
      const at = waiting.findIndex((one) =>
        asked.n !== undefined ? one.n === asked.n : asked.item !== undefined && numberOf(one) === asked.item,
      )
      const first = waiting.slice(0, untrack(part)?.his?.length || undefined).findIndex((one) => !one.verdict)
      setIndex(at !== -1 ? at : first === -1 ? 0 : first)
    })
  }

  /** The one item with this number, the one out of the row included; and the number an item has now. */
  const itemAt = (n: number | undefined) => (n === HELD ? held()?.item : items().find((one) => one.n === n))
  const nOf = (on: PacerReviewItem) => {
    const out = held()?.item
    return out && keyOf(out) === keyOf(on) ? HELD : items().find((one) => keyOf(one) === keyOf(on))?.n
  }
  /** The number of that very version of an item, if it is here: a write of his lands on no other. */
  const seenAs = (on: PacerReviewItem) => {
    const n = nOf(on)
    const now = itemAt(n)
    return now && sameVersion(now, on) ? n : undefined
  }
  const whose = (on?: PacerReviewItem): Whose => ({
    entry: target().entry,
    task: task(),
    title: review()?.task.title ?? task(),
    ...(on ? { on } : {}),
  })
  /** His words and marks on an item, as the screen has them. */
  function hisOn(on: PacerReviewItem) {
    const comment = comments[on.n]
    return wordsOn(notes(), on.n, comment?.id ? commentNote(on, comment.id, comment.text) : undefined)
  }
  /** What he wrote on an item that was taken out while he was on another stays his. */
  const keepLeft = (one: PacerReviewItem) =>
    untrack(() => {
      const words = hisOn(one)
      if (words.length > 0) kept.hold(whose(one), "left", words)
    })
  /** The words the server didn't take on these versions of the items, as notes on them. */
  const unsavedOn = (here: readonly PacerReviewItem[]): Note[] =>
    here.flatMap((one) => (kept.of(whose(one))?.words ?? []).map((word) => ({ ...word.note, item: one.n })))
  /** Keeps what he has on the item on show, which left the review or has a new version: nothing of it is sent. */
  function holdNow() {
    const out = held()
    if (out && fresh) kept.hold(whose(out.item), out.gone ? "left" : "newer", hisOn(out.item))
  }
  /** Shows the item at a place of the row; the one out of it goes, and what he wrote on it is kept as that one's. */
  function goTo(at: number) {
    keepPlace()
    batch(() => {
      keeping.leave()
      if (held()) {
        setComments(produce((all) => void delete all[HELD]))
        setNotes((all) => all.filter((note) => note.item !== HELD))
        fresh = false
        setHeld(undefined)
      }
      setIndex(at)
    })
  }

  /** A round's items, on a part only those that wait for the person: the others are settled, or still with a reviewer. */
  const waitingOf = (shown: PacerReviewRound) => {
    const only = part()?.items
    const waiting = only ? shown.items.filter((one) => only.includes(one.n)) : []
    return hisFirst(waiting.length > 0 ? waiting : shown.items, part())
  }
  const items = createMemo(() => {
    const shown = round()
    return shown ? waitingOf(shown) : []
  })
  /** How many of them, the first ones, are the row he steps through: those that need him, where others don't. */
  const rowSize = () => {
    const his = part()?.his
    return his ? Math.min(his.length, items().length) : items().length
  }
  /** Whether the item on show is one of the others. */
  const aside = () => {
    if (part()?.his === undefined) return false
    // The place of one that left his row's end is still his.
    return rowSize() === 0 || index() >= rowSize() + (held()?.gone ? 1 : 0)
  }
  /** What his end is on: the row, and those of the others he answered. */
  const judging = () => items().filter((one, at) => at < rowSize() || answers[one.n]?.verdict)
  const allAnswered = () => judging().every((one) => answers[one.n]?.verdict)
  const others = createMemo(() => othersIn(target().parts))
  /** The others' number and what holds for them, and the place of the one on show; none in a review of one kind. */
  const othersShown = () => {
    if (others().length === 0) return
    const n = aside() ? items()[index()]?.n : undefined
    const at = n === undefined ? -1 : others().findIndex((one) => one.at === (target().at ?? 0) && one.n === n)
    return { at: at === -1 ? undefined : at + 1, of: others().length, words: othersWords(target().parts!) }
  }
  /** The part he left for one of the others, or the one on show; its row is what the count is of. */
  const leftIn = () => {
    const { parts = [], at = 0 } = target()
    if (parts[at]?.his?.length !== 0) return at
    return Math.max(0, parts.findIndex((one) => one.task === leftAt?.task && one.his?.length))
  }
  // What the layout is reckoned from: the round as it was when it came on show. An item, a note or an answer that comes
  // while he looks moves nothing; only another window size or another round reckons anew. What was read ahead gives way
  // once to what CPP says now.
  type Basis = {
    readonly key: string
    readonly current: boolean
    readonly count: number
    readonly others: number
    readonly notice?: string
  }
  const basis = createMemo<Basis | undefined>((was) => {
    const shown = round()
    if (!shown) return
    const key = String(visit())
    const count = part()?.his ? (rowSize() || (target().parts?.[leftIn()]?.his?.length ?? 0)) : items().length
    const others = part()?.his ? Math.max(1, items().length - rowSize()) : 0
    // Others where there were none take their room at once, and give it back.
    const kept = was?.key === key && (was.current || !current()) && was.others > 0 === others > 0
    if (kept && (was.notice !== undefined || shown.notice === undefined)) return was
    if (kept) return { ...was, notice: shown.notice }
    return { key, current: current(), count, others, notice: shown.notice }
  })
  const layout = createMemo(() =>
    reviewLayout(dimensions().width, dimensions().height, {
      notice: basis()?.notice,
      count: empty() || noted() !== undefined ? undefined : (basis()?.count ?? 0),
      others: basis()?.others,
      end: endWidth(heldEnd()),
    }),
  )
  /** The items the row of small pictures holds: the others stand after his while he is on one of them. */
  const inRow = () => (aside() ? items() : items().slice(0, rowSize()))
  /** The first item in view of the row of small pictures: it moves with the item on show, not with items that come. */
  const row = createMemo<{ key?: string; index: number; places: number; first: number }>(
    (was) => {
      const now = { key: basis()?.key, index: index(), places: layout().bar.row.places }
      const count = inRow().length
      const stays = was.key === now.key && was.index === now.index && was.places === now.places
      if (stays) return { ...now, first: Math.max(0, Math.min(count - now.places, was.first)) }
      return { ...now, first: rowFrom(was.key === now.key ? was.first : 0, now.index, now.places, count) }
    },
    { index: 0, places: 0, first: 0 },
  )
  const item = (): PacerReviewItem | undefined => held()?.item ?? items()[index()]
  const earlier = createEarlier(store, () => props.sessionID, {
    task,
    round,
    item,
    held: () => held() !== undefined,
    drawn: () => shownNow() !== false,
    keys: () => keysOn(),
    leave: () => {
      remember(letGo())
      openWords(false)
    },
    tell: (words) => {
      if (words.length > 0) setRefusal(undefined)
      const { left, width } = layout().bar.row
      setTold(words.find((one) => one.length <= Math.max(width, layout().width - left)) ?? words.at(-1))
    },
    reason: reasonOf,
  })
  /** What is looked at: the item on show, or an earlier version of it, which takes nothing from him. */
  const looked = () => earlier.item() ?? item()
  const answered = () => items().slice(0, rowSize()).filter((one) => answers[one.n]?.verdict).length
  /** The item on show, whatever its place and number are. */
  const shownKey = createMemo(() => {
    const shown = item()
    return shown && keyOf(shown)
  })
  createEffect(on(shownKey, () => resetView(), { defer: true }))
  createEffect(on(shownKey, () => openWords(false), { defer: true }))

  // What the list says of the review on show: once its round or its items change there, it is read again.
  createEffect(() => {
    if (store.on()) onCleanup(store.watch(props.sessionID))
  })
  const listed = createMemo(() => {
    const { entry } = target()
    const list = store.waiting(props.sessionID)?.list
    const one = list?.items.find((item) => item.task.id === entry)
    const needs = one?.needs?.reduce((sum, need) => sum + need.items, 0)
    const end = store.held.items().find((item) => item.task.id === entry)?.held
    const says = one && [one.round, one.items, one.newest, one.steps, needs, list?.inTwo].join()
    return { entry, says: end ? `${says ?? ""} ${JSON.stringify(end)}` : says }
  })
  createEffect(
    on(listed, (now, was) => {
      if (was?.entry === now.entry && was.says !== undefined && was.says !== now.says) void reload()
    }),
  )

  const notesOn = () => earlier.notes() ?? notes()
  // The item's marks by pane, numbered; another author's hidden by A; all hidden while one is drawn.
  const marks = createMemo(() => {
    const shown = looked()
    if (!shown) return []
    return numbered(notesOn(), shown.n).filter((one) => agents() || one.note.by === undefined)
  })
  const visible = (pane: Pane) => (draft() ? [] : marks().filter((one) => one.note.pane === pane))

  // Pictures are read once shown: the item on show and the next; every picture's small copy for the strip.
  // Each is asked for once, whichever items share it: every answer is new bytes, which all of them would decode again.
  const asked = new Set<string>()
  const ask = (key: string, sha256: string, size?: "2560" | "320") => {
    if (asked.has(key)) return
    asked.add(key)
    store.file(sha256, size).then(
      (bytes) => setFiles(key, bytes),
      () => setFiles(key, "failed"),
    )
  }
  createEffect(() => {
    const shown = [...[item(), items()[index() + 1]].flatMap((one) => [one?.file, one?.compare]), ...earlier.files()]
    shown.forEach((file) => {
      if (!file) return
      const picture = file.mime.startsWith("image/") && file.mime !== "image/svg+xml"
      ask(file.sha256, file.sha256, picture ? "2560" : undefined)
    })
    inRow().forEach((one) => {
      if (one.kind === "picture" && one.file) ask(`${one.file.sha256}:320`, one.file.sha256, "320")
    })
  })

  // A refused write says so on the screen itself, in the row's place, until the next move: not as a toast, which would
  // cover the answer buttons in the top right while he answers on (task m5y148tgs6pn).
  const [refusal, setRefusal] = createSignal<string>()
  createEffect(on(shownKey, () => setRefusal(undefined), { defer: true }))
  // What a key of his did where nothing else shows it, said there too and as long.
  const [told, setTold] = createSignal<string>()
  createEffect(on(shownKey, () => setTold(undefined), { defer: true }))
  const tell = (words: string) => {
    setRefusal(undefined)
    setTold(words)
  }
  // What was just ended, on the review after it, said there too and as long: until he moves or answers.
  const [justEnded, setJustEnded] = createSignal<Ended>()
  // An outline dropped by an answer or a move, said there too, while the next Ctrl+Z brings it back.
  const [dropped, setDropped] = createSignal(false)
  const fail = (error: unknown) => setRefusal(`Not saved: ${reasonOf(error)}`)

  /**
   * Sends a word or a mark of his, naming the version `on` he saw. What isn't taken stays on the screen and is kept; where
   * another version stands by now, or none, the review is read again, which shows that.
   */
  function send(word: Word, on?: PacerReviewItem) {
    const at = visit()
    const id = task()
    const of = whose(on)
    const version = on?.version === undefined ? {} : { version: on.version }
    const { sessionID } = props
    void store
      .write(() =>
        word.as === "whole"
          ? store.api().comment({ sessionID, task: id, text: word.note.text })
          : store.api().note({ sessionID, task: id, note: word.note.id, ...bodyOf(word.note), ...version }),
      )
      .then(
        (written) => {
          kept.saved(of, word.note.id)
          if (heldEnd()) void store.refresh(sessionID)
          if (written.withdrawn !== undefined && at === visit()) void reload()
        },
        (error: unknown) => {
          const refusal = refusalOf(error)
          kept.refused(of, word, refusal)
          if (left)
            return toast.show({
              variant: "error",
              title: "Not saved: what you wrote is kept",
              message: textOf([word]).slice(2),
              action: { label: "Open it", run: () => openReview(dialog, { sessionID, task: of.entry }) },
            })
          if (at !== visit()) return
          // What was said before gives way to this, which the line over the small pictures tells.
          setRefusal(undefined)
          setTold(undefined)
          if (refusal.why !== "refused") void reload()
        },
      )
  }

  /** Takes a note of his away; one the server never had is only kept no more. */
  function unsend(id: string, on: PacerReviewItem | undefined, back: () => void) {
    const at = visit()
    const from = task()
    const unsaved = kept.of(whose(on))?.words.some((word) => word.note.id === id) === true
    kept.saved(whose(on), id)
    void store
      .write(() => store.api().unnote({ sessionID: props.sessionID, task: from, note: id }))
      .then(
        (written) => {
          if (written.withdrawn !== undefined && at === visit()) void reload()
        },
        (error: unknown) => {
          if (unsaved && refusalOf(error).said !== undefined) return
          if (at === visit()) back()
          fail(error)
        },
      )
  }

  function remember(entry: Undo | undefined) {
    if (!entry) return
    undo.push(entry)
    setDropped("outline" in entry && entry.outline !== undefined)
  }

  /**
   * Leaves what is in hand, for an answer, a move or another tool: an open field with its words kept, a drawing dropped.
   * It never makes a note of one. An outline comes back as the entry that undoes its loss.
   */
  function letGo(): Extract<Undo, { kind: "outline" }> | undefined {
    const drawn = draft()
    const current = drawn?.kind === "box" ? drawn.over : drawn
    const shown = item()
    if (field()) leaveField(true)
    press = undefined
    batch(() => {
      setDraft(undefined)
      setSelected(undefined)
      setMenu(undefined)
    })
    if (!shown || current?.kind !== "outline") return
    return { kind: "outline", target: target(), on: shown, outline: { ...current, zoom: zoom(), place: place() } }
  }

  function answerItem(n: number, next: Answer, undoable: { readonly outline?: Begun } | false = {}) {
    setJustEnded(undefined)
    setRefusal(undefined)
    const at = visit()
    const on = itemAt(n)
    const id = task()
    // Copies, not the store's own objects: a store's setter merges into those, so they would read as the new answer.
    const was = answers[n]
    const previous: Answer = was ? { verdict: was.verdict, choice: was.choice } : { verdict: null }
    setAnswers(n, { choice: undefined, ...next })
    if (undoable && on) remember({ kind: "answer", target: target(), on, previous, outline: undoable.outline })
    void store
      .write(() =>
        store.api().mark({
          sessionID: props.sessionID,
          task: id,
          n: String(n),
          verdict: next.verdict,
          ...(next.choice === undefined ? {} : { choice: next.choice }),
          ...(on?.version === undefined ? {} : { version: on.version }),
        }),
      )
      .then(
        (written) => {
          if (heldEnd()) void store.refresh(props.sessionID)
          if (written.withdrawn !== undefined && at === visit()) void reload()
        },
        (error: unknown) => {
          const now = at === visit() && on ? nOf(on) : undefined
          if (now !== undefined) setAnswers(now, previous)
          const { why } = refusalOf(error)
          if (why === "refused" || !on) return fail(error)
          setRefusal(
            `Nothing was answered: “${on.name}” ${why === "left" ? "is no longer in the review" : "has a new version"}`,
          )
          if (at === visit()) void reload()
        },
      )
  }

  function answer(verdict: PacerReviewAnswer, choice?: number) {
    if (earlier.on()) return earlier.refuse()
    // Its end is sent: a key pressed on is not for it any more.
    if (over() || sent === visit()) return
    if (held() && (choice === undefined || item()?.kind === "decision")) return goOn()
    // A round without items is passed or denied whole, then asks for its comment.
    if ((round() || noted()) && items().length === 0 && verdict !== "dismiss" && choice === undefined) {
      letGo()
      setJustEnded(undefined)
      setRefusal(undefined)
      setWholeVerdict(verdict)
      return askEnd()
    }
    const shown = item()
    if (!shown) return
    if (choice !== undefined && (shown.kind !== "decision" || choice > (shown.options?.length ?? 0))) return
    const outline = letGo()?.outline
    answerItem(
      shown.n,
      {
        verdict,
        ...(shown.kind === "decision" && verdict === "pass" ? { choice: choice ?? answers[shown.n]?.choice ?? 1 } : {}),
      },
      { outline },
    )
    advance()
  }

  /** An answer on an item out of the row is kept nowhere: on from one that left; a new version is looked at first. */
  function goOn() {
    const { gone, item: out } = held()!
    const left = letGo()
    if (gone && items().length === 0) return
    const open = [...items().keys()].filter((at) => at < rowSize() && !answers[items()[at]!.n]?.verdict)
    const next = gone ? (open.find((at) => at >= index()) ?? open[0] ?? Math.min(index(), items().length - 1)) : index()
    goTo(next)
    remember(left)
    if (!gone) setRefusal(`Not answered: this is the ${WORD[out.kind]}'s new version, look at it first`)
  }

  function advance() {
    const all = items().slice(0, rowSize())
    const next = [...all.slice(index() + 1), ...all.slice(0, index() + 1)].find((one) => !answers[one.n]?.verdict)
    if (next) return goTo(all.indexOf(next))
    askEnd()
  }

  /** The end of the review: its comment is asked for, and Enter there ends it. */
  const askEnd = () =>
    batch(() => {
      setEnding(true)
      setAskedEnd(true)
      setField("whole")
    })
  /** Whether Enter asks for the end: every item answered, on a round not ended yet or once its end was asked for. */
  const endable = () =>
    !closed() &&
    allAnswered() &&
    (askedEnd() || (judging().length > 0 && round()?.verdict === undefined))

  /** Opens the comment of the item on show, or of the whole review at its end. */
  function openComment() {
    if (earlier.on()) return earlier.refuse()
    if (closed()) return follow()
    if (over()) return
    if (field() === "item" || field() === "whole") return
    remember(letGo())
    setField(ending() || noted() ? "whole" : "item")
  }

  function saveComment(n: number, text: string, kind: PacerReviewItem["kind"]) {
    const was = comments[n]
    const before = was ? { id: was.id, text: was.text } : undefined
    if ((before?.text ?? "") === text) return
    const note = before?.id ?? noteID()
    const on = itemAt(n)
    setComments(n, { id: text ? note : undefined, text })
    if (n === HELD) return wroteOnHeld()
    if (text) return send({ note: commentNote({ n, kind }, note, text), as: "note" }, on)
    unsend(note, on, () => {
      const now = on ? nOf(on) : undefined
      if (now !== undefined) setComments(now, before ?? { text: "" })
    })
  }

  /** What he writes on an item that left or has a new version joins what is kept of it. */
  function wroteOnHeld() {
    fresh = true
    holdNow()
  }

  // A note made, changed or removed: shown at once, sent in order, put back when refused.
  const swap = (gone: Note | undefined, next: Note | undefined) =>
    setNotes((all) => {
      const at = all.findIndex((one) => one.id === (gone ?? next)?.id)
      if (!next) return all.filter((one) => one.id !== gone?.id)
      if (at === -1) return [...all, next]
      return all.map((one, place) => (place === at ? next : one))
    })

  /** The comment on the whole review, kept by CPP as typed: the screen closed before the end doesn't lose it. */
  function saveWhole(text: string) {
    if (whole() === text) return
    setWhole(text)
    if (!over()) send(wholeWord(text))
  }

  function writeNote(before: Note | undefined, after: Note | undefined, undoable = true) {
    const { item: n, id: note } = (after ?? before)!
    const on = itemAt(n)
    swap(before, after)
    if (undoable) remember({ kind: "note", target: target(), on, before, after })
    if (n === HELD) return wroteOnHeld()
    if (after) return send({ note: after, as: "note" }, on)
    unsend(note, on, () => swap(undefined, before))
  }

  /** Whether the item on show can be seen, by what the terminal was sent; `failed` when it never will. */
  function shownNow() {
    const file = item()?.file
    if (!current() || !file) return current()
    const bytes = files[file.sha256]
    if (bytes === "failed") return "failed"
    return bytes !== undefined && (!isPicture(file) || seen() === file.sha256)
  }

  const keeping = createKeeping(kept, store, () => props.sessionID, {
    task,
    item,
    items,
    held: () => held() !== undefined,
    over: done,
    open: () => review()?.rounds.some((one) => one.items.length > 0 && !one.verdict && !one.closed) === true,
    seen: shownNow,
    comment: (n) => comments[n]?.text ?? "",
    reload,
    show: showItem,
    goTo: ({ entry, task }) => {
      const left = letGo()
      const { parts = [] } = target()
      const at = parts.findIndex((part) => part.task === task)
      setTarget(at === -1 ? { entry, task: entry, part: task } : partOf(target().entry, parts, at))
      remember(left)
    },
    send,
    mark: (note) => writeNote(undefined, note),
    say: (on, text) => {
      remember({ kind: "comment", target: target(), on, text: comments[on.n]?.text ?? "" })
      saveComment(on.n, text, on.kind)
    },
    thrown: (kept) => remember({ kind: "kept", target: target(), kept }),
    tell,
    refuse: setRefusal,
    reason: reasonOf,
  })

  const noteOf = (id: string | undefined) => notesOn().find((one) => one.id === id)

  /** A new mark on a picture, kept at once without words and selected, so Shift+arrows size it and Enter types. */
  function newMark(pane: "result" | "compare", shape: Shape) {
    const shown = item()
    if (!shown) return
    const note: Note = {
      id: noteID(),
      item: shown.n,
      pane,
      text: "",
      x: shape.x,
      y: shape.y,
      w: shape.w,
      h: shape.h,
      ...(shape.points ? { points: shape.points.map(([x, y]) => [x, y] as [number, number]) } : {}),
    }
    writeNote(undefined, note)
    batch(() => {
      setDraft(undefined)
      setSelected(note.id)
    })
    return note
  }

  function newLines(pane: Pane, from: number, to: number) {
    const shown = item()
    if (!shown) return
    const first = Math.min(from, to)
    const last = Math.max(from, to)
    const file = pane === "compare" ? shown.compare : shown.file
    const bytes = file ? files[file.sha256] : undefined
    const quote =
      bytes instanceof Uint8Array
        ? new TextDecoder()
            .decode(bytes)
            .split("\n")
            .slice(first - 1, last)
            .join("\n")
            .slice(0, 200)
        : undefined
    const note: Note = {
      id: noteID(),
      item: shown.n,
      pane,
      text: "",
      line: first,
      to: last,
      ...(quote ? { quote } : {}),
    }
    writeNote(undefined, note)
    batch(() => {
      setDraft(undefined)
      setSelected(note.id)
    })
    return note
  }

  function openNote(id: string) {
    if (over()) return setSelected(id)
    if (field()) leaveField(true)
    batch(() => {
      setMenu(undefined)
      setSelected(id)
      setEditing(id)
      setField("note")
    })
  }

  function removeNote(id: string | undefined) {
    if (field()) leaveField(true)
    const note = noteOf(id)
    if (!note || note.by !== undefined || over()) return
    batch(() => {
      setMenu(undefined)
      setSelected(undefined)
      setEditing(undefined)
    })
    writeNote(note, undefined)
  }

  /** Unanswered denies that nothing on them explains: the end asks why once. */
  const unexplained = () =>
    items().filter(
      (one) =>
        answers[one.n]?.verdict === "deny" &&
        !(comments[one.n]?.text ?? "").trim() &&
        !notes().some((note) => note.item === one.n && note.by === undefined && note.text.trim()),
    )

  function end() {
    if (sent === visit()) return
    const shown = round()
    if (shown ? closed() : !noted()) return
    const text = whole()
    if (items().length === 0 && !wholeVerdict()) return
    const denied =
      items().length === 0 ? wholeVerdict() === "deny" : items().some((one) => answers[one.n]?.verdict === "deny")
    const why = denied && !text.trim() && (items().length === 0 || unexplained().length > 0)
    if (why && !askedWhy()) return setAskedWhy(true)
    const ended = target()
    const at = visit()
    sent = at
    const id = ended.task
    const verdict = denied ? "deny" : "pass"
    const passed = denied ? undefined : covered()
    const of = whose()
    const order = list()
    const from = place_()
    const loose = alone()
    keeping.beforeEnd()
    void store
      .write(() =>
        store.api().verdict({
          sessionID: props.sessionID,
          task: id,
          verdict,
          comment: text,
          ...(why ? { unexplained: true } : {}),
          ...(ended.parts?.[ended.at ?? 0]?.his ? { needed: true } : {}),
        }),
      )
      .then(
        async (written) => {
          kept.saved(of, WHOLE)
          const title = review()?.task.title ?? id
          const stays = written.moved === false && !written.held ? written.state : undefined
          // Nothing attached: his verdict opened the round it ended.
          const judged = written.round ?? shown?.round ?? 1
          remember({ kind: "verdict", target: ended, round: judged })
          const reading = store.refresh(props.sessionID)
          // The task's other parts first, by what waits now: one ended elsewhere is gone, one handed in since is there.
          // What needs him is as CPP says now: what he answered among the others and hasn't sent does too.
          const now = ended.parts
            ? await store.read(props.sessionID, ended.entry, true, props.held).then(
                (read) => partsIn(read),
                () => ({ parts: ended.parts, keys: undefined }),
              )
            : undefined
          const none = ended.parts?.some((one) => one.his) && now?.keys?.size === 0
          // Of a held one those after it; of any other those he hasn't ended, as all of them show once he has.
          const left = none
            ? undefined
            : props.held
              ? ended.parts?.slice((ended.at ?? 0) + 1)
              : now?.parts?.filter((one) => !one.held && one.his?.length !== 0 && (one.task !== id || one.round !== judged))
          if (!left?.length) put.add(ended.entry)
          if (at !== visit()) return
          needed = now?.keys && { entry: ended.entry, keys: now.keys }
          // Then the reviews after it, then those before it that he skipped, as far as they wait by what is known now:
          // the list is long to read. That none is left is said by CPP's answer alone.
          const another = () => {
            if (loose) return
            const open = props.held ? store.held.items() : store.waiting(props.sessionID)?.list.items
            const waits = open?.map((one) => one.task.id) ?? order
            return [...order.slice(from + 1), ...order.slice(0, Math.max(0, from)), ...list()].find(
              (one) => !put.has(one) && waits.includes(one),
            )
          }
          if (!left?.length && !another()) await reading
          if (at !== visit()) return
          const other = another()
          const waits = store.waiting(props.sessionID)
          const next: Target | undefined = left?.length
            ? partOf(ended.entry, left, 0)
            : other
              ? { entry: other, task: other }
              : undefined
          if (next) {
            setTarget(next)
            // Over the strip: a toast would cover the answer buttons, just when he wants to answer this one.
            setJustEnded({ verdict, title, covered: passed, ...(stays ? { stays } : {}), held: written.held })
            return
          }
          // Back in the chat, where Ctrl+Z is the terminal's own: the toast's button takes it back, and shows it again.
          dialog.clear()
          const sessionID = props.sessionID
          toast.show({
            variant: verdict === "pass" ? "success" : "info",
            message: [
              `${verdict === "pass" ? "Passed" : "Denied"}${coveredWords(passed, Number.POSITIVE_INFINITY)}${heldBy({ held: written.held, covered: passed })}${namedBy(passed)}${title}.`,
              ...(typeof passed === "object" && "part" in passed ? [`${passed.rest}.`] : []),
              ...(stays ? [`Stays ${stays}.`] : []),
              ...(!waits || waits.failed
                ? []
                : waits.list.items.every((one) => put.has(one.task.id))
                  ? ["Nothing is left to review."]
                  : loose
                    ? []
                    : [`That was the last ${props.held ? "held one" : "one here"}.`]),
            ].join(" "),
            duration: 20_000,
            action: {
              label: "Take back",
              run: () =>
                void (
                  props.held
                    ? takeBackHeld(store, dialog, sessionID, ended.entry)
                    : store
                        .write(() => store.api().undo({ sessionID, task: id, round: judged }))
                        // Read again, so the screen shows the round as the take-back left it, the whole comment included.
                        .then(() => store.read(sessionID, id, true))
                        .then(() => {
                          void store.refresh(sessionID)
                          openReview(dialog, { sessionID, task: id })
                        })
                )
                  .catch((error: unknown) =>
                    toast.show({
                      variant: "error",
                      message: `Not taken back: ${error instanceof Error ? error.message : "CLIProxyPacer didn't answer"}`,
                    }),
                  ),
            },
          })
        },
        (error: unknown) => {
          sent = undefined
          if (text.trim()) kept.refused(of, wholeWord(text), refusalOf(error))
          fail(error)
        },
      )
  }

  function back() {
    const last = undo.pop()
    setDropped(false)
    if (!last) return
    if (last.kind === "kept") {
      setTold(undefined)
      return kept.back(last.kept)
    }
    // Something done on another review: that one shows first, and the next Ctrl+Z takes it back there.
    if (last.kind !== "verdict" && last.target.task !== task()) {
      setTarget(last.target)
      return remember(last)
    }
    const n = last.kind !== "verdict" && last.on ? seenAs(last.on) : undefined
    if (last.kind !== "verdict" && last.on && (n === undefined || (n === HELD && last.kind === "answer")))
      return setRefusal(`Nothing to take back: that ${WORD[last.on.kind]} left the review or has a new version since`)
    if (last.kind === "comment") return saveComment(n!, last.text, last.on.kind)
    if (last.kind === "answer") {
      answerItem(n!, last.previous, false)
      setEnding(false)
      if (last.outline) drawAgain(n!, last.outline)
      return
    }
    if (last.kind === "outline") return drawAgain(n!, last.outline)
    if (last.kind === "note") {
      batch(() => {
        setSelected(undefined)
        setEditing(undefined)
      })
      const before = last.before && { ...last.before, item: n ?? last.before.item }
      const now = last.after ? noteOf(last.after.id) : undefined
      return now || before ? writeNote(now, before, false) : undefined
    }
    if (props.held) return void takeBackHeld(store, dialog, props.sessionID, last.target.entry).catch(fail)
    void store
      .write(() => store.api().undo({ sessionID: props.sessionID, task: last.target.task, round: last.round }))
      .then(
        () => {
          put.delete(last.target.entry)
          void store.refresh(props.sessionID)
          setTarget({ ...last.target })
        },
        (error: unknown) => fail(error),
      )
  }

  /** A dropped outline as it was, on its item, as large and where that was on show, to go on with. */
  function drawAgain(n: number, { zoom, place, ...outline }: Begun) {
    const at = items().findIndex((one) => one.n === n)
    if (n !== HELD && at === -1) return
    if (n !== HELD) showItem(at)
    batch(() => {
      setZoom(zoom)
      setPlace(place)
      if (panes()[outline.pane] === 0)
        setSingle(layout().beside || outline.pane === "result" ? undefined : outline.pane)
      setDraft(outline)
    })
  }

  function step(direction: number) {
    const { entry, parts } = target()
    const at = place_()
    const other = alone() ? undefined : at === -1 ? list()[0] : list()[at + direction]
    // Over the steps with what needs him: from one its reviewer passed, as from where he left those.
    const to = leftIn() + direction
    const next =
      parts?.[to] && parts[to]!.his?.length !== 0
        ? partOf(entry, parts, to)
        : other
          ? { entry: other, task: other }
          : undefined
    if (earlier.on()) earlier.off()
    const left = letGo()
    if (next) setTarget(next)
    remember(left)
  }

  /** What is kept of what the open field edits. */
  const keptText = () => {
    if (field() === "whole") return whole()
    if (field() === "note") return noteOf(editing())?.text ?? ""
    return comments[item()?.n ?? -1]?.text ?? ""
  }
  const written = createField(() => {
    const which = field()
    if (which === "note") return `note ${editing()}`
    const shown = item()
    return which === "item" && shown ? `item ${keyOf(shown)}` : which
  }, keptText)

  function leaveField(keep: boolean) {
    const which = field()
    const text = written.text()
    const shown = item()
    if (keep && which === "item" && shown) saveComment(shown.n, text, shown.kind)
    if (keep && which === "whole") saveWhole(text)
    if (which === "note") {
      const note = noteOf(editing())
      if (keep && note && note.text !== text) writeNote(note, { ...note, text })
      setEditing(undefined)
    }
    setField(undefined)
    written.left()
  }

  function submitField() {
    const which = field()
    if (which === "item" || which === "note") {
      leaveField(true)
      if (which === "item" && allAnswered() && judging().length > 0) askEnd()
      return
    }
    if (which === "whole") {
      setWhole(written.text())
      end()
    }
  }

  // What to judge of the item on show, over both its panes; the panes have the rows under it, opened or not.
  const askedMost = (open: boolean) => {
    const { height } = layout().inner
    return open ? Math.floor(height / 2) : Math.max(2, Math.floor(height / 4))
  }
  const asking = (from?: number) => {
    const shown = item()
    if (!shown) return
    const most = askedMost(from !== undefined)
    const then = earlier.item()
    const width = layout().inner.width
    if (!then) return askedOf(shown, answers[shown.n]?.verdict, { width, most, from })
    // In the rows of the item it stands for, so that the picture stays where it is.
    const rows = from === undefined ? askedRows() : most
    const asked = rows > 0 ? askedOf({ toJudge: { scope: "not_written" }, ...then }, then.verdict, { width, most: rows, from }) : undefined
    return asked && { ...asked, lines: asked.lines.slice(0, rows), longer: asked.longer || asked.lines.length > rows }
  }
  const askedRows = createMemo(() => {
    const shown = item()
    const room = { width: layout().inner.width, most: askedMost(false) }
    return (shown && askedOf(shown, answers[shown.n]?.verdict, room)?.lines.length) ?? 0
  })
  const paneRows = () => layout().inner.height - askedRows()

  /** An earlier version without a comparison leaves its pane empty where the item has one: the picture stays in place. */
  const compares = () => !!looked()?.compare || (earlier.item() !== undefined && !!item()?.compare)
  // The panes on show and their sizes in the panel.
  const panes = createMemo(() => {
    const shown = looked()
    const inner = layout().inner
    const none = { result: 0, compare: 0 }
    if (!shown) return none
    const hasCompare = (shown.kind === "picture" || shown.kind === "text") && compares()
    if (!hasCompare || single() === "result") return { result: inner.width, compare: 0 }
    if (single() === "compare") return { result: 0, compare: inner.width }
    if (layout().beside) {
      const half = Math.floor((inner.width - 1) / 2)
      return { result: half, compare: inner.width - half - 1 }
    }
    return { result: inner.width, compare: 0 }
  })

  const fileOf = (pane: "result" | "compare") => (pane === "compare" ? looked()?.compare : looked()?.file)
  const pictureOf = (pane: "result" | "compare") => {
    const file = fileOf(pane)
    return { width: file?.width ?? 1, height: file?.height ?? 1 }
  }
  const roomOf = (pane: "result" | "compare") => {
    const cell = terminal.cell()
    return { width: panes()[pane] * cell.width, height: paneRows() * cell.height }
  }
  const isPicture = (file: PacerReviewFile | undefined) => !!file && !file.mime.startsWith("text/")

  function onPicture(pane: "result" | "compare", kind: MouseKind, at: Point, view: View) {
    // Only a press leaves a field: the pointer passing over the picture must not, or the letters typed next would answer.
    if (field() && (kind === "down" || kind === "right")) leaveField(true)
    const picture = pictureOf(pane)
    const cell = terminal.cell()
    if (kind === "wheel-up" || kind === "wheel-down") {
      const next = zoomed(zoom() * (kind === "wheel-up" ? ZOOM_STEP : 1 / ZOOM_STEP))
      const pointer: Point = [(at[0] + 0.5) * cell.width, (at[1] + 0.5) * cell.height]
      return batch(() => {
        setPlace(zoomAt(picture, roomOf(pane), view, next, pointer))
        setZoom(next)
      })
    }
    if (kind === "down" && earlier.on()) earlier.refuse()
    if (over()) return
    if (kind === "out") {
      // It says where the pointer went: from one part of the pane to another too.
      const [far] = toEdges({ pane, at }).toSorted((a, b) => a - b)
      if (!press && far! < 0) pointer = undefined
      return
    }
    if (kind === "move") {
      // No button is held: a release outside the terminal, which it doesn't tell, drew nothing.
      if (press) dropPress()
      if (draft()?.kind === "outline") point(pane, at)
      return
    }
    if (kind === "right") {
      const hit = markAt(
        visible(pane).flatMap((one) => (shapeOf(one.note) ? [{ id: one.note.id, shape: shapeOf(one.note)! }] : [])),
        cellPoint(view, picture, cell, at),
      )
      if (hit) setMenu({ id: hit.id, pane, at })
      return
    }
    if (kind === "down") {
      setMenu(undefined)
      press = { pane, at, from: cellBox(view, picture, cell, at), dragged: false }
      pointer = undefined
      point(pane, at)
      return
    }
    if (!press || press.pane !== pane) return
    if (kind === "drag") {
      if (!press.dragged && at[0] === press.at[0] && at[1] === press.at[1]) return
      press.dragged = true
      point(pane, at)
      const current = draft()
      if (current?.kind === "grid" || outlining(pane)) return
      if (current?.kind === "box") return setDraft({ ...current, to: at })
      setDraft({ kind: "box", pane, from: press.from, to: at, ...(current?.kind === "outline" ? { over: current } : {}) })
      return
    }
    // A release: the end of a drag makes a box; a click a point of an outline, or picks the mark under it.
    const pressed = press
    press = undefined
    const current = draft()
    if (pressed.dragged && current?.kind === "box") {
      const box = cover(current.from, cellBox(view, picture, cell, at))
      if (!box) return setDraft(current.over)
      remember(letGo())
      return newMark(pane, box)
    }
    if (pressed.dragged && !outlining(pane)) return
    const spot = cellPoint(view, picture, cell, at)
    if (current?.kind === "outline" && current.pane === pane) {
      if (current.points.length >= 3 && inCell(view, cell, current.points[0]!, at)) return finishOutline()
      if (current.points.length >= POINTS_MAX) return
      return setDraft({ ...current, points: [...current.points, spot] })
    }
    if (current) return remember(letGo())
    const hit = markAt(
      visible(pane).flatMap((one) => (shapeOf(one.note) ? [{ id: one.note.id, shape: shapeOf(one.note)! }] : [])),
      spot,
    )
    if (hit) return openNote(hit.id)
    batch(() => {
      setSelected(undefined)
      setDraft({ kind: "outline", pane, points: [spot] })
    })
  }

  /** Whether an outline of two points or more is drawn in the pane: from then on a press is only ever its next one. */
  const outlining = (pane: Pane) => {
    const current = draft()
    return current?.kind === "outline" && current.pane === pane && current.points.length > 1
  }

  /** The press goes, and the box it drew with it. */
  function dropPress() {
    const current = draft()
    press = undefined
    if (current?.kind === "box") setDraft(current.over)
  }

  /** The pointer's cell while a mark is made: near the pane's edge the picture slides along for as long as it is there. */
  function point(pane: "result" | "compare", at: Point) {
    const now = { pane, at, from: [] }
    pointer = { ...now, from: reached(toEdges(now), pointer?.pane === pane ? pointer.from : []) }
    if (sliding === undefined) sliding = store.clock.setTimeout(slide, REDRAW_MS)
  }
  const toEdges = ({ pane, at }: { readonly pane: "result" | "compare"; readonly at: Point }) => {
    const cell = terminal.cell()
    const room = roomOf(pane)
    return edges((at[0] + 0.5) * cell.width, (at[1] + 0.5) * cell.height, room.width, room.height)
  }
  function slide() {
    sliding = undefined
    const current = draft()
    if (!pointer || (current?.kind !== "outline" && current?.kind !== "box") || current.pane !== pointer.pane) return
    const [x, y] = speed(toEdges(pointer), pointer.from)
    if (zoom() === 1 || (x === 0 && y === 0)) return
    const view = viewNow(pointer.pane)
    const room = roomOf(pointer.pane)
    setPlace((value) => ({
      x: slid(value.x, (x * REDRAW_MS) / 1000, view.width, room.width),
      y: slid(value.y, (y * REDRAW_MS) / 1000, view.height, room.height),
    }))
    sliding = store.clock.setTimeout(slide, REDRAW_MS)
  }
  onCleanup(() => sliding !== undefined && store.clock.clearTimeout(sliding))
  /** How the pane shows its picture now. */
  const viewNow = (pane: "result" | "compare") =>
    viewOf(pictureOf(pane), roomOf(pane), zoom(), place(), clear() * terminal.cell().height)

  function finishOutline() {
    const current = draft()
    if (current?.kind !== "outline") return
    const shape = outline(current.points)
    if (shape) newMark(current.pane, shape)
  }

  function onLine(pane: Pane, kind: "down" | "over" | "up" | "right", line: number, moved: boolean) {
    if (kind === "down" && earlier.on()) earlier.refuse()
    if (over()) return
    if (field() === "item" || field() === "whole") leaveField(true)
    const current = draft()
    const on = marks().find((one) => one.note.pane === pane && line >= one.note.line! && line <= (one.note.to ?? 0))
    if (kind === "right") {
      if (on && on.note.by === undefined) setMenu({ id: on.note.id, pane, at: [0, 0] })
      return
    }
    if (kind === "down") {
      if (field() === "note") leaveField(true)
      setMenu(undefined)
      setDraft({ kind: "lines", pane, from: line, to: line, keys: false })
      return
    }
    if (current?.kind !== "lines" || current.keys) return
    if (kind === "over") return setDraft({ ...current, to: line })
    if (!moved) {
      setDraft(undefined)
      if (on) openNote(on.note.id)
      return
    }
    newLines(pane, current.from, line)
  }

  function onLabel(id: string, kind: "click" | "right" | "over" | "out") {
    if (kind === "over") return setHovered(id)
    if (kind === "out") return setHovered((value) => (value === id ? undefined : value))
    const note = noteOf(id)
    if (!note) return
    if (kind === "right") {
      if (note.by !== undefined || over()) return
      return setMenu({ id, pane: note.pane as Pane, at: [0, 0] })
    }
    if (note.by !== undefined) return setSelected(id)
    openNote(id)
  }

  // Keys.
  const picturePane = () => (panes().result > 0 ? "result" : "compare")
  const selectedNote = () => noteOf(selected())

  function startGrid() {
    const shown = item()
    if (!shown || over()) return
    remember(letGo())
    if (shown.kind === "decision") return setField("item")
    const pane = picturePane()
    const file = fileOf(pane)
    if (shown.kind === "text" || !isPicture(file)) {
      const scroll = scrolls.get(pane === "compare" ? "compare" : "text")
      const top = scroll ? topLine(scroll) : 1
      return setDraft({ kind: "lines", pane: pane === "compare" ? "compare" : "text", from: top, to: top, keys: true })
    }
    const picture = pictureOf(pane)
    setDraft({ kind: "grid", pane, box: { x: 0, y: 0, w: picture.width, h: picture.height } })
  }

  function gridKey(key: string, shift: boolean) {
    const current = draft()
    if (current?.kind === "grid") {
      const next = gridStep(current.box, pictureOf(current.pane), key, shift)
      if (next) setDraft({ ...current, box: next })
      return
    }
    if (current?.kind === "lines" && current.keys) {
      const total = linesIn(current.pane)
      const dy = key === "up" ? -1 : key === "down" ? 1 : 0
      if (shift) return setDraft({ ...current, to: Math.max(current.from, Math.min(total, current.to + dy)) })
      const span = current.to - current.from
      const from = Math.max(1, Math.min(total - span, current.from + dy))
      return setDraft({ ...current, from, to: from + span })
    }
  }

  const linesIn = (pane: Pane) => {
    const file = pane === "compare" ? item()?.compare : item()?.file
    const bytes = file ? files[file.sha256] : undefined
    return bytes instanceof Uint8Array ? new TextDecoder().decode(bytes).replace(/\n$/, "").split("\n").length : 1
  }

  function placeDraft() {
    const current = draft()
    if (current?.kind === "outline") return finishOutline()
    if (current?.kind === "grid") {
      const note = newMark(current.pane, wholePixels(current.box))
      if (note) openNote(note.id)
      return
    }
    if (current?.kind === "lines") {
      const note = newLines(current.pane, current.from, current.to)
      if (note) openNote(note.id)
    }
  }

  function changeSelected(how: "move" | "size", by: Point) {
    const note = selectedNote()
    if (!note || note.by !== undefined || over()) return
    const shape = shapeOf(note)
    if (shape) {
      const pane = note.pane as "result" | "compare"
      const view = views.get(pane)
      if (!view) return
      const next = nudge(shape, pictureOf(pane), view, how, by)
      return writeNote(note, {
        ...note,
        x: next.x,
        y: next.y,
        w: next.w,
        h: next.h,
        ...(next.points ? { points: next.points.map(([x, y]) => [x, y] as [number, number]) } : {}),
      })
    }
    const lines = linesOf(note)
    if (!lines || by[1] === 0) return
    const total = linesIn(note.pane as Pane)
    if (how === "size") return writeNote(note, { ...note, to: Math.max(lines.line, Math.min(total, lines.to + by[1])) })
    const line = Math.max(1, Math.min(total - (lines.to - lines.line), lines.line + by[1]))
    writeNote(note, { ...note, line, to: line + lines.to - lines.line })
  }

  function cycle(direction: number) {
    const all = marks()
    if (all.length === 0) return
    const at = all.findIndex((one) => one.note.id === selected())
    const next = all[(at + direction + all.length) % all.length] ?? all[0]!
    setSelected(next.note.id)
  }

  function zoomBy(factor: number | "fit") {
    if (looked()?.kind !== "picture") return
    if (factor === "fit")
      return batch(() => {
        setZoom(1)
        setPlace({ x: 0.5, y: 0.5 })
      })
    setZoom((value) => zoomed(value * factor))
  }

  /** Whether the arrows move the picture: a zoomed one, unless they are to go on there too (`review.arrows_go_on`). */
  const goesOn = () => config.data.review?.arrows_go_on === true
  const moves = () => zoom() > 1 && !goesOn()

  function movePicture(dx: number, dy: number) {
    const pane = picturePane()
    const view = views.get(pane)
    if (zoom() > 1 && looked()?.kind === "picture" && view)
      setPlace((value) => pan(value, view, roomOf(pane), [dx, dy]))
  }

  function arrow(dx: number, dy: number) {
    if (moves() && looked()?.kind === "picture") return movePicture(dx, dy)
    if (dx !== 0) return move(dx)
    step(dy)
  }

  function showItem(at: number) {
    const left = letGo()
    setJustEnded(undefined)
    setDropped(false)
    setEnding(false)
    goTo(at)
    remember(left)
  }

  /** Where he leaves his row for the others, for the way back. */
  function keepPlace() {
    const n = items()[index()]?.n
    if (n !== undefined && !aside()) leftAt = { task: task(), n }
  }

  /** On to the next of the others, or the one before it: from his row to the first of its own part, a step's after it. */
  function toOther(direction = 1) {
    const all = others()
    if (all.length === 0) return
    const { entry, parts = [], at: on = 0 } = target()
    const shown = othersShown()!.at
    const own = all.findIndex((one) => one.at >= on)
    const from = shown !== undefined ? shown - 1 + direction : (own === -1 ? 0 : own) + (direction > 0 ? 0 : -1)
    const to = all[(from + all.length) % all.length]!
    if (to.at === on) return showItem(items().findIndex((one) => one.n === to.n))
    keepPlace()
    const left = letGo()
    setTarget({ ...partOf(entry, parts, to.at), n: to.n })
    remember(left)
  }

  /** Back from one of the others to the item he left his row at, or on to the one after it. */
  function toRow(direction: number) {
    const { entry, parts = [], at: on = 0 } = target()
    const at = leftIn()
    const his = parts[at]?.his ?? []
    const n = his[Math.min(his.length - 1, Math.max(0, his.indexOf(leftAt?.n ?? -1)) + (direction > 0 && leftAt ? 1 : 0))]
    if (n === undefined) return
    if (at === on) return showItem(items().findIndex((one) => one.n === n))
    const left = letGo()
    setTarget({ ...partOf(entry, parts, at), n })
    remember(left)
  }

  function move(direction: number) {
    if (aside()) return toRow(direction)
    // The place of one that left is the next one's.
    const next = index() + (held()?.gone && direction > 0 ? 0 : direction)
    if (next >= 0 && next < rowSize()) return showItem(next)
    remember(letGo())
  }

  function togglePane() {
    const shown = looked()
    if (!compares() && shown?.kind !== "picture") return
    const now = single()
    // One pane at a time already: F switches between the result and its comparison.
    const next = !compares()
      ? now === undefined
        ? "result"
        : undefined
      : !layout().beside
        ? now === "compare"
          ? undefined
          : "compare"
        : now === undefined
          ? "result"
          : now === "result"
            ? "compare"
            : undefined
    // An outline goes on where its pane still shows.
    const current = draft()
    const other = current?.kind === "outline" && next !== undefined && next !== current.pane
    if (current?.kind !== "outline" || other || (next === undefined && !layout().beside && current.pane === "compare"))
      remember(letGo())
    setSingle(next)
  }

  /** Opens the words longer than their few lines, or closes them again. */
  function openWords(value: boolean) {
    setOpened(value)
    setDown(0)
  }
  /** T hides the texts and shows them again, then short. */
  function showTexts() {
    setTexts((value) => !value)
    openWords(false)
  }
  /** W and a click on words that go on: opens them or closes them; a decision's, which keep its options in sight, turn a page. */
  function readOn() {
    const shown = decision()
    if (!shown) return openWords(!opened())
    setDown((from) => (from >= shown.last ? 0 : Math.min(shown.last, from + shown.page)))
  }
  const scrollWords = (by: number) => setDown((from) => Math.max(0, Math.min(furthest(), from + by)))

  function scrollText(by: number) {
    if (furthest() > 0) {
      const page = decision()?.page ?? Math.min(paneRows() - 3, asking()?.longer ? askedMost(true) - 1 : Infinity)
      return scrollWords(by * Math.max(1, page))
    }
    const scroll = scrolls.get(looked()?.kind === "text" || noted() ? "text" : "compare")
    scroll?.scrollBy({ x: 0, y: by * Math.max(1, paneRows() - 2) })
  }

  /** On from a round or an item that isn't there to the round there is. */
  function openNewest() {
    const { newest } = wanted()
    if (newest !== undefined) setTarget((shown) => ({ entry: shown.entry, task: shown.task, round: newest }))
  }

  function escape() {
    if (opened()) return openWords(false)
    if (earlier.on()) return earlier.off()
    if (menu()) return setMenu(undefined)
    if (draft()) return setDraft(undefined)
    if (selected()) return setSelected(undefined)
    if (zoom() > 1) return zoomBy("fit")
    if (single()) return setSingle(undefined)
    dialog.clear()
  }

  function pointBack() {
    const current = draft()
    if (current?.kind !== "outline" || current.points.length <= 1) return setDraft(undefined)
    setDraft({ ...current, points: current.points.slice(0, -1) })
  }

  const drawing = () => draft() !== undefined && !(draft()?.kind === "lines" && !(draft() as { keys: boolean }).keys)
  const keysOn = () => field() === undefined && !layout().small && !listing()
  const command = (bind: string, title: string, run: () => void) => ({
    bind,
    title,
    group: "Review",
    run: () => {
      begun = true
      run()
    },
  })

  // On while a note is drawn or selected too: the layers for those take their own keys from it, and every other key does
  // what it says, so that no answer or move is ever a dead key (his words of 24 Dec 2026, task d930g1095e70).
  Keymap.createLayer(() => ({
    mode: "modal",
    enabled: keysOn(),
    priority: 1,
    commands: [
      command("left", "Item before", () => arrow(-1, 0)),
      command("right", "Next item", () => arrow(1, 0)),
      command("up", "Review before", () => arrow(0, -1)),
      command("down", "Next review", () => arrow(0, 1)),
      ...(goesOn()
        ? [
            command("shift+left", "Picture left", () => movePicture(-1, 0)),
            command("shift+right", "Picture right", () => movePicture(1, 0)),
            command("shift+up", "Picture up", () => movePicture(0, -1)),
            command("shift+down", "Picture down", () => movePicture(0, 1)),
          ]
        : []),
      command("p", "Pass", () => answer("pass")),
      command("d", "Deny", () => answer("deny")),
      command("x", "Dismiss", () => answer("dismiss")),
      ...[1, 2, 3, 4].map((option) => command(String(option), `Option ${option}`, () => answer("pass", option))),
      ...(earlier.offered()
        ? [
            command("r", "Earlier version", earlier.toggle),
            command("shift+r", "Next earlier version", earlier.next),
          ]
        : []),
      command("o", "The others", () => toOther()),
      command("shift+o", "The others back", () => toOther(-1)),
      command("c", "Comment", () => {
        if (!over()) openComment()
      }),
      command("n", "Note", startGrid),
      command("tab", "Notes", () => cycle(1)),
      command("shift+tab", "Notes back", () => cycle(-1)),
      command("f", "Full screen", togglePane),
      command("t", "Texts over the pictures", showTexts),
      command("w", "Whole text", () => longer() && readOn()),
      command("a", "Agents' notes", () => setAgents((value) => !value)),
      command("+", "Zoom in", () => zoomBy(ZOOM_STEP)),
      command("=", "Zoom in", () => zoomBy(ZOOM_STEP)),
      command("-", "Zoom out", () => zoomBy(1 / ZOOM_STEP)),
      command("0", "Fitted", () => zoomBy("fit")),
      command("space", "Scroll down", () => scrollText(1)),
      command("pagedown", "Scroll down", () => scrollText(1)),
      command("shift+space", "Scroll up", () => scrollText(-1)),
      command("pageup", "Scroll up", () => scrollText(-1)),
      command("return", "End the review", () => {
        if (wanted().missing) return openNewest()
        if (held() && !held()!.gone) return showItem(index())
        if (closed()) return follow()
        if (endable()) askEnd()
      }),
      command("k", "What you wrote: on", keeping.wayOn),
      command("y", "What you wrote: copy", keeping.copy),
      command("delete", "What you wrote: throw away", keeping.throwAway),
      command("ctrl+z", "Undo", back),
      command("escape", "Back", escape),
    ],
  }))

  // Drawing: an outline's points, N's grid, a text's lines by keys.
  Keymap.createLayer(() => ({
    mode: "modal",
    enabled: keysOn() && drawing(),
    priority: 2,
    commands: [
      command("return", "Place the note", placeDraft),
      command("ctrl+z", "Take back a point", pointBack),
      command("escape", "Drop it", () => {
        press = undefined
        setDraft(undefined)
      }),
      // The notes are hidden meanwhile.
      command("tab", "Notes", () => {}),
      command("shift+tab", "Notes back", () => {}),
      ...(draft()?.kind === "outline"
        ? [command("backspace", "Take back a point", pointBack)]
        : [
            ...["1", "2", "3", "4", "5", "6", "7", "8", "9"].map((digit) =>
              command(digit, `Grid ${digit}`, () => gridKey(digit, false)),
            ),
            ...(["left", "right", "up", "down"] as const).flatMap((key) => [
              command(key, `Move ${key}`, () => gridKey(key, false)),
              command(`shift+${key}`, `Size ${key}`, () => gridKey(key, true)),
            ]),
          ]),
    ],
  }))

  // A note selected: Enter types, Delete removes, Shift+arrows size it by a screen pixel, Alt+arrows move it.
  const by = { left: [-1, 0], right: [1, 0], up: [0, -1], down: [0, 1] } as const
  Keymap.createLayer(() => ({
    mode: "modal",
    enabled: keysOn() && !drawing() && selected() !== undefined,
    priority: 2,
    commands: [
      command("return", "Edit the note", () => {
        const note = selectedNote()
        if (note && note.by === undefined) openNote(note.id)
      }),
      command("delete", "Remove the note", () => removeNote(selected())),
      command("backspace", "Remove the note", () => removeNote(selected())),
      command("tab", "Next note", () => cycle(1)),
      command("shift+tab", "Note before", () => cycle(-1)),
      ...(["left", "right", "up", "down"] as const).flatMap((key) => [
        command(`shift+${key}`, `Size ${key}`, () => changeSelected("size", by[key])),
        command(`alt+${key}`, `Move ${key}`, () => changeSelected("move", by[key])),
        command(key, key, () => {
          setSelected(undefined)
          arrow(by[key][0], by[key][1])
        }),
      ]),
      command("ctrl+z", "Undo", back),
      command("escape", "Leave the note", escape),
    ],
  }))

  Keymap.createLayer(() => ({
    mode: "modal",
    enabled: field() !== undefined,
    priority: 3,
    commands: [
      command("return", "Keep", submitField),
      command("escape", "Leave the field", () => leaveField(true)),
    ],
  }))

  // The line over the strip says that Ctrl+Z brings the outline back: in the field the answer opened too, until he types.
  Keymap.createLayer(() => ({
    mode: "modal",
    enabled: field() !== undefined && dropped(),
    priority: 4,
    commands: [
      command("ctrl+z", "Undo", () => {
        if (!written.undo()) back()
      }),
    ],
  }))

  onCleanup(() => {
    if (field() && sent !== visit()) leaveField(true)
  })

  // The words over a pane: its name, the agent's words on it, and the agents' notes on the whole item.
  function wordsFor(shown: PacerReviewItem, pane: "result" | "compare", notes = notesOn(), then = saidThen()): Words {
    const file = pane === "compare" ? shown.compare : shown.file
    const size = sizeWords(file)
    // A video's or a sound file's sign and length stay behind a name that is cut.
    const named = (name: string) => (file?.clip ? { title: name, end: size } : { title: `${name}${size}` })
    if (pane === "compare")
      return {
        ...named(`Compared with · ${shown.compareName ?? "comparison"}`),
        ...(shown.compare && single() !== "compare" ? { key: "F" } : {}),
        lines: shown.compareComment ? [shown.compareComment] : [],
      }
    const onWhole = notes.filter((note) => note.item === shown.n && !placed(note) && (agents() || !note.by))
    return {
      ...named(`${shown.kind === "text" ? "Text" : "Result"} · ${shown.name}`),
      ...(shown.compare ? { key: "F" } : {}),
      lines: [
        ...(then?.rest ?? []),
        ...(shown.comment ? [shown.comment] : []),
        // One made at a moment of a video or a sound file says which.
        ...onWhole.map((note) => [note.by, note.where, note.text].filter(Boolean).join(": ")),
        ...(shown.judged
          ? [
              `${shown.judged.by}: ${judgedWords(shown).replace(/^./, (first) => first.toLowerCase())}${
                shown.judged.answer === "pass" && restWords(shown) ? `. ${restWords(shown)}` : ""
              }`,
            ]
          : []),
      ],
    }
  }
  /** What he wrote on the earlier version on show. */
  const saidThen = () => {
    const said = earlier.words()
    return said && wordsThen(said, layout().bar.comment.width)
  }
  const wordsOf = (pane: "result" | "compare") => {
    const shown = looked()
    if (pane === "compare" && !shown?.compare) return
    return shown && texts() ? wordsFor(shown, pane) : undefined
  }

  const header = () => {
    const read = review()
    if (!read) return
    const where = place_()
    const { parts, at = 0 } = target()
    const his = parts?.filter((one) => one.his?.length !== 0).length ?? 0
    const itself = alone() ? " · by itself" : ""
    return {
      counter: ended()
        ? `Round ${round()!.round}, ${ended()}${ended() === "passed" ? coveredWords(covered()) : ""}${itself}`
        : `${round()?.lead ? `Round ${round()!.round}, its lead's to judge · ` : ""}${where === -1 ? `In ${read.task.state}` : `${props.held ? "Held" : stood()?.passed ? "Passed" : "Review"} ${where + 1} of ${list().length}`}${
            his > 1 && at < his ? ` · part ${at + 1} of ${his}` : ""
          }${itself}`,
      title: read.task.title,
      parent: read.task.parent?.title,
      project: read.project.name,
      goal: read.goal?.title,
    }
  }

  // A decision is answered by its options, as on the dashboard: Send back (D), Dismiss (X), and Take 1 (P, the
  // recommendation) until an option is taken, then that option lit; pass and deny mean nothing on it.
  const buttons = (short: boolean): Button[] => {
    const shown = item()
    const given: Answer | undefined = shown ? answers[shown.n] : { verdict: wholeVerdict() ?? null }
    const lit = (verdict: PacerReviewAnswer) => given?.verdict === verdict
    if (shown?.kind === "decision") {
      const chosen = given?.verdict === "pass" ? (given.choice ?? 1) : 0
      return [
        { word: short ? "↩ D" : "Send back D", verdict: "deny", lit: lit("deny") },
        { word: short ? "– X" : "Dismiss X", verdict: "dismiss", lit: lit("dismiss") },
        chosen
          ? { word: short ? `✓ Option ${chosen}` : `✓ Option ${chosen} taken`, verdict: "pass", choice: chosen, lit: true }
          : { word: short ? "Option 1 P" : "Take option 1 P", verdict: "pass", choice: 1, lit: false },
      ]
    }
    return [
      { word: short ? "✕ D" : "Deny D", verdict: "deny", lit: lit("deny") },
      ...(items().length === 0
        ? []
        : [{ word: short ? "– X" : "Dismiss X", verdict: "dismiss" as const, lit: lit("dismiss") }]),
      { word: short ? "✓ P" : "Pass P", verdict: "pass", lit: lit("pass") },
    ]
  }

  const colourOf = (verdict: PacerReviewAnswer | null | undefined) =>
    verdict === "pass"
      ? theme.text.feedback.success.base
      : verdict === "deny"
        ? theme.text.feedback.error.base
        : verdict === "dismiss"
          ? theme.text.base
          : theme.text.muted
  const sign = (verdict: PacerReviewAnswer | null | undefined) =>
    verdict === "pass" ? "✓" : verdict === "deny" ? "✕" : verdict === "dismiss" ? "–" : ""

  // What Enter sends, named before it is pressed: denied when any item is, decided when every item is a decision and
  // one was taken, else passed.
  const endWords = () => {
    const all = judging()
    if (all.length === 0) return wholeVerdict() === "deny" ? "Enter denies it" : "Enter passes it"
    const of = (verdict: PacerReviewAnswer) => all.filter((one) => answers[one.n]?.verdict === verdict).length
    if (of("deny") > 0) return `Enter denies it (${of("deny")} of ${all.length} denied)`
    const dismissed = of("dismiss") > 0 ? ` (${of("dismiss")} dismissed)` : ""
    if (all.every((one) => one.kind === "decision") && of("pass") > 0) return `Enter decides it${dismissed}`
    return `Enter passes it${coveredWords(covered())}${dismissed}`
  }
  const why = () => (askedWhy() ? unexplained()[0] : undefined)
  /** Why the round on show is closed, in words for the person. */
  const closedWords = () => {
    const shown = item()
    const newer = closed() && shown?.newer
    if (newer) return `This ${WORD[shown.kind]}'s newer version is in round ${newer.round} of ${newer.title}.`
    const to = moved()
    if (to) {
      const title = to.task === task() ? review()?.task.title : store.task(props.sessionID, to.task)?.title
      return `A newer round replaced it: ${to.round === undefined ? "" : `round ${to.round} of `}${title ?? to.task}.`
    }
    const why = closed()?.why
    if (why === "task") return "Its task ended before you judged it."
    if (why === "taken") return "Its lead took it back before you judged it."
    return "It ended without a verdict."
  }
  // The box is narrow: what Enter does stands in the line of keys too.
  const commentTitles = () => {
    if (earlier.on()) return [saidThen()?.title ?? "Comment"]
    if (closed()) return ["Closed round"]
    if (empty()) return ["Comment"]
    if (over() && !comments[item()?.n ?? 0]?.text) return ["Comment on the whole review"]
    if (ending() || field() === "whole") {
      const one = why()
      if (one) return [`Why is ${WORD[one.kind]} ${one.n} denied? Enter sends it anyway.`, `Why is ${WORD[one.kind]} ${one.n} denied?`]
      if (askedWhy()) return ["Why is it denied? Enter sends it anyway.", "Why is it denied?"]
      return [`Comment on the whole review: ${endWords()}`, `Whole review: ${endWords()}`, endWords()]
    }
    const shown = item()
    if (held()) return [`Comment on this ${WORD[shown!.kind]}`]
    return [shown ? `Comment on ${WORD[shown.kind]} ${shown.n}` : "Comment"]
  }
  const commentText = () => {
    if (earlier.on()) return saidThen()?.text ?? ""
    if (closed()) return closedWords()
    if (empty()) return "There is nothing to comment on yet."
    if (noted()) return whole()
    const own = item() ? (comments[item()!.n]?.text ?? "") : ""
    if (over()) return own || whole() || "None was given."
    return ending() ? whole() : own
  }

  /** ↑ and ↓, where there is somewhere to go. */
  const reviewKeys = (): Key[] =>
    moves() || !alone() || (target().parts?.filter((one) => one.his?.length !== 0).length ?? 0) > 1
      ? [{ keys: ["↑ ↓"], words: moves() ? "move" : "reviews", run: () => step(1) }]
      : []

  /** ← and →, where there are items. */
  const itemKeys = (): Key[] =>
    items().length > 0
      ? [{ keys: ["← →"], words: moves() ? "move" : aside() ? "back" : "items", run: () => move(1) }]
      : []

  const earlierKeys = (): Key[] => (earlier.offered() ? earlier.keys() : [])

  /** Shift with the arrows on a zoomed picture, where they go on by themselves. */
  const pictureKeys = (): Key[] => (zoom() > 1 && goesOn() ? [{ keys: ["Shift ←→↑↓"], words: "move" }] : [])

  // The line of keys: what each key does now, those of the drawing while one is drawn.
  const keys = (): Key[] => {
    const current = draft()
    const shown = looked()
    const esc: Key = { keys: ["Esc"], words: "back", run: escape }
    const leave = () => leaveField(true)
    if (field() === "note")
      return [
        { keys: ["Enter"], words: "keep", run: submitField },
        { keys: ["Shift Enter"], words: "new line" },
        { keys: ["Esc"], words: "close", run: leave },
      ]
    if (field())
      return [
        {
          keys: ["Enter"],
          words:
            field() !== "whole"
              ? "keep"
              : why()
                ? "send it without words"
                : endWords().replace(/^Enter /, ""),
          run: submitField,
        },
        { keys: ["Esc"], words: "leave the field", run: leave },
      ]
    if (current?.kind === "outline")
      return [
        { keys: ["Click"], words: "a point" },
        { keys: ["Enter"], words: "close it", run: placeDraft },
        { keys: ["Backspace"], words: "a point back", run: pointBack },
        { keys: ["Esc"], words: "drop it", run: () => setDraft(undefined) },
      ]
    if (current?.kind === "grid")
      return [
        { keys: ["1–9"], words: "narrow" },
        { keys: ["← → ↑ ↓"], words: "move" },
        { keys: ["Shift"], words: "size" },
        { keys: ["Enter"], words: "place it", run: placeDraft },
        { keys: ["Esc"], words: "drop it", run: () => setDraft(undefined) },
      ]
    if (current?.kind === "lines" && current.keys)
      return [
        { keys: ["↑", "↓"], words: "move" },
        { keys: ["Shift ↓"], words: "stretch" },
        { keys: ["Enter"], words: "type", run: placeDraft },
        { keys: ["Esc"], words: "drop it", run: () => setDraft(undefined) },
      ]
    if (selected() && !earlier.on())
      return [
        { keys: ["Enter"], words: "edit", run: () => openNote(selected()!) },
        { keys: ["Del"], words: "remove", run: () => removeNote(selected()) },
        { keys: ["Tab"], words: "next note", run: () => cycle(1) },
        { keys: ["Shift ←→↑↓"], words: "size" },
        { keys: ["Alt ←→↑↓"], words: "move" },
        { keys: ["Esc"], words: "leave it", run: escape },
      ]
    const picture = shown?.kind === "picture"
    const text = shown?.kind === "text"
    const scrolling = text || furthest() > 0 || noted() !== undefined
    // Near the front, as the line has no room for all of them: F and C stand on the screen itself too.
    const whole: Key[] = longer()
      ? [{ keys: ["W"], words: decision() ? "more text" : opened() ? "short text" : "whole text", run: readOn }]
      : []
    if (locked())
      return [
        ...(earlier.on() ? [] : keeping.keys()),
        ...itemKeys(),
        ...earlierKeys(),
        ...reviewKeys(),
        ...pictureKeys(),
        ...whole,
        ...(moved() && !earlier.on() ? [{ keys: ["Enter"], words: "open the newer one", run: follow }] : []),
        ...(picture
          ? [{ keys: ["+ - 0"], words: zoom() > 1 ? `zoom ${Math.round(zoom() * 10) / 10}×` : "zoom" }]
          : []),
        ...(picture || shown?.compare ? [{ keys: ["F"], words: "full screen", run: togglePane }] : []),
        ...(earlier.on() && marks().length > 0 ? [{ keys: ["Tab"], words: "notes", run: () => cycle(1) }] : []),
        ...(scrolling ? [{ keys: ["Space"], words: "scroll", run: () => scrollText(1) }] : []),
        ...(empty() ? [] : [{ keys: ["T"], words: texts() ? "hide texts" : "show texts", run: showTexts }]),
        esc,
      ]
    return [
      ...(held() ? [{ keys: ["Enter"], words: "show the new version", run: () => showItem(index()) }] : []),
      ...keeping.keys(),
      ...(!held() && endable() ? [{ keys: ["Enter"], words: "end the review", run: askEnd }] : []),
      ...itemKeys(),
      ...earlierKeys(),
      ...reviewKeys(),
      ...pictureKeys(),
      ...whole,
      ...(shown?.kind === "decision" && (shown.options?.length ?? 0) > 0
        ? [{ keys: [(shown.options ?? []).map((_, at) => String(at + 1)).join(" ")], words: "option" }]
        : []),
      ...(picture ? [{ keys: ["Drag"], words: "box" }, { keys: ["Click"], words: "outline" }] : []),
      ...(text ? [{ keys: ["Drag"], words: "note on lines" }] : []),
      ...(shown && shown.kind !== "decision" ? [{ keys: ["N"], words: "note", run: startGrid }] : []),
      ...(picture
        ? [{ keys: ["+ - 0"], words: zoom() > 1 ? `zoom ${Math.round(zoom() * 10) / 10}×` : "zoom" }]
        : []),
      ...(picture || shown?.compare ? [{ keys: ["F"], words: "full screen", run: togglePane }] : []),
      { keys: ["C"], words: "comment", run: openComment },
      ...(scrolling ? [{ keys: ["Space"], words: "scroll", run: () => scrollText(1) }] : []),
      ...(marks().length > 0 ? [{ keys: ["Tab"], words: "notes", run: () => cycle(1) }] : []),
      ...(noted() ? [] : [{ keys: ["T"], words: texts() ? "hide texts" : "show texts", run: showTexts }]),
      { keys: ["Ctrl Z"], words: "undo", run: back },
      esc,
    ]
  }
  const said = () => {
    const note = noteOf(hovered())
    if (!note) return
    const number = marks().find((one) => one.note.id === note.id)?.number
    return `${number ?? ""}${note.by ? ` ${note.by}` : ""} · ${note.text.trim() || "(no words)"}`
  }

  const markOf = (one: PacerReviewItem, verdict: PacerReviewAnswer | null | undefined, choice?: number) =>
    verdict
      ? {
          verdict,
          sign:
            verdict !== "pass"
              ? sign(verdict)
              : one.kind === "decision"
                ? String(choice ?? 1)
                : passesPart(one)
                  ? "◐"
                  : sign(verdict),
        }
      : undefined

  const tiles = () =>
    inRow().map((one, at) => ({
      at,
      aside: at >= rowSize(),
      item: one,
      answer: markOf(one, answers[one.n]?.verdict, answers[one.n]?.choice),
      judged: markOf(one, one.judged?.answer, one.judged?.choice),
      notes: notes().filter(
        (note) => note.item === one.n && (agents() || !note.by) && (placed(note) || note.text.trim() !== ""),
      ).length,
      thumb: one.kind === "picture" && one.file ? files[`${one.file.sha256}:320`] : undefined,
    }))

  const about = () => {
    const shown = earlier.version()?.round ?? round()
    const one = looked()
    if (held() && !earlier.on()) return heldWords(80)
    if (one?.judged) {
      const part = one.judged.answer === "pass" && one.toJudge?.scope === "part"
      return `${judgedWords(one, 40)}${part ? " ·" : ""} by ${one.judged.by}`
    }
    return shown ? `sent${shown.by ? ` by ${shown.by}` : ""}, ${ago(shown.opened, now())}` : ""
  }
  /** Why the item on show needs him, while he sees his list in two parts; once he answered it, that it waits to be sent. */
  const needs = () => {
    const one = item()
    if (held() || earlier.on() || !one?.needs || !review()?.inTwo) return
    return whyOf(answers[one.n]?.verdict ? "unsent" : one.needs)
  }
  /** Why the item on show isn't in the row, in so many columns. */
  const heldWords = (width: number) => {
    if (kept.of(whose(held()!.item))) {
      const words = held()!.gone
        ? [
            "is no longer in the review; what you wrote is kept, not saved there",
            "is no longer in the review; yours is kept",
            "has left; yours is kept",
          ]
        : ["has a new version; what you wrote is kept, not saved there", "has a new version; yours is kept"]
      return words.find((one) => one.length <= width) ?? words.at(-1)!
    }
    const words = held()!.gone
      ? ["is no longer in the review; it stays until you go on", "is no longer in the review", "has left"]
      : ["has a new version; you see the one before it: Enter shows the new one", "has a new version: Enter shows it", "has a new version"]
    return words.find((one) => one.length <= width) ?? words.at(-1)!
  }
  /** What its reviewer answered, a pass with what it covers. */
  const judgedWords = (one: PacerReviewItem, width?: number) =>
    one.judged?.answer === "pass"
      ? `Passed${coveredBy(one, width)}`
      : one.judged?.answer === "deny"
        ? "Denied"
        : "Dismissed"

  const paneMarks = (pane: Pane) =>
    visible(pane).map((one) => ({
      id: one.note.id,
      number: one.number,
      text: one.note.text,
      ...(one.note.by ? { by: one.note.by } : {}),
      lit: one.note.id === selected() || one.note.id === editing(),
    }))

  const pictureDraft = (pane: "result" | "compare") => {
    const current = draft()
    if (!current || current.kind === "lines" || current.pane !== pane) return
    if (current.kind === "grid") return { shape: current.box, grid: true }
    if (current.kind === "outline")
      return {
        points: current.points,
        closing: current.points.length >= 3,
      }
    const shape = cover(current.from, cellBox(viewNow(pane), pictureOf(pane), terminal.cell(), current.to))
    return shape ? { shape } : undefined
  }

  /** The rows of the words over the pictures on show, the longer ones of two side by side. */
  const clear = createMemo(() => {
    // An earlier version's picture stands where the item's own does.
    const own = isPicture(item()?.file)
    const one = own ? item() : looked()
    return Math.max(
      0,
      ...(["result", "compare"] as const).map((pane) => {
        const file = pane === "compare" ? one?.compare : one?.file
        if (panes()[pane] === 0 || !isPicture(file) || !texts()) return 0
        const words = own ? wordsFor(one!, pane, notes(), undefined) : wordsFor(one!, pane)
        return wordsSize(words, panes()[pane], layout().words).height
      }),
    )
  })
  /** The lines of words over a pane at most: an earlier version's no more than its item's, which left the picture room. */
  const wordsMost = () => (earlier.item() && clear() > 0 ? Math.max(1, clear() - 1) : layout().words)

  const PANES = ["result", "compare"] as const
  const decision = () => {
    const shown = looked()
    const { inner } = layout()
    if (shown?.kind === "decision") return decisionView(shown, { width: inner.width, rows: inner.height, from: down() })
  }
  /** Whether the item on show has words longer than the lines they have. */
  const longer = createMemo(() => {
    const decided = decision()
    if (decided) return decided.last > 0
    if (asking()?.longer) return true
    return PANES.some((pane) => {
      const words = panes()[pane] > 0 ? wordsOf(pane) : undefined
      return words !== undefined && wordsLonger(words, panes()[pane], wordsMost())
    })
  })
  /** How far down the opened words go: the longer ones of two panes. */
  const furthest = createMemo(() => {
    if (looked()?.kind === "decision") return decision()!.last
    if (!opened()) return 0
    return Math.max(
      asking(0)?.last ?? 0,
      ...PANES.map((pane) => {
        const words = panes()[pane] > 0 ? wordsOf(pane) : undefined
        return words ? wordsWhole(words, panes()[pane], paneRows() - 1, 0).last : 0
      }),
    )
  })
  const wordsOpened = {
    get open() {
      return opened()
    },
    get from() {
      return down()
    },
    toggle: () => readOn(),
    scroll: scrollWords,
  }

  /** The option he took, of an earlier version the one he took then. */
  const tookOf = (one: PacerReviewItem) => {
    const given = earlier.item() ?? answers[one.n]
    return given?.verdict === "pass" ? (given.choice ?? 1) : undefined
  }

  const PaneOf = (paneProps: { side: "result" | "compare"; width: number }) => {
    // The item and its picture as they were last, while the pane is still on the screen but goes: the item on show may
    // have become a decision or a text by then, or none, and a drawing that asks it for its picture ends the program.
    const shown = createMemo((was: PacerReviewItem | undefined) => looked() ?? was) as () => PacerReviewItem
    const file = () => fileOf(paneProps.side)
    const picture = createMemo((was: PacerReviewFile | undefined) => (isPicture(file()) ? file() : was))
    const bytes = () => {
      const current = file()
      return current ? files[current.sha256] : undefined
    }
    const textPane = (): Pane => (paneProps.side === "compare" ? "compare" : "text")
    return (
      <Show
        when={shown().kind !== "decision"}
        fallback={
          <DecisionPane
            item={shown()}
            columns={paneProps.width}
            rows={layout().inner.height}
            opened={wordsOpened}
            chosen={tookOf(shown())}
            onChoose={(option) => answer("pass", option)}
          />
        }
      >
        <Show
          when={isPicture(file())}
          fallback={
            <TextPane
              text={bytes() instanceof Uint8Array ? new TextDecoder().decode(bytes() as Uint8Array) : undefined}
              failed={bytes() === "failed"}
              columns={paneProps.width}
              rows={paneRows()}
              marks={paneMarks(textPane()).map((mark) => {
                const note = noteOf(mark.id)!
                return { ...mark, line: note.line!, to: note.to ?? note.line! }
              })}
              draft={(() => {
                const current = draft()
                return current?.kind === "lines" && current.pane === textPane() ? current : undefined
              })()}
              labels={!draft()}
              words={wordsOf(paneProps.side)}
              most={wordsMost()}
              opened={wordsOpened}
              editing={editing()}
              field={written}
              onLine={(kind, line, moved) => onLine(textPane(), kind, line, moved)}
              onLabel={onLabel}
              onScroll={(scroll) => scrolls.set(textPane(), scroll)}
            />
          }
        >
          <PicturePane
            file={picture()!}
            bytes={bytes()}
            columns={paneProps.width}
            rows={paneRows()}
            zoom={zoom()}
            place={place()}
            clock={store.clock}
            marks={paneMarks(paneProps.side).map((mark) => ({ ...mark, shape: shapeOf(noteOf(mark.id)!)! }))}
            draft={pictureDraft(paneProps.side)}
            labels={!draft()}
            words={wordsOf(paneProps.side)}
            most={wordsMost()}
            opened={wordsOpened}
            clear={clear()}
            editing={editing()}
            hovered={hovered()}
            menu={menu()?.pane === paneProps.side ? menu() : undefined}
            field={written}
            onMouse={(kind, at, view) => onPicture(paneProps.side, kind, at, view)}
            onLabel={onLabel}
            onMenu={() => removeNote(menu()?.id)}
            onView={(view) => views.set(paneProps.side, view)}
            onSend={() => {
              setDrawn(true)
              if (paneProps.side === "result") setSeen(picture()?.sha256)
            }}
          />
        </Show>
      </Show>
    )
  }

  /** How many small pictures there are before and after those in view. */
  const hidden = () => ({
    before: row().first,
    after: Math.max(0, inRow().length - row().first - layout().bar.row.places),
  })

  return (
    <box
      id="review"
      height={Math.max(4, dimensions().height - 1)}
      onMouseDown={() => (begun = true)}
      onMouseScroll={() => (begun = true)}
    >
      <Show
        when={!layout().small}
        fallback={
          <box flexGrow={1} alignItems="center" justifyContent="center">
            <text fg={theme.text.base}>Make the window at least 80 × 24 to review</text>
            <text fg={theme.text.muted}>esc back</text>
          </box>
        }
      >
        <Show
          when={!wanted().missing && review() && header()}
          fallback={
            <box flexGrow={1} alignItems="center" justifyContent="center">
              <Show
                when={wanted().missing}
                fallback={
                  <text fg={failed() ? theme.text.feedback.error.base : theme.text.muted}>
                    {failed() ?? "Reading the review…"}
                  </text>
                }
              >
                <text fg={theme.text.base} attributes={TextAttributes.BOLD}>
                  {review()?.task.title}
                </text>
                <text fg={theme.text.muted}>{review()?.project.name}</text>
                <text fg={theme.text.base} marginTop={1}>
                  {wanted().missing}
                </text>
                <text fg={theme.text.muted} marginTop={1}>
                  {`enter open round ${wanted().newest} · esc back`}
                </text>
              </Show>
            </box>
          }
        >
          {(head) => (
            <>
              <Header
                width={layout().width}
                counter={head().counter}
                title={head().title}
                parent={head().parent}
                project={head().project}
                goal={head().goal}
                buttons={(round() || noted()) && !locked() ? buttons(layout().shortButtons) : []}
                colourOf={colourOf}
                onAnswer={(verdict, choice) => answer(verdict, choice)}
                onClose={() => {
                  letGo()
                  dialog.clear()
                }}
              />
              <For each={notice().rows}>
                {(row) => (
                  <text fg={theme.text.feedback.info.base} wrapMode="none" height={1} flexShrink={0}>
                    {row}
                  </text>
                )}
              </For>
              <box
                height={layout().panel}
                flexShrink={0}
                border
                borderColor={earlier.on() ? theme.text.base : theme.border.base}
                title={earlier.on() ? undefined : notice().frame}
                titleColor={theme.text.feedback.info.base}
              >
                <Show when={asking(opened() ? down() : undefined)}>
                  {(asked) => (
                    <AskedBlock asked={asked()} rows={askedRows()} width={layout().inner.width} opened={wordsOpened} />
                  )}
                </Show>
                <box flexGrow={1} flexDirection="row">
                  <Show
                    when={earlier.none() === undefined && item()}
                    fallback={
                      <Show
                        when={noted() || earlier.none() !== undefined}
                        fallback={
                          <box flexGrow={1} padding={1}>
                            <text fg={theme.text.base} wrapMode="word">
                              {review()!.summary ?? "Nothing handed in for review."}
                            </text>
                          </box>
                        }
                      >
                        <Show
                          when={earlier.none()}
                          fallback={
                            <NotePane
                              review={review()!}
                              now={now()}
                              onScroll={(scroll) => scrolls.set("text", scroll)}
                            />
                          }
                        >
                          {(words) => <EarlierNone words={words()} />}
                        </Show>
                      </Show>
                    }
                  >
                    <Show when={panes().result > 0}>
                      <PaneOf side="result" width={panes().result} />
                    </Show>
                    <Show when={panes().result > 0 && panes().compare > 0}>
                      <box width={1} height={paneRows()} flexShrink={0} border={["left"]} borderColor={theme.border.base} />
                    </Show>
                    <Show when={panes().compare > 0}>
                      <PaneOf side="compare" width={panes().compare} />
                    </Show>
                  </Show>
                </box>
              </box>
              <EarlierMark earlier={earlier} now={now()} top={1 + notice().rows.length} width={layout().width} />
              <HeldOnReview
                review={store}
                sessionID={props.sessionID}
                entry={target().entry}
                end={earlier.on() ? undefined : heldEnd()}
                top={1 + notice().rows.length}
                rows={layout().panel}
                width={layout().width}
                line={layout().width - layout().bar.row.left}
                keys={field() === undefined && !layout().small}
                listed={listing()}
                onList={setListing}
                leave={() => remember(letGo())}
                tell={tell}
                refuse={setRefusal}
              />
              <box height={BAR} flexShrink={0}>
                <StripLine
                  place={layout().bar.row}
                  whole={layout().width - layout().bar.row.left}
                  name={looked()?.name ?? ""}
                  about={about()}
                  needs={needs()}
                  brief={(width) => {
                    if (held() && !earlier.on()) return heldWords(width)
                    return looked() ? judgedWords(looked()!, Math.max(1, width - "Passed for: ".length)) : ""
                  }}
                  judged={held() && !earlier.on() ? undefined : looked()?.judged?.answer}
                  held={held() !== undefined && !earlier.on()}
                  refusal={refusal()}
                  told={told()}
                  // Without small pictures its place is over the comment's title, which an open one needs.
                  kept={layout().bar.row.width === 0 && field() ? undefined : keeping.line()}
                  dropped={dropped() && !draft() && !earlier.on()}
                  ended={earlier.on() ? undefined : justEnded()}
                  before={hidden().before > 0}
                  after={hidden().after > 0}
                  colourOf={colourOf}
                />
                <Show when={!empty() && !noted()}>
                  <Count
                    place={layout().bar.count}
                    at={held()?.gone || aside() ? undefined : Math.min(index() + 1, items().length)}
                    of={rowSize() || (target().parts?.[leftIn()]?.his?.length ?? 0)}
                    words={
                      ended()
                        ? ended() === "passed"
                          ? coveredLines(covered())
                          : [ended()!]
                        : countWords(items().slice(0, rowSize()), answered(), layout().bar.count.width)
                    }
                  />
                  <Strip
                    place={layout().bar.row}
                    first={row().first}
                    index={held()?.gone ? -1 : index()}
                    tiles={tiles()}
                    ahead={drawn() || !isPicture(item()?.file)}
                    clock={store.clock}
                    colourOf={colourOf}
                    onItem={showItem}
                  />
                  <Show when={othersShown() && layout().bar.others}>
                    {(place) => (
                      <Others
                        place={place()}
                        at={othersShown()?.at}
                        of={othersShown()?.of ?? 0}
                        words={othersShown()?.words ?? []}
                        onOpen={() => toOther()}
                      />
                    )}
                  </Show>
                </Show>
                <Comment
                  place={layout().bar.comment}
                  titles={commentTitles()}
                  warn={!earlier.on() && (askedWhy() || closed() !== undefined)}
                  cap={earlier.on() ? undefined : over() ? (moved() ? "Enter" : undefined) : "C"}
                  text={commentText()}
                  placeholder={
                    ending()
                      ? "What you think of the whole review"
                      : `What you think of this ${item() ? WORD[item()!.kind] : "review"}`
                  }
                  open={field() === "item" || field() === "whole"}
                  onOpen={openComment}
                  field={written}
                />
              </box>
              <KeysLine width={layout().width} keys={keys()} said={said() && cut(said()!, layout().width)} />
            </>
          )}
        </Show>
      </Show>
    </box>
  )
}

const partOf = (entry: string, parts: readonly Part[], at: number): Target => ({ entry, task: parts[at]!.task, parts, at })

/** What a review shows of what was asked for: a round, or in words why there is none, and the round there is instead. */
type Wanted = { readonly round?: PacerReviewRound; readonly missing?: string; readonly newest?: number }

export function wantedOf(
  read: PacerReview,
  shown: { readonly round?: number; readonly from?: readonly string[]; readonly item?: number },
  part?: number,
): Wanted {
  const newest = roundOf(read)
  if (!newest) return {}
  // Back in review with nothing new to look at: the note says why, not a round he judged already.
  if (read.unattached && newest.verdict && (part ?? shown.round ?? shown.item) === undefined) return {}
  const holds = (one: PacerReviewRound) => shown.item === undefined || one.items.some((it) => numberOf(it) === shown.item)
  const asked = part ?? shown.round
  if (asked === undefined) {
    const round = holds(newest) ? newest : read.rounds.findLast(holds)
    return round ? { round } : { missing: `There is no item ${shown.item} in this review.`, newest: newest.round }
  }
  const round = read.rounds.find((one) => one.round === asked)
  // A round CPP named, not he: gone since, the newest stands for it.
  if (!round && (part !== undefined || shown.from)) return { round: newest }
  if (!round) return { missing: `There is no round ${asked} of this review.`, newest: newest.round }
  if (!holds(round)) return { missing: `There is no item ${shown.item} in round ${asked}.`, newest: newest.round }
  return { round }
}

/** The round a review opens on: what CPP says, else the open one, else the last with items, decided or closed. */
const roundOf = (read: PacerReview) =>
  read.rounds.find((one) => one.round === read.opens) ??
  read.rounds.findLast((one) => one.verdict === undefined && one.closed === undefined) ??
  read.rounds.findLast((one) => one.items.length > 0) ??
  read.rounds.at(-1)

/** On to the round that has a closed one's items: as the part it is when it waits, so that the task's others follow it. */
function goneOn(
  shown: Target,
  to: { readonly task: string; readonly round?: number; readonly n?: number },
  waiting: readonly Part[] = [],
): Target {
  const at = waiting.findIndex((one) => one.task === to.task && (to.round === undefined || one.round === to.round))
  if (at !== -1) return { ...partOf(shown.entry, waiting, at), ...(to.n === undefined ? {} : { n: to.n }) }
  return {
    entry: shown.entry,
    task: to.task,
    ...(to.round === undefined ? {} : { round: to.round }),
    from: [...(shown.from ?? []), `${shown.task}:${shown.round ?? ""}`],
  }
}

/**
 * Where the person goes on to from what he opened, so that he lands on what waits: a task's first part that waits, or
 * the round that has a replaced one's items. Nothing once there, or for a round he asked for himself.
 */
function onward(shown: Target, read: PacerReview, waiting?: readonly Part[]): Target | undefined {
  if (shown.parts || (shown.round !== undefined && !shown.from)) return
  if (!shown.from && shown.item !== undefined) {
    // An item is its task's or one of its steps': the part that has it, else one of the task's own rounds.
    const at = waiting?.findIndex((one) => one.items.includes(shown.item!)) ?? -1
    return at === -1 ? undefined : { ...partOf(shown.entry, waiting!, at), n: shown.item }
  }
  if (!shown.from && waiting?.length)
    return partOf(
      shown.entry,
      waiting,
      Math.max(
        0,
        waiting.findIndex((one) => one.task === shown.part),
      ),
    )
  const round = read.rounds.find((one) => one.round === shown.round) ?? roundOf(read)
  const to = round?.closed
  if (!to?.task || (to.task === shown.task && to.round === round?.round)) return
  if (shown.from?.includes(`${to.task}:${to.round ?? ""}`) || (shown.from?.length ?? 0) >= HOPS) return
  return goneOn(shown, { task: to.task, round: to.round })
}

/** The same review as CPP has it now: its part among those that wait, and the round that has its items. */
function stillAt(
  shown: Target,
  read: PacerReview,
  round: PacerReviewRound | undefined,
  waiting: readonly Part[] = [],
): Target {
  if (shown.round !== undefined && !shown.from) return shown
  // A link's item is where he started: from then on he may be on another. One in an ended round stays in that.
  const { item, n: _, ...rest } = shown
  if (item !== undefined && round && (round.verdict || round.closed) && read.opens !== round.round)
    return { ...rest, round: round.round }
  if (shown.round !== undefined) return { ...rest, round: roundNow(shown.task, read.rounds, shown.round) }
  const same = waiting.flatMap((one, at) => (one.task === shown.task ? [at] : []))
  const at = same.find((at) => waiting[at]!.round === round?.round) ?? same[0]
  if (at !== undefined) return partOf(shown.entry, waiting, at)
  // One round that stood in two kinds is whole again once he sees one list.
  if (!read.inTwo && waiting.length === 0 && shown.task === shown.entry) {
    const { parts: _, at: __, ...whole } = rest
    return whole
  }
  return rest
}

/** Replaced rounds followed at most, one after another. */
const HOPS = 5

const reasonOf = (error: unknown) =>
  error instanceof Error || isInvalidRequestError(error) ? error.message : "CLIProxyPacer didn't answer"

/** His comment on the whole review among his words, of which there is one a review. */
const WHOLE = "whole"
const wholeWord = (text: string): Word => ({ note: { id: WHOLE, item: 0, pane: "item", text }, as: "whole" })

/** A note's body as CLIProxyPacer takes it: its item, pane and words, and where it is. */
function bodyOf(note: Note) {
  if (isComment(note)) return { item: note.item, pane: note.pane as "item" | "decision", text: note.text }
  const pane = note.pane as "result" | "compare" | "text"
  if (note.line !== undefined)
    return {
      item: note.item,
      pane,
      text: note.text,
      line: note.line,
      to: note.to ?? note.line,
      ...(note.quote ? { quote: note.quote } : {}),
    }
  return {
    item: note.item,
    pane,
    text: note.text,
    x: note.x,
    y: note.y,
    w: note.w,
    h: note.h,
    ...(note.points ? { points: note.points } : {}),
  }
}

/** The first line of a text whose row shows at the top of its scroll. */
function topLine(scroll: ScrollBoxRenderable) {
  const rows = scroll.content.getChildren()
  const top = scroll.screenY
  const at = rows.findIndex((row) => row.screenY + row.height > top)
  return Math.max(1, at + 1)
}

