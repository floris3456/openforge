import type { SessionInboxEnqueued, SessionMessageAssistant, SessionMessageInfo } from "@opencode/client"
import { batch, createEffect, createMemo, on, onCleanup, type Accessor } from "solid-js"
import { createStore, produce, reconcile, unwrap } from "solid-js/store"
import { useConfig } from "../../config"
import { useData } from "../../context/data"
import { useClient } from "../../context/client"
import {
  append,
  completePrevious,
  groupRefs,
  instructionPaths,
  messagePath,
  partitionPending,
  partPath,
  projectEntries,
  type AppendPart,
  type CacheUsage,
  type PartRef,
  type ProjectionEntry,
  type SessionRow,
  type Verbosity,
  defaultVerbosity,
} from "./grouping/session"
import { groupID } from "./anchors"
import { stepGoes, thinkingStep, thoughtShows, UNSEEN_THOUGHT, unseenThought } from "./thoughts"
export type { CacheUsage, PartRef, SessionRow } from "./grouping/session"

/**
 * A page boundary can cut a group in half, which would show a partial summary and
 * give the group a provisional ID (derived from its first part). While the oldest
 * row is a group, keep loading older pages until something precedes it.
 */
export async function completeGroupBoundary(input: {
  rows: readonly SessionRow[]
  messages: () => number
  more: () => boolean
  loadMore: () => Promise<void>
  active: () => boolean
}) {
  while (input.active() && input.rows[0]?.type === "group" && input.more()) {
    const before = input.messages()
    await input.loadMore()
    // A page that adds nothing would otherwise loop forever.
    if (input.messages() === before) return
  }
}

