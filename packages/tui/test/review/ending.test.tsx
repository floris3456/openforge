/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import type { PacerReview, PacerReviewWaiting } from "@opencode/client"
import { openReview } from "../../src/review/open"
import { ReviewKeys } from "../../src/review/sidebar"
import { Composer } from "../../src/routes/session/composer"
import { useToast, type ToastContext } from "../../src/ui/toast"
import { until } from "../fixture/wait"
import { CHAT, NOW, pacerFake, renderPacer, status } from "../pacer/fixture"
import { heldFake } from "../pacer/held"

// The owner, 2 Jan 2027: "when I review something, it sometimes hangs again after having reviewed it rather than sending
// you somewhere else useful" (workspace task k3az8f5vxj6k): an end leads on at once, by every way a review ends, and its
// save goes on behind him. Which one is next is onward.test.ts's.

const HOUR = 3_600_000
const SHOP = { id: "shop", name: "Shop" }
const YARD = { id: "yard", name: "Yard" }
type Entry = PacerReviewWaiting["items"][number]
type Made = Awaited<ReturnType<typeof screen>>

const entry = (title: string, age: number, more: Partial<Entry> = {}): Entry => ({
  ...{
    task: { id: title.toLowerCase(), title },
    project: SHOP,
    since: NOW - age * HOUR,
    round: 1,
    items: 2,
    waiting: 2,
  },
  ...more,
})
const read = (title: string, project: PacerReview["project"]): PacerReview => ({
  ...{ task: { id: title.toLowerCase(), title, state: "review" }, project },
  rounds: [
    {
      ...{ round: 1, opened: NOW - HOUR, by: "a lead", notes: [] },
      items: [1, 2].map((n) => ({
        n,
        kind: "decision",
        name: `${title} ${n}`,
        question: `${title} ${n}?`,
        options: ["Yes", "No"],
      })),
    },
  ],
})

async function screen(waiting: Entry[], input: { everywhere?: Entry[]; near?: Entry[]; holds?: boolean } = {}) {
  const fake = pacerFake()
  fake.status = status("on")
  fake.features = { ...fake.features, review: true }
  fake.review.waiting[CHAT] = waiting.toReversed()
  const ended = new Set<string>()
  fake.review.everywhere = [...waiting, ...(input.everywhere ?? [])].map(({ project, task, since }) => ({
    project: project!,
    task,
    since,
  }))
  // Once one of the yard shows, its whole list says which is of its goal.
  Object.defineProperty(fake.review.near, "gate", { get: () => input.near?.filter((one) => !ended.has(one.task.id)) })
  for (const one of [...waiting, ...(input.everywhere ?? []), ...(input.near ?? [])])
    fake.review.reviews[one.task.id] = read(one.task.title, one.project!)
  const held = heldFake(fake.review, CHAT, () => NOW)
  // What the server takes is in the next read.
  let refuse: typeof fake.review.refusal = () => undefined
  Object.defineProperty(fake.review, "refusal", {
    set: (value) => (refuse = value),
    get: () => (call: Parameters<typeof refuse>[0]) => {
      const refusal = refuse(call)
      const [, task, n] = /review\/task\/(\w+)\/items\/(\d)$/.exec(call.path) ?? []
      if (!refusal && call.path.endsWith("/verdict")) ended.add(call.path.split("/").at(-2)!)
      if (!refusal && task) held.answer(task, Number(n), (call.body as { verdict: "pass" | "deny" | null }).verdict)
      return refusal
    },
  })
  if (input.holds) fake.review.held = held
  let toast!: ToastContext
  function Toasts() {
    toast = useToast()
    return null
  }
  const setup = await renderPacer({
    ...{ fake, width: 127, height: 48 },
    content: () => (
      <>
        <Toasts />
        <ReviewKeys />
        <box height={48} justifyContent="flex-end">
          <Composer sessionID={CHAT} open defaultTab="review" />
        </box>
      </>
    ),
  })
  const calls = () =>
    fake.calls
      .filter((call) => call.method !== "GET" && call.path.includes("/review/task/"))
      .map((call) =>
        `${call.path.replace(/^.*review\/task\//, "")} ${(call.body as { verdict?: string }).verdict ?? ""}`.trim(),
      )
  return { setup, fake, held, calls, press: setup.app.mockInput, toast: () => toast.currentToast }
}
const open = async ({ setup }: Made, title: string, linked = false) => {
  openReview(setup.dialog, { sessionID: CHAT, task: title.toLowerCase(), linked })
  await setup.frame((frame) => frame.includes(`${title} 1?`) && frame.includes("2 decisions"))
  await setup.settle()
}
/** Answers both and ends it, with a comment when `words`. */
const end = async ({ setup, press }: Made, title: string, words = "") => {
  await setup.frame((frame) => frame.includes(`${title} 1?`) && frame.includes("2 decisions"))
  press.pressKey("p")
  await setup.frame((frame) => frame.includes(`${title} 2?`))
  press.pressKey("2")
  await setup.frame((frame) => frame.includes("Enter decides it"))
  if (words) await press.typeText(words)
  press.pressEnter()
}
const list = (frame: string) => !/Esc +(back|leave)/.test(frame) && frame.includes("Subagents")

