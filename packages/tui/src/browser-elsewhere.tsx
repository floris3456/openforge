import type { Attention } from "@opencode/schema/attention"
import { Product } from "@opencode/schema/product"
import { openUrl, webAddress } from "@opencode/util/open"
import { outside } from "./clipboard-elsewhere"
import { useClient } from "./context/client"
import { useClipboard } from "./context/clipboard"
import { useToast } from "./ui/toast"

// openforge: a link opens in the browser of the computer the person sits at. When openforge runs somewhere else (a
// container, another machine over ssh, tmux there), the player on that computer (`openforge notify --desktop`) opens
// it, and the service finds out which one that is by the click itself, as for a paste (./clipboard-elsewhere).

export type AskBrowser = (ask: Attention.BrowserAsk) => Promise<Attention.Browser>

/** `copied`: nothing could open it, so the person was told why and has the address on their clipboard. */
export type Opened = "opened" | "copied" | "failed"

/** Why an address wasn't opened, for the person. */
export function whyNotOpened(answer: Attention.Browser): string | undefined {
  if (answer.type === "opened") return undefined
  if (answer.type === "failed") return `The browser of ${answer.computer} could not be opened.`
  if (answer.players === 0)
    return `${Product.name} runs on another machine, and no \`${Product.binary} notify --desktop\` of this release runs on the computer you sit at to open its browser.`
  if (answer.computers.length === 1 && answer.unseen)
    return `A key was just pressed on ${answer.computers[0]} and in a terminal that isn't open there, so it isn't sure which computer you sit at.`
  if (answer.computers.length > 1)
    return `A key was just pressed on ${answer.computers.join(" and ")}, so it isn't sure which one you sit at.`
  return "None of the connected computers seems to be the one you sit at."
}

export function createOpener(input: {
  /** Opens it on this host. */
  readonly own: (url: string) => Promise<unknown>
  readonly ask: AskBrowser
  /** As for a paste: undefined when the person sits at this host. */
  readonly outside: () => Promise<Attention.ClipboardAsk | undefined>
  readonly copy: (url: string) => Promise<void>
  readonly say: (text: string, variant: "warning" | "error") => void
}) {
  const reason = async (url: string) => {
    const from = await input.outside()
    if (from === undefined)
      return input.own(url).then(
        () => undefined,
        () => "This computer's browser could not be opened.",
      )
    return input
      .ask({ url, terminals: from.terminals })
      .then(whyNotOpened, () => `${Product.name}'s service could not reach the computer you sit at.`)
  }
  return async (address: string): Promise<Opened> => {
    const url = webAddress(address)
    if (url === undefined) {
      input.say(`Only http and https links can be opened in the browser: ${address}`, "error")
      return "failed"
    }
    const why = await reason(url)
    if (why === undefined) return "opened"
    return input.copy(url).then(
      () => {
        input.say(`${why} The address is copied: paste it into your browser.`, "warning")
        return "copied" as const
      },
      () => {
        input.say(`${why} Open it yourself: ${url}`, "error")
        return "failed" as const
      },
    )
  }
}

/**
 * The one way to open a web address: in the browser of the computer the person sits at, wherever openforge runs. Only
 * for what the person clicks or picks. It never rejects: where nothing opens the address, it has said so and copied it.
 */
export function useOpenInBrowser() {
  const client = useClient()
  const clipboard = useClipboard()
  const toast = useToast()
  return createOpener({
    own: openUrl,
    ask: (ask) => client.api.experimental.attention.browser(ask),
    outside,
    copy: (url) => clipboard.write(url),
    say: (message, variant) => toast.show({ variant, message }),
  })
}
