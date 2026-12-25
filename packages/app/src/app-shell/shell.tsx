import { createComputed, createEffect, createMemo, createSignal, on, onCleanup, onMount, untrack } from "solid-js"
import { useLocation, useNavigate } from "@solidjs/router"
import { useDialog } from "@opencode/ui/context/dialog"
import { ServerConnection, useServers } from "@/runtime/server/registry"
import { sessionHref } from "@/shell/routes/session"
import type { useLanguage } from "@/runtime/i18n/language"
import { hearShell, inAppShell, tellShell } from "./bridge"
import { stepBack, stepTo, type Steps } from "./steps"
import { showTextSize } from "./text-size"
import "./app-shell.css"

type Layer = { readonly open: () => boolean; readonly close: () => void }

const [layers, setLayers] = createSignal<readonly Layer[]>([])

/** Something over the chat that *back* closes first, such as a sheet or another view of the chat. */
export function createShellLayer(layer: Layer) {
  setLayers((all) => [...all, layer])
  onCleanup(() => setLayers((all) => all.filter((one) => one !== layer)))
}

/** Goes back as the phone's own *back* does: a step in this page, else out of the chat. */
export const goBack = () => runBack()

/** What a panel offers in place of a chat that can't be shown: a tab to close in a browser, the way back in the app. */
export function leavePanel(language: ReturnType<typeof useLanguage>, closeTab: () => void) {
  return inAppShell
    ? ({ icon: "arrow-left", label: language.t("common.goBack"), run: goBack } as const)
    : ({ icon: "close", label: language.t("session.error.notFound.closeTab"), run: closeTab } as const)
}

let runBack = () => tellShell({ type: "leave" })

/** The page's side of the app's bridge: *back* step by step, another chat, and the room the bars take. */
export function AppShellBridge() {
  const location = useLocation()
  const navigate = useNavigate()
  const dialog = useDialog()
  const servers = useServers()
  const [steps, setSteps] = createSignal<Steps>([])
  const root = document.documentElement

  root.dataset.appShell = ""
  showTextSize()
  createComputed(
    on(
      () => location.pathname,
      (path) => setSteps((all) => stepTo(all, path)),
    ),
  )

  const layer = createMemo(() => layers().findLast((one) => one.open()))
  const can = createMemo(() => !!dialog.active || !!layer() || stepBack(steps()) !== undefined)

  const back = () => {
    if (dialog.active) return dialog.close()
    const over = layer()

    if (over) return over.close()
    const path = stepBack(steps())

    if (path) return navigate(path, { replace: true })
    tellShell({ type: "leave" })
  }

  runBack = back

  const open = (chat: string) => {
    const server = servers.list.find(servers.current) ?? servers.list[0]

    if (!server) return
    const path = sessionHref(ServerConnection.key(server), chat)
    setSteps([path])
    navigate(path, { replace: true })
  }

  onMount(() => {
    onCleanup(
      hearShell((message) =>
        untrack(() => {
          if (message.type === "back") return back()

          if (message.type === "open") return open(message.chat)

          if (message.type !== "insets") return
          root.style.setProperty("--app-shell-top", `${message.top}px`)
          root.style.setProperty("--safe-area-inset-bottom", `${message.bottom}px`)
        }),
      ),
    )
    tellShell({ type: "ready" })
    createEffect(() => tellShell({ type: "back", can: can() }))
  })

  return null
}
