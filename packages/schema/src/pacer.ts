export * as Pacer from "./pacer.js"

import { Schema } from "effect"
import { Agent } from "./agent.js"
import { ephemeral, inventory } from "./event.js"
import { Money } from "./money.js"
import { PersonReply } from "./person-reply.js"
import { NonNegativeInt, optional } from "./schema.js"
import { SessionID } from "./session-id.js"

// openforge's own shapes of what CLIProxyPacer (CPP) says about its accounts and the chats on it. The service's
// connection to CPP fills them; TUIs read them through the `pacer.*` routes (under /api/experimental/pacer) and the
// `pacer.*` events. They use no CPP wire names or numbers, so that a version without CPP can fill them too. Every
// time is Unix milliseconds on the service's clock: CPP's times corrected by its answers' `Date` header.

const Instant = Schema.Finite.annotate({ description: "Milliseconds since the Unix epoch, on the service's clock" })
const Percent = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 }))

/**
 * `unset`: no CPP is set up (no base URL or no key). `unreachable`: CPP doesn't answer, or refused the key.
 * `no-pacer`: the proxy answers but has no pacer, such as a plain CLIProxyAPI. `on`: the pacer answers; its change
 * stream is followed, connected beside it.
 */
export const State = Schema.Literals(["unset", "unreachable", "no-pacer", "on"]).annotate({ identifier: "Pacer.State" })
export type State = typeof State.Type

/** The service's one connection to CPP, shared by all its TUIs. */
export interface Status extends Schema.Schema.Type<typeof Status> {}
export const Status = Schema.Struct({
  state: State,
  /** When the connection entered this state. */
  since: Instant,
  /** When CPP last answered; while it is unreachable, the time the last values are from ("as of 14:02"). */
  asOf: Instant.pipe(optional),
  /** Why it is unreachable or has no pacer, in words. */
  message: Schema.String.pipe(optional),
  /** CPP refused the key (401 or 403): the service tries again only once the address or the key changes. */
  refused: Schema.Boolean,
}).annotate({ identifier: "Pacer.Status" })

/**
 * What a window's reading says. `current`: its balance and reset are known. `estimated`: both are known, the reset
 * is CPP's estimate. `partial`: its balance or its reset is unknown. `unknown`: both are. `dormant`: it hasn't started
 * (nothing used since its last reset). `awaiting-confirmation`: its reset has passed and no reading since says what
 * the new window holds.
 */
export const WindowState = Schema.Literals([
  "current",
  "estimated",
  "partial",
  "unknown",
  "dormant",
  "awaiting-confirmation",
]).annotate({ identifier: "Pacer.WindowState" })
export type WindowState = typeof WindowState.Type

/** One quota window of an account. */
export interface Window extends Schema.Schema.Type<typeof Window> {}
export const Window = Schema.Struct({
  /** Its length, with its scope when it doesn't cover every model: `5h`, `7d`, `7d opus`. */
  label: Schema.String,
  /** The models it covers: `all`, or a family such as `opus`, `sonnet` or `gemini`. */
  scope: Schema.String,
  /** Its length in seconds. */
  seconds: NonNegativeInt,
  /** Percent of the window left; absent while unknown. */
  left: Percent.pipe(optional),
  /** When it resets; absent while unknown. */
  resetsAt: Instant.pipe(optional),
  /** When `left` was read. */
  readAt: Instant.pipe(optional),
  state: WindowState,
  /**
   * The reading can't be trusted now: it is older than an hour (when CPP's routing stops counting on it), or it says
   * nothing of the window as it is (`unknown`, `awaiting-confirmation`). As of when it was answered; `staleAt` says
   * when a reading turns stale without anything new being sent.
   */
  stale: Schema.Boolean,
  /** When the reading turns stale: an hour after `readAt`. */
  staleAt: Instant.pipe(optional),
}).annotate({ identifier: "Pacer.Window" })

/** A usage reset an account has unused: used, it refills its windows at once. Only the person uses one. */
export interface UsageReset extends Schema.Schema.Type<typeof UsageReset> {}
export const UsageReset = Schema.Struct({
  /** The windows it refills, as `Window` names them; one CPP names otherwise by that name, without a length. */
  refills: Schema.Array(Schema.Struct({ scope: Schema.String, seconds: NonNegativeInt.pipe(optional) })),
  /** How many of them the account has. */
  left: NonNegativeInt,
  /** Until when it can be used: of several, the first to end; absent while unknown. */
  endsAt: Instant.pipe(optional),
}).annotate({ identifier: "Pacer.UsageReset" })

/** An account CPP spreads chats over. */
export interface Account extends Schema.Schema.Type<typeof Account> {}
export const Account = Schema.Struct({
  /**
   * CPP's opaque ID of the credential (its `auth_index`). Two logins of one address share an alias, each with its own
   * readings: a chat's account is found by this ID (`Chat.accountID`).
   */
  id: Schema.String.pipe(optional),
  /** CPP's alias of the account, the same in all of its answers to the key; never an e-mail address. */
  alias: Schema.String,
  /** CPP's provider of the account, such as `claude`, `codex` or `antigravity`. */
  provider: Schema.String,
  /** CPP's ID of its plan, such as `default_claude_max_20x` or `g1-pro-tier`. */
  plan: Schema.String.pipe(optional),
  /** The provider's own name of the plan, such as `Ultra` or `Google AI Pro` (CPP's `plan_name`). */
  planName: Schema.String.pipe(optional),
  /** Its quota windows; those that don't apply to it are left out. */
  windows: Schema.Array(Window),
  /** Its unused usage resets; absent without one, and while CPP doesn't know of any. */
  resets: Schema.Array(UsageReset).pipe(optional),
}).annotate({ identifier: "Pacer.Account" })

/** Every account the key sees, as last read. */
export interface Accounts extends Schema.Schema.Type<typeof Accounts> {}
export const Accounts = Schema.Struct({
  items: Schema.Array(Account),
  /** When they were read. */
  asOf: Instant,
}).annotate({ identifier: "Pacer.Accounts" })

/** One of CPP's models, by the providers whose accounts serve it. */
export interface Model extends Schema.Schema.Type<typeof Model> {}
export const Model = Schema.Struct({
  /** CPP's model ID, the ID of the CLIProxyPacer provider's model. */
  id: Schema.String,
  /**
   * The providers whose accounts serve it, as `Account.provider` names them in lower case, from CPP's capabilities,
   * API keys included. Empty when CPP doesn't say.
   */
  providers: Schema.Array(Schema.String),
  /**
   * Of `providers`, those only some of whose accounts serve it, by CPP's counts; which of them do, CPP doesn't say.
   * Absent when every account of each provider does.
   */
  partial: Schema.Array(Schema.String).pipe(optional),
}).annotate({ identifier: "Pacer.Model" })

/** CPP's models, by the providers whose accounts serve them, as last read. */
export interface Models extends Schema.Schema.Type<typeof Models> {}
export const Models = Schema.Struct({
  items: Schema.Array(Model),
}).annotate({ identifier: "Pacer.Models" })

/** The pings CPP sends to keep a chat's prompt cache warm while nothing else is sent. */
export interface Pings extends Schema.Schema.Type<typeof Pings> {}
export const Pings = Schema.Struct({
  /** Pings are planned: CPP keeps the cache warm until they run out or the chat sends again. */
  active: Schema.Boolean,
  nextAt: Instant.pipe(optional),
  /** Pings still planned. */
  left: NonNegativeInt,
  /** Pings sent since the chat's last request. */
  sent: NonNegativeInt,
  /** The time between two pings, in milliseconds. */
  intervalMs: NonNegativeInt.pipe(optional),
  /**
   * Why the last pings ended, while CPP remembers: `done`, `off`, `cold`, `account_changed`, `disabled`,
   * `unauthorized`, `floored`, `no_body`, `event` or `compacted`.
   */
  stopped: Schema.String.pipe(optional),
  /**
   * They ended on a failure (`stopped` is `cold`, `account_changed`, `unauthorized` or `floored`), rather than as
   * planned or by a switch.
   */
  failed: Schema.Boolean,
}).annotate({ identifier: "Pacer.Pings" })

/** Where the chat goes once its cache is cold. */
export interface NextUse extends Schema.Schema.Type<typeof NextUse> {}
export const NextUse = Schema.Struct({
  /** The account's alias. */
  account: Schema.String,
  /** That account's `Account.id`, when CPP names it: the alias may name two logins of one address. */
  accountID: Schema.String.pipe(optional),
  /** `cold_move`: the cache will be cold, so the chat may move freely; `forced_move`: its account can't keep it. */
  reason: Schema.String,
}).annotate({ identifier: "Pacer.NextUse" })

