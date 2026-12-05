import { expect, test } from "bun:test"
import { CliRenderEvents, Renderable, TextAttributes } from "@opentui/core"
import type { SessionInfo } from "@opencode/client"
import { createAppFixture } from "./fixture/app"
import { recordFrames, type RecordedFrame } from "./fixture/frames"
import { directory, json } from "./fixture/tui-client"
import { shows, until, words } from "./fixture/wait"

// Benchmark (task 6aghfbm2zdq2, Planner tree lag; workspace spec nested-agents, section 3). Backspace in a subagent's
// list goes up to its parent's list with the chat it came from selected, and Enter goes down into the selected chat.
// Either remounts the session route, which on the owner's Planner (26 leads, 258 chats below it) took 63-155 ms to the
// first frame after the key. The frame after the key now shows the list the key goes to, and the chat it opens fills in
// on the frames after. The benchmark counts the renderables that first frame built: a remount builds the whole chat
// (its transcript, frame, composer and list), the list alone only its rows.
const LEADS = 26
const WORKERS = 9
const MESSAGES = 30
// The list's own rows, four renderables each (the row, its title's box and text, its status), and room for its hints;
// a remount builds the whole chat besides.
const BUDGET = LEADS * 4 + 20
// The app's first draw of the tree: on a loaded machine it took more than 5 s.
const FIRST_DRAW = 15_000

const session = (id: string, extra: Partial<SessionInfo> = {}): SessionInfo => ({
  id,
  projectID: "proj_test",
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 1, updated: 2 },
  ...extra,
})
const pad = (index: number) => String(index).padStart(2, "0")
const PLANNER = session("ses_planner", { title: "Plan the town", agent: "planner" })
const LEAD_SESSIONS = Array.from({ length: LEADS }, (_, lead) =>
  session(`ses_lead_${pad(lead)}`, { title: `Stage ${pad(lead)}`, parentID: PLANNER.id, agent: "lead" }),
)
const WORKER_SESSIONS = LEAD_SESSIONS.flatMap((lead, index) =>
  Array.from({ length: WORKERS }, (_, worker) =>
    session(`${lead.id}_w${worker}`, {
      title: `Part ${pad(index)}.${worker}`,
      parentID: lead.id,
      agent: "worker",
    }),
  ),
)
const SESSIONS = [PLANNER, ...LEAD_SESSIONS, ...WORKER_SESSIONS]

/** A chat's transcript: turns of a user line, which says whose chat it is, and an answer with a command it ran. */
const messages = (sessionID: string) =>
  Array.from({ length: MESSAGES }, (_, index) =>
    index % 2 === 0
      ? {
          id: `msg_${sessionID}_${pad(index)}`,
          type: "user",
          text: `Said in ${sessionID} ${index}`,
          time: { created: index },
        }
      : {
          id: `msg_${sessionID}_${pad(index)}`,
          type: "assistant",
          agent: "build",
          model: { providerID: "fixture", id: "fixture" },
          finish: "stop",
          time: { created: index, completed: index },
          content: [
            { type: "text", text: `Answer ${index} in ${sessionID}: the cards wait on the stage.` },
            {
              type: "tool",
              id: `call_${sessionID}_${pad(index)}`,
              name: "bash",
              time: { created: index, completed: index },
              state: {
                status: "completed",
                input: { command: `render card ${index}`, description: `Render card ${index}` },
                content: [{ type: "text", text: `card ${index} rendered` }],
                metadata: {},
              },
            },
          ],
        },
  ).toReversed()

/**
 * The app on the Planner's chat. `idle` names a lead whose workers are idle, so the app does not load them at start,
 * and whose list of children the fixture answers only once `listed` resolves, telling `asked` when it is asked.
 */
async function planner(slow?: { idle: string; listed: Promise<void>; asked: () => void }) {
  const setup = await createAppFixture({
    width: 120,
    height: 40,
    config: { animations: false, tabs: { mode: "off" }, session: { sidebar: "hide", markdown: "source" } },
    args: { sessionID: PLANNER.id },
    fetch: (url) => {
      const id = url.pathname.match(/^\/api\/session\/(ses_\w+)$/)?.[1]
      if (id) return json({ data: SESSIONS.find((item) => item.id === id) })
      const said = url.pathname.match(/^\/api\/session\/(ses_\w+)\/message$/)?.[1]
      if (said) return json({ data: messages(said), cursor: {} })
      if (/^\/api\/session\/ses_\w+\/(inbox|permission|form)$/.test(url.pathname)) return json({ data: [], cursor: {} })
      if (url.pathname === "/api/session/active")
        return json({
          data: Object.fromEntries(
            [...LEAD_SESSIONS, ...WORKER_SESSIONS]
              .filter((item) => item.parentID !== slow?.idle)
              .map((item) => [item.id, { type: "running" }]),
          ),
        })
      if (url.pathname === "/api/session" && url.searchParams.has("parentID")) {
        const parentID = url.searchParams.get("parentID")
        const children = json({ data: SESSIONS.filter((item) => item.parentID === parentID), cursor: {} })
        if (!slow || parentID !== slow.idle) return children
        slow.asked()
        return slow.listed.then(() => children)
      }
      return undefined
    },
  })
  await setup.ready
  return setup
}