export function createSessionRows(
  sessionID: Accessor<string>,
  onSynced?: (sessionID: string) => void,
  beforePublish?: () => void,
  onRebuilt?: (delta: number) => void,
) {
  const data = useData()
  const client = useClient()
  const config = useConfig()
  // openforge: the rows live under a key. Solid unwraps a whole root array on each write to it, even one that
  // changes nothing, which made every streamed delta walk every row of a long chat.
  const [state, setState] = createStore<{ list: (SessionRow & { key?: string })[] }>({ list: [] })
  const rows = state.list
  const setRows = (update: (rows: (SessionRow & { key?: string })[]) => (SessionRow & { key?: string })[]) =>
    setState("list", update)
  // openforge: the parts that have a row, so a delta to a part already shown writes nothing.
  const shown = new Set<string>()
  const revertBoundary = () => data.session.get(sessionID())?.revert?.messageID
  const turnTokens = () => Boolean(config.data.debug?.turn_tokens)
  const verbosity = () => config.data.session?.verbosity ?? defaultVerbosity

  const goes = (message: SessionMessageAssistant) => stepGoes(data, sessionID(), message)

  function reduce() {
    const messages = data.session.message.list(sessionID())
    const inputs = new Set(data.session.input.list(sessionID()))
    const pending = data.session.pending.list(sessionID())
    const queued = new Set(
      pending.flatMap((item) => (item.type === "user" && item.delivery === "queue" ? [item.id] : [])),
    )
    const visible = queued.size === 0 ? messages : messages.filter((message) => !queued.has(message.id))
    const boundary = revertBoundary()
    // IDs don't follow the transcript: a queued or steered prompt keeps the ID it was admitted with and moves to the end
    // on delivery, so hide from the boundary's place. Only a boundary that isn't loaded falls back to IDs.
    const cut = boundary ? visible.findIndex((message) => message.id === boundary) : -1
    const shown = !boundary
      ? visible
      : cut === -1
        ? visible.filter((message) => message.id < boundary)
        : visible.slice(0, cut)
    const live = thinkingStep(data.session.thinking(sessionID()))
    const kept = shown.filter((message) => message.id !== live?.id)
    const rows = reduceSessionRows(live ? [...kept, live] : kept, inputs, turnTokens(), verbosity(), goes)
    partitionPending(rows, pendingPermissions())
    const position = rows.findIndex((row) => row.type === "message" && inputs.has(row.messageID))
    rows.splice(
      position === -1 ? rows.length : position,
      0,
      ...pending
        .filter((item) => item.type === "compaction")
        .map((item): SessionRow => ({ type: "compaction-queued", inboxID: item.id })),
    )
    return rows
  }

  // Rows have no `id`, Solid's default reconcile key. Matching by position instead would move every
  // row into another store object whenever older history is prepended, remounting the whole transcript.
  // Rows inserted live carry no key, so key the current rows too before matching.
  function rebuild() {
    const before = rows.length
    batch(() => {
      setRows(
        produce((draft) => {
          draft.forEach((row) => {
            row.key = rowKey(row)
          })
        }),
      )
      setRows(
        reconcile(
          reduce().map((row) => ({ ...row, key: rowKey(row) })),
          { key: "key" },
        ),
      )
      onRebuilt?.(rows.length - before)
    })
    shown.clear()
    unwrap(rows).forEach((row) => {
      if (row.type === "part") shown.add(partKey(row.ref))
      if (row.type === "group") groupRefs(row, true).forEach((ref) => shown.add(partKey(ref)))
    })
  }

  function pendingPermissions() {
    return new Set(
      (data.session.permission.list(sessionID()) ?? []).flatMap((request) =>
        request.source?.type === "tool" ? [request.source.id] : [],
      ),
    )
  }

  createEffect(() => {
    const pending = pendingPermissions()
    setRows(
      produce((draft) => {
        partitionPending(draft, pending)
      }),
    )
  })

  createEffect(
    on([sessionID, () => client.connection.status()], ([id, status]) => {
      if (status !== "connected") return
      rebuild()
      void data.session.pending.sync(id).catch(() => undefined)
      void data.session.message
        .sync(id)
        .then(async () => {
          if (sessionID() !== id) return
          rebuild()
          // Restoration waits for complete boundary groups so saved group IDs resolve.
          await completeGroupBoundary({
            rows,
            messages: () => data.session.message.list(id).length,
            more: () => data.session.message.more(id),
            loadMore: () => data.session.message.loadMore(id, { beforePublish }),
            active: () => sessionID() === id,
          }).catch(() => undefined)
          if (sessionID() === id) onSynced?.(id)
        })
        .catch(() => undefined)
    }),
  )

  // Re-reduce when the revert boundary changes (stage/clear/commit). These reactions defer
  // their first run: the mount effect above has already reduced the same state.
  createEffect(on(revertBoundary, rebuild, { defer: true }))

  createEffect(
    on(
      () =>
        data.session.pending.list(sessionID()).flatMap((item) => {
          if (item.type === "compaction") return [`${item.id}:compaction`]
          if (item.type === "user" && item.delivery === "queue") return [`${item.id}:queue`]
          return []
        }),
      rebuild,
      { defer: true },
    ),
  )

  // openforge: rebuilds only when the messages that shape the rows change, and not for those that the live appends
  // below have already shown. A rebuild reduces every message, and it ran for each new assistant message.
  // The oldest message held counts too: older steps read from a long turn come without a prompt among them.
  const shape = createMemo(
    () => {
      const messages = data.session.message.list(sessionID())
      return [`oldest ${messages[0]?.id}`, ...messages.flatMap((message) => shapeOf(message, sessionID()))]
    },
    [],
    { equals: (previous, next) => previous.length === next.length && previous.every((item, i) => item === next[i]) },
  )
  createEffect(
    on(
      shape,
      (next, previous) => {
        if (previous && appendedOnly(previous, next)) return
        rebuild()
      },
      { defer: true },
    ),
  )

  function shapeOf(message: SessionMessageInfo, id: string) {
    if (message.type === "user" || message.type === "synthetic")
      return [
        [
          message.type,
          message.id,
          message.time.created,
          data.session.input.has(id, message.id) ? "input" : "",
          instructionPaths(message).length ? "instructions" : "",
        ].join(" "),
      ]
    if (message.type === "compaction")
      return [["compaction", message.id, message.time.created, message.status].join(" ")]
    if (message.type === "idle")
      return [["idle", message.id, message.time.created, message.error ? "error" : ""].join(" ")]
    return []
  }

  // New messages at the end that change no row, or whose row an append below has already placed where a rebuild
  // would: an idle marker without an error, and a prompt or note that has its row.
  function appendedOnly(previous: string[], next: string[]) {
    if (next.length <= previous.length || previous.some((item, i) => item !== next[i])) return false
    const current = unwrap(rows)
    return next.slice(previous.length).every((item) => {
      const [type, messageID, , flag, instructions] = item.split(" ")
      if (type === "idle") return flag !== "error" && !turnTokens()
      if (instructions || (type === "user" && flag !== "input")) return false
      return (
        (type === "user" || type === "synthetic") &&
        current.some((row) => row.type === "message" && row.messageID === messageID)
      )
    })
  }

  createEffect(on([turnTokens, verbosity], rebuild, { defer: true }))

  // openforge: the step that thinks before it has a message, as it goes, or as the connection's snapshot says: this
  // screen may have opened in the middle of it.
  createEffect(
    on(
      () => data.session.thinking(sessionID())?.assistantMessageID,
      (messageID, previous) => {
        if (messageID) {
          removeFooter(messageID)
          return appendPart({ messageID, partID: UNSEEN_THOUGHT }, { type: "reasoning" })
        }
        if (previous && !step(previous)) rebuild()
      },
      { defer: true },
    ),
  )
  // A step that a stopped service left without an end goes on no more, and its thought without words has no row.
  createEffect(
    on(
      () => data.session.status(sessionID()),
      () => {
        const last = data.session.message.list(sessionID()).findLast((message) => message.type === "assistant")
        if (last && last.time.completed === undefined) rebuild()
      },
      { defer: true },
    ),
  )

  // openforge: the appends read the plain rows; reading them through the draft goes through a proxy for each row.
  const appendMessage = (messageID: string) =>
    setRows(
      produce((draft) => {
        const current = unwrap(draft)
        if (current.some((row) => row.type === "message" && row.messageID === messageID)) return
        const pending = isPending(messageID)
        const message = data.session.message.get(sessionID(), messageID)
        const index =
          message?.type === "compaction" && pending
            ? queuedStart(current)
            : pending
              ? current.length
              : queuedStart(current)
        if (!pending) completePrevious(draft, index)
        draft.splice(index, 0, { type: "message", messageID })
      }),
    )

  const appendPart = (ref: PartRef, part: AppendPart) => {
    if (!shown.has(partKey(ref))) {
      shown.add(partKey(ref))
      setRows(produce((draft) => append(draft, ref, part, queuedStart(unwrap(draft)), verbosity())))
      return
    }
    if (part.type !== "reasoning" || part.time?.completed === undefined) return
    const index = unwrap(rows).findIndex(
      (row) =>
        row.type === "group" &&
        row.kind === "reasoning" &&
        !row.completed &&
        groupRefs(row).some((item) => item.messageID === ref.messageID && item.partID === ref.partID),
    )
    if (index === -1) return
    setState(
      "list",
      index,
      produce((row) => {
        if (row.type === "group") row.completed = true
      }),
    )
  }

  const step = (messageID: string) => {
    const message = data.session.message.get(sessionID(), messageID)
    return message?.type === "assistant" ? message : undefined
  }
  const hasUnseen = (messageID: string) => {
    const message = step(messageID)
    return message !== undefined && unseenThought(message, goes(message)) !== undefined
  }
  /** Whether a row stands for a thought the step turned out not to have, or that ended with it, unseen. */
  const lostThought = (messageID: string) => {
    if (shown.has(partKey({ messageID, partID: UNSEEN_THOUGHT })) && !hasUnseen(messageID)) return true
    const message = step(messageID)
    if (!message) return false
    return message.content
      .filter((part) => part.type === "reasoning")
      .some(
        (part, index) =>
          shown.has(partKey({ messageID, partID: `reasoning:${index}` })) &&
          !thoughtShows(part, message, goes(message)),
      )
  }

  const appendFooter = (messageID: string) =>
    setRows(
      produce((draft) => {
        const current = unwrap(draft)
        if (current.some((row) => row.type === "assistant-footer" && row.messageID === messageID)) return
        const index = queuedStart(current)
        completePrevious(draft, index)
        draft.splice(index, 0, { type: "assistant-footer", messageID })
      }),
    )

  const removeFooter = (messageID: string) =>
    setRows(
      produce((draft) => {
        const index = unwrap(draft).findIndex((row) => row.type === "assistant-footer" && row.messageID === messageID)
        if (index !== -1) draft.splice(index, 1)
      }),
    )

  const isPending = (messageID: string) => {
    const message = data.session.message.get(sessionID(), messageID)
    if (message?.type === "user" || message?.type === "synthetic") return data.session.input.has(sessionID(), messageID)
    return message?.type === "compaction" && message.status === "running"
  }

  const queuedStart = (rows: SessionRow[]) => {
    const index = rows.findIndex(
      (row) => row.type === "compaction-queued" || (row.type === "message" && isPending(row.messageID)),
    )
    return index === -1 ? rows.length : index
  }

  const message = (event: { id: string; data: { sessionID: string } }) => {
    if (event.data.sessionID === sessionID()) appendMessage(event.id.replace(/^evt_/, "msg_"))
  }
  const input = (event: SessionInboxEnqueued) => {
    if (
      event.data.sessionID === sessionID() &&
      (event.data.item.type === "user" ||
        (event.data.item.type === "synthetic" && event.data.item.payload.description?.trim()))
    )
      appendMessage(event.data.inboxID)
  }
  const subscriptions = [
    data.on("session.inbox.enqueued", input),
    data.on("session.compaction.started", (event) => {
      if (event.data.sessionID === sessionID()) appendMessage(event.data.inputID ?? event.id.replace(/^evt_/, "msg_"))
    }),
    data.on("session.instructions.updated", message),
    data.on("session.synthetic", (event) => {
      if (event.data.sessionID === sessionID() && event.data.description?.trim())
        appendMessage(event.id.replace(/^evt_/, "msg_"))
    }),
    data.on("session.shell.started", message),
    data.on("session.agent.selected", message),
    data.on("session.model.selected", message),
    data.on("session.text.delta", (event) => {
      if (event.data.sessionID === sessionID() && event.data.delta.trim())
        appendPart({ messageID: event.data.assistantMessageID, partID: `text:${event.data.ordinal}` }, { type: "text" })
    }),
    data.on("session.text.ended", (event) => {
      if (event.data.sessionID === sessionID() && event.data.text.trim())
        appendPart({ messageID: event.data.assistantMessageID, partID: `text:${event.data.ordinal}` }, { type: "text" })
    }),
    // openforge: a thought has its row from its first moment, before any text of it.
    data.on("session.reasoning.started", (event) => {
      if (event.data.sessionID !== sessionID()) return
      const messageID = event.data.assistantMessageID
      // Its own row takes the place of the one that stood for it.
      if (shown.has(partKey({ messageID, partID: UNSEEN_THOUGHT })) && !hasUnseen(messageID)) return rebuild()
      appendPart({ messageID, partID: `reasoning:${event.data.ordinal}` }, { type: "reasoning" })
    }),
    data.on("session.reasoning.delta", (event) => {
      if (event.data.sessionID === sessionID() && event.data.delta.trim())
        appendPart(
          { messageID: event.data.assistantMessageID, partID: `reasoning:${event.data.ordinal}` },
          { type: "reasoning" },
        )
    }),
    data.on("session.reasoning.ended", (event) => {
      if (event.data.sessionID === sessionID())
        appendPart(
          { messageID: event.data.assistantMessageID, partID: `reasoning:${event.data.ordinal}` },
          { type: "reasoning", time: { completed: event.created } },
        )
    }),
    data.on("session.tool.input.started", (event) => {
      if (event.data.sessionID === sessionID())
        appendPart(
          { messageID: event.data.assistantMessageID, partID: event.data.id },
          { type: "tool", name: event.data.name },
        )
    }),
    data.on("session.retry.scheduled", (event) => {
      if (event.data.sessionID !== sessionID()) return
      if (lostThought(event.data.assistantMessageID)) return rebuild()
      appendFooter(event.data.assistantMessageID)
    }),
    data.on("session.step.started", (event) => {
      if (event.data.sessionID !== sessionID()) return
      removeFooter(event.data.assistantMessageID)
      if (event.data.thinking !== undefined)
        appendPart({ messageID: event.data.assistantMessageID, partID: UNSEEN_THOUGHT }, { type: "reasoning" })
    }),
    data.on("session.step.ended", (event) => {
      if (event.data.sessionID === sessionID() && lostThought(event.data.assistantMessageID)) rebuild()
      if (event.data.sessionID !== sessionID() || ["tool-calls", "unknown"].includes(event.data.finish)) return
      appendFooter(event.data.assistantMessageID)
      if (turnTokens()) rebuild()
    }),
    data.on("session.step.failed", (event) => {
      if (event.data.sessionID !== sessionID()) return
      if (lostThought(event.data.assistantMessageID)) rebuild()
      appendFooter(event.data.assistantMessageID)
      if (turnTokens()) rebuild()
    }),
  ]
  onCleanup(() => subscriptions.forEach((unsubscribe) => unsubscribe()))

  return rows
}

