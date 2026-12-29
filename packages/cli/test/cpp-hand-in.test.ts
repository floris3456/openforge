import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { OPENCODE_VERSION } from "../src/version"
import { clipRoutes, standInFfmpeg } from "../../util/test/fixture/clips"
import { isolatedEnv, stopLeftovers } from "./fixture/environment"

// `openforge cpp hand-in` (the workspace's task 0g51tn4xqndv) against a stand-in service that keeps what it gets: the files
// first, each once, then the items with their hashes in the task tool's form; always one line of JSON on stdout; exit 0
// for an answer, 1 for a refusal, 2 for a wrong command line and 3 when the same call may be sent again. The CLI runs
// from source in an isolated home, so no service of the machine is reached or started.

const TOKEN = "hand-in-test-token"
const PREFIX = "/api/experimental/pacer/inspect/"
const HERE = path.join(import.meta.dir, "..")
const DONE = { step: "t1", was: "todo", state: "review", round: 1, unchanged: false, items: [{ n: 1 }] }
const COMMENT = "Item 1's comment holds a path."

const files: { readonly name: string | null; readonly text: string }[] = []
const handIns: { readonly step: string; readonly body: unknown }[] = []
let root = ""
let service: ReturnType<typeof Bun.serve> | undefined
const clips = clipRoutes(() => `http://127.0.0.1:${service?.port}`)
/** Whether the service is one that knows videos and sound files. */
let knows = false

const sha = (text: string) => createHash("sha256").update(text).digest("hex")

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-hand-in-cli-"))
  await Promise.all(
    Object.entries({ "arm.png": "arm", "arm.md": "How it bends.", "leg.png": "leg", "bad.pdf": "bad" }).map(
      ([name, text]) => Bun.write(path.join(root, name), text),
    ),
  )
  service = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: answer })
})

afterAll(async () => {
  await service?.stop(true)
  const leftovers = stopLeftovers(root)
  await fs.rm(root, { recursive: true, force: true })
  expect(leftovers).toEqual([])
})

const said = (status: number, type: string, message: string) => Response.json({ error: { type, message } }, { status })

async function answer(request: Request) {
  const at = new URL(request.url)
  if (at.pathname === "/api/info") return Response.json({ version: OPENCODE_VERSION })
  // An upload goes to the store's place itself, without the service's token.
  if (at.pathname.startsWith("/place/")) return (await clips.answer(request))!
  if (request.headers.get("authorization") !== `Bearer ${TOKEN}`) return said(401, "unauthorized", "no")
  if (at.pathname === `${PREFIX}files`) {
    const name = at.searchParams.get("name")
    const text = await request.text()
    if (text === "bad") return said(400, "invalid_request", `Not sent: ${name} is not a picture or a text (.md, .txt)`)
    files.push({ name, text })
    return Response.json({ sha256: sha(text) })
  }
  const clip = new RegExp(`^${PREFIX}clips(?:/([0-9a-f]{64}))?$`).exec(at.pathname)
  const call = at.pathname.startsWith(`${PREFIX}file-store/`) ? at.pathname.split("/").at(-1)! : undefined
  if (!knows && (clip || call)) return said(404, "not_found", "no such route")
  if (call) {
    const answered = await clips.store(call, ((await request.json()) as { body: unknown }).body)
    return Response.json({ status: answered.status, body: await answered.json() })
  }
  if (clip?.[1] && request.method === "GET") return Response.json({ known: clips.state.clips.has(clip[1]) })
  if (clip?.[1]) return clips.register(clip[1], ((await request.json()) as { clip: object }).clip)
  if (clip) return Response.json(clips.state.asked)
  const step = at.pathname.slice(`${PREFIX}tasks/`.length, -"/hand-in".length)
  handIns.push({ step, body: await request.json() })
  if (step === "refused") return said(400, "invalid_request", COMMENT)
  if (step === "away") return said(502, "unreachable", "CLIProxyPacer can't be reached.")
  if (step === "busy") return said(429, "rate_limited", "Later.")
  if (step === "unset") return said(503, "not_set_up", "No CLIProxyPacer.")
  return new Response(JSON.stringify(DONE, undefined, 2))
}

