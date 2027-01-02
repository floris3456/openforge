import { Pacer } from "@opencode/schema/pacer"
import { Session } from "@opencode/schema/session"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiSchema, OpenApi } from "effect/http-api"
import {
  InvalidRequestError,
  LocationNotFoundError,
  LocationUnavailableError,
  ServiceUnavailableError,
  SessionNotFoundError,
} from "../errors.js"

/**
 * The token of the chat's command that makes a call signed in with the server's password (`openforge api`), which takes
 * `Authorization`. It opens nothing: it says whose answer a review's write is.
 */
export const COMMAND_TOKEN_HEADER = "x-openforge-command-token"

const EXPERIMENTAL = "Experimental: may change without compatibility guarantees."
export const annotations = (identifier: string, summary: string, description: string) =>
  OpenApi.annotations({
    identifier: `experimental.pacer.${identifier}`,
    summary,
    description: `${description} ${EXPERIMENTAL}`,
    transform: (operation) => ({ ...operation, tags: ["experimental"] }),
  })

const ChatParams = { sessionID: Session.ID }

export const RequestsQuery = Schema.Struct({
  filter: Schema.optional(Pacer.Filter).annotate({
    description: "`misses` lists only cache misses (`miss` and `partial`); `all`, the default, every request.",
  }),
  cursor: Schema.optional(
    Schema.String.annotate({ description: "The previous page's `cursor`, for the next, older page." }),
  ),
  limit: Schema.optional(
    Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(500)),
  ).annotate({ description: "Rows per page; 50 when omitted." }),
  after: Schema.optional(
    Schema.String.annotate({
      description:
        "A request this list answered before: only that one, the requests above it and those CLIProxyPacer stored since, to keep a held list current. The answer names it as `after` when the read could start there; otherwise it is the first page. Not with `cursor`.",
    }),
  ),
}).annotate({ identifier: "Pacer.RequestsQuery" })

/** A field passed on to CLIProxyPacer as given; CLIProxyPacer checks it. */
const field = (description: string) => Schema.optional(Schema.String.annotate({ description }))
const format = field("`text` for the memory tools' own lines (`text/plain`); JSON when omitted.")
const cursor = field("The `next` of the page before (in a text answer, its `X-Pacer-Next` header).")
const ProjectParams = {
  project: Schema.String.annotate({
    description: "A project's name as CLIProxyPacer's Projects page shows it, its id or one of its identities.",
  }),
}
/** CLIProxyPacer's status and body unchanged, or the service's own refusal in CLIProxyPacer's error shape. */
const InspectAnswer = Schema.Unknown.annotate({
  description:
    "CLIProxyPacer's answer unchanged: its JSON, or with `format=text` its text (`X-Pacer-Next` names the next page's cursor); a refusal as `{error: {type, message}}`.",
})
const INSPECT =
  "Read only, relayed to CLIProxyPacer's `/pacer/v1/inspect/` with the install's client key and the project the call comes from, which CLIProxyPacer answers only as far as the owner lets that project read other projects (its Reads other projects on CLIProxyPacer's Projects page; outside any project the key's Other projects on its Chats page; for the chat's role, else all roles), for the projects whose allowed keys take the key. Besides the server's password, the token in a chat command's `OPENFORGE_CPP_TOKEN` opens these routes, and no other."
const inspect = (name: string, summary: string, description: string) =>
  annotations(`inspect.${name}`, summary, `${description} ${INSPECT}`)

// Standing rules posted into another project (workspace spec docs/specs/standing-rules.md, section 6).
const RULES =
  "Relayed to CLIProxyPacer's `/pacer/v1/inspect/` with the install's client key and the project the call comes from, which CLIProxyPacer takes only as far as the owner lets that project post into other projects (its Posts into other projects on CLIProxyPacer's Projects page; outside any project the key's Posts to other projects on its Chats page; for the chat's role, else all roles), for the projects it may read; the rule names its author's key and the project it came from. Rules are all it writes, and a project edits or ends only those it posted. Besides the server's password, the token in a chat command's `OPENFORGE_CPP_TOKEN` opens these routes."
const rules = (name: string, summary: string, description: string) =>
  annotations(`inspect.${name}`, summary, `${description} ${RULES}`)
const RuleParams = { ...ProjectParams, rule: Schema.String.annotate({ description: "The rule's id." }) }
/**
 * Where a call comes from (workspace spec docs/specs/cpp-inspect-cli.md, change of 2026-12-12, "the rights to other
 * projects belong to the project"): the service names its project to CLIProxyPacer, which judges the call by that
 * project's rights to other projects and names it as a write's author's.
 */
const from = {
  session: Schema.optional(
    Session.ID.annotate({
      description:
        "The chat that asks (its `OPENCODE_SESSION_ID`): the service names its project to CLIProxyPacer as where the call comes from, and passes this field on no further. A chat command's token names its chat by itself: with it, another chat here is refused.",
    }),
  ),
  directory: field(
    "Outside a chat, the absolute path of the folder the command runs in: the service names that folder's project to CLIProxyPacer as where the call comes from, and passes this field on no further.",
  ),
}
const ruleFields = {
  title: field("The rule's name, at most 4 words."),
  text: field(
    "The rule, at most 500 characters of Markdown; an `Until …` line ends it by hand, or at the time it names.",
  ),
  for: field("Whom it is for: `every` agent, or roles comma-separated (`stager, asset-modeller`)."),
  note: field("Whose word it is: a decision's id or the owner's words in quotes, else the reason."),
  ...from,
}

// Tasks and goals filed into another project (workspace spec docs/specs/cpp-inspect-cli.md, change of 2026-12-12).
const POSTS =
  "Relayed to CLIProxyPacer's `/pacer/v1/inspect/` with the install's client key and the project the call comes from, which CLIProxyPacer takes only as far as the owner lets that project post into other projects (its Posts into other projects on CLIProxyPacer's Projects page; outside any project the key's Posts to other projects on its Chats page; for the chat's role, else all roles), for the projects it may read; what it writes names its author's key and the project it came from. A project edits and drops only the tasks and goals it filed; a note goes on any task of a project it may post into. Besides the server's password, the token in a chat command's `OPENFORGE_CPP_TOKEN` opens these routes."
const posts = (name: string, summary: string, description: string) =>
  annotations(`inspect.${name}`, summary, `${description} ${POSTS}`)
const ItemParams = (what: string) => ({ id: Schema.String.annotate({ description: `The ${what}'s id.` }) })
const titled = (what: string) => field(`The ${what}'s name, at most 4 words.`)
const described = (what: string) => field(`The ${what}'s description, at most 2,000 characters of Markdown.`)
const left = field('What is left of the goal, as "117" or "117 of 3985".')
const waitsFor = Schema.optional(
  Schema.Array(Schema.String).annotate({
    description: "The ids of the tasks it waits for; an empty list clears them.",
  }),
)
const categorized = Schema.optional(
  Schema.NullOr(Schema.String).annotate({ description: "A category of the project, at most 3 words; null clears it." }),
)

// Finished items a program hands in for review without a chat (the workspace's task 0g51tn4xqndv).
const HAND_IN =
  "Relayed to CLIProxyPacer with the install's client key, for a step of the project the call comes from alone. Besides the server's password, the token in a chat command's `OPENFORGE_CPP_TOKEN` opens these routes."
const ClipParams = Schema.Struct({
  sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)).annotate({
    description: "The file's SHA-256, 64 lowercase hexadecimal digits.",
  }),
})
const handIn = (name: string, summary: string, description: string) =>
  annotations(`inspect.${name}`, summary, `${description} ${HAND_IN}`)

