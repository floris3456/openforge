import type {
  PacerReview,
  PacerReviewAnswer,
  PacerReviewFile,
  PacerReviewItem,
  PacerReviewRound,
} from "@opencode/client"
import { TextAttributes, type TextareaRenderable } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { batch, createEffect, createMemo, createSignal, For, on, onCleanup, Show, untrack } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { Keymap } from "../context/keymap"
import { useTheme, useThemes } from "../context/theme"
import { useImageTerminal } from "../image/terminal"
import { ImageView } from "../image/view"
import { useDialog } from "../ui/dialog"
import { useToast } from "../ui/toast"
import { besideWidth, reviewLayout, type Layout } from "./layout"
import { openReview } from "./open"
import { useReview } from "./store"

// openforge (the workspace's spec `docs/specs/review-in-openforge.md`, section 1 and "The size it is made for"): the
// person's review of a task's round, over the whole window, in the theme's colours, as CLIProxyPacer's dashboard
// shows it: a picture beside its comparison, a text, a decision; P, D and X answer the item on show and go on to the
// next without an answer; C its comment; after the last, the comment on the whole review, and Enter ends it. Every
// write goes to CPP in the order made while the screen shows it at once; one that fails is put back.

const NOTE_ID = "0123456789abcdefghjkmnpqrstvwxyz"

/** A new note's id: 12 lowercase letters and digits, as the dashboard's. */
function noteID() {
  const bytes = crypto.getRandomValues(new Uint8Array(12))
  return Array.from(bytes, (byte) => NOTE_ID[byte % NOTE_ID.length]).join("")
}

type Mark = { readonly verdict: PacerReviewAnswer | null; readonly choice?: number }
/** A header button: its words, the answer it gives (a decision's option with it), and whether it is the one given. */
type Button = { word: string; verdict: PacerReviewAnswer; choice?: number; lit: boolean }
type Undo =
  | { readonly kind: "mark"; readonly task: string; readonly n: number; readonly previous: Mark }
  | { readonly kind: "verdict"; readonly task: string; readonly round: number }

const WORD = { picture: "picture", text: "text", decision: "decision" } as const

function ago(at: number, now: number) {
  const minutes = Math.max(0, Math.round((now - at) / 60_000))
  if (minutes < 1) return "just now"
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `${hours} h ago`
  return `${Math.round(hours / 24)} days ago`
}

/** Text cut to `width` columns with "…". */
function cut(text: string, width: number) {
  if (width <= 0) return ""
  return text.length <= width ? text : `${text.slice(0, Math.max(0, width - 1))}…`
}

/** About how many rows `text` takes at `width` columns. */
function rowsOf(text: string, width: number) {
  return text.split("\n").reduce((rows, line) => rows + Math.max(1, Math.ceil(line.length / Math.max(1, width))), 0)
}

