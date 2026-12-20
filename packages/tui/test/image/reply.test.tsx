/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { diffImageFixture } from "../fixture/diff-image"
import { imageTerminal, renderWithImages, transmitted, until } from "../fixture/image"
import { pictureLocation, pictureParagraph, separatePictures } from "../../src/image/reply"
import { ReplyMarkdown } from "../../src/image/reply-markdown"
import { useTheme, useThemes } from "../../src/context/theme"

// openforge (task hn2qhg4f38ze): a reply's local picture, `![alt](/path.png)`, shows in the TUI as a chat image's line
// that opens the viewer on a click; one that can't be read shows a one-line notice with its path, never a bare alt word.

test("a paragraph of only local pictures is read as those pictures; anything else is not", () => {
  expect(pictureParagraph("![idle](/tmp/openforge/panel.png)")).toEqual([
    { alt: "idle", path: "/tmp/openforge/panel.png" },
  ])
  expect(pictureParagraph("![a](shots/a.png)\n![b](<my shots/b.png>)")).toEqual([
    { alt: "a", path: "shots/a.png" },
    { alt: "b", path: "my shots/b.png" },
  ])
  expect(pictureParagraph("![c](file:///tmp/c%20d.png)")).toEqual([{ alt: "c", path: "/tmp/c d.png" }])
  expect(pictureParagraph("The panel: ![idle](/tmp/p.png)")).toBeUndefined()
  expect(pictureParagraph("![logo](https://example.com/logo.png)")).toBeUndefined()
  expect(pictureParagraph("![x](data:image/png;base64,AAAA)")).toBeUndefined()
})

test("a local picture inside a sentence gets a paragraph of its own; code is left alone", () => {
  expect(separatePictures("Before ![idle](/tmp/p.png) after.")).toBe("Before\n\n![idle](/tmp/p.png)\n\nafter.")
  expect(separatePictures("```\n![idle](/tmp/p.png) x\n```")).toBe("```\n![idle](/tmp/p.png) x\n```")
  expect(separatePictures("Use `![idle](/tmp/p.png)` in text.")).toBe("Use `![idle](/tmp/p.png)` in text.")
  expect(separatePictures("See ![logo](https://example.com/l.png) here.")).toBe(
    "See ![logo](https://example.com/l.png) here.",
  )
  expect(separatePictures("![idle](/tmp/p.png)")).toBe("![idle](/tmp/p.png)")
})

test("a picture is read in its own folder, on the chat's machine; a relative one in the chat's folder", () => {
  expect(pictureLocation("/tmp/openforge/p.png", "/home/bliss/repo")).toEqual({
    directory: "/tmp/openforge",
    path: "p.png",
  })
  expect(pictureLocation("/root/shots/p.png", "devbox:/root/theorysnap")).toEqual({
    directory: "devbox:/root/shots",
    path: "p.png",
  })
  expect(pictureLocation("shots/p.png", "devbox:/root/theorysnap")).toEqual({
    directory: "devbox:/root/theorysnap",
    path: "shots/p.png",
  })
})

const png = new Uint8Array(diffImageFixture)
const REPLY =
  "The panel now:\n\n![idle](/tmp/openforge/panel.png)\n\nAnd the old one:\n\n![add](/tmp/openforge/gone.png)\n\n![old](/tmp/gone-folder/old.png)"

let colors: { link: string; muted: string } | undefined

function Reply(props: { read: (location: { directory: string; path: string }) => Promise<Uint8Array> }) {
  const { currentSyntax: syntax } = useThemes()
  const theme = useTheme()
  colors = {
    link: theme.text.action.secondary.base.toInts().join(","),
    muted: theme.text.muted.toInts().join(","),
  }
  return <ReplyMarkdown content={REPLY} directory="/home/bliss/repo" read={props.read} syntaxStyle={syntax()} />
}

test("a reply's local picture shows as its line and opens on a click; a missing one shows its path, not its alt word", async () => {
  const reads: string[] = []
  const read = async (location: { directory: string; path: string }) => {
    reads.push(`${location.directory}/${location.path}`)
    if (location.path === "panel.png") return png
    // The server answers a picture in a folder that is gone as a missing location.
    if (location.directory === "/tmp/gone-folder")
      throw Object.assign(new Error("Location not found"), { _tag: "LocationNotFoundError" })
    throw Object.assign(new Error("File not found"), { _tag: "FileNotFoundError" })
  }
  const terminal = imageTerminal({ placeholders: true })
  const app = await renderWithImages(() => <Reply read={read} />, terminal.terminal, { width: 100, height: 30 })
  try {
    await until(app, () => app.captureCharFrame().includes("[Image: panel.png, 96×48]"))
    const frame = app.captureCharFrame()
    expect(frame).toContain("Picture not shown: /tmp/openforge/gone.png (not found)")
    expect(frame).toContain("Picture not shown: /tmp/gone-folder/old.png (not found)")
    expect(frame).not.toMatch(/^\s*idle\s*$/m)
    expect(frame).not.toMatch(/^\s*add\s*$/m)
    // A shown picture's line is a link, as a chat image's is; the notice is muted.
    const spans = app.captureSpans().lines.flatMap((line) => line.spans)
    const color = (start: string) =>
      spans
        .find((span) => span.text.startsWith(start))
        ?.fg.toInts()
        .join(",")
    expect(color("[Image: panel.png")).toBe(colors!.link)
    expect(color("Picture not shown")).toBe(colors!.muted)
    expect(reads.sort()).toEqual(["/tmp/gone-folder/old.png", "/tmp/openforge/gone.png", "/tmp/openforge/panel.png"])

    const row = frame.split("\n").findIndex((line) => line.includes("[Image: panel.png"))
    const column = frame.split("\n")[row]!.indexOf("[Image")
    await app.mockMouse.click(column + 2, row)
    await until(app, () => app.captureCharFrame().includes("1 of 1 · 96×48"))
    // Inside tmux with a terminal that shows them, the viewer draws the picture with Kitty graphics: its 96×48 pixels as they are, padded to whole cells (99×60).
    await until(app, () => transmitted(terminal.sent).length === 1)
    expect(transmitted(terminal.sent)[0]!.keys).toMatchObject({ s: "99", v: "60" })
  } finally {
    app.renderer.destroy()
  }
})

test("raw Markdown keeps a picture as written and reads nothing", async () => {
  const reads: string[] = []
  const read = async (location: { directory: string; path: string }) => {
    reads.push(location.path)
    return png
  }
  function Raw() {
    const { currentSyntax: syntax } = useThemes()
    return (
      <ReplyMarkdown content={REPLY} directory="/home/bliss/repo" read={read} syntaxStyle={syntax()} conceal={false} />
    )
  }
  const terminal = imageTerminal({ placeholders: true })
  const app = await renderWithImages(() => <Raw />, terminal.terminal, { width: 100, height: 30 })
  try {
    await until(app, () => app.captureCharFrame().includes("![idle](/tmp/openforge/panel.png)"))
    expect(app.captureCharFrame()).not.toContain("[Image:")
    expect(reads).toEqual([])
  } finally {
    app.renderer.destroy()
  }
})
