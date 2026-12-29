import { Attention } from "@opencode/schema/attention"
import { Schema, SchemaGetter } from "effect"
import { HttpApiEndpoint, HttpApiSchema, OpenApi } from "effect/http-api"
import { InvalidRequestError } from "../errors.js"

const EXPERIMENTAL = "Experimental: may change without compatibility guarantees."
const annotations = (identifier: string, summary: string, description: string) =>
  OpenApi.annotations({
    identifier: `experimental.attention.${identifier}`,
    summary,
    description: `${description} ${EXPERIMENTAL}`,
    transform: (operation) => ({ ...operation, tags: ["experimental"] }),
  })

const BooleanFromString = Schema.Literals(["true", "false"]).pipe(
  Schema.decodeTo(Schema.Boolean, {
    decode: SchemaGetter.transform((value) => value === "true"),
    encode: SchemaGetter.transform((value): "true" | "false" => (value ? "true" : "false")),
  }),
)

const FollowQuery = Schema.Struct({
  /** The player also shows desktop notifications, so the TUIs leave theirs to it. */
  desktop: BooleanFromString.pipe(Schema.optional),
  /** The player can read the clipboard of the computer it runs on: that computer's name. */
  clipboard: Schema.String.check(Schema.isMaxLength(200)).pipe(Schema.optional),
  /** The player can open a web address on the computer it runs on: that computer's name. */
  browser: Schema.String.check(Schema.isMaxLength(200)).pipe(Schema.optional),
}).annotate({ identifier: "Attention.FollowQuery" })

const TestPayload = Schema.Struct({ kind: Schema.Literals(Attention.testKinds) }).annotate({
  identifier: "Attention.TestPayload",
})

const ClaimPayload = Schema.Struct({ batch: Schema.String }).annotate({ identifier: "Attention.ClaimPayload" })

const ClipboardReplyPayload = Schema.Struct({ id: Schema.String, reply: Attention.ClipboardReply }).annotate({
  identifier: "Attention.ClipboardReplyPayload",
})

const BrowserReplyPayload = Schema.Struct({ id: Schema.String, reply: Attention.BrowserReply }).annotate({
  identifier: "Attention.BrowserReplyPayload",
})

/** Lives in the `server.experimental` group (see `groups/experimental.ts`). */
export const AttentionEndpoints = [
  HttpApiEndpoint.post("attention.occurrence", "/api/experimental/attention/occurrence", {
    payload: Attention.Occurrence,
    success: Schema.Struct({ data: Attention.Players }),
  }).annotateMerge(
    annotations(
      "occurrence",
      "Report a notification",
      "A TUI reports a notification it shows. The service passes it on to the players that follow it and answers which kinds of player are connected, so the TUI leaves the sound, or also the desktop notification, to them.",
    ),
  ),
  HttpApiEndpoint.get("attention.follow", "/api/experimental/attention/follow", {
    query: FollowQuery,
    success: HttpApiSchema.StreamSse({ data: Attention.FollowEvent }),
  }).annotateMerge(
    annotations(
      "follow",
      "Follow notifications",
      "A player (`openforge notify`) follows the notifications this service's TUIs report. It counts as connected for as long as the stream is open.",
    ),
  ),
  HttpApiEndpoint.post("attention.watch", "/api/experimental/attention/watch", {
    payload: Attention.Watch,
    success: HttpApiSchema.NoContent,
    error: [InvalidRequestError],
  }).annotateMerge(
    annotations(
      "watch",
      "Set watched chats for phone notifications",
      "Sets the chats a TUI shows (keyed by its `/api/event` `stream` ID, dropped when that stream closes) or the chats a phone client has opened (keyed by `client`, replacing that client's whole list and persisted).",
    ),
  ),
  HttpApiEndpoint.post("attention.front", "/api/experimental/attention/front", {
    payload: Attention.Front,
    success: HttpApiSchema.NoContent,
  }).annotateMerge(
    annotations(
      "front",
      "Say where the person is",
      "A client says that the person is at it, or no longer: the phone app while it is in front of them, a TUI while they use it. It says so again as they go on using it: of several, the one that said it last counts. It ends with the client's `/api/event` `stream`. A player passes on what the other services of its computer know, by the `stream` it follows with. While they are in the app the PC plays no sound; while they are at the PC, the push of what makes a sound there has `quiet`.",
    ),
  ),
  HttpApiEndpoint.post("attention.claim", "/api/experimental/attention/claim", {
    payload: ClaimPayload,
    success: Schema.Struct({ data: Schema.Boolean }),
  }).annotateMerge(
    annotations(
      "claim",
      "Claim a CLIProxyPacer notification",
      "A TUI that would raise a `pacer.attention.raised` batch claims it first: the first claim answers true and that TUI raises it, every later one false. A batch no TUI claims within 2 s the service delivers to its players itself.",
    ),
  ),
  HttpApiEndpoint.post("attention.clipboard", "/api/experimental/attention/clipboard", {
    payload: Attention.ClipboardAsk,
    success: Schema.Struct({ data: Attention.Clipboard }),
  }).annotateMerge(
    annotations(
      "clipboard",
      "Read the person's clipboard",
      "A TUI whose person pasted asks for the clipboard of the computer they sit at. The service asks each connected player that can read one whether a key was just pressed at its computer in a terminal that leads here, and only the one computer that says so for what its clipboard holds. Nothing of it is stored or logged.",
    ),
  ),
  HttpApiEndpoint.post("attention.clipboardReply", "/api/experimental/attention/clipboard/reply", {
    payload: ClipboardReplyPayload,
    success: Schema.Struct({ data: Schema.Boolean }),
  }).annotateMerge(
    annotations(
      "clipboardReply",
      "Answer about a clipboard",
      "A player answers what the service asked it about its computer's clipboard; false when nobody waits for the answer any more.",
    ),
  ),
  HttpApiEndpoint.post("attention.browser", "/api/experimental/attention/browser", {
    payload: Attention.BrowserAsk,
    success: Schema.Struct({ data: Attention.Browser }),
  }).annotateMerge(
    annotations(
      "browser",
      "Open an address where the person sits",
      "A TUI whose person opened an http or https address asks for it to be opened on the computer they sit at. The service asks each connected player that can whether a key was just pressed at its computer in a terminal that leads here, and only the one computer that says so gets the address. It is neither stored nor logged.",
    ),
  ),
  HttpApiEndpoint.post("attention.browserReply", "/api/experimental/attention/browser/reply", {
    payload: BrowserReplyPayload,
    success: Schema.Struct({ data: Schema.Boolean }),
  }).annotateMerge(
    annotations(
      "browserReply",
      "Answer about an address",
      "A player answers what the service asked it about an address to open; false when nobody waits for the answer any more.",
    ),
  ),
  HttpApiEndpoint.post("attention.test", "/api/experimental/attention/test", {
    payload: TestPayload,
    success: Schema.Struct({ data: Attention.Players }),
  }).annotateMerge(
    annotations(
      "test",
      "Send a test notification",
      "Pass a test notification of this kind on to the connected players, and answer which kinds of player are connected.",
    ),
  ),
] as const
