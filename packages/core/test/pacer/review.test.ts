import { describe, expect, test } from "bun:test"
import { Context, Effect, Layer, Stream } from "effect"
import { FetchHttpClient } from "effect/http"
import { PacerEndpoint } from "@opencode/core/pacer/endpoint"
import { PacerHttp } from "@opencode/core/pacer/http"
import { PacerModels } from "@opencode/core/pacer/models"
import { PacerReview } from "@opencode/core/pacer/review"
import { PacerSessionID } from "@opencode/core/pacer/session-id"
import { SessionID } from "@opencode/schema/session-id"
import { catalogOf } from "../memory/fixture"
import { testEffect } from "../lib/effect"

// The person's review in the TUI (the workspace's spec docs/specs/review-in-openforge.md, sections 2, 4 and 5): which
// words are tasks, asked in one read and kept; what waits by chat; a task's review in openforge's own shape; the
// person's writes with the chat's headers and CPP's refusals in its words; files and their copies. Nothing is asked
// of a CPP whose capabilities don't say `memory.person_review`.

interface Seen {
  readonly method: string
  readonly path: string
  readonly body: unknown
  readonly session: string | null
  readonly chat: string | null
}

/** A stand-in CPP that records each request and answers with `answer`. */
const serve = (answer: (seen: Seen) => Response) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const seen: Seen[] = []
      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: async (request) => {
          const url = new URL(request.url)
          const text = await request.text()
          const one = {
            method: request.method,
            path: url.pathname + url.search,
            body: text ? JSON.parse(text) : undefined,
            session: request.headers.get("x-pacer-session"),
            chat: request.headers.get("x-pacer-chat"),
          }
          seen.push(one)
          return answer(one)
        },
      })
      return { seen, origin: `http://127.0.0.1:${server.port}`, server }
    }),
    (served) => Effect.promise(() => served.server.stop(true)),
  )

const it = testEffect(Layer.empty)

const setup = Effect.fnUntraced(function* (
  origin: string,
  offered: boolean,
  refs = false,
  questions = false,
  reviewEarlier = false,
) {
  const current = PacerEndpoint.resolve({ baseURL: `${origin}/v1`, apiKey: "review-test-key" }, undefined)
  const endpoints = Layer.succeed(
    PacerEndpoint.Service,
    PacerEndpoint.Service.of({ get: () => Effect.succeed(current), changes: () => Stream.make(current) }),
  )
  const catalog = catalogOf(true, { personReview: offered, reviewRefs: refs, questions, reviewEarlier })
  const models = Layer.succeed(
    PacerModels.Service,
    PacerModels.Service.of({
      get: () => Effect.succeed(catalog),
      changes: () => Stream.make(catalog),
      refresh: () => Effect.void,
    }),
  )
  const built = yield* Layer.build(
    PacerReview.layer.pipe(
      Layer.provide(PacerHttp.layer.pipe(Layer.provide(endpoints), Layer.provide(FetchHttpClient.layer))),
      Layer.provide([endpoints, models]),
    ),
  )
  return Context.get(built, PacerReview.Service)
})

const CHAT_ID = SessionID.make("ses_review_chat")
const chat: PacerReview.Chat = {
  sessionID: CHAT_ID,
  agent: "build",
  project: "proj_1",
  headers: { "X-Pacer-Project": "proj_1" },
}
/** The main chats this service has: the asking one's, and another whose helper hands in. */
const mainOf = (sessionID: SessionID) =>
  Effect.succeed(
    {
      [CHAT_ID]: { sessionID: CHAT_ID, title: "Main" },
      ses_helper: { sessionID: SessionID.make("ses_floors"), title: "Floors" },
    }[sessionID as string],
  )
const TASK = "m08pfywx4es4"
const SHA = "a".repeat(64)

const wireReview = {
  task: { id: TASK, title: "Draw the counter", short: "Draw the counter", state: "review", parent: null },
  project: { id: "proj_1", name: "QuettaForge" },
  goal: { id: "g1", title: "Badges on every card" },
  rounds: [
    {
      round: 1,
      opened: 1_000,
      by: { person: "floris", role: "build", chat: "ses_lead", title: "Main" },
      comment: null,
      verdict: null,
      decided: null,
      stayed: null,
      items: [
        {
          n: 1,
          kind: "picture",
          name: "after.png",
          comment: "The counter, top right",
          verdict: "pass",
          judged: {
            answer: "pass",
            choice: null,
            by: { person: "floris", role: "lead", chat: "ses_lead", title: null },
          },
          file: { sha256: SHA, mime: "image/png", bytes: 10, width: 2400, height: 1600 },
          compare: { sha256: "b".repeat(64), mime: "text/markdown", bytes: 5, lines: 4 },
          compare_name: "sheet.md",
          compare_comment: "Readable from a metre",
          kept: null,
        },
        {
          n: 2,
          kind: "decision",
          name: "Which?",
          question: "Which?",
          options: ["A", "B"],
          choice: null,
          verdict: null,
        },
      ],
      notes: [
        {
          id: "n1",
          item: 1,
          pane: "item",
          text: "fine",
          at: 2,
          by: { person: "floris", role: "owner", chat: "dashboard" },
        },
        {
          id: "n2",
          item: 1,
          pane: "result",
          text: "bold",
          at: 3,
          x: 4,
          y: 5,
          w: 6,
          h: 7,
          points: null,
          by: { person: "floris", role: "lead", chat: "ses_lead", title: "Main" },
        },
        { id: "n3", item: 1, pane: "compare", text: "here", at: 4, line: 2, to: 3, quote: "x" },
        {
          id: "n4",
          item: 1,
          pane: "compare",
          text: "given in openforge",
          at: 5,
          x: 1,
          y: 1,
          w: 2,
          h: 2,
          by: { person: "floris", role: "owner", chat: "dashboard" },
          via: { client: "openforge", key: "floris-laptop" },
        },
      ],
    },
  ],
  summary: null,
}

