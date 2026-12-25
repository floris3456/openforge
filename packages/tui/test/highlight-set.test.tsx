/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { MouseButton, type KeyEvent } from "@opentui/core"
import { testRender, useRenderer } from "@opentui/solid"
import { onCleanup } from "solid-js"
import { createHighlightSet } from "../src/util/highlight-set"
import { copyOnSelectRelease, selectionsOf } from "../src/util/selection"

const BACKGROUND = [16, 32, 48, 255]
const TEXT = [224, 224, 224, 255]

/** Two lines of text under a root that wires the highlights as the app does; `desktop` is the clipboard's earlier text. */
async function view(
  options: { desktop?: string; texts?: string[]; height?: number; mode?: "select" | "primary" | "both" } = {},
) {
  const texts = options.texts ?? ["alpha beta gamma delta", "one two three four"]
  const clipboard: string[] = []
  const inserted: string[] = []
  const notices: string[] = []
  const toast = {
    show: (notice: { message: string }) => notices.push(notice.message),
    error: (error: unknown) => {
      throw error
    },
  }
  function Root() {
    const renderer = useRenderer()
    const highlights = createHighlightSet({
      renderer,
      toast,
      clipboard: {
        read: async () => undefined,
        write: async (text, selections = ["clipboard"]) =>
          void clipboard.push(
            `write ${text}${selections.includes("primary") ? ` to ${selections.join(" and ")}` : ""}`,
          ),
        clear: async () => void clipboard.push("clear"),
        text: async () => options.desktop,
      },
      enabled: () => options.mode !== "primary",
      selections: () => selectionsOf(options.mode ?? "select"),
      composer: () => ({ insert: (text) => inserted.push(text) > 0 }),
    })
    const key = (event: KeyEvent) => highlights.key(event)
    renderer.keyInput.on("keypress", key)
    onCleanup(() => {
      renderer.keyInput.off("keypress", key)
      highlights.dispose()
    })
    return (
      <box
        flexDirection="column"
        backgroundColor="#102030"
        onMouseDown={(event) => highlights.down(event)}
        onMouseDrag={(event) => highlights.drag(event)}
        onMouseUp={(event) => {
          if (highlights.up(event)) return
          copyOnSelectRelease(event, renderer, toast, highlights.clipboard, options.mode)
        }}
      >
        {texts.map((text) => (
          <text fg="#e0e0e0">{text}</text>
        ))}
      </box>
    )
  }
  const app = await testRender(() => <Root />, { width: 30, height: options.height ?? 2, kittyKeyboard: true })
  await app.renderOnce()
  const settle = async () => {
    for (let pass = 0; pass < 5; pass++) {
      await Bun.sleep(1)
      await app.renderOnce()
    }
  }
  return {
    app,
    clipboard,
    inserted,
    notices,
    settle,
    /** The highlighted text on each line, as the screen shows it. */
    highlighted() {
      return app.captureSpans().lines.map((line) =>
        line.spans
          .filter((span) => span.bg.toInts().join() === TEXT.join())
          .map((span) => span.text)
          .join("|"),
      )
    },
    /** No cell shows opentui's own selection or a highlight but the expected ones. */
    plain(row: number) {
      return app
        .captureSpans()
        .lines[row]!.spans.every((span) => span.bg.toInts().join() === BACKGROUND.join() || span.text.trim() === "")
    },
    async ctrlClick(x: number, y: number) {
      await app.mockMouse.click(x, y, MouseButton.LEFT, { modifiers: { ctrl: true } })
      await settle()
    },
    async drag(x1: number, y1: number, x2: number, y2: number, modifiers: { alt?: boolean; shift?: boolean } = {}) {
      await app.mockMouse.drag(x1, y1, x2, y2, MouseButton.LEFT, { modifiers })
      await settle()
    },
    async click(x: number, y: number) {
      await app.mockMouse.click(x, y)
      await settle()
    },
    async shiftClick(x: number, y: number) {
      await app.mockMouse.click(x, y, MouseButton.LEFT, { modifiers: { shift: true } })
      await settle()
    },
    [Symbol.dispose]() {
      app.renderer.destroy()
    },
  }
}

