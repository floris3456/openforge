/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { SyntaxStyle } from "@opentui/core"
import { testRender, useRenderer } from "@opentui/solid"
import { onCleanup } from "solid-js"
import { plainMadeUpLinks } from "../../src/ui/made-up-link"
import { waitForHighlightedFrame } from "../fixture/frame"

// Put together from parts: a whole one in this file would be read, and perhaps changed, by the server on its way.
const made = "\u2039" + "url:example.com/f7d4htd" + "\u203a"

async function drawn(content: string, conceal: boolean) {
  function Reply() {
    const renderer = useRenderer()
    const syntaxStyle = SyntaxStyle.fromStyles(
      { default: { fg: "#ffffff" }, "markup.link.label": { fg: "#00ff00", underline: true } },
      renderer.nativeScene,
    )
    onCleanup(() => syntaxStyle.destroy())
    return <markdown ref={plainMadeUpLinks} syntaxStyle={syntaxStyle} content={content} conceal={conceal} />
  }
  const app = await testRender(() => <Reply />, { width: 100, height: 12 })
  await waitForHighlightedFrame(app, (frame) => frame.includes("ready"))
  const rows = app.captureCharFrame().split("\n")
  const linkAt = (words: string) => {
    const y = rows.findIndex((row) => row.includes(words))
    return app.renderer.getLinkAt(rows[y]!.indexOf(words) + 1, y)
  }
  return {
    app,
    text: rows
      .map((row) => row.trimEnd())
      .join("\n")
      .trim(),
    linkAt,
  }
}

test("a link whose address the model made up is drawn as its words, and no click finds a link there", async () => {
  const { app, text, linkAt } = await drawn(
    `It is ready: [open them here](${made}), items 11 to 27. See [the docs](https://example.com/docs).`,
    true,
  )
  try {
    expect(text).toContain("It is ready: open them here, items 11 to 27.")
    expect(text).not.toContain("url:")
    expect(linkAt("them here")).toBeNull()
    expect(linkAt("the docs")).toBe("https://example.com/docs")
    const spans = app.captureSpans().lines.flatMap((line) => line.spans)
    expect(spans.find((span) => span.text.includes("open them here"))?.text).toContain("It is ready: open them here,")
  } finally {
    app.renderer.destroy()
  }
})

test("in raw Markdown it stays as written, and is no link either", async () => {
  const { app, text, linkAt } = await drawn(`It is ready: [open them here](${made}).`, false)
  try {
    expect(text).toContain(`[open them here](${made})`)
    expect(linkAt("them here")).toBeNull()
    expect(linkAt("url:example")).toBeNull()
  } finally {
    app.renderer.destroy()
  }
})

test("in a table's cell and as a bare form it is no link, and in code it stays", async () => {
  const { app, text, linkAt } = await drawn(
    `| ready |\n| --- |\n| [cell words](${made}) |\n\nBare ${made} here.\n\n\`[quoted](${made})\``,
    true,
  )
  try {
    expect(text).toContain("cell words")
    expect(text).not.toContain("cell words (")
    expect(linkAt("cell words")).toBeNull()
    expect(linkAt("Bare")).toBeNull()
    expect(linkAt("url:example.com/f7d4htd")).toBeNull()
    expect(text).toContain(`[quoted](${made})`)
  } finally {
    app.renderer.destroy()
  }
})