/** Where a forced move sends the chat: named whenever another account could take it. */
export interface ForceUse extends Schema.Schema.Type<typeof ForceUse> {}
export const ForceUse = Schema.Struct({
  /** The account's alias. */
  account: Schema.String,
  /** That account's `Account.id`, when CPP names it: the alias may name two logins of one address. */
  accountID: Schema.String.pipe(optional),
  /**
   * `now`: the chat's account can't serve its next step; `soon`: it is close to a floor, or reaches one within about 15
   * minutes at its recent use; `later`: neither, where the chat goes once its account reaches a floor.
   */
  when: Schema.Literals(["now", "soon", "later"]),
}).annotate({ identifier: "Pacer.ForceUse" })

/** The chat's own switches, as they resolve for it on CPP. */
export interface Switches extends Schema.Schema.Type<typeof Switches> {}
export const Switches = Schema.Struct({
  /** CPP pings the chat to keep its cache warm (off for a model CPP doesn't ping unless switched on). */
  warming: Schema.Boolean,
  /** CPP asks to compact the chat before its cache goes cold. */
  compactBeforeCold: Schema.Boolean,
  /**
   * CPP asks to compact the chat first, on a cheap model it picks, when its cache has gone cold and it is at least
   * `Chat.size.threshold` large; then its next step goes out from the summary.
   */
  compactColdFirst: Schema.Boolean,
}).annotate({ identifier: "Pacer.Switches" })

/** How large the chat is, against the size from which CPP compacts a cold chat first. */
export interface Size extends Schema.Schema.Type<typeof Size> {}
export const Size = Schema.Struct({
  /** Tokens of its prompt, by its newest answered step. */
  tokens: NonNegativeInt,
  /** CPP's `warming.fresh_tokens` for the chat: a cold chat this large or larger compacts first. */
  threshold: NonNegativeInt,
}).annotate({ identifier: "Pacer.Size" })

/** One chat as CPP sees it. */
export interface Chat extends Schema.Schema.Type<typeof Chat> {}
export const Chat = Schema.Struct({
  sessionID: SessionID,
  /** CPP's model for the chat. */
  model: Schema.String.pipe(optional),
  /** The provider of the account serving it. */
  provider: Schema.String.pipe(optional),
  /** The alias of the account serving the chat, or of the one that served it last. */
  account: Schema.String.pipe(optional),
  /** That account's `Account.id`: the alias may name two logins of one address. */
  accountID: Schema.String.pipe(optional),
  /** Its prompt cache is warm now. */
  warm: Schema.Boolean,
  /** When the cache goes cold unless something is sent: moves forward at every ping. */
  warmUntil: Instant.pipe(optional),
  /**
   * When the cache goes cold if nothing more is sent, the toolbar's countdown: `warmUntil` plus the pings left times
   * their interval while pings are planned and warming is on, else `warmUntil`. Unlike `warmUntil` it doesn't move at each
   * ping.
   */
  coldAt: Instant.pipe(optional),
  pings: Pings,
  /** When CPP asks (or asked) to compact the chat, while it does. */
  compactAt: Instant.pipe(optional),
  /** `before-cold`: compact before the cache goes cold; `cold`: compact the cold chat before its next step. */
  compactReason: Schema.Literals(["before-cold", "cold"]).pipe(optional),
  nextUse: NextUse.pipe(optional),
  forceUse: ForceUse.pipe(optional),
  switches: Switches,
  /**
   * The chat's newest step told CPP it compacts a cold chat first when asked (its `X-Pacer-Compact` carried `cold`,
   * which openforge sends only with automatic compaction on): `compactColdFirst` then takes effect for it. Absent while
   * CPP doesn't say.
   */
  coldAskAnnounced: Schema.Boolean.pipe(optional),
  /** Its size and CPP's threshold for it; absent until CPP knows its size (it has no answered step yet). */
  size: Size.pipe(optional),
  /** When it was read. */
  asOf: Instant,
}).annotate({ identifier: "Pacer.Chat" })

/** A change to a chat's switches; an absent switch stays as it is. */
export interface ChatUpdate extends Schema.Schema.Type<typeof ChatUpdate> {}
export const ChatUpdate = Schema.Struct({
  warming: Schema.Boolean.pipe(optional),
  compactBeforeCold: Schema.Boolean.pipe(optional),
  compactColdFirst: Schema.Boolean.pipe(optional),
}).annotate({ identifier: "Pacer.ChatUpdate" })

/** Who writes a chat's summaries when it compacts: CLIProxyPacer, or openforge itself. */
export const SummaryWriter = Schema.Literals(["cliproxypacer", "openforge"]).annotate({
  identifier: "Pacer.SummaryWriter",
})
export type SummaryWriter = typeof SummaryWriter.Type

/**
 * CPP's compaction asks for all of the key's chats: its key level, as it applies to them (the key's own value, else
 * the server's, else the default). A chat's own switch (`Switches`) wins over it.
 */
export interface Settings extends Schema.Schema.Type<typeof Settings> {}
export const Settings = Schema.Struct({
  /** Compact a cold, large chat first, on a cheap model CPP picks (`Switches.compactColdFirst`). */
  compactColdFirst: Schema.Boolean,
  /** Compact a chat before its cache goes cold (`Switches.compactBeforeCold`). */
  compactBeforeCold: Schema.Boolean,
  /**
   * Who writes the chats' summaries: CLIProxyPacer (its `compaction.writer` `server`, or unset) or openforge
   * (`client`). Absent while the service can't tell.
   */
  summaryWriter: SummaryWriter.pipe(optional),
  /**
   * CLIProxyPacer keeps the user's own earlier messages after its summaries (`compaction.user_messages`). Absent while
   * the service can't tell.
   */
  keepUserMessages: Schema.Boolean.pipe(optional),
}).annotate({ identifier: "Pacer.Settings" })

/** A change to the compaction asks for all chats, at the key level; an absent ask stays as it is. */
export interface SettingsUpdate extends Schema.Schema.Type<typeof SettingsUpdate> {}
export const SettingsUpdate = Schema.Struct({
  compactColdFirst: Schema.Boolean.pipe(optional),
  compactBeforeCold: Schema.Boolean.pipe(optional),
  summaryWriter: SummaryWriter.pipe(optional),
  keepUserMessages: Schema.Boolean.pipe(optional),
}).annotate({ identifier: "Pacer.SettingsUpdate" })

/** What the TUI's commands and links follow: what the connected CPP offers, from its capabilities as last read, and a flag. */
export interface Features extends Schema.Schema.Type<typeof Features> {}
export const Features = Schema.Struct({
  /**
   * Agents' identities and the `identity` event (the workspace's reference `docs/reference/agent-identity-api.md`):
   * `/identity` is offered only then.
   */
  identities: Schema.Boolean,
  /**
   * Each chat's agent's badge with the chat (the workspace's spec `docs/specs/agent-badges.md`, section 3, item 3):
   * the TUI colours titles only then.
   */
  badges: Schema.Boolean,
  /**
   * The person's review in the TUI (the workspace's spec `docs/specs/review-in-openforge.md`): its screen, task ids as
   * links and the sidebar's Review section show only then.
   */
  review: Schema.Boolean,
  /**
   * References to reviews as links (the workspace's spec `docs/specs/links-to-review-items.md`), by the service's flag
   * `review_links`: without it they stay as written, and task ids alone are links.
   */
  reviewLinks: Schema.Boolean,
  /**
   * CPP keeps which questions wait for the person (`memory.questions`): the sidebar's Questions line counts those of the
   * chat's project only then, else the shown chat's own, by its replies.
   */
  questions: Schema.Boolean,
  /** CPP gives the replies of a project's main chats, by label and by search ({@link Replies}). */
  replies: Schema.Boolean,
  /** What a chat's text names shown by its kind and name ({@link Names}): it then takes the place of the two before. */
  names: Schema.Boolean,
  /** CPP takes the person's note on a task itself: what he wrote on an item that left its review is sent so. */
  taskNote: Schema.Boolean.pipe(optional),
  /** CPP gives a review item's earlier versions with the person's answers ({@link ReviewEarlier}). */
  reviewEarlier: Schema.Boolean.pipe(optional),
}).annotate({ identifier: "Pacer.Features" })

/** Parts of a chat's texts, as written: a reply's blocks, a message. */
export interface NamesQuery extends Schema.Schema.Type<typeof NamesQuery> {}
export const NamesQuery = Schema.Struct({
  texts: Schema.Array(Schema.String),
}).annotate({ identifier: "Pacer.NamesQuery" })