// CLIProxyPacer's datasets for agents (workspace spec docs/specs/cpp-cli.md, the Jobs family).
const DATASETS =
  "Relayed to CLIProxyPacer's `/pacer/v1/datasets` with the install's client key and the project and role the call comes from. Every set is read, without the items of a project that place may not read; an item is added only from a project, by a chat whose role the owner gives the job tool (CLIProxyPacer's Tools settings) or a terminal in the project's folder, each item of that project and labelled by the agent, never by the person. Making a set and removing an item are the owner's. Besides the server's password, the token in a chat command's `OPENFORGE_CPP_TOKEN` opens these routes."
const datasets = (name: string, summary: string, description: string) =>
  annotations(`inspect.${name}`, summary, `${description} ${DATASETS}`)
const DatasetParams = { name: Schema.String.annotate({ description: "The dataset's name, its id." }) }
const datasetFilters = {
  part: field("`learn` or `prove`."),
  label: field("Kinds of label, comma-separated: the items holding any of them."),
  tag: field("Tags, comma-separated: the items holding any of them."),
  version: field("The items up to this place only."),
}

// Claude Code's cloud sessions on CLIProxyPacer's own Claude accounts (workspace spec docs/specs/claude-cloud-sessions.md).
const CLOUD =
  "Relayed to CLIProxyPacer's `/pacer/v1/cloud/` with the install's client key and the project and chat the call comes from, which CLIProxyPacer records with it. Only for a key whose owner turned on Claude cloud sessions on CLIProxyPacer's Chats page, on the Claude accounts it may use for them, with CLIProxyPacer's own login of each. Besides the server's password, the token in a chat command's `OPENFORGE_CPP_TOKEN` opens these routes."
const cloud = (name: string, summary: string, description: string) =>
  annotations(`inspect.${name}`, summary, `${description} ${CLOUD}`)
const CloudParams = { id: Schema.String.annotate({ description: "The session's id (`cse_…` or `session_…`)." }) }
const cloudAccount = field(
  "The account: its id, credential ID or name as CLIProxyPacer shows it to the key. A session CLIProxyPacer knows always goes to its own account.",
)

// The admin switch (workspace spec docs/specs/admin-switch.md): a chat the owner turned admin on for changes his settings.
const ADMIN =
  "Relayed to CLIProxyPacer's `/pacer/v1/admin` with the install's client key and the project, role and chat the call comes from. A chat holds admin only where the owner turned it on (a project's settings for a role or one of its chats, or a client key), for a day, a week or until he turns it off; no client can give it. Admin itself, money, sign-ins, deleting, Your verdict is final and secret hiding stay his. Every change needs a reason and is logged for him with Undo. Only the token in a chat command's `OPENFORGE_CPP_TOKEN` opens these routes, while that command runs, and the service takes the chat from it; the server's password alone doesn't."
const admin = (name: string, summary: string, description: string) =>
  annotations(`inspect.${name}`, summary, `${description} ${ADMIN}`)

// What costs the owner money, or uses a key of his (CLIProxyPacer's docs/pacer/GUARD.md).
const GUARD =
  "Relayed to CLIProxyPacer's `/pacer/v1/guard` with the install's client key and the project, role and chat the call comes from: only the planner of the project named for CLIProxyPacer's own jobs may, and is asked first whether the owner has explicitly allowed what costs him money. Only the token in a chat command's `OPENFORGE_CPP_TOKEN` opens these routes, while that command runs, and the service takes the chat from it; the server's password alone doesn't."
const guard = (name: string, summary: string, description: string) =>
  annotations(`inspect.${name}`, summary, `${description} ${GUARD}`)
const words = field("The owner's own words that allow it; they count once the same ask got its warning.")

