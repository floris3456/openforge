import { homedir, hostname } from "node:os"
import { ClientError } from "@opencode/client/promise"
import type { Attention } from "@opencode/schema/attention"
import { Product } from "@opencode/schema/product"
import { decodePasteBytes, TextareaRenderable, stripAnsiSequences } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import { createContext, createEffect, createSignal, onCleanup, useContext, type JSX } from "solid-js"
import { Keymap } from "./context/keymap"
import { useClient } from "./context/client"
import { useTuiApp } from "./context/runtime"
import { ClipboardProvider, useClipboard, type ClipboardContent } from "./context/clipboard"
import { pastesFromElsewhere, useConfig } from "./config"
import { Terminals } from "./terminals"
import { useDialog } from "./ui/dialog"
import { DialogConfirm } from "./ui/dialog-confirm"
import { useToast } from "./ui/toast"
import { isRecord } from "./util/record"

// openforge: a paste reads the clipboard of the computer the person sits at. When openforge runs somewhere else (a
// container, another machine over ssh, tmux there), the player on that computer (`openforge notify --desktop`) reads it,
// and the service finds out which of the connected ones it is by the key that was just pressed (./terminals).

/** After this long the person is told what a paste waits for. */
const SAY_MS = 1_000

export type AskClipboard = (ask: Attention.ClipboardAsk, signal: AbortSignal) => Promise<Attention.Clipboard>

/** Why a paste gave nothing, for the person; never what a clipboard holds. */
export function whyNot(answer: Attention.Clipboard): string | undefined {
  if (answer.type === "content") return undefined
  if (answer.type === "nothing") {
    if (answer.why === "empty") return `The clipboard of ${answer.computer} is empty.`
    if (answer.why === "too_large") return `What is on the clipboard of ${answer.computer} is too large to paste.`
    if (answer.why === "timed_out") return `${answer.computer} did not hand over its clipboard in time.`
    if (answer.why === "unsupported")
      return `The helper on ${answer.computer} finds no desktop there whose clipboard it could read.`
    return `Reading the clipboard of ${answer.computer} failed.`
  }
  if (answer.players === 0)
    return "Nothing can read your clipboard: openforge runs on another machine, and no `openforge notify --desktop` of this release runs on the computer you sit at."
  if (answer.computers.length === 1 && answer.unseen)
    return `Nothing pasted: a key was just pressed on ${answer.computers[0]} and in a terminal that isn't open there, so it isn't sure which computer you sit at. Try again in a few seconds.`
  if (answer.computers.length > 1)
    return `Nothing pasted: a key was just pressed on ${answer.computers.join(" and ")}, so it isn't sure which one you sit at. Try again in a few seconds.`
  return "Nothing pasted: on none of the connected computers a key was just pressed in a terminal that leads here."
}

/**
 * Reads this host's own clipboard where the person sits at it, else asks for the one of the computer they do.
 * `say` is told once when that takes long.
 */
export function createElsewhere(input: {
  readonly own: () => Promise<ClipboardContent | undefined>
  readonly ask: AskClipboard
  /** Undefined when they sit at this host, else in how many terminals from outside a key was just read. */
  readonly outside: () => Promise<Attention.ClipboardAsk | undefined>
  readonly say: (text: string) => void
  readonly sayMs?: number
  /** Shows the person how to set up a helper on the computer they sit at; false when it can't just now. */
  readonly offer?: () => boolean
  /** Told how to stop a paste while it waits, and nothing once it doesn't any more. */
  readonly waiting?: (stop: (() => void) | undefined) => void
}) {
  return async (): Promise<ClipboardContent | undefined> => {
    const outside = await input.outside()
    if (outside === undefined) return input.own()
    const timer = setTimeout(
      () => input.say("Waiting for the clipboard of the computer you sit at. Esc stops it."),
      input.sayMs ?? SAY_MS,
    )
    const stopped = new AbortController()
    input.waiting?.(() => stopped.abort())
    const answer = await input
      .ask(outside, stopped.signal)
      .catch((error: unknown) => {
        if (stopped.signal.aborted) return undefined
        if (older(error)) return "older" as const
        throw error
      })
      .finally(() => {
        clearTimeout(timer)
        input.waiting?.(undefined)
      })
    if (answer === undefined) return undefined
    if (answer === "older") return input.own()
    // Not where one has a helper and a key came from yet another terminal: a closed window's stays open in a container,
    // and a few seconds later only the computer they sit at is left.
    if (answer.type === "unknown" && answer.computers.length === 0 && input.offer?.()) return undefined
    const why = whyNot(answer)
    if (why !== undefined) throw new Error(why)
    if (answer.type !== "content") return undefined
    if (answer.mime === "image/png") return { mime: answer.mime, data: answer.data }
    return { mime: answer.mime, data: decodePasteBytes(Buffer.from(answer.data, "base64")) }
  }
}

/** A service from before this has no such route. */
function older(error: unknown) {
  if (!(error instanceof ClientError) || error.reason !== "UnexpectedStatus") return false
  return isRecord(error.cause) && error.cause.status === 404
}

