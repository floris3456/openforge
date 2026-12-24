import { TextAttributes, TextRenderable, type MarkdownInlineHook, type MarkdownRenderable } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import { createEffect, createMemo, on, untrack } from "solid-js"
import { useRoute } from "../context/route"
import { useDialog } from "../ui/dialog"
import { plainClick } from "../ui/link"
import { mentions, type Mention } from "./ids"
import { holdHeight, namesOf } from "./names"
import { openReview } from "./open"
import { useReview, type Review } from "./store"

// openforge (the workspace's specs `docs/specs/review-in-openforge.md`, section 2, and
// `docs/specs/links-to-review-items.md`): a task id, or a task and its round, in a chat's text becomes a link to that
// task's review once CLIProxyPacer says the word is a task; until then, and for a word that is none, it stays plain. A
// reference (`review:<project>/<task>/…`) is shown by its names, of any project the person can see. Applied after the
// chat links (`ui/session-link.ts`), whose hook it runs first. While CPP serves reviews the hook runs on every block (a
// task id has no prefix to filter on); without it the Markdown is left exactly as the chat links set it.

const TARGET = "task:"

const targetOf = (to: Mention) => `${TARGET}${to.id}:${to.round ?? ""}:${to.item ?? ""}`

/** A link's target: the task, and the round and item the text named. */
export function taskTarget(target: string | undefined) {
  if (!target?.startsWith(TARGET)) return undefined
  const [id, round, item] = target.slice(TARGET.length).split(":")
  return { id: id!, ...(round ? { round: Number(round) } : {}), ...(item ? { item: Number(item) } : {}) }
}

/** What a mention leads to: undefined while CPP hasn't said, `null` for nothing. */
const found = (review: Review, sessionID: string, mention: Mention) =>
  mention.named ? review.ref(sessionID, mention.id) : review.task(sessionID, mention.id)

const keyOf = (mention: Mention) => `${mention.named ? "ref" : "word"} ${mention.id}`

/** The shown chat, and how a link opens over it. */
function useOpen() {
  const route = useRoute()
  const dialog = useDialog()
  const chat = () => (route.data.type === "session" ? route.data.sessionID : undefined)
  return {
    chat,
    open(target: string | undefined) {
      const to = taskTarget(target)
      const sessionID = chat()
      if (!to || !sessionID) return false
      openReview(dialog, { sessionID, task: to.id, round: to.round, item: to.item, linked: true })
      return true
    },
  }
}