export function DialogReview(props: {
  readonly sessionID: string
  readonly task: string
  readonly round?: number
  readonly list?: readonly string[]
}) {
  const store = useReview()!
  const dialog = useDialog()
  const toast = useToast()
  const theme = useTheme().surface("dialog")
  const { currentSyntax: syntax } = useThemes()
  const dimensions = useTerminalDimensions()
  const layout = createMemo(() => reviewLayout(dimensions().width, dimensions().height))

  const [task, setTask] = createSignal(props.task)
  const [askedRound, setAskedRound] = createSignal(props.round)
  const [review, setReview] = createSignal<PacerReview>()
  const [failed, setFailed] = createSignal<string>()
  const [index, setIndex] = createSignal(0)
  const [marks, setMarks] = createStore<Record<number, Mark>>({})
  const [comments, setComments] = createStore<Record<number, { id?: string; text: string }>>({})
  const [whole, setWhole] = createSignal("")
  const [ending, setEnding] = createSignal(false)
  const [askedWhy, setAskedWhy] = createSignal(false)
  const [wholeVerdict, setWholeVerdict] = createSignal<"pass" | "deny">()
  const [field, setField] = createSignal<"item" | "whole">()
  const [single, setSingle] = createSignal<"result" | "compare">()
  const [zoomed, setZoomed] = createSignal(false)
  const [offset, setOffset] = createSignal({ x: 0, y: 0 })
  const [files, setFiles] = createStore<Record<string, Uint8Array | "failed">>({})
  const undo: Undo[] = []
  let textarea: TextareaRenderable | undefined
  const now = () => store.now()

  const list = () => props.list ?? store.waiting(props.sessionID)?.list.items.map((item) => item.task.id) ?? []
  const place = () => list().indexOf(task())

  const load = (id: string, fresh = false) =>
    store.read(props.sessionID, id, fresh).then(
      (read) => {
        if (id !== untrack(task)) return
        batch(() => {
          setReview(read)
          setFailed(undefined)
        })
      },
      (error: unknown) => {
        if (id === untrack(task)) setFailed(error instanceof Error ? error.message : String(error))
      },
    )

  createEffect(
    on(task, (id) => {
      batch(() => {
        setReview(undefined)
        setFailed(undefined)
        setIndex(0)
        setMarks(reconcile({}))
        setComments(reconcile({}))
        setWhole("")
        setEnding(false)
        setAskedWhy(false)
        setWholeVerdict(undefined)
        setField(undefined)
        setSingle(undefined)
        setZoomed(false)
      })
      void load(id)
    }),
  )

  const round = createMemo((): PacerReviewRound | undefined => {
    const read = review()
    if (!read) return
    const asked = askedRound()
    return (
      (asked === undefined ? undefined : read.rounds.find((one) => one.round === asked)) ??
      read.rounds.findLast((one) => one.items.length > 0) ??
      read.rounds.at(-1)
    )
  })

  // What the round says, as the screen starts from: its answers, the person's comments and the whole comment.
  createEffect(
    on(round, (shown) => {
      if (!shown) return
      batch(() => {
        setMarks(
          reconcile(
            Object.fromEntries(
              shown.items.map((item) => [
                item.n,
                { verdict: item.verdict ?? null, ...(item.choice === undefined ? {} : { choice: item.choice }) },
              ]),
            ),
          ),
        )
        setComments(
          reconcile(
            Object.fromEntries(
              shown.notes
                .filter((note) => note.by === undefined && (note.pane === "item" || note.pane === "decision"))
                .map((note) => [note.item, { id: note.id, text: note.text }]),
            ),
          ),
        )
        setWhole(shown.comment ?? "")
        const first = shown.items.findIndex((item) => !item.verdict)
        setIndex(first === -1 ? 0 : first)
      })
    }),
  )

  const items = () => round()?.items ?? []
  const item = (): PacerReviewItem | undefined => items()[index()]
  const answered = () => items().filter((one) => marks[one.n]?.verdict).length
  // The notes on the item but its comment (the box's own): the agents' with their name, the person's marks too.
  const notesOf = (n: number) =>
    round()?.notes.filter(
      (note) => note.item === n && (note.by !== undefined || (note.pane !== "item" && note.pane !== "decision")),
    ) ?? []

  // Pictures and texts are read once shown: the item on show and the next.
  createEffect(() => {
    const shown = [item(), items()[index() + 1]].flatMap((one) => [one?.file, one?.compare])
    shown.forEach((file) => {
      if (!file || files[file.sha256] !== undefined) return
      const picture = file.mime.startsWith("image/") && file.mime !== "image/svg+xml"
      store.file(file.sha256, picture ? "2560" : undefined).then(
        (bytes) => setFiles(file.sha256, bytes),
        () => setFiles(file.sha256, "failed"),
      )
    })
  })

  // A refused write says so on the screen itself, in the strip's place beside the answers, until the next move: not as
  // a toast, which would cover the answer buttons in the top right while he answers on (task m5y148tgs6pn).
  const [refusal, setRefusal] = createSignal<string>()
  createEffect(on([index, task], () => setRefusal(undefined), { defer: true }))
  const fail = (error: unknown) =>
    setRefusal(`Not saved: ${error instanceof Error ? error.message : "CLIProxyPacer didn't answer"}`)

  function mark(n: number, next: Mark, remember = true) {
    const id = task()
    // Copies, not the store's own objects: a store's setter merges into those, so they would read as the new answer.
    const was = marks[n]
    const previous: Mark = was ? { verdict: was.verdict, choice: was.choice } : { verdict: null }
    setMarks(n, { choice: undefined, ...next })
    if (remember) undo.push({ kind: "mark", task: id, n, previous })
    void store
      .write(() =>
        store.api().mark({
          sessionID: props.sessionID,
          task: id,
          n: String(n),
          verdict: next.verdict,
          ...(next.choice === undefined ? {} : { choice: next.choice }),
        }),
      )
      .then(
        (written) => {
          if (written.withdrawn !== undefined && id === task()) void load(id, true)
        },
        (error: unknown) => {
          if (id === task()) setMarks(n, previous)
          fail(error)
        },
      )
  }

  function answer(verdict: PacerReviewAnswer, choice?: number) {
    if (field()) return
    // A round without items is passed or denied whole, then asks for its comment.
    if (round() && items().length === 0 && verdict !== "dismiss" && choice === undefined) {
      batch(() => {
        setWholeVerdict(verdict)
        setEnding(true)
        setField("whole")
      })
      return
    }
    const shown = item()
    if (!shown) return
    if (choice !== undefined && (shown.kind !== "decision" || choice > (shown.options?.length ?? 0))) return
    mark(shown.n, {
      verdict,
      ...(shown.kind === "decision" && verdict === "pass" ? { choice: choice ?? marks[shown.n]?.choice ?? 1 } : {}),
    })
    advance()
  }

  function advance() {
    const all = items()
    const next = [...all.slice(index() + 1), ...all.slice(0, index() + 1)].find((one) => !marks[one.n]?.verdict)
    if (next) return setIndex(all.indexOf(next))
    batch(() => {
      setEnding(true)
      setField("whole")
    })
  }

  function saveComment(n: number, text: string, kind: PacerReviewItem["kind"]) {
    const id = task()
    const kept = comments[n]
    const held = kept ? { id: kept.id, text: kept.text } : undefined
    if ((held?.text ?? "") === text) return
    const note = held?.id ?? noteID()
    setComments(n, { id: text ? note : undefined, text })
    void store
      .write(() =>
        text
          ? store.api().note({
              sessionID: props.sessionID,
              task: id,
              note,
              item: n,
              pane: kind === "decision" ? "decision" : "item",
              text,
            })
          : store.api().unnote({ sessionID: props.sessionID, task: id, note }),
      )
      .catch((error: unknown) => {
        if (id === task()) setComments(n, held ?? { text: "" })
        fail(error)
      })
  }

  /** Items denied that nothing on them explains: the end asks why once. */
  const unexplained = () =>
    items().filter(
      (one) =>
        marks[one.n]?.verdict === "deny" &&
        !(comments[one.n]?.text ?? "").trim() &&
        !(round()?.notes ?? []).some((note) => note.item === one.n && note.by === undefined && note.text.trim()),
    )

  function end() {
    const shown = round()
    if (!shown) return
    const text = whole()
    if (items().length === 0 && !wholeVerdict()) return
    const denied =
      items().length === 0 ? wholeVerdict() === "deny" : items().some((one) => marks[one.n]?.verdict === "deny")
    const why = denied && !text.trim() && (items().length === 0 || unexplained().length > 0)
    if (why && !askedWhy()) return setAskedWhy(true)
    const id = task()
    const verdict = denied ? "deny" : "pass"
    void store
      .write(() =>
        store.api().verdict({
          sessionID: props.sessionID,
          task: id,
          verdict,
          comment: text,
          ...(why ? { unexplained: true } : {}),
        }),
      )
      .then(
        (written) => {
          undo.push({ kind: "verdict", task: id, round: shown.round })
          const title = review()?.task.title ?? id
          const said = `${verdict === "pass" ? "Passed" : "Denied"}: ${title}${
            written.moved === false && written.state ? `. Stays ${written.state}.` : "."
          }`
          store.refresh(props.sessionID)
          const next = list().find((other, at) => at > place() && other !== id) ?? list().find((other) => other !== id)
          if (next) {
            setTask(next)
            toast.show({ variant: verdict === "pass" ? "success" : "info", message: `${said} Ctrl+Z takes it back.` })
            return
          }
          // Back in the chat, where Ctrl+Z is the terminal's own: the toast's button takes it back, and shows it again.
          dialog.clear()
          const sessionID = props.sessionID
          toast.show({
            variant: verdict === "pass" ? "success" : "info",
            message: said,
            duration: 20_000,
            action: {
              label: "Take back",
              run: () =>
                void store
                  .write(() => store.api().undo({ sessionID, task: id, round: shown.round }))
                  // Read again, so the screen shows the round as the take-back left it, the whole comment included.
                  .then(() => store.read(sessionID, id, true))
                  .then(
                    () => {
                      store.refresh(sessionID)
                      openReview(dialog, { sessionID, task: id })
                    },
                    (error: unknown) =>
                      toast.show({
                        variant: "error",
                        message: `Not taken back: ${error instanceof Error ? error.message : "CLIProxyPacer didn't answer"}`,
                      }),
                  ),
            },
          })
        },
        (error: unknown) => fail(error),
      )
  }

  function back() {
    const last = undo.pop()
    if (!last) return
    if (last.kind === "mark") {
      if (last.task !== task()) return setTask(last.task)
      return mark(last.n, last.previous, false)
    }
    void store
      .write(() => store.api().undo({ sessionID: props.sessionID, task: last.task, round: last.round }))
      .then(
        () => {
          store.refresh(props.sessionID)
          if (last.task === task()) void load(last.task, true)
          else setTask(last.task)
        },
        (error: unknown) => fail(error),
      )
  }

  function step(direction: number) {
    const all = list()
    if (all.length === 0) return
    const at = place()
    const next = at === -1 ? all[0] : all[at + direction]
    if (next) {
      setAskedRound(undefined)
      setTask(next)
    }
  }

  function focusField(which: "item" | "whole") {
    setField(which)
  }

  createEffect(
    on(field, (which) => {
      if (!which) return textarea?.blur()
      setTimeout(() => {
        if (!textarea || textarea.isDestroyed) return
        const shown = item()
        textarea.setText(which === "whole" ? whole() : shown ? (comments[shown.n]?.text ?? "") : "")
        textarea.gotoBufferEnd()
        textarea.focus()
      }, 1)
    }),
  )

  function leaveField(keep: boolean) {
    const which = field()
    const text = textarea?.plainText ?? ""
    const shown = item()
    if (keep && which === "item" && shown) saveComment(shown.n, text, shown.kind)
    if (keep && which === "whole") setWhole(text)
    setField(undefined)
  }

  function submitField() {
    const which = field()
    if (which === "item") {
      leaveField(true)
      if (answered() === items().length && items().length > 0) {
        setEnding(true)
        setField("whole")
      }
      return
    }
    if (which === "whole") {
      setWhole(textarea?.plainText ?? "")
      end()
    }
  }

  const keysOn = () => field() === undefined && !layout().small
  Keymap.createLayer(() => ({
    mode: "modal",
    enabled: keysOn(),
    priority: 1,
    commands: [
      { bind: "left", title: "Item before", group: "Review", run: () => (zoomed() ? pan(-1, 0) : move(-1)) },
      { bind: "right", title: "Next item", group: "Review", run: () => (zoomed() ? pan(1, 0) : move(1)) },
      { bind: "up", title: "Review before", group: "Review", run: () => (zoomed() ? pan(0, -1) : step(-1)) },
      { bind: "down", title: "Next review", group: "Review", run: () => (zoomed() ? pan(0, 1) : step(1)) },
      { bind: "p", title: "Pass", group: "Review", run: () => answer("pass") },
      { bind: "d", title: "Deny", group: "Review", run: () => answer("deny") },
      { bind: "x", title: "Dismiss", group: "Review", run: () => answer("dismiss") },
      ...[1, 2, 3, 4].map((option) => ({
        bind: String(option),
        title: `Option ${option}`,
        group: "Review",
        run: () => answer("pass", option),
      })),
      { bind: "c", title: "Comment", group: "Review", run: () => focusField(ending() ? "whole" : "item") },
      { bind: "f", title: "One pane", group: "Review", run: togglePane },
      { bind: "return", title: "Actual size", group: "Review", run: toggleZoom },
      { bind: "ctrl+z", title: "Undo", group: "Review", run: back },
    ],
  }))

  Keymap.createLayer(() => ({
    mode: "modal",
    enabled: field() !== undefined,
    priority: 2,
    commands: [
      { bind: "return", title: "Keep", group: "Review", run: submitField },
      { bind: "escape", title: "Leave the field", group: "Review", run: () => leaveField(true) },
    ],
  }))

  Keymap.createLayer(() => ({
    mode: "modal",
    enabled: zoomed() && field() === undefined,
    priority: 2,
    commands: [{ bind: "escape", title: "Back from actual size", group: "Review", run: () => setZoomed(false) }],
  }))

  function move(direction: number) {
    const next = index() + direction
    if (next < 0 || next >= items().length) return
    batch(() => {
      setIndex(next)
      setZoomed(false)
    })
  }

  function togglePane() {
    if (!item()?.compare) return
    // One pane at a time already: F switches between the result and its comparison.
    if (layout().panes === "one") return setSingle((value) => (value === "compare" ? undefined : "compare"))
    setSingle((value) => (value === undefined ? "result" : value === "result" ? "compare" : undefined))
  }

  function toggleZoom() {
    if (ending() && answered() === items().length) return focusField("whole")
    if (item()?.kind !== "picture") return
    batch(() => {
      setZoomed((value) => !value)
      setOffset({ x: 0, y: 0 })
    })
  }

  function pan(x: number, y: number) {
    setOffset((value) => ({ x: Math.max(0, value.x + x * 10), y: Math.max(0, value.y + y * 5) }))
  }

  onCleanup(() => textarea?.blur())

  const header = () => {
    const read = review()
    const shown = round()
    if (!read) return
    const where = place()
    const counter = where === -1 ? `In ${read.task.state}` : `Review ${where + 1} of ${list().length}`
    const places = [
      read.project.name,
      ...(read.goal ? [`Goal: ${read.goal.title}`] : []),
      ...(read.task.parent ? [`Task: ${read.task.parent.title}`] : []),
    ]
    const sent = shown ? `sent${shown.by ? ` by ${shown.by}` : ""}, ${ago(shown.opened, now())}` : ""
    return { counter, title: read.task.title, places, sent }
  }

  // A decision is answered by its options, as on the dashboard: Send back (D), Dismiss (X), and Take 1 (P, the
  // recommendation) until an option is taken, then that option lit; pass and deny mean nothing on it.
  const buttons = (short: boolean): Button[] => {
    const shown = item()
    const mark = shown ? marks[shown.n] : undefined
    const lit = (verdict: PacerReviewAnswer) => mark?.verdict === verdict
    if (shown?.kind === "decision") {
      const chosen = mark?.verdict === "pass" ? (mark.choice ?? 1) : 0
      return [
        { word: short ? "↩ D" : "↩ Send back D", verdict: "deny", lit: lit("deny") },
        { word: short ? "– X" : "– Dismiss X", verdict: "dismiss", lit: lit("dismiss") },
        chosen
          ? { word: short ? `✓ ${chosen}` : `✓ Option ${chosen} taken`, verdict: "pass", choice: chosen, lit: true }
          : { word: short ? "1 P" : "Take option 1 P", verdict: "pass", choice: 1, lit: false },
      ]
    }
    return [
      { word: short ? "✓ P" : "✓ Pass P", verdict: "pass", lit: lit("pass") },
      { word: short ? "✕ D" : "✕ Deny D", verdict: "deny", lit: lit("deny") },
      ...(items().length === 0
        ? []
        : [{ word: short ? "– X" : "– Dismiss X", verdict: "dismiss" as const, lit: lit("dismiss") }]),
    ]
  }

  const colourOf = (verdict: PacerReviewAnswer | null | undefined) =>
    verdict === "pass"
      ? theme.text.feedback.success.base
      : verdict === "deny"
        ? theme.text.feedback.error.base
        : verdict === "dismiss"
          ? theme.text.feedback.warning.base
          : theme.text.muted
  const sign = (verdict: PacerReviewAnswer | null | undefined) =>
    verdict === "pass" ? "✓" : verdict === "deny" ? "✕" : verdict === "dismiss" ? "–" : "·"

  return (
    <box id="review" height={Math.max(4, dimensions().height - 2)} paddingLeft={1} paddingRight={1}>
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
          when={review()}
          fallback={
            <box flexGrow={1} alignItems="center" justifyContent="center">
              <text fg={failed() ? theme.text.feedback.error.base : theme.text.muted}>
                {failed() ?? "Reading the review…"}
              </text>
            </box>
          }
        >
          {(read) => (
            <ReviewBody
              read={read()}
              layout={layout()}
              header={header()!}
              buttons={buttons(layout().shortButtons)}
              wholeVerdict={wholeVerdict()}
              round={round()}
              item={item()}
              index={index()}
              items={items()}
              marks={marks}
              comments={comments}
              notes={item() ? notesOf(item()!.n) : []}
              ending={ending()}
              askedWhy={askedWhy() ? unexplained() : []}
              whole={whole()}
              field={field()}
              single={single()}
              zoomed={zoomed()}
              offset={offset()}
              files={files}
              syntax={syntax()}
              colourOf={colourOf}
              sign={sign}
              answered={answered()}
              refusal={refusal()}
              onAnswer={(verdict, choice) => answer(verdict, choice)}
              onItem={(at) => setIndex(at)}
              onField={(which) => focusField(which)}
              textarea={(value) => (textarea = value)}
            />
          )}
        </Show>
      </Show>
    </box>
  )
}

