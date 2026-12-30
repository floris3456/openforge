import {
  TextAttributes,
  type MarkdownInlineHook,
  type MarkdownInlineSpan,
  type MarkdownRenderable,
} from "@opentui/core"
import { leadsNowhere, MADE_UP_LINK_START } from "@opencode/util/made-up-link"

/**
 * A `<markdown>` ref, applied after what sets the inline hook and before what adds to it: a link whose address the model
 * made up is drawn as its words alone, since it leads nowhere. Raw Markdown keeps its source, and is no link either.
 */
export function plainMadeUpLinks(renderable: MarkdownRenderable) {
  const plain: MarkdownInlineHook = (spans, context) => {
    const { fg } = context.syntaxStyle.mergeStyles("default")
    return spans.flatMap((span, index) => {
      if (context.conceal && addressAround(spans, index)) return []
      if (!span.link || !leadsNowhere(span.link.url)) return [span]
      return [{ ...span, link: undefined, fg, attributes: (span.attributes ?? 0) & ~TextAttributes.UNDERLINE }]
    })
  }
  const previous = renderable.inlineHook
  const filter = renderable.inlineHookFilter
  renderable.inlineHook = previous ? (spans, context) => previous(plain(spans, context), context) : plain
  // An earlier hook without a filter already sees every block.
  renderable.inlineHookFilter = previous && !filter ? undefined : [...(filter ?? []), MADE_UP_LINK_START]
}

/** Whether the span is part of the made-up address behind a link's words: Markdown shows ` (<address>)` there, in four. */
function addressAround(spans: readonly MarkdownInlineSpan[], index: number) {
  return [0, 1, 2, 3].some((place) => {
    const [space, open, address, close] = spans.slice(Math.max(0, index - place), index - place + 4)
    return (
      index >= place &&
      space?.text === " " &&
      open?.text === "(" &&
      close?.text === ")" &&
      address?.link !== undefined &&
      address.text === address.link.url &&
      leadsNowhere(address.link.url)
    )
  })
}