async function handIn(args: string[], options: { readonly stdin?: string; readonly url?: string } = {}) {
  const index = path.join(import.meta.dir, "../src/index.ts")
  const child = Bun.spawn(
    [process.execPath, `--config=${path.join(HERE, "bunfig.toml")}`, "run", index, "cpp", "hand-in", ...args],
    {
      cwd: root,
      env: isolatedEnv(root, {
        OPENCODE_SESSION_ID: "ses_hand_in",
        OPENFORGE_CPP_URL: options.url ?? `http://127.0.0.1:${service?.port}`,
        OPENFORGE_CPP_TOKEN: TOKEN,
      }),
      stdin: new Blob([options.stdin ?? ""]),
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout, stderr, exitCode }
}

const line = (value: unknown) => `${JSON.stringify(value)}\n`
const failure = (type: string, message: unknown, again: boolean) => ({ error: { type, message }, again })

describe("openforge cpp hand-in", () => {
  test(
    "makes a video's parts here, sends them to the store and hands it in by its hash, saying on stderr what it does",
    async () => {
      const bin = path.join(root, "bin")
      await standInFfmpeg(bin)
      const video = `VIDEO\n${"moving ".repeat(100_000)}`
      await Bun.write(path.join(root, "walk.bin"), video)
      const before = process.env.PATH
      process.env.PATH = `${bin}:${before}`
      knows = true
      const args = ["t1", "--program", "renders", "--picture", "walk.bin", "--compare", "walk.bin"]
      const [first, again] = [await handIn(args), await handIn(args)]
      knows = false
      const older = await handIn(args)
      process.env.PATH = before
      expect(first).toMatchObject({ stdout: line(DONE), exitCode: 0 })
      expect(first.stderr.trim().split("\n")).toEqual([
        "reading walk.bin",
        "making the small version of walk.bin",
        "making the small version of walk.bin, 50 %",
        "making the small version of walk.bin, 100 %",
        "sending walk.bin to the project's file store",
      ])
      // The service gets the row's picture alone; known already, nothing is made or sent again.
      expect(files.splice(0).map((file) => file.name)).toEqual(["row.jpg", "walk.bin"])
      expect(clips.state.clips.get(sha(video))).toMatchObject({ mime: "video/mp4", ms: 5240 })
      expect(again).toEqual({ stdout: line(DONE), stderr: "reading walk.bin\n", exitCode: 0 })
      const item = { sha256: sha(video), name: "walk.bin" }
      expect(handIns.splice(0).map((one) => (one.body as { items: unknown }).items)).toEqual(
        Array(3).fill([{ picture: item, compare: item }]),
      )
      // A service from before them gets the file as it always did.
      expect(older).toEqual({ stdout: line(DONE), stderr: "", exitCode: 0 })
    },
    { timeout: 60_000 },
  )

  test(
    "sends the files once and the items in the task tool's form, and prints the answer as one line",
    async () => {
      const list = [
        { picture: "arm.png", compare: "arm.md", key: "arm", toJudge: "everything" },
        ["leg.png", "arm.png", "The leg."],
        { text: "arm.md", toJudge: "Only **its bend**", comment: "How it bends." },
      ]
      const single = await handIn([
        ...["t/1", "--program", "renders", "--maker", "ses_maker", "--picture", "arm.png", "--compare", "arm.md"],
        ...[
          "--to-judge",
          "Only the elbow",
          "--comment",
          "The arm.",
          "--compare-comment",
          "Its bend.",
          "--key",
          "arm",
          "--tag",
          "side",
          "--tag",
          "day",
        ],
      ])
      expect(single).toEqual({ stdout: line(DONE), stderr: "", exitCode: 0 })
      const arm = { sha256: sha("arm"), name: "arm.png" }
      const notes = { sha256: sha("How it bends."), name: "arm.md" }
      expect(files.map((file) => file.name)).toEqual(["arm.png", "arm.md"])
      expect(handIns.splice(0)).toEqual([
        {
          step: "t%2F1",
          body: {
            program: "renders",
            maker: "ses_maker",
            items: [
              {
                picture: arm,
                compare: notes,
                toJudge: "Only the elbow",
                comment: "The arm.",
                compareComment: "Its bend.",
                key: "arm",
                tags: ["side", "day"],
              },
            ],
            session: "ses_hand_in",
          },
        },
      ])
      files.length = 0
      const several = await handIn(["t2", "--program", "renders", "--items", "-"], { stdin: JSON.stringify(list) })
      expect(several).toEqual({ stdout: line(DONE), stderr: "", exitCode: 0 })
      expect(files.map((file) => file.name)).toEqual(["arm.png", "arm.md", "leg.png"])
      expect(handIns.splice(0)).toEqual([
        {
          step: "t2",
          body: {
            program: "renders",
            items: [
              { picture: arm, compare: notes, key: "arm", toJudge: "everything" },
              [{ sha256: sha("leg"), name: "leg.png" }, arm, "The leg."],
              { text: notes, toJudge: "Only **its bend**", comment: "How it bends." },
            ],
            session: "ses_hand_in",
          },
        },
      ])
    },
    { timeout: 60_000 },
  )

  test(
    "says by its exit status whether the same call may be sent again",
    async () => {
      const one = ["--program", "renders", "--picture"]
      const [refused, away, busy, unset, gone, bad, closed, broken, nothing, both, unnamed] = await Promise.all([
        handIn(["refused", ...one, "arm.png"]),
        handIn(["away", ...one, "arm.png"]),
        handIn(["busy", ...one, "arm.png"]),
        handIn(["unset", ...one, "arm.png"]),
        handIn(["t1", ...one, "gone.png"]),
        handIn(["t1", ...one, "bad.pdf"]),
        handIn(["t1", ...one, "arm.png"], { url: "http://127.0.0.1:1" }),
        handIn(["t1", "--program", "renders", "--items", "-"], { stdin: "{not json" }),
        handIn(["t1", "--program", "renders"]),
        handIn(["t1", ...one, "arm.png", "--items", "-"]),
        handIn(["t1", "--picture", "arm.png"]),
      ])
      const told = (run: { readonly stdout: string; readonly exitCode: number }) => {
        expect(run.stdout.split("\n")).toHaveLength(2)
        return { exit: run.exitCode, ...JSON.parse(run.stdout) }
      }
      expect(told(refused)).toEqual({ exit: 1, ...failure("invalid_request", COMMENT, false) })
      expect(told(away)).toEqual({ exit: 3, ...failure("unreachable", "CLIProxyPacer can't be reached.", true) })
      expect(told(busy)).toEqual({ exit: 3, ...failure("rate_limited", "Later.", true) })
      expect(told(unset)).toEqual({ exit: 1, ...failure("not_set_up", "No CLIProxyPacer.", false) })
      expect(told(gone)).toEqual({ exit: 1, ...failure("openforge", "Not sent: gone.png does not exist", false) })
      expect(told(bad)).toEqual({
        exit: 1,
        ...failure("invalid_request", "Not sent: bad.pdf is not a picture or a text (.md, .txt)", false),
      })
      expect(told(closed)).toEqual({ exit: 3, ...failure("unreachable", expect.any(String), true) })
      expect(told(broken)).toEqual({
        exit: 1,
        ...failure("openforge", expect.stringContaining("stdin is not JSON"), false),
      })
      expect([nothing.exitCode, both.exitCode, unnamed.exitCode]).toEqual([2, 2, 2])
      expect(nothing.stdout + nothing.stderr).toContain("Give one of --picture, --text and --items")
      expect(handIns.map((one) => one.step).toSorted()).toEqual(["away", "busy", "refused", "unset"])
    },
    { timeout: 60_000 },
  )
})
