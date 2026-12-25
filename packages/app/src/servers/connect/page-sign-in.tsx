import { createEffect, createSignal, onMount } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { isServerHealthy } from "@/runtime/server/health-machine"
import { ServerConnection, useServers } from "@/runtime/server/registry"
import { useGlobal } from "@/runtime/server/runtime"
import { showToast } from "@/shell/notifications/toast"
import { redeemPairingLink } from "./pairing"

// The token a page signed in by cookie got itself before the service stopped taking cookies (openforge 0.0.166).
const KEPT = "openforge.session-token"

const CODE = /^[A-Za-z0-9_-]+$/

const TOKEN_EXPIRY = /^(\d+)\./

/** Expiry time in ms encoded in a `<seconds>.<mac>` session token; undefined for plain typed passwords. */
export function tokenExpiry(value: string | undefined): number | undefined {
  if (!value) return undefined
  const match = TOKEN_EXPIRY.exec(value)

  if (!match) return undefined
  const seconds = Number(match[1])

  return Number.isSafeInteger(seconds) ? seconds * 1000 : undefined
}

/**
 * Whether an already-saved password for the page's server should stay instead of `signIn.token`.
 * A fresh pairing link (`link`) always wins; a manually typed password (no expiry prefix) stays over a `cookie` token;
 * between two session tokens, a newer expiry replaces an older or expired one.
 */
export function shouldKeepSavedPassword(
  signIn: Extract<PageSignIn, { type: "token" }>,
  savedPassword: string | undefined,
  now = Date.now(),
): boolean {
  if (signIn.from !== "cookie" || !savedPassword || savedPassword === signIn.token) return false
  const savedEnd = tokenExpiry(savedPassword)

  if (savedEnd === undefined) return true
  const nextEnd = tokenExpiry(signIn.token)

  return savedEnd > now && (nextEnd === undefined || savedEnd >= nextEnd)
}

/** How the page opened: with a token to sign in with, or with a pairing link that gave none. */
export type PageSignIn =
  | { readonly type: "token"; readonly token: string; readonly from: "link" | "cookie" }
  | { readonly type: "expired" | "unreachable" }

/**
 * Takes the code of a pairing link from the address, where the service leads a browser that opens one, and leaves no
 * trace of it there or in the browser's history. Call it before anything else reads the address.
 */
export function takePairingCode() {
  const code = new URLSearchParams(location.hash.slice(1)).get("pair")

  if (code === null) return
  history.replaceState(history.state, "", location.pathname + location.search)

  return CODE.test(code) ? code : undefined
}

/** Signs the page in to its own server with the code of a pairing link, else with the token kept from the cookie. */
export async function signInPage(url: string, code: string | undefined): Promise<PageSignIn | undefined> {
  const kept = keptToken()

  if (code === undefined) return kept
  const redeemed = await redeemPairingLink({ urls: [url], code })

  if (redeemed.type === "paired") return { type: "token", token: redeemed.pairing.password, from: "link" }

  // A link that gave nothing must not sign out a page that has a token.
  return kept ?? { type: redeemed.type }
}

function keptToken(now = Date.now()): PageSignIn | undefined {
  try {
    const token = localStorage.getItem(KEPT)
    const end = tokenExpiry(token ?? undefined)

    if (token && end !== undefined && end > now) return { type: "token", token, from: "cookie" }
  } catch {
    // Without storage no token was kept.
  }
}

function forgetKeptToken() {
  try {
    localStorage.removeItem(KEPT)
  } catch {
    // Without storage no token was kept.
  }
}

/** Why the pairing link the page was opened with didn't sign in: the sign-in screen says it, else a toast does. */
export const [pageLinkError, setPageLinkError] = createSignal<string>()

/** Keeps the token with the page's server, or says why its pairing link didn't sign in. */
export function PageSignInKeeper(props: { url: string; signIn: PageSignIn }) {
  const servers = useServers()
  const global = useGlobal()
  const language = useLanguage()

  // A page that is signed in anyway shows no sign-in screen. Only once the server has answered is that known, and are
  // toasts shown.
  createEffect(() => {
    const title = pageLinkError()
    const server = servers.list.find(servers.current)

    if (!title || !server || !isServerHealthy(global.servers.health[ServerConnection.key(server)])) return
    setPageLinkError(undefined)
    showToast({ variant: "error", title })
  })

  onMount(() => {
    const signIn = props.signIn

    if (signIn.type !== "token")
      return void setPageLinkError(language.t(`server.connect.link.${signIn.type}`, { url: props.url }))

    // From here on the token is kept with the server's address, like that of a link pasted into the page.
    forgetKeptToken()
    const saved = servers.list.find((server) => server.type === "http" && server.http.url === props.url)

    // A password typed by hand stays over a legacy token; a newer or renewed token replaces an older or expired one.
    if (shouldKeepSavedPassword(signIn, saved?.type === "http" ? saved.http.password : undefined)) return
    servers.add({
      ...(saved?.type === "http" ? saved : { type: "http" }),
      http: { url: props.url, password: signIn.token },
    })
  })

  return null
}