type Setup = Awaited<ReturnType<typeof planner>>
type Frame = { words: string; rows: { text: string; selected: boolean }[]; selected?: string; built: number }

/**
 * The frames the app draws from now on (`recordFrames`), each as its words, the list's rows on screen as "Agent: title"
 * (without their status) with the selected one, which the list draws bold, and how many renderables the app had built
 * since `mark` was set when it drew the frame.
 */
function frames(setup: Setup) {
  const recorder = recordFrames(setup)
  const state = { mark: Math.max(...Renderable.renderablesByNumber.keys()) }
  const built = new Map<number, number>()
  setup.renderer.on(CliRenderEvents.FRAME, (event: { frameId: number }) =>
    built.set(event.frameId, [...Renderable.renderablesByNumber.keys()].filter((num) => num > state.mark).length),
  )
  const read = (frame: RecordedFrame): Frame => {
    const rows = frame.lines
      .map((line) => ({
        text: line.spans
          .map((span) => span.text)
          .join("")
          .replace(/[┃│]/g, " ")
          .trim()
          .split(/\s{2,}/)[0]!,
        selected: line.spans.some((span) => span.attributes & TextAttributes.BOLD),
      }))
      .filter((row) => /^(Lead|Worker): /.test(row.text))
    return {
      words: frame.text.replace(/[┃│]/g, " ").replace(/\s+/g, " "),
      rows,
      selected: rows.find((row) => row.selected)?.text,
      built: built.get(frame.id) ?? 0,
    }
  }
  const last = () => {
    const frame = recorder.frames.at(-1)
    return frame && read(frame)
  }
  /** Waits for up to `count` frames more; a renderer with nothing left to draw draws none, so at most 300 ms. */
  const settle = async (count: number) => {
    const settled = recorder.frames.length + count
    const deadline = Date.now() + 300
    while (recorder.frames.length < settled && Date.now() < deadline) await Bun.sleep(10)
  }
  /**
   * Waits until the last frame drawn is read and the screen's words have not changed for 100 ms, so the frames after a
   * key are its own. The running agents' titles shimmer, so frames keep coming.
   */
  const quiet = async () => {
    const deadline = Date.now() + 5_000
    const shown = { words: undefined as string | undefined, at: Date.now() }
    while (true) {
      const words = last()?.words
      if (words !== shown.words) Object.assign(shown, { words, at: Date.now() })
      else if (recorder.frames.at(-1)?.id === setup.renderer.frameId && Date.now() - shown.at >= 100) return
      if (Date.now() > deadline) throw new Error(`the screen kept changing:\n${setup.captureCharFrame()}`)
      await Bun.sleep(5)
    }
  }
  return {
    last,
    /** ↓ in the list, once the frame shows the selection moved. */
    async down() {
      const from = last()?.selected
      setup.mockInput.pressArrow("down")
      await until(() => last()?.selected !== from, 5_000, `the selection to move from ${from}`)
    },
    since: (index: number) => recorder.frames.slice(index).map(read),
    count: () => recorder.frames.length,
    /** Frames drawn that could not be read before the next was drawn. */
    missed: () => recorder.missed,
    settle,
    quiet,
    /**
     * Presses a key and waits for a frame `done` accepts, then for up to three frames more. Returns the frames drawn
     * after the key from the first that differs from the one before it.
     */
    async move(press: () => void, done: (frame: Frame) => boolean) {
      await quiet()
      const before = recorder.frames.length
      const missed = recorder.missed
      const shown = last()?.words
      state.mark = Math.max(...Renderable.renderablesByNumber.keys())
      press()
      await until(() => recorder.frames.slice(before).some((frame) => done(read(frame))), 5_000, "a frame done accepts")
      await settle(3)
      // A frame drawn before the one after it could be read is missed: the first frame seen may not be the first drawn.
      if (recorder.missed !== missed) throw new Error(`${recorder.missed - missed} frames after the key were not read`)
      const after = recorder.frames.slice(before).map(read)
      const first = after.findIndex((frame) => frame.words !== shown)
      if (first === -1) throw new Error(`no frame changed after the key:\n${setup.captureCharFrame()}`)
      return after.slice(first)
    },
  }
}

/**
 * When a key reaches the app: between two frames, or while a frame is being prepared, after the renderer numbered it and
 * before its layout (a frame callback runs then). Either way, the frame after the key shows the list it goes to with
 * its selection in view.
 */
const timings = {
  "between frames": (_: Setup, press: () => void) => press(),
  "while a frame is prepared": (setup: Setup, press: () => void) => {
    const pressing = async () => {
      setup.renderer.removeFrameCallback(pressing)
      press()
    }
    setup.renderer.setFrameCallback(pressing)
    setup.renderer.requestRender()
  },
}

