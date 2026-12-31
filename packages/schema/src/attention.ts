export * as Attention from "./attention.js"

import { Schema } from "effect"
import { optional } from "./schema.js"
import { SessionID } from "./session-id.js"

// A notification a TUI shows (a chat done, a question, a permission, an error), as it tells its service, and what the
// service passes on to the sound players that follow it (`openforge notify`). Nothing of it is stored.

/** What happened; each kind has a built-in sound of its own (`kindSounds`). */
export const Kind = Schema.Literals([
  "done",
  "look",
  "blocked",
  "reply",
  "subagent_done",
  "question",
  "permission",
  "error",
  "default",
]).annotate({
  identifier: "Attention.Kind",
})
export type Kind = typeof Kind.Type

/** The kinds a player can ask a test occurrence of. */
export const testKinds = [
  "done",
  "look",
  "blocked",
  "reply",
  "subagent_done",
  "question",
  "permission",
  "error",
] as const satisfies readonly Kind[]
export type TestKind = (typeof testKinds)[number]

/** The built-in sounds every install has, by their file names (`packages/ui/src/assets/audio/<id>.mp3`). */
export const sounds = [
  "alert-01",
  "alert-02",
  "alert-03",
  "alert-04",
  "alert-05",
  "alert-06",
  "alert-07",
  "alert-08",
  "alert-09",
  "alert-10",
  "bip-bop-01",
  "bip-bop-02",
  "bip-bop-03",
  "bip-bop-04",
  "bip-bop-05",
  "bip-bop-06",
  "bip-bop-07",
  "bip-bop-08",
  "bip-bop-09",
  "bip-bop-10",
  "nope-01",
  "nope-02",
  "nope-03",
  "nope-04",
  "nope-05",
  "nope-06",
  "nope-07",
  "nope-08",
  "nope-09",
  "nope-10",
  "nope-11",
  "nope-12",
  "staplebops-01",
  "staplebops-02",
  "staplebops-03",
  "staplebops-04",
  "staplebops-05",
  "staplebops-06",
  "staplebops-07",
  "yup-01",
  "yup-02",
  "yup-03",
  "yup-04",
  "yup-05",
  "yup-06",
] as const
export const SoundID = Schema.Literals(sounds).annotate({ identifier: "Attention.SoundID" })
export type SoundID = typeof SoundID.Type

/** The sound a kind plays when it names no other. */
export const kindSounds: Record<Kind, SoundID> = {
  done: "bip-bop-01",
  look: "bip-bop-05",
  blocked: "alert-02",
  reply: "bip-bop-01",
  default: "bip-bop-01",
  subagent_done: "yup-01",
  question: "bip-bop-03",
  permission: "bip-bop-03",
  error: "nope-03",
}

/**
 * A sound: a sound file named in the TUI's settings on the service's machine, else a built-in one by its ID, else the
 * kind's built-in sound. A player that knows no `id` (before notifications step 2) plays the kind's.
 */
export interface Sound extends Schema.Schema.Type<typeof Sound> {}
export const Sound = Schema.Struct({
  name: Kind,
  /** A built-in sound instead of the kind's. */
  id: SoundID.pipe(optional),
  /** A file instead of the built-in sound; a player that can't get it plays the built-in one. */
  file: Schema.String.check(Schema.isMaxLength(4096)).pipe(optional),
}).annotate({ identifier: "Attention.Sound" })

/** One notification as a TUI decided it. */
export interface Occurrence extends Schema.Schema.Type<typeof Occurrence> {}
export const Occurrence = Schema.Struct({
  kind: Kind,
  /** The chat it is about. */
  sessionID: SessionID.pipe(optional),
  /**
   * What caused it, the same in every TUI that raises it: the session and the ID of the event that ended its turn, or
   * of its form or permission. The service plays an occurrence once per key; one without a key once per kind, chat,
   * title and message within a few seconds.
   */
  key: Schema.String.check(Schema.isMaxLength(400)).pipe(optional),
  title: Schema.String.check(Schema.isMaxLength(400)),
  message: Schema.String.check(Schema.isMaxLength(1000)),
  /** The TUI shows a desktop notification for it, unless its window is focused. */
  notify: Schema.Boolean,
  /** The sound the TUI plays for it; absent when it plays none. */
  sound: Sound.pipe(optional),
  /** The TUI's window was focused. Unknown focus counts as not focused. */
  focused: Schema.Boolean,
  /**
   * The TUI's terminal shows desktop notifications: it knows the terminal's notification sequence. The service gives
   * the notification to the first TUI that can show it; a report without this field counts as able.
   */
  canShow: Schema.Boolean.pipe(optional),
}).annotate({ identifier: "Attention.Occurrence" })