/** What stands in a text for something CLIProxyPacer knows, and what it is. */
export interface NamedPlace extends Schema.Schema.Type<typeof NamedPlace> {}
export const NamedPlace = Schema.Struct({
  /** Where in the text, in UTF-16 units. */
  start: NonNegativeInt,
  end: NonNegativeInt,
  /** `task`, `step`, `issue`, `goal`, `rule`, `memory`, `review`, `chat`, `project`, `page`, or one yet to come. */
  kind: Schema.String,
  /** The kind as a person reads it. */
  word: Schema.String,
  name: Schema.String,
  id: Schema.String.pipe(optional),
  /** Its project; absent for the chat's own, and for what has none. */
  project: Schema.Struct({ id: Schema.String, name: Schema.String }).pipe(optional),
  /** A review's round and item, when they are named; `beside`: the text says them itself next to the place. */
  round: Schema.Finite.pipe(optional),
  item: Schema.Finite.pipe(optional),
  beside: Schema.Boolean.pipe(optional),
  /** A chat's own id. */
  chat: Schema.String.pipe(optional),
  /** Its page on the dashboard. */
  url: Schema.String.pipe(optional),
}).annotate({ identifier: "Pacer.NamedPlace" })

/** What each of the texts asked names, in the order asked. */
export interface Names extends Schema.Schema.Type<typeof Names> {}
export const Names = Schema.Struct({
  texts: Schema.Array(Schema.Array(NamedPlace)),
}).annotate({ identifier: "Pacer.Names" })

// The person's review in the TUI (the workspace's spec `docs/specs/review-in-openforge.md`): a task's review as the
// dashboard shows it, the tasks a chat's words name, what waits for the person by chat tree, and his answers.

/** A task or step as a review names it. */
export interface ReviewTask extends Schema.Schema.Type<typeof ReviewTask> {}
export const ReviewTask = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  state: Schema.String,
  /** A step's task. */
  parent: Schema.Struct({ id: Schema.String, title: Schema.String }).pipe(optional),
}).annotate({ identifier: "Pacer.ReviewTask" })

/** A file of a review item: a picture (its pixel size) or a text (its lines). */
export interface ReviewFile extends Schema.Schema.Type<typeof ReviewFile> {}
export const ReviewFile = Schema.Struct({
  sha256: Schema.String,
  mime: Schema.String,
  width: Schema.Finite.pipe(optional),
  height: Schema.Finite.pipe(optional),
  lines: Schema.Finite.pipe(optional),
  /** On a video or a sound file, whose picture is its first frame or its wave: what it is, and its length in ms. */
  clip: Schema.Struct({ kind: Schema.Literals(["video", "sound"]), ms: Schema.Finite }).pipe(optional),
}).annotate({ identifier: "Pacer.ReviewFile" })

export const ReviewAnswer = Schema.Literals(["pass", "deny", "dismiss"]).annotate({ identifier: "Pacer.ReviewAnswer" })
export type ReviewAnswer = typeof ReviewAnswer.Type

/**
 * What the person is asked to judge of an item, and so what his pass covers: all of it, only the part `text` says, or
 * nobody wrote it, whose pass counts as before.
 */
export const ReviewToJudge = Schema.Struct({
  scope: Schema.Literals(["everything", "part", "not_written"]),
  /** The part, in the maker's words. */
  text: Schema.String.pipe(optional),
  /**
   * Beside a part, how everything else of the item stands: never passed (`not_judged`); passed in an earlier version,
   * and the item's reviewer hasn't compared the two (`not_compared`), says nothing else changed (`unchanged`), whereby a
   * pass for the part leaves nothing to judge, or says something did (`changed`).
   */
  rest: Schema.Literals(["not_judged", "not_compared", "unchanged", "changed"]).pipe(optional),
}).annotate({ identifier: "Pacer.ReviewToJudge" })
export interface ReviewToJudge extends Schema.Schema.Type<typeof ReviewToJudge> {}

/** One item of a round: a picture beside what it is compared with, a text, or a decision. */
export interface ReviewItem extends Schema.Schema.Type<typeof ReviewItem> {}
export const ReviewItem = Schema.Struct({
  n: Schema.Finite,
  /** The number people and agents know it by, when it isn't `n`, by which it is written to. */
  place: Schema.Finite.pipe(optional),
  /** Which item of its task it is, in every round and version of it; absent from a CPP that doesn't say. */
  item: Schema.String.pipe(optional),
  version: Schema.Finite.pipe(optional),
  kind: Schema.Literals(["picture", "text", "decision"]),
  name: Schema.String,
  /** One for the whole item, its comparison too; none on a decision, nor from a CPP that doesn't send it. */
  toJudge: ReviewToJudge.pipe(optional),
  /** The agent's words on the item. */
  comment: Schema.String.pipe(optional),
  /** The person's answer. */
  verdict: ReviewAnswer.pipe(optional),
  /** The option a decision took, from 1. */
  choice: Schema.Finite.pipe(optional),
  /** The reviewer's answer (a lead's or a judge's), and who gave it. */
  judged: Schema.Struct({ answer: ReviewAnswer, choice: Schema.Finite.pipe(optional), by: Schema.String }).pipe(
    optional,
  ),
  file: ReviewFile.pipe(optional),
  compare: ReviewFile.pipe(optional),
  compareName: Schema.String.pipe(optional),
  /** The agent's words on what in the comparison the picture is checked against. */
  compareComment: Schema.String.pipe(optional),
  question: Schema.String.pipe(optional),
  options: Schema.Array(Schema.String).pipe(optional),
  /** Why it needs the person, a word that may be one yet to come; null: it doesn't. Absent on a round his list doesn't show. */
  needs: Schema.NullOr(Schema.String).pipe(optional),
  /** On an item of a replaced round: the one that waits for the person in its place, item `n` of `task`'s `round`. */
  newer: Schema.Struct({
    task: Schema.String,
    title: Schema.String,
    round: Schema.Finite,
    n: Schema.Finite,
  }).pipe(optional),
}).annotate({ identifier: "Pacer.ReviewItem" })

/**
 * Where a note is on its item: on a picture (`result`, `compare`) a box in the picture's pixels, an outline its
 * `points` within it; on a text (`text`, a comparison that is a text) its lines from `line` to `to`, `quote` their words.
 */
const NotePlace = {
  x: Schema.Finite.pipe(optional),
  y: Schema.Finite.pipe(optional),
  w: Schema.Finite.pipe(optional),
  h: Schema.Finite.pipe(optional),
  /** An outline's points, 3 to 64; its box their bounds. */
  points: Schema.Array(Schema.Tuple([Schema.Finite, Schema.Finite])).pipe(optional),
  line: Schema.Finite.pipe(optional),
  to: Schema.Finite.pipe(optional),
  quote: Schema.String.pipe(optional),
}

/** A note on an item: the item's comment (`item`, a decision's `decision`), or a mark on a part of it. */
export interface ReviewNote extends Schema.Schema.Type<typeof ReviewNote> {}
export const ReviewNote = Schema.Struct({
  id: Schema.String,
  item: Schema.Finite,
  pane: Schema.String,
  text: Schema.String,
  /** Who wrote it, in words; absent for the person's own. */
  by: Schema.String.pipe(optional),
  /** Where on the item, in words ("box at 412,230 size 200×80", "lines 3–5"); absent for a comment. */
  where: Schema.String.pipe(optional),
  ...NotePlace,
}).annotate({ identifier: "Pacer.ReviewNote" })

/**
 * The person's end of a review that is held: nobody hears of it until he sends it. `verdict` by his answers as they
 * stand; `why` it stayed when the others were sent, in words.
 */
const HeldEnd = {
  at: Instant,
  verdict: Schema.Literals(["pass", "deny"]),
  why: Schema.String.pipe(optional),
}

export interface ReviewRound extends Schema.Schema.Type<typeof ReviewRound> {}
export const ReviewRound = Schema.Struct({
  round: Schema.Finite,
  opened: Instant,
  /** Who sent it, in words. */
  by: Schema.String.pipe(optional),
  /** What CPP says to the person before he judges it, as that it is blind; there for as long as it holds. */
  notice: Schema.String.pipe(optional),
  comment: Schema.String.pipe(optional),
  verdict: Schema.Literals(["pass", "deny"]).pipe(optional),
  /** An open round that a lead or a job is to judge before the person; he may answer it all the same. */
  lead: Schema.Literal(true).pipe(optional),
  /**
   * Set on a round that ended without a verdict, which takes no answers: `why` as CPP says it (`task`: its task ended,
   * `taken`: its lead took it back, `replaced`: round `round` of `task` has its items), nothing when CPP doesn't.
   */
  closed: Schema.Struct({
    why: Schema.String.pipe(optional),
    task: Schema.String.pipe(optional),
    round: Schema.Finite.pipe(optional),
  }).pipe(optional),
  decided: Instant.pipe(optional),
  /** His end of it that is held: the round itself is open to him, his answers in it. */
  held: Schema.Struct(HeldEnd).pipe(optional),
  items: Schema.Array(ReviewItem),
  notes: Schema.Array(ReviewNote),
}).annotate({ identifier: "Pacer.ReviewRound" })

