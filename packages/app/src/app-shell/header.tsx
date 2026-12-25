import { createMemo, For, Show } from "solid-js"
import { useNavigate } from "@solidjs/router"
import { Icon } from "@opencode/ui/icon"
import { IconButton } from "@opencode/ui/icon-button"
import { Loader } from "@opencode/ui/loader"
import { Menu } from "@opencode/ui/menu"
import { SessionProgressIndicatorV2 } from "@opencode/session-ui/v2/session-progress-indicator-v2"
import { useLanguage } from "@/runtime/i18n/language"
import type { MobileViews } from "@/runtime/plugin/mobile"
import { useServer } from "@/runtime/server/current"
import type { SessionModel } from "@/session/model"
import { sessionTitle } from "@/session/title"
import { displayName } from "@opencode/ui/project-avatar"
import { sessionHref } from "@/shell/routes/session"
import { createShellLayer, goBack } from "./shell"
import { setTextSize, TEXT_SIZES, textSize } from "./text-size"

const textSizeNames = {
  14: "session.app.textSize.small",
  16: "session.app.textSize.usual",
  18: "session.app.textSize.large",
  20: "session.app.textSize.larger",
} as const

/** While a chat's messages are on their way; it shows itself only once that takes a moment. */
export function AppChatWaiting() {
  const language = useLanguage()

  return (
    <div data-slot="app-chat-waiting" role="status" aria-label={language.t("common.loading")}>
      <Loader width={24} height={24} />
    </div>
  )
}

/** The chat's bar inside the app: back, whose chat it is, the way up from a helper, and the chat's other views. */
export function AppChatHeader(props: {
  session: SessionModel
  views: MobileViews
  current: string
  onSelect: (key: string) => void
}) {
  const language = useLanguage()
  const navigate = useNavigate()
  const server = useServer()
  const info = () => props.session.data.info()
  const view = createMemo(() => (props.current === "session" ? undefined : props.views.find(props.current)))

  const others = createMemo(() => [
    ...props.views.tabs(),
    ...props.views.menu().filter((entry) => entry.mobile.kind === "menu"),
  ])

  const parent = createMemo(() => {
    const id = info()?.parentID

    return id ? { id, title: sessionTitle(server.ctx.data.session.get(id)?.title) } : undefined
  })

  const project = createMemo(() => {
    const session = info()
    const found = session && server.ctx.projects.forSession(session)

    return found && displayName(found)
  })

  const running = () => {
    const id = info()?.id

    return !!id && server.ctx.data.session.status(id) === "running"
  }

  createShellLayer({ open: () => !!view(), close: () => props.onSelect("session") })

  return (
    <header data-slot="app-chat-header">
      <IconButton
        icon={<Icon name="arrow-left" />}
        variant="ghost-muted"
        class="size-11 rounded-lg"
        aria-label={language.t("common.goBack")}
        onClick={goBack}
      />
      <div data-slot="app-chat-names">
        <h1 dir="auto">{view()?.mobile.title ?? sessionTitle(info()?.title) ?? language.t("session.tab.session")}</h1>
        <Show when={parent()} fallback={<p dir="auto">{project()}</p>} keyed>
          {(up) => (
            <button
              type="button"
              dir="auto"
              onClick={() => navigate(sessionHref(server.key, up.id), { replace: true })}
            >
              <Icon name="arrow-up" />
              <span>{up.title ?? language.t("session.child.backToParent")}</span>
            </button>
          )}
        </Show>
      </div>
      <Show when={running()}>
        <SessionProgressIndicatorV2 class="shrink-0" />
      </Show>
      <Menu gutter={4} placement="bottom-end">
        <Menu.Trigger
          as={IconButton}
          icon={<Icon name="outline-dots" />}
          variant="ghost-muted"
          class="size-11 rounded-lg"
          aria-label={language.t("common.moreOptions")}
        />
        <Menu.Portal>
          <Menu.Content data-slot="app-chat-menu">
            <Show when={view()}>
              <Menu.Item onSelect={() => props.onSelect("session")}>{language.t("session.tab.session")}</Menu.Item>
            </Show>
            <For each={others()}>
              {(entry) => <Menu.Item onSelect={() => props.onSelect(entry.key)}>{entry.mobile.title}</Menu.Item>}
            </For>
            <Menu.Separator />
            <Menu.RadioGroup value={String(textSize())} onChange={(value) => setTextSize(Number(value))}>
              <Menu.GroupLabel>{language.t("session.app.textSize")}</Menu.GroupLabel>
              <For each={TEXT_SIZES}>
                {(size) => (
                  <Menu.RadioItem value={String(size)} closeOnSelect={false}>
                    <span style={{ "font-size": `${size}px` }}>{language.t(textSizeNames[size])}</span>
                  </Menu.RadioItem>
                )}
              </For>
            </Menu.RadioGroup>
          </Menu.Content>
        </Menu.Portal>
      </Menu>
    </header>
  )
}