/**
 * The answer to a report: what the TUI leaves to others, the players connected to the service when it got an
 * occurrence, or the TUI that reported it first.
 */
export interface Players extends Schema.Schema.Type<typeof Players> {}
export const Players = Schema.Struct({
  /** A player is connected: it plays the sound. */
  sound: Schema.Boolean,
  /**
   * A player that shows desktop notifications (`--desktop`) is connected, or another TUI that can show the
   * notification reported it first: this TUI shows none.
   */
  desktop: Schema.Boolean,
  /**
   * Another TUI reported the same occurrence first and plays its sound, or leaves it to the players: this TUI plays
   * none. `sound` is then true as well, and `desktop` too unless this TUI is the first that can show the notification,
   * so a TUI that knows no `handled` does the same.
   */
  handled: Schema.Literal(true).pipe(optional),
}).annotate({ identifier: "Attention.Players" })

/** Why a clipboard gave nothing. Never what was in it. */
export const ClipboardFailure = Schema.Literals(["empty", "too_large", "timed_out", "unsupported", "failed"]).annotate({
  identifier: "Attention.ClipboardFailure",
})
export type ClipboardFailure = typeof ClipboardFailure.Type

/** What a player answers: whether a key was just pressed at its computer, then what its clipboard holds. */
export const ClipboardReply = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("where"),
    here: Schema.Boolean,
    /** In how many of its terminals that lead to another machine a key was read in the last seconds. */
    terminals: Schema.Finite,
  }),
  Schema.Struct({
    type: Schema.Literal("content"),
    mime: Schema.Literals(["text/plain", "image/png"]),
    /** Base64. */
    data: Schema.String,
  }),
  Schema.Struct({ type: Schema.Literal("nothing"), why: ClipboardFailure }),
]).annotate({ identifier: "Attention.ClipboardReply" })
export type ClipboardReply = typeof ClipboardReply.Type

/** What a TUI asks with: in how many terminals of its machine that come from outside a key was read in the last seconds. */
export const ClipboardAsk = Schema.Struct({ terminals: Schema.Finite }).annotate({
  identifier: "Attention.ClipboardAsk",
})
export type ClipboardAsk = typeof ClipboardAsk.Type

/** What the TUI that asked for a paste gets. `computer` is the player's name for the computer it runs on. */
export const Clipboard = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("content"),
    computer: Schema.String,
    mime: Schema.Literals(["text/plain", "image/png"]),
    data: Schema.String,
  }),
  Schema.Struct({ type: Schema.Literal("nothing"), computer: Schema.String, why: ClipboardFailure }),
  /** No single computer can be the one: `computers` are those that could be, none or several. */
  Schema.Struct({
    type: Schema.Literal("unknown"),
    computers: Schema.Array(Schema.String),
    /** How many connected players can read a clipboard. */
    players: Schema.Finite,
    /** A terminal here had a key that none of their computers accounts for: the person may sit at yet another one. */
    unseen: Schema.Literal(true).pipe(optional),
  }),
]).annotate({ identifier: "Attention.Clipboard" })
export type Clipboard = typeof Clipboard.Type

/** What a player answers about an address: whether a key was just pressed at its computer, then whether that opened it. */
export const BrowserReply = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("where"),
    here: Schema.Boolean,
    /** In how many of its terminals that lead to another machine a key was read in the last seconds. */
    terminals: Schema.Finite,
  }),
  Schema.Struct({ type: Schema.Literal("opened") }),
  Schema.Struct({ type: Schema.Literal("failed") }),
]).annotate({ identifier: "Attention.BrowserReply" })
export type BrowserReply = typeof BrowserReply.Type

