/** Node has no way to its own process's stderr below its streams: what a library says there stays where it says it. */
export function collect<T>(run: () => T) {
  return { value: run(), said: "" }
}