function ReviewBody(props: {
  read: PacerReview
  layout: Layout
  header: { counter: string; title: string; places: string[]; sent: string }
  buttons: Button[]
  /** With no items, the verdict the whole review was given, which its end sends. */
  wholeVerdict: "pass" | "deny" | undefined
  round: PacerReviewRound | undefined
  item: PacerReviewItem | undefined
  index: number
  items: readonly PacerReviewItem[]
  marks: Record<number, Mark>
  comments: Record<number, { id?: string; text: string }>
  notes: readonly { text: string; by?: string; where?: string }[]
  ending: boolean
  askedWhy: readonly PacerReviewItem[]
  whole: string
  field: "item" | "whole" | undefined
  single: "result" | "compare" | undefined
  zoomed: boolean
  offset: { x: number; y: number }
  files: Record<string, Uint8Array | "failed">
  syntax: ReturnType<ReturnType<typeof useThemes>["currentSyntax"]>
  colourOf: (verdict: PacerReviewAnswer | null | undefined) => import("@opentui/core").RGBA
  /** What CLIProxyPacer refused last, in its words: shown in the strip's place until the next move. */
  refusal?: string
  sign: (verdict: PacerReviewAnswer | null | undefined) => string
  answered: number
  onAnswer: (verdict: PacerReviewAnswer, choice?: number) => void
  onItem: (index: number) => void
  onField: (which: "item" | "whole") => void
  textarea: (value: TextareaRenderable) => void
}) {
  const theme = useTheme().surface("dialog")
  const width = () => props.layout.width
  const buttonsWidth = () => props.buttons.reduce((sum, button) => sum + button.word.length + 3, 0)
  const counterWidth = () => props.header.counter.length + 2
  const titleWidth = () => Math.max(10, width() - counterWidth() - buttonsWidth() - 1)

  // Places cut in order: the goal first, then the project, the sender last of all.
  const placesLine = () => {
    const room = width() - props.header.sent.length - 3
    const parts = [...props.header.places]
    const joined = () => parts.join(" · ")
    if (joined().length <= room) return joined()
    const goal = parts.findIndex((part) => part.startsWith("Goal: "))
    if (goal !== -1) {
      const over = joined().length - room
      const kept = Math.max(0, parts[goal]!.length - over)
      parts[goal] = kept > 8 ? cut(parts[goal]!, kept) : "Goal…"
    }
    return cut(joined(), Math.max(0, room))
  }

  const panes = () => {
    const shown = props.item
    if (!shown) return { result: width(), compare: 0, stacked: false }
    const hasCompare = shown.kind === "picture" && !!shown.compare
    if (!hasCompare || props.single === "result") return { result: width(), compare: 0, stacked: false }
    if (props.single === "compare") return { result: 0, compare: width(), stacked: false }
    if (props.layout.panes === "beside") {
      const half = besideWidth(props.layout)
      return { result: half, compare: half, stacked: false }
    }
    if (props.layout.panes === "stacked") return { result: width(), compare: width(), stacked: true }
    return { result: width(), compare: 0, stacked: false }
  }

  const label = (file: PacerReviewFile | undefined, name: string) =>
    `${name}${file?.width && file.height ? ` ${file.width}×${file.height}` : file?.lines ? ` ${file.lines} lines` : ""}`

  const words = () => {
    const shown = props.item
    if (!shown) return ""
    const lines = [
      ...(shown.comment ? [shown.comment] : []),
      ...props.notes.map(
        (note) => `${note.by ? `${note.by}: ` : ""}${note.where ? `${note.where}: ` : ""}${note.text}`,
      ),
      ...(shown.judged
        ? [
            `${shown.judged.by}: ${shown.judged.answer === "pass" ? "passed" : shown.judged.answer === "deny" ? "denied" : "dismissed"}`,
          ]
        : []),
    ]
    return lines.join("\n")
  }

  const wordsWidth = () => (panes().compare > 0 && !panes().stacked ? panes().result : width())
  const more = (text: string, columns: number) => Math.max(0, rowsOf(text, columns) - props.layout.words)

  // The line of keys shows whole: its words grow shorter, then its gaps, before anything would be cut.
  const keysLine = () => {
    const one = props.layout.panes === "one"
    const fWord = one ? (props.single === "compare" ? "F result" : "F comparison") : "F one pane"
    const long = [
      "← → items",
      props.item?.compare ? fWord : "",
      props.item?.kind === "picture" ? "Enter actual size" : "",
      "C comment",
      props.item?.kind === "decision" ? "1–4 option" : "",
      "Ctrl+Z undo",
      "↑ ↓ reviews",
      "Esc back",
    ].filter(Boolean)
    const short = [
      "←→ items",
      props.item?.compare ? (one ? fWord : "F pane") : "",
      props.item?.kind === "picture" ? "Enter zoom" : "",
      "C comment",
      props.item?.kind === "decision" ? "1–4 option" : "",
      "^Z undo",
      "↑↓ reviews",
      "Esc back",
    ].filter(Boolean)
    const fitting = [long.join("   "), long.join("  "), short.join("  "), short.join(" ")].find(
      (line) => line.length <= width(),
    )
    return cut(fitting ?? short.join(" "), width())
  }

  const strip = () => {
    const tiles = props.items.map((one, at) => ({ at, text: `${one.n}${props.sign(props.marks[one.n]?.verdict)}` }))
    const counter = `${props.index + 1} / ${props.items.length}`
    const status = `${props.answered} answered · ${props.items.length - props.answered} to go`
    const room = width() - counter.length - status.length - 8
    // The tiles around the one on show when they don't all fit.
    let start = 0
    const used = () => tiles.slice(start).reduce((sum, tile) => sum + tile.text.length + 1, 0)
    while (start < props.index - 1 && used() > room) start++
    const shown: typeof tiles = []
    let taken = 0
    for (const tile of tiles.slice(start)) {
      if (taken + tile.text.length + 1 > room) break
      shown.push(tile)
      taken += tile.text.length + 1
    }
    return { tiles: shown, counter, status, before: start > 0, after: start + shown.length < tiles.length }
  }

  // What Enter sends, named before it is pressed: denied when any item is, decided when every item is a decision and
  // one was taken, else passed.
  const endWords = () => {
    const all = props.items
    if (all.length === 0) return props.wholeVerdict === "deny" ? "Enter denies it" : "Enter passes it"
    const of = (verdict: PacerReviewAnswer) => all.filter((one) => props.marks[one.n]?.verdict === verdict).length
    if (of("deny") > 0) return `Enter denies it (${of("deny")} of ${all.length} denied)`
    const dismissed = of("dismiss") > 0 ? ` (${of("dismiss")} dismissed)` : ""
    if (all.every((one) => one.kind === "decision") && of("pass") > 0) return `Enter decides it${dismissed}`
    return `Enter passes it${dismissed}`
  }
  const commentLabel = () => {
    if (props.ending || props.field === "whole") {
      const why = props.askedWhy[0]
      if (why)
        return `Why is ${WORD[why.kind]} ${why.n} denied? No note or comment says. Enter again sends it without words.`
      return `Comment on the whole review: ${endWords()}`
    }
    return props.item ? `Comment on ${WORD[props.item.kind]} ${props.item.n} (C)` : "Comment (C)"
  }
  const commentText = () =>
    props.field ? undefined : props.ending ? props.whole : props.item ? (props.comments[props.item.n]?.text ?? "") : ""

  return (
    <box flexGrow={1}>
      {/* Header: what is reviewed, loudest, and the answer buttons; under it where it belongs, who sent it and when. */}
      <box flexDirection="row" height={1} flexShrink={0}>
        <text fg={theme.text.muted} wrapMode="none" flexShrink={0}>
          {props.header.counter}
          {"  "}
        </text>
        <text fg={theme.text.base} attributes={TextAttributes.BOLD} wrapMode="none" flexGrow={1}>
          {cut(props.header.title, titleWidth())}
        </text>
        <For each={props.round ? props.buttons : []}>
          {(button) => (
            <text
              wrapMode="none"
              flexShrink={0}
              fg={button.lit ? props.colourOf(button.verdict) : theme.text.base}
              attributes={button.lit ? TextAttributes.BOLD : undefined}
              onMouseUp={() => props.onAnswer(button.verdict, button.choice)}
            >
              {"  "}
              {button.word}{" "}
            </text>
          )}
        </For>
      </box>
      <box flexDirection="row" height={1} flexShrink={0}>
        <text fg={theme.text.muted} wrapMode="none" flexGrow={1}>
          {placesLine()}
        </text>
        <text fg={theme.text.muted} wrapMode="none" flexShrink={0}>
          {props.header.sent}
        </text>
      </box>

      <Show
        when={props.item}
        fallback={
          <box flexGrow={1} paddingTop={1}>
            <text fg={theme.text.base} wrapMode="word">
              {props.read.summary ?? "Nothing handed in for review."}
            </text>
          </box>
        }
      >
        {(shown) => (
          <box flexGrow={1}>
            <Show
              when={!props.zoomed}
              fallback={
                <box flexGrow={1} alignItems="center" justifyContent="center">
                  <Picture
                    file={shown().file}
                    files={props.files}
                    width={width()}
                    height={props.layout.pane + props.layout.words + 1}
                    fit="actual"
                    offset={props.offset}
                  />
                </box>
              }
            >
              {/* The panes' labels. */}
              <box flexDirection="row" height={1} flexShrink={0} gap={1}>
                <Show when={panes().result > 0}>
                  <text fg={theme.text.muted} wrapMode="none" width={panes().stacked ? width() : panes().result}>
                    {cut(
                      shown().kind === "picture"
                        ? `Result · ${label(shown().file, shown().name)}${props.layout.panes === "one" && shown().compare && !props.single ? " (F: comparison)" : ""}`
                        : shown().kind === "text"
                          ? `Text · ${label(shown().file, shown().name)}`
                          : "Decision",
                      panes().stacked ? width() : panes().result,
                    )}
                  </text>
                </Show>
                <Show when={panes().compare > 0 && !panes().stacked}>
                  <text fg={theme.text.muted} wrapMode="none" width={panes().compare}>
                    {cut(
                      `Compared with · ${label(shown().compare, shown().compareName ?? "comparison")}${props.layout.panes === "one" ? " (F: result)" : ""}`,
                      panes().compare,
                    )}
                  </text>
                </Show>
              </box>
              {/* The panes. */}
              <box
                flexDirection={panes().stacked ? "column" : "row"}
                height={props.layout.pane}
                flexShrink={0}
                gap={panes().stacked ? 0 : 1}
              >
                <Show when={panes().result > 0}>
                  <Pane
                    item={shown()}
                    side="result"
                    files={props.files}
                    width={panes().result}
                    height={panes().stacked ? Math.floor(props.layout.pane / 2) : props.layout.pane}
                    syntax={props.syntax}
                    marks={props.marks}
                  />
                </Show>
                <Show when={panes().compare > 0}>
                  <Pane
                    item={shown()}
                    side="compare"
                    files={props.files}
                    width={panes().compare}
                    height={panes().stacked ? props.layout.pane - Math.floor(props.layout.pane / 2) : props.layout.pane}
                    syntax={props.syntax}
                    marks={props.marks}
                  />
                </Show>
              </box>
              {/* The words: the item's and its notes under the result, the comparison's own under it. */}
              <box flexDirection="row" height={props.layout.words} flexShrink={0} gap={1}>
                <box width={wordsWidth()} height={props.layout.words}>
                  <text
                    fg={theme.text.base}
                    wrapMode="word"
                    height={props.layout.words - (more(words(), wordsWidth()) ? 1 : 0)}
                  >
                    {words()}
                  </text>
                  <Show when={more(words(), wordsWidth())}>
                    {(lines) => (
                      <text fg={theme.text.muted} wrapMode="none">
                        ↓ {lines()} more lines
                      </text>
                    )}
                  </Show>
                </box>
                <Show when={panes().compare > 0 && !panes().stacked && shown().compareComment}>
                  <box width={panes().compare} height={props.layout.words}>
                    <text fg={theme.text.base} wrapMode="word">
                      {shown().compareComment}
                    </text>
                  </box>
                </Show>
              </box>
            </Show>
          </box>
        )}
      </Show>

      {/* The strip: each item's number and answer, the one on show lit, the count, how many answered. */}
      <Show
        when={props.refusal}
        fallback={
          <box flexDirection="row" height={1} flexShrink={0}>
            <text wrapMode="none" flexGrow={1}>
              <Show when={strip().before}>
                <span style={{ fg: theme.text.muted }}>‹ </span>
              </Show>
              <For each={strip().tiles}>
                {(tile) => (
                  <span
                    style={{
                      fg:
                        tile.at === props.index
                          ? theme.text.base
                          : props.colourOf(props.marks[props.items[tile.at]!.n]?.verdict),
                      attributes: tile.at === props.index ? TextAttributes.BOLD | TextAttributes.UNDERLINE : undefined,
                    }}
                  >
                    {tile.text}{" "}
                  </span>
                )}
              </For>
              <Show when={strip().after}>
                <span style={{ fg: theme.text.muted }}>›</span>
              </Show>
            </text>
            <text fg={theme.text.base} wrapMode="none" flexShrink={0}>
              {strip().counter}
              {"    "}
            </text>
            <text fg={theme.text.muted} wrapMode="none" flexShrink={0}>
              {strip().status}
            </text>
          </box>
        }
      >
        {(refusal) => (
          <text fg={theme.text.feedback.error.base} wrapMode="none" height={1} flexShrink={0}>
            {cut(refusal(), width())}
          </text>
        )}
      </Show>

      {/* The comment box: the item's, or at the end the whole review's. */}
      <box
        height={props.layout.comment}
        flexShrink={0}
        border={props.layout.comment >= 3}
        borderColor={props.field ? theme.text.base : theme.border.base}
        title={props.layout.comment >= 3 ? ` ${cut(commentLabel(), width() - 6)} ` : undefined}
        onMouseUp={() => props.onField(props.ending ? "whole" : "item")}
      >
        <Show when={props.layout.comment < 3}>
          <text fg={props.askedWhy.length ? theme.text.feedback.warning.base : theme.text.muted} wrapMode="none">
            {cut(commentLabel(), width())}
          </text>
        </Show>
        <Show
          when={props.field}
          fallback={
            <text fg={commentText() ? theme.text.base : theme.text.muted} wrapMode="word">
              {commentText() || "Press C to write"}
            </text>
          }
        >
          <textarea
            ref={props.textarea}
            height={Math.max(1, props.layout.comment - (props.layout.comment >= 3 ? 2 : 1))}
            wrapMode="word"
            textColor={theme.text.formfield.base}
            focusedTextColor={theme.text.formfield.base}
            cursorColor={theme.text.base}
          />
        </Show>
      </box>

      {/* The line of keys the buttons don't name. */}
      <box height={1} flexShrink={0}>
        <text fg={theme.text.muted} wrapMode="none">
          {keysLine()}
        </text>
      </box>
    </box>
  )
}

