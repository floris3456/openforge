/** @jsxImportSource @opentui/solid */
import type {
  OpenCodeEvent,
  PacerAccounts,
  PacerActiveTasks,
  PacerBadge,
  PacerChat,
  PacerEntries,
  PacerFeatures,
  PacerIdentities,
  PacerIdentityLinked,
  PacerModels,
  PacerNames,
  PacerNotice,
  PacerReply,
  PacerPromptChange,
  PacerRequest,
  PacerSettings,
  PacerReview,
  PacerReviewEarlier,
  PacerReviewEverywhere,
  PacerReviewKnown,
  PacerReviewRefs,
  PacerQuestions,
  PacerReviewWaiting,
  PacerStatus,
  SessionMessageInfo,
} from "@opencode/client"
import type { Plugin } from "@opencode/plugin/tui"
import { TextAttributes } from "@opentui/core"
import { ManualClock } from "@opentui/core/testing"
import { testRender } from "@opentui/solid"
import { onMount, type JSX, type ParentProps } from "solid-js"
import { ConfigProvider, useConfig, type Config } from "../../src/config"
import type { TuiKeybind } from "../../src/config/keybind"
import { ClientProvider } from "../../src/context/client"
import { DataProvider, useData } from "../../src/context/data"
import { Keymap } from "../../src/context/keymap"
import { LocationProvider } from "../../src/context/location"
import { PacerProvider, usePacer, type Pacer } from "../../src/context/pacer"
import { RouteProvider, useRoute } from "../../src/context/route"
import { TuiAppProvider } from "../../src/context/runtime"
import type { ClipboardService } from "../../src/context/clipboard"
import { StorageProvider } from "../../src/context/storage"
import { ThemeProvider, useTheme } from "../../src/context/theme"
import { PromptFooter } from "../../src/feature-plugins/prompt/footer"
import { ImageTerminalProvider, type ImageTerminal } from "../../src/image/terminal"
import { DialogProvider, useDialog } from "../../src/ui/dialog"
import { ToastProvider } from "../../src/ui/toast"
import { tmpdir } from "../fixture/fixture"
import { createApi, createEventStream, createFetch, directory, json } from "../fixture/tui-client"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"
import { until } from "../fixture/wait"
import type { HeldFake } from "./held"

// A fake service for CLIProxyPacer's screens: the `pacer.*` routes answered from plain data, as slowly as asked (a
// far CPP takes 300 ms), with every call logged, and the screens mounted under the providers they use.

export const CHAT = "ses_chat"
export const SUBAGENT = "ses_subagent"
export const OTHER = "ses_other"

/** 2026-11-06 14:02:00 on this machine's clock, so times print as 14:02 in any time zone. */
export const NOW = new Date(2026, 10, 6, 14, 2, 0).getTime()

export function status(state: PacerStatus["state"], extra: Partial<PacerStatus> = {}): PacerStatus {
  return { state, since: NOW - 3_600_000, asOf: NOW, refused: false, ...extra }
}

export function chat(extra: Partial<PacerChat> = {}): PacerChat {
  return {
    sessionID: CHAT,
    model: "claude-opus-4-5",
    provider: "claude",
    account: "max-2",
    warm: true,
    warmUntil: NOW + 5 * 60_000,
    coldAt: NOW + 23 * 60_000 + 41_000,
    pings: { active: true, left: 4, sent: 1, intervalMs: 270_000, failed: false },
    switches: { warming: true, compactBeforeCold: false, compactColdFirst: false },
    asOf: NOW,
    ...extra,
  }
}

export function accounts(extra: Partial<PacerAccounts["items"][number]> = {}): PacerAccounts {
  return {
    asOf: NOW,
    items: [
      {
        alias: "max-2",
        provider: "claude",
        plan: "max",
        windows: [
          {
            label: "5h",
            scope: "all",
            seconds: 18_000,
            left: 62,
            resetsAt: NOW + 80 * 60_000,
            readAt: NOW,
            state: "current",
            stale: false,
            staleAt: NOW + 3_600_000,
          },
          {
            label: "7d",
            scope: "all",
            seconds: 604_800,
            left: 80.4,
            resetsAt: NOW + (3 * 24 + 4) * 3_600_000,
            readAt: NOW,
            state: "estimated",
            stale: false,
            staleAt: NOW + 3_600_000,
          },
        ],
        ...extra,
      },
      { alias: "max-1", provider: "claude", windows: [] },
    ],
  }
}

