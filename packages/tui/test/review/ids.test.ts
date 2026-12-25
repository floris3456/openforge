import { describe, expect, test } from "bun:test"
import { mentions, pasted } from "../../src/review/ids"

// The workspace's spec docs/specs/links-to-review-items.md: what names a review across projects.
const REF = "review:TheorySnap/np9qsz1eh6j2/round-2/item-3"
const found = (text: string) =>
  mentions(text).map((one) => [text.slice(one.start, one.end), one.id, one.round, one.item])

describe("review references", () => {
  test("a project and a task, with a round and an item or without them", () => {
    expect(found(`Look at ${REF} please`)).toEqual([[REF, "np9qsz1eh6j2", 2, 3]])
    expect(found("review:TheorySnap/np9qsz1eh6j2")).toEqual([
      ["review:TheorySnap/np9qsz1eh6j2", "np9qsz1eh6j2", undefined, undefined],
    ])
    expect(found("review:TheorySnap/np9qsz1eh6j2/round-12")).toEqual([
      ["review:TheorySnap/np9qsz1eh6j2/round-12", "np9qsz1eh6j2", 12, undefined],
    ])
    expect(found("review:TheorySnap/np9qsz1eh6j2/item-571")).toEqual([
      ["review:TheorySnap/np9qsz1eh6j2/item-571", "np9qsz1eh6j2", undefined, 571],
    ])
    expect(mentions(REF)[0]!.named).toBe(true)
  })

  test("whatever stands around it: a stop, a comma, brackets, quotes, a line's start or a list", () => {
    for (const text of [
      `${REF}.`,
      `${REF}, then`,
      `(${REF})`,
      `[${REF}]`,
      `"${REF}"`,
      `“${REF}”`,
      `**${REF}**`,
      `- ${REF}: good`,
      `1. ${REF}!`,
      `first\n${REF}\nlast`,
      `${REF}?`,
      `${REF}/`,
      `${REF}…`,
    ])
      expect([text, found(text)]).toEqual([text, [[REF, "np9qsz1eh6j2", 2, 3]]])
  })

  test("a project's name with a dot, a slash, brackets, a hyphen for a space, or any letters", () => {
    for (const project of ["cpp.web", "team/roads", "Crème-brûlée", "Road-Tools-(old)", "道路", "a", "ekc3k89yxff9"]) {
      const ref = `review:${project}/np9qsz1eh6j2/round-2`
      expect(found(`See ${ref}, ok`)).toEqual([[ref, "np9qsz1eh6j2", 2, undefined]])
    }
  })

  test("a project's name as it is, with its spaces and slashes, up to the task's id", () => {
    for (const ref of [
      "review:My Project/np9qsz1eh6j2/round-2",
      "review:team/site/np9qsz1eh6j2/round-2/item-3",
      "review:The old road tools/np9qsz1eh6j2",
      "review:Tools & more (EU)/np9qsz1eh6j2/item-3",
    ]) {
      expect(found(`See ${ref}, ok`).map((one) => one[0])).toEqual([ref])
      expect(found(`${ref} and ${ref}`).map((one) => one[0])).toEqual([ref, ref])
    }
    expect(found("review:My Project/np9qsz1eh6j2 and review:My Other/m08pfywx4es4.").map((one) => one[1])).toEqual([
      "np9qsz1eh6j2",
      "m08pfywx4es4",
    ])
    const loose = (text: string) => mentions(text).filter((one) => one.named)
    expect(loose("My review:My\nProject/np9qsz1eh6j2")).toEqual([])
    expect(loose("review:good. See evidence/np9qsz1eh6j2")).toEqual([])
    expect(loose(`review:${"a long way ".repeat(9)}/np9qsz1eh6j2`)).toEqual([])
  })

  test("two in a line are two, and today's forms stand beside them", () => {
    const text = `${REF} and review:Other/m08pfywx4es4, then round 2 of ekc3k89yxff9`
    expect(found(text)).toEqual([
      [REF, "np9qsz1eh6j2", 2, 3],
      ["review:Other/m08pfywx4es4", "m08pfywx4es4", undefined, undefined],
      ["round 2 of ekc3k89yxff9", "ekc3k89yxff9", 2, undefined],
    ])
    expect(mentions(text).map((one) => !!one.named)).toEqual([true, true, false])
  })

  test("nothing that only looks like one", () => {
    expect(mentions("review:TheorySnap")).toEqual([])
    expect(mentions("review: TheorySnap / the task")).toEqual([])
    // No project: the bare id is a task's, as ever.
    expect(found("review:np9qsz1eh6j2")).toEqual([["np9qsz1eh6j2", "np9qsz1eh6j2", undefined, undefined]])
    expect(mentions("preview:TheorySnap/np9qsz1eh6j2").every((one) => !one.named)).toBe(true)
    expect(mentions("run/evidence/np9qsz1eh6j2/CONTRACT.md").every((one) => !one.named)).toBe(true)
    for (const text of [
      "review:TheorySnap/np9qsz1eh6j2/round-0",
      "review:TheorySnap/np9qsz1eh6j2/item-0",
      "review:TheorySnap/np9qsz1eh6j2/round-2x",
      "review:TheorySnap/np9qsz1eh6j2/notes",
      "review:TheorySnap/np9qsz1eh6j2x",
    ])
      expect([text, mentions(text).filter((one) => one.named)]).toEqual([text, []])
  })
})

