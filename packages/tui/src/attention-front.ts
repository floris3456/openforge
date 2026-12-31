import type { CliRenderer } from "@opentui/core"

// openforge (the workspace's task fjc9tkekv053): a TUI tells its service that the person is at the PC, so that a reply
// makes one sound: the phone's stays quiet for what the PC tells too. They are while they use a TUI, and for a while
// after its last key, mouse or change of focus: whoever turned to another window is still there, and one who walked away
// leaves the window focused. The app says the same of itself, and of the two the one used last counts, so it is said
// again as the use goes on.

/** The least time between two times it is said, while the use goes on. */
export const AGAIN_MS = 10_000

export function createFront(input: {
  readonly renderer: Pick<CliRenderer, "on" | "off" | "keyInput" | "root">
  /** `ago`: how long ago they used it, in ms. */
  readonly say: (front: boolean, ago?: number) => void
  /** How long after the last use the person still counts as being here. */
  readonly awayMs: () => number
}) {
  let said: number | undefined
  let used: number | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  const away = () => {
    timer = undefined
    if (used === undefined) return
    const left = used + input.awayMs() - Date.now()
    if (left > 0) return void (timer = setTimeout(away, left))
    used = said = undefined
    input.say(false)
  }
  const tell = (at: number) => {
    said = Date.now()
    input.say(true, said - at)
  }
  const use = () => {
    used = Date.now()
    timer ??= setTimeout(away, input.awayMs())
    if (said === undefined || used - said >= AGAIN_MS) tell(used)
  }

  input.renderer.on("focus", use)
  input.renderer.on("blur", use)
  input.renderer.keyInput.on("keypress", use)
  input.renderer.keyInput.on("paste", use)
  input.renderer.root.onMouse = use
  return {
    /** The service is another one, or its stream: what was said is gone. That is no use of it. */
    again: () => {
      if (used !== undefined) tell(used)
    },
    dispose() {
      clearTimeout(timer)
      input.renderer.off("focus", use)
      input.renderer.off("blur", use)
      input.renderer.keyInput.off("keypress", use)
      input.renderer.keyInput.off("paste", use)
      input.renderer.root.onMouse = undefined
    },
  }
}
