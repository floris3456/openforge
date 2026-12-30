import { QuestionAnswer } from "@opencode/util/question-answer"
import type { PacerReply } from "@opencode/client"
import type { PersonReply } from "@opencode/schema/person-reply"
import { ReplyHeader } from "@opencode/util/reply-header"
import { TextAttributes, type InputRenderable, type ScrollBoxRenderable, type TextareaRenderable } from "@opentui/core"
import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, type JSX } from "solid-js"
import { useClient } from "../context/client"
import { useData } from "../context/data"
import { useEvent } from "../context/event"
import { Keymap } from "../context/keymap"
import { usePacer } from "../context/pacer"
import { useRoute } from "../context/route"
import { useTheme, useThemes } from "../context/theme"
import { ReplyMarkdown } from "../image/reply-markdown"
import { useNamedLine } from "../names/line"
import { reviewText, useOpenLinked } from "../names/open"
import { openReview } from "../review/open"
import { ago, cut, KeysLine, type Key } from "../review/parts"
import { REPLY_COLOURS, replyInk, useReplyChat } from "../routes/session/reply-header"
import { useDialog } from "../ui/dialog"
import { useSessionLinks } from "../ui/session-link"
import { useToast } from "../ui/toast"
import { ageOf, useNow } from "../util/age"
import { useTerminalDimensions } from "../util/terminal-dimensions"
import { useOpenQuestions } from "./open"
import { createPages, entryOf, holds, projectReplyOf, questionOf, readReplies, type Written } from "./reads"

// openforge (the workspace's spec `docs/specs/questions.md`, "The Replies screen in the terminal"): the project's open
// questions over the chat's replies, and beside them its decisions and memories. The row under the cursor stands whole
// beside the list, or under it in a narrow window, and under a reply the field for what he writes to its chat is ready.

const PARTS = [
  { id: "replies", name: "Replies", empty: "No replies yet" },
  { id: "decisions", name: "Decisions", empty: "No decisions yet" },
  { id: "memories", name: "Memories", empty: "No memories yet" },
] as const
type Part = (typeof PARTS)[number]["id"]

/** The labels he can pick one of, those that wait for him first. */
const LABELS = ["blocked", "question", "look", "done"] as const satisfies readonly PersonReply.Kind[]
const WIDEST = Math.max(...LABELS.map((label) => ReplyHeader.LABELS[label].length))
/** What became of a question that no longer waits. */
const STATES = { answered: "Answered", dismissed: "Dismissed", open: undefined } as const
const PART_OF = { question: "Question", reply: "Reply", decision: "Decision", memory: "Memory" } as const

/** From how many columns on the text stands beside the list. */
const BESIDE = 100
/** The rows of the field he writes in. */
const FIELD = 3
/** How long after his last key the search goes out. */
const SEARCH_MS = 250

/** What he typed under each row and hasn't sent, kept while openforge runs. */
const drafts = new Map<string, string>()
/** Whose draft it is: by its message, as a question has another id before CLIProxyPacer's list is read. */
const draftOf = (one: Written) => one.messageID ?? one.key

/** The first row in view of a list, so that the one under the cursor is. */
const follow = (first: number, at: number, places: number, count: number) =>
  Math.max(0, Math.min(Math.max(0, count - places), at < first ? at : at >= first + places ? at - places + 1 : first))

