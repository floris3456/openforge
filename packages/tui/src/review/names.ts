import type { PacerReviewRefs } from "@opencode/client"
import { TextBuffer, TextBufferView, type Renderable, type TextRenderable } from "@opentui/core"
import { stringWidth } from "../util/string-width"
import type { Mention } from "./ids"

// openforge (the workspace's spec `docs/specs/links-to-review-items.md`): a review reference as the person sees it, its
// project, task, round and item by their names. A mark before them tells a review from a chat's link at a glance, and
// makes the text one that nobody types, so that copying finds it again and gives what was written.

const MARK = "▣"
/** A title's most cells: longer ones end in "…". */
const TITLE = 60

export type NamedTask = PacerReviewRefs["items"][number]

/** What was written, by what is shown for it, and the task it names. */
const written = new Map<string, { readonly source: string; readonly id: string }>()
/** A project's fewest cells, when there is too little room for all the names. */
const PROJECT = 5
/** By how many cells names are narrower than the text they replace: they wrap in other places than its slashes. */
const SPARE = 4
/** Texts remembered; past it the oldest goes. */
const KEPT = 2_000

/** Text the person copied, each review in it as it was written. */
export function asWritten(text: string) {
  if (!text.includes(MARK) && !text.includes("\u00a0")) return text
  // The longest first: "▣ Kerb" is also how "▣ Kerb · round 2" starts.
  return [...written.keys()]
    .filter((shown) => text.includes(shown))
    .sort((a, b) => b.length - a.length)
    .reduce((left, shown) => left.replaceAll(shown, written.get(shown)!.source), text)
}

export function shorten(text: string, cells: number) {
  if (stringWidth(text) <= cells) return text
  const kept = Array.from(text)
  while (kept.length > 1 && stringWidth(kept.join("")) > cells - 1) kept.pop()
  return `${kept.join("").trimEnd()}…`
}

/**
 * The names of what `mention` names, for the text `source` it was written as. `replaces`: the text stood there as
 * written before, so the names are a little narrower than it was and add no line. Of two tasks with the same names the
 * later one's have the start of its id as well.
 */
export function namesOf(
  task: { readonly title: string; readonly project?: { readonly name: string } },
  mention: Pick<Mention, "id" | "round" | "item">,
  source: string,
  replaces = false,
  told = false,
): string {
  const where = [
    ...(told ? [mention.id.slice(0, 4)] : []),
    ...(mention.round === undefined ? [] : [`round ${mention.round}`]),
    ...(mention.item === undefined ? [] : [`item ${mention.item}`]),
  ].join(", ")
  const whole = shorten(task.title.replace(/\s+/g, " ").trim(), TITLE)
  const joined = (project: string | undefined, title: string) =>
    `${MARK} ${[...(project ? [project] : []), title, ...(where ? [where] : [])].join(" · ")}`
  // Too wide, the project's name gives way first: the title is what he knows the task by.
  const over = (shown: string) => (replaces ? Math.max(0, stringWidth(shown) - (stringWidth(source) - SPARE)) : 0)
  const name = task.project?.name
  const project = name && shorten(name, Math.max(PROJECT, stringWidth(name) - over(joined(name, whole))))
  const title = shorten(whole, Math.max(1, stringWidth(whole) - over(joined(project, whole))))
  const shown = joined(project, title)
  const held = written.get(shown)
  if (held && held.id !== mention.id && !told) return namesOf(task, mention, source, replaces, true)
  written.delete(shown)
  written.set(shown, { source, id: mention.id })
  if (written.size > KEPT) written.delete(written.keys().next().value!)
  return shown
}

/**
 * What is shown for `source`, kept so that copying gives it as written. Of two things that would show alike the later one
 * is told apart by the start of its id.
 */
export function remember(shownAs: (told?: string) => string, source: string, id: string) {
  const plain = shownAs()
  const held = written.get(plain)
  const shown = held && held.id !== id ? shownAs(id.slice(0, 4)) : plain
  written.delete(shown)
  written.set(shown, { source, id })
  if (written.size > KEPT) written.delete(written.keys().next().value!)
  return shown
}

/** A review's names that take the place of what was written: whole, and as `namesOf` cuts them. */
export type LateNames = { readonly whole: string; readonly cut: string }

/**
 * What a text shows, of its `parts` in order: names that come late stand whole wherever `node`, which shows the text as
 * it was, keeps its lines with them, and cut elsewhere. Without a node, which can't be measured then, all are cut.
 */
export function fitNames(node: TextRenderable | undefined, parts: readonly (string | LateNames)[]): string[] {
  const late = [...new Set(parts.flatMap((part) => (typeof part === "string" ? [] : [part.whole])))]
  const shown = (whole: readonly string[]) =>
    parts.map((part) => (typeof part === "string" ? part : whole.includes(part.whole) ? part.whole : part.cut))
  if (late.length === 0) return shown([])
  if (!node || node.isDestroyed) return shown([])
  // Not laid out yet: nobody has seen it as written.
  if (node.width <= 0 || node.height <= 0) return shown(late)
  const buffer = TextBuffer.create(node.ctx.widthMethod, node.ctx.nativeScene)
  const view = TextBufferView.create(buffer)
  view.setWrapMode(node.wrapMode)
  view.setWrapWidth(node.width)
  const fits = (whole: readonly string[]) => {
    buffer.setText(shown(whole).join(""))
    return view.getVirtualLineCount() <= node.height
  }
  const whole = fits(late)
    ? late
    : late.reduce<readonly string[]>((kept, names) => (fits([...kept, names]) ? [...kept, names] : kept), [])
  view.destroy()
  buffer.destroy()
  return shown(whole)
}

/**
 * Keeps `node` as high as it is while names take the place of what was written, so that nothing under it moves; until
 * its width changes, when every line is laid out anew.
 */
export function holdHeight(node: Renderable) {
  if (node.isDestroyed || node.height <= 0) return
  const width = node.width
  node.minHeight = node.height
  const resized = node.onSizeChange
  node.onSizeChange = function () {
    resized?.call(node)
    if (node.width === width) return
    node.minHeight = 0
    node.onSizeChange = resized
  }
}
