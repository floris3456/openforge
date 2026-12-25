// openforge: words of a reply that name a place outside the chat, such as a task or a review, as links. Which words do,
// what each is called and where it leads is the caller's; here they are found in the drawn Markdown and stay as written
// until the caller knows them.

export interface PlaceMention {
  readonly start: number
  readonly end: number
}

export interface PlaceLinks<Mention extends PlaceMention = PlaceMention> {
  /** Everything in a text that may be such a place, in order. */
  find(text: string): readonly Mention[]
  /** What the link says, or undefined while it leads nowhere. Reactive: the Markdown is marked again when it changes. */
  name(mention: Mention, source: string): string | undefined
  open(mention: Mention): void
}

export function markPlaceLinks(root: HTMLElement, links: PlaceLinks) {
  // A link that no longer leads anywhere is its source again.
  root.querySelectorAll<HTMLElement>("[data-place-reference]").forEach((element) => {
    const source = element.dataset.placeReference!
    const mention = links.find(source)[0]
    const name = mention && links.name(mention, source)

    if (!mention || name === undefined) return element.replaceWith(source)

    if (element.textContent !== name) element.replaceWith(placeLink(source, name))
  })

  if (links.find(root.textContent ?? "").length === 0) return

  // As with links to chats: the worker's escaped fallback has no Markdown elements, and its text may be code.
  if (!root.querySelector("p, li, blockquote, td, th, h1, h2, h3, h4, h5, h6")) return

  root.querySelectorAll("code").forEach((code) => {
    if (code.closest("pre, a, button")) return
    const source = code.textContent ?? ""
    const found = links.find(source)
    const mention = found[0]

    // Only code that is exactly one, so that a command around a task can still be copied.
    if (found.length !== 1 || !mention || mention.end - mention.start !== source.length) return
    const name = links.name(mention, source)

    if (name !== undefined) code.replaceWith(placeLink(source, name))
  })

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const nodes: Text[] = []

  while (walker.nextNode()) {
    // SAFETY: SHOW_TEXT restricts this walk to Text nodes.
    const node = walker.currentNode as Text

    if (!node.parentElement?.closest("a, button, code, pre")) nodes.push(node)
  }

  nodes.forEach((node) => {
    const parts: (string | Node)[] = []
    let start = 0

    links.find(node.data).forEach((mention) => {
      const source = node.data.slice(mention.start, mention.end)
      const name = links.name(mention, source)

      if (name === undefined) return
      parts.push(node.data.slice(start, mention.start), placeLink(source, name))
      start = mention.end
    })

    if (parts.length > 0) node.replaceWith(...parts, node.data.slice(start))
  })
}

/** Its source is all it needs: a block that streams makes its elements anew from their attributes. */
function placeLink(source: string, name: string) {
  const button = document.createElement("button")
  button.type = "button"
  button.className = "markdown-place-link"
  button.dataset.placeReference = source
  button.title = source
  button.textContent = name

  return button
}

export function setupPlaceLinks(root: HTMLElement, links: () => PlaceLinks | undefined) {
  const click = (event: MouseEvent) => {
    if (event.defaultPrevented || !(event.target instanceof Element)) return
    const button = event.target.closest<HTMLElement>("button[data-place-reference]")
    const places = links()

    if (!button || !root.contains(button) || !places) return
    const mention = places.find(button.dataset.placeReference!)[0]

    if (!mention) return
    event.stopPropagation()
    places.open(mention)
  }

  root.addEventListener("click", click)

  return () => root.removeEventListener("click", click)
}