function partKey(ref: PartRef) {
  return `${ref.messageID}\n${ref.partID}`
}

function rowKey(row: SessionRow) {
  switch (row.type) {
    case "group":
      return groupID(row, 0)
    case "part":
      return JSON.stringify([row.type, row.ref.messageID, row.ref.partID])
    case "message":
    case "assistant-footer":
      return JSON.stringify([row.type, row.messageID])
    case "compaction-queued":
      return JSON.stringify([row.type, row.inboxID])
    case "turn-usage":
      return JSON.stringify([row.type, row.messageIDs[0]])
    default:
      return row satisfies never
  }
}

export function reduceSessionRows(
  messages: SessionMessageInfo[],
  inputs = new Set<string>(),
  turnTokens = false,
  verbosity: Verbosity = defaultVerbosity,
  goes: (message: SessionMessageAssistant) => boolean = () => true,
) {
  const isInput = (message: SessionMessageInfo) => inputs.has(message.id)
  const pendingCompactions = messages.filter((message) => message.type === "compaction" && message.status === "running")
  const pending = new Set([...pendingCompactions.map((message) => message.id), ...inputs])
  const usage = turnTokens
    ? { steps: [] as SessionMessageAssistant[], previousTurnCache: undefined as CacheUsage | undefined }
    : undefined
  // Without any idle marker, history predates markers and a turn ends with its terminal step.
  // With markers, steers keep the turn open, so usage accumulates until the marker closes it.
  const legacy = !messages.some((message) => message.type === "idle")
  const flushTurn = (rows: ProjectionEntry[]) => {
    if (!usage) return
    const steps = usage.steps.filter(hasTokenUsage)
    const last = steps.at(-1)
    usage.steps.length = 0
    if (!last) return
    rows.push({
      entry: {
        type: "turn-usage",
        messageIDs: steps.map((step) => step.id),
        ...(usage.previousTurnCache === undefined ? {} : { previousCache: usage.previousTurnCache }),
      },
    })
    usage.previousTurnCache = { read: last.tokens.cache.read, model: last.model }
  }
  // An execution failure that repeats the error of the turn's last step or compaction is already on screen.
  let shownError: SessionMessageAssistant["error"]
  const entries = [
    ...messages.filter((message) => !pending.has(message.id)),
    ...pendingCompactions,
    ...messages.filter(isInput),
  ].reduce<ProjectionEntry[]>((rows, message) => {
    if (message.type !== "assistant") {
      if (message.type === "idle") {
        if (message.error && (message.error.type !== shownError?.type || message.error.message !== shownError.message))
          rows.push({ entry: { type: "message", messageID: message.id }, path: [], closesPrevious: true })
        shownError = undefined
        flushTurn(rows)
        return rows
      }
      if (message.type === "synthetic" && !message.description?.trim()) return rows
      if (message.type === "compaction" && message.status !== "running")
        shownError = message.status === "failed" ? message.error : undefined
      if (message.type === "compaction" && message.status === "completed" && usage) usage.previousTurnCache = undefined
      rows.push({
        entry: { type: "message", messageID: message.id },
        path: messagePath(message, verbosity),
        closesPrevious: !pending.has(message.id),
      })
      return rows
    }
    usage?.steps.push(message)
    shownError = message.error
    const ordinals = { text: 0, reasoning: 0 }
    const unseen = unseenThought(message, goes(message))
    if (unseen)
      rows.push({
        entry: { type: "part", ref: { messageID: message.id, partID: UNSEEN_THOUGHT } },
        part: unseen,
        path: partPath(unseen, verbosity),
      })
    message.content.forEach((part) => {
      const partID = part.type === "tool" ? part.id : `${part.type}:${ordinals[part.type]++}`
      if (part.type === "text" && !part.text.trim()) return
      if (part.type === "reasoning" && !thoughtShows(part, message, goes(message))) return
      rows.push({
        entry: { type: "part", ref: { messageID: message.id, partID } },
        part,
        path: partPath(part, verbosity),
      })
    })
    const terminal = (message.finish && !["tool-calls", "unknown"].includes(message.finish)) || message.error
    if (terminal || message.retry) {
      rows.push({ entry: { type: "assistant-footer", messageID: message.id } })
    }
    if (terminal && legacy) flushTurn(rows)
    return rows
  }, [])
  return projectEntries(entries)
}

