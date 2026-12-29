import type {
  ExperimentalPacerChatIdentityInput,
  PacerAccounts,
  PacerBadge,
  PacerChat,
  PacerFeatures,
  PacerModels,
  PacerNotice,
  PacerPromptChange,
  PacerRequest,
  PacerRequests,
  PacerSettings,
  PacerStatus,
} from "@opencode/client"
import { promptless } from "@opencode/schema/pacer"
import { SystemClock, type Clock, type TimerHandle } from "@opentui/core"
import { useKeyboard, useRenderer } from "@opentui/solid"
import {
  batch,
  createContext,
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
  untrack,
  useContext,
  type Accessor,
  type ParentProps,
} from "solid-js"
import { createStore, reconcile, unwrap } from "solid-js/store"
import { useConfig } from "../config"
import { PacerSwitches } from "../pacer/switches"
import { ReviewProvider } from "../review/store"
import { useClient } from "./client"
import { useData } from "./data"
import { useEvent } from "./event"
import { useRoute } from "./route"

// The TUI's one store of what CLIProxyPacer (CPP) says, read through the service's `pacer.*` routes and kept current
// by its `pacer.*` events (spec cliproxypacer-step-1, sections 4, 5 and 7). It costs nothing without CPP: until the
// status says CPP is set up and the shown chat is on it, nothing is read, ticked or drawn, and an event for another
// chat costs one comparison. What is the service's, not a chat's, is read once CPP is set up, whatever chat shows: the
// accounts, the providers serving each model (spec cliproxypacer-usage-meters), and the cache notices of every chat
// (spec cliproxypacer-cache-notices). Instant screens come from holding
// data before it is asked for: the shown chat's view and the first page of its requests for both filters are read when
// the chat is shown, never when a key opens a screen, and what changed is read ahead for each first page's newest row
// (where the Requests tab opens) and for every miss held, while this terminal has the focus.

/** The provider CPP's models are under (part 1, `PacerEndpoint.id`). */
export const PACER_PROVIDER = "cliproxypacer"

export type PacerFilter = "all" | "misses"

/** Chats whose view and pages stay held once they are no longer shown, to show them at once on going back. */
const HELD_CHATS = 8
/** What-changed answers held, by request ID, besides those of the misses the held pages list. */
const HELD_PROMPTS = 200
/**
 * Rows a held page keeps while its chat's Requests tab is closed: past them, its next update cuts it to its newest
 * `KEPT_ROWS`, and the misses it no longer lists let their answers go (task cgqpgvt6vs8f: every row a shown chat
 * received stayed held, about 1 KB each). Only CPP's cursor goes on from a page's end, so the cut is where an answer of
 * that many rows ends.
 */
const HELD_ROWS = 200
const KEPT_ROWS = 100
/**
 * A held first page read again starts at its newest row this much older than its newest: CPP may refine a request's
 * verdict and cause just after listing it, so the rows of the last minute are read again with the new ones. In a busy
 * tree no row held may be that old: it then starts at the oldest, not at a whole first page (task 1wp5t5zfsv93).
 */
const REFINED = 60_000
/** Rows such a read may answer: as many as the service takes, since the last minute's can be more than a page. */
const UPDATE_ROWS = 500
/**
 * The least time between two reads of a list whose Requests tab is closed: the first new request after a quiet time is
 * read at once, those within this time after it in one read at its end, or as the tab opens.
 */
const CLOSED_READS = 5_000
/** What-changed reads ahead at once; a first page's newest row and one asked for now may run beside them. */
const PROMPT_READS = 3
/** Cache notices held, newest first: as many as the service holds. */
const HELD_NOTICES = 50

/** A value as read, with the connection's epoch it was read in: one read before CPP came back is stale. */
export interface Held<Value> {
  readonly value: Value
  readonly epoch: number
}

export interface PacerPage {
  readonly items: PacerRequest[]
  readonly cursor?: string
  readonly asOf: number
  readonly epoch: number
}

interface ChatHeld {
  view?: Held<PacerChat>
  pages: { all?: PacerPage; misses?: PacerPage }
  more: { all: boolean; misses: boolean }
  /** Why its first page couldn't be read, while none is held. */
  failed?: string
}

export interface PacerJump {
  /** The chat the request belongs to: a subagent's own for a subagent's request. */
  readonly sessionID: string
  readonly request: PacerRequest
}

export interface PacerReveal {
  /** The chat whose Requests tab opens: the one that sent the request. */
  readonly sessionID: string
  readonly requestID: string
}