/** Request `index` of a chat, newest first: one second older per index. */
export function request(index: number, extra: Partial<PacerRequest> = {}): PacerRequest {
  return {
    id: `req_${index}`,
    at: NOW - index * 1000,
    sessionID: CHAT,
    subagent: false,
    kind: "step",
    model: "claude-opus-4-5",
    provider: "claude",
    account: "max-2",
    status: 200,
    failed: false,
    tokens: { input: 1200, output: 300, reasoning: 0, cacheRead: 120_300, cacheWrite: 1200 },
    cost: 0.0123 as PacerRequest["cost"],
    verdict: "hit",
    miss: false,
    ...extra,
  }
}

export function miss(index: number, extra: Partial<PacerRequest> = {}) {
  return request(index, {
    verdict: "miss",
    miss: true,
    cause: "prefix-changed",
    changedPart: "system",
    rewritten: 98_100,
    missCost: 0.41 as PacerRequest["cost"],
    tokens: { input: 1200, output: 300, reasoning: 0, cacheRead: 0, cacheWrite: 98_100 },
    ...extra,
  })
}

/** The cache notice of request `index` (one second older per index, as `request`): a miss of `CHAT` by default. */
export function notice(index: number, extra: Partial<PacerNotice> = {}): PacerNotice {
  return {
    requestID: `req_${index}`,
    sessionID: CHAT,
    rootID: CHAT,
    title: "Fix the flaky test",
    agent: "build",
    model: "claude-opus-4-5",
    provider: "claude",
    verdict: "miss",
    tokens: 152_340,
    cause: "The system prompt changed since the step before.",
    causeCode: "prefix-changed",
    missCost: 0.41 as PacerNotice["missCost"],
    at: NOW - index * 1000,
    ...extra,
  } as PacerNotice
}

export function promptChange(of: PacerRequest, extra: Partial<PacerPromptChange> = {}): PacerPromptChange {
  return {
    request: of,
    comparedWith: { id: "req_prev", at: of.at - 60_000 },
    kept: "all",
    items: [
      {
        path: "messages[0].content[0]",
        kind: "system",
        summary: "You are openforge",
        chars: 12_300,
        change: "changed",
        error: false,
      },
      { path: "messages[5]", kind: "prompt", summary: "fix the test", chars: 120, change: "new", error: false },
      { path: "tools[3]", kind: "tool", summary: "bash", chars: 800, change: "marker", error: false },
    ],
    removed: [],
    unchanged: 45,
    asOf: NOW,
    ...extra,
  }
}

/** The upstream prompt footer, under the location as the prompt draws it, with the TUI's own data. */
export function Toolbar(props: { sessionID?: string }) {
  const data = useData()
  const theme = useTheme()
  const context = {
    location: { directory },
    theme,
    data,
    keymap: { shortcuts: (id: string) => (id === "command.palette.show" ? ["ctrl+p"] : []), dispatch: () => {} },
    client: { rpc: () => ({ get: () => Promise.resolve(null), events: { on: () => () => {} } }) },
  } as unknown as Plugin.Context
  return (
    <box width="100%" flexDirection="row" justifyContent="space-between" gap={2}>
      <box flexGrow={1} flexShrink={1} minWidth={0}>
        <text>~/project</text>
      </box>
      <PromptFooter context={context} sessionID={props.sessionID} mode="normal" showDetails={true} />
    </box>
  )
}

export interface Call {
  readonly method: string
  readonly path: string
  readonly query: Record<string, string>
  readonly body?: unknown
  readonly at: number
  /** When its answer was sent. */
  done?: number
}