describe("PacerReview", () => {
  it.live("asks which words are tasks in one read, keeps the answer, and asks again only for new words", () =>
    Effect.gen(function* () {
      const cpp = yield* serve(() =>
        Response.json({
          tasks: [{ id: TASK, title: "Review inside openforge", state: "active", parent: null, round: 2, waiting: 3 }],
        }),
      )
      const review = yield* setup(cpp.origin, true)
      const line = { id: TASK, title: "Review inside openforge", state: "active", round: 2, waiting: 3 }
      expect(yield* review.known(chat, [TASK, "zzzzzzzzzzzz", TASK])).toEqual({ items: [line] })
      expect(cpp.seen).toEqual([
        {
          method: "POST",
          path: "/pacer/v1/memory/proj_1/tasks/known",
          body: { ids: [TASK, "zzzzzzzzzzzz"] },
          session: PacerSessionID.make(CHAT_ID),
          chat: CHAT_ID,
        },
      ])
      // Both words are kept, the task and the word that is none.
      expect(yield* review.known(chat, ["zzzzzzzzzzzz", TASK])).toEqual({ items: [line] })
      expect(cpp.seen).toHaveLength(1)
      yield* review.known(chat, [TASK, "yyyyyyyyyyyy"])
      expect(cpp.seen.at(-1)?.body).toEqual({ ids: ["yyyyyyyyyyyy"] })
    }),
  )

  it.live("an item's earlier versions come with his answers, the time of each, his notes and marks, the best first", () =>
    Effect.gen(function* () {
      const [round] = wireReview.rounds
      const was = { ...round!, round: 2, verdict: "deny", decided: 9_000, comment: "Not yet" }
      const version = (title: string, own: boolean, more: object) => ({
        ...{ task: own ? TASK : "elsewhere", title, parent: null, own, score: 0.9 },
        round: { ...was, items: [{ ...round!.items[0], version: 2, verdict: "deny" }], ...more },
      })
      const cpp = yield* serve(() =>
        Response.json({
          ...{ task: TASK, round: 3, searched: 12 },
          items: [
            {
              ...{ n: 1, likely: true, rounds: [[2, 1]] },
              versions: [
                version("Draw the counter", true, {}),
                version("A first look", false, {
                  ...{ round: 1, notes: [] },
                  items: [{ ...round!.items[0], verdict: "pass", settled: 4_000 }],
                }),
                version("Open still", false, { verdict: null, decided: null, items: [{ ...round!.items[0], verdict: null }] }),
              ],
            },
          ],
        }),
      )
      const review = yield* setup(cpp.origin, true, false, false, true)
      const found = yield* review.earlier(chat, TASK, 3, 1)
      expect(cpp.seen.map((one) => [one.method, one.path, one.chat])).toEqual([
        ["GET", `/pacer/v1/memory/proj_1/tasks/${TASK}/review/earlier?round=3&item=1`, CHAT_ID],
      ])
      expect(found.likely).toBe(true)
      expect(found.versions.map((one) => [one.title, one.own, one.round.round, one.round.items[0]!.verdict])).toEqual([
        ["Draw the counter", true, 2, "deny"],
        ["A first look", false, 1, "pass"],
        ["Open still", false, 2, undefined],
      ])
      // By CPP's clock of its answer: his answer's own time, else its round's.
      const [first, second, third] = found.versions
      expect(first!.answered! - second!.answered!).toBe(5_000)
      expect(third).not.toHaveProperty("answered")
      expect(first!.round).toMatchObject({ verdict: "deny", comment: "Not yet", items: [{ version: 2, name: "after.png" }] })
      expect(first!.round.notes.map((note) => [note.id, note.by, note.text])).toContainEqual(["n1", undefined, "fine"])
      expect(first!.round.notes.find((note) => note.id === "n4")).toMatchObject({ x: 1, y: 1, w: 2, h: 2 })
    }),
  )

  it.live("a CPP that doesn't say it gives earlier versions is asked for none", () =>
    Effect.gen(function* () {
      const cpp = yield* serve(() => Response.json({}))
      const review = yield* setup(cpp.origin, true)
      const refused = yield* Effect.flip(review.earlier(chat, TASK, 3, 1))
      expect(refused._tag).toBe("PacerReview.Unavailable")
      expect(cpp.seen).toEqual([])
    }),
  )

  it.live("what CLIProxyPacer says on a round is its notice, apart from the comment; none from one without it", () =>
    Effect.gen(function* () {
      const [round] = wireReview.rounds
      const older = "Blind: a job has judged this round already. Give your verdict first."
      const rounds = [
        { ...round, notice: older, comment: "his own" },
        { ...round, round: 2, notice: null },
        { ...round, round: 3, notice: " " },
        // One before the field has the words in front of the comment, where they stay.
        { ...round, round: 4, comment: older },
      ]
      const cpp = yield* serve(() => Response.json({ ...wireReview, rounds }))
      const review = yield* setup(cpp.origin, true)
      const read = yield* review.read(chat, TASK)
      expect(read.rounds.map((one) => ({ notice: one.notice, comment: one.comment }))).toEqual([
        { notice: older, comment: "his own" },
        { notice: undefined, comment: undefined },
        { notice: undefined, comment: undefined },
        { notice: undefined, comment: older },
      ])
      expect(read.rounds.map((one) => "notice" in one)).toEqual([true, false, false, false])
    }),
  )

  // The workspace's task gncx2d9r4kfy: a pass counts for what was asked, so what was asked has to arrive as it is.
  it.live(
    "what to judge of an item arrives as asked; none from a CPP without it, nor from a scope not known here",
    () =>
      Effect.gen(function* () {
        const [round] = wireReview.rounds
        const [picture, decision] = round!.items
        const asked = [
          { to_judge: { scope: "everything" } },
          { to_judge: { scope: "part", text: "Only **the size**" } },
          { to_judge: { scope: "not_written" } },
          {},
          { to_judge: null },
          { to_judge: { scope: "a newer one" } },
        ]
        const items = [...asked.map((one, at) => ({ ...picture, ...one, n: at + 1 })), { ...decision, n: 7 }]
        const cpp = yield* serve(() => Response.json({ ...wireReview, rounds: [{ ...round, items }] }))
        const review = yield* setup(cpp.origin, true)
        const read = yield* review.read(chat, TASK)
        expect(read.rounds[0]!.items.map((one) => one.toJudge)).toEqual([
          { scope: "everything" },
          { scope: "part", text: "Only **the size**", rest: "not_judged" },
          { scope: "not_written" },
          undefined,
          undefined,
          undefined,
          undefined,
        ])
      }),
  )

  it.live("the rest of a part stands as an earlier version passed whole and what its reviewer says against it", () =>
    Effect.gen(function* () {
      const [round] = wireReview.rounds
      const [picture] = round!.items
      const to_judge = { scope: "part", text: "Only the size" }
      const whole_before = { version: 1, round: 1, task: TASK, file: null, by: { person: "floris" }, at: 1 }
      const said = (rest_unchanged?: boolean) => ({ judged: { ...picture!.judged!, rest_unchanged } })
      const items = [
        { ...said() },
        { ...said(true) },
        { whole_before, ...said() },
        { whole_before, judged: null },
        { whole_before, ...said(true) },
        { whole_before, ...said(false) },
      ].map((one, at) => ({ ...picture, to_judge, ...one, n: at + 1 }))
      const cpp = yield* serve(() => Response.json({ ...wireReview, rounds: [{ ...round, items }] }))
      const review = yield* setup(cpp.origin, true)
      const read = yield* review.read(chat, TASK)
      expect(read.rounds[0]!.items.map((one) => one.toJudge?.rest)).toEqual([
        "not_judged",
        "not_judged",
        "not_compared",
        "not_compared",
        "unchanged",
        "changed",
      ])
    }),
  )

  it.live("reads a task's review in openforge's own shape", () =>
    Effect.gen(function* () {
      const cpp = yield* serve(() => Response.json(wireReview))
      const review = yield* setup(cpp.origin, true)
      const read = yield* review.read(chat, TASK)
      expect(cpp.seen[0]?.path).toBe(`/pacer/v1/memory/proj_1/tasks/${TASK}/review`)
      expect(read.task).toEqual({ id: TASK, title: "Draw the counter", state: "review" })
      expect(read.project).toEqual({ id: "proj_1", name: "QuettaForge" })
      expect(read.goal).toEqual({ id: "g1", title: "Badges on every card" })
      expect(read.summary).toBeUndefined()
      expect(read.waiting).toBeUndefined()
      const round = read.rounds[0]!
      expect(round.by).toBe("Main")
      expect(round.items[0]).toEqual({
        n: 1,
        kind: "picture",
        name: "after.png",
        comment: "The counter, top right",
        verdict: "pass",
        judged: { answer: "pass", by: "floris as lead" },
        file: { sha256: SHA, mime: "image/png", width: 2400, height: 1600 },
        compare: { sha256: "b".repeat(64), mime: "text/markdown", lines: 4 },
        compareName: "sheet.md",
        compareComment: "Readable from a metre",
      })
      expect(round.items[1]).toEqual({
        n: 2,
        kind: "decision",
        name: "Which?",
        question: "Which?",
        options: ["A", "B"],
      })
      expect(round.notes).toEqual([
        { id: "n1", item: 1, pane: "item", text: "fine" },
        {
          id: "n2",
          item: 1,
          pane: "result",
          text: "bold",
          by: "Main",
          where: "box at 4,5 size 6×7",
          x: 4,
          y: 5,
          w: 6,
          h: 7,
        },
        {
          id: "n3",
          item: 1,
          pane: "compare",
          text: "here",
          where: "on the comparison, lines 2–3",
          line: 2,
          to: 3,
          quote: "x",
        },
        // The person's own, given in openforge: his, as any of his.
        {
          id: "n4",
          item: 1,
          pane: "compare",
          text: "given in openforge",
          where: "on the comparison, box at 1,1 size 2×2",
          x: 1,
          y: 1,
          w: 2,
          h: 2,
        },
      ])
    }),
  )

  // CPP ends a round without a verdict when its task ended, its lead took it back or another round has its items: one such
  // round made the whole review unreadable, so a word not known here must not either.
  it.live("reads a review with a round that closed without a verdict, or with one not known here", () =>
    Effect.gen(function* () {
      const [round] = wireReview.rounds
      const cpp = yield* serve(() =>
        Response.json({
          ...wireReview,
          rounds: [
            { ...round, verdict: "closed", decided: 2_000, closed: { why: "replaced", task: "t2", round: 1 } },
            { ...round, round: 2, verdict: "later" },
            { ...round, round: 3, verdict: "deny" },
          ],
        }),
      )
      const review = yield* setup(cpp.origin, true)
      const { rounds } = yield* review.read(chat, TASK)
      expect(rounds.map((one) => [one.round, one.verdict, one.closed, one.items.length])).toEqual([
        [1, undefined, { why: "replaced", task: "t2", round: 1 }, 2],
        [2, undefined, {}, 2],
        [3, "deny", undefined, 2],
      ])
    }),
  )

  // A top-level task's items may wait on its steps' rounds: CPP adds them as its stream, a part for each.
  it.live("reads which parts of a task wait for the person, with their items' numbers", () =>
    Effect.gen(function* () {
      const part = { title: "Pilots", state: "review", handed: false, notes: [], proposals: [] }
      const [{ items }] = wireReview.rounds as [(typeof wireReview.rounds)[number]]
      const cpp = yield* serve(() =>
        Response.json({
          ...wireReview,
          stream: {
            parts: [
              { ...part, task: "s1", step: true, round: 2, items },
              { ...part, task: TASK, title: "Draw the counter", step: false, round: 1, items: [items[1]] },
            ],
          },
        }),
      )
      const review = yield* setup(cpp.origin, true)
      expect((yield* review.read(chat, TASK)).waiting).toEqual([
        { task: "s1", title: "Pilots", round: 2, items: [1, 2] },
        { task: TASK, title: "Draw the counter", round: 1, items: [2] },
      ])
    }),
  )

  // CPP names one round for a replaced one, though its items may have gone on in several steps: each item says its own.
  it.live("names the item that waits in the place of each of a replaced round's, by CPP's own rule", () =>
    Effect.gen(function* () {
      const file = (letter: string) => ({ sha256: letter.repeat(64), mime: "image/png", width: 80, height: 60 })
      const picture = (n: number, name: string, sha: string, more = {}) => ({
        n,
        kind: "picture",
        name,
        file: file(sha),
        ...more,
      })
      const part = { state: "review", step: true, handed: false, notes: [], proposals: [] }
      const [round] = wireReview.rounds as [(typeof wireReview.rounds)[number]]
      const cpp = yield* serve(() =>
        Response.json({
          ...wireReview,
          rounds: [
            {
              ...round,
              verdict: "closed",
              closed: { why: "replaced", task: "s1", round: 1 },
              notes: [],
              items: [
                picture(1, "corner.png", "a"),
                picture(2, "inside.png", "b"),
                picture(3, "old-name.png", "c"),
                picture(4, "renamed.png", "d", { item: "it4" }),
                picture(5, "answered-since.png", "e"),
                { n: 6, kind: "decision", name: "inside.png", question: "Which?", options: ["A", "B"] },
              ],
            },
          ],
          stream: {
            parts: [
              {
                ...part,
                task: "s2",
                title: "Inside",
                round: 3,
                items: [picture(8, "inside.png", "f"), picture(9, "corner.png", "0")],
              },
              {
                ...part,
                task: "s1",
                title: "Corner",
                round: 1,
                items: [
                  picture(10, "corner.png", "1"),
                  picture(11, "new-name.png", "2", { compare: file("c") }),
                  picture(12, "other.png", "3", { item: "it4" }),
                ],
              },
            ],
          },
        }),
      )
      const review = yield* setup(cpp.origin, true)
      const corner = { task: "s1", title: "Corner", round: 1 }
      expect((yield* review.read(chat, TASK)).rounds[0]!.items.map((item) => item.newer)).toEqual([
        { ...corner, n: 10 },
        { task: "s2", title: "Inside", round: 3, n: 8 },
        { ...corner, n: 11 },
        { ...corner, n: 12 },
        undefined,
        undefined,
      ])
    }),
  )

  // The workspace's spec docs/specs/links-to-review-items.md; its evidence's CONTRACT.md has CPP's half.
  const AWAY = "np9qsz1eh6j2"
  const other = {
    task: { id: AWAY, title: "Draw the kerb", state: "review", parent: null },
    project: { id: "0f3a", name: "TheorySnap", identity: "p_away" },
    opens: 1,
    round: null,
    item: null,
  }
  /** A CPP with this chat's task and one of another project, whose first round its lead judges. */
  const two = (seen: Seen) => {
    const body = seen.body as { ids?: string[]; refs?: { task: string; round?: number }[] }
    if (seen.path === "/pacer/v1/memory/proj_1/tasks/known")
      return Response.json({
        tasks: body.ids!.flatMap((id) =>
          id === TASK ? [{ id, title: "Draw the counter", state: "review", parent: null, round: 1, waiting: 1 }] : [],
        ),
      })
    if (seen.path === "/pacer/v1/review/refs")
      return Response.json({
        refs: body.refs!.map((ref) => {
          if (ref.task === TASK)
            return {
              ...other,
              task: { ...other.task, id: TASK },
              project: { id: "77c1", name: "QuettaForge", identity: "proj_1" },
            }
          return ref.task === AWAY ? { ...other, round: ref.round ? { round: ref.round, state: "lead" } : null } : null
        }),
      })
    if (seen.path === `/pacer/v1/memory/p_away/tasks/${AWAY}/review`)
      return Response.json({ ...wireReview, task: { ...wireReview.task, id: AWAY }, project: other.project })
    if (seen.path === `/pacer/v1/memory/p_away/tasks/${AWAY}/review/items/1`) return Response.json({})
    if (seen.path.startsWith("/pacer/v1/memory/p_away/review/waiting")) return Response.json({ items: [] })
    if (seen.path === `/pacer/v1/memory/proj_1/tasks/${TASK}/review`) return Response.json(wireReview)
    if (seen.path === `/pacer/v1/memory/proj_1/tasks/${TASK}/review/items/1`) return Response.json({})
    return Response.json({ error: { type: "not_found", message: `no ${seen.path}` } }, { status: 404 })
  }

  it.live("says what references name, of any project, and the project only where it isn't the chat's own", () =>
    Effect.gen(function* () {
      const cpp = yield* serve(two)
      const review = yield* setup(cpp.origin, true, true)
      const own = { id: TASK, title: "Draw the counter", state: "review" }
      const away = { id: AWAY, title: "Draw the kerb", state: "review", project: { id: "p_away", name: "TheorySnap" } }
      expect(yield* review.refs(chat, [AWAY, TASK, "zzzzzzzzzzzz", AWAY])).toEqual({ items: [away, own] })
      const asked = cpp.seen.filter((one) => one.path === "/pacer/v1/review/refs")
      expect(asked.map((one) => one.body)).toEqual([{ refs: [{ task: AWAY }, { task: "zzzzzzzzzzzz" }] }])
      // The key alone decides, not the chat, which may have been moved to another project.
      expect(asked[0]).toMatchObject({ session: null, chat: null })
      yield* review.refs(chat, [AWAY, TASK, "zzzzzzzzzzzz"])
      expect(cpp.seen).toHaveLength(2)
    }),
  )

  it.live("reads and answers another project's review there, without the chat's headers", () =>
    Effect.gen(function* () {
      const cpp = yield* serve(two)
      const review = yield* setup(cpp.origin, true, true)
      const read = yield* review.read(chat, AWAY)
      expect(read.project.name).toBe("TheorySnap")
      expect(read.opens).toBe(1)
      expect(read.rounds.map((round) => round.lead)).toEqual([true])
      yield* review.mark(chat, AWAY, 1, { verdict: "pass" })
      // And lists what else waits there.
      yield* review.waiting(chat, mainOf, AWAY)
      const there = cpp.seen.filter((one) => one.path.startsWith("/pacer/v1/memory/p_away/"))
      expect(there.map((one) => [one.method, one.session, one.chat])).toEqual([
        ["GET", null, null],
        ["PUT", null, null],
        ["GET", null, null],
      ])
      // The chat's own go on as they did.
      yield* review.read(chat, TASK)
      yield* review.mark(chat, TASK, 1, { verdict: "pass" })
      const here = cpp.seen.filter((one) => one.path.startsWith(`/pacer/v1/memory/proj_1/tasks/${TASK}/`))
      expect(here.map((one) => [one.method, one.session, one.chat])).toEqual([
        ["GET", PacerSessionID.make(CHAT_ID), CHAT_ID],
        ["PUT", PacerSessionID.make(CHAT_ID), CHAT_ID],
      ])
    }),
  )

  it.live("a round its lead or its task closed is open to the person while CPP says it waits for him", () =>
    Effect.gen(function* () {
      const [round] = wireReview.rounds as [(typeof wireReview.rounds)[number]]
      const closed = (n: number, settled: number | null) => ({
        ...round,
        round: n,
        verdict: "closed",
        closed: { why: "task" },
        decided: 2_000,
        items: round.items.map((one) => ({ ...one, handed: 1_000, settled })),
      })
      const states: Record<number, string> = { 2: "closed", 3: "open" }
      const cpp = yield* serve((seen) => {
        const refs = (seen.body as { refs?: { task: string; round?: number }[] } | undefined)?.refs
        if (seen.path === "/pacer/v1/review/refs" && refs?.[0]?.task === TASK)
          return Response.json({
            refs: refs.map((ref) => ({
              ...other,
              opens: 3,
              round: ref.round ? { round: ref.round, state: states[ref.round] } : null,
            })),
          })
        if (seen.path.endsWith(`/tasks/${TASK}/review`))
          return Response.json({ ...wireReview, rounds: [closed(1, 1_500), closed(2, null), closed(3, null)] })
        return two(seen)
      })
      const review = yield* setup(cpp.origin, true, true)
      const { rounds } = yield* review.read(chat, TASK)
      expect(rounds.map((one) => one.closed)).toEqual([{ why: "task" }, { why: "task" }, undefined])
      expect(rounds[2]).not.toHaveProperty("decided")
      // One whose items are all settled is not asked after.
      expect(cpp.seen.at(-1)?.body).toEqual({
        refs: [{ task: TASK }, { task: TASK, round: 2 }, { task: TASK, round: 3 }],
      })
    }),
  )

  it.live(
    "from a CPP that can't say, a reference names the chat's own project's tasks alone, and nothing new is asked",
    () =>
      Effect.gen(function* () {
        const cpp = yield* serve(two)
        const review = yield* setup(cpp.origin, true)
        expect((yield* review.refs(chat, [AWAY, TASK])).items.map((one) => one.id)).toEqual([TASK])
        expect((yield* review.read(chat, TASK)).opens).toBeUndefined()
        expect(cpp.seen.map((one) => one.path)).toEqual([
          "/pacer/v1/memory/proj_1/tasks/known",
          `/pacer/v1/memory/proj_1/tasks/${TASK}/review`,
        ])
      }),
  )

  it.live(
    "while CPP can't say where a task is, the chat's own project's reviews open and take answers all the same",
    () =>
      Effect.gen(function* () {
        const busy = () => Response.json({ error: { type: "busy", message: "busy" } }, { status: 503 })
        const cpp = yield* serve((seen) =>
          seen.path.endsWith("/tasks/known") || seen.path === "/pacer/v1/review/refs" ? busy() : two(seen),
        )
        const review = yield* setup(cpp.origin, true, true)
        expect((yield* review.read(chat, TASK)).rounds).toHaveLength(1)
        expect(yield* review.mark(chat, TASK, 1, { verdict: "pass" })).toEqual({})
        expect(cpp.seen.at(-1)).toMatchObject({ method: "PUT", chat: CHAT_ID })
      }),
  )

  it.live("an item's number as people know it goes along where it isn't the one it is written by", () =>
    Effect.gen(function* () {
      const [round] = wireReview.rounds as [(typeof wireReview.rounds)[number]]
      const items = [
        { ...round.items[1], n: 1, place: 571 },
        { ...round.items[1], n: 2, place: 2 },
      ]
      const cpp = yield* serve(() => Response.json({ ...wireReview, rounds: [{ ...round, items }] }))
      const review = yield* setup(cpp.origin, true)
      expect((yield* review.read(chat, TASK)).rounds[0]!.items.map((item) => [item.n, item.place])).toEqual([
        [1, 571],
        [2, undefined],
      ])
    }),
  )

  it.live("sends the person's writes with the chat's headers, and gives CPP's refusal in its words", () =>
    Effect.gen(function* () {
      const cpp = yield* serve((seen) =>
        seen.path.endsWith("/verdict")
          ? Response.json({ error: { message: "verdict: item 2 has no answer" } }, { status: 409 })
          : Response.json({ item: 1, verdict: "deny", withdrawn: seen.path.endsWith("/comment") ? 2 : null }),
      )
      const review = yield* setup(cpp.origin, true)
      expect(yield* review.mark(chat, TASK, 1, { verdict: "deny" })).toEqual({})
      expect(yield* review.mark(chat, TASK, 2, { verdict: "pass", choice: 2 })).toEqual({})
      expect(yield* review.note(chat, TASK, "abcdefghjkmn", { item: 1, pane: "item", text: "too small" })).toEqual({})
      const outline = {
        x: 10,
        y: 20,
        w: 30,
        h: 40,
        points: [
          [10, 20],
          [40, 20],
          [25, 60],
        ] as const,
      }
      expect(yield* review.note(chat, TASK, "outline00001", { item: 1, pane: "result", text: "", ...outline })).toEqual(
        {},
      )
      expect(
        yield* review.note(chat, TASK, "lines0000001", { item: 3, pane: "text", text: "", line: 2, to: 4, quote: "a" }),
      ).toEqual({})
      expect(yield* review.unnote(chat, TASK, "abcdefghjkmn")).toEqual({})
      expect(yield* review.comment(chat, TASK, "ok")).toEqual({ withdrawn: 2 })
      const refused = yield* review.verdict(chat, TASK, { verdict: "pass", comment: "" }).pipe(Effect.flip)
      expect(refused).toEqual(new PacerReview.Refused({ reason: "Verdict: item 2 has no answer." }))
      const base = `/pacer/v1/memory/proj_1/tasks/${TASK}/review`
      expect(cpp.seen.map((seen) => [seen.method, seen.path, seen.body, seen.chat])).toEqual([
        ["PUT", `${base}/items/1`, { verdict: "deny" }, CHAT_ID],
        ["PUT", `${base}/items/2`, { verdict: "pass", choice: 2 }, CHAT_ID],
        ["PUT", `${base}/notes/abcdefghjkmn`, { item: 1, pane: "item", text: "too small" }, CHAT_ID],
        ["PUT", `${base}/notes/outline00001`, { item: 1, pane: "result", text: "", ...outline }, CHAT_ID],
        ["PUT", `${base}/notes/lines0000001`, { item: 3, pane: "text", text: "", line: 2, to: 4, quote: "a" }, CHAT_ID],
        ["DELETE", `${base}/notes/abcdefghjkmn`, {}, CHAT_ID],
        ["PUT", `${base}/comment`, { text: "ok" }, CHAT_ID],
        ["POST", `${base}/verdict`, { verdict: "pass", comment: "" }, CHAT_ID],
      ])
    }),
  )

  it.live("a write names the version he saw, and a refusal says whether another stands there or none", () =>
    Effect.gen(function* () {
      const cpp = yield* serve((seen) => {
        if (seen.method === "POST") return Response.json({ task: { id: TASK }, heard: [], reached: false })
        const version = seen.path.endsWith("/items/1") ? 2 : null
        const message = "Nothing was saved: item 1 is at version 2 now, and this is on version 1."
        return Response.json({ error: { type: "conflict", message }, stands: { item: 1, version } }, { status: 409 })
      })
      const review = yield* setup(cpp.origin, true)
      const reason = "Nothing was saved: item 1 is at version 2 now, and this is on version 1."
      expect(yield* review.mark(chat, TASK, 1, { verdict: "pass", version: 1 }).pipe(Effect.flip)).toEqual(
        new PacerReview.Refused({ reason, stands: "newer" }),
      )
      const note = { item: 1, pane: "item", text: "too small", version: 1 } as const
      expect(yield* review.note(chat, TASK, "abcdefghjkmn", note).pipe(Effect.flip)).toEqual(
        new PacerReview.Refused({ reason, stands: "left" }),
      )
      expect(yield* review.taskNote(chat, TASK, "On the door: too small")).toEqual({})
      const base = `/pacer/v1/memory/proj_1/tasks/${TASK}/review`
      expect(cpp.seen.map((seen) => [seen.method, seen.path, seen.body])).toEqual([
        ["PUT", `${base}/items/1`, { verdict: "pass", version: 1 }],
        ["PUT", `${base}/notes/abcdefghjkmn`, note],
        ["POST", `${base}/note`, { note: "On the door: too small" }],
      ])
    }),
  )

  it.live("lists what waits for the person by chat", () =>
    Effect.gen(function* () {
      const cpp = yield* serve(() =>
        Response.json({
          items: [
            {
              project: { id: "proj_1", name: "QuettaForge" },
              task: { id: TASK, title: "Draw", short: "Draw", parent: { id: "t0", title: "Badges" } },
              goal: { id: "g1", title: "Badges on every card" },
              round: 1,
              since: 5_000,
              newest: 9_000,
              by: null,
              items: 4,
              kinds: { picture: 1, decision: 3, text: 0 },
              first: null,
              notes: 0,
              marked: 0,
              waiting: 2,
            },
          ],
        }),
      )
      const review = yield* setup(cpp.origin, true)
      const waiting = yield* review.waiting(chat, mainOf)
      expect(cpp.seen[0]?.path).toBe("/pacer/v1/memory/proj_1/review/waiting?include=unattached")
      expect(cpp.seen[0]?.session).toBe(PacerSessionID.make(CHAT_ID))
      expect(waiting.items).toHaveLength(1)
      expect(waiting.items[0]?.task).toEqual({ id: TASK, title: "Draw", parent: { id: "t0", title: "Badges" } })
      expect(waiting.items[0]?.waiting).toBe(2)
      expect(waiting.items[0]?.questions).toBe(3)
      expect(waiting.items[0]!.newest! - waiting.items[0]!.since).toBe(4_000)
      expect(waiting.items[0]).toMatchObject({
        project: { id: "proj_1", name: "QuettaForge" },
        goal: { id: "g1", title: "Badges on every card" },
      })
    }),
  )

  it.live("lists what waits in all his projects by the key alone; none for a key that may not read it", () =>
    Effect.gen(function* () {
      const entry = { task: { id: TASK, title: "Draw" }, items: 2, waiting: 1, since: 5_000 }
      let refused = false
      const cpp = yield* serve(() =>
        refused
          ? Response.json({ error: { type: "not_allowed", message: "notify.attention is off" } }, { status: 403 })
          : Response.json({
              items: [
                { ...entry, project: { id: "77c1", name: "Harbour" }, part: "passed" },
                { ...entry, project: { id: "77c2", name: null } },
              ],
              in_two: true,
            }),
      )
      const review = yield* setup(cpp.origin, true)
      const { items } = yield* review.everywhere()
      expect(items.map(({ since: _, ...one }) => one)).toEqual([
        { project: { id: "77c1", name: "Harbour" }, task: entry.task, part: "passed" },
        { project: { id: "77c2" }, task: entry.task },
      ])
      expect(cpp.seen[0]).toMatchObject({ path: "/pacer/v1/reviews", session: null })
      refused = true
      expect(yield* review.everywhere()).toEqual({ items: [] })
    }),
  )

  it.live("while his reviews are held: how many, one of them as he left it, and its end taken back", () =>
    Effect.gen(function* () {
      const held = { at: 9_000, verdict: "deny", why: "A newer round came after you answered." }
      const cpp = yield* serve((seen) => {
        if (seen.path.includes("/review/waiting")) return Response.json({ items: [], held: { on: true, count: 2 } })
        if (seen.method === "POST") return Response.json({ round: 1, state: "review", moved: true, held: true })
        const items = wireReview.rounds[0]!.items
        return Response.json({
          ...wireReview,
          rounds: wireReview.rounds.map((round) => ({ ...round, held })),
          stream: { parts: [{ task: "s1", title: "Its step", round: 1, items, held: { at: 9_000, verdict: "pass" } }] },
        })
      })
      const review = yield* setup(cpp.origin, true)
      expect((yield* review.waiting(chat, mainOf)).held).toEqual({ on: true, count: 2 })
      const read = yield* review.read(chat, TASK, true)
      expect(read.rounds[0]!.held).toMatchObject({ verdict: "deny", why: held.why })
      expect(read.waiting![0]!.held).toMatchObject({ verdict: "pass" })
      expect(read.waiting![0]!.held).not.toHaveProperty("why")
      expect(yield* review.verdict(chat, TASK, { verdict: "deny" })).toEqual({
        round: 1,
        state: "review",
        moved: true,
        held: true,
      })
      yield* review.undo(chat, TASK, { held: true })
      const base = `/pacer/v1/memory/proj_1/tasks/${TASK}/review`
      expect(cpp.seen.slice(1).map((seen) => [seen.method, seen.path, seen.body])).toEqual([
        ["GET", `${base}?held=1`, undefined],
        ["POST", `${base}/verdict`, { verdict: "deny" }],
        ["POST", `${base}/undo`, { held: true }],
      ])
    }),
  )

  it.live("from a CPP that holds none nothing says so", () =>
    Effect.gen(function* () {
      const cpp = yield* serve((seen) =>
        Response.json(seen.path.includes("/review/waiting") ? { items: [] } : wireReview),
      )
      const review = yield* setup(cpp.origin, true)
      expect(yield* review.waiting(chat, mainOf)).toEqual({ items: [] })
      expect((yield* review.read(chat, TASK)).rounds[0]).not.toHaveProperty("held")
      expect(cpp.seen.at(-1)!.path).toBe(`/pacer/v1/memory/proj_1/tasks/${TASK}/review`)
    }),
  )

  it.live("lists what waits by the whole project, with the questions he hasn't answered, where CPP keeps those", () =>
    Effect.gen(function* () {
      const entry = { task: { id: TASK, title: "Draw" }, round: 1, since: 5_000, items: 3, waiting: 1 }
      const by = (chat: string | null) => ({ person: "floris", role: "build", chat })
      const cpp = yield* serve(() =>
        Response.json({
          items: [
            { ...entry, by: by("ses_helper"), kinds: { picture: 1, decision: 2, text: 0 }, questions: 0 },
            { ...entry, by: by(CHAT_ID) },
            // Of a chat this service doesn't have, the person's own, and one that says none.
            { ...entry, by: by("ses_gone") },
            { ...entry, by: by("dashboard") },
            { ...entry, by: null },
          ],
        }),
      )
      const review = yield* setup(cpp.origin, true, false, true)
      const { items } = yield* review.waiting(chat, mainOf)
      expect(items[0]?.questions).toBe(0)
      // The main chat of the helper that handed it in; none for this chat's own.
      const floors = { sessionID: SessionID.make("ses_floors"), title: "Floors" }
      expect(items.map((item) => item.chat)).toEqual([floors, undefined, undefined, undefined, undefined])
      // One that keeps none is asked for the chat's own, as before.
      yield* (yield* setup(cpp.origin, true)).waiting(chat, mainOf)
      const path = "/pacer/v1/memory/proj_1/review/waiting?include=unattached"
      expect(cpp.seen.map((seen) => seen.path)).toEqual([`${path}&chats=all`, path])
    }),
  )

  // CPP folds the waiting items of a task's steps into one entry of the task, which has no round of its own then.
  it.live("reads the list with an entry whose items are its steps', which has no round", () =>
    Effect.gen(function* () {
      const entry = { since: 5_000, items: 4, waiting: 4 }
      const cpp = yield* serve(() =>
        Response.json({
          items: [
            { ...entry, task: { id: TASK, title: "Draw" }, round: null, steps: 2 },
            { ...entry, task: { id: "t1", title: "Count" }, round: 3, steps: 0 },
          ],
        }),
      )
      const review = yield* setup(cpp.origin, true)
      const { items } = yield* review.waiting(chat, mainOf)
      expect(items.map((item) => [item.task.id, item.round, item.waiting])).toEqual([
        [TASK, undefined, 4],
        ["t1", 3, 4],
      ])
    }),
  )

  it.live("reads which step alone waits, how many do, and one with nothing attached", () =>
    Effect.gen(function* () {
      const entry = { since: 5_000, items: 2, waiting: 2, round: null }
      const step = { id: "s1", title: "Front cap" }
      const cpp = yield* serve(() =>
        Response.json({
          items: [
            { ...entry, task: { id: TASK, title: "Caps" }, steps: 1, step },
            { ...entry, task: { id: "t1", title: "Signs" }, steps: 2 },
            {
              ...entry,
              task: { id: "s2", title: "Labels", parent: { id: "t2", title: "Tools" } },
              steps: 0,
              items: 0,
              waiting: 0,
            },
          ],
        }),
      )
      const review = yield* setup(cpp.origin, true)
      const { items } = yield* review.waiting(chat, mainOf)
      expect(items.map((item) => [item.task.id, item.steps, item.step, item.waiting])).toEqual([
        [TASK, 1, step, 2],
        ["t1", 2, undefined, 2],
        ["s2", undefined, undefined, 0],
      ])
    }),
  )

  it.live("a task in review with nothing attached has what its agents wrote, newest first", () =>
    Effect.gen(function* () {
      const lead = { person: "Main", role: "build", chat: "ses_lead" }
      const owner = { person: "floris", role: "owner", chat: "dashboard" }
      const bare = {
        ...wireReview,
        task: {
          id: TASK,
          title: "Labels for pictures",
          state: "review",
          parent: null,
          description: "Draw a label on every picture.",
          changes: [
            { state: "active", note: null, by: lead, at: 1_000 },
            { state: "blocked", note: "Waits for the font.", by: owner, at: 2_000 },
            { state: "review", note: "A label can be drawn.", by: lead, at: 3_000 },
          ],
        },
      }
      const [open] = wireReview.rounds
      const decided = { ...open, verdict: "pass", decided: 2_500 }
      const read = (wire: unknown) =>
        Effect.gen(function* () {
          const cpp = yield* serve(() => Response.json(wire))
          const review = yield* setup(cpp.origin, true)
          const { unattached } = yield* review.read(chat, TASK)
          // Its times are this clock's, by the date of the answer.
          return unattached && { ...unattached, notes: unattached.notes.map(({ at: _, ...note }) => note) }
        })
      const written = {
        description: "Draw a label on every picture.",
        notes: [{ text: "A label can be drawn.", by: "Main as build" }, { text: "Waits for the font." }],
      }
      expect(yield* read({ ...bare, rounds: [] })).toEqual(written)
      // Sent back to review after a round he judged, or with a comment of his on it so far.
      expect(yield* read({ ...bare, rounds: [decided] })).toEqual(written)
      expect(yield* read({ ...bare, rounds: [{ ...open, items: [], notes: [] }] })).toEqual(written)
      // With something to look at, out of review, or its round replaced: not that.
      expect(yield* read({ ...bare, rounds: [open] })).toBeUndefined()
      expect(
        yield* read({ ...bare, rounds: [{ ...decided, items: [{ ...open!.items[0], handed: 2_000 }] }] }),
      ).toBeUndefined()
      expect(yield* read({ ...bare, task: { ...bare.task, state: "done" }, rounds: [] })).toBeUndefined()
      const replaced = { ...open, verdict: "closed", closed: { why: "replaced", task: "t1", round: 1 } }
      expect(yield* read({ ...bare, rounds: [replaced] })).toBeUndefined()
    }),
  )

  it.live("a verdict says which round it ended", () =>
    Effect.gen(function* () {
      const cpp = yield* serve(() => Response.json({ round: 4, verdict: "pass", state: "done", moved: true }))
      const review = yield* setup(cpp.origin, true)
      expect(yield* review.verdict(chat, TASK, { verdict: "pass" })).toEqual({ round: 4, state: "done", moved: true })
    }),
  )

  it.live("reads a file once, its copy apart, and keeps it", () =>
    Effect.gen(function* () {
      const cpp = yield* serve(
        () => new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } }),
      )
      const review = yield* setup(cpp.origin, true)
      expect(yield* review.file(SHA, 2560)).toEqual({ bytes: new Uint8Array([1, 2, 3]), mime: "image/png" })
      yield* review.file(SHA, 2560)
      yield* review.file(SHA)
      expect(cpp.seen.map((seen) => seen.path)).toEqual([`/pacer/v1/files/${SHA}?copy=2560`, `/pacer/v1/files/${SHA}`])
    }),
  )

  it.live("without memory.person_review it asks CPP nothing", () =>
    Effect.gen(function* () {
      const cpp = yield* serve(() => Response.json(wireReview))
      const review = yield* setup(cpp.origin, false)
      expect(yield* review.offered()).toBe(false)
      expect(yield* review.known(chat, [TASK])).toEqual({ items: [] })
      expect((yield* review.read(chat, TASK).pipe(Effect.flip))._tag).toBe("PacerReview.Unavailable")
      expect((yield* review.waiting(chat, mainOf).pipe(Effect.flip))._tag).toBe("PacerReview.Unavailable")
      expect((yield* review.mark(chat, TASK, 1, { verdict: "pass" }).pipe(Effect.flip))._tag).toBe(
        "PacerReview.Unavailable",
      )
      expect(cpp.seen).toEqual([])
    }),
  )
})

