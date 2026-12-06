import { expect, spyOn, test } from "bun:test"
import { createPassthroughWriter } from "../src/passthrough-writer"
import { recordedTerminal, redrawBefore, writeOf } from "./fixture/terminal-output"

const SEQUENCE = "\x1bPtmux;\x1b\x1b]2;passthrough\x07\x1b\\"

test("a write handed over just after a frame goes out at the start of the next frame, apart from the one before", async () => {
  await using terminal = await recordedTerminal({ tmux: true })
  const writer = createPassthroughWriter({ renderer: terminal.setup.renderer, idle: () => terminal.session.idle() })
  await terminal.frame("two")
  const written = writer.later(() => terminal.session.write(Buffer.from(SEQUENCE, "latin1")))
  await terminal.frame("three")
  await written
  await terminal.session.idle()
  const found = writeOf(terminal.writes, SEQUENCE)!
  expect(found).toBeDefined()
  expect(redrawBefore(found.write.text, found.offset)).toBe(false)
  expect(found.write.at - found.before!.at).toBeGreaterThanOrEqual(9)
  // The frame it waited for follows it.
  const frame = terminal.writes.findLastIndex((write) => write.text.includes("\x1b[?2026h"))
  expect(frame).toBeGreaterThanOrEqual(found.index)
  if (frame === found.index) expect(found.write.text.lastIndexOf("\x1b[?2026h")).toBeGreaterThan(found.offset)
  writer.dispose()
})

test("with no frame coming, the writer asks for one", async () => {
  await using terminal = await recordedTerminal()
  const asked = spyOn(terminal.setup.renderer, "requestRender")
  const writer = createPassthroughWriter({ renderer: terminal.setup.renderer, idle: () => terminal.session.idle() })
  void writer.later(() => {})
  expect(asked).toHaveBeenCalled()
  writer.dispose()
})

test("on the renderer's destroy, what waits is written at once, before the terminal is restored", async () => {
  await using terminal = await recordedTerminal({ tmux: true })
  const writer = createPassthroughWriter({ renderer: terminal.setup.renderer, idle: () => terminal.session.idle() })
  let wrote = false
  void writer.later(() => {
    wrote = true
    terminal.session.write(Buffer.from(SEQUENCE, "latin1"))
  })
  terminal.setup.renderer.destroy()
  expect(wrote).toBe(true)
  await terminal.setup.renderer.closed.catch(() => {})
  const found = writeOf(terminal.writes, SEQUENCE)!
  const restore = writeOf(terminal.writes, "\x1b[?1000l")!
  expect(found.index).toBeLessThan(restore.index)
})