export function cacheReuseDrop(previous: CacheUsage | undefined, current: CacheUsage) {
  if (previous === undefined) return
  if (
    previous.model.providerID !== current.model.providerID ||
    previous.model.id !== current.model.id ||
    previous.model.variant !== current.model.variant
  )
    return
  const drop = previous.read - current.read
  // OpenAI cache reads can move between one and two 1,024-token buckets without a material loss of reuse.
  if (current.model.providerID === "openai" && drop >= 1_024 && drop <= 2_048) return
  return drop > 0 ? drop : undefined
}

function hasTokenUsage(
  message: SessionMessageAssistant,
): message is SessionMessageAssistant & { tokens: NonNullable<SessionMessageAssistant["tokens"]> } {
  return message.tokens !== undefined && tokenTotal(message.tokens) > 0
}

function tokenTotal(tokens: NonNullable<SessionMessageAssistant["tokens"]>) {
  return tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write
}

export function messageBoundaryIDs(rows: SessionRow[], messages: SessionMessageInfo[]) {
  const byID = new Map(messages.map((message) => [message.id, message]))
  const seen = new Set<string>()
  return rows.map((row) => {
    const id = rowBoundaryMessageID(row, (messageID) => byID.get(messageID))
    if (!id || seen.has(id)) return undefined
    seen.add(id)
    return id
  })
}

