export * as AnsweredLine from "./answered-line.js"

// The line by which an agent says that the person has answered a question of its list (`SessionQuestions`):
// `[answered: 2]`, alone on its line. It is for openforge, so it is taken out of the reply as it streams, before any
// client gets a part of it. Within a line, as in words about it, it is ordinary text.

const OPENING = "[answered:"
const LINE = /^[ \t]*\[answered:[ \t]*(\d+(?:[ \t]*,[ \t]*\d+)*)[ \t]*\][ \t]*\r?$/i

/** Whether a line that begins so could yet be one. */
const could = (line: string) => {
  const said = line.trimStart().toLowerCase()
  if (OPENING.startsWith(said)) return true
  return said.startsWith(OPENING) && /^[\d, \t]*(\][ \t]*\r?)?$/.test(said.slice(OPENING.length))
}

/** Takes the lines out of one text as it comes, holding back what could yet become one. */
export function make() {
  const numbers = new Set<number>()
  let held = ""
  /** The line under way has begun as ordinary text. */
  let text = false
  const taken = (line: string) => {
    const found = LINE.exec(line)?.[1]
    found?.split(",").forEach((number) => numbers.add(Number(number)))
    return found !== undefined
  }
  return {
    /** The numbers named so far. */
    numbers: (): ReadonlySet<number> => numbers,
    add(piece: string) {
      held += piece
      let out = ""
      while (held !== "") {
        const end = held.indexOf("\n")
        const line = end < 0 ? held : held.slice(0, end)
        if (end < 0 && !text && could(line)) return out
        if (text || !taken(line)) out += end < 0 ? held : held.slice(0, end + 1)
        held = end < 0 ? "" : held.slice(end + 1)
        text = end < 0
      }
      return out
    },
    /** What was held back, once the text has ended. */
    end() {
      const rest = !text && taken(held) ? "" : held
      held = ""
      return rest
    },
  }
}

/** A whole text without its lines, and the numbers they name. */
export function strip(text: string) {
  const lines = make()
  const rest = lines.add(text) + lines.end()
  return { text: lines.numbers().size > 0 ? rest.trim() : rest, numbers: lines.numbers() }
}