/** A task's review, every round, newest last. */
export interface Review extends Schema.Schema.Type<typeof Review> {}
export const Review = Schema.Struct({
  task: ReviewTask,
  project: Schema.Struct({ id: Schema.String, name: Schema.String }),
  goal: Schema.Struct({ id: Schema.String, title: Schema.String }).pipe(optional),
  /** He sees what needs him apart from the rest, by the items' `needs`: CPP's setting. */
  inTwo: Schema.Boolean.pipe(optional),
  rounds: Schema.Array(ReviewRound),
  /** The round to open when none is asked for: the newest ready for the person, else the newest; from a CPP that says. */
  opens: Schema.Finite.pipe(optional),
  /**
   * A top-level task whose steps have items waiting for the person: each part that waits, a step's round or the task's
   * own, with its waiting items' numbers, those that need him with why, and those their reviewer passed.
   */
  waiting: Schema.Array(
    Schema.Struct({
      task: Schema.String,
      title: Schema.String,
      round: Schema.Finite,
      items: Schema.Array(Schema.Finite),
      needs: Schema.Array(
        Schema.Struct({ n: Schema.Finite, item: Schema.String.pipe(optional), why: Schema.String }),
      ).pipe(optional),
      passed: Schema.Array(Schema.Finite).pipe(optional),
      held: Schema.Struct(HeldEnd).pipe(optional),
    }),
  ).pipe(optional),
  /** The summary for the person of a round without items. */
  summary: Schema.String.pipe(optional),
  /**
   * Set while it waits for the person with nothing attached: what he judges it by, the notes written on it, newest first
   * (without `by` his own), and what it asked for. His verdict is on the task or step whole.
   */
  unattached: Schema.Struct({
    description: Schema.String.pipe(optional),
    notes: Schema.Array(Schema.Struct({ text: Schema.String, by: Schema.String.pipe(optional), at: Instant })),
  }).pipe(optional),
}).annotate({ identifier: "Pacer.Review" })

/** A review item's earlier versions as CPP ranks them, the best first, three at most; none when nothing earlier is like it. */
export interface ReviewEarlier extends Schema.Schema.Type<typeof ReviewEarlier> {}
export const ReviewEarlier = Schema.Struct({
  versions: Schema.Array(
    Schema.Struct({
      task: Schema.String,
      title: Schema.String,
      /** Of the item's own task or step. */
      own: Schema.Boolean,
      /** When the person's answer on it was settled, else when its round was decided. */
      answered: Instant.pipe(optional),
      /** The round it was in, holding it alone with its answers and notes. */
      round: ReviewRound,
    }),
  ),
  /** Another subject's scored close to the best: that may not be the right one. */
  likely: Schema.Boolean,
}).annotate({ identifier: "Pacer.ReviewEarlier" })

/** The words of a chat a TUI asks about: which of them are tasks. */
export interface ReviewKnownQuery extends Schema.Schema.Type<typeof ReviewKnownQuery> {}
export const ReviewKnownQuery = Schema.Struct({
  ids: Schema.Array(Schema.String).check(Schema.isMaxLength(200)),
}).annotate({ identifier: "Pacer.ReviewKnownQuery" })

/** The words asked that are tasks of the chat's project. */
export interface ReviewKnown extends Schema.Schema.Type<typeof ReviewKnown> {}
export const ReviewKnown = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      ...ReviewTask.fields,
      /** Its latest round. */
      round: Schema.Finite.pipe(optional),
      /** How many of its latest round's items wait for the person. */
      waiting: NonNegativeInt,
    }),
  ),
}).annotate({ identifier: "Pacer.ReviewKnown" })

/** The tasks a TUI's review references name (`review:<project>/<task>/…`), of any project the person can see. */
export interface ReviewRefsQuery extends Schema.Schema.Type<typeof ReviewRefsQuery> {}
export const ReviewRefsQuery = Schema.Struct({
  ids: Schema.Array(Schema.String).check(Schema.isMaxLength(200)),
}).annotate({ identifier: "Pacer.ReviewRefsQuery" })

/** Those of the tasks asked that are there. */
export interface ReviewRefs extends Schema.Schema.Type<typeof ReviewRefs> {}
export const ReviewRefs = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      ...ReviewTask.fields,
      /** Its project; absent for the chat's own. */
      project: Schema.Struct({ id: Schema.String, name: Schema.String }).pipe(optional),
    }),
  ),
}).annotate({ identifier: "Pacer.ReviewRefs" })

/** A review in one of the person's lists. */
const WaitingEntry = {
  task: Schema.Struct({
    id: ReviewTask.fields.id,
    title: ReviewTask.fields.title,
    parent: ReviewTask.fields.parent,
  }),
  /** Its goal, a step's its task's; absent without one. */
  goal: Schema.Struct({ id: Schema.String, title: Schema.String }).pipe(optional),
  /** The round that waits; none for a task whose steps' items wait. */
  round: Schema.Finite.pipe(optional),
  /** When it started waiting. */
  since: Instant,
  /** When the newest of its items that wait was handed in; absent from a CPP that doesn't say. */
  newest: Instant.pipe(optional),
  /** Its round's items, and how many of them wait for the person: none where a note alone waits. */
  items: NonNegativeInt,
  waiting: NonNegativeInt,
  /** How many of its items ask the person something he hasn't answered; absent from a CPP that doesn't say. */
  questions: NonNegativeInt.pipe(optional),
  /** Whether it waits for him or its reviewer passed all of it; absent from a CPP that doesn't say: it waits then. */
  part: Schema.Literals(["waiting", "passed"]).pipe(optional),
  /** Why it needs him, the first reason first, each with its number of items; `why` may be one yet to come. */
  needs: Schema.Array(Schema.Struct({ why: Schema.String, items: NonNegativeInt })).pipe(optional),
  /** A task's: how many of its steps have items waiting; and the step, when its items are all that waits. */
  steps: NonNegativeInt.pipe(optional),
  step: Schema.Struct({ id: Schema.String, title: Schema.String }).pipe(optional),
}

/**
 * The reviews waiting for the person in a chat's project, longest waiting first; from a CPP that keeps no questions, those
 * the chat or the chats under it made or handed in.
 */
export interface ReviewWaiting extends Schema.Schema.Type<typeof ReviewWaiting> {}
export const ReviewWaiting = Schema.Struct({
  /** He sees the list in two parts, by each entry's `part`: CPP's setting; absent while he sees one list. */
  inTwo: Schema.Boolean.pipe(optional),
  /**
   * Whether his reviews are held now, one state for all his projects and devices, and how many are; absent from a CPP
   * that can't hold them, or for a key whose person may not.
   */
  held: Schema.Struct({ on: Schema.Boolean, count: NonNegativeInt }).pipe(optional),
  items: Schema.Array(
    Schema.Struct({
      ...WaitingEntry,
      /** Its project, by the ID a review's own read names it by. */
      project: Schema.Struct({ id: Schema.String, name: Schema.String }).pipe(optional),
      /** The main chat it comes from, where that is another than the asking chat's own; absent while not known here. */
      chat: Schema.Struct({ sessionID: SessionID, title: Schema.String }).pipe(optional),
    }),
  ),
}).annotate({ identifier: "Pacer.ReviewWaiting" })

/**
 * The top-level tasks with items waiting for the person in all his projects, each once however many of its steps have
 * some, longest waiting first; none for a key the owner doesn't let read them.
 */
export interface ReviewEverywhere extends Schema.Schema.Type<typeof ReviewEverywhere> {}
export const ReviewEverywhere = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      project: Schema.Struct({ id: Schema.String, name: Schema.String.pipe(optional) }),
      task: Schema.Struct({ id: ReviewTask.fields.id, title: ReviewTask.fields.title }),
      since: Instant,
      part: WaitingEntry.part,
    }),
  ),
}).annotate({ identifier: "Pacer.ReviewEverywhere" })

/** The active tasks of a chat and the chats under it, the last changed first; none from a CPP that can't say. */
export interface ActiveTasks extends Schema.Schema.Type<typeof ActiveTasks> {}
export const ActiveTasks = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      /** How many of its steps are done, of how many; `total` 0 for a task without steps. */
      steps: Schema.Struct({ done: NonNegativeInt, total: NonNegativeInt }),
      /** The step being worked on. */
      step: Schema.Struct({ id: Schema.String, title: Schema.String }).pipe(optional),
      /** What it counts, where that began, is and is good enough; `reached` once it is there, up or down. */
      number: Schema.Struct({
        counts: Schema.String,
        from: Schema.Finite,
        now: Schema.Finite,
        good: Schema.Finite,
        reached: Schema.Boolean,
      }).pipe(optional),
      /** What the person will see when it is done, where no number makes sense. */
      shows: Schema.String.pipe(optional),
      /** What went in since something last came out, in normal results; there only while that is a lot. */
      meter: Schema.Struct({ times: Schema.Finite }).pipe(optional),
    }),
  ),
}).annotate({ identifier: "Pacer.ActiveTasks" })