function createPacer(input: { clock: Clock }) {
  const client = useClient()
  const config = useConfig()
  const data = useData()
  const event = useEvent()
  const route = useRoute()
  const renderer = useRenderer()
  const clock = input.clock
  const [store, setStore] = createStore<{
    status?: PacerStatus
    /** Counts the times the connection came back on; values read before the last one are stale until read again. */
    epoch: number
    accounts?: Held<PacerAccounts>
    models?: Held<PacerModels>
    /** What CPP offers the TUI's commands, from its capabilities as the service last read them. */
    features?: PacerFeatures
    chats: Record<string, ChatHeld>
    /** The cache notices of every chat of the service not dismissed in every TUI, newest first. */
    notices: PacerNotice[]
  }>({ epoch: 0, chats: {}, notices: [] })

  const state = () => store.status?.state ?? "unset"
  const shown = createMemo(() => (route.data.type === "session" ? route.data.sessionID : undefined))
  // A chat is on CPP when its model is one of CPP's, or one of its steps went through CPP. Not looked at while CPP
  // isn't set up.
  const onCPP = (sessionID: string) =>
    data.session.get(sessionID)?.model?.providerID === PACER_PROVIDER ||
    data.session.message
      .list(sessionID)
      .some((message) => message.type === "assistant" && message.model.providerID === PACER_PROVIDER)
  const shownOnCPP = createMemo(() => {
    const sessionID = shown()
    return sessionID !== undefined && state() !== "unset" && onCPP(sessionID)
  })
  // Its model now is one of CPP's: the one selected for it, else its last answer's (a chat on the default model
  // selects none). One moved to another provider keeps its requests, not CPP's cache, account or switches.
  const nowOnCPP = (sessionID: string) => {
    const selected = data.session.get(sessionID)?.model
    if (selected) return selected.providerID === PACER_PROVIDER
    const last = data.session.message.list(sessionID).findLast((message) => message.type === "assistant")
    return last?.type === "assistant" && last.model.providerID === PACER_PROVIDER
  }
  const shownNowOnCPP = createMemo(() => shownOnCPP() && nowOnCPP(shown()!))

  // One countdown clock for every screen, running only while a countdown is on screen. It ticks on the clock's whole
  // seconds and says the second, so a late tick still shows the right digits.
  const second = (time: number) => Math.floor(time / 1000) * 1000
  const [now, setNow] = createSignal(second(clock.now()))
  const touch = () => setNow(second(clock.now()))
  let tickers = 0
  let timer: TimerHandle | undefined
  // Scheduled before the second is published: a countdown that ends on it stops the clock it was ticked by.
  const tick = () => {
    timer = clock.setTimeout(tick, 1000 - (clock.now() % 1000))
    touch()
  }
  const countdown = (active: Accessor<boolean>) =>
    createEffect(() => {
      if (!active()) return
      onCleanup(() => {
        tickers--
        if (tickers > 0 || timer === undefined) return
        clock.clearTimeout(timer)
        timer = undefined
      })
      tickers++
      if (tickers === 1) tick()
    })

  const applyStatus = (next: PacerStatus) => {
    const previous = store.status?.state
    batch(() => {
      touch()
      if (next.state === "unset") {
        setStore({ status: next, accounts: undefined, models: undefined, notices: [] })
        setStore("chats", reconcile({}))
        answers.clear()
        setAnswered((count) => count + 1)
        held.splice(0)
        promptOrder.splice(0)
        ahead.clear()
        promptNone.clear()
        cursorWant = undefined
        return
      }
      setStore("status", next)
      if (next.state === "on" && previous !== "on") setStore("epoch", (epoch) => epoch + 1)
    })
  }

  // Reads the status once the event stream is up, and again after each reconnect to the service, whose events in
  // between are lost.
  const [resync, setResync] = createSignal(0)
  createEffect(
    on(
      () => client.connection.status(),
      (status, previous) => {
        if (status !== "connected" || previous === "connected") return
        void client.api.experimental.pacer.status().then(
          (next) =>
            batch(() => {
              applyStatus(next)
              setResync((count) => count + 1)
            }),
          () => undefined,
        )
      },
    ),
  )

  // What CPP offers the TUI's commands (`/identity`) and the service's own switches among it: read with the models, and
  // again when the service read CPP's capabilities or its config anew.
  const readFeatures = () =>
    void client.api.experimental.pacer.features().then(
      (features) => {
        if (state() !== "unset") setStore("features", features)
      },
      () => undefined,
    )

  // The accounts and the providers serving each model, once CPP is set up, and again each time it comes back.
  createEffect(
    on([() => store.epoch, () => state() !== "unset", resync], ([, set]) => {
      if (!set) return
      readFeatures()
      const epoch = store.epoch
      void client.api.experimental.pacer.accounts().then(
        (accounts) => {
          if (accounts === null || state() === "unset") return
          batch(() => {
            touch()
            setStore("accounts", { value: accounts, epoch })
          })
        },
        () => undefined,
      )
      void client.api.experimental.pacer.models().then(
        (models) => {
          if (models !== null && state() !== "unset") setStore("models", { value: models, epoch })
        },
        () => undefined,
      )
    }),
  )

  // The cache notices (spec cliproxypacer-cache-notices, sections 2 and 3): the service holds them for every chat;
  // this TUI reads them once CPP is set up and again after each reconnect, and keeps current with
  // `pacer.notice.added` and `pacer.notice.dismissed`. Nothing is read or held while this TUI's Cache notices are off.
  const noticesOn = () => state() !== "unset" && (config.data.cliproxypacer?.notices?.enabled ?? true)
  createEffect(
    on([noticesOn, resync], ([on]) => {
      if (!on) {
        setStore("notices", [])
        return
      }
      void client.api.experimental.pacer.notices.list().then(
        (notices) => {
          if (noticesOn()) setStore("notices", reconcile(notices, { key: "requestID" }))
        },
        () => undefined,
      )
    }),
  )
  onCleanup(
    event.on("pacer.notice.added", (event) => {
      if (!noticesOn()) return
      const notice = event.data.notice
      setStore("notices", (notices) =>
        [notice, ...notices.filter((held) => held.requestID !== notice.requestID)]
          .toSorted((a, b) => b.at - a.at)
          .slice(0, HELD_NOTICES),
      )
    }),
  )
  onCleanup(
    event.on("pacer.notice.dismissed", (event) =>
      setStore("notices", (notices) => notices.filter((notice) => notice.requestID !== event.data.requestID)),
    ),
  )

  // Agents' colours (the workspace's spec docs/specs/agent-badges.md, section 3, item 3): the badge of each chat whose
  // title shows, asked of the service once per chat, the chats a frame names in one call. A chat the service doesn't
  // know yet comes as `pacer.badge.updated`; so does one whose identity changed. A badge never changes on its own, so
  // what is held stays. Nothing is asked while CPP doesn't say `memory.badges`.
  const [badges, setBadges] = createStore<Record<string, PacerBadge | null>>({})
  const badgesOn = () => state() !== "unset" && store.features?.badges === true
  const askedBadges = new Set<string>()
  let wantedBadges: string[] = []
  const askBadges = () => {
    const sessionIDs = wantedBadges
    wantedBadges = []
    void client.api.experimental.pacer.badges({ sessionIDs }).then(
      (answer) => batch(() => answer.items.forEach((item) => setBadges(item.sessionID, item.badge))),
      // Asked for again when next drawn.
      () => sessionIDs.forEach((sessionID) => askedBadges.delete(sessionID)),
    )
  }
  const badge = (sessionID: string) => {
    if (!badgesOn()) return undefined
    const held = badges[sessionID]
    if (held !== undefined) return held ?? undefined
    if (!askedBadges.has(sessionID)) {
      askedBadges.add(sessionID)
      wantedBadges.push(sessionID)
      if (wantedBadges.length === 1) queueMicrotask(askBadges)
    }
    return undefined
  }
  onCleanup(event.on("pacer.badge.updated", (event) => setBadges(event.data.sessionID, event.data.badge)))

  // The shown chat's view and first pages: when it is shown, when CPP comes back, after a reconnect.
  const held: string[] = []
  const hold = (sessionID: string) => {
    const index = held.indexOf(sessionID)
    if (index >= 0) held.splice(index, 1)
    held.push(sessionID)
    batch(() => {
      if (!store.chats[sessionID]) setStore("chats", sessionID, { pages: {}, more: { all: false, misses: false } })
      held.splice(0, Math.max(0, held.length - HELD_CHATS)).forEach((old) => setStore("chats", old, undefined!))
    })
  }
  createEffect(
    on([shown, shownOnCPP, () => store.epoch, resync], ([sessionID, active]) => {
      if (sessionID === undefined || !active) return
      untrack(() => {
        nextRead = 0
        dropWait()
        hold(sessionID)
        if (state() === "on" || state() === "unreachable") readView(sessionID)
        if (state() !== "on") return
        readFirst(sessionID, "all")
        readFirst(sessionID, "misses")
      })
    }),
  )

  // The service answers the view it holds at once, and reads a new one beside it when that may be out of date: the
  // new one comes as `pacer.chat.updated`, maybe before this answer. An answer older than the view held is dropped, so
  // the held view stays until a newer one replaces it.
  const readView = (sessionID: string) => {
    const epoch = store.epoch
    void client.api.experimental.pacer.chat.get({ sessionID }).then(
      (view) => {
        const chat = store.chats[sessionID]
        if (view === null || !chat) return
        if (chat.view && chat.view.epoch >= epoch && chat.view.value.asOf > view.asOf) return
        setView(view, epoch)
      },
      () => undefined,
    )
  }
  const setView = (view: PacerChat, epoch: number) =>
    batch(() => {
      touch()
      setStore("chats", view.sessionID, "view", { value: view, epoch })
    })

  // One read of a first page at a time per chat and filter, and at most one waiting behind it. A page held since CPP
  // last came back is kept current with the rows CPP stored from one of its own on (task 2gxea2qs4gy6): the service
  // answers them as `after`, or the first page when it can't (an older service, a row it no longer holds).
  const firstReads = new Map<string, { again: boolean }>()
  // The chats whose Requests tab is open: their held pages keep every row read, as the tab may show any of them.
  const open = new Set<string>()
  const readFirst = (sessionID: string, filter: PacerFilter) => {
    const key = `${sessionID} ${filter}`
    const running = firstReads.get(key)
    if (running) {
      running.again = true
      return
    }
    const entry = { again: false }
    firstReads.set(key, entry)
    const epoch = store.epoch
    const held = store.chats[sessionID]?.pages[filter]
    const cut = held !== undefined && held.items.length > HELD_ROWS && !open.has(sessionID)
    const minuteOld = cut ? undefined : held?.items.find((item) => item.at <= held.items[0]!.at - REFINED)
    const after = held?.epoch === epoch ? (minuteOld ?? held.items.at(-1))?.id : undefined
    void client.api.experimental.pacer.chat
      .requests({
        sessionID,
        filter,
        ...(after === undefined ? {} : { after, limit: cut ? KEPT_ROWS : UPDATE_ROWS }),
      })
      .then(
        (page) => {
          // The tab opened meanwhile: it keeps every row, and the ones the cut left out are read behind this.
          const opened = cut && open.has(sessionID)
          if (opened) entry.again = true
          applyFirst(
            sessionID,
            filter,
            opened && page.after !== undefined ? { ...page, cursor: undefined } : page,
            epoch,
            cut && !opened,
          )
        },
        (error: unknown) => {
          if (!store.chats[sessionID] || store.chats[sessionID].pages[filter]) return
          setStore("chats", sessionID, "failed", error instanceof Error ? error.message : String(error))
        },
      )
      .finally(() => {
        firstReads.delete(key)
        if (entry.again && store.chats[sessionID] && state() === "on") readFirst(sessionID, filter)
      })
  }
  const applyFirst = (sessionID: string, filter: PacerFilter, fresh: PacerRequests, epoch: number, cut: boolean) => {
    const chat = store.chats[sessionID]
    if (!chat) return
    const current = chat.pages[filter]
    const merged =
      fresh.after !== undefined && current
        ? mergeAfter(unwrap(current), fresh)
        : cut
          ? { items: fresh.items, cursor: fresh.cursor, asOf: fresh.asOf }
          : mergeFirst(current && unwrap(current), fresh)
    const page = { ...merged, epoch }
    const misses = chat.pages.misses
    const missIDs = new Set(misses?.items.map((item) => item.id))
    batch(() => {
      // Rows keep their identity by ID, so a list read again changes only what changed, in one frame.
      setStore("chats", sessionID, "pages", filter, reconcile(page, { key: "id" }))
      setStore("chats", sessionID, "failed", undefined)
      if (filter !== "all" || !misses) return
      fresh.items.forEach((item) => {
        const index = misses.items.findIndex((miss) => miss.id === item.id)
        if (index >= 0) setStore("chats", sessionID, "pages", "misses", "items", index, reconcile(item))
      })
    })
    const kept = new Set(page.items.map((item) => item.id))
    readAhead(
      fresh.items.filter((item) => kept.has(item.id)),
      page.items[0],
    )
    if (cut) {
      // What was kept for the rows let go goes with them: their answers past HELD_PROMPTS, and which not to read again.
      forgetPrompts()
      const listed = new Set(
        Object.values(store.chats).flatMap((chat) =>
          [...(chat.pages.all?.items ?? []), ...(chat.pages.misses?.items ?? [])].map((item) => item.id),
        ),
      )
      ;[promptNone, promptFailed].forEach((set) =>
        set.forEach((requestID) => {
          if (!listed.has(requestID)) set.delete(requestID)
        }),
      )
    }
    // A miss older than the misses held is on the next of their pages.
    const oldest = misses?.cursor === undefined ? -Infinity : (misses.items.at(-1)?.at ?? -Infinity)
    if (
      filter === "all" &&
      misses &&
      fresh.items.some((item) => item.miss && !missIDs.has(item.id) && item.at >= oldest)
    )
      readFirst(sessionID, "misses")
  }
  // When the shown chat's list may be read next while its tab is closed, and the read that waits for it.
  let nextRead = 0
  let wait: TimerHandle | undefined
  const dropWait = () => {
    if (wait !== undefined) clock.clearTimeout(wait)
    wait = undefined
  }
  onCleanup(dropWait)
  const readNew = (sessionID: string) => {
    dropWait()
    nextRead = clock.now() + CLOSED_READS
    readFirst(sessionID, "all")
  }
  const readSoon = (sessionID: string) => {
    if (wait !== undefined) return
    const left = Math.min(CLOSED_READS, nextRead - clock.now())
    if (left <= 0 || open.has(sessionID)) return readNew(sessionID)
    wait = clock.setTimeout(() => {
      wait = undefined
      if (shown() === sessionID && state() === "on" && store.chats[sessionID]) readNew(sessionID)
    }, left)
  }

  onCleanup(event.on("pacer.status", (event) => applyStatus(event.data.status)))
  onCleanup(
    event.on("pacer.accounts.updated", (event) => {
      if (state() === "unset") return
      batch(() => {
        touch()
        setStore("accounts", { value: event.data.accounts, epoch: store.epoch })
      })
    }),
  )
  onCleanup(
    event.on("pacer.models.updated", (event) => {
      if (state() === "unset") return
      setStore("models", { value: event.data.models, epoch: store.epoch })
      readFeatures()
    }),
  )
  onCleanup(
    event.on("config.updated", () => {
      if (state() !== "unset") readFeatures()
    }),
  )
  onCleanup(
    event.on("pacer.chat.updated", (event) => {
      if (!store.chats[event.data.chat.sessionID]) return
      setView(event.data.chat, store.epoch)
    }),
  )
  // Views are read on demand (spec section 3): at each step end of the chat shown, the step-end signal the service had,
  // this asks for its view without waiting. No other chat costs a read.
  onCleanup(
    event.on("session.step.streamed", (event) => {
      const sessionID = shown()
      if (event.data.sessionID !== sessionID || !shownOnCPP() || state() !== "on" || !store.chats[sessionID]) return
      readView(sessionID)
    }),
  )
  // A chat's first step on CPP: CPP has routed it once its answer's headers named the request, which
  // `session.step.started` then carries. Its view is read then, while none with an account is held, so the Usage section
  // marks the account in use while the step runs (spec cliproxypacer-usage-meters, section 5); once per chat.
  onCleanup(
    event.on("session.step.started", (event) => {
      const sessionID = shown()
      if (event.data.sessionID !== sessionID || event.data.proxyRequestID === undefined) return
      if (event.data.model.providerID !== PACER_PROVIDER || state() !== "on") return
      const chat = store.chats[sessionID]
      if (chat && chat.view?.value.account === undefined) readView(sessionID)
    }),
  )
  onCleanup(
    event.on("pacer.requests.updated", (event) => {
      const sessionID = shown()
      if (sessionID === undefined || (event.data.sessionID !== undefined && event.data.sessionID !== sessionID)) return
      if (state() !== "on" || !store.chats[sessionID]) return
      readSoon(sessionID)
    }),
  )

  const more = (sessionID: string, filter: PacerFilter) => {
    const chat = store.chats[sessionID]
    const cursor = chat?.pages[filter]?.cursor
    if (!chat || cursor === undefined || chat.more[filter] || state() !== "on") return
    setStore("chats", sessionID, "more", filter, true)
    void client.api.experimental.pacer.chat
      .requests({ sessionID, filter, cursor })
      .then(
        (next) => {
          const page = store.chats[sessionID]?.pages[filter]
          // A first page read again since then replaced where this one continues from.
          if (!page || page.cursor !== cursor) return
          const ids = new Set(page.items.map((item) => item.id))
          setStore("chats", sessionID, "pages", filter, (current) => ({
            ...current!,
            items: [...current!.items, ...next.items.filter((item) => !ids.has(item.id))],
            cursor: next.cursor,
          }))
          readAhead(next.items)
        },
        () => undefined,
      )
      .finally(() => {
        if (store.chats[sessionID]) setStore("chats", sessionID, "more", filter, false)
      })
  }

  // What changed, read ahead: each first page's newest row at once, as the tab opens on it (Ctrl+Enter right after
  // opening it finds its answer held); then the row under the cursor, then every miss held; and the row asked for now.
  // Each ID is read once; a read that failed is tried again only when asked for or reached by the cursor. An answer
  // read ahead that CPP kept no prompt isn't held: CPP may store a prompt just after its request's row, and the newest
  // row is read as soon as it is listed. It is read again only when asked for, and that answer is held whatever it is.
  // A request that goes by its row, a web tool call's, sent no prompt: nothing is read for it.
  // The answers held, by request ID. Not in the store: a Solid store keeps a signal for each key ever set in it, also
  // once the key is deleted, so each answer let go left two functions behind (task cgqpgvt6vs8f). `answered` changes
  // with them, for what draws one.
  const answers = new Map<string, PacerPromptChange | null>()
  const [answered, setAnswered] = createSignal(0)
  const promptOrder: string[] = []
  const promptReads = new Map<string, Promise<PacerPromptChange | null>>()
  const promptFailed = new Set<string>()
  const promptNone = new Set<string>()
  /** Reads someone waits on: their answer is held whatever it is. */
  const asked = new Set<string>()
  const ahead = new Set<string>()
  let cursorWant: string | undefined
  const known = (requestID: string) => answers.has(requestID) || promptReads.has(requestID)
  const wanted = (requestID: string) =>
    !promptless(requestID) && !known(requestID) && !promptFailed.has(requestID) && !promptNone.has(requestID)
  // Only while this terminal has the focus, as nobody opens a request in another: every open TUI read what changed for
  // each new request of the chat it showed (task hezvctsznnse). What the held pages lack is read as the focus comes
  // back. A terminal that doesn't tell its focus counts as having it.
  const [focused, setFocused] = createSignal(true)
  const onFocus = () => setFocused(true)
  const onBlur = () => {
    setFocused(false)
    ahead.clear()
  }
  useKeyboard(onFocus)
  renderer.on("focus", onFocus)
  renderer.on("blur", onBlur)
  onCleanup(() => {
    renderer.off("focus", onFocus)
    renderer.off("blur", onBlur)
  })
  createEffect(
    on(
      focused,
      (focused) => {
        const sessionID = shown()
        const pages = sessionID === undefined ? undefined : store.chats[sessionID]?.pages
        if (focused) for (const page of [pages?.all, pages?.misses]) if (page) readAhead(page.items, page.items[0])
      },
      { defer: true },
    ),
  )
  const readAhead = (items: readonly PacerRequest[], first?: PacerRequest) => {
    if (state() !== "on" || !focused()) return
    if (first && wanted(first.id)) readPrompt(first.id)
    items.forEach((item) => {
      if (item.miss && wanted(item.id)) ahead.add(item.id)
    })
    pump()
  }
  const pump = () => {
    while (promptReads.size < PROMPT_READS) {
      const requestID = cursorWant ?? ahead.values().next().value
      if (requestID === undefined) return
      if (requestID === cursorWant) cursorWant = undefined
      ahead.delete(requestID)
      if (!known(requestID)) readPrompt(requestID)
    }
  }
  const readPrompt = (requestID: string) => {
    const read = client.api.experimental.pacer.prompt({ requestID }).then(
      (change) => {
        promptFailed.delete(requestID)
        if (state() === "unset") return change
        if (change?.kept === "none" && !asked.has(requestID)) {
          promptNone.add(requestID)
          return change
        }
        promptNone.delete(requestID)
        batch(() => {
          answers.set(requestID, change)
          setAnswered((count) => count + 1)
          promptOrder.push(requestID)
          forgetPrompts()
        })
        return change
      },
      (error: unknown) => {
        promptFailed.add(requestID)
        throw error
      },
    )
    promptReads.set(requestID, read)
    void read
      .catch(() => undefined)
      .finally(() => {
        promptReads.delete(requestID)
        asked.delete(requestID)
        pump()
      })
    return read
  }
  // A request's prompt never changes, so what changed in a miss a held page lists stays held as long as the page is:
  // it was read again each time the misses' page was, once 200 newest rows read ahead had pushed it out (task
  // 2gxea2qs4gy6). The others go oldest read first, past HELD_PROMPTS of them.
  const forgetPrompts = () => {
    if (promptOrder.length <= HELD_PROMPTS) return
    const listed = new Set(
      Object.values(store.chats).flatMap((chat) =>
        [...(chat.pages.all?.items ?? []), ...(chat.pages.misses?.items ?? [])].flatMap((item) =>
          item.miss ? [item.id] : [],
        ),
      ),
    )
    const others = promptOrder.filter((requestID) => !listed.has(requestID))
    const forgotten = new Set(others.slice(0, Math.max(0, others.length - HELD_PROMPTS)))
    if (forgotten.size === 0) return
    promptOrder.splice(0, promptOrder.length, ...promptOrder.filter((requestID) => !forgotten.has(requestID)))
    forgotten.forEach((requestID) => answers.delete(requestID))
    setAnswered((count) => count + 1)
  }
  /** What changed in a request: held at once, else read now, beside the reads ahead; its answer is then held. */
  const prompt = (requestID: string): Promise<PacerPromptChange | null> => {
    const answer = answers.get(requestID)
    if (answer !== undefined) return Promise.resolve(answer)
    asked.add(requestID)
    return promptReads.get(requestID) ?? readPrompt(requestID)
  }

  const sessions = new Map<string, { readonly open: () => void }>()
  const [jump, setJump] = createSignal<PacerJump>()
  const [reveal, setReveal] = createSignal<PacerReveal>()

  return {
    status: () => store.status,
    state,
    /** The countdown clock's second; current while a countdown is on screen. */
    now,
    /** Keeps the countdown clock ticking while `active`; one clock for every screen. */
    countdown,
    /** Whether the countdown clock runs, for tests. */
    ticking: () => timer !== undefined,
    /** The chat is shown, CPP is set up and the chat used it: its requests show (the Requests tab). */
    active: (sessionID: string | undefined) => sessionID !== undefined && sessionID === shown() && shownOnCPP(),
    /**
     * {@link active}, and the chat's model is still one of CPP's: the toolbar's cache item and the switches draw.
     */
    current: (sessionID: string | undefined) => sessionID !== undefined && sessionID === shown() && shownNowOnCPP(),
    /** The chat is shown and CPP is set up: the Usage section draws while the model picked for it is CPP's. */
    shows: (sessionID: string) => sessionID === shown() && state() !== "unset",
    view: (sessionID: string) => store.chats[sessionID]?.view,
    accounts: () => store.accounts,
    /** The providers whose accounts serve each of CPP's models. */
    models: () => store.models,
    page: (sessionID: string, filter: PacerFilter) => store.chats[sessionID]?.pages[filter],
    failed: (sessionID: string) => store.chats[sessionID]?.failed,
    loadingMore: (sessionID: string, filter: PacerFilter) => store.chats[sessionID]?.more[filter] ?? false,
    more,
    /**
     * The chat's Requests tab is open: its held pages keep every row read until the returned function says it closed, and
     * new requests that waited to be read are read now.
     */
    watch(sessionID: string) {
      open.add(sessionID)
      if (wait !== undefined && sessionID === shown() && state() === "on") readNew(sessionID)
      return () => {
        open.delete(sessionID)
      }
    },
    /** What changed in a request, if held: null when CPP has no such request. */
    held: (requestID: string) => {
      answered()
      return answers.get(requestID)
    },
    prompt,
    /**
     * The row under the cursor: read ahead next, unless it is held, was read ahead without a prompt kept, or sent no
     * prompt.
     */
    cursor(requestID: string) {
      if (state() !== "on" || promptless(requestID) || known(requestID) || promptNone.has(requestID)) return
      cursorWant = requestID
      pump()
    },
    /** A value read before CPP last came back, or while it is unreachable, is shown greyed. */
    stale: (item: { readonly epoch: number } | undefined) =>
      state() === "unreachable" || (item !== undefined && item.epoch < store.epoch),
    /**
     * The model picker opened: the service reads CPP's models again in the background (spec section 1), and the
     * picker follows the model list's own events. Never waited on, and nothing is sent while CPP isn't set up.
     */
    refreshModels() {
      if (state() === "unset") return
      void client.api.experimental.pacer.refresh().catch(() => undefined)
    },
    /** Sets the chat's switches; its answer is the view the toolbar shows at once. */
    async update(
      sessionID: string,
      change: { warming?: boolean; compactBeforeCold?: boolean; compactColdFirst?: boolean },
    ) {
      const view = await client.api.experimental.pacer.chat.update({ sessionID, ...change })
      if (store.chats[sessionID]) setView(view, store.epoch)
      return view
    },
    /**
     * CPP's settings for all chats, as they apply at the key level (spec cliproxypacer-cold-ask, section 2): read from
     * CPP each time, as Settings opens; never held, so they show what CPP has.
     */
    settings: (): Promise<PacerSettings> => client.api.experimental.pacer.settings.get(),
    /** Changes CPP's settings for all chats; the answer is them after the change. */
    updateSettings: (change: Partial<PacerSettings>): Promise<PacerSettings> =>
      client.api.experimental.pacer.settings.update(change),
    /**
     * CPP keeps agents' identities (the workspace's spec `docs/specs/agent-badges.md`, section 1): `/identity` is
     * offered only then, so nothing changes against a CPP without them.
     */
    identities: () => state() !== "unset" && store.features?.identities === true,
    /**
     * CPP serves the person's review to clients (the workspace's spec `docs/specs/review-in-openforge.md`, section 4): the
     * review screen, task links and the sidebar's Review section show only then.
     */
    review: () => state() !== "unset" && store.features?.review === true,
    /**
     * References to reviews are links (the workspace's spec `docs/specs/links-to-review-items.md`), by the service's flag
     * `review_links`; without it task ids alone are.
     */
    reviewLinks: () => state() !== "unset" && store.features?.reviewLinks === true,
    /** CPP reads what the chats' texts name (its CLIENT-GUIDE 4.14a): each then shows by its kind and name. */
    names: () => state() !== "unset" && store.features?.names === true,
    /** Counts up each time the service has a CPP again. */
    epoch: () => store.epoch,
    /**
     * The chat's agent's badge (the workspace's spec `docs/specs/agent-badges.md`, section 3, item 3): undefined for a
     * chat without an identity, while it isn't known yet (it is asked for), and while CPP doesn't say `memory.badges`.
     */
    badge,
    /** The identities of the chat's project, the most recently active first, and the one it is now; read each time. */
    identityList: (sessionID: string) => client.api.experimental.pacer.chat.identities({ sessionID }),
    /** Links the chat to an identity (`/identity`); answers the one it is now. */
    linkIdentity: (sessionID: string, to: Omit<ExperimentalPacerChatIdentityInput, "sessionID">) =>
      client.api.experimental.pacer.chat.identity({ sessionID, ...to }),
    /** The session route of a shown chat: how to open its Requests tab. */
    attach(sessionID: string, handlers: { readonly open: () => void }) {
      sessions.set(sessionID, handlers)
      return () => {
        if (sessions.get(sessionID) === handlers) sessions.delete(sessionID)
      }
    },
    openRequests: (sessionID: string) => sessions.get(sessionID)?.open(),
    /** Where Enter on a request row moves to, until the session route of its chat has moved there. */
    jump,
    requestJump: (next: PacerJump) => setJump(next),
    clearJump: () => setJump(undefined),
    /**
     * Opens a chat's Requests tab on a request and shows what changed in it (a cache notice opened): the chat's session
     * route opens the tab once it shows the chat, and the tab moves to the request. What changed is read at once,
     * beside the move to the chat.
     */
    showRequest(next: PacerReveal) {
      setReveal(next)
      void prompt(next.requestID).catch(() => undefined)
    },
    /** The request a Requests tab is to open on, until that chat's tab has. */
    reveal,
    clearReveal: () => setReveal(undefined),
    /** The cache notices not dismissed in every TUI, newest first; none while this TUI's Cache notices are off. */
    notices: () => store.notices,
    /** Dismisses a cache notice in every TUI: this one drops it at once, the service tells the others. */
    dismissNotice(requestID: string) {
      setStore("notices", (notices) => notices.filter((notice) => notice.requestID !== requestID))
      return client.api.experimental.pacer.notices.dismiss({ requestID })
    },
  }
}