// Row 0: "alpha beta gamma delta": alpha 0-4, beta 6-9, gamma 11-15, delta 17-21.
// Row 1: "one two three four": one 0-2, two 4-6, three 8-12, four 14-17.

test("Ctrl+click adds a word to a plain selection and removes it again, keeping the others", async () => {
  using screen = await view()
  await screen.drag(6, 0, 9, 0)
  expect(screen.clipboard).toEqual(["write beta"])
  // The first Ctrl+click after a plain selection: opentui stretches that selection to the press first.
  await screen.ctrlClick(18, 0)
  expect(screen.highlighted()[0]).toBe("beta| delta")
  expect(screen.clipboard).toEqual(["write beta", "write beta delta"])
  await screen.ctrlClick(2, 1)
  expect(screen.highlighted()).toEqual(["beta| delta", "one "])
  expect(screen.clipboard.at(-1)).toBe("write beta delta\none ")
  await screen.ctrlClick(19, 0)
  expect(screen.highlighted()).toEqual(["beta", "one "])
  expect(screen.clipboard.at(-1)).toBe("write beta one ")
  expect(screen.notices.filter((notice) => notice === "Copied to clipboard")).toHaveLength(4)
})

test("a Ctrl press shows no stretched selection before its release", async () => {
  using screen = await view()
  await screen.click(2, 0)
  await screen.app.mockMouse.pressDown(12, 1, MouseButton.LEFT, { modifiers: { ctrl: true } })
  await screen.settle()
  // opentui stretched the plain click's empty selection from "alpha" to "three"; none of it shows.
  expect(screen.plain(0)).toBeTrue()
  await screen.app.mockMouse.release(12, 1, MouseButton.LEFT, { modifiers: { ctrl: true } })
  await screen.settle()
  expect(screen.highlighted()).toEqual(["", "three "])
  expect(screen.clipboard).toEqual(["write three "])
})

test("Alt+drag and Shift+drag add a range; started on a highlight they remove it along the drag", async () => {
  using screen = await view()
  await screen.drag(0, 0, 4, 0)
  await screen.drag(11, 0, 15, 0, { alt: true })
  expect(screen.highlighted()[0]).toBe("alpha|gamma")
  expect(screen.clipboard.at(-1)).toBe("write alpha gamma")
  await screen.drag(4, 1, 12, 1, { shift: true })
  expect(screen.highlighted()).toEqual(["alpha|gamma", "two three"])
  expect(screen.clipboard.at(-1)).toBe("write alpha gamma two three")
  // Started on "two", the drag takes the highlight off "two thr" and leaves "ee".
  await screen.drag(4, 1, 10, 1, { alt: true })
  expect(screen.highlighted()).toEqual(["alpha|gamma", "ee"])
  expect(screen.clipboard.at(-1)).toBe("write alpha gamma ee")
})

test("Shift+click extends the last highlight to the clicked spot, keeping the others", async () => {
  using screen = await view()
  await screen.ctrlClick(1, 0)
  // "three " is the last highlight; it began at its "t".
  await screen.ctrlClick(9, 1)
  await screen.shiftClick(17, 1)
  expect(screen.highlighted()).toEqual(["alpha ", "three four"])
  expect(screen.clipboard.at(-1)).toBe("write alpha three four")
  // Back inside it: it shrinks to the click, and the click puts nothing into the composer.
  await screen.shiftClick(10, 1)
  expect(screen.highlighted()).toEqual(["alpha ", "thr"])
  expect(screen.clipboard.at(-1)).toBe("write alpha thr")
  // Before where it began: it reaches back from there, through its first character.
  await screen.shiftClick(4, 1)
  expect(screen.highlighted()).toEqual(["alpha ", "two t"])
  expect(screen.clipboard.at(-1)).toBe("write alpha two t")
  expect(screen.inserted).toEqual([])
})

