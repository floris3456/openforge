import { expect, test } from "bun:test"
import { mentions } from "../../../tui/src/review/ids"
import { placeName } from "./place-names"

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