/** What a sending of the held reviews did: how many went, to how many chats, and those that stayed, each with why. */
export interface ReviewHeldSent extends Schema.Schema.Type<typeof ReviewHeldSent> {}
export const ReviewHeldSent = Schema.Struct({
  sent: NonNegativeInt,
  chats: NonNegativeInt,
  left: Schema.Array(Schema.Struct({ task: Schema.String, title: Schema.String, why: Schema.String })),
}).annotate({ identifier: "Pacer.ReviewHeldSent" })

/** The reviews the person ended and hasn't sent, of every project his key reaches, the one he ended last first. */
export interface ReviewHeld extends Schema.Schema.Type<typeof ReviewHeld> {}
export const ReviewHeld = Schema.Struct({
  on: Schema.Boolean,
  count: NonNegativeInt,
  items: Schema.Array(
    Schema.Struct({
      ...WaitingEntry,
      project: Schema.Struct({ id: Schema.String, name: Schema.String }),
      /** How many of its items are of each kind (`picture`, `text`, `decision`, or one yet to come). */
      kinds: Schema.Record(Schema.String, NonNegativeInt).pipe(optional),
      held: Schema.Struct({
        ...HeldEnd,
        passed: NonNegativeInt,
        denied: NonNegativeInt,
        dismissed: NonNegativeInt,
      }),
    }),
  ),
  /** What turning it off sent. */
  sent: ReviewHeldSent.pipe(optional),
}).annotate({ identifier: "Pacer.ReviewHeld" })

/** Which end of review to take back: a round's, or with `held` all that is held of the review, its steps' too. */
export interface ReviewUndo extends Schema.Schema.Type<typeof ReviewUndo> {}
export const ReviewUndo = Schema.Struct({
  round: Schema.Finite.pipe(optional),
  held: Schema.Literal(true).pipe(optional),
}).annotate({ identifier: "Pacer.ReviewUndo" })

/** The item's version he saw: CPP refuses the write where another stands by now, or none. */
const SeenVersion = { version: Schema.Finite.pipe(optional) }

/** The person's answer to one item: `null` clears it; `choice` a decision's option. */
export interface ReviewMark extends Schema.Schema.Type<typeof ReviewMark> {}
export const ReviewMark = Schema.Struct({
  verdict: Schema.NullOr(ReviewAnswer),
  choice: Schema.Finite.pipe(optional),
  ...SeenVersion,
}).annotate({ identifier: "Pacer.ReviewMark" })

/**
 * A note of the person's: an item's comment (a picture's or text's `item` note, a decision's `decision` note), or a mark
 * on a picture (`result`, `compare`: a box, or an outline with its box) or on a text's lines (`text`, or `compare` on a
 * comparison that is a text).
 */
export interface ReviewNoteWrite extends Schema.Schema.Type<typeof ReviewNoteWrite> {}
export const ReviewNoteWrite = Schema.Struct({
  item: Schema.Finite,
  pane: Schema.Literals(["item", "decision", "result", "compare", "text"]),
  text: Schema.String,
  ...NotePlace,
  ...SeenVersion,
}).annotate({ identifier: "Pacer.ReviewNoteWrite" })

/** The person's end of review. */
export interface ReviewVerdict extends Schema.Schema.Type<typeof ReviewVerdict> {}
export const ReviewVerdict = Schema.Struct({
  verdict: Schema.Literals(["pass", "deny"]),
  comment: Schema.String.pipe(optional),
  /** He sent a deny without words after being asked why twice. */
  unexplained: Schema.Boolean.pipe(optional),
  /** It ends what needs him alone: the others he left keep their reviewer's pass. */
  needed: Schema.Boolean.pipe(optional),
}).annotate({ identifier: "Pacer.ReviewVerdict" })

/** What a write did: a round its change opened was withdrawn; the round a verdict ended, and where it left the task. */
export interface ReviewWritten extends Schema.Schema.Type<typeof ReviewWritten> {}
export const ReviewWritten = Schema.Struct({
  withdrawn: Schema.Finite.pipe(optional),
  round: Schema.Finite.pipe(optional),
  state: Schema.String.pipe(optional),
  moved: Schema.Boolean.pipe(optional),
  /** The end is held: nobody hears of it until he sends it. */
  held: Schema.Literal(true).pipe(optional),
}).annotate({ identifier: "Pacer.ReviewWritten" })

/**
 * A question that waits for the person (the workspace's `docs/specs/questions.md`): one a reply asks, labelled
 * `[person: question]`, or one a review holds (`review`), which is answered there.
 */
export interface Question extends Schema.Schema.Type<typeof Question> {}
export const Question = Schema.Struct({
  /** CPP's name of it, handed back as it came. */
  id: Schema.String,
  /** The chat that asked, and its title; absent while CPP doesn't know openforge's ID of it. */
  sessionID: SessionID.pipe(optional),
  title: Schema.String.pipe(optional),
  at: Instant,
  /** When the person opened it: it stays open and only looks calmer. */
  read: Instant.pipe(optional),
  /** Its first line, and all of it, both without the label. */
  line: Schema.String,
  text: Schema.String,
  /** A reply's: the message that asks; absent for one from before CPP was told it. */
  messageID: Schema.String.pipe(optional),
  options: Schema.Array(Schema.String).pipe(optional),
  /** A review's: its task with its title, its step when that holds it, its round, and its item by the number people know it by. */
  review: Schema.Struct({
    task: Schema.String,
    title: Schema.String,
    step: Schema.Struct({ id: Schema.String, title: Schema.String }).pipe(optional),
    round: Schema.Finite.pipe(optional),
    item: Schema.Finite.pipe(optional),
  }).pipe(optional),
}).annotate({ identifier: "Pacer.Question" })

const questionsLeft = {
  /** How many he has neither answered nor dismissed. */
  open: NonNegativeInt,
  /** How many of them he hasn't opened. */
  unread: NonNegativeInt,
  /** When the newest of them was asked; absent without one. */
  newest: Instant.pipe(optional),
}

/** The questions of a chat's project that wait for the person, from all its main chats, the newest first. */
export interface Questions extends Schema.Schema.Type<typeof Questions> {}
export const Questions = Schema.Struct({ ...questionsLeft, items: Schema.Array(Question) }).annotate({
  identifier: "Pacer.Questions",
})

/**
 * What the person did with questions: `read` opened them, `dismissed` closed them without an answer, `answered` sent an
 * answer just now, `open` takes either back.
 */
export interface QuestionsChange extends Schema.Schema.Type<typeof QuestionsChange> {}
export const QuestionsChange = Schema.Struct({
  ids: Schema.Array(Schema.String),
  what: Schema.Literals(["read", "dismissed", "open", "answered"]),
}).annotate({ identifier: "Pacer.QuestionsChange" })

/** What is left open after a change, and the ids CPP doesn't know. */
export interface QuestionsLeft extends Schema.Schema.Type<typeof QuestionsLeft> {}
export const QuestionsLeft = Schema.Struct({ ...questionsLeft, unknown: Schema.Array(Schema.String) }).annotate({
  identifier: "Pacer.QuestionsLeft",
})

/** The final reply of a turn in one of a project's main chats, as CPP's log has it. */
export interface Reply extends Schema.Schema.Type<typeof Reply> {}
export const Reply = Schema.Struct({
  id: Schema.String,
  /** The chat that wrote it, if it is openforge's, and its title. */
  sessionID: SessionID.pipe(optional),
  title: Schema.String.pipe(optional),
  label: PersonReply.Kind.pipe(optional),
  /** Without the header its label comes from. */
  text: Schema.String,
  /** Its message; not known of an older one. */
  messageID: Schema.String.pipe(optional),
  /** For one labelled Question: its id among the questions, and what became of it. */
  question: Schema.Struct({
    id: Schema.String,
    state: Schema.Literals(["open", "answered", "dismissed"]),
  }).pipe(optional),
  at: Instant,
}).annotate({ identifier: "Pacer.Reply" })

/** A page of them, the newest first; `next` names the page after it. */
export interface Replies extends Schema.Schema.Type<typeof Replies> {}
export const Replies = Schema.Struct({ items: Schema.Array(Reply), next: Schema.String.pipe(optional) }).annotate({
  identifier: "Pacer.Replies",
})

