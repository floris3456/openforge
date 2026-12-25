import {
  createClipboard,
  createHostClipboard,
  createRendererClipboardAdapter,
  decodePasteBytes,
  type ClipboardService as CoreClipboardService,
  type ClipboardTarget,
  type RendererClipboardBoundary,
} from "@opentui/core"
import type { ClipboardContent, ClipboardService } from "./context/clipboard"
import type { PassthroughWriter } from "./passthrough-writer"

/** The largest clipboard a paste takes, a picture of a large screen among them; the same through a player (cli's notify/clipboard.ts). */
export const CLIPBOARD_LIMIT_BYTES = 32 * 1024 * 1024

export type OwnedClipboardService = Required<ClipboardService> & Readonly<{ dispose(): Promise<void> }>

/**
 * With `writer`, the terminal's copies and clears (OSC 52) go out apart from frames, so tmux keeps them
 * (spec click-selection-into-composer, C3).
 */
export function createTuiClipboard(
  renderer: RendererClipboardBoundary,
  writer?: Pick<PassthroughWriter, "later">,
): OwnedClipboardService {
  const terminal = createRendererClipboardAdapter(writer ? apart(renderer, writer) : renderer)
  return createClipboardAdapter(
    createClipboard({ host: createHostClipboard({ maxReadBytes: CLIPBOARD_LIMIT_BYTES }), terminal }),
    terminal,
  )
}

function apart(renderer: RendererClipboardBoundary, writer: Pick<PassthroughWriter, "later">) {
  return {
    get capabilities() {
      return renderer.capabilities
    },
    copyToClipboardOSC52(text: string, target?: ClipboardTarget) {
      void writer.later(() => renderer.copyToClipboardOSC52(text, target))
      return true
    },
    clearClipboardOSC52(target?: ClipboardTarget) {
      void writer.later(() => renderer.clearClipboardOSC52(target))
      return true
    },
  } satisfies RendererClipboardBoundary
}

/** `terminal.remote`: openforge runs away from the person's desktop (SSH), so its own host's clipboard is not theirs. */
export function createClipboardAdapter(
  clipboard: CoreClipboardService,
  terminal?: { readonly remote: boolean },
): OwnedClipboardService {
  // The text openforge last put on the clipboard: what it knows of the clipboard when it cannot read it.
  let last: string | undefined
  return {
    async read(): Promise<ClipboardContent | undefined> {
      const result = await clipboard.read({
        preferredTypes: ["image/png", "text/plain"],
        selection: "clipboard",
      })
      if (result.status !== "read") {
        if (result.status === "failed") throw result.error
        if (result.status === "timed-out") throw new Error("Clipboard read timed out")
        if (result.status === "unsupported") throw new Error("Clipboard read is not supported on this system")
        if (result.status === "limit-exceeded") {
          throw new RangeError("Clipboard content exceeded configured read or image conversion limits")
        }
        return undefined
      }

      if (result.representation.mimeType === "image/png") {
        return {
          data: Buffer.from(result.representation.bytes).toString("base64"),
          mime: result.representation.mimeType,
        }
      }
      if (result.representation.mimeType === "text/plain") {
        if (result.representation.bytes.length === 0) return undefined
        return {
          data: decodePasteBytes(result.representation.bytes),
          mime: result.representation.mimeType,
        }
      }
      throw new Error(`Unexpected clipboard MIME type: ${result.representation.mimeType}`)
    },
    async write(text, selections = ["clipboard"]) {
      // OpenTUI rejects NUL before any destination; host clipboard text cannot contain it.
      const clean = text.replaceAll("\0", "")
      const [first] = await Promise.allSettled(
        selections.map((selection) => clipboard.writeText(clean, { destination: "all-available", selection })),
      )
      if (!first) return
      if (first.status === "rejected") throw first.reason
      const result = first.value
      if (result.host.status === "written" || result.terminal.status === "attempted") {
        if (selections.includes("clipboard")) last = clean
        return
      }
      if (result.host.status === "failed") throw result.host.error
      throw new Error(`Clipboard write failed (host: ${result.host.status}, terminal: ${result.terminal.status})`)
    },
    async clear() {
      const result = await clipboard.clear({ destination: "all-available", selection: "clipboard" })
      if (result.host.status === "cleared" || result.terminal.status === "attempted") {
        last = undefined
        return
      }
      if (result.host.status === "failed") throw result.host.error
      throw new Error(`Clipboard clear failed (host: ${result.host.status}, terminal: ${result.terminal.status})`)
    },
    async text(signal) {
      if (terminal?.remote !== false) return last
      const aborted = new Promise<undefined>((resolve) => {
        if (signal.aborted) resolve(undefined)
        signal.addEventListener("abort", () => resolve(undefined), { once: true })
      })
      const result = await Promise.race([
        clipboard.read({ preferredTypes: ["text/plain"], selection: "clipboard", signal }),
        aborted,
      ])
      if (result?.status === "read") return decodePasteBytes(result.representation.bytes)
      if (result?.status === "empty") return ""
      return last
    },
    dispose() {
      return clipboard.dispose()
    },
  }
}
