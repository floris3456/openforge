import { untrack } from "solid-js"
import { useNames } from "./context"
import { shownOf } from "./shown"

/** A line's most characters that are read for names: what is cut off anyway isn't asked. */
const READ = 300

/**
 * openforge: a line of a list or a quote, which is plain text, with what it names by kind and name, as the texts show
 * it (`links.tsx`); as written until CLIProxyPacer has said, and where it reads no names.
 */
export function useNamedLine() {
  const names = useNames()
  return (sessionID: string, text: string) => {
    if (!names?.on()) return text
    names.version()
    const line = text.slice(0, READ)
    // Untracked: asking keeps the answer in what is read here.
    const places = untrack(() => names.places(sessionID, line)) ?? []
    const { said, end } = places
      .toSorted((a, b) => a.start - b.start)
      .reduce(
        (so, place) =>
          place.start < so.end
            ? so
            : {
                said: `${so.said}${line.slice(so.end, place.start)}${shownOf(place, line.slice(place.start, place.end))}`,
                end: place.end,
              },
        { said: "", end: 0 },
      )
    return said + text.slice(end)
  }
}