function Pane(props: {
  item: PacerReviewItem
  side: "result" | "compare"
  files: Record<string, Uint8Array | "failed">
  width: number
  height: number
  syntax: ReturnType<ReturnType<typeof useThemes>["currentSyntax"]>
  marks: Record<number, Mark>
}) {
  const theme = useTheme().surface("dialog")
  const file = () => (props.side === "result" ? props.item.file : props.item.compare)
  const isText = () => {
    const shown = file()
    return shown !== undefined && shown.mime.startsWith("text/")
  }
  const text = () => {
    const shown = file()
    const bytes = shown ? props.files[shown.sha256] : undefined
    return bytes instanceof Uint8Array ? new TextDecoder().decode(bytes) : undefined
  }
  return (
    <box width={props.width} height={props.height} flexShrink={0}>
      <Show when={props.item.kind === "decision" && props.side === "result"}>
        <box gap={1}>
          <text fg={theme.text.base} attributes={TextAttributes.BOLD} wrapMode="word">
            {props.item.question ?? props.item.name}
          </text>
          <For each={props.item.options ?? []}>
            {(option, at) => {
              const chosen = () =>
                props.marks[props.item.n]?.choice === at() + 1 && props.marks[props.item.n]?.verdict === "pass"
              return (
                <text fg={chosen() ? theme.text.feedback.success.base : theme.text.base} wrapMode="word">
                  {chosen() ? "● " : "○ "}
                  {at() + 1}. {option}
                  {at() === 0 ? "  (recommended)" : ""}
                </text>
              )
            }}
          </For>
        </box>
      </Show>
      <Show when={props.item.kind !== "decision" && isText()}>
        <scrollbox height={props.height} scrollbarOptions={{ visible: false }}>
          <markdown
            syntaxStyle={props.syntax}
            content={text() ?? "…"}
            conceal
            fg={theme.markdown.text}
            bg={theme.background.base}
          />
        </scrollbox>
      </Show>
      <Show when={props.item.kind !== "decision" && !isText()}>
        <box flexGrow={1} alignItems="center" justifyContent="center">
          <Picture file={file()} files={props.files} width={props.width} height={props.height} fit="fit" />
        </box>
      </Show>
    </box>
  )
}