test("to the same goal, then the project, then his other projects, one opened by a link too; then back at his list", async () => {
  const goal = { id: "g", title: "Opening" }
  const drive = { id: "y", title: "Drive" }
  const gate = entry("Gate", 5, { project: YARD, goal: drive })
  const kerb = entry("Kerb", 9, { project: YARD, goal: drive })
  const made = await screen([entry("Sign", 1, { goal }), entry("Door", 2), entry("Lamp", 3, { goal })], {
    everywhere: [gate, kerb],
    near: [kerb, entry("Hinge", 7, { project: YARD }), gate],
  })
  await using _ = made.setup
  await open(made, "Sign", true)
  for (const title of ["Sign", "Lamp", "Door"]) await end(made, title)
  const shown = await made.setup.frame((frame) => frame.includes("Gate 1?") && frame.includes("Review 1 of 3"))
  expect(shown).toContain("● Yard")
  for (const title of ["Gate", "Kerb", "Hinge"]) await end(made, title)
  await made.setup.frame(list)
  await until(() => made.toast() !== null, 5_000, "the message")
  expect(made.toast()!.message).toContain("Passed: Hinge.")
})

test("at once, its save still on its way: the next one's fields are empty and its answer goes out after the end", async () => {
  const made = await screen([entry("Sign", 1), entry("Door", 2)])
  await using _ = made.setup
  const { setup, fake, press, calls } = made
  await open(made, "Sign")
  const answered = Promise.withResolvers<void>()
  await setup.frame((frame) => frame.includes("Sign 1?"))
  press.pressKey("p")
  await setup.frame((frame) => frame.includes("Sign 2?"))
  press.pressKey("p")
  await setup.frame((frame) => frame.includes("Enter decides it"))
  await press.typeText("Good as it is")
  await until(() => calls().length === 2, 5_000, "its answers")
  await setup.settle()
  fake.review.writeAnswered = answered.promise
  press.pressEnter()
  const next = await setup.frame((frame) => frame.includes("Door 1?") && frame.includes("2 decisions"))
  expect(next).toContain("Passed: Sign. Ctrl+Z takes it back.")
  expect(next).toContain("Take option 1 P")
  expect(next).not.toContain("Good as it is")
  press.pressKey("d")
  await setup.frame((frame) => frame.includes("Door 2?") && frame.includes("1 answered"))
  expect(calls()).toEqual(["sign/items/1 pass", "sign/items/2 pass", "sign/verdict pass"])
  answered.resolve()
  await until(() => calls().length === 4, 5_000, "the answer on the next one")
  expect(calls().at(-1)).toBe("door/items/1 deny")
  await setup.settle()
  const after = setup.app.captureCharFrame()
  expect(after).toContain("Door 2?")
  expect(after).toContain("1 answered")
})

test("Ctrl+Z while its save is on its way takes that end back once it is in", async () => {
  const made = await screen([entry("Sign", 1), entry("Door", 2)])
  await using _ = made.setup
  const { setup, fake, press, calls } = made
  await open(made, "Sign")
  await setup.frame((frame) => frame.includes("Sign 1?"))
  press.pressKey("p")
  press.pressKey("p")
  await setup.frame((frame) => frame.includes("Enter decides it"))
  await until(() => calls().length === 2, 5_000, "its answers")
  await setup.settle()
  const answered = Promise.withResolvers<void>()
  fake.review.writeAnswered = answered.promise
  press.pressEnter()
  await setup.frame((frame) => frame.includes("Door 1?") && frame.includes("2 decisions"))
  press.pressKey("z", { ctrl: true })
  await setup.frame((frame) => frame.includes("Taking back: Sign"))
  answered.resolve()
  await setup.frame((frame) => frame.includes("Sign 1?"))
  expect(calls().slice(2)).toEqual(["sign/verdict pass", "sign/undo"])
})