/** What a TUI asks with whose person opens a web address; `terminals` as in `ClipboardAsk`. */
export const BrowserAsk = Schema.Struct({
  url: Schema.String.check(Schema.isPattern(/^https?:\/\//)),
  terminals: Schema.Finite,
}).annotate({ identifier: "Attention.BrowserAsk" })
export type BrowserAsk = typeof BrowserAsk.Type

/** What became of it. `computer` is the player's name for the computer it runs on. */
export const Browser = Schema.Union([
  Schema.Struct({ type: Schema.Literal("opened"), computer: Schema.String }),
  Schema.Struct({ type: Schema.Literal("failed"), computer: Schema.String }),
  /** No single computer can be the one, as for a clipboard: it was opened nowhere. */
  Schema.Struct({
    type: Schema.Literal("unknown"),
    computers: Schema.Array(Schema.String),
    /** How many connected players can open an address. */
    players: Schema.Finite,
    unseen: Schema.Literal(true).pipe(optional),
  }),
]).annotate({ identifier: "Attention.Browser" })
export type Browser = typeof Browser.Type

/** What a service sends a player that follows it: first `following`, then every occurrence its TUIs report. */
export const FollowEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("following"),
    /** The service's version. */
    version: Schema.String,
    /** This stream's ID, by which the player says where the person is (`Front`); a service from before has none. */
    stream: Schema.String.pipe(optional),
  }),
  Schema.Struct({
    type: Schema.Literal("occurrence"),
    occurrence: Occurrence,
    /** A test a player asked for (`openforge notify --test`). */
    test: Schema.Literal(true).pipe(optional),
  }),
  /** A person pasted: is the terminal at this player's computer (`where`)? Then only the one that is: its clipboard. */
  Schema.Struct({
    type: Schema.Literal("clipboard"),
    id: Schema.String,
    ask: Schema.Literals(["where", "content"]),
  }),
  /** A person opened a web address: is the terminal at this player's computer? Then only to the one that is, with it. */
  Schema.Struct({
    type: Schema.Literal("browser"),
    id: Schema.String,
    url: Schema.String.pipe(optional),
  }),
  /**
   * Where the person is by this service's own clients: at the one that said so last, `ago` ms ago; without `at` at none.
   * The player tells the other services it knows of.
   */
  Schema.Struct({
    type: Schema.Literal("front"),
    at: Schema.Literals(["phone", "pc"]).pipe(optional),
    ago: Schema.Finite.pipe(optional),
    /** As that client said (`Front`). */
    kinds: Schema.Array(Schema.String).pipe(optional),
  }),
]).annotate({ identifier: "Attention.FollowEvent" })
export type FollowEvent = typeof FollowEvent.Type

/**
 * Chats watched for phone notifications: a TUI's `/api/event` `stream` ID (ephemeral, cleared when that stream closes)
 * or a phone `client` ID (replaces that client's whole list each time, persisted across restarts). Exactly one of
 * `stream` or `client` is given.
 */
export interface Watch extends Schema.Schema.Type<typeof Watch> {}
export const Watch = Schema.Struct({
  stream: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)).pipe(optional),
  client: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)).pipe(optional),
  sessionIDs: Schema.Array(SessionID).check(Schema.isMaxLength(500)),
}).annotate({ identifier: "Attention.Watch" })

/**
 * Whether the person is at the client that holds the `/api/event` stream `stream`: `phone` while the app is in front of
 * them, `pc` while they use a TUI. Said again as they go on using it, so that of two the one used last counts; it ends
 * with the stream. A player says it of the other services on its computer by the ID of the stream it follows with.
 */
export interface Front extends Schema.Schema.Type<typeof Front> {}
export const Front = Schema.Struct({
  stream: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  at: Schema.Literals(["phone", "pc"]),
  front: Schema.Boolean,
  /** How long ago the client was used, in ms, where another passes it on or its stream is a new one; now without it. */
  ago: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)).pipe(optional),
  /**
   * The kinds of notification the app makes a sound for, by the names a phone gets them under: the PC keeps its sound
   * for every other one. Without it the app tells of all.
   */
  kinds: Schema.Array(Schema.String).pipe(optional),
}).annotate({ identifier: "Attention.Front" })