test("a video's and a sound's item say their length, a note on one its moment, and its spot is on no other frame", () => {
  const file = (clip: { kind: string; ms: number }, size: { width?: number; height?: number } = {}) => ({
    sha256: SHA,
    mime: "video/mp4",
    ...size,
    clip,
  })
  const read = PacerReview.reviewOf({
    task: { id: TASK, title: "Clips", state: "review" },
    project: { id: "proj_1", name: "One" },
    rounds: [
      {
        round: 1,
        opened: 0,
        items: [
          {
            n: 1,
            kind: "picture",
            name: "walk.mp4",
            file: file({ kind: "video", ms: 5240 }, { width: 1920, height: 1080 }),
            compare: file({ kind: "sound", ms: 80_000 }),
          },
        ],
        notes: [
          { id: "a", item: 1, pane: "result", text: "too fast", at_ms: 2460, frame: 61, x: 10, y: 20, w: 30, h: 40 },
          { id: "b", item: 1, pane: "compare", text: "a click", at_ms: 61_000 },
        ],
      },
    ],
  })
  expect(read.rounds[0]!.items[0]).toMatchObject({
    file: { width: 1920, height: 1080, clip: { kind: "video", ms: 5240 } },
    compare: { width: 320, height: 180, clip: { kind: "sound", ms: 80_000 } },
  })
  expect(read.rounds[0]!.notes).toEqual([
    { id: "a", item: 1, pane: "result", text: "too fast", where: "at 0:02.46 (frame 61), box at 10,20 size 30×40" },
    { id: "b", item: 1, pane: "compare", text: "a click", where: "on the comparison, at 1:01.00" },
  ])
})
