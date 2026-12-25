import { expect, test } from "bun:test"
import { mentions } from "../../../tui/src/review/ids"
import { askTasks, placeName, writtenTask } from "./place-names"

const own = { title: "Draw the kerb" }

const named = (text: string, task: Parameters<typeof placeName>[0]) => mentions(text).map((one) => placeName(task, one))

test("a task, its round and a review are told by their names, however they were written", () => {
  expect(named("It is np9qsz1eh6j2.", own)).toEqual(["Draw the kerb"])
  expect(named("See round 2 of np9qsz1eh6j2.", own)).toEqual(["▣ Draw the kerb · round 2"])
  expect(named("See np9qsz1eh6j2's round 2.", own)).toEqual(["▣ Draw the kerb · round 2"])
  expect(named("See review:Streets/np9qsz1eh6j2/round-2/item-3", { ...own, project: { name: "Streets" } })).toEqual([
    "▣ Streets · Draw the kerb · round 2, item 3",
  ])
})

const asked = mentions("See np9qsz1eh6j2 and review:Streets/vpx1rh6kj1g9/round-2 and review:Garden/82x8xdsdrahn")

const items = (ids: readonly string[], known: Record<string, string>) => ({
  items: ids.flatMap((id) => (known[id] ? [{ id, title: known[id] }] : [])),
})

test("references are asked for apart from plain ids, and one that isn't there is nothing", async () => {
  const answers = await askTasks(
    {
      known: async ({ ids }) => items(ids, { np9qsz1eh6j2: "Draw the kerb", vpx1rh6kj1g9: "Never asked here" }),
      refs: async ({ ids }) => items(ids, { vpx1rh6kj1g9: "Lamp posts" }),
    },
    "ses_1",
    asked,
  )

  expect(answers.map((one) => one.task?.title)).toEqual(["Draw the kerb", "Lamp posts", undefined])
  expect(answers.some((one) => one.unsure)).toBe(false)
})

test("a server that can't look up references is asked for its own tasks, and the rest stays a link as written", async () => {
  const answers = await askTasks(
    {
      known: async ({ ids }) => items(ids, { np9qsz1eh6j2: "Draw the kerb", vpx1rh6kj1g9: "Lamp posts" }),
      refs: () => Promise.reject(new Error("404")),
    },
    "ses_1",
    asked,
  )

  expect(answers.map((one) => one.task?.title ?? one.unsure)).toEqual(["Draw the kerb", "Lamp posts", true])
  expect(placeName(writtenTask("review:Garden/82x8xdsdrahn")!, asked[2]!)).toBe("▣ Garden · Review")
  expect(writtenTask("82x8xdsdrahn")).toBeUndefined()
})

test("a server that knows no tasks at all makes no link of a plain id", async () => {
  const nobody = () => Promise.reject(new Error("503"))
  const answers = await askTasks({ known: nobody, refs: nobody }, "ses_1", asked)

  expect(answers).toEqual([{}, { unsure: true }, { unsure: true }])
})
