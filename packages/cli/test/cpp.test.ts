import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { statusLine } from "../src/commands/handlers/cpp/admin/lines"
import { OPENCODE_VERSION } from "../src/version"
import { isolatedEnv, stopLeftovers } from "./fixture/environment"

// `openforge cpp` (workspace spec docs/specs/cpp-inspect-cli.md, sections 1, 5 and 7) against a stand-in service that
// records what it gets: each command's arguments become its route and fields, the answer is printed as it came, the
// next page is the command as given with the cursor, refusals exit 1 and wrong arguments 2, and every text the CLI
// says itself. The CLI runs from source in an isolated home, so no service of the machine is reached or started.
// `openforge cpp rule` (workspace spec docs/specs/standing-rules.md, section 6): its writes send their fields as JSON with
// the chat they run in. `openforge cpp task` and `goal` (the spec's change of 2026-12-12) send theirs the same way.
// `openforge cpp dataset` (workspace spec docs/specs/cpp-cli.md, the Jobs family): its reads take the filters as fields,
// its export prints JSON lines as they came, and its writes send the items a file holds, a line not JSON named first.
// `openforge cpp cloud` (workspace spec docs/specs/claude-cloud-sessions.md): its reads and writes go to the cloud
// routes with the account named, each prints lines of its own or with --json the answer as it came, and a refusal
// prints CLIProxyPacer's message and exits 1.

const TOKEN = "inspect-test-token"
const PASSWORD = "inspect-test-password"
const PREFIX = "/api/experimental/pacer/inspect/"
const FORBIDDEN =
  "This client key may not use the memory of project closed: the owner allows it on CLIProxyPacer's Projects page."
const NO_CPP = "openforge has no CLIProxyPacer set up: openforge auth login cliproxypacer."
const STATES = "state: passed, denied, dismissed, review or open"
const NO_COUNT = "Not made: a goal says how far it is. Missing: a number, in left."
const POST_OFF =
  "QuettaForge may not post into other projects: the owner turns on Posts into other projects in QuettaForge's settings on the Projects page."

/** The folder the CLI runs in, which a command outside a chat names as where it comes from. */
const HERE = path.join(import.meta.dir, "..")
/** What a read in the test's chat names as where it comes from. */
const FROM_CHAT = "session=ses_cpp_test"

type Seen = { readonly path: string; readonly authorization: string | null }
type Written = { readonly method: string; readonly path: string; readonly body: unknown }

let root = ""
let service: ReturnType<typeof Bun.serve> | undefined
const seen: Seen[] = []
const writes: Written[] = []
const url = () => `http://127.0.0.1:${service?.port}`

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-cpp-cli-"))
  service = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: answer })
})

afterAll(async () => {
  await service?.stop(true)
  const leftovers = stopLeftovers(root)
  await fs.rm(root, { recursive: true, force: true })
  expect(leftovers).toEqual([])
})

async function answer(request: Request) {
  const at = new URL(request.url)
  const authorization = request.headers.get("authorization")
  seen.push({ path: at.pathname + at.search, authorization })
  if (request.method !== "GET")
    writes.push({ method: request.method, path: at.pathname + at.search, body: await request.json() })
  if (at.pathname === "/api/info") return Response.json({ version: OPENCODE_VERSION })
  const opened = authorization === `Bearer ${TOKEN}` || authorization === `Basic ${btoa(`opencode:${PASSWORD}`)}`
  if (!opened) return Response.json({ error: { type: "unauthorized", message: "no" } }, { status: 401 })
  const route = at.pathname.slice(PREFIX.length)
  if (route === "projects/closed/goals")
    return Response.json({ error: { type: "project_forbidden", message: FORBIDDEN } }, { status: 403 })
  if (route === "projects/closed/rules" || route === "projects/closed/tasks")
    return Response.json({ error: { type: "not_allowed", message: POST_OFF } }, { status: 403 })
  if (route === "projects/uncounted/goals")
    return Response.json({ error: { type: "invalid_request", message: NO_COUNT } }, { status: 400 })
  if (route === "projects/unset/goals")
    return Response.json({ error: { type: "not_set_up", message: NO_CPP } }, { status: 503 })
  if (at.searchParams.get("state") === "bogus")
    return Response.json({ error: { type: "invalid_request", message: STATES } }, { status: 400 })
  if (route.startsWith("cloud/")) return cloud(route, at, request.method)
  if (route === "admin" || route === "admin/settings") return admin(route, at)
  if (route === "guard" || route.startsWith("guard/")) return guard(route, writes.at(-1)?.body)
  if (route.endsWith("/feed")) return feed(at)
  if (route.endsWith("/export"))
    return new Response('{"n":1,"key":"a"}\n{"n":2,"key":"b"}\n', {
      headers: { "content-type": "application/x-ndjson" },
    })
  if (at.searchParams.get("format") !== "text") return Response.json({ route, next: "c1.50" })
  return new Response(`answer of ${route}\n`, {
    headers: {
      "content-type": "text/plain; charset=utf-8",
      ...(request.method === "GET" && route.endsWith("/tasks") ? { "x-pacer-next": "c1.50" } : {}),
      ...(request.method === "GET" && route === "datasets/review" ? { "x-pacer-next": "7" } : {}),
    },
  })
}

/** A stand-in verdict feed: theorysnap's events 1 to 3 (no other project has any) after `since`, at most `limit`. */
function feed(at: URL) {
  const head = at.pathname.includes("/theorysnap/") ? 3 : 0
  const since = Number(at.searchParams.get("since") ?? 0)
  const limit = Number(at.searchParams.get("limit") ?? 1000)
  return new Response(
    events
      .slice(0, head)
      .filter((_, index) => index + 1 > since)
      .slice(0, limit)
      .join(""),
    { headers: { "content-type": "application/x-ndjson", "x-feed-head": String(head) } },
  )
}

const SESSION = {
  id: "cse_1",
  title: "Fix the flaky test",
  status: "active",
  activity: "running",
  account: "a1",
  model: "claude-haiku-5-5",
  served_model: "claude-haiku-5-5",
  repo: "owner/repo",
  branch: "claude/fix",
  context_tokens: 1200,
  usage: { input_tokens: 2, output_tokens: 30, cache_read_tokens: 900, cache_write_tokens: 300, cost_usd: 0.01 },
  url: "https://claude.ai/code/cse_1",
  started_by: { own: true },
}
const NOT_ACTIVE = "Session cse_old is archived: unarchive it first."

/** One change made as admin, as CPP lists it. */
const CHANGE = {
  id: 4,
  at: Date.UTC(2026, 11, 20, 15, 12),
  by: { key: 1, project: "p1", role: "build", chat: "ses_lead" },
  by_name: "Lead · Admin switch",
  kind: "setting",
  target: { key: 5 },
  target_name: "key trainwatch",
  name: "access.add_to_jobs",
  title: "May add to Jobs",
  before: null,
  after: true,
  why: "testing trainwatch",
  seen: false,
  undone: null,
}

