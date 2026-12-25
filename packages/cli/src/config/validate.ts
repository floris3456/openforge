import { createHash } from "node:crypto"
import { Option, Schema, SchemaAST } from "effect"
import { parse, printParseErrorCode, type ParseError } from "jsonc-parser"
import type { ConfigProblem } from "@opencode/tui/config"
import { Info } from "./schema"

const STRICT_ROOT = SchemaAST.toType(Info.ast)
const SECRET_KEY = /(?:api.?key|secret|password|token|authorization|cookie|credential|private.?key|headers)/i
const SECRET_PREFIX = /^(?:Bearer\s+|Basic\s+|sk-|ghp_|gho_|github_pat_|glpat-|xox[a-z]-|AKIA|AIza|eyJ|-----BEGIN\s)/i

const PARSE_REASONS: Record<string, string> = {
  InvalidSymbol: "invalid syntax",
  InvalidNumberFormat: "invalid number",
  PropertyNameExpected: "property name expected",
  ValueExpected: "value expected",
  ColonExpected: "colon expected",
  CommaExpected: "comma expected",
  CloseBraceExpected: "missing closing brace '}'",
  CloseBracketExpected: "missing closing bracket ']'",
  EndOfFileExpected: "unexpected trailing content",
  InvalidCommentToken: "invalid comment",
  UnexpectedEndOfComment: "unterminated comment",
  UnexpectedEndOfString: "unterminated string",
  UnexpectedEndOfNumber: "incomplete number",
  InvalidUnicode: "invalid unicode escape",
  InvalidEscapeCharacter: "invalid escape sequence",
  InvalidCharacter: "invalid character",
}

const decoders = new WeakMap<SchemaAST.AST, (input: unknown) => Option.Option<unknown>>()

export function parseCliConfigText(
  text: string,
  file: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly problem: ConfigProblem } {
  const errors: ParseError[] = []
  const value: unknown = parse(text, errors, { allowTrailingComma: true })
  if (!errors.length) return { ok: true, value }
  const first = errors[0]!
  const before = text.slice(0, first.offset)
  const line = before.split("\n").length
  const column = first.offset - before.lastIndexOf("\n")
  const code = printParseErrorCode(first.error)
  const reason = PARSE_REASONS[code] ?? code
  return {
    ok: false,
    problem: {
      kind: "parse",
      file,
      line,
      column,
      reason,
      key: `parse:${line}:${code}`,
    },
  }
}

export function validateCliConfig(
  raw: unknown,
  options: { readonly file: string; readonly previous?: Info },
): { readonly info: Info; readonly problems: readonly ConfigProblem[] } {
  const problems: ConfigProblem[] = []
  const value = validateNode(raw, STRICT_ROOT, [], options.previous, options.file, problems)
  return { info: (isPlainRecord(value) ? value : {}) as Info, problems }
}

export function pathTouchesProblem(
  editPaths: readonly (readonly (string | number)[])[],
  problems: readonly ConfigProblem[],
) {
  const prefixes = editPaths.map(formatPath)
  return problems.some((problem) => {
    if (problem.kind !== "value") return true
    if (!problem.setting) return true
    return prefixes.some(
      (prefix) =>
        problem.setting === prefix ||
        problem.setting.startsWith(`${prefix}.`) ||
        problem.setting.startsWith(`${prefix}[`) ||
        prefix.startsWith(`${problem.setting}.`) ||
        prefix.startsWith(`${problem.setting}[`),
    )
  })
}