/** The `pacer.*` routes, answered from the fields below after `delay` ms. */
export function pacerFake(input: { delay?: number } = {}) {
  const fake = {
    delay: input.delay ?? 0,
    status: status("unset"),
    accounts: null as PacerAccounts | null,
    /** The questions that wait for the person, while the features say CPP keeps them; null: they can't be read. */
    questions: null as PacerQuestions | null,
    /** The project's decisions and memories, and what a search finds. */
    entries: { decisions: { items: [] }, memories: { items: [] }, search: { items: [] } } as Record<
      "decisions" | "memories" | "search",
      PacerEntries
    >,
    /** The replies of the project's main chats, the newest first, how many a page has, and which of them a search finds. */
    replies: [] as PacerReply[],
    repliesPage: 50,
    finds: (_one: PacerReply): boolean => false,
    /** The providers serving each of CPP's models (spec cliproxypacer-usage-meters). */
    models: null as PacerModels | null,
    chats: {} as Record<string, PacerChat | null>,
    /** Each chat's active tasks; null: they can't be read. */
    tasks: {} as Record<string, PacerActiveTasks["items"] | null>,
    prompts: {} as Record<string, PacerPromptChange | null>,
    /** CLIProxyPacer's settings for all chats, as they apply at the key level (spec cliproxypacer-cold-ask, section 2). */
    settings: { compactColdFirst: false, compactBeforeCold: false } as PacerSettings,
    /** The cache notices the service holds, newest first; a dismissal drops one. */
    notices: [] as PacerNotice[],
    /** What CPP offers the TUI's commands: without identities, no `/identity`; without badges, no coloured titles. */
    features: {
      identities: false,
      badges: false,
      review: false,
      reviewLinks: false,
      questions: false,
      replies: false,
      names: false,
    } as PacerFeatures,
    /**
     * Each chat's badge as the service knows it (workspace spec agent-badges, 3.3): `null` for a chat without an
     * identity; a chat not named here the service doesn't know yet, and leaves out of its answer.
     */
    badges: {} as Record<string, PacerBadge | null>,
    /** The chat's project's agents' identities (`/identity`'s picker), or the service's refusal in words. */
    identities: { items: [] } as PacerIdentities | { refused: string },
    /** What a link answers, from its body (`/identity`); a string is the service's refusal in words. */
    link: (_body: unknown): PacerIdentityLinked | string => "no link answer set",
    /**
     * The person's review (workspace spec review-in-openforge): the tasks words name, what waits by chat, each task's
     * review, the files by hash, and `refuse` a write's refusal in words (none: every write is taken).
     */
    review: {
      known: {} as Record<string, PacerReviewKnown["items"][number]>,
      /** Resolves when the words' read may answer: until then it is under way. */
      knownAnswered: Promise.resolve() as Promise<unknown>,
      /** What references name, by task, and when their read may answer. */
      refs: {} as Record<string, PacerReviewRefs["items"][number]>,
      refsAnswered: Promise.resolve() as Promise<unknown>,
      waiting: {} as Record<string, PacerReviewWaiting["items"]>,
      /** What waits in all his projects, and the list of another task's project, by that task. */
      everywhere: [] as PacerReviewEverywhere["items"],
      near: {} as Record<string, PacerReviewWaiting["items"]>,
      /** He sees them in two parts, by CLIProxyPacer's setting. */
      inTwo: false,
      /** Set, what waits can't be read, as while CLIProxyPacer doesn't answer. */
      waitingDown: false,
      reviews: {} as Record<string, PacerReview>,
      /** An item's earlier versions, by its task, round and number; one not here can't be read. */
      earlier: {} as Record<string, PacerReviewEarlier>,
      files: {} as Record<string, Uint8Array<ArrayBuffer>>,
      refuse: undefined as string | undefined,
      /** What a write alone is refused with, by the call: its message and kind, or no answer from CLIProxyPacer. */
      refusal: (_call: Call): { message: string; kind?: string } | "no answer" | undefined => undefined,
      /** Set, each write answers that the round had been ended since, which makes the screen read it again. */
      withdrawn: undefined as number | undefined,
      /** When a review's read and a write of one may answer: until then they are under way. */
      readAnswered: Promise.resolve() as Promise<unknown>,
      writeAnswered: Promise.resolve() as Promise<unknown>,
      /** When what waits for him may be read. */
      listAnswered: Promise.resolve() as Promise<unknown>,
      /** His held reviews (`heldFake`); none from a CLIProxyPacer that holds none. */
      held: undefined as HeldFake | undefined,
      /** Set, the round a verdict says it ended. */
      ended: undefined as number | undefined,
    },
    /** Prompts, settings and updates answer 503, as when the pacer is not on. */
    /** What a text names, and when the read of texts may answer; set, `namesDown` refuses it, as while CPP is away. */
    names: (_text: string): PacerNames["texts"][number] => [],
    namesAnswered: Promise.resolve() as Promise<unknown>,
    namesDown: false,
    /** Requests, prompts, settings and updates answer 503, as when the pacer is not on. */
    unavailable: false,
    calls: [] as Call[],
    /** Calls to the pacer routes made after `since` (a `performance.now()`). */
    since: (since: number) => fake.calls.filter((call) => call.at >= since),
    async handle(url: URL, request: Request): Promise<Response | undefined> {
      if (!url.pathname.startsWith("/api/experimental/pacer/")) return undefined
      const call: Call = {
        method: request.method,
        path: url.pathname.slice("/api/experimental/pacer/".length),
        query: Object.fromEntries(url.searchParams),
        // A review write's PUT is read too; another route's PUT keeps its body for the route (an upload's bytes).
        body:
          request.method === "PATCH" ||
          request.method === "POST" ||
          (request.method === "PUT" && url.pathname.includes("/review/"))
            ? await bodyOf(request)
            : undefined,
        at: performance.now(),
      }
      fake.calls.push(call)
      if (fake.delay > 0) await Bun.sleep(fake.delay)
      if (call.path.endsWith("/review/waiting")) await fake.review.listAnswered
      if (call.path.includes("/review/task/"))
        await (call.method === "GET" ? fake.review.readAnswered : fake.review.writeAnswered)
      call.done = performance.now()
      return answer(call)
    },
  }
  const refuse = () =>
    json(
      {
        _tag: "ServiceUnavailableError",
        message: "CLIProxyPacer can't answer: it is not on",
        service: "cliproxypacer",
      },
      { status: 503 },
    )
  const refused = (message: string) => json({ _tag: "InvalidRequestError", message, kind: "identity" }, { status: 400 })
  const answer = (call: Call) => {
    const parts = call.path.split("/")
    if (call.path === "status") return json({ data: fake.status })
    if (call.path === "features") return json({ data: fake.features })
    if (call.path === "badges" && call.method === "POST") {
      const asked = (call.body as { sessionIDs: string[] }).sessionIDs
      return json({
        data: {
          items: asked.flatMap((sessionID) =>
            sessionID in fake.badges ? [{ sessionID, badge: fake.badges[sessionID] }] : [],
          ),
        },
      })
    }
    if (parts[0] === "chat" && parts[2] === "identities" && call.method === "GET")
      return "refused" in fake.identities ? refused(fake.identities.refused) : json({ data: fake.identities })
    if (parts[0] === "chat" && parts[2] === "identity" && call.method === "POST") {
      const linked = fake.link(call.body)
      return typeof linked === "string" ? refused(linked) : json({ data: linked })
    }
    if (parts[0] === "chat" && parts[2] === "questions") {
      if (!fake.questions) return refuse()
      if (call.method === "GET") return json({ data: fake.questions })
      return json({ data: { open: fake.questions.open, unread: fake.questions.unread, unknown: [] } })
    }
    if (parts[0] === "chat" && parts[2] === "replies") {
      const { label, search, cursor } = call.query
      if (!fake.features.replies) return refuse()
      const of = fake.replies.filter((one) => (label ? one.label === label : search ? fake.finds(one) : true))
      const from = Number(cursor ?? 0)
      const next = from + fake.repliesPage
      return json({ data: { items: of.slice(from, next), ...(next < of.length ? { next: String(next) } : {}) } })
    }
    if (parts[0] === "chat" && parts[2] === "entries")
      return json({ data: fake.entries[call.query.search ? "search" : (call.query.part as "decisions")] })
    if (parts[0] === "chat" && parts[2] === "tasks") {
      const items = fake.tasks[parts[1]!]
      return items === null ? refuse() : json({ data: { items: items ?? [] } })
    }
    if (parts[0] === "chat" && parts[2] === "names") {
      if (fake.namesDown) return refuse()
      const { texts } = call.body as { texts: string[] }
      return fake.namesAnswered.then(() => json({ data: { texts: texts.map((text) => fake.names(text)) } }))
    }
    if (parts[0] === "chat" && parts[2] === "review") {
      if (parts[3] === "known" && call.method === "POST") {
        const ids = (call.body as { ids: string[] }).ids
        return fake.review.knownAnswered.then(() =>
          json({ data: { items: ids.flatMap((id) => (fake.review.known[id] ? [fake.review.known[id]] : [])) } }),
        )
      }
      if (parts[3] === "refs" && call.method === "POST") {
        const ids = (call.body as { ids: string[] }).ids
        return fake.review.refsAnswered.then(() =>
          json({ data: { items: ids.flatMap((id) => (fake.review.refs[id] ? [fake.review.refs[id]] : [])) } }),
        )
      }
      if (parts[3] === "waiting" && fake.review.waitingDown) return refuse()
      if (parts[3] === "waiting")
        return json({
          data: {
            items: (call.query.task ? fake.review.near[call.query.task] : fake.review.waiting[parts[1]!]) ?? [],
            ...(fake.review.inTwo ? { inTwo: true } : {}),
            ...(fake.review.held ? { held: fake.review.held.says() } : {}),
          },
        })
      if (parts[3] === "task") {
        const task = decodeURIComponent(parts[4]!)
        if (call.method === "GET" && parts.length === 5) {
          const read = fake.review.reviews[task]
          return read
            ? json({ data: read })
            : json(
                { _tag: "InvalidRequestError", message: "CLIProxyPacer knows no such task.", kind: "review" },
                { status: 400 },
              )
        }
        if (parts[9] === "earlier") {
          const found = fake.review.earlier[[task, parts[6], parts[8]].join("/")]
          return found ? json({ data: found }) : refuse()
        }
        const refusal = fake.review.refusal(call)
        if (refusal === "no answer") return refuse()
        if (refusal) return json({ _tag: "InvalidRequestError", kind: "review", ...refusal }, { status: 400 })
        if (fake.review.refuse)
          return json({ _tag: "InvalidRequestError", message: fake.review.refuse, kind: "review" }, { status: 400 })
        const { withdrawn, held } = fake.review
        const body = call.body as { verdict: "pass" | "deny" }
        if (held && parts[5] === "verdict" && held.end(task, body.verdict))
          return json({ data: { state: "review", moved: true, round: 1, held: true } })
        if (held && parts[5] === "items") held.answer(task, Number(parts[6]), body.verdict)
        if (held && parts[5] === "undo") held.back(task)
        // Ended, it leaves his lists; a step's end leaves its task's entry to the test.
        if (parts[5] === "verdict") {
          const chat = parts[1]!
          fake.review.waiting[chat] = (fake.review.waiting[chat] ?? []).filter((one) => one.task.id !== task)
          fake.review.everywhere = fake.review.everywhere.filter((one) => one.task.id !== task)
        }
        return json({
          data:
            parts[5] === "verdict"
              ? { state: "done", moved: true, ...(fake.review.ended === undefined ? {} : { round: fake.review.ended }) }
              : withdrawn === undefined
                ? {}
                : { withdrawn },
        })
      }
    }
    if (call.path === "review/everywhere") return json({ data: { items: fake.review.everywhere } })
    if (parts[0] === "review" && parts[1] === "held") {
      const { held } = fake.review
      const why = held ? held.refuse : "no such call"
      if (!held || why) return json({ _tag: "InvalidRequestError", message: why, kind: "review" }, { status: 400 })
      if (parts[2] === "send") return json({ data: held.send() })
      return json({ data: call.method === "PUT" ? held.hold((call.body as { on: boolean }).on) : held.list() })
    }
    if (parts[0] === "review" && parts[1] === "file") {
      const bytes = fake.review.files[parts[2]!]
      return bytes
        ? new Response(bytes, { headers: { "content-type": "image/png" } })
        : new Response(null, { status: 400 })
    }
    if (call.path === "accounts") return json({ data: fake.accounts })
    if (call.path === "models") return json({ data: fake.models })
    if (call.path === "refresh" && call.method === "POST") return new Response(null, { status: 204 })
    if (parts[0] === "chat" && parts.length === 2 && call.method === "GET")
      return json({ data: fake.chats[parts[1]!] ?? null })
    if (parts[0] === "chat" && parts.length === 2 && call.method === "PATCH") {
      if (fake.unavailable) return refuse()
      const current = fake.chats[parts[1]!] ?? chat({ sessionID: parts[1]! })
      const change = call.body as { warming?: boolean; compactBeforeCold?: boolean; compactColdFirst?: boolean }
      const next = { ...current, switches: { ...current.switches, ...change } }
      fake.chats[parts[1]!] = next
      return json({ data: next })
    }
    if (call.path === "settings") {
      if (fake.unavailable) return refuse()
      if (call.method === "PATCH") fake.settings = { ...fake.settings, ...(call.body as Partial<PacerSettings>) }
      return json({ data: fake.settings })
    }
    if (parts[0] === "prompt") {
      if (fake.unavailable) return refuse()
      return json({ data: fake.prompts[decodeURIComponent(parts[1]!)] ?? null })
    }
    if (call.path === "notices" && call.method === "GET") return json({ data: fake.notices })
    if (parts[0] === "notices" && parts[2] === "dismiss" && call.method === "POST") {
      const requestID = decodeURIComponent(parts[1]!)
      fake.notices = fake.notices.filter((notice) => notice.requestID !== requestID)
      return json({ data: true })
    }
    throw new Error(`unexpected pacer call: ${call.method} ${call.path}`)
  }
  return fake
}