/**
 * A first page read again over the rows held: the new page, then the older rows held beyond it, with the cursor
 * that continues after them. Rows only grow at the top, so a held row the new page lacks is older than all of it. With
 * none of the held rows on it the new page replaces them: the rows between the two weren't read.
 */
export function mergeFirst(
  held: { readonly items: readonly PacerRequest[]; readonly cursor?: string } | undefined,
  fresh: PacerRequests,
) {
  if (!held || fresh.cursor === undefined) return { items: fresh.items, cursor: fresh.cursor, asOf: fresh.asOf }
  const ids = new Set(fresh.items.map((item) => item.id))
  const tail = held.items.filter((item) => !ids.has(item.id))
  if (tail.length === 0 || tail.length === held.items.length)
    return { items: fresh.items, cursor: fresh.cursor, asOf: fresh.asOf }
  return { items: [...fresh.items, ...tail], cursor: held.cursor, asOf: fresh.asOf }
}

/**
 * The requests CPP stored from a held page's row on (`after`) over that page: the rows read again replace theirs, and
 * the new ones go where their time puts them. CPP lists requests by when they began and stores them as they end, so a
 * long one may belong far down. The merged page ends where the first of the two ends, with that one's cursor: below it
 * one of them doesn't have every row, and the next older page does.
 */