function validateNode(
  raw: unknown,
  ast: SchemaAST.AST,
  path: readonly (string | number)[],
  previous: unknown,
  file: string,
  problems: ConfigProblem[],
): unknown {
  if (raw === undefined) return undefined
  const target = unwrapOptional(ast)

  if (SchemaAST.isObjects(target)) {
    if (!isPlainRecord(raw)) {
      problems.push(valueProblem(file, path, raw, path.length === 0 ? "a JSON object" : "an object"))
      return previous
    }
    const prevRecord = isPlainRecord(previous) ? previous : undefined
    const properties = new Map<string, SchemaAST.AST>(
      target.propertySignatures.map((signature) => [String(signature.name), signature.type]),
    )
    const indexSignature = target.indexSignatures[0]
    const output: Record<string, unknown> = {}
    for (const [key, childRaw] of Object.entries(raw)) {
      if (childRaw === undefined) continue
      const propertyAst = properties.get(key)
      if (propertyAst !== undefined) {
        const child = validateNode(childRaw, propertyAst, [...path, key], prevRecord?.[key], file, problems)
        if (child !== undefined) output[key] = child
        continue
      }
      if (indexSignature !== undefined && decodeAst(indexSignature.parameter, key)._tag === "Some") {
        const child = validateNode(childRaw, indexSignature.type, [...path, key], prevRecord?.[key], file, problems)
        if (child !== undefined) output[key] = child
      }
    }
    return output
  }

  if (SchemaAST.isArrays(target) && target.elements.length === 0 && target.rest.length === 1) {
    if (!Array.isArray(raw)) {
      problems.push(valueProblem(file, path, raw, describeExpected(target)))
      return previous
    }
    const elementAst = target.rest[0]!
    const prevArray = Array.isArray(previous) ? previous : undefined
    const output: unknown[] = []
    let hadInvalid = false
    for (let index = 0; index < raw.length; index++) {
      const item = raw[index]
      const decoded = decodeAst(elementAst, item)
      if (Option.isSome(decoded)) {
        output.push(decoded.value)
        continue
      }
      hadInvalid = true
      reportArrayElementProblem(item, elementAst, [...path, index], file, problems)
      if (prevArray && prevArray.length === raw.length && index < prevArray.length) output.push(prevArray[index])
    }
    if (hadInvalid && raw.length > 0 && output.length === 0) return previous
    return output
  }

  const decoded = decodeAst(target, raw)
  if (Option.isSome(decoded)) return decoded.value
  problems.push(valueProblem(file, path, raw, describeExpected(target)))
  return previous
}

function reportArrayElementProblem(
  item: unknown,
  elementAst: SchemaAST.AST,
  path: readonly (string | number)[],
  file: string,
  problems: ConfigProblem[],
) {
  if (isPlainRecord(item)) {
    const objectBranch = findObjectBranch(elementAst)
    if (objectBranch) {
      let reportedField = false
      const properties = new Map<string, SchemaAST.AST>(
        objectBranch.propertySignatures.map((signature) => [String(signature.name), signature.type]),
      )
      for (const [key, value] of Object.entries(item)) {
        const fieldAst = properties.get(key)
        if (!fieldAst) continue
        if (Option.isNone(decodeAst(unwrapOptional(fieldAst), value))) {
          problems.push(valueProblem(file, [...path, key], value, describeExpected(unwrapOptional(fieldAst))))
          reportedField = true
        }
      }
      if (reportedField) return
    }
  }
  problems.push(valueProblem(file, path, item, describeExpected(elementAst)))
}

function findObjectBranch(ast: SchemaAST.AST): SchemaAST.Objects | undefined {
  const unwrapped = unwrapOptional(ast)
  if (SchemaAST.isObjects(unwrapped)) return unwrapped
  if (SchemaAST.isUnion(unwrapped)) return unwrapped.types.find(SchemaAST.isObjects)
  return undefined
}

function decodeAst(ast: SchemaAST.AST, value: unknown): Option.Option<unknown> {
  let decode = decoders.get(ast)
  if (!decode) {
    decode = Schema.decodeUnknownOption(Schema.make<Schema.Schema<unknown>>(ast))
    decoders.set(ast, decode)
  }
  return decode(value)
}

function unwrapOptional(ast: SchemaAST.AST): SchemaAST.AST {
  if (!SchemaAST.isUnion(ast)) return ast
  const defined = ast.types.filter((member) => !SchemaAST.isUndefined(member))
  if (defined.length === 1) return defined[0]!
  return ast
}

function valueProblem(file: string, path: readonly (string | number)[], raw: unknown, expected: string): ConfigProblem {
  const setting = formatPath(path)
  const actual = describeActual(path, raw)
  return {
    kind: "value",
    file,
    setting,
    actual,
    expected,
    key: `value:${setting}:${fingerprint(raw)}`,
  }
}

export function formatPath(path: readonly (string | number)[]) {
  return path.reduce<string>(
    (result, segment) =>
      typeof segment === "number" ? `${result}[${segment}]` : result ? `${result}.${segment}` : segment,
    "",
  )
}

function describeActual(path: readonly (string | number)[], raw: unknown) {
  if (isSecretPath(path)) return "[redacted]"
  if (raw === null) return "null"
  if (typeof raw === "boolean" || typeof raw === "number") return String(raw)
  if (Array.isArray(raw)) return "a list"
  if (typeof raw === "object") return "an object"
  if (typeof raw === "string") {
    if (looksSecret(raw)) return "[redacted]"
    return raw.length > 40 ? JSON.stringify(raw.slice(0, 37) + "…") : JSON.stringify(raw)
  }
  return String(raw)
}

function isSecretPath(path: readonly (string | number)[]) {
  const inPlugins = path[0] === "plugins"
  return path.some((segment) => {
    if (typeof segment !== "string") return false
    if (SECRET_KEY.test(segment)) return true
    return inPlugins && segment === "options"
  })
}