/** A stand-in for CPP's admin routes, as the service relays them. */
function admin(route: string, at: URL) {
  if (route === "admin")
    return Response.json({
      on: true,
      until: Date.UTC(2026, 11, 27, 15, 20),
      may: "every owner-only setting",
      stays: "admin itself, money",
      changes: [CHANGE],
    })
  if (at.searchParams.get("key") === "6")
    return Response.json(
      { error: { type: "owner_only", message: "access.daily_limit_usd: money is the owner's alone, admin or not" } },
      { status: 403 },
    )
  return Response.json({ changes: [CHANGE], until: null })
}

const WARNING = "Nothing is done yet. You ask to: Start one.\nAre you sure the owner has explicitly allowed this?"
const ALLOWED = {
  id: 3,
  at: Date.UTC(2026, 11, 26, 17, 20),
  by: "Home's planner",
  action: "start-one",
  what: "Start one",
  cost: "$1 an hour",
  words: "yes, start it",
}

/** A stand-in for CPP's guard: a yes with words, a warning without; the call's new key stands apart from its answer. */
function guard(route: string, body: unknown) {
  if (route === "guard") return Response.json({ allowed: [ALLOWED] })
  const given = body as { action?: string; words?: string; path?: string; secrets?: boolean }
  if (given.action === "other")
    return Response.json({ error: { type: "not_the_planner", message: "Only Home's planner may." } }, { status: 403 })
  if (route === "guard/call")
    return Response.json({
      status: given.path === "/none" ? 404 : 200,
      body: { result: { value: "[hidden]" } },
      hidden: ["result.value"],
      ...(given.secrets ? { secrets: { "result.value": "made-new" } } : {}),
    })
  return Response.json(
    given.words ? { answer: "allowed", ...ALLOWED, text: "Allowed." } : { answer: "warning", text: WARNING },
  )
}

/** A stand-in for CPP's cloud routes, as the service relays them. */
function cloud(route: string, at: URL, method: string) {
  const refuse = (status: number, type: string, message: string) =>
    Response.json({ error: { type, message } }, { status })
  if (at.searchParams.get("account") === "nobody")
    return refuse(404, "unknown_account", "No Claude account nobody this key may use.")
  if (route === "cloud/accounts")
    return Response.json({
      accounts: [
        { id: "a1", name: "Tests", state: "ready", paused: true },
        { id: "a2", name: "Work", state: "limited", until: Date.UTC(2026, 11, 15, 18), paused: false },
      ],
    })
  if (route === "cloud/sessions" && method === "POST")
    return Response.json(
      {
        id: "cse_1",
        account: "a1",
        url: SESSION.url,
        status: "starting",
        chosen: { by: "CLIProxyPacer", why: "in use already; 1 of 10 sessions open" },
      },
      { status: 201 },
    )
  if (route === "cloud/sessions") return Response.json({ sessions: [SESSION], next: null })
  if (route === "cloud/sessions/cse_1") return Response.json(SESSION)
  if (route === "cloud/sessions/cse_old/messages") return refuse(409, "archived", NOT_ACTIVE)
  if (route === "cloud/sessions/cse_1/messages") return Response.json({ queued: true }, { status: 202 })
  if (route === "cloud/sessions/cse_1/archive") return Response.json({ id: "cse_1", archived: true })
  if (route === "cloud/sessions/cse_1/transcript")
    return Response.json({
      events: [
        { sequence_num: "3", event_type: "result", payload: { type: "result", subtype: "success", result: "Done." } },
        {
          sequence_num: "2",
          event_type: "assistant",
          payload: {
            type: "assistant",
            message: {
              content: [
                { type: "text", text: "Looking." },
                { type: "tool_use", name: "Bash" },
              ],
            },
          },
        },
      ],
      next: "ev_1",
    })
  return refuse(404, "unknown_session", `No route ${route}.`)
}

const events = [1, 2, 3].map((id) => `${JSON.stringify({ id, task: "t1", answer: "pass" })}\n`)

