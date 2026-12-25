import type { Mention } from "../../../tui/src/review/ids"

export type NamedTask = { readonly title: string; readonly project?: { readonly name: string } }

type Asked = Pick<Mention, "id" | "named">

type Ask = (input: { readonly sessionID: string; readonly ids: readonly string[] }) => Promise<{
  readonly items: readonly (NamedTask & { readonly id: string })[]
}>

/**
 * What the chat's server knows of each: its task, nothing, or `unsure`. A server up to 0.0.169 can't look up a
 * reference, only a task id of the chat's own project; a reference it doesn't find so may still be another project's.
 */
export async function askTasks(
  review: { readonly known: Ask; readonly refs: Ask },
  sessionID: string,
  asked: readonly Asked[],
): Promise<{ readonly task?: NamedTask; readonly unsure?: true }[]> {
  const ids = (named: boolean) => asked.flatMap((one) => (Boolean(one.named) === named ? [one.id] : []))

  const of = async (ask: Ask, ids: readonly string[]) =>
    ids.length === 0
      ? []
      : ask({ sessionID, ids }).then(
          (answer) => answer.items,
          () => undefined,
        )

  const references = await of(review.refs, ids(true))
  const words = await of(review.known, references ? ids(false) : [...new Set([...ids(false), ...ids(true)])])

  return asked.map((one) => {
    const task = (one.named && references ? references : words)?.find((item) => item.id === one.id)

    if (task) return { task }

    return one.named && !references ? { unsure: true } : {}
  })
}

/** A reference by what is written in it, where nobody can say more: `review:<project>/<task>/…`. */
export function writtenTask(source: string) {
  const project = /^review:(.+?)\/[0-9a-z]{12}(?:\/|$)/.exec(source)?.[1]

  return project === undefined ? undefined : { title: "Review", project: { name: project } }
}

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