/** Which of them: those with a label, or what `search` finds by words and meaning, the best first; else all. */
export interface RepliesQuery extends Schema.Schema.Type<typeof RepliesQuery> {}
export const RepliesQuery = Schema.Struct({
  label: PersonReply.Kind.pipe(optional),
  search: Schema.String.pipe(optional),
  cursor: Schema.String.pipe(optional),
}).annotate({ identifier: "Pacer.RepliesQuery" })

/**
 * One of a project's decisions or memories on CPP. A `rule` is a decision too: one of the standing rules every chat it is
 * for gets.
 */
export interface Entry extends Schema.Schema.Type<typeof Entry> {}
export const Entry = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(["decision", "rule", "memory"]),
  headline: Schema.String.pipe(optional),
  text: Schema.String,
  /** What it rests on. */
  basis: Schema.String.pipe(optional),
  /** Who wrote it down, and in which chat of openforge's. */
  by: Schema.String.pipe(optional),
  sessionID: SessionID.pipe(optional),
  at: Instant,
}).annotate({ identifier: "Pacer.Entry" })

/** A page of them, the newest first; `next` names the page after it. */
export interface Entries extends Schema.Schema.Type<typeof Entries> {}
export const Entries = Schema.Struct({ items: Schema.Array(Entry), next: Schema.String.pipe(optional) }).annotate({
  identifier: "Pacer.Entries",
})

/** Which of them: a page of one part, or what `search` finds in both by words and meaning, the best first. */
export interface EntriesQuery extends Schema.Schema.Type<typeof EntriesQuery> {}
export const EntriesQuery = Schema.Struct({
  part: Schema.Literals(["decisions", "memories"]).pipe(optional),
  search: Schema.String.pipe(optional),
  cursor: Schema.String.pipe(optional),
}).annotate({ identifier: "Pacer.EntriesQuery" })

/**
 * A chat's agent's badge as the TUI uses it (the workspace's spec `docs/specs/agent-badges.md`, section 3, item 3): the
 * background of the identity's one colour scheme, which the chat's title shows in, made readable on what it is drawn
 * on, and its hue. The agent theme draws the chat in both: the hue, and the background's lightness as its shade.
 */
export interface Badge extends Schema.Schema.Type<typeof Badge> {}
export const Badge = Schema.Struct({
  /** `#rrggbb`, lower case. */
  background: Schema.String,
  /** 0 to 345, in steps of 15. */
  hue: Schema.Finite,
}).annotate({ identifier: "Pacer.Badge" })

/** The chats a TUI asks the badges of. */
export interface BadgesQuery extends Schema.Schema.Type<typeof BadgesQuery> {}
export const BadgesQuery = Schema.Struct({
  sessionIDs: Schema.Array(SessionID).check(Schema.isMaxLength(500)),
}).annotate({ identifier: "Pacer.BadgesQuery" })

/**
 * The badges known of the chats asked: `null` for a chat without an identity. A chat the service doesn't know yet is
 * left out and read; its badge comes as `pacer.badge.updated`.
 */
export interface Badges extends Schema.Schema.Type<typeof Badges> {}
export const Badges = Schema.Struct({
  items: Schema.Array(Schema.Struct({ sessionID: SessionID, badge: Schema.NullOr(Badge) })),
}).annotate({ identifier: "Pacer.Badges" })

/** A chat that joined an agent's identity. */
export interface IdentityChat extends Schema.Schema.Type<typeof IdentityChat> {}
export const IdentityChat = Schema.Struct({
  /** The client's own id of the chat: an openforge chat's session ID. */
  chat: Schema.String,
  /** How it joined: it made the identity, was linked to it, or came back to its own. */
  how: Schema.Literals(["made", "linked", "own"]),
  since: Instant,
  /** It is still this identity's. */
  current: Schema.Boolean,
}).annotate({ identifier: "Pacer.IdentityChat" })

/** An agent as people know it, kept by CPP per project: "floris's lead" working on "Agent badges plan". */
export interface Identity extends Schema.Schema.Type<typeof Identity> {}
export const Identity = Schema.Struct({
  /** 12 characters, as a task's id. */
  id: Schema.String,
  /** Its person and its part: "floris's lead", or "lead (owner unknown)". */
  name: Schema.String,
  /** The user whose key its first chat used; absent when the key names none. */
  person: Schema.String.pipe(optional),
  /** "lead" for the build agent, else its role. */
  part: Schema.String,
  /** The agent its first chat ran as. */
  role: Schema.String,
  /** Its latest chat's title; absent while that chat has none. */
  title: Schema.String.pipe(optional),
  /** The identity its first chat's parent had; absent for a lead. */
  parent: Schema.String.pipe(optional),
  /** Every chat that joined it, the latest first. */
  chats: Schema.Array(IdentityChat),
  /** The open tasks and subtasks its current chats work on. */
  openTasks: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String, state: Schema.String })),
  /** The newest model request of any of its chats; absent before one. */
  lastActive: Instant.pipe(optional),
  madeAt: Instant,
}).annotate({ identifier: "Pacer.Identity" })

/** The identities of a chat's project, the most recently active first. */
export interface Identities extends Schema.Schema.Type<typeof Identities> {}
export const Identities = Schema.Struct({
  items: Schema.Array(Identity),
  /** The identity the chat is now; absent while it has none. */
  current: Schema.String.pipe(optional),
}).annotate({ identifier: "Pacer.Identities" })

/**
 * What `/identity` links a chat to: an identity of its project, the identity another chat is now (by its session ID,
 * or its CPP chat UUID), or with `new` its own again. Exactly one.
 */
export interface IdentityLink extends Schema.Schema.Type<typeof IdentityLink> {}
export const IdentityLink = Schema.Struct({
  identity: Schema.String.pipe(optional),
  session: Schema.String.pipe(optional),
  new: Schema.Boolean.pipe(optional),
}).annotate({ identifier: "Pacer.IdentityLink" })

/** The identity a chat is after `/identity`, and whether that changed. */
export interface IdentityLinked extends Schema.Schema.Type<typeof IdentityLinked> {}
export const IdentityLinked = Schema.Struct({
  identity: Identity,
  changed: Schema.Boolean,
}).annotate({ identifier: "Pacer.IdentityLinked" })

/** What a request was. A subagent's step is a `step` whose request has `subagent` set. */
export const Kind = Schema.Literals(["step", "ping", "title", "compaction", "other", "probe", "search"]).annotate({
  identifier: "Pacer.Kind",
})
export type Kind = typeof Kind.Type

export interface Tokens extends Schema.Schema.Type<typeof Tokens> {}
export const Tokens = Schema.Struct({
  input: NonNegativeInt,
  output: NonNegativeInt,
  reasoning: NonNegativeInt,
  cacheRead: NonNegativeInt,
  /** Written to the cache, for every lifetime together. */
  cacheWrite: NonNegativeInt,
}).annotate({ identifier: "Pacer.Tokens" })

/**
 * The `id` of a call of CPP's web tools, and of any request CPP recorded without a request ID (spec
 * cliproxypacer-step-2): `row:` and CPP's number for its row, distinct and stable across reads. CPP's request IDs are
 * UUIDs, so the two never meet.
 */
export const rowRequestID = (row: number) => `row:${row}`

/** Whether a request's `id` is its row's ({@link rowRequestID}): it sent no prompt, so it has none to compare. */
export const promptless = (requestID: string) => requestID.startsWith("row:")

