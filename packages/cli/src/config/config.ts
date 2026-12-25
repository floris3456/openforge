export * as Config from "./config"

import { Global } from "@opencode/util/global"
import { Flock } from "@opencode/util/flock"
import {
  formatConfigProblemLine,
  type ConfigProblem,
  type ConfigProblemListener,
} from "@opencode/tui/config"
import { Context, Effect, FileSystem, Layer, Option, Schema } from "effect"
import { produce, type Draft } from "immer"
import { applyEdits, modify } from "jsonc-parser"
import path from "path"
import { ConfigMigration } from "./migrate"
import { Info, normalizeLegacyTabs, SchemaURL } from "./schema"
import { parseCliConfigText, pathTouchesProblem, validateCliConfig } from "./validate"

export * from "./schema"

export interface Interface {
  readonly path: string
  readonly get: () => Effect.Effect<Info>
  readonly update: (update: (draft: Draft<Info>) => void) => Effect.Effect<Info, Error>
  readonly onProblem: (listener: ConfigProblemListener) => () => void
}

export class Service extends Context.Service<Service, Interface>()("@opencode/cli/config/Config") {}

const decode = Schema.decodeUnknownOption(Info)
const empty: Info = {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const global = yield* Global.Service
    const file = path.join(global.config, "cli.json")
    const content = process.env.OPENCODE_CLI_CONFIG_CONTENT
      ? (() => {
          const parsed = parseCliConfigText(process.env.OPENCODE_CLI_CONFIG_CONTENT, "OPENCODE_CLI_CONFIG_CONTENT")
          if (!parsed.ok) return undefined
          return validateCliConfig(parsed.value, { file: "OPENCODE_CLI_CONFIG_CONTENT" }).info
        })()
      : undefined

    let lastGood: Info | undefined
    const reported = new Map<string, string>()
    const listeners = new Set<ConfigProblemListener>()

    const onProblem = (listener: ConfigProblemListener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }

    const emitProblems = (problems: readonly ConfigProblem[]) => {
      const active = new Map<string, string>()
      const fresh: ConfigProblem[] = []
      for (const problem of problems) {
        const slot = problem.kind === "parse" ? "__parse__" : problem.setting
        active.set(slot, problem.key)
        if (reported.get(slot) !== problem.key) fresh.push(problem)
      }
      reported.clear()
      for (const [slot, key] of active) reported.set(slot, key)
      if (!fresh.length) return
      if (listeners.size > 0) {
        for (const listener of listeners) listener(fresh)
        return
      }
      for (const problem of fresh) process.stderr.write(`${formatConfigProblemLine(problem)}\n`)
    }

    const readText = Effect.fnUntraced(function* () {
      const exists = yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false))
      if (!exists) return undefined
      return yield* fs.readFileString(file).pipe(
        Effect.map((text) => ({ ok: true as const, text })),
        Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
      )
    })

    const write = Effect.fnUntraced(function* (text: string) {
      const temp = file + ".tmp"
      yield* fs.makeDirectory(path.dirname(file), { recursive: true })
      yield* fs.writeFileString(temp, text, { mode: 0o600 })
      yield* fs.rename(temp, file)
    })

    const migrate = ConfigMigration.run({ file, config: global.config, state: global.state }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
    )
    const withLock = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.scoped(
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const lock = yield* restore(
              Effect.promise((signal) => Flock.acquire(file, { dir: path.join(global.state, "locks"), signal })),
            )
            yield* Effect.addFinalizer(() => Effect.promise(() => lock.release()))
            return yield* restore(effect)
          }),
        ),
      )

    const load = Effect.fnUntraced(function* (migration?: Info) {
      if (migration !== undefined) {
        lastGood = migration
        emitProblems([])
        return merge(migration, content)
      }
      const raw = yield* readText()
      if (raw === undefined) {
        lastGood = undefined
        emitProblems([])
        return merge(undefined, content)
      }
      if (!raw.ok) {
        const reason = raw.error instanceof Error ? raw.error.message : String(raw.error)
        emitProblems([
          { kind: "parse", file, line: 1, column: 1, reason, keptPrevious: lastGood !== undefined, key: `read:${reason}` },
        ])
        return merge(lastGood, content)
      }
      const parsed = parseCliConfigText(raw.text, file, lastGood !== undefined)
      if (!parsed.ok) {
        emitProblems([parsed.problem])
        return merge(lastGood, content)
      }
      const validated = validateCliConfig(parsed.value, { file, previous: lastGood })
      lastGood = validated.info
      emitProblems(validated.problems)
      return merge(validated.info, content)
    })

    const get = Effect.fn("cli.config.get")(() =>
      withLock(
        Effect.gen(function* () {
          const migration = yield* migrate.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("failed to migrate cli config", { cause }).pipe(Effect.as(undefined)),
            ),
          )
          if (migration?.cause)
            yield* Effect.logWarning("failed to persist migrated cli config", { cause: migration.cause })
          return yield* load(migration?.info)
        }),
      ),
    )

    const update = Effect.fn("cli.config.update")((updater: (draft: Draft<Info>) => void) =>
      withLock(
        Effect.gen(function* () {
          const migration = yield* migrate
          if (migration?.cause) return yield* Effect.failCause(migration.cause)
          const current = yield* load(migration?.info)
          const next = produce(current, updater)
          const edits = changes(current, next)
          if (!edits.length) return current
          if (validateCliConfig(next, { file }).problems.length > 0)
            return yield* Effect.fail(new Error("Invalid CLI config update"))
          const existing = yield* readText()
          if (existing !== undefined) {
            if (!existing.ok) return yield* Effect.fail(new Error("Cannot read CLI config"))
            const parsedExisting = parseCliConfigText(existing.text, file, lastGood !== undefined)
            if (!parsedExisting.ok)
              return yield* Effect.fail(new Error(formatConfigProblemLine(parsedExisting.problem)))
          }
          const text = existing?.ok ? existing.text : JSON.stringify({ $schema: SchemaURL }, null, 2)
          const updated = edits.reduce(
            (text, edit) =>
              applyEdits(
                text,
                modify(text, edit.path, edit.value, { formattingOptions: { tabSize: 2, insertSpaces: true } }),
              ),
            text,
          )
          const parsedUpdated = parseCliConfigText(updated, file)
          if (!parsedUpdated.ok) return yield* Effect.fail(new Error("Invalid CLI config update"))
          const validated = validateCliConfig(parsedUpdated.value, { file, previous: lastGood })
          if (pathTouchesProblem(edits.map((edit) => edit.path), validated.problems))
            return yield* Effect.fail(new Error("Invalid CLI config update"))
          yield* write(updated.endsWith("\n") ? updated : updated + "\n")
          lastGood = validated.info
          emitProblems(validated.problems)
          return merge(validated.info, content)
        }),
      ).pipe(Effect.mapError((cause) => new Error("Failed to update CLI config", { cause }))),
    )

    return Service.of({ path: file, get, update, onProblem })
  }),
)

type Edit = { readonly path: (string | number)[]; readonly value: any }

function merge(...values: readonly (Info | undefined)[]) {
  return Option.getOrElse(
    decode(
      values.reduce<Record<string, unknown>>(
        (result, value) => mergeRecords(result, normalizeLegacyTabs(value) ?? {}),
        {},
      ),
    ),
    () => empty,
  )
}

function mergeRecords(base: object, overlay: object) {
  return Object.entries(overlay).reduce<Record<string, unknown>>(
    (result, [key, value]) => {
      result[key] = isRecord(result[key]) && isRecord(value) ? mergeRecords(result[key], value) : value
      return result
    },
    { ...base },
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function changes(before: any, after: any, path: (string | number)[] = []): Edit[] {
  if (Object.is(before, after)) return []
  if (
    before !== null &&
    after !== null &&
    typeof before === "object" &&
    typeof after === "object" &&
    !Array.isArray(before) &&
    !Array.isArray(after)
  ) {
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((key) => {
      if (!(key in after)) return [{ path: [...path, key], value: undefined }]
      if (!(key in before)) return [{ path: [...path, key], value: after[key] }]
      return changes(before[key], after[key], [...path, key])
    })
  }
  return [{ path, value: after }]
}
