import type { PacerReview, PacerReviewHeld, PacerReviewHeldSent, PacerReviewWaiting } from "@opencode/client"

// A stand-in for CLIProxyPacer's held reviews (its docs/pacer/MEMORY.md, "Held reviews"), over the fake's own reviews: while
// it is on, a review he ends leaves his list and is kept, he reads it as he left it, and a sending lets all of them go but
// those that `stays` names, each with why.

type Entry = PacerReviewWaiting["items"][number]
type One = PacerReviewHeld["items"][number]

export function heldFake(
  review: {
    waiting: Record<string, PacerReviewWaiting["items"]>
    everywhere: readonly { readonly task: { readonly id: string } }[]
    reviews: Record<string, PacerReview>
  },
  chat: string,
  now: () => number,
) {
  let ended = 0
  const fake = {
    on: false,
    items: [] as One[],
    /** Why a review can't go, by its task. */
    stays: {} as Record<string, string>,
    /** What the last sending sent, by task. */
    sent: [] as string[],
    /** Set, each call of his held reviews is refused with this. */
    refuse: undefined as string | undefined,
    says: () => ({ on: fake.on, count: fake.items.length }),
    list: (): PacerReviewHeld => ({ ...fake.says(), items: fake.items }),
    send(): PacerReviewHeldSent {
      const left = fake.items.filter((one) => fake.stays[one.task.id])
      fake.sent = fake.items.filter((one) => !left.includes(one)).map((one) => one.task.id)
      fake.items = left.map((one) => ({ ...one, held: { ...one.held, why: fake.stays[one.task.id]! } }))
      left.forEach((one) => mark(one.task.id))
      fake.sent.forEach((task) => {
        const read = review.reviews[task]!
        review.reviews[task] = {
          ...read,
          task: { ...read.task, state: "done" },
          rounds: read.rounds.map(({ held, ...round }) => (held ? { ...round, verdict: held.verdict } : round)),
        }
      })
      return {
        sent: fake.sent.length,
        chats: Math.min(1, fake.sent.length),
        left: left.map((one) => ({ task: one.task.id, title: one.task.title, why: fake.stays[one.task.id]! })),
      }
    },
    hold(on: boolean): PacerReviewHeld {
      fake.on = on
      if (on) return fake.list()
      const sent = fake.send()
      return { ...fake.list(), sent }
    },
    /** His end of `task`; whether it is held. */
    end(task: string, verdict: "pass" | "deny") {
      const held = fake.items.find((one) => one.task.id === task)
      if (!fake.on && !held) return false
      const entry = held ?? review.waiting[chat]?.find((one) => one.task.id === task)
      review.waiting[chat] = (review.waiting[chat] ?? []).filter((one) => one.task.id !== task)
      review.everywhere = review.everywhere.filter((one) => one.task.id !== task)
      fake.items = [
        {
          ...(entry as Entry),
          project: held?.project ?? { id: "proj_1", name: review.reviews[task]!.project.name },
          kinds: { picture: 0, decision: 1, text: 0 },
          held: { at: now() - 60_000 + ++ended, verdict, passed: 0, denied: 0, dismissed: 0 },
        },
        ...fake.items.filter((one) => one !== held),
      ]
      mark(task)
      return true
    },
    /** His answer on an item: in what is held it changes how that ends. */
    answer(task: string, n: number, verdict: "pass" | "deny" | "dismiss" | null) {
      const read = review.reviews[task]!
      review.reviews[task] = {
        ...read,
        rounds: read.rounds.map((round) => ({
          ...round,
          items: round.items.map(({ verdict: was, ...one }) => {
            const given = one.n === n ? verdict : was
            return given ? { ...one, verdict: given } : one
          }),
        })),
      }
      mark(task)
    },
    back(task: string) {
      const held = fake.items.find((one) => one.task.id === task)
      if (!held) return
      const { held: _, project: __, kinds: ___, ...entry } = held
      fake.items = fake.items.filter((one) => one !== held)
      review.waiting[chat] = [...(review.waiting[chat] ?? []), entry]
      mark(task)
    },
  }
  /** What is held of `task` by his answers as they stand, in the list and on its round. */
  const mark = (task: string) => {
    const read = review.reviews[task]!
    const answers = read.rounds.at(-1)!.items.map((item) => item.verdict)
    const count = (verdict: string) => answers.filter((one) => one === verdict).length
    fake.items = fake.items.map((one) => {
      if (one.task.id !== task) return one
      const counts = { passed: count("pass"), denied: count("deny"), dismissed: count("dismiss") }
      return { ...one, held: { ...one.held, ...counts, verdict: counts.denied ? "deny" : "pass" } }
    })
    const end = fake.items.find((one) => one.task.id === task)?.held
    review.reviews[task] = {
      ...read,
      rounds: read.rounds.map(({ held: _, ...round }, at) =>
        at === read.rounds.length - 1 && end
          ? { ...round, held: { at: end.at, verdict: end.verdict, ...(end.why ? { why: end.why } : {}) } }
          : round,
      ),
    }
  }
  return fake
}
export type HeldFake = ReturnType<typeof heldFake>
