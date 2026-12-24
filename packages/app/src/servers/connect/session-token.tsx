import { createEffect } from "solid-js"
import { OpenCode } from "@opencode/client/promise"
import { ServerConnection, useServers } from "@/runtime/server/registry"
import { isServerHealthy } from "@/runtime/server/health-machine"
import { useGlobal } from "@/runtime/server/runtime"
import { redeemPairingLink } from "./pairing"

const KEY = "openforge.session-token"

/**
 * Gets a page that is signed in by cookie a session token of its own, for the update that takes the cookie away. Until
 * then nothing uses it. One that is still valid stays, so opening the page again and again doesn't lengthen the sign-in.
 */
export async function keepSessionToken(url: string, now = Date.now()) {
  if (new URL(url).origin !== location.origin) return

  try {
    if (expiry(localStorage.getItem(KEY)) > now) return
    const { code } = await OpenCode.make({ baseUrl: url }).server.pair({ signal: AbortSignal.timeout(5_000) })
    const redeemed = await redeemPairingLink({ urls: [url], code })

    if (redeemed.type === "paired") localStorage.setItem(KEY, redeemed.pairing.password)
  } catch {
    // Signed out, unreachable or without storage: the page works as before, and the next start tries again.
  }
}

// A session token is `<seconds>.<signature>`; the seconds are when it expires.
function expiry(token: string | null) {
  return Number(token?.split(".")[0]) * 1000 || 0
}

/** Keeps a token once the page's own server answers it without a password. */
export function SessionTokenKeeper() {
  const servers = useServers()
  const global = useGlobal()

  createEffect(() => {
    const server = servers.list.find(servers.current)
    const http = server && ServerConnection.http(server)

    if (!http || http.password || !isServerHealthy(global.servers.health[ServerConnection.key(server)])) return
    void keepSessionToken(http.url)
  })

  return null
}