/** One request CPP recorded for a chat or one of its subagents. */
export interface Request extends Schema.Schema.Type<typeof Request> {}
export const Request = Schema.Struct({
  /**
   * CPP's request ID: the `proxyRequestID` of the assistant message whose step sent it. A web tool call (with no ID,
   * or a job's ID) and any request without one go by their row ({@link rowRequestID}) and have no prompt.
   */
  id: Schema.String,
  /**
   * When CPP received it. Held once answered, for the last 1,000 rows read: later answers give the same time, though
   * the correction of CPP's clock narrows. A row read again after 1,000 others, after a restart or from another CPP is
   * corrected anew, so its time may move (by about a second, unless CPP's clock jumped).
   */
  at: Instant,
  /** The chat that sent it: the subagent's own for a subagent's request; absent when it isn't one of this service's. */
  sessionID: SessionID.pipe(optional),
  /** A subagent's chat sent it. */
  subagent: Schema.Boolean,
  /** The subagent's agent, for a subagent's request. */
  agent: Agent.ID.pipe(optional),
  kind: Kind,
  /** The model the chat asked for. */
  model: Schema.String,
  /** The provider of the account that served it. */
  provider: Schema.String,
  /** The alias of the account that served it; absent when CPP refused it before choosing one. */
  account: Schema.String.pipe(optional),
  /** The HTTP status of its answer. */
  status: NonNegativeInt,
  failed: Schema.Boolean,
  /** Why CPP refused it before trying any account. */
  refusal: Schema.String.pipe(optional),
  tokens: Tokens,
  /** What it cost at API prices. */
  cost: Money.USD.pipe(optional),
  /** What it really cost, by what its tokens use of its account; absent from an older CPP, or where it can't be told. */
  realCost: Money.USD.pipe(optional),
  /**
   * CPP's cache verdict: `hit`, `miss`, `partial`, `shared`, `cold` or `unreported` (the provider didn't report what
   * it wrote); absent without one (failed, no usage, not a step).
   */
  verdict: Schema.String.pipe(optional),
  /** The verdict is a miss as CPP counts them (`miss` or `partial`): shown as a warning. */
  miss: Schema.Boolean,
  /**
   * CPP's cause of a miss, as it sent it: `expired`, `compaction`, `summary-request`, `account-changed`,
   * `model-changed`, `lifetime-changed`, `prefix-changed`, `server-layout`, `provider` or `unknown`, or one added
   * later. {@link causeWords} says it in words.
   */
  cause: Schema.String.pipe(optional),
  /** The first part of the prompt that changed, as the verdict names it: `system[0]`, `tools`, `messages[3]`, … */
  changedPart: Schema.String.pipe(optional),
  /**
   * Who made the first change in the prompt of a `prefix-changed` miss, when CPP could tell: openforge, or CLIProxyPacer
   * itself (its hiding of secrets, its short links, a tool of its own).
   */
  changedBy: Schema.Literals(["openforge", "cliproxypacer"]).pipe(optional),
  /**
   * For a miss CPP blames on the provider, the older request of the chat whose whole prompt its cache read equals: the
   * provider served it from a cache that had not seen the chat's latest prompt. Absent when CPP named none, or that
   * request couldn't be read.
   */
  copy: Schema.Struct({
    /** That request's `Request.id`. */
    id: Schema.String,
    /** When CPP received it, held as `Request.at`. */
    at: Instant,
  }).pipe(optional),
  /** Tokens written to the cache again that it should have read. */
  rewritten: NonNegativeInt.pipe(optional),
  /** What the miss cost beyond a hit: really, from a CPP that sends `realCost`, else at API prices. */
  missCost: Money.USD.pipe(optional),
}).annotate({ identifier: "Pacer.Request" })

/**
 * Why a request missed the cache, in words: the one wording of every screen that shows a miss's cause, a sentence of at
 * most 60 cells, the room of a cache notice's card, for the card and the head of what changed. A message is named by its
 * place in the prompt as sent to the provider, counting from 1: message 4 is `messages[3]`. A cause openforge doesn't
 * know shows as CPP sent it.
 */
export function causeWords(request: Pick<Request, "cause" | "changedPart" | "changedBy" | "copy">) {
  const cause = causeCode(request)
  if (cause === undefined) return "CLIProxyPacer didn't say why."
  if (cause === "prefix-changed") return changeWords(request.changedPart, request.changedBy)
  if (cause === "server-layout") {
    const message = messageNumber(request.changedPart)
    return message === undefined
      ? "CLIProxyPacer's layout of the prompt broke the cache."
      : `CLIProxyPacer's layout of message ${message} broke the cache.`
  }
  if (cause === "provider")
    return request.copy
      ? `The provider read an older copy of the chat, from ${clockSeconds(request.copy.at)}.`
      : "Nothing sent changed; the provider didn't reuse its cache."
  return (
    CAUSES.get(cause) ??
    `CLIProxyPacer gave the cause ${cause}${request.changedPart ? `, at ${request.changedPart}` : ""}.`
  )
}

/**
 * CPP's cause of a miss as {@link causeWords} reads it: `Request.cause`, else `prefix-changed` when CPP named a changed
 * part without a cause, since that is still a part that changed; undefined when CPP gave neither.
 */
export function causeCode(request: Pick<Request, "cause" | "changedPart">) {
  return request.cause || (request.changedPart ? "prefix-changed" : undefined)
}

const CAUSES = new Map([
  ["expired", "The chat was idle longer than its cache lasts."],
  ["compaction", "The chat was compacted: a summary replaced its history."],
  ["summary-request", "CLIProxyPacer's summary request didn't match the cache."],
  ["account-changed", "It went to another account, which had no cache of this chat."],
  ["model-changed", "Another model ran in between; each model has its own cache."],
  ["lifetime-changed", "The cache length was raised, so it was all written again."],
  ["unknown", "CLIProxyPacer couldn't tell why: one prompt wasn't kept."],
])

/** A `prefix-changed` miss: the part that changed, and who changed it when CPP could tell. */
function changeWords(changedPart: string | undefined, by: Request["changedBy"]) {
  const part = partWords(changedPart)
  if (by === "openforge") return `openforge changed ${part}.`
  if (by === "cliproxypacer") return `CLIProxyPacer changed ${part}.`
  return `${part[0]!.toUpperCase()}${part.slice(1)} changed since the step before.`
}

/**
 * A changed part in words (CLIProxyPacer's docs/pacer/DESIGN.md, "Cache verdicts", Changed part): an array's item
 * (`system[0]`, `tools[3]`, `messages[12]`, `input[4]`, `contents[2]`, `request.` before them where the format wraps its
 * request), or the first envelope member that differs (`system` as a string, `instructions`, `model`, …).
 */
function partWords(changedPart: string | undefined) {
  if (!changedPart) return "the prompt"
  const message = messageNumber(changedPart)
  if (message !== undefined) return `message ${message} of the prompt`
  const name = changedPart.replace(/^request\./, "").replace(/\[\d+\]$/, "")
  if (["system", "instructions", "systemInstruction", "system_instruction"].includes(name)) return "the system prompt"
  if (name === "tools") return "the tool list"
  if (["messages", "input", "contents"].includes(name)) return "the messages"
  if (name === "model") return "the model's name"
  if (name === "prompt_cache_key") return "the cache key"
  if (["thinking", "reasoning", "reasoning_effort"].includes(name)) return "the thinking setting"
  return `the setting ${name}`
}

/** The message a part names, counting from 1: 4 for `messages[3]`, `input[3]` or `request.contents[3]`. */
function messageNumber(changedPart: string | undefined) {
  const found = changedPart?.match(/^(?:request\.)?(?:messages|input|contents)\[(\d+)\]$/)
  return found ? Number(found[1]) + 1 : undefined
}

/** 14:02:13 on this machine's clock. */
function clockSeconds(at: number) {
  const date = new Date(at)
  return [date.getHours(), date.getMinutes(), date.getSeconds()].map((part) => String(part).padStart(2, "0")).join(":")
}

/** Which of a chat's requests to list: all, or only misses (`miss` and `partial`). */
export const Filter = Schema.Literals(["all", "misses"]).annotate({ identifier: "Pacer.Filter" })
export type Filter = typeof Filter.Type

/** One page of a chat's requests with its subagents', newest first. */
export interface Requests extends Schema.Schema.Type<typeof Requests> {}
export const Requests = Schema.Struct({
  items: Schema.Array(Request),
  /** Pass it back for the next, older page; absent on the last one. */
  cursor: Schema.String.pipe(optional),
  /**
   * openforge: the request asked for as `after`, when the read could start there: the items are then that request,
   * those above it and those CLIProxyPacer stored since, newest first, a page at most. Absent, the items are a first
   * page.
   */
  after: Schema.String.pipe(optional),
  /** When the page was read. */
  asOf: Instant,
}).annotate({ identifier: "Pacer.Requests" })

/** One block of a prompt that differs from the prompt it was compared with. */
export interface PromptItem extends Schema.Schema.Type<typeof PromptItem> {}
export const PromptItem = Schema.Struct({
  /** Where it sits in the prompt: `messages[3].content[1]`. */
  path: Schema.String,
  /**
   * `option`, `system`, `tool`, `prompt`, `reminder`, `assistant`, `call`, `result`, `thinking`, `image`, `file`,
   * `other`, or `dropped` (CPP kept only its fingerprint).
   */
  kind: Schema.String,
  summary: Schema.String,
  /** Its size in characters. */
  chars: NonNegativeInt,
  /** `changed`, `new` (the compared prompt had nothing there), or `marker` (only its cache marker moved). */
  change: Schema.Literals(["changed", "new", "marker"]),
  /** A tool result marked as an error. */
  error: Schema.Boolean,
}).annotate({ identifier: "Pacer.PromptItem" })

