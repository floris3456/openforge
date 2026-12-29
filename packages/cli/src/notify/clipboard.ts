export * as PlayerClipboard from "./clipboard"

import { hostname } from "node:os"
import { createHostClipboard, type HostClipboardService } from "@opentui/core"
import type { Attention } from "@opencode/schema/attention"
import { Product } from "@opencode/schema/product"
import { Terminals } from "@opencode/tui/terminals"
import path from "node:path"
import { Find } from "./find"
import type { Follow } from "./follow"
import type { Relay } from "./relay"

// The player's side of a paste: the clipboard of the computer it runs on, read only right after a key was pressed here
// in a terminal that leads to the machine whose service asks. What it holds goes into the answer and nowhere else: no
// log line, no error.

/** The largest clipboard sent, before base64. */
export const LIMIT_BYTES = 32 * 1024 * 1024
/** The clipboard's owner may take this long to hand it over. */
const READ_MS = 10_000
/** After this computer said the key was pressed here, it may be asked for the content this long. */
const ANSWERED_MS = 5_000

type Host = Pick<HostClipboardService, "read"> & Partial<Pick<HostClipboardService, "dispose">>

/** What the person runs here to reach that machine: ssh, the program of `--via`, or openforge itself, also in tmux. */
export function programs(route: Relay.Route | undefined) {
  if (route === undefined) return [Product.binary, "tmux"]
  return ["target" in route ? "ssh" : path.basename(route.via[0] ?? "")]
}

/**
 * On a route over ssh into a container: whether a command enters that container without ssh, as `docker --context` does.
 * Undefined on every other route, whose own program is the one way.
 */
export function container(route: Relay.Route | undefined) {
  if (route === undefined || "target" in route || path.basename(route.via[0] ?? "") !== "ssh") return undefined
  const name = entered(route.via)
  if (name === undefined) return undefined
  return (command: readonly string[]) =>
    Find.CONTAINERS.includes(path.basename(command[0] ?? "")) && entered(command) === name
}

function entered(command: readonly string[]) {
  const found = Find.route(command)
  return found?.type === "via" && found.command.includes("exec") ? found.command.at(-1) : undefined
}

/** Whether a key was just pressed at this computer in a terminal that leads the way of `route`. */
export function pressedHere(route: Relay.Route | undefined, keys?: Terminals.Keys) {
  const enters = container(route)
  const leads =
    enters &&
    (async (processes: readonly Terminals.Process[]) => {
      const found = await Promise.all(
        processes
          .filter((process) => process.tty !== undefined && Find.CONTAINERS.includes(process.program))
          .map(async (process) => (enters(await Find.words(process.pid)) ? [process.pid] : [])),
      )
      return found.flat()
    })
  return Terminals.pressedHere(programs(route), keys, leads)
}

export type Active = Follow.ClipboardOf & { readonly dispose: () => void }

const REFUSED: Attention.ClipboardReply = { type: "where", here: false, terminals: 0 }

export function create(input: {
  readonly route: Relay.Route | undefined
  readonly computer?: string
  /** Who watches this computer's terminals for keys. */
  readonly keys?: Terminals.Keys
  readonly pressed?: () => Promise<Terminals.Pressed>
  readonly host?: () => Host
  /** Called before the clipboard is read: brings up to date where this computer's desktop is. */
  readonly desktop?: () => Promise<void>
}): Active {
  const pressed = input.pressed ?? (() => pressedHere(input.route, input.keys))
  const state = {
    /** When this computer last said yes, until its clipboard was read for it. */
    yes: undefined as number | undefined,
  }
  const off = new AbortController()
  const active = new Set<Host>()
  const host = input.host ?? (() => createHostClipboard({ maxReadBytes: LIMIT_BYTES, timeoutMs: READ_MS }))
  return {
    computer: input.computer ?? hostname(),
    dispose() {
      state.yes = undefined
      if (off.signal.aborted) return
      off.abort()
      for (const clipboard of active) void clipboard.dispose?.()
    },
    async asked({ ask }) {
      if (off.signal.aborted) return REFUSED
      if (ask === "where") {
        const { here, terminals } = await pressed()
        if (off.signal.aborted) return REFUSED
        state.yes = here ? performance.now() : undefined
        return { type: "where", here, terminals }
      }
      const yes = state.yes
      state.yes = undefined
      if (yes === undefined || performance.now() - yes > ANSWERED_MS) return REFUSED
      await input.desktop?.()
      if (off.signal.aborted) return REFUSED
      // One for each paste: the desktop may be another than at the last.
      const clipboard = host()
      active.add(clipboard)
      const stopped = new Promise<Attention.ClipboardReply>((resolve) =>
        off.signal.addEventListener("abort", () => resolve(REFUSED), { once: true }),
      )
      const reply = await Promise.race([read(clipboard), stopped]).finally(() => {
        active.delete(clipboard)
        void clipboard.dispose?.()
      })
      return off.signal.aborted ? REFUSED : reply
    },
  }
}

async function read(host: Host): Promise<Attention.ClipboardReply> {
  const result = await host
    .read({ preferredTypes: ["image/png", "text/plain"], selection: "clipboard" })
    .catch(() => undefined)
  if (result?.status === "read") {
    const { bytes, mimeType } = result.representation
    if (bytes.byteLength === 0) return { type: "nothing", why: "empty" }
    const mime = mimeType === "image/png" ? "image/png" : "text/plain"
    return { type: "content", mime, data: Buffer.from(bytes).toString("base64") }
  }
  return { type: "nothing", why: reason(result?.status) }
}

function reason(status: string | undefined): Attention.ClipboardFailure {
  if (status === "empty") return "empty"
  if (status === "limit-exceeded") return "too_large"
  if (status === "timed-out") return "timed_out"
  if (status === "unsupported") return "unsupported"
  return "failed"
}
