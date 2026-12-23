/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { ManualClock } from "@opentui/core/testing"
import { testRender, type JSX } from "@opentui/solid"
import { createSignal } from "solid-js"
import { runTime } from "../../src/component/run-timer"

const START = 1_800_000_000_000

test.each([
  [-5_000, "0.0s"],
  [0, "0.0s"],
  [99, "0.0s"],
  [100, "0.1s"],
  [9_999, "9.9s"],
  [59_999, "59.9s"],
  [60_000, "1m 0s"],
  [61_999, "1m 1s"],
  [3_599_999, "59m 59s"],
  [3_723_000, "1h 2m 3s"],
])("%d ms reads %s", (ms, text) => {
  expect(runTime(ms)).toBe(text)
})

async function mount(timer: (now: () => number) => JSX.Element) {
  const clock = new ManualClock()
  const app = await testRender(
    () => (
      <box flexDirection="row">
        {timer(() => START + clock.now())}
        <text>|</text>
      </box>
    ),
    { width: 20, height: 1, clock },
  )
  await app.renderOnce()
  return Object.assign(app, {
    clock,
    shown: () => app.captureCharFrame().split("|")[0]!,
    async step(ms: number) {
      clock.advance(ms)
      await app.renderOnce()
      return app.captureCharFrame().split("|")[0]!
    },
  })
}

test("counts up in tenths until a minute, then in whole seconds, and makes room as it grows", async () => {
  await using timer = await mount((now) => <run_timer start={START} now={now} />)
  expect(timer.shown()).toBe("0.0s")
  expect(await timer.step(100)).toBe("0.1s")
  expect(await timer.step(100)).toBe("0.2s")
  // One late frame, and the time is still the clock's.
  expect(await timer.step(9_700)).toBe("9.9s")
  expect(await timer.step(100)).toBe("10.0s")
  expect(await timer.step(49_900)).toBe("59.9s")
  expect(await timer.step(100)).toBe("1m 0s")
  expect(await timer.step(500)).toBe("1m 0s")
  expect(await timer.step(500)).toBe("1m 1s")
})

test("a frame between two ticks never draws over what follows it", async () => {
  await using timer = await mount((now) => <run_timer start={START} now={now} />)
  await timer.step(9_960)
  timer.clock.advance(41)
  timer.renderer.requestRender()
  await timer.renderOnce()
  expect(timer.captureCharFrame()).toMatch(/^(9\.9s|10\.0s)\|/)
})

test("a timer that is first drawn midway shows the time since its start", async () => {
  await using timer = await mount((now) => <run_timer start={START - 42_300} now={now} />)
  expect(timer.shown()).toBe("42.3s")
})

test("asks for its own frames, and for fewer past the minute", async () => {
  await using timer = await mount((now) => <run_timer start={START} now={now} />)
  const frames = async (ms: number) => {
    const texts = new Set<string>()
    for (let at = 0; at < ms; at += 10) {
      timer.clock.advance(10)
      await timer.renderer.idle()
      texts.add(timer.shown())
    }
    return texts
  }
  expect((await frames(1_000)).size).toBeGreaterThanOrEqual(10)
  await timer.step(59_000)
  expect((await frames(3_000)).size).toBeGreaterThanOrEqual(3)
})

test("stands still and ticks no more once it ended or is hidden", async () => {
  const [end, setEnd] = createSignal<number>()
  const [visible, setVisible] = createSignal(true)
  await using timer = await mount((now) => (
    <box visible={visible()}>
      <run_timer start={START} end={end()} now={now} />
    </box>
  ))
  expect(await timer.step(1_000)).toBe("1.0s")

  // The first tick after a frame that didn't draw it stops the ticks.
  setVisible(false)
  await timer.step(1_000)
  await timer.step(100)
  expect(timer.clock.pendingTimerCount).toBe(0)
  setVisible(true)
  expect(await timer.step(0)).toBe("2.1s")

  setEnd(START + 2_300)
  expect(await timer.step(0)).toBe("2.3s")
  expect(await timer.step(5_000)).toBe("2.3s")
  expect(timer.clock.pendingTimerCount).toBe(0)
})