export type PacerFake = ReturnType<typeof pacerFake>

/** A request's JSON body; none when it has none. */
async function bodyOf(request: Request) {
  const text = await request.text()
  return text ? JSON.parse(text) : undefined
}

/** The TUI's config as an update writes it. */
type ConfigDraft = { -readonly [Key in keyof Config.Info]: Config.Info[Key] }

export function sessionInfo(id: string, providerID: string, parentID?: string, cost = 0) {
  return {
    id,
    projectID: "proj_test",
    title: id,
    agent: "build",
    model: { providerID, id: "claude-opus-4-5" },
    location: { directory },
    cost,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
    ...(parentID ? { parentID } : {}),
  }
}

/** An assistant step of a chat. */
export function step(
  id: string,
  extra: { created: number; completed?: number; proxyRequestID?: string; providerID?: string; tokens?: number },
) {
  return {
    id,
    type: "assistant",
    agent: "build",
    model: { providerID: extra.providerID ?? "cliproxypacer", id: "claude-opus-4-5" },
    content: [],
    time: { created: extra.created, completed: extra.completed ?? extra.created + 500 },
    ...(extra.proxyRequestID ? { proxyRequestID: extra.proxyRequestID } : {}),
    ...(extra.tokens ? { tokens: { input: extra.tokens, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } } : {}),
  } as unknown as SessionMessageInfo
}

