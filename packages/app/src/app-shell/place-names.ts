import type { Mention } from "../../../tui/src/review/ids"

export type NamedTask = { readonly title: string; readonly project?: { readonly name: string } }

/**
 * What a link to a task or a review says: names, never an id. A review has the terminal's mark before it; a task of the
 * chat's own project has its title alone. The terminal leaves a plain id as it was written, where it can be copied; here
 * copying gives what was written.
 */
export function placeName(task: NamedTask, mention: Pick<Mention, "round" | "item" | "named">) {
  const where = [
    ...(mention.round === undefined ? [] : [`round ${mention.round}`]),
    ...(mention.item === undefined ? [] : [`item ${mention.item}`]),
  ].join(", ")

  const names = [task.project?.name, task.title.replace(/\s+/g, " ").trim(), where].filter(Boolean).join(" · ")

  return mention.named || where ? `▣ ${names}` : names
}