const InspectEndpoints = [
  HttpApiEndpoint.get("pacer.inspect.projects", "/api/experimental/pacer/inspect/projects", {
    query: Schema.Struct({
      all: field("`1` adds the projects that allow the key with memory off."),
      cursor,
      format,
      ...from,
    }),
    success: InspectAnswer,
  }).annotateMerge(
    inspect(
      "projects",
      "List the projects the asking project, or outside any project the key, may read",
      "Its own and the other projects it may read, whose memory is on and whose allowed keys take the install's key, oldest first, with their counts.",
    ),
  ),
  HttpApiEndpoint.get("pacer.inspect.tasks", "/api/experimental/pacer/inspect/projects/:project/tasks", {
    params: ProjectParams,
    query: Schema.Struct({
      state: field("A task state, `work` (the default), `reviewed` or `all`."),
      query: field("1 to 10 words."),
      limit: field("1 to 50, 50 when omitted."),
      cursor,
      format,
      ...from,
    }),
    success: InspectAnswer,
  }).annotateMerge(
    inspect(
      "tasks",
      "List another project's tasks",
      "Its top-level tasks newest first, each with its open subtasks and those the words matched, as the task tool lists them.",
    ),
  ),
  HttpApiEndpoint.get("pacer.inspect.goals", "/api/experimental/pacer/inspect/projects/:project/goals", {
    params: ProjectParams,
    query: Schema.Struct({ all: field("`1` adds the dropped goals."), format, ...from }),
    success: InspectAnswer,
  }).annotateMerge(inspect("goals", "List another project's goals", "The board's goals with their counts.")),
  HttpApiEndpoint.get("pacer.inspect.recall", "/api/experimental/pacer/inspect/projects/:project/recall", {
    params: ProjectParams,
    query: Schema.Struct({
      q: field("1 to 2,000 characters."),
      scope: field("`all` (the default), `global`, `role:<role>` or `task:<id>`."),
      kind: field("`words`, `unverified`, `verified` or `decision`, comma-separated."),
      limit: field("1 to 20, 5 when omitted."),
      cursor,
      format,
      ...from,
    }),
    success: InspectAnswer,
  }).annotateMerge(
    inspect(
      "recall",
      "Recall another project's memory",
      "Live entries best first, as recall finds them, without a recall row.",
    ),
  ),
  HttpApiEndpoint.get("pacer.inspect.entries", "/api/experimental/pacer/inspect/projects/:project/entries", {
    params: ProjectParams,
    query: Schema.Struct({
      role: field("Only this role's entries."),
      task: field("Only this task's entries."),
      kind: field("`words`, `unverified`, `verified` or `decision`."),
      state: field("`live` (the default), `replaced`, `deleted` or `all`."),
      limit: field("1 to 100, 20 when omitted."),
      cursor,
      format,
      ...from,
    }),
    success: InspectAnswer,
  }).annotateMerge(inspect("entries", "List another project's entries", "Entries newest first.")),
  HttpApiEndpoint.get("pacer.inspect.items", "/api/experimental/pacer/inspect/items", {
    query: Schema.Struct({
      ids: field("1 to 20 ids of tasks, steps, goals or entries, comma-separated."),
      format,
      ...from,
    }),
    success: InspectAnswer,
  }).annotateMerge(
    inspect(
      "items",
      "Read tasks, goals and entries of other projects by id",
      "Each id found, under its project; the ids not found named.",
    ),
  ),
  HttpApiEndpoint.get("pacer.inspect.review", "/api/experimental/pacer/inspect/tasks/:id/review", {
    params: { id: Schema.String },
    query: Schema.Struct({ format, ...from }),
    success: InspectAnswer,
  }).annotateMerge(
    inspect(
      "review",
      "Read every review round of another project's task",
      "Its rounds oldest first, each item with its answer and every note.",
    ),
  ),
  HttpApiEndpoint.get("pacer.inspect.verdicts", "/api/experimental/pacer/inspect/projects/:project/verdicts", {
    params: ProjectParams,
    query: Schema.Struct({
      goal: field("Only this goal's tasks and their steps."),
      key: field("A key prefix."),
      tags: field("Subjects with all of these tags, comma-separated, or `none` for those without tags."),
      state: field("`passed`, `denied`, `dismissed`, `review` or `open`."),
      since: field("A UTC day, `YYYY-MM-DD`: subjects from it on."),
      until: field("A UTC day, `YYYY-MM-DD`: subjects before it."),
      list: field("`1` adds a line per subject (with JSON, every subject)."),
      format: field("`text` for the task tool's lines (`text/plain`), `csv`, or JSON when omitted."),
      ...from,
    }),
    success: InspectAnswer,
  }).annotateMerge(
    inspect(
      "verdicts",
      "Read another project's verdict ledger",
      "Its keyed review items by subject, each by its newest occurrence: counts by state first, a line per subject on request.",
    ),
  ),
  HttpApiEndpoint.get("pacer.inspect.feed", "/api/experimental/pacer/inspect/projects/:project/feed", {
    params: ProjectParams,
    query: Schema.Struct({
      since: field("A feed id: only the events after it; 0 when omitted."),
      limit: field("1 to 10,000, 1,000 when omitted."),
      ...from,
    }),
    success: InspectAnswer,
  }).annotateMerge(
    inspect(
      "feed",
      "Read another project's verdict feed",
      "The person's verdict events oldest first, as NDJSON (`application/x-ndjson`); `X-Feed-Head` gives the project's largest id, and a page shorter than `limit` means caught up.",
    ),
  ),
  HttpApiEndpoint.get("pacer.inspect.rules", "/api/experimental/pacer/inspect/projects/:project/rules", {
    params: ProjectParams,
    query: Schema.Struct({ all: field("`1` adds the ended and dropped rules."), format, ...from }),
    success: InspectAnswer,
  }).annotateMerge(
    rules(
      "rules",
      "List another project's standing rules",
      "Its rules in force, newest first: each one's id, name, whom it is for, its author and since, until when, and its text. Open to a project, or outside any project a key, the owner lets read other projects.",
    ),
  ),
  HttpApiEndpoint.post("pacer.inspect.ruleAdd", "/api/experimental/pacer/inspect/projects/:project/rules", {
    params: ProjectParams,
    query: Schema.Struct({ format }),
    payload: Schema.Struct(ruleFields),
    success: InspectAnswer,
  }).annotateMerge(
    rules(
      "ruleAdd",
      "Post a standing rule into another project",
      "A rule for every agent of the project or the roles named, in each new chat's start block and told once to the chats running in its scope. Needs `title`, `text` and `for`.",
    ),
  ),
  HttpApiEndpoint.patch("pacer.inspect.ruleEdit", "/api/experimental/pacer/inspect/projects/:project/rules/:rule", {
    params: RuleParams,
    query: Schema.Struct({ format }),
    payload: Schema.Struct(ruleFields),
    success: InspectAnswer,
  }).annotateMerge(
    rules(
      "ruleEdit",
      "Edit a standing rule posted into another project",
      "The fields given replace the rule's; the chats in its scope hear it changed.",
    ),
  ),
  HttpApiEndpoint.post("pacer.inspect.ruleEnd", "/api/experimental/pacer/inspect/projects/:project/rules/:rule/end", {
    params: RuleParams,
    query: Schema.Struct({ format }),
    payload: Schema.Struct({
      note: field("Why it ends: whose word, or what changed. Needed."),
      ...from,
    }),
    success: InspectAnswer,
  }).annotateMerge(
    rules("ruleEnd", "End a standing rule posted into another project", "The chats in its scope hear it ended."),
  ),
  HttpApiEndpoint.post("pacer.inspect.taskAdd", "/api/experimental/pacer/inspect/projects/:project/tasks", {
    params: ProjectParams,
    query: Schema.Struct({ format }),
    payload: Schema.Struct({
      title: titled("task"),
      description: described("task"),
      subtasks: Schema.optional(
        Schema.Array(Schema.Struct({ title: Schema.String, description: Schema.optional(Schema.String) })).annotate({
          description: "Its steps in order, 1 to 20, each a title of at most 4 words and an optional description.",
        }),
      ),
      goal: field("The goal's id it belongs to; it takes that goal's category."),
      category: categorized,
      after: waitsFor,
      ...from,
    }),
    success: InspectAnswer,
  }).annotateMerge(
    posts(
      "taskAdd",
      "File a task into another project",
      "A task, with its steps, all to do and taken by nobody, as a lead files found work; an open task of the same title is answered instead, nothing filed. Needs `title`.",
    ),
  ),
  HttpApiEndpoint.patch("pacer.inspect.taskEdit", "/api/experimental/pacer/inspect/tasks/:id", {
    params: ItemParams("task or step"),
    query: Schema.Struct({ format }),
    payload: Schema.Struct({
      title: titled("task"),
      description: described("task"),
      goal: field("A goal's id, or `none` to take it out of its goal."),
      category: categorized,
      after: waitsFor,
      note: field("Why it changes, said with the change."),
      ...from,
    }),
    success: InspectAnswer,
  }).annotateMerge(
    posts(
      "taskEdit",
      "Edit a task filed into another project",
      "The fields given replace the task's or step's; what it does not name stays.",
    ),
  ),
  HttpApiEndpoint.post("pacer.inspect.taskNote", "/api/experimental/pacer/inspect/tasks/:id/note", {
    params: ItemParams("task or step"),
    query: Schema.Struct({ format }),
    payload: Schema.Struct({ note: field("The note, Markdown. Needed."), ...from }),
    success: InspectAnswer,
  }).annotateMerge(
    posts(
      "taskNote",
      "Note on a task of another project",
      "A note on any task or step of a project the asking project may post into, as the task tool's note: its worker hears it.",
    ),
  ),
  HttpApiEndpoint.post("pacer.inspect.taskDrop", "/api/experimental/pacer/inspect/tasks/:id/drop", {
    params: ItemParams("task or step"),
    query: Schema.Struct({ format }),
    payload: Schema.Struct({ note: field("Why it is dropped. Needed."), ...from }),
    success: InspectAnswer,
  }).annotateMerge(
    posts(
      "taskDrop",
      "Drop a task filed into another project",
      "Drops a task or step this project filed that nobody works on yet, with its open steps.",
    ),
  ),
  // Raw, so that the file's bytes arrive as they are.
  HttpApiEndpoint.post("pacer.inspect.file", "/api/experimental/pacer/inspect/files", {
    query: Schema.Struct({
      name: Schema.String.annotate({
        description: "The file as the caller names it: its ending says a text, and a refusal names it.",
      }),
    }),
    payload: Schema.Uint8Array.pipe(HttpApiSchema.asUint8Array()),
    success: InspectAnswer,
  }).annotateMerge(
    handIn(
      "file",
      "Hold a file for a hand-in",
      "A picture (PNG, JPEG, WebP, GIF or SVG, at most 20 MB) or a text (`.md`, `.txt`, at most 256 KB), kept by CLIProxyPacer for the hand-in that names it; answers `{sha256}`.",
    ),
  ),
  HttpApiEndpoint.get("pacer.inspect.clips", "/api/experimental/pacer/inspect/clips", {
    query: Schema.Struct(from),
    success: InspectAnswer,
  }).annotateMerge(
    handIn(
      "clips",
      "Whether the project takes videos and sound files",
      "CLIProxyPacer's `GET /pacer/v1/clips`: whether the project's hand-ins may hold them, or why not, and what is to be made of one before it is registered.",
    ),
  ),
  HttpApiEndpoint.get("pacer.inspect.clip", "/api/experimental/pacer/inspect/clips/:sha256", {
    params: ClipParams,
    success: InspectAnswer,
  }).annotateMerge(
    handIn("clip", "Whether a file is known", "Whether CLIProxyPacer knows a file of this checksum: `{known}`."),
  ),
  HttpApiEndpoint.put("pacer.inspect.clipRegister", "/api/experimental/pacer/inspect/clips/:sha256", {
    params: ClipParams,
    payload: Schema.Struct({
      clip: Schema.Unknown.annotate({
        description: "Its measures and the checksums of its parts, as `PUT /pacer/v1/clips/{sha256}` takes them.",
      }),
      ...from,
    }),
    success: InspectAnswer,
  }).annotateMerge(
    handIn(
      "clipRegister",
      "Register a video or a sound file",
      "Tells CLIProxyPacer of one whose parts lie in the project's file store, for the hand-in that names it.",
    ),
  ),
  HttpApiEndpoint.post("pacer.inspect.fileStore", "/api/experimental/pacer/inspect/file-store/:call", {
    params: Schema.Struct({
      call: Schema.Literals(["group", "upload", "refused", "commit"]).annotate({
        description: "The file store's call, one of those that lay files in it.",
      }),
    }),
    payload: Schema.Struct({
      body: Schema.Unknown.annotate({ description: "What the call takes." }),
      ...from,
    }),
    success: InspectAnswer,
  }).annotateMerge(
    handIn(
      "fileStore",
      "Lay files in the project's file store",
      "One of the file store's calls for the project, with a ticket the service keeps to itself; answers `{status, retryAfter, body}`, CLIProxyPacer's own.",
    ),
  ),
  HttpApiEndpoint.post("pacer.inspect.handIn", "/api/experimental/pacer/inspect/tasks/:id/hand-in", {
    params: ItemParams("task or step"),
    payload: Schema.Struct({
      program: field("The program's name, which the board shows as whose hand it was. Needed."),
      maker: field(
        "The id of the chat that made the items, which a deny reaches; the step's last worker when omitted.",
      ),
      items: Schema.Array(Schema.Unknown).annotate({
        description:
          "The items as the task tool takes them, each file as `{sha256, name}`: `{picture, compare, toJudge, comment, compareComment, key, tags}`, `{text, toJudge, comment, key, tags}`, …",
      }),
      ...from,
    }),
    success: InspectAnswer,
  }).annotateMerge(
    handIn(
      "handIn",
      "Hand finished items in for review",
      "Puts the items on the step and sets it to review as its maker's own hand-in, by the task tool's checks: its reviewer starts as always, and a deny goes to the maker. Sent again it changes nothing.",
    ),
  ),
  HttpApiEndpoint.post("pacer.inspect.goalAdd", "/api/experimental/pacer/inspect/projects/:project/goals", {
    params: ProjectParams,
    query: Schema.Struct({ format }),
    payload: Schema.Struct({
      title: titled("goal"),
      description: described("goal"),
      category: field("A category of the project, at most 3 words. Needed."),
      left,
      ...from,
    }),
    success: InspectAnswer,
  }).annotateMerge(
    posts(
      "goalAdd",
      "Make a goal in another project",
      "A goal, as a lead makes one. Needs `title`, `category`, `left`, and the owner's words in `description`.",
    ),
  ),
  HttpApiEndpoint.patch("pacer.inspect.goalEdit", "/api/experimental/pacer/inspect/goals/:id", {
    params: ItemParams("goal"),
    query: Schema.Struct({ format }),
    payload: Schema.Struct({
      title: titled("goal"),
      description: described("goal"),
      category: categorized,
      left,
      note: field("Why it changes, said with the change."),
      ...from,
    }),
    success: InspectAnswer,
  }).annotateMerge(
    posts(
      "goalEdit",
      "Edit a goal made from another project",
      "The fields given replace the goal's; what it does not name stays.",
    ),
  ),
  HttpApiEndpoint.get("pacer.inspect.datasets", "/api/experimental/pacer/inspect/datasets", {
    query: Schema.Struct({ format, ...from }),
    success: InspectAnswer,
  }).annotateMerge(
    datasets(
      "datasets",
      "List CLIProxyPacer's datasets",
      "Every set with the type of its labels, its version and counts.",
    ),
  ),
  HttpApiEndpoint.get("pacer.inspect.dataset", "/api/experimental/pacer/inspect/datasets/:name", {
    params: DatasetParams,
    query: Schema.Struct({
      limit: field("Items a page, 1 to 1,000; 50 when omitted."),
      before: field("The `next` of the page before (in a text answer, its `X-Pacer-Next` header)."),
      ...datasetFilters,
      format,
      ...from,
    }),
    success: InspectAnswer,
  }).annotateMerge(
    datasets(
      "dataset",
      "Show a dataset's items",
      "The set, a page of its items newest first with the next page's cursor, and its newest changes with who made each.",
    ),
  ),
  HttpApiEndpoint.get("pacer.inspect.datasetExport", "/api/experimental/pacer/inspect/datasets/:name/export", {
    params: DatasetParams,
    query: Schema.Struct({ ...datasetFilters, ...from }),
    success: InspectAnswer,
  }).annotateMerge(
    datasets(
      "datasetExport",
      "Export a dataset's items",
      "Every item the filters take, oldest first, one JSON object a line (`application/x-ndjson`), as an import reads them back.",
    ),
  ),
  HttpApiEndpoint.post("pacer.inspect.datasetAdd", "/api/experimental/pacer/inspect/datasets/:name/items", {
    params: DatasetParams,
    query: Schema.Struct({ format }),
    payload: Schema.Struct({
      item: Schema.Unknown.annotate({
        description:
          "The item as CLIProxyPacer takes it: `{key, label, part?, input?, tags?, saw?, answers?, run?, labelled?, as_of?}`, its label typed as the set's.",
      }),
      ...from,
    }),
    success: InspectAnswer,
  }).annotateMerge(
    datasets(
      "datasetAdd",
      "Add an item to a dataset",
      "One item, once by its key: its place, or the place of the item its key has.",
    ),
  ),
  HttpApiEndpoint.post("pacer.inspect.datasetImport", "/api/experimental/pacer/inspect/datasets/:name/import", {
    params: DatasetParams,
    query: Schema.Struct({ format }),
    payload: Schema.Struct({
      items: Schema.Array(Schema.Unknown).annotate({
        description: "The items, as `datasetAdd` takes one or an export gives them; at most 20,000.",
      }),
      ...from,
    }),
    success: InspectAnswer,
  }).annotateMerge(
    datasets(
      "datasetImport",
      "Import items into a dataset",
      "The items in one transaction, each key once: what came of each by its line (added, already there, or wrong). One the place may not add refuses the whole import.",
    ),
  ),
  HttpApiEndpoint.get("pacer.inspect.cloudAccounts", "/api/experimental/pacer/inspect/cloud/accounts", {
    query: Schema.Struct({ ...from }),
    success: InspectAnswer,
  }).annotateMerge(
    cloud(
      "cloudAccounts",
      "List the Claude accounts for cloud sessions",
      "The Claude accounts the key may use for cloud sessions, each with its state (ready, logged out, limited, no access) and whether it is paused for routing.",
    ),
  ),
  HttpApiEndpoint.get("pacer.inspect.cloudEnvironments", "/api/experimental/pacer/inspect/cloud/environments", {
    query: Schema.Struct({ account: cloudAccount, ...from }),
    success: InspectAnswer,
  }).annotateMerge(
    cloud("cloudEnvironments", "List an account's cloud environments", "Each with its id, name, kind and state."),
  ),
  HttpApiEndpoint.get("pacer.inspect.cloudSessions", "/api/experimental/pacer/inspect/cloud/sessions", {
    query: Schema.Struct({
      account: cloudAccount,
      archived: field("`1` lists the archived sessions."),
      limit: field("Sessions a page, 1 to 100; 20 when omitted."),
      ...from,
    }),
    success: InspectAnswer,
  }).annotateMerge(
    cloud(
      "cloudSessions",
      "List cloud sessions",
      "With an account, its sessions as the service lists them, each marked with who started it through CLIProxyPacer; without, the sessions this key started.",
    ),
  ),
  HttpApiEndpoint.post("pacer.inspect.cloudStart", "/api/experimental/pacer/inspect/cloud/sessions", {
    payload: Schema.Struct({
      account: Schema.String.annotate({
        description:
          "The account it runs on, as `account` names one, or `auto` for CLIProxyPacer to choose one by the owner's rules (the answer's `chosen` says which and why).",
      }),
      repo: field("A GitHub repository, `owner/name` or its URL; or `bundle`."),
      bundle: field(
        "A git bundle of a repository with no GitHub remote, base64 (at most 32 MB); CLIProxyPacer uploads it as Claude Code does.",
      ),
      branch: field("The branch it starts from, with `repo`; the repository's default when omitted."),
      environment: field(
        "The environment's id or name; with `auto`, only an account that has it is chosen. The account's default when omitted.",
      ),
      model: field("The model it runs on."),
      title: field("Its title; the prompt's first line when omitted."),
      prompt: Schema.String.annotate({ description: "What it is asked first." }),
      ...from,
    }),
    success: InspectAnswer,
  }).annotateMerge(
    cloud(
      "cloudStart",
      "Start a cloud session",
      "Starts it on the account named or chosen, from a GitHub repository or a git bundle, with its prompt.",
    ),
  ),
  HttpApiEndpoint.get("pacer.inspect.cloudSession", "/api/experimental/pacer/inspect/cloud/sessions/:id", {
    params: CloudParams,
    query: Schema.Struct({ account: cloudAccount, ...from }),
    success: InspectAnswer,
  }).annotateMerge(
    cloud(
      "cloudSession",
      "Show a cloud session",
      "Its status, what it does now, its model, repository and branch, its context's tokens and its spend so far.",
    ),
  ),
  HttpApiEndpoint.post("pacer.inspect.cloudSend", "/api/experimental/pacer/inspect/cloud/sessions/:id/messages", {
    params: CloudParams,
    query: Schema.Struct({ account: cloudAccount }),
    payload: Schema.Struct({ text: Schema.String.annotate({ description: "The message." }), ...from }),
    success: InspectAnswer,
  }).annotateMerge(cloud("cloudSend", "Send a cloud session a message", "Queues it, without waiting for the answer.")),
  HttpApiEndpoint.get(
    "pacer.inspect.cloudTranscript",
    "/api/experimental/pacer/inspect/cloud/sessions/:id/transcript",
    {
      params: CloudParams,
      query: Schema.Struct({
        account: cloudAccount,
        cursor: field("The `next` of the page after (newer) this one: pages go back from the newest."),
        limit: field("Events a page, 1 to 1,000; 100 when omitted."),
        ...from,
      }),
      success: InspectAnswer,
    },
  ).annotateMerge(
    cloud(
      "cloudTranscript",
      "Read a cloud session's events",
      "A page of its events, newest page first, each page oldest first, with the cursor of the page before.",
    ),
  ),
  HttpApiEndpoint.post("pacer.inspect.cloudInterrupt", "/api/experimental/pacer/inspect/cloud/sessions/:id/interrupt", {
    params: CloudParams,
    query: Schema.Struct({ account: cloudAccount }),
    payload: Schema.Struct({ ...from }),
    success: InspectAnswer,
  }).annotateMerge(
    cloud("cloudInterrupt", "Stop a cloud session's turn", "Stops what it is doing now; it stays open."),
  ),
  HttpApiEndpoint.post("pacer.inspect.cloudArchive", "/api/experimental/pacer/inspect/cloud/sessions/:id/archive", {
    params: CloudParams,
    query: Schema.Struct({ account: cloudAccount }),
    payload: Schema.Struct({ ...from }),
    success: InspectAnswer,
  }).annotateMerge(cloud("cloudArchive", "Archive a cloud session", "It stops and takes no more messages.")),
  HttpApiEndpoint.post("pacer.inspect.cloudUnarchive", "/api/experimental/pacer/inspect/cloud/sessions/:id/unarchive", {
    params: CloudParams,
    query: Schema.Struct({ account: cloudAccount }),
    payload: Schema.Struct({ ...from }),
    success: InspectAnswer,
  }).annotateMerge(cloud("cloudUnarchive", "Put back an archived cloud session", "It takes messages again.")),
  HttpApiEndpoint.get("pacer.inspect.admin", "/api/experimental/pacer/inspect/admin", {
    query: Schema.Struct({ ...from }),
    success: InspectAnswer,
  }).annotateMerge(
    admin(
      "admin",
      "Whether this chat holds admin",
      "`on`, until when, what it may change and what stays the owner's, and the changes its key's chats made as admin.",
    ),
  ),
  HttpApiEndpoint.patch("pacer.inspect.adminSettings", "/api/experimental/pacer/inspect/admin/settings", {
    query: Schema.Struct({
      key: field("A client key's number: its settings, or with `role` that role's outside any project."),
      project: field("A project's id: its values for `role`, or for all roles."),
      role: field("A role of the key or the project."),
    }),
    payload: Schema.Struct({
      why: Schema.String.annotate({ description: "Why, in a line: logged with the change and shown to the owner." }),
      changes: Schema.Record(Schema.String, Schema.Unknown).annotate({
        description: "The settings by name, each its new value or null to clear it.",
      }),
      ...from,
    }),
    success: InspectAnswer,
  }).annotateMerge(
    admin(
      "adminSettings",
      "Change the owner's settings as admin",
      "Owner-only settings changed, the server's without `key` or `project`; every name is checked before anything is written.",
    ),
  ),
  HttpApiEndpoint.get("pacer.inspect.guard", "/api/experimental/pacer/inspect/guard", {
    query: Schema.Struct({ ...from }),
    success: InspectAnswer,
  }).annotateMerge(
    guard(
      "guard",
      "What the owner allowed",
      "Each with when, what, its cost, his words and who asked, the newest first.",
    ),
  ),
  HttpApiEndpoint.post("pacer.inspect.guardAsk", "/api/experimental/pacer/inspect/guard/ask", {
    payload: Schema.Struct({
      action: Schema.String.annotate({ description: "The action's name, as `start-g4`." }),
      what: Schema.String.annotate({ description: "What is asked, in a sentence." }),
      cost: Schema.String.annotate({ description: "What it costs, in a sentence." }),
      words,
      ...from,
    }),
    success: InspectAnswer,
  }).annotateMerge(
    guard(
      "guardAsk",
      "Ask whether something that costs money may be done",
      "`answer` is `warning` at first, and `allowed` for the same ask with the owner's words.",
    ),
  ),
  HttpApiEndpoint.post("pacer.inspect.guardSet", "/api/experimental/pacer/inspect/guard/set", {
    payload: Schema.Struct({
      setting: Schema.String.annotate({ description: "The limit's name, as `file_store.hold_gb`." }),
      value: Schema.Unknown.annotate({ description: "Its new value, or null for the usual one." }),
      words,
      ...from,
    }),
    success: InspectAnswer,
  }).annotateMerge(
    guard("guardSet", "Change a limit on what costs money", "A raise is an ask; anything else is done at once."),
  ),
  HttpApiEndpoint.post("pacer.inspect.guardCall", "/api/experimental/pacer/inspect/guard/call", {
    payload: Schema.Struct({
      key: Schema.String.annotate({ description: "The name of a key CLIProxyPacer holds." }),
      method: Schema.String.annotate({ description: "The call's method, as GET." }),
      path: Schema.String.annotate({ description: "The path under the key's own address, with its query." }),
      body: Schema.optional(Schema.Unknown.annotate({ description: "What to send, as JSON." })),
      secrets: Schema.optional(
        Schema.Boolean.annotate({ description: "Give the new secrets of the answer too, by their place." }),
      ),
      ...from,
    }),
    success: InspectAnswer,
  }).annotateMerge(
    guard(
      "guardCall",
      "Call a service with a key CLIProxyPacer holds",
      "`status` and `body` as the service answered, without the key; new secrets in it read `[hidden]`, and `hidden` names them.",
    ),
  ),
] as const