function Picture(props: {
  file: PacerReviewFile | undefined
  files: Record<string, Uint8Array | "failed">
  width: number
  height: number
  fit: "fit" | "actual"
  offset?: { x: number; y: number }
}) {
  const theme = useTheme().surface("dialog")
  const terminal = useImageTerminal()
  const bytes = () => (props.file ? props.files[props.file.sha256] : undefined)
  // The box the picture takes, its shape kept, never larger than its own pixels.
  const box = createMemo(() => {
    const file = props.file
    if (!file?.width || !file.height) return { width: props.width, height: props.height }
    const cell = terminal.cell()
    const cells = { width: file.width / cell.width, height: file.height / cell.height }
    const scale = Math.min(1, props.width / cells.width, props.height / cells.height)
    return {
      width: Math.max(1, Math.min(props.width, Math.floor(cells.width * scale))),
      height: Math.max(1, Math.min(props.height, Math.floor(cells.height * scale))),
    }
  })
  return (
    <Show
      when={bytes() instanceof Uint8Array}
      fallback={
        <text fg={bytes() === "failed" ? theme.text.feedback.error.base : theme.text.muted}>
          {bytes() === "failed" ? "No preview" : "Loading…"}
        </text>
      }
    >
      <ImageView
        source={bytes() as Uint8Array}
        fit={props.fit}
        width={props.fit === "actual" ? props.width : box().width}
        height={props.fit === "actual" ? props.height : box().height}
        offset={props.offset}
        flexShrink={0}
      />
    </Show>
  )
}