test.each(["no answer", { message: "Nothing was saved: the disk is full." }] as const)(
  "not saved (%p): said where he is, off the answer buttons, and all he entered is there when he opens it again",
  async (refusal) => {
    const made = await screen([entry("Sign", 1), entry("Door", 2)])
    await using _ = made.setup
    const { setup, fake, press, calls, toast } = made
    await open(made, "Sign")
    let down = true
    // Its last answer gets lost too.
    fake.review.refusal = (call) => {
      if (!down || call.path.endsWith("/items/1")) return
      return refusal === "no answer" || call.path.endsWith("/verdict") ? refusal : undefined
    }
    await end(made, "Sign", "Hang it higher")
    const said = await setup.frame((frame) => frame.includes("Door 1?") && frame.includes("Not saved: “Sign”"))
    expect(said).toContain(refusal === "no answer" ? "no answer came" : "“the disk is full”")
    expect(said).toContain("Take option 1 P")
    expect(said).not.toContain("takes it back")
    expect(toast()).toBeNull()
    down = false
    press.pressKey("k")
    await setup.frame((frame) => frame.includes("Sign 1?") && frame.includes("2 answered"))
    press.pressArrow("right")
    if (refusal === "no answer") await setup.frame((frame) => frame.includes("Option 2 taken"))
    press.pressEnter()
    await setup.frame((frame) => frame.includes("Enter decides it") && frame.includes("Hang it higher"))
    const before = calls().length
    press.pressEnter()
    const next = await setup.frame((frame) => frame.includes("Door 1?") && frame.includes("2 decisions"))
    await until(() => calls().at(-1) === "sign/verdict pass" && calls().length > before, 5_000, "its end")
    await setup.settle()
    expect(calls().slice(before)).toEqual([
      ...(refusal === "no answer" ? ["sign/items/2 pass"] : []),
      "sign/verdict pass",
    ])
    expect(next).not.toContain("Hang it higher")
    await setup.frame((frame) => !frame.includes("Not saved"))
  },
)

test("the last one not saved: he is at his list by then, which has it again, and the message opens it", async () => {
  const made = await screen([entry("Sign", 1)])
  await using _ = made.setup
  const { setup, fake, toast } = made
  await open(made, "Sign")
  const answered = Promise.withResolvers<void>()
  fake.review.refusal = (call) => (call.path.endsWith("/verdict") ? "no answer" : undefined)
  fake.review.writeAnswered = answered.promise
  await end(made, "Sign", "Hang it higher")
  await until(() => toast()?.message === "Passed: Sign. Nothing is left to review.", 5_000, "what he ended")
  const empty = await setup.frame(list)
  expect(empty).toContain("No reviews waiting")
  answered.resolve()
  await until(() => toast()?.title === "Not saved: Sign", 5_000, "that it wasn't saved")
  await setup.frame((frame) => list(frame) && /Sign +/.test(frame.split("Subagents")[1]!))
  toast()!.action!.run()
  await setup.frame((frame) => frame.includes("Sign 1?") && frame.includes("2 answered"))
})

test("a held one he looks at leads on once they are sent; with none left he is back at his list", async () => {
  const made = await screen([entry("Sign", 1), entry("Door", 2)], { holds: true })
  await using _ = made.setup
  const { setup, held, press } = made
  held.on = true
  for (const task of ["sign"]) {
    held.answer(task, 1, "pass")
    held.answer(task, 2, "pass")
    held.end(task, "pass")
  }
  await setup.frame((frame) => frame.includes("1 review held"))
  const look = async () => {
    await setup.frame((frame) => /[✓✕] (Sign|Door)/.test(frame))
    press.pressEnter()
    await setup.frame((frame) => frame.includes("Held 1 of 1"))
    const rows = setup.app.captureCharFrame().split("\n")
    const y = rows.findIndex((row) => row.includes("Send now"))
    await setup.app.mockMouse.click(rows[y]!.indexOf("Send now") + 1, y)
  }
  press.pressKey("v")
  await look()
  const next = await setup.frame((frame) => frame.includes("Door 1?") && frame.includes("2 decisions"))
  expect(next).toContain("Review 1 of 1")
  await setup.frame((frame) => frame.includes("1 review sent"))
  await end(made, "Door")
  // His list, with what is held and Send now in sight; the held ones, which he chose there before, are still listed.
  await setup.frame((frame) => list(frame) && frame.includes("1 review held") && frame.includes("Send now S"))
  await look()
  await setup.frame((frame) => list(frame) && !frame.includes("held"))
})

test("one that was ended elsewhere before he got there leads on once more", async () => {
  const made = await screen([entry("Sign", 1), entry("Door", 2), entry("Lamp", 3)])
  await using _ = made.setup
  const { fake, setup } = made
  await open(made, "Sign")
  fake.review.waiting[CHAT] = fake.review.waiting[CHAT]!.filter((one) => one.task.id !== "door")
  fake.review.everywhere = fake.review.everywhere.filter((one) => one.task.id !== "door")
  await end(made, "Sign")
  await setup.frame((frame) => frame.includes("Lamp 1?"))
})