/**
 * `pacer.*`: CLIProxyPacer, through the service's one connection to it. Lives in the `server.experimental` group (see
 * `groups/experimental.ts`).
 */
const ReviewParams = { sessionID: Session.ID, task: Schema.String }
const itemNumber = Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1))
const reviewErrors = [
  InvalidRequestError,
  ServiceUnavailableError,
  SessionNotFoundError,
  LocationNotFoundError,
  LocationUnavailableError,
]
/** Of a call that names no chat. */
const heldErrors = [InvalidRequestError, ServiceUnavailableError]
const review = (identifier: string, summary: string, description: string) =>
  annotations(
    `review.${identifier}`,
    summary,
    `${description} The workspace's spec \`docs/specs/review-in-openforge.md\`. Only while CLIProxyPacer's capabilities say \`memory.person_review\`; invalid with CPP's reason in words, unavailable when CPP can't be asked. No agent tool reaches it.`,
  )
const written = Schema.Struct({ data: Pacer.ReviewWritten })

/** The person's review in the TUI, read from and written to CLIProxyPacer with the chat's project and headers. */
const ReviewEndpoints = [
  HttpApiEndpoint.post("pacer.names", "/api/experimental/pacer/chat/:sessionID/names", {
    params: ChatParams,
    payload: Pacer.NamesQuery,
    success: Schema.Struct({ data: Pacer.Names }),
    error: reviewErrors,
  }).annotateMerge(
    annotations(
      "names",
      "What a chat's texts name",
      "Where each of the texts holds an id, a reference or an address of something CLIProxyPacer knows, with its kind, its name, its project when that isn't the chat's own, and its page on the dashboard. The texts are sent as written, Markdown included. Unavailable when CPP can't be asked or its capabilities don't say `memory.names`.",
    ),
  ),
  HttpApiEndpoint.get("pacer.tasks.active", "/api/experimental/pacer/chat/:sessionID/tasks/active", {
    params: ChatParams,
    success: Schema.Struct({ data: Pacer.ActiveTasks }),
    error: reviewErrors,
  }).annotateMerge(
    annotations(
      "tasks.active",
      "List the active tasks of a chat",
      "The active tasks the chat or a chat under it made, changed or works on, the last changed first, each with its steps and its number: where it is and where it is good enough, or what the person will see when it is done. `meter` says how much went in with nothing shown, only while that is a lot. Empty from a CLIProxyPacer that can't say.",
    ),
  ),
  HttpApiEndpoint.post("pacer.review.known", "/api/experimental/pacer/chat/:sessionID/review/known", {
    params: ChatParams,
    payload: Pacer.ReviewKnownQuery,
    success: Schema.Struct({ data: Pacer.ReviewKnown }),
    error: reviewErrors,
  }).annotateMerge(
    review(
      "known",
      "Which of a chat's words are tasks",
      "Of up to 200 words of the chat, those that are tasks or steps of its project, each with its title, state, latest round and how many of that round's items wait for the person. A word known is kept 10 minutes, one that is no task a minute, so most asks read nothing. Empty without the capability.",
    ),
  ),
  HttpApiEndpoint.post("pacer.review.refs", "/api/experimental/pacer/chat/:sessionID/review/refs", {
    params: ChatParams,
    payload: Pacer.ReviewRefsQuery,
    success: Schema.Struct({ data: Pacer.ReviewRefs }),
    error: reviewErrors,
  }).annotateMerge(
    review(
      "refs",
      "Which tasks a chat's review references name",
      "Of up to 200 tasks named by references (`review:<project>/<task>`), those that are there in any project the person can see, each with its title and state, and its project when that isn't the chat's own. From a CPP that can't say (`memory.review_refs`), the chat's own project's alone.",
    ),
  ),
  HttpApiEndpoint.get("pacer.review.waiting", "/api/experimental/pacer/chat/:sessionID/review/waiting", {
    params: ChatParams,
    query: Schema.Struct({ task: Schema.optional(Pacer.ReviewTask.fields.id) }),
    success: Schema.Struct({ data: Pacer.ReviewWaiting }),
    error: reviewErrors,
  }).annotateMerge(
    review(
      "waiting",
      "List the reviews waiting for the person in a chat's project",
      "The tasks and steps of the chat's project with items waiting for the person's review, the one waiting longest first, each with its main chat where that is another. While CLIProxyPacer can't list a whole project (`memory.questions`), those the chat or a chat under it made or handed in. With `inTwo` the person sees those whose `part` is `passed` apart, and only the others count; `pacer.reviews.updated` says when that changed. `held` says whether his reviews are held and how many are, where he may hold them. With `task`, those of the project that task is in.",
    ),
  ),
  HttpApiEndpoint.get("pacer.review.everywhere", "/api/experimental/pacer/review/everywhere", {
    success: Schema.Struct({ data: Pacer.ReviewEverywhere }),
    error: heldErrors,
  }).annotateMerge(
    review(
      "everywhere",
      "List the reviews waiting for the person in all projects",
      "The top-level tasks with items waiting for the person's review in every project, the one waiting longest first, each once. None when the owner doesn't let this key read them (CLIProxyPacer's `notify.attention`).",
    ),
  ),
  HttpApiEndpoint.get("pacer.review.held", "/api/experimental/pacer/review/held", {
    success: Schema.Struct({ data: Pacer.ReviewHeld }),
    error: heldErrors,
  }).annotateMerge(
    review(
      "held",
      "List the held reviews",
      "The reviews the person ended while his reviews were held, of every project his key reaches, the one he ended last first: nobody hears of them until he sends them. Each with how he ended it, his answers in numbers, and why it stayed when the others were sent. `pacer.reviews.updated` says when that changed.",
    ),
  ),
  HttpApiEndpoint.put("pacer.review.hold", "/api/experimental/pacer/review/held", {
    payload: Schema.Struct({ on: Schema.Boolean }),
    success: Schema.Struct({ data: Pacer.ReviewHeld }),
    error: heldErrors,
  }).annotateMerge(
    review(
      "hold",
      "Hold the person's reviews",
      "From now on what he does in his reviews is kept and told to nobody, in every project and on each of his devices, or told at once again, which sends what is held first (`sent`).",
    ),
  ),
  HttpApiEndpoint.post("pacer.review.sendHeld", "/api/experimental/pacer/review/held/send", {
    success: Schema.Struct({ data: Pacer.ReviewHeldSent }),
    error: heldErrors,
  }).annotateMerge(
    review(
      "sendHeld",
      "Send the held reviews",
      "Sends every review that is held at once; his reviews stay held or not as they were. One that can't go stays held, with why.",
    ),
  ),
  HttpApiEndpoint.get("pacer.review.get", "/api/experimental/pacer/chat/:sessionID/review/task/:task", {
    params: ReviewParams,
    query: Schema.Struct({ held: Schema.optional(Schema.Literal("1")) }),
    success: Schema.Struct({ data: Pacer.Review }),
    error: reviewErrors,
  }).annotateMerge(
    review(
      "get",
      "Get a task's review",
      "The task's review as CLIProxyPacer's dashboard shows it, every round with its items and notes, newest last, with its project and goal. With `held=1` one the person ended that is held, as he left it: of a task's steps those alone.",
    ),
  ),
  HttpApiEndpoint.get(
    "pacer.review.earlier",
    "/api/experimental/pacer/chat/:sessionID/review/task/:task/rounds/:round/items/:n/earlier",
    {
      params: { ...ReviewParams, round: itemNumber, n: itemNumber },
      success: Schema.Struct({ data: Pacer.ReviewEarlier }),
      error: reviewErrors,
    },
  ).annotateMerge(
    review(
      "earlier",
      "Get a review item's earlier versions",
      "The earlier versions of item `n` of the task's round `round`, of any task of its project, the best first and three at most, each with its round holding it alone: the person's answer and its time, his notes and marks. None when nothing earlier is like it. Only while CLIProxyPacer's capabilities say `memory.review_earlier`.",
    ),
  ),
  HttpApiEndpoint.put("pacer.review.mark", "/api/experimental/pacer/chat/:sessionID/review/task/:task/items/:n", {
    params: { ...ReviewParams, n: itemNumber },
    payload: Pacer.ReviewMark,
    success: written,
    error: reviewErrors,
  }).annotateMerge(
    review(
      "mark",
      "Answer a review item",
      "The person's answer to item `n` of the task's open round: pass, deny or dismiss, a decision's option, or null to clear it. With `version`, the item's he saw, it lands on that one alone: else it is refused with the kind `review.newer`, or `review.left` once the item is no longer in the review.",
    ),
  ),
  HttpApiEndpoint.put("pacer.review.note", "/api/experimental/pacer/chat/:sessionID/review/task/:task/notes/:note", {
    params: { ...ReviewParams, note: Schema.String },
    payload: Pacer.ReviewNoteWrite,
    success: written,
    error: reviewErrors,
  }).annotateMerge(
    review(
      "note",
      "Write an item's comment",
      "The person's comment on an item, made or replaced by its note id; with `version` on that version alone, as an answer.",
    ),
  ),
  HttpApiEndpoint.delete(
    "pacer.review.unnote",
    "/api/experimental/pacer/chat/:sessionID/review/task/:task/notes/:note",
    {
      params: { ...ReviewParams, note: Schema.String },
      success: written,
      error: reviewErrors,
    },
  ).annotateMerge(review("unnote", "Delete an item's comment", "Deletes the person's note by its id.")),
  HttpApiEndpoint.put("pacer.review.comment", "/api/experimental/pacer/chat/:sessionID/review/task/:task/comment", {
    params: ReviewParams,
    payload: Schema.Struct({ text: Schema.String }),
    success: written,
    error: reviewErrors,
  }).annotateMerge(review("comment", "Write a review's comment", "The comment on the whole open round, as typed.")),
  HttpApiEndpoint.post("pacer.review.taskNote", "/api/experimental/pacer/chat/:sessionID/review/task/:task/note", {
    params: ReviewParams,
    payload: Schema.Struct({ note: Schema.String }),
    success: written,
    error: reviewErrors,
  }).annotateMerge(
    review(
      "taskNote",
      "Note on a review's task",
      "The person's note on the task or step itself, kept in its history in his name and told to who works on it: what he wrote on an item that left the review. Only while CLIProxyPacer's capabilities say `memory.person_task_note`.",
    ),
  ),
  HttpApiEndpoint.post("pacer.review.verdict", "/api/experimental/pacer/chat/:sessionID/review/task/:task/verdict", {
    params: ReviewParams,
    payload: Pacer.ReviewVerdict,
    success: written,
    error: reviewErrors,
  }).annotateMerge(
    review(
      "verdict",
      "End a review",
      "The person's end of review, with the comment as the field shows it; answers where it left the task.",
    ),
  ),
  HttpApiEndpoint.post("pacer.review.undo", "/api/experimental/pacer/chat/:sessionID/review/task/:task/undo", {
    params: ReviewParams,
    payload: Pacer.ReviewUndo,
    success: written,
    error: reviewErrors,
  }).annotateMerge(
    review(
      "undo",
      "Undo an end of review",
      "Takes the round's verdict back, within CPP's 60 seconds. With `held`, all that is held of the review, whatever its age: it is open again with his answers in it.",
    ),
  ),
  HttpApiEndpoint.get("pacer.review.file", "/api/experimental/pacer/review/file/:sha256", {
    params: { sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)) },
    query: Schema.Struct({ copy: Schema.optional(Schema.Literals(["2560", "320"])) }),
    success: Schema.Uint8Array.pipe(HttpApiSchema.asUint8Array()),
    error: [InvalidRequestError, ServiceUnavailableError],
  }).annotateMerge(
    review(
      "file",
      "Read a review item's file",
      "A picture or text of a review item by its SHA-256, from CLIProxyPacer; `copy` a picture's copy at most that many pixels long.",
    ),
  ),
] as const

