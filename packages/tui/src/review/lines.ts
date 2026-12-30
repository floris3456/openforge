import type { PacerReviewWaiting } from "@opencode/client"
import { ReplyHeader } from "@opencode/util/reply-header"
import { cut } from "./parts"
import { neededOf, reasonsOf } from "./two"

// openforge (the workspace's spec `docs/specs/review-in-openforge.md`, section 3): a review that waits as one line of the
// toolbar's Review tab.

type Item = PacerReviewWaiting["items"][number]

/** What names a line, the loudest first: the step that alone waits, else the task with how many of its steps do. */
export function namesOf(item: Item): { readonly name: string; readonly steps?: string; readonly task?: string } {
  const step = item.step ?? (item.task.parent ? item.task : undefined)
  if (step) return { name: step.title, task: item.step ? item.task.title : item.task.parent!.title }
  return { name: item.task.title, ...((item.steps ?? 0) > 1 ? { steps: `${item.steps} steps` } : {}) }
}

/** The fewest columns a step's task, or the chat it comes from, is worth being named in. */
const SOFT_COLUMNS = 6

/** Said on a line whose review asks the person something, as on a reply that does. */
export const QUESTION = ReplyHeader.LABELS.question
/** Of a line's width, the most its reason takes when that is long. */
const REASON = 0.4
/** Between the chat, that and the count. */
export const SEPARATOR = " · "

/**
 * A line in `width` columns: its age, its count or that there is a note to read, and that it asks something, always whole;
 * the task goes first, then the main chat it comes from, named where it is another. `inTwo`: it says why it needs him.
 */
export function lineOf(item: Item, age: string, width: number, inTwo = false) {
  const { name, steps, task } = namesOf(item)
  const count = inTwo ? neededOf(item) : item.waiting
  const tail = ` ${count === 0 ? "note" : count} · ${age}`
  const asks = item.waiting > 0 && (item.questions ?? 0) > 0 ? QUESTION : undefined
  const reason = inTwo ? reasonsOf(item)[0]?.words : asks
  const label = reason && cut(reason, Math.max(QUESTION.length, Math.floor(width * REASON)))
  const beside = steps ? ` ${steps}` : ""
  const room = Math.max(1, width - tail.length - beside.length - (label ? label.length + SEPARATOR.length : 0))
  const shown = cut(name, room)
  const fits = (words: string | undefined, left: number) =>
    words && shown === name && left >= Math.min(SOFT_COLUMNS, words.length) ? cut(words, left) : undefined
  const chat = fits(item.chat?.title, room - shown.length - SEPARATOR.length)
  const under = fits(task, room - shown.length - (chat ? chat.length + SEPARATOR.length : 0) - 1)
  const parent = under ? ` ${under}` : ""
  return {
    name: shown,
    soft: `${beside}${parent}`,
    chat,
    label,
    tail,
  }
}
