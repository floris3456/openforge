import { Lexer, type Token } from "marked"

// openforge (the workspace's spec `docs/specs/review-in-openforge.md`): the agents' words beside an item, wrapped into
// lines with their Markdown drawn as the website's review draws it: its marks gone, what they said of a word kept.

export type Look = "bold" | "italic" | "code" | "link" | "struck" | "bullet"
/** A run of a line's characters alike in how it shows. */
export type Run = { readonly text: string; readonly looks: readonly Look[] }
/** A line as it shows; without `runs` it is all alike. */
export type Line = { readonly text: string; readonly runs?: readonly Run[] }

const FENCE = /^\s*(```|~~~)/
const HEADING = /^#{1,6}\s+/
const BULLET = /^(\s*)[-*+](?=\s)/
/** A line that starts words of their own: emphasis open before it ends there. */
const STARTS = /^\s*([-*+]|\d+[.)])\s|^#{1,6}\s|^\s*$/

/** A line of words wrapped at spaces to `width` columns; a longer word is cut, or broken where nothing may be lost. */
export function wrap(text: string, width: number, long: "cut" | "break" = "cut") {
  return text.split("\n").flatMap((paragraph) =>
    paragraph.split(" ").reduce<string[]>((rows, word) => {
      const last = rows.at(-1)
      if (last !== undefined && last.length + 1 + word.length <= width) {
        rows[rows.length - 1] = `${last} ${word}`
        return rows
      }
      if (word.length <= width) return [...rows, word]
      if (long === "cut") return [...rows, `${word.slice(0, width - 1)}…`]
      return [
        ...rows,
        ...Array.from({ length: Math.ceil(word.length / width) }, (_, at) => word.slice(at * width, (at + 1) * width)),
      ]
    }, []),
  )
}

/** The lines of a text wrapped to `width` columns, nothing of it lost but Markdown's marks. */
export function markedLines(text: string, width: number): Line[] {
  const runs = drawn(text)
  const plain = wordsIn(runs)
  let at = 0
  return wrap(plain, width, "break").map((row) => {
    const line = { text: row, runs: between(runs, at, at + row.length) }
    at += row.length
    // The space or the line's end it was wrapped at; a long word broken in two has none.
    if (plain[at] === " " || plain[at] === "\n") at++
    return line
  })
}

/** A text as it reads without Markdown's marks. */
export const plainOf = (text: string) => wordsIn(drawn(text))

/** The first `columns` characters of a line. */
export const lineTo = (line: Line, columns: number): Line => ({
  text: line.text.slice(0, columns),
  ...(line.runs ? { runs: between(line.runs, 0, columns) } : {}),
})

const wordsIn = (runs: readonly Run[]) => runs.map((run) => run.text).join("")

function between(runs: readonly Run[], from: number, to: number): Run[] {
  let start = 0
  return runs.flatMap((run) => {
    const text = run.text.slice(Math.max(0, from - start), Math.max(0, to - start))
    start += run.text.length
    return text ? [{ ...run, text }] : []
  })
}

function drawn(text: string): Run[] {
  const parts: { readonly lines: string[]; readonly looks: readonly Look[] }[] = []
  let fenced = false
  for (const line of text.split("\n")) {
    if (FENCE.test(line)) {
      fenced = !fenced
      continue
    }
    if (fenced) parts.push({ lines: [line], looks: ["code"] })
    else if (parts.length === 0 || STARTS.test(line) || parts.at(-1)!.looks.length > 0)
      parts.push({ lines: [line.replace(HEADING, "")], looks: HEADING.test(line) ? ["bold"] : [] })
    else parts.at(-1)!.lines.push(line)
  }
  return parts.flatMap(({ lines, looks }, at) => {
    const words = lines.join("\n")
    const bullet = looks.length === 0 ? BULLET.exec(words) : null
    return [
      ...(at > 0 ? [{ text: "\n", looks: [] }] : []),
      ...(bullet ? [{ text: `${bullet[1]}•`, looks: ["bullet" as const] }] : []),
      ...(looks.includes("code")
        ? [{ text: words, looks }]
        : inline(Lexer.lexInline(bullet ? words.slice(bullet[0].length) : words), looks)),
    ]
  })
}

const LOOKS: Partial<Record<string, Look>> = { strong: "bold", em: "italic", del: "struck" }

function inline(tokens: readonly Token[], looks: readonly Look[]): Run[] {
  return tokens.flatMap((token): Run[] => {
    if (token.type === "br") return [{ text: "\n", looks }]
    if (token.type === "escape") return [{ text: token.text, looks }]
    if (token.type === "codespan") return [{ text: token.text, looks: [...looks, "code"] }]
    if (token.type === "link" || token.type === "image") {
      const shown: Run = { text: token.text, looks: [...looks, "link"] }
      const words = token.type === "link" && token.tokens ? inline(token.tokens, shown.looks) : [shown]
      return token.raw.includes("](") ? [...words, { text: ` (${token.href})`, looks }] : words
    }
    // One tilde on each side strikes nothing: it says "about".
    const look = token.type === "del" && !token.raw.startsWith("~~") ? undefined : LOOKS[token.type]
    if (look && "tokens" in token && token.tokens) return inline(token.tokens, [...looks, look])
    return [{ text: token.raw, looks }]
  })
}
