import {
  TextAttributes,
  TextRenderable,
  type MarkdownInlineHook,
  type MarkdownInlineSpan,
  type MarkdownRenderable,
} from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import { createEffect, createMemo, on, untrack } from "solid-js"
import { useRoute } from "../context/route"
import { useDialog } from "../ui/dialog"
import { plainClick } from "../ui/link"
import { mentions, type Mention } from "./ids"
import { fitNames, holdHeight, namesOf, type LateNames } from "./names"
import { openReview } from "./open"
import { useReview, type Review } from "./store"

// openforge (the workspace's specs `docs/specs/review-in-openforge.md`, section 2, and
// `docs/specs/links-to-review-items.md`): a task id, or a task and its round, in a chat's text becomes a link to that
// task's review once CLIProxyPacer says the word is a task; until then, and for a word that is none, it stays plain. A
// reference (`review:<project>/<task>/…`) is shown by its names, of any project the person can see, while the service's
// flag `review_links` is on, and stays as written without it. Applied after the chat links (`ui/session-link.ts`), whose
// hook it runs first. While CPP serves reviews the hook runs on every block (a task id has no prefix to filter on);
// without it the Markdown is left exactly as the chat links set it.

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
  const review = useReview()
  const route = useRoute()
  const dialog = useDialog()
  const chat = () => (route.data.type === "session" ? route.data.sessionID : undefined)
  return {
    chat,
    open(target: string | undefined) {
      const to = taskTarget(target)
      const sessionID = chat()
      if (!to || !sessionID) return false
      openReview(dialog, { sessionID, task: to.id, round: to.round, item: to.item, linked: review?.references() })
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

  // CPP's review offered or taken away after the Markdown was drawn, or references switched on or off: its blocks are
  // read again with or without links.
  createEffect(
    on(
      [() => review?.on(), () => review?.references()],
      ([offered]) => {
        shown.forEach((one) => {
          if (one.renderable.isDestroyed) return void shown.delete(one)
          one.drawn.clear()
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
      const output = spans.flatMap((span): Drawing[] => {
        if (span.link || span.target) return [span]
        const text = span.code ? span.text.replace(/^`+\s?|\s?`+$/g, "") : span.text
        const all = mentions(text, { references: review.references() })
        // A code span links only when it is exactly one, so a command around a task stays copyable.
        const whole = all.length === 1 && all[0]!.end - all[0]!.start === text.length
        if (all.length === 0 || (span.code && !whole)) return [span]
        const link = (mention: Mention, source: string, plain: string): Drawing => {
          const task = found(review, sessionID, mention)
          drawn.set(keyOf(mention), { mention, linked: !!task })
          if (!task) {
            if (mention.named && !renderable.streaming) names.raw(source)
            return { ...span, text: plain }
          }
          // Raw Markdown shows the source.
          const shown = mention.named && context.conceal ? names.of(task, mention, source, context.source) : plain
          return {
            ...span,
            text: plain,
            ...(typeof shown === "string" ? { text: shown } : { late: { ...shown, source } }),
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
      if (!output.some((span) => span.late)) return output
      // The block that shows this text still has it as it was before these names; a table's cell is no text of its own.
      const before = output.map((span) => span.text).join("")
      const block = context.tableCell
        ? undefined
        : renderable.blocks.find(({ renderable: node }) => node instanceof TextRenderable && node.plainText === before)
            ?.renderable
      const shown = fitNames(
        block as TextRenderable | undefined,
        output.map((span) => span.late ?? span.text),
      )
      return output.map(({ late, ...span }, index) => {
        if (late) names.keep(late.source, shown[index]!, context.source)
        return { ...span, text: shown[index]! }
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

/** A span as it is drawn; `late`: its text stands there as written, and these names of it take its place now. */
type Drawing = MarkdownInlineSpan & { readonly late?: LateNames & { readonly source: string } }

/**
 * The names one text shows, each kept as first shown. For one that stood there as written `of` gives the whole names and
 * the cut ones; the caller, who knows the room there is, says with `keep` which it shows. `block` is the part of the
 * text it stands in: another one may have less room.
 */
function shownNames() {
  const kept = new Map<string, string>()
  const raw = new Set<string>()
  const placed = (source: string, block: string) => `${source}\n${block}`
  return {
    raw: (source: string) => void raw.add(source),
    keep: (source: string, names: string, block = "") => void kept.set(placed(source, block), names),
    of(task: Parameters<typeof namesOf>[0], mention: Mention, source: string, block = ""): string | LateNames {
      const held = kept.get(source) ?? kept.get(placed(source, block))
      if (held !== undefined) return held
      const whole = namesOf(task, mention, source)
      if (raw.has(source)) return { whole, cut: namesOf(task, mention, source, true) }
      kept.set(source, whole)
      return whole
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
 * stand as pasted only when they lead nowhere. `node` is the text that shows the message, once it is there.
 */
export function useTextLinks(text: () => string, node: () => TextRenderable | undefined) {
  const review = useReview()
  const { chat, open } = useOpen()
  const all = createMemo(() =>
    review?.on() ? mentions(text(), { pasted: true, references: review.references() }) : [],
  )
  let names = shownNames()
  createEffect(on(text, () => (names = shownNames()), { defer: true }))
  const links = createMemo((): readonly TextLink[] => {
    const sessionID = chat()
    if (!review || !sessionID || all().length === 0) return []
    review.version()
    const named = all().flatMap((mention): (Omit<TextLink, "shown"> & { readonly shown: string | LateNames })[] => {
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
    const cuts = [0, ...named.flatMap((link) => [link.start, link.end]), text().length]
    const shown = fitNames(
      node(),
      cuts.slice(1).map((end, index) => (index % 2 ? named[(index - 1) / 2]!.shown : text().slice(cuts[index], end))),
    )
    return named.map((link, index) => {
      const words = shown[index * 2 + 1]!
      if (typeof link.shown !== "string") names.keep(text().slice(link.start, link.end), words)
      return { ...link, shown: words }
    })
  })
  return { links, open }
}
