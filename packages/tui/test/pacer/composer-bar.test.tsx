/** @jsxImportSource @opentui/solid */
import { describe, expect, test } from "bun:test"
import { Composer } from "../../src/routes/session/composer"
import { composerBar } from "../../src/routes/session/composer/bar"
import { recordFrames, type RecordedFrame } from "../fixture/frames"
import { until } from "../fixture/wait"
import { CHAT, chat, pacerFake, renderPacer, status } from "./fixture"

// The composer's tab bar and hint line stay one line each in a narrow window, where more tabs than fit made both wrap
// label by label.

const labels = ["Subagents", "Shell", "Terminals", "Schedule"]
const hints = [
  { label: "go to", shortcut: "enter" },
  { label: "what changed", shortcut: "ctrl+enter" },
  { label: "show misses", shortcut: "ctrl+a" },
]

describe("composerBar", () => {
  test("every tab while they fit beside esc, else the active one; the hints from the first while they fit", () => {
    // 80 columns leave the bar 71: everything, and "tabs ←/→".
    expect(composerBar({ width: 71, labels, hints })).toEqual({ all: true, hints, tabs: true })
    // The four labels, two spaces and esc take 42 columns.
    expect(composerBar({ width: 42, labels, hints: [] }).all).toBe(true)
    expect(composerBar({ width: 41, labels, hints: [] }).all).toBe(false)
    // 45 columns leave 36: the active tab alone; the first two hints, exactly.
    expect(composerBar({ width: 36, labels, hints })).toEqual({ all: false, hints: hints.slice(0, 2), tabs: false })
    // 36 columns leave 27.
    expect(composerBar({ width: 27, labels, hints })).toEqual({ all: false, hints: hints.slice(0, 1), tabs: false })
    // Three tabs fit at 45.
    const subagents = [{ label: "show inactive", shortcut: "ctrl+a" }]
    expect(composerBar({ width: 36, labels: labels.slice(0, 3), hints: subagents })).toEqual({
      all: true,
      hints: subagents,
      tabs: true,
    })
    // One tab: its label, no tabs hint.
    expect(composerBar({ width: 10, labels: ["Shell"], hints: [] })).toEqual({ all: true, hints: [], tabs: false })
  })
})

/** The composer's lines in a frame: inside its border, from the row over the bar to the hints. */
function composerLines(text: string) {
  return text
    .split("\n")
    .filter((line) => line.trimStart().startsWith("┃"))
    .map((line) => line.trimStart().slice(1).trim())
}

describe("the composer in a narrow window", () => {
  test("draws the bar and the hints on one line each, at one height, in every frame of the resizes", async () => {
    const fake = pacerFake()
    fake.status = status("on")
    fake.features = { ...fake.features, review: true }
    fake.chats[CHAT] = chat()
    await using setup = await renderPacer({
      fake,
      width: 120,
      height: 20,
      content: () => (
        <box flexDirection="column" width="100%" height="100%">
          <box flexGrow={1}>
            <text>transcript</text>
          </box>
          <Composer sessionID={CHAT} open defaultTab="subagents" />
        </box>
      ),
    })
    await setup.frame((frame) => frame.includes("tabs ←/→") && frame.includes("Review"))

    const expected: Record<number, { bar: RegExp; hints: string }> = {
      120: { bar: /^Subagents {2}Replies {2}Shell {2}Review +esc$/, hints: "show inactive ctrl+a  tabs ←/→" },
      45: { bar: /^Subagents ←\/→ +esc$/, hints: "show inactive ctrl+a" },
      25: { bar: /^Subagents ←\/→ +esc$/, hints: "" },
    }
    const check = (frame: RecordedFrame, width: number) => {
      const lines = composerLines(frame.text)
      expect(lines).toHaveLength(6)
      expect(lines[1]).toMatch(expected[width]!.bar)
      expect(lines[2]).toBe("No subagents")
      expect(lines[5]).toBe(expected[width]!.hints)
    }
    check({ text: setup.app.captureCharFrame() } as RecordedFrame, 120)

    using recorder = recordFrames(setup.app)
    for (const width of [45, 25, 45, 120, 25]) {
      const mark = recorder.mark()
      setup.app.resize(width, 20)
      await setup.frame((frame) => frame.split("\n")[0]!.length === width && frame.includes("No subagents"))
      await until(() => mark().length > 0, 5_000, `a frame at ${width}`)
      for (const frame of mark()) check(frame, frame.text.split("\n")[0]!.length)
    }
    expect(recorder.missed).toBe(0)
  })
})
