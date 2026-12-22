import type { TestRendererSetup } from "@opentui/core/testing"

// openforge: OpenTUI's waits (`waitFor`, `waitForFrame`, `waitForVisualIdle`, `flush`) give up after 20 frames, two thirds
// of a second in a started renderer, however little of its own work a busy machine has done by then. Here a wait lasts
// until what it waits for is there, whatever `maxPasses` or `maxFrames` it is given, and its test's time limit is the only
// one. One that nothing can end any more, as the renderer is destroyed or has nothing scheduled, still fails at once.

const ENDLESS = Number.MAX_SAFE_INTEGER
const waits = new Set<() => void>()

/** Ends the waits still going, as a test that ran out of time leaves them: each fails with the frame it last saw. */
export function endWaits() {
  for (const end of waits) end()
}

const open = new Set<TestRendererSetup>()

/**
 * Closes the renderers the test before left open. An app whose test failed before it held it lived on in the process: it
 * drew itself again at each change of the theme's shared store, and took the theme errors and the project of the tests
 * after it.
 */
export async function closeLeft() {
  const left = [...open]
  open.clear()
  await Promise.all(left.filter((setup) => !setup.renderer.isDestroyed).map((setup) => setup.dispose().catch(() => {})))
}

/** Before a test: a renderer made outside one, which a file's tests share, stays theirs to close. */
export function keepShared() {
  open.clear()
}

export function patient(setup: TestRendererSetup): TestRendererSetup {
  const wait = async <T>(run: (over: () => void) => Promise<T>) => {
    const ended = Promise.withResolvers<never>()
    const state = { ended: false }
    const end = () => {
      state.ended = true
      // Bun prints it beside the test's own "timed out".
      const frame = setup.renderer.isDestroyed ? "(destroyed)" : setup.captureCharFrame()
      ended.reject(new Error(`The test ended during a wait on its renderer. Last frame:\n${frame}`))
    }
    waits.add(end)
    try {
      return await Promise.race([
        run(() => {
          if (state.ended) throw new Error("The test ended during this wait")
        }),
        ended.promise,
      ])
    } catch (error) {
      if (error instanceof Error)
        error.message = error.message.replace(
          /^Timed out waiting for (.+) after \d+ (?:passes|frames)/,
          "Nothing can end the wait for $1 any more: the renderer is destroyed or has nothing scheduled",
        )
      throw error
    } finally {
      waits.delete(end)
    }
  }
  open.add(setup)
  return {
    ...setup,
    waitFor: (predicate) => wait((over) => setup.waitFor(() => (over(), predicate()), { maxPasses: ENDLESS })),
    waitForFrame: (predicate) =>
      wait((over) => setup.waitForFrame((frame) => (over(), predicate(frame)), { maxPasses: ENDLESS })),
    waitForVisualIdle: (options) => wait(() => setup.waitForVisualIdle({ ...options, maxFrames: ENDLESS })),
    flush: () => wait(() => setup.flush({ maxPasses: ENDLESS })),
  }
}