describe("the dashboard's copied lines", () => {
  const lines = (step: string) =>
    [
      "Project: TheorySnap",
      "Task: Draw the kerb (old) (np9qsz1eh6j2)",
      `Step: ${step}`,
      "Dashboard: https://cpp.example/#/projects?project=2c63&p=review%3A2c63~np9qsz1eh6j2",
    ].join("\n")
  const read = (text: string) => pasted(text).map((one) => [text.slice(one.start, one.end), one.id, one.item])

  test("name the step's review, or the task's own", () => {
    const step = lines("Shoot it (m08pfywx4es4)")
    expect(read(step)).toEqual([[step, "m08pfywx4es4", undefined]])
    const own = lines("its own review")
    expect(read(`Look:\n${own}\nIt is too dark.`)).toEqual([[own, "np9qsz1eh6j2", undefined]])
  })

  test("with his item before them, on its own line or the same one", () => {
    const own = lines("its own review")
    for (const before of ["Item 11: ", "Item 11:\n", "item 11\n"])
      expect(read(`${before}${own}`)).toEqual([[`${before}${own}`, "np9qsz1eh6j2", 11]])
    expect(read(`Item 1:\n${own}\n\nItem 2:\n${own}`).map((one) => one[2])).toEqual([1, 2])
    expect(read(`Item 11: ${own}`.replaceAll("\n", "\r\n")).map((one) => one[2])).toEqual([11])
  })

  test("are one mention, without the ids in them", () => {
    const text = `${lines("Shoot it (m08pfywx4es4)")}\nand ekc3k89yxff9`
    expect(mentions(text, { pasted: true }).map((one) => [one.id, !!one.named])).toEqual([
      ["m08pfywx4es4", true],
      ["ekc3k89yxff9", false],
    ])
  })
})

describe("with references off", () => {
  test("a reference is nothing, nor is the id in it; an id beside it or in copied lines is a task's as ever", () => {
    const ids = (text: string) =>
      mentions(text, { pasted: true, references: false }).map((one) => [one.id, one.round, !!one.named])
    expect(ids(`${REF} and round 2 of m08pfywx4es4`)).toEqual([["m08pfywx4es4", 2, false]])
    expect(ids("Project: TheorySnap\nTask: Draw the kerb (np9qsz1eh6j2)\nStep: its own review")).toEqual([
      ["np9qsz1eh6j2", undefined, false],
    ])
  })
})
