import { expect, test } from "bun:test"
import { NativeError, NativeStatus, RendererControlState } from "@opentui/core"
import { createTestRenderer } from "@opentui/core/testing"
import { destroyRenderer, setTerminalTitle } from "../../src/util/renderer"

test("sets a title that contains control characters", async () => {
  await using setup = await createTestRenderer({ width: 10, height: 2 })
  await setup.renderer.setupTerminal()
  expect(() => setTerminalTitle(setup.renderer, "Fix parser bug\nin tokenizer")).not.toThrow()
})

// 0.0.164 ended with "ot_session_control failed: OutputBackpressure" as a chat's title came while pictures went out.
test("a title that finds the output full is set once there is room, the last one asked for alone", async () => {
  const set: string[] = []
  let full = true
  const renderer = {
    isDestroyed: false,
    controlState: RendererControlState.IDLE,
    setTerminalTitle(title: string) {
      if (full) throw new NativeError("ot_session_control", NativeStatus.OutputBackpressure)
      set.push(title)
    },
  }
  setTerminalTitle(renderer, "first")
  setTerminalTitle(renderer, "second")
  await Bun.sleep(150)
  expect(set).toEqual([])
  full = false
  const deadline = Date.now() + 2_000
  while (set.length === 0 && Date.now() < deadline) await Bun.sleep(5)
  await Bun.sleep(150)
  expect(set).toEqual(["second"])
  renderer.setTerminalTitle = () => {
    throw new NativeError("ot_session_control", NativeStatus.InvalidPhase)
  }
  expect(() => setTerminalTitle(renderer, "third")).toThrow()
})

test("clears the terminal title before destroying the renderer", () => {
  const calls: string[] = []
  destroyRenderer({
    isDestroyed: false,
    controlState: RendererControlState.IDLE,
    setTerminalTitle(title) {
      calls.push(`title:${title}`)
    },
    destroy() {
      calls.push("destroy")
    },
  })
  expect(calls).toEqual(["title:", "destroy"])
})

test("skips the title from suspend until resume completes and destroys a suspended renderer", async () => {
  await using setup = await createTestRenderer({ width: 10, height: 2 })
  await setup.renderer.setupTerminal()
  const suspending = setup.renderer.suspend()
  setTerminalTitle(setup.renderer, "suspending")
  await suspending
  const resuming = setup.renderer.resume()
  setTerminalTitle(setup.renderer, "resuming")
  await resuming
  await setup.renderer.suspend()
  destroyRenderer(setup.renderer)
  expect(setup.renderer.isDestroyed).toBe(true)
  expect(() => destroyRenderer(setup.renderer)).not.toThrow()
  await setup.renderer.closed
  expect(() => destroyRenderer(setup.renderer)).not.toThrow()
})