/** What changed in a request's prompt against the one CPP compared it with. */
export interface PromptChange extends Schema.Schema.Type<typeof PromptChange> {}
export const PromptChange = Schema.Struct({
  /** The request, with its verdict, cause, tokens written again and what the miss cost. */
  request: Request,
  /** The request it was compared with; absent when there was none (the chat's first). */
  comparedWith: Schema.Struct({
    /** CPP's request ID, as `Request.id`. */
    id: Schema.String,
    /** When CPP received it, held as `Request.at`. */
    at: Instant,
  }).pipe(optional),
  /**
   * Whether CPP still holds the prompt. `all`: every item. `part`: retention left only fingerprints of some (their
   * rows are `dropped`, without a summary). `none`: CPP holds no prompt for it ("prompt no longer kept").
   */
  kept: Schema.Literals(["all", "part", "none"]),
  /** The blocks that changed, are new, or only had their cache marker moved, in prompt order. */
  items: Schema.Array(PromptItem),
  /** Where the compared prompt had items this one doesn't. */
  removed: Schema.Array(Schema.String),
  /** How many blocks are the same. */
  unchanged: NonNegativeInt,
  /** When it was read. */
  asOf: Instant,
}).annotate({ identifier: "Pacer.PromptChange" })

/**
 * A cache notice (spec cliproxypacer-cache-notices): a step or a compaction of one of this service's chats, a
 * subagent's included, that CPP's verdict calls a miss or a partial reuse, but for the expected losses (CPP's causes
 * `expired` and `compaction`). The service holds them for every TUI, and each TUI shows those its own settings let
 * through.
 */
export interface Notice extends Schema.Schema.Type<typeof Notice> {}
export const Notice = Schema.Struct({
  /** The request's `Request.id`, by which what changed finds it. */
  requestID: Schema.String,
  /** The chat that sent it: the subagent's own for a subagent's request. */
  sessionID: SessionID,
  /** Its top chat: the chat itself, or the chat above a subagent's. */
  rootID: SessionID,
  /** The chat's title; absent while it has none. */
  title: Schema.String.pipe(optional),
  /** The chat's agent; absent when none is set for it. */
  agent: Agent.ID.pipe(optional),
  /** The model the chat asked for, as `Request.model`. */
  model: Schema.String,
  /** The provider of the account that served it, as `Request.provider`. */
  provider: Schema.String,
  verdict: Schema.Literals(["miss", "partial"]),
  /** The tokens not reused (`Request.rewritten`); absent when CPP didn't count them. */
  tokens: NonNegativeInt.pipe(optional),
  /** Why, in a sentence: {@link causeWords}, as what changed says it. */
  cause: Schema.String,
  /**
   * CPP's cause as it sent it ({@link causeCode}): `prefix-changed`, `provider`, `unknown`, …; absent when CPP gave
   * none. A TUI tells by it who caused the loss.
   */
  causeCode: Schema.String.pipe(optional),
  /** What the miss cost beyond a hit (`Request.missCost`). */
  missCost: Money.USD.pipe(optional),
  /** When CPP received it, as `Request.at`. */
  at: Instant,
}).annotate({ identifier: "Pacer.Notice" })

/**
 * Whether an answer says no login is free for the model: CPP's (and CLIProxyAPI's) `503 auth_unavailable`, every account
 * that could serve it resting, or `429 model_cooldown`, every one at its quota; not `auth_not_found` (none serves it)
 * nor the terminal `upstream_authentication_required`. `text` is the answer's body, else its message. CPP's Messages
 * route gives `model_cooldown` as Anthropic's `rate_limit_error` with its message alone: "All credentials for model …
 * are cooling down".
 */
export function noFreeLogin(status: number | undefined, text: string) {
  if (status === 503) return text.includes("auth_unavailable") && !text.includes("upstream_authentication_required")
  return (
    status === 429 && (text.includes("model_cooldown") || /All credentials for model .+ are cooling down/.test(text))
  )
}

/** The connection's state changed. */
const StatusChanged = ephemeral({ type: "pacer.status", schema: { status: Status } })
/** The accounts were read again and changed. */
const AccountsUpdated = ephemeral({ type: "pacer.accounts.updated", schema: { accounts: Accounts } })
/**
 * CPP's `ready` notice: accounts of these providers may serve these models again (model names without a variant
 * suffix; none: any model), after a cooldown ended by its time or early, or an account was added, enabled or unpaused.
 * A step waiting out a want of a free login for one of these models retries now.
 */
const LoginsReady = ephemeral({
  type: "pacer.logins.ready",
  schema: { providers: Schema.Array(Schema.String), models: Schema.Array(Schema.String) },
})
/** CPP's models were read again and the providers serving them changed. */
const ModelsUpdated = ephemeral({ type: "pacer.models.updated", schema: { models: Models } })
/**
 * A chat's view changed (apart from `asOf`), with the new one: when a read of the view answered it, or a write of its
 * switches or of its pings' duration; when CPP's state or chat list (read at each connect, on `resync` and `session`
 * notices, and on a `compact` notice for many chats) brought new warmth, pings, account or model for a view held; and
 * when a compaction of the chat ended while its view had a `compactAt`, which goes at once. Dropping a view sends none.
 */
const ChatUpdated = ephemeral({ type: "pacer.chat.updated", schema: { chat: Chat } })
/**
 * A chat's badge became known, or changed with its identity, for a chat a TUI asked the badge of
 * (`POST /api/experimental/pacer/badges`): `null` for a chat without an identity.
 */
const BadgeUpdated = ephemeral({
  type: "pacer.badge.updated",
  schema: { sessionID: SessionID, badge: Schema.NullOr(Badge) },
})
/**
 * CPP recorded new requests for a chat or one of its subagents: one event for the chat and one for each of its
 * parents. Requests of a chat this service doesn't hold yet are told once it does, for the newest 200 such chats.
 * Without `sessionID` when CPP had more new requests than one read takes (50 on the first read, 500 after): any chat
 * may have some. A TUI showing a chat whose requests it holds reads their first page again when the event names that
 * chat, or none.
 */
const RequestsUpdated = ephemeral({
  type: "pacer.requests.updated",
  schema: { sessionID: SessionID.pipe(optional) },
})

/** Which questions wait for the person changed, in any project, or may have while CPP wasn't reached. */
const QuestionsUpdated = ephemeral({ type: "pacer.questions.updated", schema: {} })

/** The person's review list is shown otherwise from now on, in one part or in two, or what he holds changed: both are read again. */
const ReviewsUpdated = ephemeral({ type: "pacer.reviews.updated", schema: {} })

/**
 * Something new needs the owner's attention on CLIProxyPacer (CPP's `GET /pacer/v1/attention`): one notification for
 * the new items, told once (`PacerAttention`). `batch` is what a TUI claims (`attention.claim`) before it raises it, so
 * that one TUI does; `link` opens the dashboard where the first is fixed.
 */
export interface AttentionRaised extends Schema.Schema.Type<typeof AttentionRaised> {}
export const AttentionRaised = Schema.Struct({
  batch: Schema.String,
  /** Cross-server deterministic key (`pacer/<hash>` from the new items and their `since` timestamps). */
  key: Schema.String.pipe(optional),
  title: Schema.String,
  message: Schema.String,
  link: Schema.String,
  /** Dashboard page where the first item is fixed (`management.html#/<page>?<params>`). */
  page: Schema.String.pipe(optional),
  /** Query parameters for `page`. */
  params: Schema.Record(Schema.String, Schema.String).pipe(optional),
  items: Schema.Array(
    Schema.Struct({ id: Schema.String, tone: Schema.Literals(["bad", "warn", "info"]), what: Schema.String }),
  ),
}).annotate({ identifier: "Pacer.AttentionRaised" })

/** A new cache notice, once per request; `GET /api/experimental/pacer/notices` lists those held. */
const NoticeAdded = ephemeral({ type: "pacer.notice.added", schema: { notice: Notice } })
/** A cache notice was dismissed, from any TUI: every TUI drops it. */
const NoticeDismissed = ephemeral({ type: "pacer.notice.dismissed", schema: { requestID: Schema.String } })
/** Something new needs the owner's attention on CPP: every TUI may raise it, the first to claim it does. */
const AttentionRaisedEvent = ephemeral({ type: "pacer.attention.raised", schema: AttentionRaised.fields })

export const Event = {
  StatusChanged,
  AccountsUpdated,
  LoginsReady,
  ModelsUpdated,
  ChatUpdated,
  BadgeUpdated,
  QuestionsUpdated,
  ReviewsUpdated,
  RequestsUpdated,
  NoticeAdded,
  NoticeDismissed,
  AttentionRaised: AttentionRaisedEvent,
  Definitions: inventory(
    StatusChanged,
    AccountsUpdated,
    LoginsReady,
    ModelsUpdated,
    ChatUpdated,
    BadgeUpdated,
    QuestionsUpdated,
    ReviewsUpdated,
    RequestsUpdated,
    NoticeAdded,
    NoticeDismissed,
    AttentionRaisedEvent,
  ),
}