/** The project's open questions, replies, decisions and memories, for the chat's screens; read from and written to CLIProxyPacer as the review is. */
const QuestionEndpoints = [
  HttpApiEndpoint.get("pacer.questions", "/api/experimental/pacer/chat/:sessionID/questions", {
    params: ChatParams,
    success: Schema.Struct({ data: Pacer.Questions }),
    error: reviewErrors,
  }).annotateMerge(
    annotations(
      "questions",
      "List the questions waiting for the person",
      "The questions the main chats of the chat's project asked the person that he has neither answered nor dismissed, the newest first: those of labelled replies and those in reviews, each with where it is asked. The workspace's `docs/specs/questions.md`. Unavailable while CLIProxyPacer's capabilities don't say `memory.questions`; `pacer.questions.updated` says when to read again. An answer is a prompt to the chat that asked, with `openforge_answers` in its metadata.",
    ),
  ),
  HttpApiEndpoint.post("pacer.question.mark", "/api/experimental/pacer/chat/:sessionID/questions", {
    params: ChatParams,
    payload: Pacer.QuestionsChange,
    success: Schema.Struct({ data: Pacer.QuestionsLeft }),
    error: reviewErrors,
  }).annotateMerge(
    annotations(
      "question.mark",
      "Mark questions as read, dismissed, answered or open",
      "What the person did with questions of the chat's project, for every client; answers how many are left.",
    ),
  ),
  HttpApiEndpoint.get("pacer.entries", "/api/experimental/pacer/chat/:sessionID/entries", {
    params: ChatParams,
    query: Pacer.EntriesQuery,
    success: Schema.Struct({ data: Pacer.Entries }),
    error: reviewErrors,
  }).annotateMerge(
    annotations(
      "entries",
      "List the project's decisions or memories",
      "A page of one part, the newest first; the first page of `decisions` has every standing rule in force too, however old. With `search`, what its words find in both, the best first. Unavailable while CLIProxyPacer serves no inspection.",
    ),
  ),
  HttpApiEndpoint.get("pacer.replies", "/api/experimental/pacer/chat/:sessionID/replies", {
    params: ChatParams,
    query: Pacer.RepliesQuery,
    success: Schema.Struct({ data: Pacer.Replies }),
    error: reviewErrors,
  }).annotateMerge(
    annotations(
      "replies",
      "List the replies of the project's main chats",
      "A page of them, the newest first: with `label` those with that label, a question with whether it is open, answered or dismissed; with `search`, what its words find, the best first. `question.mark` with `open` brings a dismissed question back. Unavailable while CLIProxyPacer's capabilities don't say `memory.project_replies`.",
    ),
  ),
] as const