export function mergeAfter(
  held: { readonly items: readonly PacerRequest[]; readonly cursor?: string },
  fresh: PacerRequests,
) {
  const ids = new Set(fresh.items.map((item) => item.id))
  const end = held.cursor === undefined ? -Infinity : (held.items.at(-1)?.at ?? -Infinity)
  const freshEnd = fresh.cursor === undefined ? -Infinity : (fresh.items.at(-1)?.at ?? -Infinity)
  const rest = held.items.filter((item) => !ids.has(item.id))
  // Of two requests of one time CPP lists the one stored later first: a held row the answer lacks is the older one.
  const merged =
    freshEnd >= end && fresh.cursor !== undefined
      ? { items: [...fresh.items, ...rest.filter((item) => item.at > freshEnd)], cursor: fresh.cursor }
      : { items: [...fresh.items.filter((item) => item.at >= end), ...rest], cursor: held.cursor }
  return { ...merged, items: merged.items.toSorted((a, b) => b.at - a.at), asOf: fresh.asOf }
}

export type Pacer = ReturnType<typeof createPacer>

const PacerContext = createContext<Pacer>()

/**
 * OpenTUI's system clock on the wall clock's time. CPP's times are Unix ms, while `SystemClock.now()` counts from the
 * start of the process (`performance.now()`), which made every countdown read as some 500,000 hours.
 */
export class WallClock extends SystemClock {
  override now() {
    return Date.now()
  }
}

export function PacerProvider(props: ParentProps<{ clock?: Clock }>) {
  const clock = props.clock ?? new WallClock()
  const pacer = createPacer({ clock })
  return (
    <PacerContext.Provider value={pacer}>
      <PacerSwitches pacer={pacer} />
      <ReviewProvider pacer={pacer} clock={clock}>
        {props.children}
      </ReviewProvider>
    </PacerContext.Provider>
  )
}

/** The store, or undefined where no PacerProvider is mounted (component tests of upstream screens). */
export function usePacer() {
  return useContext(PacerContext)
}
