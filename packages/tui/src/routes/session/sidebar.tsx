import { useData } from "../../context/data"
import { useLocal } from "../../context/local"
import { PACER_PROVIDER } from "../../context/pacer"
import { createMemo, Show } from "solid-js"
import { useTheme } from "../../context/theme"
import { useConfig } from "../../config"
import { Slot } from "../../plugin/render"
import { withTimestampedFallback } from "@opencode/util/session-title-fallback"
import { TextAttributes } from "@opentui/core"
import "../../component/title-shimmer"

import { getScrollAcceleration } from "../../util/scroll"
import { PacerResets } from "../../pacer/resets"
import { PacerUsage } from "../../pacer/usage"
import { SidebarQuestions } from "../../replies/sidebar"
import { SidebarReview } from "../../review/sidebar"
import { SidebarTasks } from "../../review/tasks"
import { useTitleColour } from "../../pacer/title-colour"
import { sidebarModel } from "./sidebar-model"
import { SnoozeLines } from "./snooze"
import { clock, usePlace } from "../../component/place"
import { FilePath } from "../../ui/file-path"

/** `width`: the columns it is shown at (component/sidebar-width.tsx). */
export function Sidebar(props: { sessionID: string; width: number }) {
  const data = useData()
  const local = useLocal()
  const theme = useTheme()
  const config = useConfig().data
  const titleColour = useTitleColour()
  const session = createMemo(() => data.session.get(props.sessionID))
  const scrollAcceleration = createMemo(() => getScrollAcceleration(config))
  // openforge (workspace spec `docs/specs/enter-remote-folder.md`, section 8): two lines while the chat is inside a
  // folder on a machine, none at home.
  const place = usePlace(() => props.sessionID)
  const pacerModel = () => {
    const model = sidebarModel({
      session: session(),
      messages: () => data.session.message.list(props.sessionID),
      picked: local.model.current(),
    })
    return model?.providerID === PACER_PROVIDER ? model.id : undefined
  }

  return (
    <Show when={session()}>
      <box
        backgroundColor={theme.background.raised.base}
        width={props.width}
        height="100%"
        paddingTop={1}
        paddingBottom={1}
        paddingLeft={2}
        paddingRight={2}
        position="relative"
      >
        <box flexShrink={0} paddingRight={2} paddingBottom={1}>
          <title_shimmer
            fg={titleColour(props.sessionID, theme.background.raised.base) ?? theme.text.base}
            rename={{
              pending: data.session.title.pending(props.sessionID),
              title: withTimestampedFallback(session()),
            }}
            enabled={config.animations ?? true}
            backdrop={theme.background.raised.base}
            attributes={
              data.session.title.pending(props.sessionID) && config.animations === false
                ? TextAttributes.DIM
                : TextAttributes.BOLD
            }
          >
            {withTimestampedFallback(session())}
          </title_shimmer>
          <Show when={place()}>
            {(value) => (
              <>
                <text
                  id="sidebar.place"
                  wrapMode="none"
                  truncate
                  fg={
                    value().down === undefined
                      ? (titleColour(props.sessionID, theme.background.raised.base) ?? theme.text.base)
                      : theme.text.feedback.error.base
                  }
                >
                  {[
                    `⇄ ${value().machine}`,
                    value().project?.name,
                    value().down === undefined ? undefined : `down since ${clock(value().down!)}`,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </text>
                <FilePath value={value().folder} maxWidth={Math.max(8, props.width - 6)} fg={theme.text.muted} />
              </>
            )}
          </Show>
        </box>
        <scrollbox
          flexGrow={1}
          minHeight={0}
          scrollAcceleration={scrollAcceleration()}
          // The sidebar only scrolls vertically; a horizontal bar steals a row during initial layout.
          horizontalScrollbarOptions={{ visible: false }}
          verticalScrollbarOptions={{
            // Use the content's reserved right padding instead of changing its width when the bar toggles.
            position: "absolute",
            right: 0,
            top: 0,
            width: 1,
            height: "100%",
            trackOptions: {
              backgroundColor: theme.background.raised.base,
              foregroundColor: theme.scrollbar.base,
            },
          }}
        >
          <box flexShrink={0} gap={1} paddingRight={1}>
            <SnoozeLines sessionID={props.sessionID} />
            <PacerUsage sessionID={props.sessionID} model={pacerModel()} />
            <PacerResets />
            <box>
              <SidebarReview sessionID={props.sessionID} />
              <SidebarQuestions sessionID={props.sessionID} />
            </box>
            <Slot path="sidebar.content" input={{ sessionID: props.sessionID }} />
            {/* Last, as it can be hundreds of lines long: what stands under it would be out of sight. */}
            <SidebarTasks sessionID={props.sessionID} />
          </box>
        </scrollbox>

        <box flexShrink={0} gap={1} paddingTop={1}>
          <Slot path="sidebar.footer" input={{ sessionID: props.sessionID }} />
        </box>
      </box>
    </Show>
  )
}
