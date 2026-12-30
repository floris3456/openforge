import {
  TextAttributes,
  TextRenderable,
  type MarkdownInlineHook,
  type MarkdownInlineSpan,
  type MarkdownRenderable,
} from "@opentui/core"
import { createEffect, createMemo, on, untrack } from "solid-js"
import { useOpenInBrowser } from "../browser-elsewhere"
import { useConfig } from "../config"
import { useData } from "../context/data"
import { useRoute } from "../context/route"
import { useTextLinks, type TextLink } from "../review/links"
import { holdHeight } from "../review/names"
import { openReview } from "../review/open"
import { useReview } from "../review/store"
import { useDialog } from "../ui/dialog"
import { useNames } from "./context"
import { placed, shownOf } from "./shown"
import type { Place } from "./store"

// openforge: whatever an agent or the person wrote for something CLIProxyPacer knows (an id, a reference, an address of
// its dashboard) shows by its kind and name, and a click opens it where the setting `links.open` says. The text stays as
// written, on screen too until CPP has answered and where it names nothing. While CPP doesn't read names, the links of
// `review/links.ts` stand.

const TARGET = "name:"
const targetOf = (place: Place) => `${TARGET}${JSON.stringify(place)}`
const placeOf = (target: string | undefined): Place | undefined =>
  target?.startsWith(TARGET) ? JSON.parse(target.slice(TARGET.length)) : undefined

/** The kinds the review screen shows: a task's or step's review, on the round and item named. */
const REVIEWED = ["review", "task", "step"]

/** Opens a place where the setting says: in openforge, and in the browser what openforge has no screen for. */
function useOpen() {
  const review = useReview()
  const route = useRoute()
  const dialog = useDialog()
  const data = useData()
  const config = useConfig()
  const openInBrowser = useOpenInBrowser()
  const chat = () => (route.data.type === "session" ? route.data.sessionID : undefined)

  const here = async (place: Place) => {
    const sessionID = chat()
    if (REVIEWED.includes(place.kind) && place.id && sessionID && review?.on()) {
      openReview(dialog, { sessionID, task: place.id, round: place.round, item: place.item, linked: true })
      return true
    }
    if (place.kind !== "chat" || !place.chat) return false
    if (!data.session.get(place.chat)) await data.session.sync(place.chat).catch(() => undefined)
    if (!data.session.get(place.chat)) return false
    if (dialog.stack.length > 0) dialog.clear()
    route.navigate({ type: "session", sessionID: place.chat })
    return true
  }
  return {
    chat,
    open(target: string | undefined) {
      const place = placeOf(target)
      if (!place) return false
      const opened = config.data.links?.open === "browser" ? Promise.resolve(false) : here(place)
      void opened.then((done) => (done || !place.url ? undefined : openInBrowser(place.url)))
      return true
    },
  }
}

/**
 * What a `<markdown>`'s text names, by kind and name: `show` adds them, after the other links, and `open` follows a
 * click's target and says whether it was one. `streaming`: whether the text is still being written, whose last block is
 * read once that ends.
 */