/** What this TUI asks with when the person who sees it sits at another computer than its host. */
export async function outside(): Promise<Attention.ClipboardAsk | undefined> {
  const shown = await Terminals.seenIn()
  if (shown !== undefined && !(await Terminals.fromElsewhere(shown))) return undefined
  return { terminals: await Terminals.pressedFromOutside() }
}

/**
 * What the person runs once in a terminal of the computer they sit at: the installer, with the release that runs here,
 * then its player there, which finds the way here by the terminal that shows it. Undefined for a build without a release.
 */
export function setupCommand(version: string, place: string) {
  if (!/^\d+\.\d+\.\d+$/.test(version) || !/^[\w.-]+:[\w./-]+$/.test(place)) return undefined
  const installer = `https://github.com/${Product.repository}/releases/latest/download/install.sh`
  return `curl -fsSL ${installer} | sh -s -- ${version} && ~/.local/bin/${Product.binary} notify --install --desktop --clipboard --find ${place}`
}

/** Set by the component below that has the dialogs, which come after the clipboard in the tree. */
const OfferContext = createContext<{ show?: () => boolean }>({})

/** Lets a paste that found no helper offer the command that sets one up. */
export function ClipboardHelperOffer() {
  const offer = useContext(OfferContext)
  const app = useTuiApp()
  const dialog = useDialog()
  const clipboard = useClipboard()
  const toast = useToast()
  offer.show = () => {
    const command = setupCommand(app.version, `${hostname()}:${homedir()}`)
    // A dialog the paste was meant for stays.
    if (command === undefined || dialog.stack.length > 0) return false
    dialog.replace(
      () => (
        <DialogConfirm
          title="Set up pasting from your computer?"
          message={`${Product.name} runs on another machine (${hostname()}) and can't read the clipboard of the computer you sit at. A small helper there can. Copy this command and run it once in a terminal of that computer, while this one stays open. It installs ${Product.name} ${app.version} there, or brings the one there to that version, and starts the helper, which also plays ${Product.name}'s sounds and shows its notifications there:`}
          command={command}
          label={{ confirm: "Copy command" }}
          onConfirm={() =>
            void clipboard
              .write(command)
              .then(() =>
                toast.show({ variant: "info", message: "Copied. Run it in a terminal of the computer you sit at." }),
              )
              .catch(toast.error)
          }
        />
      ),
      undefined,
      // Its address fits on one line.
      { size: "large" },
    )
    return true
  }
  onCleanup(() => delete offer.show)
  return null
}

/** Below it, `useClipboard().read` reads the person's clipboard wherever openforge runs; off unless its experiment is on. */
export function ElsewhereClipboardProvider(props: { children: JSX.Element }) {
  const own = useClipboard()
  const client = useClient()
  const config = useConfig()
  const toast = useToast()
  const offer: { show?: () => boolean } = {}
  const ask: AskClipboard = (ask, signal) => client.api.experimental.attention.clipboard(ask, { signal })
  const [stop, setStop] = createSignal<() => void>()
  const elsewhere = createElsewhere({
    own: () => own.read(),
    ask,
    outside,
    say: (message) => toast.show({ variant: "info", message }),
    offer: () => offer.show?.() ?? false,
    waiting: (stop) => setStop(() => stop),
  })
  Keymap.createLayer(() => ({
    mode: "global",
    // Before what Esc does otherwise: stop the turn, close the dialog.
    priority: 100,
    enabled: () => stop() !== undefined,
    commands: [{ bind: "escape", title: "Stop waiting for the clipboard", group: "Prompt", run: () => stop()?.() }],
  }))
  const on = () => pastesFromElsewhere(config.data)
  createEffect(() => {
    if (!on()) stop()?.()
  })
  const read = () => (on() ? elsewhere() : own.read())
  return (
    <OfferContext.Provider value={offer}>
      <ClipboardProvider value={{ ...own, read }}>
        <PasteIntoFocused enabled={on} />
        {props.children}
      </ClipboardProvider>
    </OfferContext.Provider>
  )
}

/**
 * The paste key in every text field that has none of its own (a review's comment, a search, a dialog): the clipboard's
 * text goes into the field that has the focus. The message box and the forms, which take pictures or fill an answer,
 * keep theirs, since their layers come first.
 */
export function PasteIntoFocused(props: { enabled: () => boolean }) {
  const renderer = useRenderer()
  const clipboard = useClipboard()
  const toast = useToast()
  const focused = () => {
    const editor = renderer.currentFocusedEditor
    return editor instanceof TextareaRenderable ? editor : undefined
  }
  Keymap.createLayer(() => ({
    mode: "global",
    priority: -1,
    enabled: () => props.enabled() && focused() !== undefined,
    commands: [
      {
        id: "prompt.paste",
        title: "Paste from clipboard",
        run: async (_input: string | undefined, event) => {
          event?.preventDefault()
          event?.stopPropagation()
          const field = focused()
          if (field === undefined) return
          await clipboard
            .read()
            .then((content) => {
              // The person moved on meanwhile: a late paste goes nowhere else.
              if (content === undefined || field.isDestroyed || focused() !== field) return
              if (content.mime !== "text/plain") throw new Error("A picture can't be pasted here, only into a message.")
              field.insertText(stripAnsiSequences(content.data).replace(/\r\n?/g, "\n"))
            })
            .catch(toast.error)
        },
      },
    ],
  }))
  return null
}