export function DialogReplies(props: { readonly sessionID: string; readonly on?: string }) {
  const client = useClient()
  const data = useData()
  const event = useEvent()
  const pacer = usePacer()
  const dialog = useDialog()
  const toast = useToast()
  const navigate = useRoute().navigate
  const open = useOpenLinked()
  const named = useNamedLine()
  const theme = useTheme().surface("dialog")
  const { mode, currentSyntax } = useThemes()
  const dimensions = useTerminalDimensions()
  const now = useNow()
  const chat = useReplyChat(() => props.sessionID)
  const questions = useOpenQuestions(() => props.sessionID)

  const [part, setPart] = createSignal<Part>("replies")
  const [label, setLabel] = createSignal<PersonReply.Kind>()
  const [words, setWords] = createSignal("")
  const [searching, setSearching] = createSignal(false)
  /** What each of a search's reads found, or null once it failed. */
  const [found, setFound] = createSignal<{
    replies?: readonly Written[] | null
    entries?: readonly Written[] | null
  }>({})
  const [held, setHeld] = createSignal<{ key?: string; at: number }>({ key: props.on, at: 0 })
  const [draft, setDraft] = createSignal("")
  const [said, setSaid] = createSignal<string>()
  const dismissed: string[] = []
  let textarea: TextareaRenderable | undefined
  let input: InputRenderable | undefined
  let whole: ScrollBoxRenderable | undefined

  const api = () => client.api
  const entries = (of: "decisions" | "memories") =>
    createPages(async (cursor) => {
      const page = await api().experimental.pacer.entries({ sessionID: props.sessionID, part: of, cursor })
      return { items: page.items.map(entryOf), next: page.next }
    })
  const pages = {
    replies: createPages((cursor) => readReplies(api(), props.sessionID, chat(), cursor)),
    decisions: entries("decisions"),
    memories: entries("memories"),
  }
  const nameOf = (sessionID: string | undefined) => (sessionID ? data.session.get(sessionID)?.title : undefined)
  const replyRow = (reply: PacerReply) =>
    projectReplyOf(reply, reply.sessionID === props.sessionID ? undefined : (reply.title ?? nameOf(reply.sessionID)))
  const projectReplies = () => pacer?.replies() === true
  const labelled = (label: PersonReply.Kind) =>
    createPages(async (cursor) => {
      const page = await api().experimental.pacer.replies({ sessionID: props.sessionID, label, cursor })
      return { items: page.items.map((one) => replyRow(one)), next: page.next }
    })
  const byLabel = {
    blocked: labelled("blocked"),
    question: labelled("question"),
    look: labelled("look"),
    done: labelled("done"),
  }
  /** Under a label the project's, where CLIProxyPacer gives them; else those among the chat's own that were read. */
  const list = createMemo(() => {
    const only = label()
    return part() === "replies" && only && projectReplies() ? byLabel[only] : pages[part()]
  })
  createEffect(on(list, (shown) => void shown.refresh()))
  onCleanup(
    event.on("session.step.ended", (ended) => {
      if (ended.data.sessionID === props.sessionID) void pages.replies.refresh()
    }),
  )
  onCleanup(event.on("pacer.questions.updated", () => label() && void list().refresh()))

  /** The row he is writing under. A question stays until he leaves it, though it may no longer wait by then. */
  const [writing, setWriting] = createSignal<Written>()
  const asked = createMemo(() => {
    const waiting = questions
      .items()
      .map((question) => questionOf(question, question.title ?? nameOf(question.sessionID)))
    const mine = writing()
    if (!mine?.question || waiting.some((one) => one.key === mine.key)) return waiting
    return [...waiting, mine].toSorted((a, b) => b.at - a.at)
  })
  const search = () => words().trim()

  // The chat's own replies and the open questions are searched as he types; the rest once he pauses.
  createEffect(
    on(search, (text) => {
      setFound({})
      if (!text || pacer?.status()?.state !== "on") return
      const put = (of: "replies" | "entries", rows: Promise<readonly Written[]>) =>
        void rows.then(
          (rows) => text === search() && setFound((had) => ({ ...had, [of]: rows })),
          () => text === search() && setFound((had) => ({ ...had, [of]: null })),
        )
      const timer = setTimeout(() => {
        const input = { sessionID: props.sessionID, search: text }
        const pacer = api().experimental.pacer
        put(
          "entries",
          pacer.entries(input).then((page) => page.items.map(entryOf)),
        )
        if (projectReplies())
          put(
            "replies",
            pacer.replies(input).then((page) => page.items.map((one) => replyRow(one))),
          )
      }, SEARCH_MS)
      onCleanup(() => clearTimeout(timer))
    }),
  )
  const looking = () =>
    pacer?.status()?.state === "on" &&
    (found().entries === undefined || (projectReplies() && found().replies === undefined))
  const missed = () => [
    ...(found().replies === null ? ["other replies"] : []),
    ...(found().entries === null ? ["decisions and memories"] : []),
  ]

  /** The questions fixed on top; none in another part or while he searches, where they are found as the rest is. */
  const top = createMemo(() => (part() === "replies" && !search() ? asked() : []))
  const below = createMemo((): readonly Written[] => {
    const text = search()
    if (text) {
      const here = [...asked(), ...(pages.replies.items() ?? [])].filter((one) => holds(one, text))
      const words = (one: Written) => `${one.sessionID}\n${one.text}`
      // An older reply's message isn't known there: its words tell that it is here already.
      const known = new Set(here.flatMap((one) => [one.key, one.messageID, words(one)]))
      const more = (found().replies ?? []).filter(
        (one) => !known.has(one.key) && !known.has(words(one)) && !(one.asked && known.has(one.asked.id)),
      )
      return [...here, ...more, ...(found().entries ?? [])]
    }
    const read = list().items() ?? []
    if (part() !== "replies") {
      // A standing rule older than what was read so far waits for its place.
      const from = list().whole() ? 0 : Math.min(...read.flatMap((one) => (one.rule ? [] : [one.at])))
      return read.filter((one) => one.at >= from).toSorted((a, b) => b.at - a.at)
    }
    const waiting = new Set(asked().flatMap((one) => [one.key, ...(one.messageID ? [one.messageID] : [])]))
    const waits = (one: Written) => waiting.has(one.key) || (one.asked !== undefined && waiting.has(one.asked.id))
    return read.filter((one) => !waits(one) && (label() === undefined || one.label === label()))
  })
  const rows = createMemo(() => [...top(), ...below()])

  // The cursor stays with its row as others come and go; once that is gone, with what stands in its place.
  const at = createMemo(() => {
    const { key, at } = held()
    const found = key === undefined ? -1 : rows().findIndex((row) => row.key === key || row.messageID === key)
    return Math.max(0, found === -1 ? Math.min(at, rows().length - 1) : found)
  })
  const row = createMemo(() => rows()[at()])
  const key = createMemo(() => row()?.key)
  // One whose field is ready is held by its name: another that comes in its place would get what he types. Before the
  // list is read the newest may still be to come, so it is held from his first letter on.
  createEffect(() => {
    const shown = row()
    if (!shown) return
    const holds = writable() && (questions.settled() || writing())
    setHeld((was) => {
      const key = holds ? shown.key : was.key
      return was.key === key && was.at === at() ? was : { key, at: at() }
    })
  })
  const moveTo = (next: number) => {
    const to = rows()[Math.max(0, Math.min(rows().length - 1, next))]
    if (!to) return
    setSaid(undefined)
    setHeld({ key: to.key, at: rows().indexOf(to) })
  }
  /** Off a question that is dealt with, to the next one that waits, or the last. */
  const toNext = () => {
    const left = top().length - 1
    setHeld({ at: left > 0 ? Math.min(at(), left - 1) : at() })
  }
  const show = (next: Part) => {
    setPart(next)
    setLabel(undefined)
    setSaid(undefined)
    setHeld({ at: 0 })
  }
  const only = (next: PersonReply.Kind | undefined) => {
    setLabel(next)
    setSaid(undefined)
    setHeld({ at: next === undefined ? 0 : top().length })
  }

  // Layout.
  const width = () => dimensions().width - 4
  const height = () => dimensions().height - 1
  const body = () => height() - 4
  const beside = () => width() >= BESIDE
  const listWidth = () => (beside() ? Math.max(40, Math.min(66, Math.floor(width() * 0.42))) : width())
  const listHeight = () => (beside() ? body() : Math.max(6, Math.floor(body() * 0.45)))
  const textWidth = () => (beside() ? width() - listWidth() - 3 : width())
  const textHeight = () => (beside() ? body() : body() - listHeight() - 1)
  /** Rows of the questions in view: at most half of the list, so that the replies keep theirs. */
  const topPlaces = () => Math.min(top().length, Math.max(1, Math.floor((listHeight() - 3) / 4)))
  const topRows = () => (top().length === 0 ? 0 : topPlaces() * 2 + 2)
  const belowPlaces = () => Math.max(1, Math.floor((listHeight() - topRows() - 2) / 2))
  const [topFirst, setTopFirst] = createSignal(0)
  const [belowFirst, setBelowFirst] = createSignal(0)
  createEffect(() => {
    const index = at()
    const count = top().length
    if (index < count) setTopFirst((first) => follow(first, index, topPlaces(), count))
    else setBelowFirst((first) => follow(first, index - count, belowPlaces(), below().length))
  })
  const scroll = (list: "top" | "below", by: number) => {
    if (list === "top") return setTopFirst((first) => Math.max(0, Math.min(top().length - topPlaces(), first + by)))
    setBelowFirst((first) => Math.max(0, Math.min(Math.max(0, below().length - belowPlaces()), first + by)))
  }
  // The next page once the end of what was read comes into view.
  createEffect(() => {
    if (search()) return
    const shown = list()
    if (shown.items() && !shown.whole() && !shown.failed() && belowFirst() + belowPlaces() >= below().length - 2)
      void shown.more()
  })

  // What he writes. Each row has a field of its own (`Field`), so nothing is ever filled in over what he types.
  function writable() {
    const shown = row()
    return shown && !shown.question?.review && shown.part !== "memory" && shown.sessionID ? shown : undefined
  }
  /** The question that what he writes under a row answers: only one that waits. */
  const answers = (to: Written | undefined) =>
    to?.question?.id ?? (to?.asked?.state === "open" ? to.asked.id : undefined)
  const chatOf = (one: Written) =>
    (one.question ? one.more : ((one.part === "reply" ? one.by : undefined) ?? nameOf(one.sessionID))) || "its chat"
  const typing = () => writable() !== undefined && !searching()
  /** What stands in the field now: `draft` says so only a moment later. */
  const written = () => (textarea && !textarea.isDestroyed ? textarea.plainText : "")
  let left = false
  onCleanup(() => {
    left = true
    input?.blur()
  })
  const reason = (error: unknown) => (error instanceof Error ? error.message : String(error))

  /** To a row that has his words again or waits again, unless he writes under another by now. */
  const goBack = (id: string) => {
    if (!written()) setHeld({ key: id, at: 0 })
  }

  /** Sends what he typed to the row's chat. After an answer the next question is up at once; else he stays where he is. */
  function send(to: Written) {
    const text = written().trim()
    const question = answers(to)
    const link: Record<string, string> = {
      ...(question === undefined ? {} : { question }),
      ...(to.messageID ? { message: to.messageID } : {}),
      line: to.question?.line ?? to.name,
      ...(to.part === "decision" ? { what: "decision" } : {}),
    }
    textarea?.setText("")
    setWriting(undefined)
    if (to.question) toNext()
    if (question !== undefined) questions.hide(question)
    setSaid(`Sent to ${chatOf(to)}.`)
    client.api.session
      .prompt({
        sessionID: to.sessionID!,
        text,
        sender: "person",
        metadata: { [question === undefined ? QuestionAnswer.ABOUT : QuestionAnswer.KEY]: link },
      })
      .catch((error: unknown) => {
        const id = draftOf(to)
        const shown = writable()
        const here = !left && shown !== undefined && draftOf(shown) === id
        const since = here ? written() : drafts.get(id)
        const back = since ? `${text}\n${since}` : text
        drafts.set(id, back)
        if (here) {
          textarea?.setText(back)
          textarea?.gotoBufferEnd()
        }
        if (left)
          return toast.show({
            variant: "error",
            message: `Not sent: ${reason(error)}. Your words to ${chatOf(to)} wait in Replies.`,
          })
        if (question !== undefined) questions.show(question)
        if (to.question || rows().some((one) => one.key === to.key)) goBack(to.key)
        setSaid(`Not sent: ${reason(error)}`)
      })
  }

  const dismissable = () => (questions.kept() ? row()?.question : undefined)
  function dismiss() {
    const question = dismissable()
    if (!question) return
    setWriting(undefined)
    toNext()
    questions.hide(question.id)
    dismissed.push(question.id)
    setSaid("Dismissed. Ctrl+Z brings it back.")
    questions.mark(question.id, "dismissed").catch((error: unknown) => {
      dismissed.splice(dismissed.indexOf(question.id), 1)
      questions.show(question.id)
      setSaid(`Not dismissed: ${reason(error)}`)
    })
  }
  /** The row's question, if it no longer waits. */
  const closed = () => {
    const past = questions.kept() ? row()?.asked : undefined
    return past && past.state !== "open" ? past.id : undefined
  }
  function bringBack() {
    const here = closed()
    const id = here ?? dismissed.at(-1)
    if (id === undefined) return
    if (dismissed.includes(id)) dismissed.splice(dismissed.indexOf(id), 1)
    questions.mark(id, "open").then(
      () => {
        questions.show(id)
        if (search()) leaveSearch()
        if (part() !== "replies") show("replies")
        goBack(id)
        setSaid("Back among the open questions.")
      },
      (error: unknown) => {
        if (here === undefined) dismissed.push(id)
        setSaid(`Not brought back: ${reason(error)}`)
      },
    )
  }
  // One whose text shows is read: it stays open and only looks calmer.
  const seen = new Set<string>()
  createEffect(() => {
    const question = row()?.question
    if (!question || question.read !== undefined || !questions.kept() || seen.has(question.id)) return
    seen.add(question.id)
    questions.mark(question.id, "read").catch(() => seen.delete(question.id))
  })

  /** Goes to where the row was written: its message, a review's question to its review, an entry's to its chat. */
  function go(to: Written | undefined) {
    if (!to) return
    const review = to.question?.review
    if (review)
      return open(props.sessionID, reviewText(review.task, { item: review.item }), () =>
        openReview(dialog, { sessionID: props.sessionID, task: review.task, item: review.item, linked: true }),
      )
    if (!to.sessionID) return
    dialog.clear()
    navigate({
      type: "session",
      sessionID: to.sessionID,
      ...(to.messageID ? { messageID: to.messageID } : {}),
    })
  }
  const goes = () => {
    const shown = row()
    if (!shown) return
    if (shown.question?.review) return "open its review"
    if (!shown.sessionID) return
    return shown.messageID ? "go to it" : "open its chat"
  }

  // Keys: within what he typed the arrows go through its lines and words first.
  const command = (bind: string, title: string, run: () => void | false) => ({ bind, title, group: "Replies", run })
  const vertical = (by: 1 | -1) => () => {
    if (typing() && textarea && written()) {
      const line = textarea.scrollY + textarea.visualCursor.visualRow
      const last = Math.max(0, textarea.editorView.getTotalVirtualLineCount() - 1)
      if (by === -1 ? line > 0 : line < last) return false
    }
    moveTo(at() + by)
  }
  const horizontal = (by: 1 | -1) => () => {
    if (searching() && words()) return false
    // Past the end of what he typed, or before its start.
    if (typing() && textarea && written()) {
      const edge = textarea.cursorOffset
      textarea[by === 1 ? "moveCursorRight" : "moveCursorLeft"]()
      if (textarea.cursorOffset !== edge) return
    }
    const index = PARTS.findIndex((one) => one.id === part())
    show(PARTS[(index + by + PARTS.length) % PARTS.length]!.id)
  }
  const nextLabel = (by: 1 | -1) => () => {
    // From the search to the field under what it found.
    if (searching() && search() && writable()) return void setSearching(false)
    if (part() !== "replies" || search()) return
    const all: readonly (PersonReply.Kind | undefined)[] = [undefined, ...LABELS]
    only(all[(all.indexOf(label()) + by + all.length) % all.length])
  }
  const startSearch = () => {
    setSaid(undefined)
    setSearching(true)
  }
  const leaveSearch = () => {
    setSearching(false)
    setWords("")
    if (input && !input.isDestroyed) input.value = ""
    setHeld({ at: 0 })
  }
  const enter = () => {
    // From the search to what it found: an open question's field, else the place itself.
    if (searching() && writable()?.question) return void setSearching(false)
    const to = writable()
    if (to && written().trim()) return send(to)
    go(row())
  }
  const page = (by: 1 | -1) => () => whole?.scrollBy({ x: 0, y: by * Math.max(1, whole.height - 2) })
  Keymap.createLayer(() => ({
    mode: "modal",
    priority: 3,
    commands: [
      command("up", "Row before", vertical(-1)),
      command("down", "Next row", vertical(1)),
      command("left", "Part before", horizontal(-1)),
      command("right", "Next part", horizontal(1)),
      command("tab", "Next label", nextLabel(1)),
      command("shift+tab", "Label before", nextLabel(-1)),
      command("return", "Send what you wrote, or go to it", enter),
      command("shift+return", "New line", () => (typing() ? textarea?.insertText("\n") : undefined)),
      command("ctrl+d", "Dismiss the question", dismiss),
      command("ctrl+z", "Bring the question back", () => {
        if ((typing() && written()) || (closed() === undefined && dismissed.length === 0)) return false
        bringBack()
      }),
      command("ctrl+f", "Search", startSearch),
      command("pagedown", "Scroll the text down", page(1)),
      command("pageup", "Scroll the text up", page(-1)),
      command("escape", "Leave the search, or close", () => {
        if (searching() || words()) return leaveSearch()
        dialog.clear()
      }),
    ],
  }))
  const keys = (): Key[] => [
    ...(writable() && draft().trim() && !searching()
      ? [{ keys: ["Enter"], words: "send", run: enter }]
      : goes()
        ? [{ keys: ["Enter"], words: goes()!, run: () => go(row()) }]
        : []),
    ...(dismissable() ? [{ keys: ["Ctrl+D"], words: "dismiss", run: dismiss }] : []),
    ...((closed() !== undefined || dismissed.length > 0) && !draft()
      ? [{ keys: ["Ctrl+Z"], words: "bring back", run: bringBack }]
      : []),
    { keys: ["↑", "↓"], words: "move" },
    ...(draft() || searching() ? [] : [{ keys: ["←", "→"], words: "part", run: () => void horizontal(1)() }]),
    ...(part() === "replies" && !search() ? [{ keys: ["Tab"], words: "label", run: nextLabel(1) }] : []),
    ...(searching() && search() && writable() ? [{ keys: ["Tab"], words: "write", run: nextLabel(1) }] : []),
    { keys: ["PgDn"], words: "read on", run: page(1) },
    { keys: ["Ctrl+F"], words: "search", run: startSearch },
    {
      keys: ["Esc"],
      words: words() || searching() ? "leave the search" : "close",
      run: () => (words() || searching() ? leaveSearch() : dialog.clear()),
    },
  ]

  const colour = (of: ReplyHeader.Label) => REPLY_COLOURS[mode()][of]
  const empty = () => {
    if (search()) return looking() ? "Searching…" : "Nothing found"
    const shown = list()
    if (shown.failed()) return "Couldn't be read"
    if (!shown.items()) return "Reading…"
    // The open ones stand on top.
    if (label() === "question" && projectReplies() && top().length > 0) return "None answered or dismissed yet"
    return label() ? `No replies with ${ReplyHeader.LABELS[label()!]}` : PARTS.find((one) => one.id === part())!.empty
  }

  function Row(rowProps: { one: Written; index: number }) {
    const one = () => rowProps.one
    const lit = () => at() === rowProps.index
    const calm = () => one().question?.read !== undefined
    const age = () => ageOf(one().at, now())
    // A row's sign: that a question waits unread, or a reply's label.
    const sign = () => (one().question ? 2 : one().part === "reply" ? WIDEST + 1 : 0)
    const room = () => listWidth() - 2
    const mark = () => {
      const past = one().asked
      const state = past && STATES[past.state]
      return state ?? (search() ? PART_OF[one().part] : one().question?.review ? "Review" : undefined)
    }
    return (
      <box
        height={2}
        flexShrink={0}
        paddingLeft={1}
        paddingRight={1}
        backgroundColor={lit() ? theme.background.raised.high : undefined}
        onMouseUp={() => moveTo(rowProps.index)}
      >
        <box flexDirection="row" height={1}>
          <text wrapMode="none" flexGrow={1} selectable={false}>
            <Show when={one().question}>
              <span style={{ fg: colour("question"), attributes: TextAttributes.BOLD }}>{calm() ? "  " : "● "}</span>
            </Show>
            <Show when={one().part === "reply"}>
              <span
                style={{ fg: one().label ? colour(one().label!) : theme.text.muted, attributes: TextAttributes.BOLD }}
              >
                {(one().label ? ReplyHeader.LABELS[one().label!] : "").padEnd(WIDEST + 1)}
              </span>
            </Show>
            <span
              style={{
                fg: calm() && !lit() ? theme.text.muted : theme.text.base,
                attributes: calm() ? undefined : TextAttributes.BOLD,
              }}
            >
              {cut(named(props.sessionID, one().name), room() - sign() - age().length - 1)}
            </span>
          </text>
          <text wrapMode="none" flexShrink={0} selectable={false} fg={theme.text.muted}>
            {age()}
          </text>
        </box>
        <text height={1} wrapMode="none" selectable={false} fg={theme.text.muted}>
          {"".padEnd(sign())}
          <Show when={mark()}>
            {(name) => (
              <span
                style={{
                  fg: one().question?.review && !search() ? colour("look") : theme.text.base,
                  attributes: TextAttributes.BOLD,
                }}
              >
                {`${name()}  `}
              </span>
            )}
          </Show>
          {cut(named(props.sessionID, one().more), room() - sign() - (mark() ? mark()!.length + 2 : 0))}
        </text>
      </box>
    )
  }

  const Rows = (list: {
    rows: readonly Written[]
    from: number
    first: number
    places: number
    of: "top" | "below"
  }) => (
    <box
      height={list.places * 2}
      flexShrink={0}
      onMouseScroll={(event) => {
        const by = event.scroll?.direction === "up" ? -1 : event.scroll?.direction === "down" ? 1 : 0
        if (by) scroll(list.of, by)
      }}
    >
      <For each={list.rows.slice(list.first, list.first + list.places)}>
        {(one, index) => <Row one={one} index={list.from + list.first + index()} />}
      </For>
    </box>
  )
  const Tab = (tab: { lit: boolean; onClick: () => void; fg?: ReturnType<typeof colour>; children: JSX.Element }) => (
    <text
      wrapMode="none"
      flexShrink={0}
      selectable={false}
      fg={tab.lit ? theme.text.base : (tab.fg ?? theme.text.muted)}
      bg={tab.lit ? theme.background.raised.high : undefined}
      attributes={tab.lit ? TextAttributes.BOLD : undefined}
      onMouseUp={tab.onClick}
    >
      {tab.children}
    </text>
  )

  return (
    <box width={dimensions().width - 2} height={height()} paddingLeft={1} paddingRight={1}>
      <box flexDirection="row" height={1} flexShrink={0} gap={1}>
        <For each={PARTS}>
          {(one) => (
            <Tab lit={part() === one.id && !search()} onClick={() => (leaveSearch(), show(one.id))}>
              {` ${one.name} `}
            </Tab>
          )}
        </For>
        <box flexGrow={1} />
        <Show
          when={searching() || words()}
          fallback={
            <text fg={theme.text.muted} wrapMode="none" selectable={false} onMouseUp={startSearch}>
              Search
            </text>
          }
        >
          <box width={Math.min(40, Math.floor(width() / 3))} height={1} onMouseUp={startSearch}>
            <input
              ref={(value: InputRenderable) => (input = value)}
              focused={searching()}
              placeholder="Search all three"
              backgroundColor={theme.background.raised.high}
              focusedBackgroundColor={theme.background.raised.high}
              textColor={theme.text.formfield.base}
              focusedTextColor={theme.text.formfield.base}
              cursorColor={theme.text.base}
              onInput={(value: string) => {
                setWords(value)
                setHeld({ at: 0 })
              }}
            />
          </box>
        </Show>
        <text fg={theme.text.muted} wrapMode="none" selectable={false} onMouseUp={() => dialog.clear()}>
          {" ✕ "}
        </text>
      </box>
      <box height={1} flexShrink={0} />
      <box flexDirection={beside() ? "row" : "column"} height={body()} flexShrink={0}>
        <box width={listWidth()} height={listHeight()} flexShrink={0}>
          <Show when={part() === "replies" && !search() && questions.note()}>
            {(note) => (
              <text fg={theme.text.muted} wrapMode="none">
                {` Questions ${note()}`}
              </text>
            )}
          </Show>
          <Show when={top().length > 0}>
            <text
              height={1}
              wrapMode="none"
              selectable={false}
              fg={colour("question")}
              attributes={TextAttributes.BOLD}
            >
              {` ${top().length === 1 ? "1 question waits" : `${top().length} questions wait`} for you`}
            </text>
            <Rows rows={top()} from={0} first={topFirst()} places={topPlaces()} of="top" />
            <box height={1} flexShrink={0} />
          </Show>
          <box flexDirection="row" height={1} flexShrink={0}>
            <Show
              when={part() === "replies" && !search()}
              fallback={
                <text fg={theme.text.muted} wrapMode="none">
                  {search()
                    ? ` ${below().length} found${missed().length > 0 ? `, without ${missed().join(", ")}` : ""}`
                    : ""}
                </text>
              }
            >
              <Tab lit={label() === undefined} onClick={() => only(undefined)}>
                {" This chat "}
              </Tab>
              <For each={LABELS}>
                {(one) => (
                  <Tab lit={label() === one} fg={colour(one)} onClick={() => only(label() === one ? undefined : one)}>
                    {` ${ReplyHeader.LABELS[one]} `}
                  </Tab>
                )}
              </For>
            </Show>
          </box>
          <Show
            when={below().length > 0}
            fallback={
              <text fg={theme.text.muted} wrapMode="none">
                {` ${empty()}`}
              </text>
            }
          >
            <Rows rows={below()} from={top().length} first={belowFirst()} places={belowPlaces()} of="below" />
          </Show>
        </box>
        <Show
          when={beside()}
          fallback={<box height={1} flexShrink={0} border={["top"]} borderColor={theme.border.base} />}
        >
          <box width={3} height={body()} flexShrink={0} paddingLeft={1}>
            <box height={body()} border={["left"]} borderColor={theme.border.base} />
          </box>
        </Show>
        <box width={textWidth()} height={textHeight()} flexShrink={0}>
          <Show when={row()} keyed={false}>
            <Whole one={row()!} />
          </Show>
        </box>
      </box>
      <box height={1} flexShrink={0} />
      <KeysLine width={width()} keys={keys()} said={said()} />
    </box>
  )

  function Whole(shown: { one: Written }) {
    const one = () => shown.one
    const links = useSessionLinks()
    const place = () => [one().question ? one().more : one().by, ago(one().at, now())].filter(Boolean).join(" · ")
    createEffect(on(key, () => whole?.scrollTo(0), { defer: true }))
    return (
      <>
        <box
          flexDirection="row"
          height={1}
          flexShrink={0}
          gap={2}
          paddingLeft={one().label ? 1 : 0}
          backgroundColor={one().label ? colour(one().label!) : undefined}
        >
          <Show when={one().label}>
            {(of) => (
              <text fg={replyInk(colour(of()))} attributes={TextAttributes.BOLD} wrapMode="none" flexShrink={0}>
                {`${ReplyHeader.SYMBOLS[of()]}  ${ReplyHeader.LABELS[of()].toUpperCase()}${one().question?.review ? " IN A REVIEW" : ""}`}
              </text>
            )}
          </Show>
          <text fg={one().label ? replyInk(colour(one().label!)) : theme.text.muted} wrapMode="none">
            {cut(place(), textWidth() - 30)}
          </text>
        </box>
        <box height={1} flexShrink={0} />
        <scrollbox
          ref={(value: ScrollBoxRenderable) => (whole = value)}
          flexGrow={1}
          scrollbarOptions={{ visible: false }}
        >
          <ReplyMarkdown
            directory={one().sessionID ? data.session.get(one().sessionID!)?.location.directory : undefined}
            ref={links}
            syntaxStyle={currentSyntax()}
            content={one().text}
            conceal
            tableOptions={{ style: "grid", cellPaddingX: 1, borderColor: theme.border.base }}
            fg={theme.markdown.text}
          />
        </scrollbox>
        <Show when={writable() && draftOf(writable()!)} keyed>
          {(id) => <Field id={id} />}
        </Show>
        <Show when={(one().question ? !one().question!.review : one().part === "reply") && !one().sessionID}>
          <text fg={theme.text.muted} flexShrink={0}>
            {`Its chat isn't known here, so ${one().question ? "it can't be answered" : "you can't write to it"} from this screen.`}
          </text>
        </Show>
      </>
    )
  }

  /** The field under one row, with what he typed there before, ready for the next key as it appears. */
  function Field(field: { id: string }) {
    // Read once: as a value of the element below it would be filled in again whenever another of them changes.
    const before = drafts.get(field.id) ?? ""
    const answering = () => answers(writable()) !== undefined
    let own: TextareaRenderable | undefined
    const keep = () => {
      if (!own || own.isDestroyed) return
      const text = own.plainText
      if (text) drafts.set(field.id, text)
      else drafts.delete(field.id)
      setDraft(text)
      setWriting((was) => (text ? (was ?? writable()) : undefined))
    }
    onMount(() => {
      own?.gotoBufferEnd()
      keep()
    })
    // His last keys may not have been told yet, and what is told from here on is the next field's business.
    onCleanup(() => {
      keep()
      own?.blur()
      if (textarea === own) textarea = undefined
      own = undefined
      setDraft("")
      setWriting(undefined)
    })
    return (
      <box
        height={FIELD + 2}
        flexShrink={0}
        border
        borderColor={!typing() ? theme.border.base : answering() ? colour("question") : theme.text.muted}
        title={writable() && cut(` Your ${answering() ? "answer" : "message"} to ${chatOf(writable()!)} `, textWidth() - 4)}
        onMouseUp={() => setSearching(false)}
      >
        <textarea
          ref={(value: TextareaRenderable) => (textarea = own = value)}
          height={FIELD}
          wrapMode="word"
          initialValue={before}
          focused={!searching()}
          placeholder={
            answering()
              ? "Type your answer, Enter sends it"
              : `Write about this ${writable()?.part === "decision" ? "decision" : "reply"}, Enter sends it`
          }
          textColor={theme.text.formfield.base}
          focusedTextColor={theme.text.formfield.base}
          cursorColor={theme.text.base}
          onContentChange={keep}
        />
      </box>
    )
  }
}