test("Shift+click extends a plain selection from where it was pressed, into the next text", async () => {
  using screen = await view()
  await screen.drag(6, 0, 9, 0)
  await screen.shiftClick(15, 0)
  expect(screen.highlighted()[0]).toBe("beta gamma")
  expect(screen.clipboard.at(-1)).toBe("write beta gamma")
  await screen.shiftClick(2, 1)
  expect(screen.highlighted()).toEqual(["beta gamma delta", "one"])
  expect(screen.clipboard.at(-1)).toBe("write beta gamma delta\none")
})

test("with no highlight, a Shift+click does nothing", async () => {
  using screen = await view()
  await screen.shiftClick(7, 0)
  expect(screen.highlighted()).toEqual(["", ""])
  expect(screen.clipboard).toEqual([])
  expect(screen.inserted).toEqual([])
})

test("a plain click clears every highlight and a plain drag replaces them", async () => {
  using screen = await view()
  await screen.ctrlClick(7, 0)
  await screen.ctrlClick(5, 1)
  expect(screen.highlighted()).toEqual(["beta ", "two "])
  await screen.click(20, 1)
  expect(screen.highlighted()).toEqual(["", ""])
  await screen.ctrlClick(1, 0)
  await screen.drag(11, 0, 15, 0)
  expect(screen.highlighted()[0]).toBe("gamma")
  expect(screen.clipboard).toEqual(["write beta ", "write beta two ", "write alpha ", "write gamma"])
  expect(screen.inserted).toEqual([])
})

test("a click on any highlight puts them all into the composer and gives the clipboard back", async () => {
  using screen = await view({ desktop: "from the desktop" })
  await screen.ctrlClick(1, 0)
  await screen.ctrlClick(12, 0)
  await screen.ctrlClick(16, 1)
  expect(screen.clipboard.at(-1)).toBe("write alpha gamma four")
  await screen.click(13, 0)
  expect(screen.inserted).toEqual(["alpha gamma four"])
  expect(screen.highlighted()).toEqual(["", ""])
  expect(screen.clipboard.at(-1)).toBe("write from the desktop")
  expect(screen.notices.at(-1)).toBe("Clipboard restored")
})

test("a copy goes where the setting says: the middle click's selection as well, or that alone", async () => {
  using both = await view({ desktop: "from the desktop", mode: "both" })
  await both.drag(0, 0, 4, 0)
  await both.ctrlClick(12, 0)
  expect(both.clipboard).toHaveLength(2)
  for (const write of both.clipboard) expect(write).toEndWith(" to clipboard and primary")
  await both.click(13, 0)
  expect(both.clipboard.at(-1)).toBe("write from the desktop")

  using primary = await view({ mode: "primary" })
  await primary.drag(0, 0, 4, 0)
  expect(primary.clipboard).toHaveLength(1)
  expect(primary.clipboard[0]).toEndWith(" to primary")
})

test("removing the last highlight gives the clipboard back; Esc clears them", async () => {
  using screen = await view()
  await screen.ctrlClick(7, 0)
  await screen.ctrlClick(8, 0)
  expect(screen.clipboard).toEqual(["write beta ", "clear"])
  expect(screen.notices.at(-1)).toBe("Clipboard cleared")
  await screen.ctrlClick(12, 0)
  expect(screen.highlighted()[0]).toBe("gamma ")
  screen.app.mockInput.pressEscape()
  await screen.settle()
  expect(screen.highlighted()).toEqual(["", ""])
})

test("a word on a wrapped line is found where it is drawn, and joins the word before the wrap", async () => {
  // "first second third fourth fifth sixth" wraps after "fourth ": "fifth" starts row 2.
  using screen = await view({ texts: ["alpha beta", "first second third fourth fifth sixth"], height: 3 })
  await screen.ctrlClick(2, 2)
  expect(screen.highlighted()).toEqual(["", "", "fifth "])
  expect(screen.clipboard).toEqual(["write fifth "])
  await screen.ctrlClick(21, 1)
  expect(screen.highlighted()[1]).toStartWith("fourth")
  expect(screen.clipboard.at(-1)).toBe("write fourth fifth ")
})