/**
 * Mounts `content` under the providers CPP's screens use, with `fake` answering the pacer routes, a session per
 * entry of `sessions` (`CHAT` on CPP by default) and the route at `route`. `clock` drives the countdown clock.
 */
export async function renderPacer(input: {
  fake: PacerFake
  content: (scope: { pacer: Pacer }) => JSX.Element
  sessions?: Record<
    string,
    {
      providerID: string
      parentID?: string
      /** No model selected for it, as for a chat on the default model; `providerID` is then its answers'. */
      unselected?: boolean
      messages?: SessionMessageInfo[]
      /** Messages before `messages`, on the next page of the history. */
      older?: SessionMessageInfo[]
      cost?: number
    }
  >
  route?: string
  width?: number
  height?: number
  keybinds?: Partial<TuiKeybind.Keybinds>
  /** The "new-designs" experiment on. */
  newDesigns?: boolean
  /** `"default"`: the store's own clock, as the app has it. */
  clock?: ManualClock | "default"
  /** The TUI's config, which Settings change in memory, as a config file would be. */
  config?: Omit<Config.Info, "keybinds">
  /** Answers what the fake CLIProxyPacer and the chats don't. */
  fetch?: (url: URL, request: Request) => Promise<Response | undefined>
  /** Where images go: inside tmux through placeholders, or OpenTUI's own (none given). */
  imageTerminal?: ImageTerminal
  /** Where copies go; nowhere without one. */
  clipboard?: ClipboardService
}) {
  const state = await tmpdir()
  // One config for the first render and for what Settings write, so a write keeps the "new-designs" experiment.
  const initial: Config.Info = {
    ...input.config,
    keybinds: input.keybinds ?? {},
    ...(input.newDesigns ? { experimental: { ...input.config?.experimental, "new-designs": true } } : {}),
  }
  let tui: Config.Info = structuredClone(initial)
  const service = {
    get: async () => tui,
    update: async (mutate: (draft: ConfigDraft) => void) => {
      const next = structuredClone(tui)
      mutate(next)
      tui = next
      return next
    },
  }
  const events = createEventStream()
  const clock = input.clock === "default" ? undefined : (input.clock ?? new ManualClock())
  if (!input.clock) clock!.setTime(NOW)
  const sessions = input.sessions ?? { [CHAT]: { providerID: "cliproxypacer" } }
  const ready = Promise.withResolvers<void>()
  const calls = createFetch(async (url, request) => {
    const pacer = await input.fake.handle(url, request)
    if (pacer) return pacer
    const sessionID = url.pathname.match(/^\/api\/session\/([^/]+)$/)?.[1]
    const known = sessionID === undefined ? undefined : sessions[sessionID]
    if (sessionID && known) {
      const info = sessionInfo(sessionID, known.providerID, known.parentID, known.cost)
      const { model: _model, ...unselected } = info
      return json({ data: known.unselected ? unselected : info })
    }
    const messagesOf = url.pathname.match(/^\/api\/session\/([^/]+)\/message$/)?.[1]
    if (messagesOf) {
      const known = sessions[messagesOf]
      if (url.searchParams.get("cursor") === "older")
        return json({ data: [...(known?.older ?? [])].reverse(), cursor: {} })
      return json({
        data: [...(known?.messages ?? [])].reverse(),
        cursor: known?.older?.length ? { next: "older" } : {},
      })
    }
    if (url.pathname === "/api/session" && url.searchParams.has("parentID")) return json({ data: [], cursor: {} })
    return input.fetch?.(url, request)
  }, events)
  let pacer!: Pacer
  let route!: ReturnType<typeof useRoute>
  let theme!: ReturnType<typeof useTheme>
  let dispatch!: (command: string) => void
  let config!: ReturnType<typeof useConfig>
  let dialog!: ReturnType<typeof useDialog>

  function Probe() {
    const data = useData()
    pacer = usePacer()!
    route = useRoute()
    theme = useTheme()
    dispatch = Keymap.use().dispatch
    config = useConfig()
    dialog = useDialog()
    onMount(() => {
      void Promise.all(
        Object.keys(sessions).map((id) => Promise.all([data.session.sync(id), data.session.message.sync(id)])),
      ).then(() => ready.resolve(), ready.reject)
    })
    return null
  }

  const app = await testRender(
    () => (
      <TestTuiContexts directory={directory} paths={{ state: state.path }} clipboard={input.clipboard}>
        <TuiAppProvider value={{ name: "test", version: "test", channel: "test" }}>
          <StorageProvider>
            <ConfigProvider config={createTuiResolvedConfig(initial)} service={service}>
              <Keymap.Provider>
                <ToastProvider>
                  <RouteProvider initialRoute={{ type: "session", sessionID: input.route ?? CHAT }}>
                    <ClientProvider api={createApi(calls.fetch)}>
                      <DataProvider directory={directory}>
                        <LocationProvider>
                          <ThemeProvider mode="dark" source={{ discover: async () => ({}) }}>
                            <PacerProvider clock={clock}>
                              <Images terminal={input.imageTerminal}>
                                <DialogProvider>
                                  <Probe />
                                  {input.content({
                                    get pacer() {
                                      return pacer
                                    },
                                  })}
                                </DialogProvider>
                              </Images>
                            </PacerProvider>
                          </ThemeProvider>
                        </LocationProvider>
                      </DataProvider>
                    </ClientProvider>
                  </RouteProvider>
                </ToastProvider>
              </Keymap.Provider>
            </ConfigProvider>
          </StorageProvider>
        </TuiAppProvider>
      </TestTuiContexts>
    ),
    { width: input.width ?? 100, height: input.height ?? 24, kittyKeyboard: true },
  )
  await ready.promise
  // The status read once the event stream is up.
  await until(() => input.fake.calls.some((call) => call.path === "status"), 5_000)
  return {
    app,
    events,
    /** Undefined with the store's own clock. */
    clock: clock as ManualClock,
    get pacer() {
      return pacer
    },
    get route() {
      return route
    },
    get theme() {
      return theme
    },
    dispatch: (command: string) => dispatch(command),
    /** The dialogs, to open one over the screen. */
    get dialog() {
      return dialog
    },
    /** The TUI's config as last written. */
    config: () => tui,
    /** Changes the TUI's config, as a Settings row does. */
    configure: (mutate: (draft: ConfigDraft) => void) => config.update(mutate),
    /** Where this TUI keeps its storage. */
    state: state.path,
    /** Sends an event; a session's carries `durable`, its place in the session's history. */
    emit(event: { type: string; data: unknown; durable?: { aggregateID: string; seq: number; version: number } }) {
      events.emit({ id: `evt_${Math.random()}`, created: NOW, ...event } as unknown as OpenCodeEvent)
    },
    /** Resolves with the frame once one matches; events and answers arrive on their own, so this polls. */
    async frame(match: (frame: string) => boolean, timeout = 5_000) {
      const deadline = Date.now() + timeout
      while (!match(app.captureCharFrame())) {
        if (Date.now() > deadline)
          throw new Error(
            // Kitty placeholder cells, a character and its marks, shown as one block so the frame stays readable.
            `no frame matched within ${timeout} ms; the last:\n${app.captureCharFrame().replace(/\u{10EEEE}\p{M}*/gu, "▒")}`,
          )
        await Bun.sleep(2)
      }
      return app.captureCharFrame()
    },
    /** Resolves once every pacer call made so far is answered and the renderer drew what changed. */
    async settle() {
      await until(() => input.fake.calls.every((call) => call.done !== undefined), 5_000)
      await Bun.sleep(5)
      await app.renderOnce()
    },
    async [Symbol.asyncDispose]() {
      app.renderer.destroy()
      await state[Symbol.asyncDispose]()
    },
  }
}

/** The image terminal given, or OpenTUI's own images without one. */
function Images(props: ParentProps<{ terminal?: ImageTerminal }>) {
  if (!props.terminal) return props.children
  return <ImageTerminalProvider value={props.terminal}>{props.children}</ImageTerminalProvider>
}

/** The colour of the first span whose text contains `text`. */
export function colorOf(app: Awaited<ReturnType<typeof testRender>>, text: string) {
  return app
    .captureSpans()
    .lines.flatMap((line) => line.spans)
    .find((span) => span.text.includes(text))
    ?.fg.toInts()
}

/** How the first span holding the text is drawn: its colour, and whether it is dimmed. */
export function styleOf(app: Awaited<ReturnType<typeof testRender>>, text: string) {
  const span = app
    .captureSpans()
    .lines.flatMap((line) => line.spans)
    .find((span) => span.text.includes(text))
  return span && { fg: span.fg.toInts(), dim: (span.attributes & TextAttributes.DIM) !== 0 }
}
