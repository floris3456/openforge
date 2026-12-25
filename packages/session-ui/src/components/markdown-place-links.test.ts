import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { afterAll, beforeAll, expect, test } from "bun:test"
import { sessionReferenceClipboardText } from "./markdown-session-links"
import { markPlaceLinks, setupPlaceLinks, type PlaceLinks } from "./markdown-place-links"

const names = new Map([
  ["#one", "First place"],
  ["#two", "Second place"],
])

function places(known = names) {
  const opened: string[] = []

  const links: PlaceLinks<{ start: number; end: number; id: string }> = {
    find: (text) =>
      [...text.matchAll(/#[a-z]+/g)].map((match) => ({
        id: match[0],
        start: match.index,
        end: match.index + match[0].length,
      })),
    name: (mention) => known.get(mention.id),
    open: (mention) => void opened.push(mention.id),
  }

  return { links, opened }
}

function draw(html: string, links: PlaceLinks) {
  const root = document.createElement("div")
  root.innerHTML = html
  markPlaceLinks(root, links)

  return root
}

beforeAll(() => GlobalRegistrator.register())

afterAll(() => GlobalRegistrator.unregister())

test("known places in prose and as inline code become links; code, links and unknown ones stay as written", () => {
  const root = draw(
    `<p>See #one, <code>#two</code>, <code>open #two</code>, #nine and <a href="/x">#one</a>.</p><pre><code>#one</code></pre>`,
    places().links,
  )

  expect([...root.querySelectorAll<HTMLElement>("[role=link]")].map((one) => one.dataset.placeReference)).toEqual([
    "#one",
    "#two",
  ])
  expect(root.textContent).toBe("See First place, Second place, open #two, #nine and #one.#one")
})

test("a block that is drawn again keeps its links, takes a new name and gives up a place that is gone", () => {
  const root = draw("<p>See #one and #two.</p>", places().links)
  // As a reply that streams does it: made anew from the marks alone.
  root.innerHTML = root.innerHTML
  markPlaceLinks(root, places(new Map([["#one", "Renamed"]])).links)
  expect(root.textContent).toBe("See Renamed and #two.")
  expect(root.querySelectorAll("[role=link]")).toHaveLength(1)
})

test("copying a link gives what was written, not its name", () => {
  const root = draw("<p>See #one and more.</p>", places().links)
  document.body.append(root)
  const range = document.createRange()
  range.selectNodeContents(root)
  expect(sessionReferenceClipboardText(root, [range])).toBe("See #one and more.")
  root.remove()
})

test("a link runs on in its sentence, which a button never does, and Enter opens it", () => {
  const { links, opened } = places()
  const root = draw("<p>See #one, and more.</p>", links)
  const link = root.querySelector<HTMLElement>("[role=link]")!
  setupPlaceLinks(root, () => links)
  link.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }))
  link.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
  expect(root.querySelector("button")).toBeNull()
  expect(link.tabIndex).toBe(0)
  expect(opened).toEqual(["#one"])
})

test("a tap opens the place and nothing around it", () => {
  const { links, opened } = places()
  const root = draw("<p>See #two.</p>", links)
  const outer = document.createElement("div")
  let reached = 0
  outer.append(root)
  outer.addEventListener("click", () => void reached++)
  const stop = setupPlaceLinks(root, () => links)
  root.querySelector<HTMLElement>("[role=link]")?.click()
  stop()
  root.querySelector<HTMLElement>("[role=link]")?.click()
  expect(opened).toEqual(["#two"])
  expect(reached).toBe(1)
})