export function sessionRowID(row: SessionRow, boundaryID?: string) {
  if (boundaryID) return boundaryID
  if (row.type === "part") return `session-part:${row.ref.messageID}:${row.ref.partID}`
}

export function rowBoundaryMessageID(row: SessionRow, messages: (messageID: string) => SessionMessageInfo | undefined) {
  if (row.type === "message") {
    const message = messages(row.messageID)
    if (message?.type === "user" && message.text.trim()) return message.id
    return undefined
  }
  const messageID =
    row.type === "part"
      ? row.ref.messageID
      : row.type === "group"
        ? groupRefs(row)[0]?.messageID
        : row.type === "assistant-footer"
          ? row.messageID
          : row.type === "turn-usage"
            ? row.messageIDs[0]
            : undefined
  if (!messageID) return undefined
  const message = messages(messageID)
  if (message?.type === "assistant") return message.id
}

export function resolvePart(message: SessionMessageAssistant, partID: string) {
  if (partID === UNSEEN_THOUGHT) return unseenThought(message)
  const tool = message.content.find((part) => part.type === "tool" && part.id === partID)
  if (tool) return tool
  const match = /^(text|reasoning):(\d+)$/.exec(partID)
  if (!match) return
  const ordinal = Number(match[2])
  return message.content.filter((part) => part.type === match[1])[ordinal]
}
