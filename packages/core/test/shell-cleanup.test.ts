import { describe, expect } from "bun:test"
import path from "path"
import { Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import { Config } from "@opencode/core/config"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { EnvironmentHost } from "@opencode/core/environment/host"
import { Location } from "@opencode/core/location"
import { Shell } from "@opencode/core/shell"
import { Identifier } from "@opencode/schema/identifier"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { PersistentPty } from "@opencode/core/persistent-pty"
import { tempGlobalLayer } from "./fixture/global"
import { tempLocationLayer } from "./fixture/location"
import { disabledPersistentPtyLayer } from "./fixture/persistent-pty"
import { withTempDir } from "./fixture/tmpdir"
import { it } from "./lib/effect"

const withStore = <A, E, R>(body: (fs: FSUtil.Interface, root: string) => Effect.Effect<A, E, R>) =>
  withTempDir((tmp) => {
    const layer = AppNodeBuilder.build(LayerNode.group([FSUtil.node, Global.node, PersistentPty.node]), [
      Global.node.replace(Global.layerWith({ data: tmp.path })),
      PersistentPty.node.replace(disabledPersistentPtyLayer),
    ])
    return Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      return yield* body(fs, tmp.path)
    }).pipe(Effect.provide(layer))
  })

describe("Shell cleanup", () => {
  it.effect("skips the periodic shell-output-cleanup timer when no local execution plane exists (workerd)", () =>
    Effect.gen(function* () {
      let reads = 0
      const spyFs = Layer.effect(
        FSUtil.Service,
        Effect.map(FSUtil.Service, (base) =>
          FSUtil.Service.of({
            ...base,
            readDirectoryEntries: (dir) =>
              Effect.sync(() => {
                reads++
              }).pipe(Effect.andThen(base.readDirectoryEntries(dir))),
          }),
        ),
      )
      const layer = AppNodeBuilder.build(Shell.node, [
        EnvironmentHost.node.replace(EnvironmentHost.unavailableLayer),
        Location.node.replace(tempLocationLayer),
        Global.node.replace(tempGlobalLayer),
        Config.node.replace(Config.testLayer()),
        FSUtil.node.replace(
          Layer.provide(spyFs, AppNodeBuilder.build(FSUtil.node, [Global.node.replace(tempGlobalLayer)])),
        ),
      ])

      yield* Effect.gen(function* () {
        yield* Shell.Service
        yield* TestClock.adjust("2 hours")
        expect(reads).toBe(0)
      }).pipe(Effect.provide(layer))
    }),
  )

  /** A command's output of `size` bytes and its exit file, last changed `age` days ago. */
  const command = (fs: FSUtil.Interface, root: string, project: string, age: number, size = 100) =>
    Effect.gen(function* () {
      const at = new Date(Date.now() - age * 24 * 60 * 60 * 1_000)
      const output = path.join(root, Shell.DIRECTORY, project, `sh_${Identifier.create(false, at.getTime())}.out`)
      const exit = output.replace(/out$/, "exit")
      yield* fs.ensureDir(path.dirname(output))
      yield* fs.writeFileString(output, "x".repeat(size))
      yield* fs.writeFileString(exit, "{}")
      for (const file of [output, exit]) yield* fs.utimes(file, at, at)
      return { output, exit }
    })
  const stay = (fs: FSUtil.Interface, commands: ReadonlyArray<{ output: string; exit: string }>) =>
    Effect.forEach(commands, (item) => Effect.all([fs.exists(item.output), fs.exists(item.exit)])).pipe(
      Effect.map((found) => found.map(([output, exit]) => (output === exit ? output : "one of two"))),
    )

  it.live("past the space for all of them, the oldest commands go first, across projects", () =>
    withStore((fs, root) =>
      Effect.gen(function* () {
        const commands = [
          yield* command(fs, root, "first", 4, 1024 ** 2),
          yield* command(fs, root, "second", 3, 1024 ** 2),
          yield* command(fs, root, "first", 2, 1024 ** 2),
          yield* command(fs, root, "second", 1, 1024 ** 2),
        ]
        yield* Shell.cleanup({ space: 5 * 1024 ** 2 })
        expect(yield* stay(fs, commands)).toEqual([true, true, true, true])
        yield* Shell.cleanup({ space: 2.5 * 1024 ** 2 })
        expect(yield* stay(fs, commands)).toEqual([false, false, true, true])
      }),
    ),
  )

  it.live("a large output still being written takes no space from the others", () =>
    withStore((fs, root) =>
      Effect.gen(function* () {
        const large = yield* command(fs, root, "first", 0, 4 * 1024 ** 2)
        const small = [yield* command(fs, root, "first", 3), yield* command(fs, root, "second", 2)]
        yield* Shell.cleanup({ keep: new Set([large.output]), space: 1024 ** 2 })
        expect(yield* stay(fs, [large, ...small])).toEqual([true, true, true])
      }),
    ),
  )

  it.live("large outputs go before small ones, also when they are newer, and only as many as it takes", () =>
    withStore((fs, root) =>
      Effect.gen(function* () {
        const small = [yield* command(fs, root, "first", 5), yield* command(fs, root, "second", 4)]
        const large = [
          yield* command(fs, root, "first", 2, 2 * 1024 ** 2),
          yield* command(fs, root, "second", 1, 2 * 1024 ** 2),
        ]
        yield* Shell.cleanup({ space: 3 * 1024 ** 2 })
        expect(yield* stay(fs, [...small, ...large])).toEqual([true, true, false, true])
        yield* Shell.cleanup({ space: 1024 ** 2 })
        expect(yield* stay(fs, [...small, ...large])).toEqual([true, true, false, false])
      }),
    ),
  )

  it.live("a command still known keeps its files, whatever its age and the space", () =>
    withStore((fs, root) =>
      Effect.gen(function* () {
        const commands = [yield* command(fs, root, "first", 9), yield* command(fs, root, "first", 8)]
        yield* Shell.cleanup({ keep: new Set([commands[0]!.output]), space: 0 })
        expect(yield* stay(fs, commands)).toEqual([true, false])
      }),
    ),
  )

  it.live("removes expired output files across projects", () =>
    withStore((fs, root) =>
      Effect.gen(function* () {
        const first = path.join(root, Shell.DIRECTORY, "first")
        const second = path.join(root, Shell.DIRECTORY, "second")
        const old = path.join(first, "sh_0123456789abABCDEFGHIJKLMN.out")
        const recent = path.join(second, "sh_0123456789abNOPQRSTUVWXYZ0.out")
        const unrelated = path.join(first, "notes.out")
        yield* fs.ensureDir(first)
        yield* fs.ensureDir(second)
        yield* fs.writeFileString(old, "old")
        yield* fs.writeFileString(recent, "recent")
        yield* fs.writeFileString(unrelated, "unrelated")
        const expired = new Date(Date.now() - 8 * 24 * 60 * 60 * 1_000)
        yield* fs.utimes(old, new Date(), expired)
        yield* fs.utimes(unrelated, new Date(), expired)

        yield* Shell.cleanup()

        expect(yield* fs.exists(old)).toBe(false)
        expect(yield* fs.exists(recent)).toBe(true)
        expect(yield* fs.exists(unrelated)).toBe(true)
      }),
    ),
  )
})
