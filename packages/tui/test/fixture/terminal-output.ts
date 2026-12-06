import { Writable } from "node:stream"
import { NativeSession, TextRenderable } from "@opentui/core"
import { createTestRenderer } from "@opentui/core/testing"

/** A terminal that keeps every write the renderer's session makes, one entry a write, with when it came. */
class Recording extends Writable {
  readonly isTTY = true
  readonly columns = 30
  readonly rows = 4
  readonly writes: { readonly at: number; readonly text: string }[] = []
  override _write(chunk: Uint8Array, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
    this.writes.push({ at: performance.now(), text: Buffer.from(chunk).toString("latin1") })
    callback()
  }
  getColorDepth() {
    return 24
  }
}

/**
 * A test renderer whose output goes through a real native session into a recording terminal, set up as a terminal
 * (inside tmux when `tmux`), with synchronized frames, showing one line of text.
 */
export async function recordedTerminal(options: { tmux?: boolean } = {}) {
  const stdout = new Recording() as Recording & NodeJS.WriteStream
  const session = new NativeSession(stdout)
  const setup = await createTestRenderer({
    width: 30,
    height: 4,
    stdout,
    nativeSession: session,
    synchronizedOutput: "always",
    bufferedOutput: "stdout",
    ...(options.tmux && { environment: { TMUX: "/tmp/tmux-test/default,1,0", TMUX_PANE: "%0" } }),
  })
  await setup.renderer.setupTerminal()
  const text = new TextRenderable(setup.renderer, { content: "one" })
  setup.renderer.root.add(text)
  await setup.renderOnce()
  await session.idle()
  return {
    setup,
    session,
    writes: stdout.writes,
    /** Changes the text and renders a frame. */
    async frame(content: string) {
      text.content = content
      await setup.renderOnce()
    },
    async [Symbol.asyncDispose]() {
      if (!setup.renderer.isDestroyed) setup.renderer.destroy()
      await setup.renderer.closed.catch(() => {})
    },
  }
}

/** The write holding `needle`, where in it, and the write before it. */
export function writeOf(writes: readonly { readonly at: number; readonly text: string }[], needle: string) {
  const index = writes.findIndex((write) => write.text.includes(needle))
  if (index === -1) return
  const write = writes[index]!
  return { index, write, offset: write.text.indexOf(needle), before: writes[index - 1] }
}

/** Whether `text` holds, before `offset`, the end of a frame or a screen switch, after which tmux drops a passthrough. */
export function redrawBefore(text: string, offset: number) {
  return /\x1b\[\?2026l|\x1b\[\?1049[hl]|\x1b\[\?47[hl]|\x1b\[\?1047[hl]/.test(text.slice(0, offset))
}
