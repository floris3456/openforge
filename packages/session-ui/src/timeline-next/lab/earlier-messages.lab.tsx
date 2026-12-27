import { createMemo, Show } from "solid-js"
import type { SessionDocument } from "../../document"
import { compactionManualDocument } from "../../lab/current-session-fixtures"
import { CurrentSessionProviders } from "../../lab/current-session-lab"
import { timelinePresets } from "../../timeline/detail"
import { SessionTimeline } from "../../timeline/session-timeline"
import { NextSessionTimeline } from "./session-timeline"

/** The earlier messages kept after a summary, in either timeline: the person's own, and those of others by themselves. */
export default {
  title: "OpenCode/Timeline/Earlier messages",
  id: "timeline-earlier-messages",
  parameters: { layout: "fullscreen" },
}

const personMessages = [
  "<earlier-user-messages>",
  '<message n="1">Is the map ready for Friday?</message>',
  '<gap from="2" to="4">see the summary</gap>',
  "</earlier-user-messages>",
].join("\n")

const otherMessages = [
  "<earlier-agent-messages>",
  "Sent to this chat by other agents and by scripts, not by the person:",
  '<message n="1" from="agent">Draw the harbour map: the quays first, then the depths.</message>',
  '<message n="2" from="script">Is a depth older than a week?</message>',
  "</earlier-agent-messages>",
].join("\n")

const kept = {
  both: [personMessages, otherMessages],
  person: [personMessages],
  others: [otherMessages],
}

const markedSummary = [
  "<summary>",
  "## TheorySnap planner handoff summary: 27 Dec 2026, about 12:42 CET (unverified; check what matters)",
  "",
  "- **Goal:** every card has its picture.",
  "- **Next:** the map of the harbour.",
  "</summary>",
].join("\n")

type KeptArgs = {
  lists: keyof typeof kept
  reason: "auto" | "manual"
  timeline: "current" | "next"
  /** A stored summary whose writer copied the marker round the last one, in place of the document's own. */
  marked: boolean
}

export const AfterSummary = {
  args: { lists: "both", reason: "manual", timeline: "next", marked: false } satisfies KeptArgs,
  argTypes: {
    lists: { options: Object.keys(kept) },
    reason: { options: ["auto", "manual"] },
    timeline: { options: ["current", "next"] },
  },
  render: (args: KeptArgs) => {
    const document = createMemo(
      () =>
        ({
          ...compactionManualDocument,
          messages: compactionManualDocument.messages.map((message) =>
            message.type === "compaction" && message.status === "completed"
              ? {
                  ...message,
                  reason: args.reason,
                  summary: [args.marked ? markedSummary : message.summary, ...kept[args.lists]].join("\n\n"),
                }
              : message,
          ),
        }) satisfies SessionDocument,
    )

    return (
      <section class="mx-auto flex w-full max-w-[600px] flex-col p-6">
        <CurrentSessionProviders document={document()}>
          <Show when={args.timeline === "next"} fallback={<SessionTimeline document={document()} />}>
            <NextSessionTimeline document={document()} timelineDetail={timelinePresets[0].value} />
          </Show>
        </CurrentSessionProviders>
      </section>
    )
  },
}
