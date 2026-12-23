import { useI18n } from "@opencode/ui/context/i18n"
import type { EarlierMessages } from "@opencode/util/earlier-messages"
import { For, Show } from "solid-js"

/** The earlier messages kept after a summary: the person's own, then those of others under a heading of their own. */
export function EarlierMessageLists(props: { earlier: ReturnType<typeof EarlierMessages.split> }) {
  const i18n = useI18n()

  return (
    <>
      <EarlierMessageList heading={i18n.t("ui.messagePart.compaction.earlier")} entries={props.earlier?.person ?? []} />
      <EarlierMessageList
        heading={i18n.t("ui.messagePart.compaction.earlier.others")}
        entries={props.earlier?.others ?? []}
      />
    </>
  )
}

/** One line per message, `n. text` or `n. sender: text`, and per gap, `n–m: see the summary`. */
function EarlierMessageList(props: { heading: string; entries: ReadonlyArray<EarlierMessages.Entry> }) {
  const i18n = useI18n()

  const label = (entry: EarlierMessages.Entry) => {
    if (entry.type === "gap")
      return i18n.t(
        entry.from === entry.to ? "ui.messagePart.compaction.earlier.gapOne" : "ui.messagePart.compaction.earlier.gap",
        { from: entry.from, to: entry.to },
      )

    if (entry.from) return i18n.t("ui.messagePart.compaction.earlier.messageFrom", { n: entry.n, from: entry.from })

    return i18n.t("ui.messagePart.compaction.earlier.message", { n: entry.n })
  }

  return (
    <Show when={props.entries.length > 0}>
      <div data-slot="session-compaction-earlier" class="mt-3 text-[13px] leading-text-compact">
        <div class="text-v2-text-text-base">{props.heading}</div>
        <ol class="mt-1 flex flex-col gap-1">
          <For each={props.entries}>
            {(entry) => (
              <li class="flex gap-2">
                <span class="shrink-0 tabular-nums text-v2-text-text-faint">{label(entry)}</span>
                <span
                  class={
                    entry.type === "message" ? "min-w-0 break-words text-v2-text-text-base" : "text-v2-text-text-faint"
                  }
                >
                  {entry.type === "message" ? entry.text : i18n.t("ui.messagePart.compaction.earlier.gapText")}
                </span>
              </li>
            )}
          </For>
        </ol>
      </div>
    </Show>
  )
}
