import { describe, expect } from "bun:test"
import { randomBytes } from "node:crypto"
import { Effect, Layer, Option, Schema } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Database } from "@opencode/core/database/database"
import { Environment, makeMemoryDriver } from "@opencode/core/environment/index"
import { Flag } from "@opencode/core/flag"
import path from "node:path"
import { Config } from "@opencode/core/config"
import { Document, type Entry, Info } from "@opencode/schema/config"
import { Global } from "@opencode/util/global"
import { Instructions } from "@opencode/core/instructions/index"
import { Join } from "@opencode/core/machine/join"
import { MachineCommand } from "@opencode/core/machine/command"
import { MachineInstructions } from "@opencode/core/machine/instructions"
import { Machines } from "@opencode/core/machine/machines"
import { MachineServerAccess } from "@opencode/core/machine/server-access"
import { Workspace } from "@opencode/core/workspace"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Location } from "@opencode/core/location"
import { AbsolutePath } from "@opencode/core/schema"
import { location } from "./fixture/location"
import { makeWorker } from "./fixture/machine-worker"
import { it } from "./lib/effect"
import { readInitial, readUpdate } from "./lib/instructions"

const machine = (name: string) => Machines.Info.make({ id: Environment.ID.make(name), status: { type: "offline" } })
const usable = (name: string) => ({ name, availability: "usable" })

/** The flags, and the config they read, which tells what a chat on a machine leaves out (`Config.machineSkipped`). */
const flag = (
  overrides: string,
  skipped?: () => MachineServerAccess.Skipped | undefined,
  entries: (config: string) => Entry[] = () => [],
) =>
  Flag.node.replace(
    skipped
      ? Layer.merge(
          Flag.testLayer([], { overrides }),
          Layer.mock(Config.Service, {
            // Global's config folder, as its layer finds it.
            entries: () => Effect.succeed(entries(process.env.OPENCODE_CONFIG_DIR ?? Global.Path.config)),
            machineSkipped: () => Effect.sync(skipped),
          }),
        )
      : Flag.testLayer([], { overrides }),
  )

/** The chat's Location: on this server, or on the machine `machine`. */
const on = (machine?: string) =>
  Location.node.replace(
    Layer.succeed(
      Location.Service,
      Location.Service.of({
        ...location(Location.Ref.make({ directory: AbsolutePath.make(machine ? `${machine}:/work` : "/work") })),
        ...(machine ? { directory: AbsolutePath.make("/work"), machine } : {}),
      }),
    ),
  )

const layer = (
  overrides: string,
  list: () => Machines.Info[],
  commanded: ReadonlyArray<string> = [],
  machine?: string,
  skipped?: () => MachineServerAccess.Skipped | undefined,
  entries?: (config: string) => Entry[],
  environment?: Environment.Interface,
  answered: (name: string) => boolean = () => true,
) =>
  AppNodeBuilder.build(MachineInstructions.node, [
    flag(overrides, skipped, entries),
    on(machine),
    ...(environment ? [Environment.node.replace(Layer.succeed(Environment.Service, environment))] : []),
    Machines.node.replace(
      Layer.mock(Machines.Service, {
        list: () => Effect.succeed(list()),
        caseInsensitive: () => undefined,
        configureRelays: () => {},
        transferPolicy: () => ({
          relayed: () => false,
          chunkBytes: () => Machines.relayPolicy(false, "public").chunkBytes,
          gateRead: (effect) => effect,
          gateWrite: (effect) => effect,
        }),
      }),
    ),
    MachineCommand.node.replace(
      Layer.mock(MachineCommand.Service, {
        service: "test",
        get: (id) => (commanded.includes(id) ? ["ssh", id] : undefined),
        state: () => undefined,
        answered,
        send: () => false,
        socket: () => {
          throw new Error("no machine socket in this test")
        },
      }),
    ),
  ])

const load = Effect.gen(function* () {
  const instructions = yield* MachineInstructions.Service
  return yield* instructions.load()
})

// Stands in for the rest of a session's baseline.
const other = Instructions.make<string>({
  key: Instructions.Key.make("test/other"),
  codec: Schema.toCodecJson(Schema.String),
  read: Effect.succeed("Other guidance"),
  render: { initial: (text) => text, changed: (_, text) => text },
})

