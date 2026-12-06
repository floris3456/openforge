import { expect, test } from "bun:test"
import { createMouseShift } from "../src/mouse-shift"
import { createPassthroughWriter } from "../src/passthrough-writer"
import { resumeRenderer, suspendRenderer } from "../src/util/renderer"
import { recordedTerminal, redrawBefore, writeOf } from "./fixture/terminal-output"

const WRAPPED_ASK = "\x1bPtmux;\x1b\x1b[>1s\x1b\\"
const WRAPPED_GIVE_BACK = "\x1bPtmux;\x1b\x1b[>0s\x1b\\"

/** openforge's request for Shift (1) and its give-back (0), in the order the terminal got them. */
function requests(writes: readonly { readonly text: string }[]) {
  return writes.flatMap((write) => [...write.text.matchAll(/\x1b\[>([01])s/g)].map((match) => match[1]))
}

async function shifted(options: { tmux?: boolean; againMs?: number; resendMs?: number } = {}) {
  const terminal = await recordedTerminal({ tmux: options.tmux ?? true })
  const renderer = terminal.setup.renderer
  const writer = createPassthroughWriter({ renderer, idle: () => terminal.session.idle() })
  const shift = createMouseShift({
    renderer,
    writer,
    write: (bytes) => terminal.session.write(bytes),
    tmux: options.tmux ?? true,
    againMs: options.againMs,
    resendMs: options.resendMs,
  })
  /** Renders a frame and waits for its output: what waits for a frame goes out ahead of it. */
  const settle = async () => {
    await terminal.frame(`frame ${performance.now()}`)
    await terminal.session.idle()
  }
  return {
    terminal,
    renderer,
    shift,
    settle,
    requests: () => requests(terminal.writes),
    async [Symbol.asyncDispose]() {
      shift.dispose()
      writer.dispose()
      await terminal[Symbol.asyncDispose]()
    },
  }
}

test("inside tmux openforge asks for Shift at start, wrapped for tmux's passthrough, apart from any frame", async () => {
  await using view = await shifted()
  await view.settle()
  expect(view.requests()).toEqual(["1"])
  const found = writeOf(view.terminal.writes, WRAPPED_ASK)!
  expect(found).toBeDefined()
  expect(redrawBefore(found.write.text, found.offset)).toBe(false)
})

test("outside tmux the request is written plainly", async () => {
  await using view = await shifted({ tmux: false })
  await view.settle()
  expect(view.terminal.writes.some((write) => write.text.includes("\x1b[>1s"))).toBe(true)
  expect(view.terminal.writes.some((write) => write.text.includes("\x1bPtmux;"))).toBe(false)
})

test("a focus-out gives Shift back; a focus-in asks at once and again a little later", async () => {
  await using view = await shifted({ againMs: 40 })
  await view.settle()
  view.renderer.emit("blur")
  await view.settle()
  expect(view.requests()).toEqual(["1", "0"])
  view.renderer.emit("focus")
  await view.settle()
  expect(view.requests()).toEqual(["1", "0", "1"])
  await Bun.sleep(60)
  await view.settle()
  expect(view.requests()).toEqual(["1", "0", "1", "1"])
  // Unfocused, a move asks for nothing.
  view.renderer.emit("blur")
  view.shift.move()
  await view.settle()
  expect(view.requests()).toEqual(["1", "0", "1", "1", "0"])
})

test("while the mouse moves with no button held, it asks again at most once an interval", async () => {
  await using view = await shifted({ resendMs: 50 })
  await view.settle()
  view.shift.move()
  view.shift.move()
  await view.settle()
  expect(view.requests()).toEqual(["1"])
  await Bun.sleep(60)
  view.shift.move()
  view.shift.move()
  view.shift.move()
  await view.settle()
  expect(view.requests()).toEqual(["1", "1"])
})

test("Shift is given back before the renderer suspends, and asked for again after it resumes", async () => {
  await using view = await shifted()
  await view.settle()
  view.renderer.start()
  await suspendRenderer(view.renderer)
  await view.terminal.session.idle()
  expect(view.requests()).toEqual(["1", "0"])
  // The suspend restores the terminal after the give-back.
  const giveBack = writeOf(view.terminal.writes, WRAPPED_GIVE_BACK)!
  const restore = writeOf(view.terminal.writes, "\x1b[?1000l")!
  expect(giveBack.index).toBeLessThan(restore.index)
  await resumeRenderer(view.renderer)
  for (let pass = 0; pass < 20 && view.requests().length < 3; pass++) {
    await Bun.sleep(10)
    await view.terminal.session.idle()
  }
  expect(view.requests()).toEqual(["1", "0", "1"])
})

test("on exit Shift is given back before the terminal is restored", async () => {
  await using view = await shifted()
  await view.settle()
  view.renderer.destroy()
  await view.renderer.closed.catch(() => {})
  expect(view.requests()).toEqual(["1", "0"])
  const giveBack = writeOf(view.terminal.writes, WRAPPED_GIVE_BACK)!
  const restore = writeOf(view.terminal.writes, "\x1b[?1000l")!
  expect(giveBack.index).toBeLessThan(restore.index)
  expect(redrawBefore(giveBack.write.text, giveBack.offset)).toBe(false)
})
