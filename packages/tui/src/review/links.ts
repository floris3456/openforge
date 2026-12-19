import { TextAttributes, type MarkdownInlineHook, type MarkdownRenderable } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import { createEffect, on, untrack } from "solid-js"
import { useRoute } from "../context/route"
import { plainClick } from "../ui/link"
import { taskMentions } from "./ids"
import { openReview } from "./open"
import { useReview } from "./store"
import { useDialog } from "../ui/dialog"

// openforge (the workspace's spec `docs/specs/review-in-openforge.md`, section 2): a task id, or a task and its round,
// in a chat's Markdown becomes a link to that task's review once CLIProxyPacer says the word is a task; until then, and
// for a word that is none, it stays plain. Applied after the chat links (`ui/session-link.ts`), whose hook it runs
// first. While CPP serves reviews the hook runs on every block (a task id has no prefix to filter on); without it the
// Markdown is left exactly as the chat links set it.

const TARGET = "task:"

/** A link's target: the task, and the round the phrase named. */
export function taskTarget(target: string | undefined) {
  if (!target?.startsWith(TARGET)) return undefined
  const [id, round] = target.slice(TARGET.length).split(":")
  return { id: id!, ...(round ? { round: Number(round) } : {}) }
}

export function useTaskLinks() {
  const review = useReview()
  const route = useRoute()
  const renderer = useRenderer()
  const dialog = useDialog()
  const chat = () => (route.data.type === "session" ? route.data.sessionID : undefined)
  const shown = new Set<{
    readonly renderable: MarkdownRenderable
    readonly drawn: Map<string, boolean>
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
          const changed = [...one.drawn].flatMap(([word, linked]) =>
            !!untrack(() => review.task(sessionID, word)) === linked ? [] : [word],
          )
          if (changed.length > 0)
            one.renderable.rerunInlineHook((source) => changed.some((word) => source.includes(word)))
        })
      },
      { defer: true },
    ),
  )

  return (renderable: MarkdownRenderable) => {
    if (!review) return
    const links = renderable.inlineHook
    const filter = renderable.inlineHookFilter
    // Each word as last drawn: whether it was a link, so a word that became one draws again.
    const drawn = new Map<string, boolean>()

    const hook: MarkdownInlineHook = (incoming, context) => {
      const spans = links ? links(incoming, context) : incoming
      const sessionID = chat()
      if (!sessionID || !review.on()) return spans
      const style = context.syntaxStyle.mergeStyles("markup.link.url")
      return spans.flatMap((span) => {
        if (span.link || span.target) return [span]
        const text = span.code ? span.text.replace(/^`+\s?|\s?`+$/g, "") : span.text
        const mentions = taskMentions(text)
        // A code span links only when it is exactly a task id, so a command around one stays copyable.
        if (mentions.length === 0 || (span.code && (mentions.length !== 1 || mentions[0]!.id !== text))) return [span]
        if (span.code) {
          const task = review.task(sessionID, text)
          drawn.set(text, !!task)
          if (!task) return [span]
          return [
            {
              ...span,
              fg: style.fg ?? span.fg,
              attributes: (span.attributes ?? 0) | TextAttributes.UNDERLINE,
              target: `${TARGET}${text}`,
            },
          ]
        }
        const cuts = [0, ...mentions.flatMap((mention) => [mention.start, mention.end]), span.text.length]
        return cuts.slice(1).flatMap((end, index) => {
          const part = span.text.slice(cuts[index], end)
          const mention = index % 2 ? mentions[(index - 1) / 2]! : undefined
          if (!mention) return part ? [{ ...span, text: part }] : []
          const task = review.task(sessionID, mention.id)
          drawn.set(mention.id, !!task)
          if (!task) return [{ ...span, text: part }]
          return [
            {
              ...span,
              text: part,
              fg: style.fg ?? span.fg,
              attributes: (span.attributes ?? 0) | TextAttributes.UNDERLINE,
              target: `${TARGET}${mention.id}${mention.round ? `:${mention.round}` : ""}`,
            },
          ]
        })
      })
    }

    renderable.inlineHook = hook
    // Every block, while CPP serves reviews: a task id has no prefix to filter on.
    if (untrack(review.on)) renderable.inlineHookFilter = undefined
    const clicked = renderable.onMouseUp
    renderable.onMouseUp = function (event) {
      if (plainClick(renderer, event)) {
        const target = taskTarget(renderable.targetAt(event.x, event.y))
        const sessionID = chat()
        if (target && sessionID) {
          event.stopPropagation()
          openReview(dialog, { sessionID, task: target.id, round: target.round })
          return
        }
      }
      clicked?.call(this, event)
    }

    shown.add({ renderable, drawn, filter })
  }
}