describe("MachineInstructions", () => {
  it.effect("adds nothing to a session while the flag is off", () =>
    Effect.gen(function* () {
      const instructions = yield* load
      expect(yield* Instructions.read(instructions)).toEqual([
        { key: Instructions.Key.make("core/machines/v2"), value: Instructions.removed },
      ])

      const without = yield* readInitial(other)
      const combined = Instructions.combine([other, instructions])
      expect(yield* readInitial(combined)).toEqual(without)
      expect(yield* readUpdate(combined, without)).toEqual({ values: without.values, text: "", changed: false })
    }).pipe(Effect.provide(layer("-machines", () => [machine("gpu"), machine("pro")]))),
  )

  it.effect("suppresses machine instructions on a workspace sandbox while keeping them on bare server Locations", () =>
    Effect.gen(function* () {
      let sandboxLists = 0
      const sandbox = Environment.workspace(Workspace.ID.make("wrk_sandbox"), makeMemoryDriver())
      const sandboxInstructions = yield* load.pipe(
        Effect.provide(
          layer(
            "machines",
            () => {
              sandboxLists += 1
              return [machine("gpu"), machine("pro")]
            },
            [],
            undefined,
            undefined,
            undefined,
            sandbox,
          ),
        ),
      )
      expect(sandboxLists).toBe(0)
      expect((yield* Instructions.read(sandboxInstructions))[0]?.value).toBe(Instructions.removed)
      expect(yield* readInitial(sandboxInstructions)).toEqual({ values: {}, text: "" })

      const bareInitialized = yield* load.pipe(
        Effect.flatMap(readInitial),
        Effect.provide(
          layer(
            "machines",
            () => [machine("pro"), machine("box")],
            [],
            undefined,
            undefined,
            undefined,
            Environment.bare(),
          ),
        ),
      )
      expect(bareInitialized.values).toEqual({ "core/machines/v2": [usable("box"), usable("pro")] })
      expect(bareInitialized.text).toBe(
        [
          "Other machines are available: box, pro.",
          // openforge: what upstream adds here, the tools' own refusals say when it matters.
          "Name one in a path, as in box:/work/file, for the read, write, edit and patch tools, and as the shell tool's workdir to run a command there.",
        ].join("\n"),
      )
    }),
  )

  it.effect("adds nothing while there are no machines", () =>
    Effect.gen(function* () {
      const instructions = yield* load
      expect((yield* Instructions.read(instructions))[0]?.value).toBe(Instructions.removed)
      expect(yield* readInitial(instructions)).toEqual({ values: {}, text: "" })
    }).pipe(Effect.provide(layer("machines", () => []))),
  )

  it.effect("names the machines, sorted, with the first one in the example path", () =>
    Effect.gen(function* () {
      const initialized = yield* load.pipe(Effect.flatMap(readInitial))
      expect(initialized.values).toEqual({ "core/machines/v2": [usable("box"), usable("pro")] })
      expect(initialized.text).toBe(
        [
          "Other machines are available: box, pro.",
          "Name one in a path, as in box:/work/file, for the read, write, edit and patch tools, and as the shell tool's workdir to run a command there.",
        ].join("\n"),
      )
    }).pipe(Effect.provide(layer("machines", () => [machine("pro"), machine("box")]))),
  )

  it.effect("announces added and removed machines as deltas, then the removal of the last one", () => {
    let machines = [machine("gpu")]
    return Effect.gen(function* () {
      const initialized = yield* load.pipe(Effect.flatMap(readInitial))

      machines = [machine("gpu"), machine("pro")]
      const added = yield* readUpdate(yield* load, initialized)
      expect(added.text).toBe("New machines are available in addition to those previously listed:\npro")

      machines = [machine("pro")]
      const removed = yield* readUpdate(yield* load, added)
      expect(removed.text).toBe("The following machines are no longer available and must not be used: gpu.")
      expect(removed.values).toEqual({ "core/machines/v2": [usable("pro")] })

      machines = []
      const instructions = yield* load
      expect((yield* Instructions.read(instructions))[0]?.value).toBe(Instructions.removed)
      expect(yield* readUpdate(instructions, removed)).toEqual({
        values: {},
        text: "Other machines are no longer available. Do not use any previously listed machine.",
        changed: true,
      })
    }).pipe(Effect.provide(layer("machines", () => machines)))
  })

  it.effect("counts a machine reached by a command as usable while its link is down: it needs no join", () => {
    let status: Machines.Info["status"] = { type: "unpaired" }
    return Effect.gen(function* () {
      const initialized = yield* load.pipe(Effect.flatMap(readInitial))
      expect(initialized.values).toEqual({ "core/machines/v2": [usable("box")] })
      status = { type: "online", os: "linux", arch: "x64" }
      expect((yield* readUpdate(yield* load, initialized)).changed).toBe(false)
      status = { type: "unpaired" }
      expect((yield* readUpdate(yield* load, initialized)).changed).toBe(false)
    }).pipe(
      Effect.provide(
        layer("machines", () => [Machines.Info.make({ id: Environment.ID.make("box"), status })], ["box"]),
      ),
    )
  })

  it.effect("lists the real machines and appends nothing when one connects or its connection is lost", () =>
    Effect.gen(function* () {
      const machines = yield* Machines.Service
      const pro = yield* machines.add("pro")
      const id = yield* machines.add("gpu")
      // openforge: neither has joined, so neither has ever answered, and a chat isn't told of them.
      const waiting = yield* load.pipe(Effect.flatMap(readInitial))
      expect(waiting.text).toBe("")
      const invite = yield* machines.invite(id, { reach: [{ type: "url", url: "https://home.example" }] })
      yield* machines.join({ secret: Option.getOrThrow(Join.decode(invite)).secret, key: randomBytes(32) })
      const initialized = yield* load.pipe(Effect.flatMap(readInitial))
      expect(initialized.text).toBe(
        [
          "Other machines are available: gpu.",
          "Name one in a path, as in gpu:/work/file, for the read, write, edit and patch tools, and as the shell tool's workdir to run a command there.",
        ].join("\n"),
      )
      const unchanged = { values: initialized.values, text: "", changed: false }

      const worker = yield* makeWorker({ connect: (connection) => machines.connect(id, connection) })
      yield* worker.restore
      expect(yield* machines.list()).toEqual([
        Machines.Info.make({ id, status: { type: "online", os: "linux", arch: "x64" } }),
        Machines.Info.make({ id: pro, status: { type: "unpaired" } }),
      ])
      expect(yield* readUpdate(yield* load, initialized)).toEqual(unchanged)

      yield* worker.cut
      expect(yield* machines.list()).toEqual([
        Machines.Info.make({ id, status: { type: "offline" } }),
        Machines.Info.make({ id: pro, status: { type: "unpaired" } }),
      ])
      expect(yield* readUpdate(yield* load, initialized)).toEqual(unchanged)
    }).pipe(
      Effect.provide(
        AppNodeBuilder.build(LayerNode.group([Database.node, Machines.node, MachineInstructions.node]), [
          flag("machines"),
          on(),
        ]),
      ),
    ),
  )

  // A Mac stood in every chat's list for weeks and had never worked (workspace task 3qzcrk2j99w5).
  it.effect("names a machine from its first answer on: not before, and still while it is down", () => {
    let list = [machine("box"), machine("mac")]
    const worked = new Set(["box"])
    return Effect.gen(function* () {
      const initialized = yield* load.pipe(Effect.flatMap(readInitial))
      expect(initialized.values).toEqual({ "core/machines/v2": [usable("box")] })

      worked.add("mac")
      const told = yield* readUpdate(yield* load, initialized)
      expect(told.text).toBe("New machines are available in addition to those previously listed:\nmac")
      list = [
        Machines.Info.make({ id: Environment.ID.make("box"), status: { type: "online", os: "linux", arch: "x64" } }),
        Machines.Info.make({ id: Environment.ID.make("mac"), status: { type: "unpaired" } }),
      ]
      expect((yield* readUpdate(yield* load, told)).changed).toBe(false)
      // A chat begun while it is down starts as one begun while it is up.
      expect((yield* load.pipe(Effect.flatMap(readInitial))).values).toEqual(told.values)
    }).pipe(
      Effect.provide(
        layer(
          "machines",
          () => list,
          ["box", "mac"],
          undefined,
          undefined,
          undefined,
          undefined,
          (name) => worked.has(name),
        ),
      ),
    )
  })

  // A chat on a machine works there as if openforge ran there (spec remote-machines, section 3).
  it.effect("leaves out the machine a chat is on, which is not another machine to it", () =>
    Effect.gen(function* () {
      const initialized = yield* load.pipe(Effect.flatMap(readInitial))
      expect(initialized.values).toEqual({ "core/machines/v2": [usable("pro")] })
      expect(initialized.text).toStartWith("Other machines are available: pro.\n")
      expect(initialized.text).not.toContain("box")
    }).pipe(Effect.provide(layer("machines", () => [machine("box"), machine("pro")], ["box"], "box"))),
  )

  it.effect("adds nothing for a chat on the only machine", () =>
    Effect.gen(function* () {
      const instructions = yield* load
      expect((yield* Instructions.read(instructions))[0]?.value).toBe(Instructions.removed)
      expect(yield* readInitial(instructions)).toEqual({ values: {}, text: "" })
    }).pipe(Effect.provide(layer("machines", () => [machine("box")], ["box"], "box"))),
  )

  it.effect("tells a chat once told its own machine was another one that it works there, never that it is gone", () =>
    Effect.gen(function* () {
      // What a chat on box was told before: its own machine among the others.
      const before = { values: { "core/machines/v2": [usable("box"), usable("pro")] }, text: "" }
      const updated = yield* readUpdate(yield* load, before)
      expect(updated.values).toEqual({ "core/machines/v2": [usable("pro")] })
      expect(updated.text).toBe(
        [
          "The available machines have changed. This list supersedes the previous available machines list.",
          "This session works on box itself, so box is not another machine: its paths need no machine name.",
          "Other machines are available: pro.",
          "Name one in a path, as in pro:/work/file, for the read, write, edit and patch tools, and as the shell tool's workdir to run a command there.",
        ].join("\n"),
      )
      expect(updated.text).not.toContain("no longer available")

      const alone = { values: { "core/machines/v2": [usable("box")] }, text: "" }
      expect((yield* readUpdate(yield* load, alone)).text).toBe(
        [
          "The available machines have changed. This list supersedes the previous available machines list.",
          "This session works on box itself, so box is not another machine: its paths need no machine name.",
          "Other machines are available: pro.",
          "Name one in a path, as in pro:/work/file, for the read, write, edit and patch tools, and as the shell tool's workdir to run a command there.",
        ].join("\n"),
      )
    }).pipe(Effect.provide(layer("machines", () => [machine("box"), machine("pro")], ["box"], "box"))),
  )

  it.effect("tells a chat on its only machine, once told it was another one, that it works there", () =>
    Effect.gen(function* () {
      const before = { values: { "core/machines/v2": [usable("box")] }, text: "" }
      expect(yield* readUpdate(yield* load, before)).toEqual({
        values: {},
        text: "This session works on box itself, so box is not another machine: its paths need no machine name. No other machines are available.",
        changed: true,
      })
    }).pipe(Effect.provide(layer("machines", () => [machine("box")], ["box"], "box"))),
  )

  // The service's own computer is closed to a chat on a machine (the spec's change of 2026-12-05), so what its project's
  // config names that would run there is left out, and the chat is told.
  it.effect("tells a chat on a machine what its project's config names that it leaves out, and when that goes", () => {
    let skipped: MachineServerAccess.Skipped | undefined = {
      plugins: ["file:///opt/marker", "some-plugin"],
      providers: ["elsewhere"],
      servers: [],
      references: ["upstream"],
      settings: ["worktree"],
    }
    return Effect.gen(function* () {
      const initialized = yield* load.pipe(Effect.flatMap(readInitial))
      expect(initialized.text).toBe(
        'This project\'s config names plugins (file:///opt/marker, some-plugin), providers (elsewhere), git references (upstream) and settings (worktree), which would run on or act from the computer openforge runs on. That computer is closed to this chat on box, so they are left out. The install\'s config opens it with "machines": { "server_access": true }.',
      )
      skipped = MachineServerAccess.skipped()
      expect(yield* readUpdate(yield* load, initialized)).toEqual({
        values: {},
        text: "This project's config no longer names anything this chat leaves out.",
        changed: true,
      })
    }).pipe(
      Effect.provide(
        layer(
          "machines",
          () => [machine("box")],
          ["box"],
          "box",
          () => skipped,
        ),
      ),
    )
  })

  it.effect("tells a chat on this server nothing of the sort", () =>
    Effect.gen(function* () {
      const initialized = yield* load.pipe(Effect.flatMap(readInitial))
      expect(Object.keys(initialized.values)).toEqual(["core/machines/v2"])
      expect(initialized.text).not.toContain("left out")
    }).pipe(
      Effect.provide(
        layer(
          "machines",
          () => [machine("box")],
          [],
          undefined,
          () => ({
            ...MachineServerAccess.skipped(),
            plugins: ["some-plugin"],
          }),
        ),
      ),
    ),
  )

  // Workspace spec `docs/specs/enter-remote-folder.md`, section 9: a home that stands for a folder on a machine is closed
  // as a chat on that machine was, so it is told the same.
  it.effect("tells a chat at a home that stands for a folder on a machine what its project's config leaves out", () =>
    Effect.gen(function* () {
      const initialized = yield* load.pipe(Effect.flatMap(readInitial))
      expect(initialized.text).toContain("plugins (some-plugin)")
      expect(initialized.text).toContain("left out")
    }).pipe(
      Effect.provide(
        layer(
          "machines",
          () => [machine("box")],
          [],
          undefined,
          () => ({ ...MachineServerAccess.skipped(), plugins: ["some-plugin"] }),
          (config) => [
            new Document({
              type: "document",
              path: AbsolutePath.make(path.join(config, "opencode.json")),
              info: new Info({ machines: { homes: { "/work": "box:/root/app" } } }),
            }),
          ],
        ),
      ),
    ),
  )
})