export function useNameLinks(streaming?: () => boolean | undefined) {
  const names = useNames()
  const { chat, open } = useOpen()
  type Shown = {
    /** The blocks drawn before their answer. */
    readonly waiting: Set<string>
    /** The block a reply is still writing, as last drawn. */
    open?: string
  }
  const shown = new Map<MarkdownRenderable, Shown>()
  const each = (draw: (renderable: MarkdownRenderable, held: Shown) => void) =>
    shown.forEach((held, renderable) => {
      if (renderable.isDestroyed) return void shown.delete(renderable)
      draw(renderable, held)
    })
  /** Draws again the blocks whose answer has come since they were drawn. */
  const answer = () => {
    const sessionID = chat()
    if (!names || !sessionID) return
    each((renderable, { waiting }) => {
      const answered = new Set([...waiting].filter((source) => names.held(sessionID, source)))
      answered.forEach((source) => waiting.delete(source))
      const named = [...answered].flatMap((source) =>
        names.held(sessionID, source)!.map((place) => source.slice(place.start, place.end)),
      )
      if (named.length === 0) return
      if (!renderable.streaming)
        renderable.blocks.forEach(({ renderable: block }) => {
          if (block instanceof TextRenderable && named.some((word) => block.plainText.includes(word))) holdHeight(block)
        })
      renderable.rerunInlineHook((source) => answered.has(source))
    })
  }
  /** Asks what a block names that closed without being drawn again. */
  const closed = (held: Shown) => {
    const sessionID = chat()
    if (names?.on() && sessionID && held.open !== undefined) {
      held.waiting.add(held.open)
      // Known from another text: no answer comes that would draw it. After the block being drawn now, if any.
      if (names.places(sessionID, held.open)?.length) queueMicrotask(answer)
    }
    held.open = undefined
  }
  createEffect(
    on(
      () => streaming?.() === true,
      (writing) => !writing && untrack(() => each((_, held) => closed(held))),
      { defer: true },
    ),
  )

  createEffect(
    on(
      () => names?.on(),
      (offered) =>
        each((renderable) => {
          // Every block: what names something has no one start to filter on.
          if (offered) renderable.inlineHookFilter = undefined
          renderable.rerunInlineHook(() => true)
        }),
      { defer: true },
    ),
  )
  createEffect(on(() => names?.version(), answer, { defer: true }))

  const show = (renderable: MarkdownRenderable) => {
    if (!names) return
    const held: Shown = { waiting: new Set() }
    const inner = renderable.inlineHook
    const named: MarkdownInlineHook = (spans, context) => {
      const sessionID = chat()
      if (!sessionID || !names.on()) return spans
      // The block a reply is still writing is read once it is closed: when the next one begins, or the reply ends.
      if (renderable.streaming && renderable.content.trimEnd().endsWith(context.source.trimEnd())) {
        if (held.open !== undefined && !context.source.startsWith(held.open.trimEnd())) closed(held)
        held.open = context.source
        return spans
      }
      // The rest of it came with what follows it.
      if (held.open !== undefined && context.source.startsWith(held.open.trimEnd())) held.open = undefined
      const places = names.places(sessionID, context.source)
      if (places === undefined) held.waiting.add(context.source)
      if (!places?.length) return spans
      const style = context.syntaxStyle.mergeStyles("markup.link.url")
      const hits = placed(spans, context.source, places)
      return spans.flatMap((span, index): MarkdownInlineSpan[] => {
        const found = hits.get(index)
        if (!found) return [span]
        const cuts = [0, ...found.flatMap((hit) => [hit.start, hit.end]), span.text.length]
        return cuts.slice(1).flatMap((end, at) => {
          const text = span.text.slice(cuts[at], end)
          const hit = at % 2 ? found[(at - 1) / 2] : undefined
          if (!hit) return text ? [{ ...span, text }] : []
          const written = context.source.slice(hit.place.start, hit.place.end)
          return [
            {
              ...span,
              // Raw Markdown shows the source.
              text: hit.keep || !context.conceal ? text : shownOf(hit.place, written),
              link: undefined,
              fg: style.fg ?? span.fg,
              attributes: (span.attributes ?? 0) | TextAttributes.UNDERLINE,
              target: targetOf(hit.place),
            },
          ]
        })
      })
    }
    // Untracked: a block drawn in an effect would otherwise draw again by itself as soon as the answer is kept.
    renderable.inlineHook = (spans, context) => {
      const drawn = untrack(() => named(spans, context))
      return inner ? inner(drawn, context) : drawn
    }
    if (untrack(names.on)) renderable.inlineHookFilter = undefined
    shown.set(renderable, held)
  }
  return { show, open }
}

/** What a message of the person's names, which is drawn as plain text; as `useTextLinks` while CPP reads no names. */
export function useTextNames(text: () => string, node: () => TextRenderable | undefined) {
  const names = useNames()
  const { chat, open } = useOpen()
  const reviews = useTextLinks(text, node)
  const links = createMemo((): readonly TextLink[] => {
    const sessionID = chat()
    if (!names?.on() || !sessionID) return reviews.links()
    names.version()
    return untrack(() => names.places(sessionID, text()) ?? []).map((place) => ({
      ...{ start: place.start, end: place.end, target: targetOf(place) },
      shown: shownOf(place, text().slice(place.start, place.end)),
    }))
  })
  return { links, open: (target: string | undefined) => open(target) || reviews.open(target) }
}
