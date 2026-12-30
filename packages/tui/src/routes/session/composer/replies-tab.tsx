import { TextAttributes } from "@opentui/core"
import { ReplyHeader } from "@opencode/util/reply-header"
import { createMemo } from "solid-js"
import { useData } from "../../../context/data"
import { useThemes } from "../../../context/theme"
import { useNamedLine } from "../../../names/line"
import { labelled } from "../../../replies/list"
import { openReplies } from "../../../replies/show"
import { cut } from "../../../review/parts"
import { useDialog } from "../../../ui/dialog"
import { useAge } from "../../../util/age"
import { REPLY_COLOURS, useReplyChat } from "../reply-header"
import { useComposerTab } from "./context"
import { ListTab, rowWeight } from "./list-tab"

const WIDEST = Math.max(...Object.values(ReplyHeader.LABELS).map((label) => label.length))

/** openforge: the chat's replies that carry a label, of the messages this TUI holds. */
export function RepliesTab(props: { sessionID: string }) {
  const composer = useComposerTab()
  const data = useData()
  const { mode } = useThemes()
  const dialog = useDialog()
  const named = useNamedLine()
  const chat = useReplyChat(() => props.sessionID)
  const age = useAge(() => composer.active("replies"))
  const replies = createMemo(() =>
    composer.active("replies") ? labelled(data.session.message.list(props.sessionID), chat()) : [],
  )
  return (
    <ListTab
      tab="replies"
      label="Replies"
      command="reply"
      entries={replies()}
      empty="No replies with a label"
      open={(reply) => {
        composer.close()
        openReplies(dialog, { sessionID: props.sessionID, on: reply.id })
      }}
      help={(reply) => ({ title: ReplyHeader.LABELS[reply.kind], help: reply.text })}
    >
      {(reply, ink) => (
        <>
          <text
            fg={ink.active() ? ink.fg() : REPLY_COLOURS[mode()][reply.kind]}
            attributes={TextAttributes.BOLD}
            wrapMode="none"
            flexShrink={0}
          >
            {ReplyHeader.LABELS[reply.kind].padEnd(WIDEST)}
          </text>
          <box flexGrow={1} minWidth={0} flexDirection="row">
            <text fg={ink.fg()} attributes={rowWeight(ink)} wrapMode="none">
              {cut(named(props.sessionID, reply.line), ink.width() - WIDEST - age(reply.at).length - 2)}
            </text>
          </box>
          <text fg={ink.soft()} wrapMode="none" flexShrink={0}>
            {age(reply.at)}
          </text>
        </>
      )}
    </ListTab>
  )
}