export const PacerEndpoints = [
  HttpApiEndpoint.get("pacer.status", "/api/experimental/pacer/status", {
    success: Schema.Struct({ data: Pacer.Status }),
  }).annotateMerge(
    annotations(
      "status",
      "Get CLIProxyPacer status",
      "The state of the service's connection to CLIProxyPacer (not set up, unreachable, no pacer, or on), and when CLIProxyPacer last answered.",
    ),
  ),
  HttpApiEndpoint.get("pacer.accounts", "/api/experimental/pacer/accounts", {
    success: Schema.Struct({ data: Schema.NullOr(Pacer.Accounts) }),
  }).annotateMerge(
    annotations(
      "accounts",
      "List CLIProxyPacer accounts",
      "Every account the key sees, with its quota windows, as last read; null before the first read. Never waits on CLIProxyPacer.",
    ),
  ),
  HttpApiEndpoint.get("pacer.models", "/api/experimental/pacer/models", {
    success: Schema.Struct({ data: Schema.NullOr(Pacer.Models) }),
  }).annotateMerge(
    annotations(
      "models",
      "List the providers serving CLIProxyPacer models",
      "Each of CLIProxyPacer's models with the providers whose logins (not API keys) serve it, from its capabilities as last read; null while none with the pacer were read. `pacer.models.updated` follows each change. Never waits on CLIProxyPacer.",
    ),
  ),
  HttpApiEndpoint.get("pacer.chat.get", "/api/experimental/pacer/chat/:sessionID", {
    params: ChatParams,
    success: Schema.Struct({ data: Schema.NullOr(Pacer.Chat) }),
  }).annotateMerge(
    annotations(
      "chat.get",
      "Get a chat on CLIProxyPacer",
      "How CLIProxyPacer sees the chat: its account, cache, pings, next use, forced move and switches. Answers the view held from the last read at once, and never waits on CPP. When that view may be out of date (after a step of the chat, a reconnect, CPP's notices) or none is held, and the pacer is on, one read starts in the background and `pacer.chat.updated` follows if the view changed. Null while none is held, and when CPP knows nothing of the chat.",
    ),
  ),
  HttpApiEndpoint.patch("pacer.chat.update", "/api/experimental/pacer/chat/:sessionID", {
    params: ChatParams,
    payload: Pacer.ChatUpdate,
    success: Schema.Struct({ data: Pacer.Chat }),
    error: ServiceUnavailableError,
  }).annotateMerge(
    annotations(
      "chat.update",
      "Switch a chat's warming",
      "Set the chat's cache warming, compact-before-cold or compact-cold-first switch on CLIProxyPacer (the chat's own level, which wins over the key's), and return its view after the change. Unavailable unless the pacer is on.",
    ),
  ),
  HttpApiEndpoint.get("pacer.chat.requests", "/api/experimental/pacer/chat/:sessionID/requests", {
    params: ChatParams,
    query: RequestsQuery,
    success: Schema.Struct({ data: Pacer.Requests }),
    error: ServiceUnavailableError,
  }).annotateMerge(
    annotations(
      "chat.requests",
      "List a chat's CLIProxyPacer requests",
      "One page of the requests CLIProxyPacer recorded for the chat and its subagents, newest first. Read from CLIProxyPacer; unavailable unless the pacer is on.",
    ),
  ),
  HttpApiEndpoint.post("pacer.refresh", "/api/experimental/pacer/refresh", {
    success: HttpApiSchema.NoContent,
  }).annotateMerge(
    annotations(
      "refresh",
      "Read CLIProxyPacer's models again",
      "Start reading CLIProxyPacer's model list, capabilities and prices again in the background, and answer at once; while one such read runs, another call starts none. When the models changed, `model.updated` follows. Answers the same when no CPP is set up.",
    ),
  ),
  HttpApiEndpoint.get("pacer.prompt", "/api/experimental/pacer/prompt/:requestID", {
    params: { requestID: Schema.String },
    success: Schema.Struct({ data: Schema.NullOr(Pacer.PromptChange) }),
    error: ServiceUnavailableError,
  }).annotateMerge(
    annotations(
      "prompt",
      "Get what changed in a request's prompt",
      "What changed in the prompt of one request (by its CLIProxyPacer request ID) against the request CLIProxyPacer compared it with. The service keeps the last 50 it read; others are read from CPP, unavailable unless the pacer is on. Null when CPP has no such request, and at once, reading nothing, for a request that goes by its row (`row:` and CPP's row number, as a web tool call does): it sent no prompt.",
    ),
  ),
  HttpApiEndpoint.get("pacer.settings.get", "/api/experimental/pacer/settings", {
    success: Schema.Struct({ data: Pacer.Settings }),
    error: ServiceUnavailableError,
  }).annotateMerge(
    annotations(
      "settings.get",
      "Get CLIProxyPacer's compaction asks for all chats",
      "Whether CLIProxyPacer compacts cold chats first and compacts chats before they go cold, who writes the summaries and whether they keep the user's earlier messages, for all of the key's chats: its key-level settings as they apply (the key's own, else the server's, else the default). A chat's own switch wins over them. The summaries' two are absent while the service can't tell. Read from CLIProxyPacer; unavailable unless the pacer is on.",
    ),
  ),
  HttpApiEndpoint.patch("pacer.settings.update", "/api/experimental/pacer/settings", {
    payload: Pacer.SettingsUpdate,
    success: Schema.Struct({ data: Pacer.Settings }),
    error: ServiceUnavailableError,
  }).annotateMerge(
    annotations(
      "settings.update",
      "Switch CLIProxyPacer's compaction asks for all chats",
      "Set compact-cold-first, compact-before-cold, who writes the summaries or whether they keep the user's earlier messages at the key level on CLIProxyPacer, and return them as they apply after the change. A value equal to what CLIProxyPacer applies without the key level (the server's, else the default) clears the key level instead of being stored, so that a later server default reaches the key's chats. Unavailable unless the pacer is on.",
    ),
  ),
  HttpApiEndpoint.get("pacer.features", "/api/experimental/pacer/features", {
    success: Schema.Struct({ data: Pacer.Features }),
  }).annotateMerge(
    annotations(
      "features",
      "Get what CLIProxyPacer offers the TUI's commands",
      "From CLIProxyPacer's capabilities as last read: `identities`, whether it keeps agents' identities (the TUI offers `/identity` only then); `badges`, whether it gives each chat's agent's badge (the TUI colours chats' titles only then); `review`, whether it serves the person's review; `questions`, whether it keeps which questions wait for the person; `replies`, whether it gives the replies of a project's main chats. These are false before they are read, and without CPP. `reviewLinks`, whether references to reviews are links, by the service's flag `review_links`; `names`, whether it reads what a chat's texts name. Never waits on CPP.",
    ),
  ),
  HttpApiEndpoint.post("pacer.badges", "/api/experimental/pacer/badges", {
    payload: Pacer.BadgesQuery,
    success: Schema.Struct({ data: Pacer.Badges }),
  }).annotateMerge(
    annotations(
      "badges",
      "Get chats' agents' badges",
      "The badge of each chat named whose badge the service knows, learnt from the chats' views and list it reads from CLIProxyPacer: the background of the chat's agent's colour scheme, which its title shows in, and its hue; null for a chat without an identity. Each chat it doesn't know yet is left out and read from its view in the background; `pacer.badge.updated` follows once its badge is known, and whenever a chat named here gets another. Empty unless CLIProxyPacer's capabilities say `memory.badges`. Never waits on CPP.",
    ),
  ),
  HttpApiEndpoint.get("pacer.chat.identities", "/api/experimental/pacer/chat/:sessionID/identities", {
    params: ChatParams,
    success: Schema.Struct({ data: Pacer.Identities }),
    error: [
      InvalidRequestError,
      ServiceUnavailableError,
      SessionNotFoundError,
      LocationNotFoundError,
      LocationUnavailableError,
    ],
  }).annotateMerge(
    annotations(
      "chat.identities",
      "List the agents' identities of a chat's project",
      "The identities CLIProxyPacer keeps for the chat's project, the most recently active first, and the one the chat is now. Read from CPP with the chat's project; invalid when CPP keeps no identities, the chat is in no project or CPP refuses, unavailable when CPP can't be asked.",
    ),
  ),
  HttpApiEndpoint.post("pacer.chat.identity", "/api/experimental/pacer/chat/:sessionID/identity", {
    params: ChatParams,
    payload: Pacer.IdentityLink,
    success: Schema.Struct({ data: Pacer.IdentityLinked }),
    error: [
      InvalidRequestError,
      ServiceUnavailableError,
      SessionNotFoundError,
      LocationNotFoundError,
      LocationUnavailableError,
    ],
  }).annotateMerge(
    annotations(
      "chat.identity",
      "Link a chat to an agent's identity",
      "The owner's `/identity`: from now on the chat's board actions are the named identity's (one of its project's, the one another chat is now, by its session ID, or with `new` the chat's own again), as an `identity` event on the chat's events on CLIProxyPacer. Answers the identity the chat is now. Invalid with CPP's reason in words (an unknown session or identity, another project's), unavailable when CPP can't be asked.",
    ),
  ),
  ...QuestionEndpoints,
  ...ReviewEndpoints,
  ...InspectEndpoints,
] as const