export function useTaskLinks() {
  const review = useReview()
  const renderer = useRenderer()
  const { chat, open } = useOpen()
  const shown = new Set<{
    readonly renderable: MarkdownRenderable
    readonly drawn: Map<string, Drawn>
    readonly filter: readonly string[] | undefined
  }>()

  // CPP's review offered or taken away after the Markdown was drawn: its blocks are read again with or without links.
  createEffect(
    on(
      () => review?.on(),
      (offered) => {
        shown.forEach((one) => {
          if (one.renderable.isDestroyed) return void shown.delete(one)
          one.renderable.inlineHookFilter = offered ? undefined : one.filter
          one.renderable.rerunInlineHook(() => true)
        })
      },
      { defer: true },
    ),
  )

  // A word CPP named a task since it was drawn draws again, in the blocks that hold it alone.
  createEffect(
    on(
      () => review?.version(),
      () => {
        const sessionID = chat()
        if (!review || !sessionID) return
        shown.forEach((one) => {
          if (one.renderable.isDestroyed) return void shown.delete(one)
          const changed = [...one.drawn.values()].filter(
            (held) => !!untrack(() => found(review, sessionID, held.mention)) !== held.linked,
          )
          if (changed.length === 0) return
          const words = changed.map((held) => held.mention.id)
          if (!one.renderable.streaming && changed.some((held) => held.mention.named))
            one.renderable.blocks.forEach(({ renderable: block }) => {
              if (block instanceof TextRenderable && words.some((word) => block.plainText.includes(word)))
                holdHeight(block)
            })
          one.renderable.rerunInlineHook((source) => words.some((word) => source.includes(word)))
        })
      },
      { defer: true },
    ),
  )

  return (renderable: MarkdownRenderable) => {
    if (!review) return
    const links = renderable.inlineHook
    const filter = renderable.inlineHookFilter
    const drawn = new Map<string, Drawn>()
    const names = shownNames()

    // Untracked: a block drawn in an effect would otherwise draw again by itself as soon as CPP's answer is kept, and
    // the pass below, which draws all that changed, would find it done and leave the other blocks as they were.
    const hook: MarkdownInlineHook = (incoming, context) => {
      const spans = links ? links(incoming, context) : incoming
      return untrack(() => linked(spans, context))
    }
    const linked: MarkdownInlineHook = (spans, context) => {
      const sessionID = chat()
      if (!sessionID || !review.on()) return spans
      const style = context.syntaxStyle.mergeStyles("markup.link.url")
      return spans.flatMap((span) => {
        if (span.link || span.target) return [span]
        const text = span.code ? span.text.replace(/^`+\s?|\s?`+$/g, "") : span.text
        const all = mentions(text)
        // A code span links only when it is exactly one, so a command around a task stays copyable.
        const whole = all.length === 1 && all[0]!.end - all[0]!.start === text.length
        if (all.length === 0 || (span.code && !whole)) return [span]
        const link = (mention: Mention, source: string, plain: string) => {
          const task = found(review, sessionID, mention)
          drawn.set(keyOf(mention), { mention, linked: !!task })
          if (!task) {
            if (mention.named && !renderable.streaming) names.raw(source)
            return { ...span, text: plain }
          }
          return {
            ...span,
            // Raw Markdown shows the source.
            text: mention.named && context.conceal ? names.of(task, mention, source) : plain,
            fg: style.fg ?? span.fg,
            attributes: (span.attributes ?? 0) | TextAttributes.UNDERLINE,
            target: targetOf(mention),
          }
        }
        if (span.code) return [link(all[0]!, text, span.text)]
        const cuts = [0, ...all.flatMap((mention) => [mention.start, mention.end]), span.text.length]
        return cuts.slice(1).flatMap((end, index) => {
          const part = span.text.slice(cuts[index], end)
          const mention = index % 2 ? all[(index - 1) / 2]! : undefined
          if (!mention) return part ? [{ ...span, text: part }] : []
          return [link(mention, part, part)]
        })
      })
    }

    renderable.inlineHook = hook
    // Every block, while CPP serves reviews: a task id has no prefix to filter on.
    if (untrack(review.on)) renderable.inlineHookFilter = undefined
    const clicked = renderable.onMouseUp
    renderable.onMouseUp = function (event) {
      if (plainClick(renderer, event) && open(renderable.targetAt(event.x, event.y))) return event.stopPropagation()
      clicked?.call(this, event)
    }

    shown.add({ renderable, drawn, filter })
  }
}

/** A mention as last drawn: whether it was a link, so that one that became one draws again. */
type Drawn = { readonly mention: Mention; readonly linked: boolean }

/** The names one text shows, each kept as first shown; one that stood there as written takes no more room than that. */
function shownNames() {
  const kept = new Map<string, string>()
  const raw = new Set<string>()
  return {
    raw: (source: string) => void raw.add(source),
    of(task: Parameters<typeof namesOf>[0], mention: Mention, source: string) {
      const held = kept.get(source)
      if (held !== undefined) return held
      const names = namesOf(task, mention, source, raw.has(source))
      kept.set(source, names)
      return names
    },
  }
}

/** A part of a plain text that names a review: where it stands, what is shown for it, and its target once it is a link. */
export interface TextLink {
  readonly start: number
  readonly end: number
  readonly shown: string
  readonly target?: string
}

/**
 * The reviews a person's own message names, which is drawn as plain text: task ids, references, and the lines the
 * dashboard's copy key gives. Those lines name everything themselves, so they are drawn as one line from the start and
 * stand as pasted only when they lead nowhere.
 */
export function useTextLinks(text: () => string) {
  const review = useReview()
  const { chat, open } = useOpen()
  const all = createMemo(() => (review?.on() ? mentions(text(), { pasted: true }) : []))
  let names = shownNames()
  createEffect(on(text, () => (names = shownNames()), { defer: true }))
  const links = createMemo((): readonly TextLink[] => {
    const sessionID = chat()
    if (!review || !sessionID || all().length === 0) return []
    review.version()
    return all().flatMap((mention): TextLink[] => {
      const { start, end } = mention
      const source = text().slice(start, end)
      const task = untrack(() => found(review, sessionID, mention))
      const lines = mention.pasted
      if (task)
        return [
          {
            start,
            end,
            shown: mention.named ? names.of(lines ?? task, mention, source) : source,
            target: targetOf(mention),
          },
        ]
      if (task === undefined && lines) return [{ start, end, shown: names.of(lines, mention, source) }]
      if (mention.named) names.raw(source)
      return []
    })
  })
  return { links, open }
}