function looksSecret(value: string) {
  if (SECRET_PREFIX.test(value)) return true
  if (/^https?:\/\//i.test(value)) {
    if (!URL.canParse(value)) return true
    const url = new URL(value)
    if (url.username || url.password || [...url.searchParams.keys()].some((name) => SECRET_KEY.test(name))) return true
  }
  return false
}

function fingerprint(value: unknown) {
  const encoded = (() => {
    try {
      return JSON.stringify(value) ?? String(value)
    } catch {
      return String(value)
    }
  })()
  return createHash("sha256").update(encoded).digest("hex").slice(0, 16)
}

function describeExpected(ast: SchemaAST.AST): string {
  const target = unwrapOptional(ast)
  const annotations = target.annotations as { identifier?: string; description?: string } | undefined
  if (annotations?.identifier === "TuiKeybind.BindingValue")
    return 'a keybinding string, key object, list of bindings, "none", or false'
  if (SchemaAST.isBoolean(target)) return "true or false"
  if (SchemaAST.isString(target)) {
    const pattern = target.checks?.some((check) => readRep(check)?.id === "effect/schema/isPattern")
    return pattern ? "an absolute path" : "a string"
  }
  if (SchemaAST.isNumber(target)) return describeNumber(target)
  if (SchemaAST.isLiteral(target)) return JSON.stringify(target.literal)
  if (SchemaAST.isObjects(target)) return "an object"
  if (SchemaAST.isArrays(target)) {
    const element = target.rest[0]
    if (!element) return "a list"
    const inner = describeExpected(element)
    return inner.startsWith("a ") || inner.startsWith("an ") ? `a list of ${inner.replace(/^an? /, "")}s` : `a list of ${inner}`
  }
  if (SchemaAST.isUnion(target)) return describeUnion(target)
  return "a valid value"
}

function describeNumber(ast: SchemaAST.Number) {
  const reps = (ast.checks ?? []).map(readRep).filter((rep) => rep !== undefined)
  const isInt = reps.some((rep) => rep.id === "effect/schema/isInt")
  const base = isInt ? "a whole number" : "a number"
  const between = reps.find((rep) => rep.id === "effect/schema/isBetween")
  if (between?.payload && typeof between.payload.minimum === "number" && typeof between.payload.maximum === "number")
    return `${base} from ${between.payload.minimum} to ${between.payload.maximum}`
  const gt = reps.find((rep) => rep.id === "effect/schema/isGreaterThan")
  const gte = reps.find((rep) => rep.id === "effect/schema/isGreaterThanOrEqualTo")
  const lte = reps.find((rep) => rep.id === "effect/schema/isLessThanOrEqualTo")
  if (gte?.payload && lte?.payload) return `${base} from ${gte.payload.minimum} to ${lte.payload.maximum}`
  if (gt?.payload) return `${base} greater than ${gt.payload.exclusiveMinimum}`
  if (gte?.payload) return `${base} of at least ${gte.payload.minimum}`
  if (lte?.payload) return `${base} of at most ${lte.payload.maximum}`
  return base
}

function describeUnion(ast: SchemaAST.Union) {
  const annotations = ast.annotations as { description?: string } | undefined
  const members = flattenUnion(ast).filter((member) => !SchemaAST.isUndefined(member))
  if (members.length > 0 && members.every(SchemaAST.isLiteral)) {
    const formatted = members.map((member) => JSON.stringify(member.literal))
    if (formatted.length <= 6) return joinOr(formatted)
    return `${formatted.slice(0, 3).join(", ")}, … (${formatted.length} choices)`
  }
  if (annotations?.description && members.length >= 3) return annotations.description
  if (
    members.length === 2 &&
    members.some(SchemaAST.isString) &&
    members.some(
      (member) =>
        SchemaAST.isObjects(member) && member.propertySignatures.some((signature) => signature.name === "package"),
    )
  )
    return "a plugin package name or { package, options }"
  const parts = [
    ...new Set(
      members.flatMap((member) =>
        SchemaAST.isBoolean(member) ? ["true", "false"] : [describeExpected(member)],
      ),
    ),
  ]
  return joinOr(parts)
}

function flattenUnion(ast: SchemaAST.AST): SchemaAST.AST[] {
  if (!SchemaAST.isUnion(ast)) return [ast]
  return ast.types.flatMap(flattenUnion)
}

function joinOr(items: readonly string[]) {
  if (items.length <= 1) return items[0] ?? "a valid value"
  if (items.length === 2) return `${items[0]} or ${items[1]}`
  return `${items.slice(0, -1).join(", ")}, or ${items.at(-1)}`
}

function readRep(check: SchemaAST.Check<unknown>) {
  const annotations = check.annotations as
    | { representation?: { id?: string; payload?: Record<string, unknown> } }
    | undefined
  return annotations?.representation
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
