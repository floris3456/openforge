import { CliRenderEvents, type CliRenderer } from "@opentui/core"

/**
 * Runs `run` once, after a frame that laid out everything changed by now. The next `FRAME` alone doesn't say that:
 * OpenTUI emits it when the terminal has taken the frame, and what changed since the frame was laid out isn't in it.
 * Returns how to call it off.
 */
export function afterLayout(renderer: Pick<CliRenderer, "frameId" | "on" | "off" | "requestRender">, run: () => void) {
  const under = renderer.frameId
  const drawn = () => {
    if (renderer.frameId === under) return renderer.requestRender()
    cancel()
    run()
  }
  const cancel = () => void renderer.off(CliRenderEvents.FRAME, drawn)
  renderer.on(CliRenderEvents.FRAME, drawn)
  renderer.requestRender()
  return cancel
}