for (const [timing, at] of Object.entries(timings))
  test(`Backspace and Enter in a ${LEADS + LEADS * WORKERS}-chat tree show the list they go to in the first frame, keys pressed ${timing}`, async () => {
    await using setup = await planner()
    const screen = frames(setup)
    await shows(setup, (frame) => frame.includes(`Said in ${PLANNER.id} 28`), FIRST_DRAW)
    setup.mockInput.pressArrow("down")
    await until(() => screen.last()?.selected?.startsWith("Lead: Stage") === true, 5_000, "the Planner's list")
    // A lead below the list's first five rows, so the list scrolls to show it.
    for (const _ of Array.from({ length: 8 })) await screen.down()
    const lead = LEAD_SESSIONS.find((item) => `Lead: ${item.title}` === screen.last()?.selected)!
    expect(lead).toBeDefined()

    // Enter: the lead's list, its first worker selected, while its chat fills in.
    const down = await screen.move(
      () => at(setup, () => setup.mockInput.pressEnter()),
      (frame) => frame.words.includes(`Said in ${lead.id} 28`),
    )
    expect(down[0]!.rows.length).toBeGreaterThan(0)
    expect(down[0]!.rows.every((row) => row.text.startsWith(`Worker: Part ${lead.id.slice(-2)}.`))).toBe(true)
    expect(down[0]!.selected).toBe(down[0]!.rows[0]!.text)
    expect(down[0]!.built).toBeLessThanOrEqual(BUDGET)
    // The list stays as it was first drawn, rows and selection, while the chat fills in.
    expect(down.map((frame) => frame.rows)).toEqual(down.map(() => down[0]!.rows))

    // A worker has no subagents: going up from its empty list selects it in the lead's.
    setup.mockInput.pressArrow("down")
    await until(() => screen.last()?.selected === down[0]!.rows[1]!.text, 5_000, "the second worker selected")
    const worker = WORKER_SESSIONS.find((item) => `Worker: ${item.title}` === screen.last()?.selected)!
    setup.mockInput.pressEnter()
    await shows(setup, (frame) => frame.includes(`Said in ${worker.id} 28`) && frame.includes("No subagents"))
    const back = await screen.move(
      () => at(setup, () => setup.mockInput.pressBackspace()),
      (frame) => frame.words.includes(`Said in ${lead.id} 28`),
    )
    expect(back[0]!.selected).toBe(`Worker: ${worker.title}`)
    expect(back[0]!.built).toBeLessThanOrEqual(BUDGET)
    expect(back.map((frame) => frame.rows)).toEqual(back.map(() => back[0]!.rows))

    // Backspace: the Planner's list with the lead selected, while the Planner's chat fills in.
    const up = await screen.move(
      () => at(setup, () => setup.mockInput.pressBackspace()),
      (frame) => frame.words.includes(`Said in ${PLANNER.id} 28`),
    )
    expect(up[0]!.rows.every((row) => row.text.startsWith("Lead: Stage "))).toBe(true)
    expect(up[0]!.selected).toBe(`Lead: ${lead.title}`)
    expect(up[0]!.built).toBeLessThanOrEqual(BUDGET)
    expect(up.map((frame) => frame.rows)).toEqual(up.map(() => up[0]!.rows))

    // The lead is selected in the Planner's own list: Enter goes back into it.
    setup.mockInput.pressEnter()
    await shows(setup, (frame) => frame.includes(`Said in ${lead.id} 28`))
  })

test("Enter on a chat whose subagents were never loaded lists them once they are, never as none", async () => {
  const lead = LEAD_SESSIONS[3]!
  const listed = Promise.withResolvers<void>()
  const asked = Promise.withResolvers<void>()
  await using setup = await planner({ idle: lead.id, listed: listed.promise, asked: asked.resolve })
  // Disposed first: a held answer would keep the fixture's server from stopping.
  await using _ = { [Symbol.asyncDispose]: async () => listed.resolve() }
  const screen = frames(setup)
  await shows(setup, (frame) => frame.includes(`Said in ${PLANNER.id} 28`), FIRST_DRAW)
  setup.mockInput.pressArrow("down")
  await until(() => screen.last()?.selected?.startsWith("Lead: Stage") === true, 5_000, "the Planner's list")
  while (screen.last()?.selected !== `Lead: ${lead.title}`) await screen.down()

  await screen.quiet()
  const from = screen.count()
  const missed = screen.missed()
  setup.mockInput.pressEnter()
  await asked.promise
  await screen.settle(3)
  // While its children load, the list still shows the Planner's and the chat stays.
  expect(screen.since(from).some((frame) => frame.words.includes("No subagents"))).toBe(false)
  expect(words(setup)).toContain(`Said in ${PLANNER.id} 28`)

  listed.resolve()
  // Its workers are idle: the active list says so, never that it has none.
  await shows(setup, (frame) => frame.includes(`Said in ${lead.id} 28`) && frame.includes("No active subagents"))
  await screen.settle(3)
  expect(screen.since(from).some((frame) => frame.words.includes("No subagents"))).toBe(false)
  expect(screen.since(from).find((frame) => frame.words.includes("No active subagents"))?.words).toContain(
    `Said in ${PLANNER.id} 28`,
  )
  // Every frame was read, so none showed "No subagents" unseen.
  expect(screen.missed()).toBe(missed)
})
