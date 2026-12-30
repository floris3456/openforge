export * as PlayerBrowser from "./browser"

import { hostname } from "node:os"
import type { Terminals } from "@opencode/tui/terminals"
import { webAddress } from "@opencode/util/open"
import type { Follow } from "./follow"
import { DesktopSession } from "./session"

// The player's side of a click on a link: opens the address in the browser of the computer it runs on, only right after
// a key or a click here in a terminal that leads to the machine whose service asks. The address is in no log line and
// no error.

/** After this computer said the key was pressed here, it may be handed the address this long. */
const ANSWERED_MS = 5_000
/** What opens an address says at once that it can't; one that still runs then is, or waits for, the browser. */
const STARTED_MS = 1_000

export function create(input: {
  readonly computer?: string
  readonly pressed: () => Promise<Terminals.Pressed>
  readonly open: (url: string) => Promise<void>
}): Follow.BrowserOf {
  const state = {
    /** When this computer last said yes, until it was handed an address for it. */
    yes: undefined as number | undefined,
  }
  return {
    computer: input.computer ?? hostname(),
    async asked({ url }) {
      if (url === undefined) {
        const { here, terminals } = await input.pressed()
        state.yes = here ? performance.now() : undefined
        return { type: "where", here, terminals }
      }
      const yes = state.yes
      state.yes = undefined
      const address = webAddress(url)
      if (address === undefined || yes === undefined || performance.now() - yes > ANSWERED_MS) return { type: "failed" }
      return input.open(address).then(
        () => ({ type: "opened" as const }),
        () => ({ type: "failed" as const }),
      )
    },
  }
}

/** Opens a web address with the system's own command; `service`: this player runs as one, which may outlive a desktop. */
export async function open(url: string, service: boolean) {
  await DesktopSession.refresh(service)
  const desktop = service ? await DesktopSession.environment() : undefined
  const child = Bun.spawn(command(process.platform, url, desktop !== undefined), {
    env: { ...process.env, ...desktop },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    detached: true,
  })
  child.unref()
  const code = await Promise.race([child.exited, Bun.sleep(STARTED_MS)])
  if (code) throw new Error(`the system's command to open an address exited with ${code}`)
}

/**
 * The command as argv, never a shell string. Under systemd a browser it starts gets a scope of its own: in the player's
 * it would end with the player. The scope has a description, or the journal would name it by the address.
 */
export function command(platform: NodeJS.Platform, url: string, systemd: boolean) {
  if (platform === "darwin") return ["open", url]
  if (platform === "win32") return ["rundll32", "url.dll,FileProtocolHandler", url]
  if (!systemd) return ["xdg-open", url]
  return ["systemd-run", "--user", "--scope", "--quiet", "--collect", "--description=Browser", "--", "xdg-open", url]
}
