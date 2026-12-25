// openforge: the chats opened one out of the other inside the app, which *back* goes through one by one. The first is
// the one the app opened; *back* from there is the shell's. Kept apart from the browser's history, which also holds
// steps the person never took, such as a chat reached by going up.

/** The paths, the shown one last. */
export type Steps = readonly string[]

/** The page shows `path`: a new step, or, when it lies among the earlier ones, back at that one. */
export function stepTo(steps: Steps, path: string): Steps {
  if (steps.at(-1) === path) return steps
  const earlier = steps.indexOf(path)

  return earlier >= 0 ? steps.slice(0, earlier + 1) : [...steps, path]
}

/** Where *back* goes, if anywhere in this page. */
export function stepBack(steps: Steps): string | undefined {
  return steps.at(-2)
}
