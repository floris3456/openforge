import type {
  ExperimentalPacerChatIdentityInput,
  PacerAccounts,
  PacerBadge,
  PacerChat,
  PacerFeatures,
  PacerModels,
  PacerNotice,
  PacerPromptChange,
  PacerSettings,
  PacerStatus,
} from "@opencode/client"
import { SystemClock, type Clock, type TimerHandle } from "@opentui/core"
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
import { createStore, reconcile } from "solid-js/store"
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
// (spec cliproxypacer-cache-notices). Instant screens come from holding data before it is asked for: the shown chat's
// view is read when the chat is shown.

/** The provider CPP's models are under (part 1, `PacerEndpoint.id`). */
export const PACER_PROVIDER = "cliproxypacer"

/** Chats whose view stays held once they are no longer shown, to show it at once on going back. */
const HELD_CHATS = 8
/** Cache notices held, newest first: as many as the service holds. */
const HELD_NOTICES = 50

/** A value as read, with the connection's epoch it was read in: one read before CPP came back is stale. */
export interface Held<Value> {
  readonly value: Value
  readonly epoch: number
}

interface ChatHeld {
  view?: Held<PacerChat>
}

function createPacer(input: { clock: Clock }) {
  const client = useClient()
  const config = useConfig()
  const data = useData()
  const event = useEvent()
  const route = useRoute()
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
        held.splice(0)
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

  // The shown chat's view: when it is shown, when CPP comes back, after a reconnect.
  const held: string[] = []
  const hold = (sessionID: string) => {
    const index = held.indexOf(sessionID)
    if (index >= 0) held.splice(index, 1)
    held.push(sessionID)
    batch(() => {
      if (!store.chats[sessionID]) setStore("chats", sessionID, {})
      held.splice(0, Math.max(0, held.length - HELD_CHATS)).forEach((old) => setStore("chats", old, undefined!))
    })
  }
  createEffect(
    on([shown, shownOnCPP, () => store.epoch, resync], ([sessionID, active]) => {
      if (sessionID === undefined || !active) return
      untrack(() => {
        hold(sessionID)
        if (state() === "on" || state() === "unreachable") readView(sessionID)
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
  return {
    status: () => store.status,
    state,
    /** The countdown clock's second; current while a countdown is on screen. */
    now,
    /** Keeps the countdown clock ticking while `active`; one clock for every screen. */
    countdown,
    /** Whether the countdown clock runs, for tests. */
    ticking: () => timer !== undefined,
    /**
     * The chat is shown, CPP is set up and the chat's model is still one of CPP's: the toolbar's cache item and the
     * switches draw.
     */
    current: (sessionID: string | undefined) => sessionID !== undefined && sessionID === shown() && shownNowOnCPP(),
    /** The chat is shown and CPP is set up: the Usage section draws while the model picked for it is CPP's. */
    shows: (sessionID: string) => sessionID === shown() && state() !== "unset",
    view: (sessionID: string) => store.chats[sessionID]?.view,
    accounts: () => store.accounts,
    /** The providers whose accounts serve each of CPP's models. */
    models: () => store.models,
    /** What changed in a request's prompt, read from CPP each time: null when it has no such request. */
    prompt: (requestID: string): Promise<PacerPromptChange | null> =>
      client.api.experimental.pacer.prompt({ requestID }),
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
     * review screen, task links and the sidebar's Review line show only then.
     */
    review: () => state() !== "unset" && store.features?.review === true,
    /**
     * References to reviews are links (the workspace's spec `docs/specs/links-to-review-items.md`), by the service's flag
     * `review_links`; without it task ids alone are.
     */
    reviewLinks: () => state() !== "unset" && store.features?.reviewLinks === true,
    /** CPP keeps which questions wait for the person (the workspace's spec `docs/specs/toolbar.md`). */
    questions: () => state() !== "unset" && store.features?.questions === true,
    /** CPP gives the replies of the project's main chats (the workspace's spec `docs/specs/questions.md`). */
    replies: () => state() !== "unset" && store.features?.replies === true,
    /** CPP reads what the chats' texts name (its CLIENT-GUIDE 4.14a): each then shows by its kind and name. */
    names: () => state() !== "unset" && store.features?.names === true,
    /** CPP takes the person's note on a task itself, as an item's that left its review (`PacerReview.taskNote`). */
    taskNote: () => state() !== "unset" && store.features?.taskNote === true,
    /** CPP gives a review item's earlier versions (`PacerReview.earlier`). */
    reviewEarlier: () => state() !== "unset" && store.features?.reviewEarlier === true,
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
    /** The cache notices not dismissed in every TUI, newest first; none while this TUI's Cache notices are off. */
    notices: () => store.notices,
    /** Dismisses a cache notice in every TUI: this one drops it at once, the service tells the others. */
    dismissNotice(requestID: string) {
      setStore("notices", (notices) => notices.filter((notice) => notice.requestID !== requestID))
      return client.api.experimental.pacer.notices.dismiss({ requestID })
    },
  }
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