/** Runs `openforge cpp <args>` in a chat of the stand-in service (its address and token), or with `env` instead. */
async function cpp(args: string[], env: Record<string, string | undefined> = chat(), cwd = HERE) {
  // Elsewhere than the package, Bun is given the package's own settings, which it reads from the folder it runs in.
  const config = cwd === HERE ? [] : [`--config=${path.join(HERE, "bunfig.toml")}`]
  const index = path.join(import.meta.dir, "../src/index.ts")
  const child = Bun.spawn([process.execPath, ...config, "run", index, "cpp", ...args], {
    cwd,
    env: isolatedEnv(root, {
      OPENCODE_SESSION_ID: undefined,
      OPENFORGE_CPP_URL: undefined,
      OPENFORGE_CPP_TOKEN: undefined,
      ...env,
    }),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout, stderr, exitCode }
}

const chat = (token = TOKEN) => ({
  OPENCODE_SESSION_ID: "ses_cpp_test",
  OPENFORGE_CPP_URL: url(),
  OPENFORGE_CPP_TOKEN: token,
})

/** The requests of inspection route `route` (its path without the query). */
const reached = (route: string) => seen.filter((item) => item.path.split("?")[0] === `${PREFIX}${route}`)

describe("openforge cpp", () => {
  test(
    "sends each command's arguments as its route and fields, and prints the answer with the next page's command",
    async () => {
      const runs = await Promise.all([
        cpp(["projects", "--all", "--cursor", "c0"]),
        cpp(["tasks", "theorysnap", "--cursor", "c0", "--state", "all", "--query", "rotate keys", "--limit", "10"]),
        cpp(["goals", "Theory Snap", "--all", "--json"]),
        cpp(["read", "t1", "e2", "g3"]),
        cpp(["review", "t/1"]),
        cpp([
          "recall",
          "theorysnap",
          "key",
          "rotation",
          "--scope",
          "task:t1",
          "--kind",
          "verified",
          "--kind",
          "words",
          "--limit",
          "3",
        ]),
        cpp([
          "entries",
          "theorysnap",
          "--role",
          "build",
          "--task",
          "t1",
          "--kind",
          "verified",
          "--state",
          "all",
          "--limit",
          "5",
        ]),
        // All four kinds, the person's decisions among them (workspace spec `docs/specs/decisions-in-memory.md`).
        cpp([
          "recall",
          "dictu-evals",
          "badge",
          ...["words", "unverified", "verified", "decision"].flatMap((kind) => ["--kind", kind]),
        ]),
      ])
      expect(runs.map((run) => [run.exitCode, run.stderr])).toEqual(runs.map(() => [0, ""]))
      // Each read names the chat it runs in, whose project CLIProxyPacer judges it by.
      const paths = [
        "projects?all=1&cursor=c0&format=text",
        "projects/theorysnap/tasks?state=all&query=rotate+keys&limit=10&cursor=c0&format=text",
        "projects/Theory%20Snap/goals?all=1",
        "items?ids=t1%2Ce2%2Cg3&format=text",
        "tasks/t%2F1/review?format=text",
        "projects/theorysnap/recall?q=key+rotation&scope=task%3At1&kind=verified%2Cwords&limit=3&format=text",
        "projects/theorysnap/entries?role=build&task=t1&kind=verified&state=all&limit=5&format=text",
        "projects/dictu-evals/recall?q=badge&kind=words%2Cunverified%2Cverified%2Cdecision&format=text",
      ]
      for (const one of paths)
        expect(reached(one.split("?")[0]!)).toEqual([
          { path: `${PREFIX}${one}&${FROM_CHAT}`, authorization: `Bearer ${TOKEN}` },
        ])

      expect(runs[0]!.stdout).toBe("answer of projects\n")
      // The text as it came, then the command as given with the next cursor in place of the one before.
      expect(runs[1]!.stdout).toBe(
        [
          "answer of projects/theorysnap/tasks",
          "Next page: openforge cpp tasks theorysnap --state all --query 'rotate keys' --limit 10 --cursor c1.50",
          "",
        ].join("\n"),
      )
      // --json: CLIProxyPacer's JSON as it came, with its `next`.
      expect(JSON.parse(runs[2]!.stdout)).toEqual({ route: "projects/Theory%20Snap/goals", next: "c1.50" })
      expect(runs[4]!.stdout).toBe("answer of tasks/t%2F1/review\n")
    },
    { timeout: 60_000 },
  )

  test(
    "prints a refusal as it came and exits 1, and exits 2 on wrong arguments",
    async () => {
      const [closed, closedJson, unset, missing, notANumber] = await Promise.all([
        cpp(["goals", "closed"]),
        cpp(["goals", "closed", "--json"]),
        cpp(["goals", "unset"]),
        cpp(["tasks"]),
        cpp(["tasks", "theorysnap", "--limit", "many"]),
      ])
      expect(closed).toEqual({ stdout: "", stderr: `${FORBIDDEN}\n`, exitCode: 1 })
      expect(closedJson.exitCode).toBe(1)
      expect(JSON.parse(closedJson.stdout)).toEqual({ error: { type: "project_forbidden", message: FORBIDDEN } })
      expect(unset).toEqual({ stdout: "", stderr: `${NO_CPP}\n`, exitCode: 1 })
      expect([missing.exitCode, notANumber.exitCode]).toEqual([2, 2])
      expect(missing.stdout + missing.stderr).toContain("openforge cpp tasks")
      expect(seen.filter((item) => item.path.includes("many"))).toEqual([])
    },
    { timeout: 60_000 },
  )

  // The workspace spec's change of 2026-12-07: the verdict ledger and the verdict feed.
  test(
    "reads the verdict ledger as it came, and the feed's lines with its head and the next page's command",
    async () => {
      const [ledger, listed, refused, page, last, empty, raw, notANumber] = await Promise.all([
        cpp([
          "verdicts",
          "theorysnap",
          ...["--goal", "g1", "--key", "card-", "--tags", "bare,1350", "--state", "passed"],
          ...["--since", "2026-12-01", "--until", "2026-12-07"],
        ]),
        cpp(["verdicts", "theorysnap", "--list", "--json"]),
        cpp(["verdicts", "theorysnap", "--state", "bogus"]),
        cpp(["feed", "theorysnap", "--since", "0", "--limit", "2"]),
        cpp(["feed", "theorysnap", "--since=2"]),
        cpp(["feed", "dictu-evals"]),
        cpp(["feed", "theorysnap", "--limit", "2", "--json"]),
        cpp(["feed", "theorysnap", "--since", "many"]),
      ])
      const filters = new URLSearchParams([
        ["goal", "g1"],
        ["key", "card-"],
        ["tags", "bare,1350"],
        ["state", "passed"],
        ["since", "2026-12-01"],
        ["until", "2026-12-07"],
        ["format", "text"],
      ]).toString()
      expect(
        reached("projects/theorysnap/verdicts")
          .map((item) => item.path)
          .toSorted(),
      ).toEqual(
        [`verdicts?${filters}`, "verdicts?list=1", "verdicts?state=bogus&format=text"]
          .map((route) => `${PREFIX}projects/theorysnap/${route}&${FROM_CHAT}`)
          .toSorted(),
      )
      expect(
        [...reached("projects/theorysnap/feed"), ...reached("projects/dictu-evals/feed")]
          .map((item) => item.path)
          .toSorted(),
      ).toEqual(
        [
          "theorysnap/feed?since=0&limit=2&",
          "theorysnap/feed?since=2&",
          "theorysnap/feed?limit=2&",
          "dictu-evals/feed?",
        ]
          .map((route) => `${PREFIX}projects/${route}${FROM_CHAT}`)
          .toSorted(),
      )

      // The ledger's text as it came; with --json its JSON as it came, and never a next page.
      expect(ledger).toEqual({ stdout: "answer of projects/theorysnap/verdicts\n", stderr: "", exitCode: 0 })
      expect(listed.exitCode).toBe(0)
      expect(JSON.parse(listed.stdout)).toEqual({ route: "projects/theorysnap/verdicts", next: "c1.50" })
      expect(refused).toEqual({ stdout: "", stderr: `${STATES}\n`, exitCode: 1 })

      // The feed's lines as they came, its head, and the command for the events after the last line while there are.
      expect(page).toEqual({
        stdout: [
          events[0]! + events[1]! + "Head: 3",
          "Next page: openforge cpp feed theorysnap --limit 2 --since 2",
          "",
        ].join("\n"),
        stderr: "",
        exitCode: 0,
      })
      expect(last).toEqual({ stdout: `${events[2]}Head: 3\n`, stderr: "", exitCode: 0 })
      expect(empty).toEqual({ stdout: "Head: 0\n", stderr: "", exitCode: 0 })
      // --json: the lines alone, as they came.
      expect(raw).toEqual({ stdout: events[0]! + events[1]!, stderr: "", exitCode: 0 })
      expect(notANumber.exitCode).toBe(2)
      expect(notANumber.stdout + notANumber.stderr).toContain("openforge cpp feed")
    },
    { timeout: 60_000 },
  )

  test(
    "lists a project's rules, and posts, edits and ends one with the chat it runs in",
    async () => {
      const [listed, added, edited, ended, terminal, refused, noScope, noNote] = await Promise.all([
        cpp(["rule", "list", "theorysnap", "--all"]),
        cpp([
          "rule",
          "add",
          "theorysnap",
          ...["--for", "stager,asset-modeller", "--title", "No big jobs", "--note", 'the owner: "31 GB"'],
          "No Blender job over 30 GB.\nUntil the owner unlocks the box.",
        ]),
        cpp(["rule", "edit", "theorysnap", "r/1", "--for", "every"]),
        cpp(["rule", "end", "theorysnap", "r2", "--note", "the box has room now", "--json"]),
        cpp(
          [
            "rule",
            "add",
            "dictu-evals",
            "--for",
            "every",
            "--title",
            "Ask first",
            "Ask before a release.",
            "--server",
            url(),
          ],
          {
            OPENCODE_PASSWORD: PASSWORD,
            OPENFORGE_CPP_TOKEN: undefined,
          },
        ),
        cpp(["rule", "add", "closed", "--for", "every", "--title", "Ask first", "Ask before a release."]),
        cpp(["rule", "add", "theorysnap", "--title", "No big jobs", "No job over 30 GB."]),
        cpp(["rule", "end", "theorysnap", "r2"]),
      ])
      expect(listed).toEqual({ stdout: "answer of projects/theorysnap/rules\n", stderr: "", exitCode: 0 })
      expect(reached("projects/theorysnap/rules").filter((item) => item.path.includes("all="))).toEqual([
        {
          path: `${PREFIX}projects/theorysnap/rules?all=1&format=text&${FROM_CHAT}`,
          authorization: `Bearer ${TOKEN}`,
        },
      ])
      expect(added).toEqual({ stdout: "answer of projects/theorysnap/rules\n", stderr: "", exitCode: 0 })
      expect(edited).toEqual({ stdout: "answer of projects/theorysnap/rules/r%2F1\n", stderr: "", exitCode: 0 })
      expect(ended.exitCode).toBe(0)
      expect(JSON.parse(ended.stdout)).toEqual({ route: "projects/theorysnap/rules/r2/end", next: "c1.50" })
      expect(terminal).toEqual({ stdout: "answer of projects/dictu-evals/rules\n", stderr: "", exitCode: 0 })
      expect(refused).toEqual({ stdout: "", stderr: `${POST_OFF}\n`, exitCode: 1 })
      expect([noScope.exitCode, noNote.exitCode]).toEqual([2, 2])
      expect(noScope.stdout + noScope.stderr).toContain("openforge cpp rule add")
      expect(writes.toSorted((a, b) => a.path.localeCompare(b.path))).toEqual(
        [
          {
            method: "POST",
            path: `${PREFIX}projects/closed/rules?format=text`,
            body: { title: "Ask first", text: "Ask before a release.", for: "every", session: "ses_cpp_test" },
          },
          // From the person's own terminal: no chat to name, its folder instead.
          {
            method: "POST",
            path: `${PREFIX}projects/dictu-evals/rules?format=text`,
            body: { title: "Ask first", text: "Ask before a release.", for: "every", directory: HERE },
          },
          {
            method: "POST",
            path: `${PREFIX}projects/theorysnap/rules?format=text`,
            body: {
              title: "No big jobs",
              text: "No Blender job over 30 GB.\nUntil the owner unlocks the box.",
              for: "stager,asset-modeller",
              note: 'the owner: "31 GB"',
              session: "ses_cpp_test",
            },
          },
          {
            method: "PATCH",
            path: `${PREFIX}projects/theorysnap/rules/r%2F1?format=text`,
            body: { for: "every", session: "ses_cpp_test" },
          },
          {
            method: "POST",
            path: `${PREFIX}projects/theorysnap/rules/r2/end`,
            body: { note: "the box has room now", session: "ses_cpp_test" },
          },
        ].toSorted((a, b) => a.path.localeCompare(b.path)),
      )
    },
    { timeout: 60_000 },
  )

  test(
    "files, edits, notes and drops a task, and makes and edits a goal, with the chat it runs in",
    async () => {
      const described = path.join(root, "description.md")
      await Bun.write(described, "From a file.\n\nTwo paragraphs.")
      const [
        added,
        edited,
        cleared,
        noted,
        dropped,
        made,
        renamed,
        counted,
        uncounted,
        terminal,
        refused,
        both,
        untitled,
        unreasoned,
        unread,
      ] = await Promise.all([
        cpp([
          ...["task", "add", "theorysnap", "--title", "Rig the arm", "--description", "The arm rig."],
          ...["--goal", "g1", "--category", "Release", "--after", "t1, t2"],
          ...["--step", "Model it: the mesh first", "--step", "Rig it", "--step", "Test: a pose: and its shadow"],
        ]),
        cpp(["task", "edit", "t/3", "--title", "Rig both arms", "--description-file", described, "--note", "asked"]),
        cpp(["task", "edit", "t4", "--goal", "none", "--category", "none", "--after", "none", "--json"]),
        cpp(["task", "note", "t3", "The mesh is in r2."]),
        cpp(["task", "drop", "t5", "Filed twice."]),
        cpp([
          ...["goal", "add", "theorysnap", "--title", "Arms ship", "--category", "Release", "--description", "Both."],
          ...["--left", "117 of 3985"],
        ]),
        cpp(["goal", "edit", "g2", "--title", "Arms and legs", "--json"]),
        cpp(["goal", "edit", "g3", "--left", "116"]),
        cpp(["goal", "add", "uncounted", "--title", "Arms", "--category", "Release"]),
        cpp(["task", "add", "dictu-evals", "--title", "Ask first", "--server", url()], {
          OPENCODE_PASSWORD: PASSWORD,
          OPENFORGE_CPP_TOKEN: undefined,
        }),
        cpp(["task", "add", "closed", "--title", "Ask first"]),
        cpp(["task", "add", "theorysnap", "--title", "Both", "--description", "x", "--description-file", described]),
        cpp(["task", "add", "theorysnap", "--description", "No title"]),
        cpp(["task", "drop", "t5"]),
        cpp(["goal", "add", "theorysnap", "--title", "Arms", "--category", "Release", "--description-file", "nope.md"]),
      ])
      expect(added).toEqual({ stdout: "answer of projects/theorysnap/tasks\n", stderr: "", exitCode: 0 })
      expect(edited).toEqual({ stdout: "answer of tasks/t%2F3\n", stderr: "", exitCode: 0 })
      expect(cleared.exitCode).toBe(0)
      expect(JSON.parse(cleared.stdout)).toEqual({ route: "tasks/t4", next: "c1.50" })
      expect(noted).toEqual({ stdout: "answer of tasks/t3/note\n", stderr: "", exitCode: 0 })
      expect(dropped).toEqual({ stdout: "answer of tasks/t5/drop\n", stderr: "", exitCode: 0 })
      expect(made).toEqual({ stdout: "answer of projects/theorysnap/goals\n", stderr: "", exitCode: 0 })
      expect(JSON.parse(renamed.stdout)).toEqual({ route: "goals/g2", next: "c1.50" })
      expect(counted).toEqual({ stdout: "answer of goals/g3\n", stderr: "", exitCode: 0 })
      // Without --left the server's own reason shows.
      expect(uncounted).toEqual({ stdout: "", stderr: `${NO_COUNT}\n`, exitCode: 1 })
      expect(terminal).toEqual({ stdout: "answer of projects/dictu-evals/tasks\n", stderr: "", exitCode: 0 })
      expect(refused).toEqual({ stdout: "", stderr: `${POST_OFF}\n`, exitCode: 1 })
      // Wrong arguments exit 2 with the command's help, and send nothing.
      expect([both.exitCode, untitled.exitCode, unreasoned.exitCode]).toEqual([2, 2, 2])
      expect(both.stdout + both.stderr).toContain("--description or --description-file, not both")
      expect(untitled.stdout + untitled.stderr).toContain("openforge cpp task add")
      expect(unreasoned.stdout + unreasoned.stderr).toContain("openforge cpp task drop")
      expect(unread).toEqual({ stdout: "", stderr: expect.stringContaining("nope.md"), exitCode: 1 })
      const session = "ses_cpp_test"
      expect(
        writes.filter((one) => !one.path.includes("/rules")).toSorted((a, b) => a.path.localeCompare(b.path)),
      ).toEqual(
        [
          {
            method: "POST",
            path: `${PREFIX}projects/theorysnap/tasks?format=text`,
            body: {
              title: "Rig the arm",
              description: "The arm rig.",
              goal: "g1",
              category: "Release",
              after: ["t1", "t2"],
              subtasks: [
                { title: "Model it", description: "the mesh first" },
                { title: "Rig it" },
                { title: "Test", description: "a pose: and its shadow" },
              ],
              session,
            },
          },
          {
            method: "PATCH",
            path: `${PREFIX}tasks/t%2F3?format=text`,
            body: { title: "Rig both arms", description: "From a file.\n\nTwo paragraphs.", note: "asked", session },
          },
          // `none` takes it out of its goal and clears its category and what it waits for.
          { method: "PATCH", path: `${PREFIX}tasks/t4`, body: { goal: "none", category: null, after: [], session } },
          { method: "POST", path: `${PREFIX}tasks/t3/note?format=text`, body: { note: "The mesh is in r2.", session } },
          { method: "POST", path: `${PREFIX}tasks/t5/drop?format=text`, body: { note: "Filed twice.", session } },
          {
            method: "POST",
            path: `${PREFIX}projects/theorysnap/goals?format=text`,
            body: { title: "Arms ship", category: "Release", left: "117 of 3985", description: "Both.", session },
          },
          { method: "PATCH", path: `${PREFIX}goals/g2`, body: { title: "Arms and legs", session } },
          { method: "PATCH", path: `${PREFIX}goals/g3?format=text`, body: { left: "116", session } },
          {
            method: "POST",
            path: `${PREFIX}projects/uncounted/goals?format=text`,
            body: { title: "Arms", category: "Release", session },
          },
          // From the person's own terminal: no chat to name, its folder instead.
          {
            method: "POST",
            path: `${PREFIX}projects/dictu-evals/tasks?format=text`,
            body: { title: "Ask first", directory: HERE },
          },
          { method: "POST", path: `${PREFIX}projects/closed/tasks?format=text`, body: { title: "Ask first", session } },
        ].toSorted((a, b) => a.path.localeCompare(b.path)),
      )
    },
    { timeout: 60_000 },
  )

  test(
    "reads datasets with their filters, prints an export as it came, and sends the items a file holds",
    async () => {
      const item = { key: "round:t1#2", label: { items: [{ id: "t1#2#1", verdict: "deny" }] } }
      const one = path.join(root, "item.json")
      const lines = path.join(root, "items.jsonl")
      const broken = path.join(root, "broken.jsonl")
      await fs.writeFile(one, JSON.stringify(item))
      await fs.writeFile(lines, `${JSON.stringify(item)}\n\n${JSON.stringify({ ...item, key: "k2" })}\n`)
      await fs.writeFile(broken, `${JSON.stringify(item)}\n{not json\n`)
      const [list, show, shown, exported, added, imported, notJson, missing] = await Promise.all([
        cpp(["dataset", "list"]),
        cpp(["dataset", "show", "review", "--part", "learn", "--label", "deny,pass", "--tag", "hard", "--limit", "2"]),
        cpp(["dataset", "show", "copy", "--cursor", "9", "--json"]),
        cpp(["dataset", "export", "review", "--part", "prove", "--version", "5"]),
        cpp(["dataset", "add", "review", one]),
        cpp(["dataset", "import", "imports", lines]),
        cpp(["dataset", "import", "imports", broken]),
        cpp(["dataset", "add", "review", path.join(root, "none.json")]),
      ])
      expect([list, show, shown, exported, added, imported].map((run) => [run.exitCode, run.stderr])).toEqual(
        Array.from({ length: 6 }, () => [0, ""]),
      )
      for (const one of [
        "datasets?format=text",
        "datasets/review?part=learn&label=deny%2Cpass&tag=hard&limit=2&format=text",
        "datasets/copy?before=9",
        "datasets/review/export?part=prove&version=5",
      ])
        expect(reached(one.split("?")[0]!)).toContainEqual({
          path: `${PREFIX}${one}&${FROM_CHAT}`,
          authorization: `Bearer ${TOKEN}`,
        })
      expect(show.stdout).toBe(
        [
          "answer of datasets/review",
          "Next page: openforge cpp dataset show review --part learn --label deny,pass --tag hard --limit 2 --cursor 7",
          "",
        ].join("\n"),
      )
      expect(exported.stdout).toBe('{"n":1,"key":"a"}\n{"n":2,"key":"b"}\n')
      const session = "ses_cpp_test"
      const byPath = (a: Written, b: Written) => a.path.localeCompare(b.path)
      expect(writes.filter((one) => one.path.includes("/datasets/")).toSorted(byPath)).toEqual(
        [
          { method: "POST", path: `${PREFIX}datasets/review/items?format=text`, body: { item, session } },
          {
            method: "POST",
            path: `${PREFIX}datasets/imports/import?format=text`,
            body: { items: [item, { ...item, key: "k2" }], session },
          },
        ].toSorted(byPath),
      )
      expect(notJson.exitCode).toBe(1)
      expect(notJson.stderr).toStartWith(`Line 2 of ${broken} is not JSON: `)
      expect(missing.exitCode).toBe(1)
      expect(missing.stderr).toStartWith(`Can't read ${path.join(root, "none.json")}: `)
    },
    { timeout: 60_000 },
  )

  test(
    "says what it can't reach: a token of an earlier start, no network, no token in a chat; outside a chat it signs in",
    async () => {
      const closedPort = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() })
      const nowhere = `http://127.0.0.1:${closedPort.port}`
      await closedPort.stop(true)
      const [stale, offline, tokenless, terminal] = await Promise.all([
        cpp(["review", "t-stale"], chat("earlier-token")),
        cpp(["review", "t-offline"], { ...chat(), OPENFORGE_CPP_URL: nowhere }),
        cpp(["review", "t-tokenless"], { OPENCODE_SESSION_ID: "ses_cpp_test", OPENFORGE_CPP_TOKEN: undefined }),
        cpp(["review", "t-terminal", "--server", url()], {
          OPENCODE_PASSWORD: PASSWORD,
          OPENFORGE_CPP_TOKEN: undefined,
        }),
      ])
      expect(stale).toEqual({
        stdout: "",
        stderr: "openforge's service restarted since this command began: run it again.\n",
        exitCode: 1,
      })
      expect(offline).toEqual({
        stdout: "",
        stderr:
          "This command's sandbox has no network, so openforge's service can't be reached: run it with the network on.\n",
        exitCode: 1,
      })
      expect(tokenless).toEqual({
        stdout: "",
        stderr:
          "openforge's service can't be reached from here: run this in an openforge chat or in your own terminal.\n",
        exitCode: 1,
      })
      expect(reached("tasks/t-tokenless/review")).toEqual([])
      expect(terminal).toEqual({ stdout: "answer of tasks/t-terminal/review\n", stderr: "", exitCode: 0 })
      expect(reached("tasks/t-terminal/review")).toEqual([
        {
          path: `${PREFIX}tasks/t-terminal/review?format=text&directory=${encodeURIComponent(HERE)}`,
          authorization: `Basic ${btoa(`opencode:${PASSWORD}`)}`,
        },
      ])
    },
    { timeout: 60_000 },
  )
  // 17 Dec 2026: a goal added with `--server <an address nobody answers at>` was made on the production board, as a
  // chat's address and token were taken before the flag was looked at (`server-flag.test.ts` runs every command so).
  test(
    "inside a chat it uses the server --server names, as the folder's call and without the chat's token",
    async () => {
      const got: { readonly path: string; readonly authorization: string | null; readonly body: unknown }[] = []
      const other = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(request) {
          const at = new URL(request.url)
          const body = request.method === "GET" ? undefined : await request.json()
          got.push({ path: at.pathname + at.search, authorization: request.headers.get("authorization"), body })
          return at.pathname === "/api/info"
            ? Response.json({ version: OPENCODE_VERSION })
            : new Response("answer of another server\n")
        },
      })
      const goal = ["goal", "add", "flagged", "--title", "Named server", "--category", "Checks"]
      const signed = { ...chat(), OPENCODE_PASSWORD: PASSWORD }
      const run = await cpp([...goal, "--server", other.url.origin], signed)
      await other.stop(true)
      const gone = await cpp([...goal, "--server", other.url.origin], signed)
      const goneJson = await cpp([...goal, "--json", "--server", other.url.origin], signed)

      expect(run).toEqual({ stdout: "answer of another server\n", stderr: "", exitCode: 0 })
      const authorization = `Basic ${btoa(`opencode:${PASSWORD}`)}`
      expect(got).toEqual([
        { path: "/api/info", authorization, body: undefined },
        {
          path: `${PREFIX}projects/flagged/goals?format=text`,
          authorization,
          body: { title: "Named server", category: "Checks", directory: HERE },
        },
      ])
      expect([gone.stdout, gone.exitCode]).toEqual(["", 1])
      expect(gone.stderr).toStartWith(
        `openforge's service can't be reached: Could not reach server at ${other.url.origin}: `,
      )
      expect(goneJson.exitCode).toBe(1)
      expect(JSON.parse(goneJson.stdout).error.message + "\n").toBe(gone.stderr)
      expect(seen.filter((one) => one.path.includes("/flagged/"))).toEqual([])
    },
    { timeout: 60_000 },
  )

  test(
    "inside a chat --server with the chat's own service changes nothing, and --standalone is refused",
    async () => {
      const [own, standalone, both] = await Promise.all([
        cpp(["review", "t-own", "--server", `${url()}/`]),
        cpp(["review", "t-standalone", "--standalone"]),
        cpp(["review", "t-both", "--standalone", "--server", url()]),
      ])
      expect(own).toEqual({ stdout: "answer of tasks/t-own/review\n", stderr: "", exitCode: 0 })
      expect(reached("tasks/t-own/review")).toEqual([
        { path: `${PREFIX}tasks/t-own/review?format=text&${FROM_CHAT}`, authorization: `Bearer ${TOKEN}` },
      ])
      expect(standalone).toEqual({
        stdout: "",
        stderr:
          "--standalone starts a server for this command alone, which a chat's command may not: leave it out, or name a running one with --server.\n",
        exitCode: 1,
      })
      expect(both).toEqual({
        stdout: "",
        stderr: "openforge's service can't be reached: --server and --standalone cannot be combined\n",
        exitCode: 1,
      })
      expect([...reached("tasks/t-standalone/review"), ...reached("tasks/t-both/review")]).toEqual([])
    },
    { timeout: 60_000 },
  )

  // TheorySnap's box, 17 Dec 2026: its CLI reaches the service on another computer, and named its folder by its bare
  // path, which the service looked for on its own disk and answered 500. A CLI on a machine says which in
  // OPENFORGE_MACHINE and names its folder on that machine.
  test(
    "outside a chat on one of the service's machines, it names its folder on that machine",
    async () => {
      const terminal = { OPENCODE_PASSWORD: PASSWORD, OPENFORGE_CPP_TOKEN: undefined }
      const [onMachine, named, unnamed] = await Promise.all([
        cpp(["review", "t-machine", "--server", url()], { ...terminal, OPENFORGE_MACHINE: "devbox" }),
        cpp(["review", "t-machine-local", "--server", url()], { ...terminal, OPENFORGE_MACHINE: "local" }),
        cpp(["review", "t-no-machine", "--server", url()], { ...terminal, OPENFORGE_MACHINE: "" }),
      ])
      expect([onMachine.exitCode, named.exitCode, unnamed.exitCode]).toEqual([0, 0, 0])
      expect(reached("tasks/t-machine/review").map((one) => one.path)).toEqual([
        `${PREFIX}tasks/t-machine/review?format=text&directory=${encodeURIComponent(`devbox:${HERE}`)}`,
      ])
      // `local` is the service's own computer, never a machine's name, and an empty name is none.
      const bare = [...reached("tasks/t-machine-local/review"), ...reached("tasks/t-no-machine/review")]
      expect(bare).toHaveLength(2)
      for (const one of bare) expect(one.path).toEndWith(`directory=${encodeURIComponent(HERE)}`)
    },
    { timeout: 60_000 },
  )

  test(
    "drives cloud sessions: names the account, prints its own lines or the answer as it came, and says a refusal",
    async () => {
      const [accounts, list, unknown, started, unnamed, shown, sent, archived, closed, transcript] = await Promise.all([
        cpp(["cloud", "accounts"]),
        cpp(["cloud", "list", "--account", "Tests", "--archived", "--limit", "5"]),
        cpp(["cloud", "list", "--account", "nobody"]),
        cpp([
          "cloud",
          "start",
          "Fix the flaky test",
          "--account",
          "Tests",
          "--repo",
          "owner/repo",
          "--branch",
          "main",
          "--model",
          "claude-haiku-5-5",
        ]),
        cpp(["cloud", "start", "Fix it", "--repo", "owner/repo"]),
        cpp(["cloud", "show", "cse_1"]),
        cpp(["cloud", "send", "cse_1", "also the docs", "--account", "Tests"]),
        cpp(["cloud", "archive", "cse_1", "--json"]),
        cpp(["cloud", "send", "cse_old", "more"]),
        cpp(["cloud", "transcript", "cse_1", "--limit", "2"]),
      ])
      expect(accounts).toEqual({
        stdout: "Tests  a1  ready  paused for routing\nWork  a2  limited until 2026-12-15T18:00:00.000Z\n",
        stderr: "",
        exitCode: 0,
      })
      expect(list).toEqual({
        stdout:
          "cse_1  active/running  claude-haiku-5-5  a1  owner/repo@claude/fix  Fix the flaky test  (started here)\n",
        stderr: "",
        exitCode: 0,
      })
      expect(reached("cloud/sessions").filter((one) => one.path.includes("archived"))).toEqual([
        {
          path: `${PREFIX}cloud/sessions?account=Tests&archived=1&limit=5&session=ses_cpp_test`,
          authorization: `Bearer ${TOKEN}`,
        },
      ])
      expect(unknown).toEqual({ stdout: "", stderr: "No Claude account nobody this key may use.\n", exitCode: 1 })
      expect(started).toEqual({
        stdout: "Started cse_1 on a1.\nhttps://claude.ai/code/cse_1\n",
        stderr: "",
        exitCode: 0,
      })
      expect(unnamed.exitCode).toBe(1)
      expect(unnamed.stderr).toBe(
        "Name the account: --account, or --account auto for CLIProxyPacer to choose (openforge cpp cloud accounts lists them).\n",
      )
      expect(shown.stdout.split("\n")).toContain("Model:       claude-haiku-5-5")
      expect(shown.stdout.split("\n")).toContain(
        "Spend:       2 in, 30 out, 900 cache read, 300 cache write, $0.01 at API prices",
      )
      expect(sent).toEqual({ stdout: "Queued for cse_1.\n", stderr: "", exitCode: 0 })
      expect(archived).toEqual({ stdout: '{"id":"cse_1","archived":true}\n', stderr: "", exitCode: 0 })
      expect(closed).toEqual({ stdout: "", stderr: `${NOT_ACTIVE}\n`, exitCode: 1 })
      expect(transcript.stdout.split("\n").slice(0, 2)).toEqual([
        "#2  assistant  Looking. [Bash]",
        "#3  result/success  Done.",
      ])
      expect(transcript.stdout).toContain("--cursor ev_1")
      const session = "ses_cpp_test"
      const byPath = (a: Written, b: Written) => a.path.localeCompare(b.path)
      expect(writes.filter((one) => one.path.includes("/cloud/")).toSorted(byPath)).toEqual([
        {
          method: "POST",
          path: `${PREFIX}cloud/sessions`,
          body: {
            account: "Tests",
            repo: "owner/repo",
            branch: "main",
            model: "claude-haiku-5-5",
            prompt: "Fix the flaky test",
            session,
          },
        },
        { method: "POST", path: `${PREFIX}cloud/sessions/cse_1/archive`, body: { session } },
        {
          method: "POST",
          path: `${PREFIX}cloud/sessions/cse_1/messages?account=Tests`,
          body: { text: "also the docs", session },
        },
        { method: "POST", path: `${PREFIX}cloud/sessions/cse_old/messages`, body: { text: "more", session } },
      ])
    },
    { timeout: 60_000 },
  )
  test(
    "starts from this folder as a git bundle on an account CLIProxyPacer chooses, as Claude Code bundles one",
    async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openforge-cloud-bundle-"))
      const run = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" })
      run("init", "-q", "-b", "main")
      await fs.writeFile(path.join(dir, "runner.sh"), "echo one\n")
      run("add", "-A")
      run("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "one")
      await fs.writeFile(path.join(dir, "runner.sh"), "echo two\n")
      const before = writes.length
      const started = await cpp(
        ["cloud", "start", "Run it", "--account", "auto", "--bundle", "--env", "builds"],
        chat(),
        dir,
      )
      expect(started).toEqual({
        stdout: "Started cse_1 on a1 (in use already; 1 of 10 sessions open).\nhttps://claude.ai/code/cse_1\n",
        stderr: "",
        exitCode: 0,
      })
      const sent = writes.slice(before).find((one) => one.path === `${PREFIX}cloud/sessions`)
      const body = (sent?.body ?? {}) as Record<string, unknown>
      expect(Object.keys(body).toSorted()).toEqual(["account", "bundle", "environment", "prompt", "session"])
      expect([body.account, body.environment, body.prompt]).toEqual(["auto", "builds", "Run it"])
      const bytes = Buffer.from(String(body.bundle), "base64")
      const head = bytes.subarray(0, bytes.indexOf("PACK")).toString()
      expect(head.split("\n")[0]).toBe("# v2 git bundle")
      expect(head).toContain(" refs/heads/main\n")
      expect(head).toContain(" HEAD\n")
      expect(head).toContain(" refs/seed/stash\n")
      expect(run("show-ref", "refs/seed/stash").exitCode).not.toBe(0)
      expect(run("status", "--porcelain").stdout.toString()).toBe(" M runner.sh\n")
      const both = await cpp(["cloud", "start", "x", "--account", "auto", "--bundle", "--repo", "o/r"], chat(), dir)
      expect(both).toEqual({ stdout: "", stderr: "Either --repo or --bundle, not both.\n", exitCode: 1 })
      await fs.rm(dir, { recursive: true, force: true })
    },
    { timeout: 60_000 },
  )

  test("says whether the chat holds admin, and to a replaced lead who leads now", () => {
    expect(statusLine({ on: true })).toBe("Admin is on for this chat until the owner turns it off.")
    expect(statusLine({ on: false })).toBe(
      "Admin is off for this chat: only the owner turns it on, in CLIProxyPacer's settings.",
    )
    expect(statusLine({ on: false, leads_now: "Lead · Accounts" })).toBe(
      "Admin is off for this chat: Lead · Accounts leads its work now. Ask that lead.",
    )
  })

  // `openforge cpp admin` (workspace spec docs/specs/admin-switch.md): whether the chat holds admin, and a change with
  // its reason, the value read as JSON, each change one line in this machine's time zone, who and where by name.
  test(
    "shows the admin switch and sets a setting as admin with its reason",
    async () => {
      const before = writes.length
      const zone = { ...chat(), TZ: "Europe/Amsterdam" }
      const [shown, set, text, refused] = await Promise.all([
        cpp(["admin", "show"], zone),
        cpp(["admin", "set", "access.add_to_jobs", "true", "--key", "5", "--why", "testing trainwatch"], zone),
        cpp(["admin", "set", "cache.class", "1h", "--project", "p1", "--role", "general", "--why", "warm"], zone),
        cpp(["admin", "set", "access.daily_limit_usd", "5", "--key", "6", "--why", "more"], zone),
      ])
      const line =
        "#4  Sun 20 Dec 16:12 CET  May add to Jobs of key trainwatch: unset → true  by Lead · Admin switch  “testing trainwatch”"
      expect(shown).toEqual({
        stdout: [
          "Admin is on for this chat until Sun 27 Dec 16:20 CET.",
          "May change: every owner-only setting.",
          "Stays the owner's: admin itself, money.",
          "",
          "Changes made as admin, newest first:",
          line,
          "",
        ].join("\n"),
        stderr: "",
        exitCode: 0,
      })
      expect(set).toEqual({ stdout: line + "\n", stderr: "", exitCode: 0 })
      expect(text.exitCode).toBe(0)
      expect(refused).toEqual({
        stdout: "",
        stderr: "access.daily_limit_usd: money is the owner's alone, admin or not\n",
        exitCode: 1,
      })
      const sent = writes.slice(before).filter((one) => one.path.startsWith(`${PREFIX}admin/settings`))
      expect(sent.map((one) => [one.method, one.path, one.body]).toSorted()).toEqual(
        [
          [
            "PATCH",
            `${PREFIX}admin/settings?key=5`,
            { why: "testing trainwatch", changes: { "access.add_to_jobs": true }, session: "ses_cpp_test" },
          ],
          [
            "PATCH",
            `${PREFIX}admin/settings?key=6`,
            { why: "more", changes: { "access.daily_limit_usd": 5 }, session: "ses_cpp_test" },
          ],
          [
            "PATCH",
            `${PREFIX}admin/settings?project=p1&role=general`,
            { why: "warm", changes: { "cache.class": "1h" }, session: "ses_cpp_test" },
          ],
        ].toSorted(),
      )
    },
    { timeout: 60_000 },
  )

  // `openforge cpp guard` (CLIProxyPacer's docs/pacer/GUARD.md): a program goes by the exit status, and a warning's is
  // neither a yes nor a failure.
  test(
    "asks the guard: 3 with the warning, 0 with the owner's words, 1 when refused",
    async () => {
      const ask = ["guard", "ask", "start-one", "--what", "Start one", "--cost", "$1 an hour"]
      const words = ["--words", "yes, start it"]
      const other = ["guard", "ask", "other", "--what", "x", "--cost", "y", "--json"]
      const before = writes.length
      const [warned, json, allowed, refused, set, list] = [
        await cpp(ask, chat()),
        await cpp([...ask, "--json"], chat()),
        await cpp([...ask, ...words, "--json"], chat()),
        await cpp(other, chat()),
        await cpp(["guard", "set", "file_store.hold_gb", "540", ...words], chat()),
        await cpp(["guard", "list"], { ...chat(), TZ: "Europe/Amsterdam" }),
      ]
      expect(warned).toEqual({ stdout: "", stderr: WARNING + "\n", exitCode: 3 })
      expect([JSON.parse(json.stdout), json.exitCode]).toEqual([{ answer: "warning", text: WARNING }, 3])
      expect([JSON.parse(allowed.stdout).answer, allowed.exitCode]).toEqual(["allowed", 0])
      expect([JSON.parse(refused.stdout).error.type, refused.exitCode]).toEqual(["not_the_planner", 1])
      expect(set).toEqual({ stdout: "Allowed.\n", stderr: "", exitCode: 0 })
      expect(list.stdout).toBe(
        "#3  Sat 26 Dec 18:20 CET  Start one\n    $1 an hour\n    “yes, start it” (not found in what he wrote), by Home's planner\n",
      )
      const session = "ses_cpp_test"
      const sent = writes.slice(before).map((one) => one.body)
      expect(sent[0]).toEqual({ action: "start-one", what: "Start one", cost: "$1 an hour", session })
      expect(sent[2]).toMatchObject({ words: "yes, start it" })
      expect(sent[4]).toEqual({ setting: "file_store.hold_gb", value: 540, words: "yes, start it", session })
    },
    { timeout: 60_000 },
  )

  test(
    "calls with a held key: a new key goes to a new file of the caller's alone, and is never printed",
    async () => {
      const file = path.join(root, "new-key.json")
      const call = ["guard", "call", "one", "POST", "/tokens", "--body", '{"name":"daily"}']
      const plain = await cpp(call, chat())
      expect(plain).toEqual({
        stdout: '200\n{"result":{"value":"[hidden]"}}\n',
        stderr: "1 secret value hidden: result.value. With --secrets-to <new file> such a call writes them there.\n",
        exitCode: 0,
      })
      expect(writes.at(-1)!.body).toMatchObject({ key: "one", method: "POST", body: { name: "daily" }, secrets: false })
      const kept = await cpp([...call, "--secrets-to", file, "--json"], chat())
      expect(JSON.parse(kept.stdout)).toEqual({
        status: 200,
        body: { result: { value: "[hidden]" } },
        hidden: ["result.value"],
        secrets_in: file,
      })
      expect(kept.stdout + kept.stderr).not.toContain("made-new")
      expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({ "result.value": "made-new" })
      expect((await fs.stat(file)).mode & 0o777).toBe(0o600)
      const before = writes.length
      const again = await cpp([...call, "--secrets-to", file], chat())
      expect([again.exitCode, writes.length]).toEqual([1, before])
      expect(again.stderr).toContain("--secrets-to needs a new file")
      expect((await cpp(["guard", "call", "one", "GET", "/none"], chat())).exitCode).toBe(1)
    },
    { timeout: 60_000 },
  )
})
