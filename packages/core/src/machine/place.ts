export * as MachinePlace from "./place.js"

import { CrossSpawnSpawner } from "@opencode/util/cross-spawn-spawner"
import { makeGlobalNode, makeLocationNode } from "@opencode/util/effect/app-node"
import type { LayerNode } from "@opencode/util/effect/layer-node"
import { filesystem } from "@opencode/util/effect/app-node-platform"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Glob } from "@opencode/util/glob"
import { AppProcess } from "@opencode/util/process"
import { and, eq, isNotNull, sql } from "drizzle-orm"
import { posix } from "node:path"
import {
  ByteSize,
  Cache,
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  PlatformError,
  Queue,
  Scope,
  Stream,
} from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { Bus } from "../bus.js"
import { Database } from "../database/database.js"
import { EnvironmentHost } from "../environment/host.js"
import { Environment } from "../environment/index.js"
import { Failed, NotFound, WrongKind, type FileInfo, type Files } from "../environment/files.js"
import { Watcher } from "../filesystem/watcher.js"
import { Git } from "../git.js"
import { Location } from "../location.js"
import { Project } from "../project.js"
import { ProjectTable, upsertProject } from "../project/sql.js"
import { RipgrepBinary } from "../ripgrep/binary.js"
import { AbsolutePath } from "../schema.js"
import { MachineCommand } from "./command.js"
import { MachinePlacePath } from "./place-path.js"

export const { parse, format, isMachinePath } = MachinePlacePath

/** What a Location on a machine is, worked out on the machine. */
export interface Resolved {
  readonly directory: AbsolutePath
  readonly machine: Environment.ID
  readonly project: { readonly id: Project.ID; readonly directory: AbsolutePath; readonly canonical: AbsolutePath }
  readonly vcs?: Project.Vcs
  readonly remote?: string
}

/** The global services a Location on a machine stands on instead of the service's own, for that machine. */
export type Services =
  | FSUtil.Service
  | AppProcess.Service
  | Git.Service
  | RipgrepBinary.Service
  | Watcher.Service
  | Global.Service

export interface Interface {
  /** The machine-backed services the Location's services are built on: files, processes, git, ripgrep, watching, `~`. */
  readonly services: (machine: Environment.ID) => Effect.Effect<Context.Context<Services>, MachineCommand.Unreachable>
  /** The Location's environment: the machine's, except inside the service's own folders. */
  readonly environment: (machine: Environment.ID) => Effect.Effect<Environment.Interface>
  /** Resolves the Location's project on the machine by the rules a local one follows, and records it. */
  readonly resolve: (
    machine: Environment.ID,
    directory: string,
  ) => Effect.Effect<Resolved | undefined, MachineCommand.Unreachable>
  /**
   * Where a chat in `from` moves when asked for `to` (`session move`), when either is on a machine: `to` named on its
   * machine, or a path on `from`'s machine (`~` its home there). Undefined when both are this computer's.
   */
  readonly destination: (
    from: string,
    to: string,
  ) => Effect.Effect<
    | undefined
    | { readonly _tag: "missing" | "file" | "unreachable"; readonly directory: AbsolutePath }
    | { readonly _tag: "found"; readonly directory: AbsolutePath; readonly resolved: Resolved },
    never
  >
}

export class Service extends Context.Service<Service, Interface>()("@opencode/MachinePlace") {}

interface Machine {
  readonly services: Context.Context<Services>
  readonly project: Project.Interface
  readonly fs: FSUtil.Interface
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const commands = yield* MachineCommand.Service
    const global = yield* Global.Service
    const local = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const watcher = yield* Watcher.Service
    const db = (yield* Database.Service).db
    const shared = yield* Effect.context<Bus.Service | EnvironmentHost.Service | Database.Service>()
    const scope = yield* Effect.scope
    const roots = MachinePlacePath.roots(global)
    const here = Environment.local(spawner)

    // Machines reached by a command: their environment waits for the link, as a call does.
    const environment = Effect.fnUntraced(function* (id: Environment.ID) {
      const machine = yield* commands.environment(id)
      return route(machine ?? Environment.unavailable(id, new Error(`no machine named ${id}`)), here, roots)
    })

    const machines = yield* Cache.make({
      capacity: 64,
      lookup: Effect.fnUntraced(function* (id: Environment.ID) {
        const hello = yield* commands.ready(id)
        const place = yield* environment(id)
        const fileSystem = files(place, local, roots, id)
        const fs = yield* Layer.build(Layer.fresh(FSUtil.layer)).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.map((context) => Context.get(context, FSUtil.Service)),
        )
        // Globs run on the machine, where its files are; the service's own folders stay local.
        const scan = (pattern: string, options: Glob.Options = {}) =>
          !options.cwd || MachinePlacePath.inside(roots, options.cwd)
            ? fs.scan(pattern, options)
            : commands.call(id, { call: "glob", pattern, options }).pipe(
                Effect.map((found) => (typeof found === "string" ? [found] : [...found])),
                Effect.mapError((cause) => new FSUtil.FileSystemError({ method: "glob", cause })),
              )
        const globUp = Effect.fnUntraced(function* (pattern: string, start: string, stop?: string) {
          const found: string[] = []
          for (let current = start; ; current = posix.dirname(current)) {
            found.push(
              ...(yield* scan(pattern, { cwd: current, absolute: true, include: "file", dot: true }).pipe(
                Effect.orElseSucceed(() => []),
              )),
            )
            if ((stop && current === stop) || posix.dirname(current) === current) return found
          }
        })
        const machineFs = FSUtil.Service.of({ ...fs, scan, globUp })
        const processes = yield* Layer.build(Layer.fresh(AppProcess.layer)).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, place.spawner),
          Effect.map((context) => Context.get(context, AppProcess.Service)),
        )
        // What the Location's services start: in one of the machine's folders it runs there (git, formatters, a
        // command's shell); with no folder, or in the service's own, it is the service's (a provider's or an
        // integration's login helper).
        const routed = yield* Layer.build(Layer.fresh(AppProcess.layer)).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) => {
              const cwd = folder(command)
              return cwd && !MachinePlacePath.inside(roots, cwd) ? place.spawner.spawn(command) : spawner.spawn(command)
            }),
          ),
          Effect.map((context) => Context.get(context, AppProcess.Service)),
        )
        const git = yield* Layer.build(Layer.fresh(Git.layer)).pipe(
          Effect.provideService(FSUtil.Service, machineFs),
          Effect.provideService(AppProcess.Service, processes),
          Effect.map((context) => Context.get(context, Git.Service)),
        )
        const project = yield* Layer.build(Layer.fresh(Project.layer)).pipe(
          Effect.provideService(FSUtil.Service, machineFs),
          Effect.provideService(Git.Service, git),
          Effect.provideService(AppProcess.Service, processes),
          Effect.provide(shared),
          Effect.map((context) => Context.get(context, Project.Service)),
        )
        const services = Context.make(FSUtil.Service, machineFs).pipe(
          Context.add(AppProcess.Service, routed),
          Context.add(Git.Service, git),
          Context.add(
            RipgrepBinary.Service,
            RipgrepBinary.Service.of({
              filepath: place.rg
                ? place.rg.pipe(Effect.mapError((cause) => new Error(`${id} has no ripgrep`, { cause })))
                : Effect.fail(new Error(`${id} has no ripgrep`)),
            }),
          ),
          Context.add(Watcher.Service, watched(id, commands, watcher, roots)),
          // `~` is the machine's: the remote user's ~/.claude, ~/.agents and the paths their settings name.
          Context.add(Global.Service, Global.Service.of({ ...global, home: hello.home })),
        )
        return { services, project, fs: machineFs } satisfies Machine
      }, Scope.provide(scope)),
    })

    const resolve = Effect.fn("MachinePlace.resolve")(function* (id: Environment.ID, directory: string) {
      const machine = yield* Cache.get(machines, id)
      if (!(yield* machine.fs.isDir(directory))) return undefined
      const resolved = yield* machine.project.resolve(AbsolutePath.make(directory), { persist: false })
      const canonical = AbsolutePath.make(format(id, resolved.canonical))
      yield* upsertProject(db, { id: resolved.id, canonical, vcs: resolved.vcs }).pipe(Effect.orDie)
      yield* db
        .update(ProjectTable)
        .set({ time_archived: null, time_updated: sql`${ProjectTable.time_updated}` })
        .where(and(eq(ProjectTable.id, resolved.id), isNotNull(ProjectTable.time_archived)))
        .run()
        .pipe(Effect.orDie)
      return {
        directory: AbsolutePath.make(directory),
        machine: id,
        project: { id: resolved.id, directory: resolved.directory, canonical: resolved.canonical },
        ...(resolved.vcs ? { vcs: resolved.vcs } : {}),
        ...(resolved.remote ? { remote: resolved.remote } : {}),
      } satisfies Resolved
    })

    return Service.of({
      services: (id) => Cache.get(machines, id).pipe(Effect.map((machine) => machine.services)),
      environment,
      resolve,
      destination: Effect.fn("MachinePlace.destination")(function* (from, to) {
        const named = parse(to)
        const source = parse(from)
        if (!named && !source) return undefined
        const target = named ?? { machine: source!.machine, path: to }
        const id = Environment.ID.make(target.machine)
        const outcome = yield* Effect.gen(function* () {
          const machine = yield* Cache.get(machines, id)
          const home = Context.get(machine.services, Global.Service).home
          const path =
            target.path === "~"
              ? home
              : target.path.startsWith("~/")
                ? posix.join(home, target.path.slice(2))
                : posix.resolve(named ? "/" : source!.path, target.path)
          const directory = AbsolutePath.make(format(target.machine, path))
          // openforge: a folder there with the path of one of the service's own folders would be read on this computer
          // (`files`), and its commands run here (`routed`), so no chat is placed in one.
          if (MachinePlacePath.inside(roots, path)) return { _tag: "unreachable" as const, directory }
          const info = yield* machine.fs.stat(path).pipe(Effect.option)
          if (Option.isNone(info)) return { _tag: "missing" as const, directory }
          if (info.value.type !== "Directory") return { _tag: "file" as const, directory }
          const resolved = yield* resolve(id, path)
          if (!resolved) return { _tag: "missing" as const, directory }
          return { _tag: "found" as const, directory, resolved }
        }).pipe(
          Effect.catchTag("Machine.Unreachable", () =>
            Effect.succeed({
              _tag: "unreachable" as const,
              directory: AbsolutePath.make(format(target.machine, named ? target.path : to)),
            }),
          ),
        )
        return outcome
      }),
    })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [
    MachineCommand.node,
    Global.node,
    filesystem,
    CrossSpawnSpawner.node,
    Watcher.node,
    Database.node,
    Bus.node,
    EnvironmentHost.node,
  ],
})

/** A Location on a machine: its project resolved there, its directory the machine's own path. */
export const locationNode = (ref: Location.Ref) =>
  makeLocationNode({
    service: Location.Service,
    layer: Layer.effect(
      Location.Service,
      Effect.gen(function* () {
        const place = parse(ref.directory)
        if (!place) return yield* Effect.die(new Error(`${ref.directory} is not on a machine`))
        const places = yield* Service
        const machine = Environment.ID.make(place.machine)
        const directory = AbsolutePath.make(place.path)
        // A folder that is not there gets no project row: the Location's file system refuses it, as a local one's does.
        const resolved = yield* places.resolve(machine, place.path).pipe(Effect.orDie)
        return Location.Service.of(
          resolved ?? {
            directory,
            machine,
            project: { id: Project.directoryID(ref.directory), directory, canonical: directory },
          },
        )
      }),
    ),
    deps: [node],
  })

/** The environment of a Location on a machine (`route`). */
export const environmentNode = makeLocationNode({
  service: Environment.Service,
  layer: Layer.effect(
    Environment.Service,
    Effect.gen(function* () {
      const location = yield* Location.Service
      const places = yield* Service
      if (!location.machine) return yield* Effect.die(new Error(`${location.directory} is not on a machine`))
      return Environment.Service.of(yield* places.environment(Environment.ID.make(location.machine)))
    }),
  ),
  deps: [Location.node, node],
})

/** The host a Location on a machine is built on: the service's, with the machine's `Services` in place of its own. */
export const host = (ref: Location.Ref, host: LayerNode.Host) =>
  Effect.gen(function* () {
    const place = parse(ref.directory)
    if (!place) return host
    const places = Context.get(host.context as Context.Context<Service>, Service)
    const services = yield* places.services(Environment.ID.make(place.machine)).pipe(Effect.orDie)
    return { ...host, context: Context.merge(host.context, services) as typeof host.context }
  })

const folder = (command: ChildProcess.Command): string | undefined =>
  ChildProcess.isStandardCommand(command) ? command.options.cwd : folder(command.left)

/** The machine's environment, except that a path inside the service's own folders is the service's. */
export const route = (
  machine: Environment.Interface,
  local: Environment.Interface,
  roots: ReadonlyArray<string>,
): Environment.Interface => {
  const pick = (file: string) => (MachinePlacePath.inside(roots, file) ? local.files : machine.files)
  const files: Files = {
    read: (file, range) => pick(file).read(file, range),
    write: (file, bytes) => pick(file).write(file, bytes),
    stat: (file) => pick(file).stat(file),
    list: (file) => pick(file).list(file),
    remove: (file) => pick(file).remove(file),
    mkdir: (file) => pick(file).mkdir(file),
    append: (file, bytes) => pick(file).append(file, bytes),
    move: (from, to) =>
      pick(from) === pick(to)
        ? pick(from).move(from, to)
        : pick(from)
            .read(from)
            .pipe(
              Effect.flatMap((read) => pick(to).write(to, read.bytes)),
              Effect.andThen(pick(from).remove(from)),
              Effect.catchTag("Environment.WrongKind", (error) =>
                Effect.fail(
                  new Failed({ path: from, cause: new Error(`cannot move a ${error.actual} between computers`) }),
                ),
              ),
            ),
    realpath: (file) => {
      const target = pick(file)
      return target.realpath ? target.realpath(file) : Effect.succeed(file)
    },
    ...(machine.files.stream ? { stream: machine.files.stream } : {}),
  }
  return {
    ...machine,
    files,
    get path() {
      return machine.path
    },
    get shell() {
      return machine.shell
    },
  }
}

const platform = (method: string, path: string, cause: unknown) => {
  if (cause instanceof NotFound)
    return PlatformError.systemError({ _tag: "NotFound", module: "FileSystem", method, pathOrDescriptor: path })
  if (cause instanceof WrongKind)
    return PlatformError.systemError({
      _tag: "BadResource",
      module: "FileSystem",
      method,
      pathOrDescriptor: path,
      description: `${path} is a ${cause.actual}`,
    })
  const inner = cause instanceof Failed ? cause.cause : cause
  return PlatformError.systemError({
    _tag: "Unknown",
    module: "FileSystem",
    method,
    pathOrDescriptor: path,
    description: inner instanceof Error ? inner.message : String(inner),
    cause: inner,
  })
}

const info = (file: FileInfo): FileSystem.File.Info => ({
  type:
    file.type === "file"
      ? "File"
      : file.type === "directory"
        ? "Directory"
        : file.type === "symlink"
          ? "SymbolicLink"
          : "Unknown",
  mtime: file.mtimeMs > 0 ? Option.some(new Date(file.mtimeMs)) : Option.none(),
  atime: Option.none(),
  birthtime: Option.none(),
  dev: 0n,
  ino: Option.none(),
  mode: file.type === "directory" ? 0o755 : 0o644,
  nlink: Option.none(),
  uid: Option.none(),
  gid: Option.none(),
  rdev: Option.none(),
  size: ByteSize.bytes(file.size),
  blksize: Option.none(),
  blocks: Option.none(),
})

/**
 * Effect's `FileSystem` on a Location's environment, so `FSUtil` and what is built on it read the machine: inside the
 * service's own folders it is the service's own file system, as everywhere else in the service.
 */
const files = (
  place: Environment.Interface,
  local: FileSystem.FileSystem,
  roots: ReadonlyArray<string>,
  id: Environment.ID,
): FileSystem.FileSystem => {
  const own = (file: string) => MachinePlacePath.inside(roots, file)
  const fail = (method: string, file: string) => (cause: unknown) => Effect.fail(platform(method, file, cause))
  const unsupported = (method: string, file: string) =>
    Effect.fail(
      PlatformError.systemError({
        _tag: "Unknown",
        module: "FileSystem",
        method,
        pathOrDescriptor: file,
        description: `${method} is not available on ${id}`,
      }),
    )
  const follow = (file: string) =>
    place.files
      .stat(file)
      .pipe(
        Effect.flatMap((found) =>
          found.type === "symlink" && place.files.realpath
            ? place.files.realpath(file).pipe(Effect.flatMap((target) => place.files.stat(target)))
            : Effect.succeed(found),
        ),
      )
  const run = (method: string, file: string, argv: [string, ...string[]]) =>
    place.spawner
      .exitCode(ChildProcess.make(argv[0], argv.slice(1), { cwd: "/" }))
      .pipe(
        Effect.flatMap((code) =>
          code === 0
            ? Effect.void
            : Effect.fail(platform(method, file, new Error(`${argv[0]} exited with code ${code}`))),
        ),
      )
  return FileSystem.make({
    access: (file, options) =>
      own(file) ? local.access(file, options) : follow(file).pipe(Effect.asVoid, Effect.catch(fail("access", file))),
    copy: (from, to, options) =>
      own(from) && own(to) ? local.copy(from, to, options) : run("copy", from, ["cp", "-R", from, to]),
    copyFile: (from, to) =>
      own(from) && own(to)
        ? local.copyFile(from, to)
        : place.files.read(from).pipe(
            Effect.flatMap((read) => place.files.write(to, read.bytes)),
            Effect.catch(fail("copyFile", from)),
          ),
    chmod: (file, mode) =>
      own(file) ? local.chmod(file, mode) : run("chmod", file, ["chmod", mode.toString(8), file]),
    chown: (file, uid, gid) =>
      own(file) ? local.chown(file, uid, gid) : run("chown", file, ["chown", `${uid}:${gid}`, file]),
    link: (from, to) => (own(to) ? local.link(from, to) : run("link", to, ["ln", from, to])),
    lstat: (file) =>
      own(file) ? local.lstat(file) : place.files.stat(file).pipe(Effect.map(info), Effect.catch(fail("lstat", file))),
    makeDirectory: (file, options) =>
      own(file)
        ? local.makeDirectory(file, options)
        : place.files.mkdir(file).pipe(Effect.catch(fail("makeDirectory", file))),
    makeTempDirectory: local.makeTempDirectory,
    makeTempDirectoryScoped: local.makeTempDirectoryScoped,
    makeTempFile: local.makeTempFile,
    makeTempFileScoped: local.makeTempFileScoped,
    open: (file, options) => (own(file) ? local.open(file, options) : unsupported("open", file)),
    readDirectory: (file, options) =>
      own(file)
        ? local.readDirectory(file, options)
        : place.files.list(file).pipe(
            Effect.map((entries) => entries.map((entry) => entry.name)),
            Effect.catch(fail("readDirectory", file)),
          ),
    readDirectoryEntries: (file) =>
      own(file)
        ? local.readDirectoryEntries(file)
        : place.files.list(file).pipe(
            Effect.map((entries) =>
              entries.map((entry) => ({
                name: entry.name,
                type: info({ type: entry.type, size: 0, mtimeMs: 0 }).type,
              })),
            ),
            Effect.catch(fail("readDirectoryEntries", file)),
          ),
    readFile: (file) =>
      own(file)
        ? local.readFile(file)
        : place.files.read(file).pipe(
            Effect.map((read) => read.bytes),
            Effect.catch(fail("readFile", file)),
          ),
    readLink: (file) => (own(file) ? local.readLink(file) : unsupported("readLink", file)),
    realPath: (file) =>
      own(file)
        ? local.realPath(file)
        : (place.files.realpath ?? ((value: string) => Effect.succeed(value)))(file).pipe(
            Effect.catch(fail("realPath", file)),
          ),
    remove: (file, options) =>
      own(file) ? local.remove(file, options) : place.files.remove(file).pipe(Effect.catch(fail("remove", file))),
    rename: (from, to) =>
      own(from) && own(to)
        ? local.rename(from, to)
        : place.files.move(from, to).pipe(Effect.catch(fail("rename", from))),
    stat: (file) =>
      own(file) ? local.stat(file) : follow(file).pipe(Effect.map(info), Effect.catch(fail("stat", file))),
    symlink: (from, to) => (own(to) ? local.symlink(from, to) : run("symlink", to, ["ln", "-s", from, to])),
    truncate: (file, length) =>
      own(file) ? local.truncate(file, length) : run("truncate", file, ["truncate", "-s", String(length ?? 0), file]),
    utimes: (file, atime, mtime) => (own(file) ? local.utimes(file, atime, mtime) : unsupported("utimes", file)),
    watch: (file, options) => (own(file) ? local.watch(file, options) : Stream.empty),
    writeFile: (file, data, options) =>
      own(file)
        ? local.writeFile(file, data, options)
        : place.files.write(file, data).pipe(Effect.catch(fail("writeFile", file))),
  })
}

/**
 * The watcher of a Location on a machine: the worker watches the machine's paths and sends what changed; the
 * service's own folders are watched here.
 */
const watched = (
  id: Environment.ID,
  commands: MachineCommand.Interface,
  local: Watcher.Interface,
  roots: ReadonlyArray<string>,
): Watcher.Interface => ({
  subscribe: (input, onReady) => {
    if (MachinePlacePath.inside(roots, input.path)) return local.subscribe(input, onReady)
    return Effect.succeed(
      Stream.callback<Watcher.Update>((queue) =>
        commands
          .watch(
            id,
            {
              target: input.path,
              kind: input.type,
              names: input.type === "entries" ? [...input.names] : [],
              ignore: input.type === "directory" ? [...(input.ignore ?? [])] : [],
            },
            (events) => events.forEach((event) => Queue.offerUnsafe(queue, { type: event.type, path: event.path })),
          )
          .pipe(Effect.andThen(onReady ?? Effect.void)),
      ),
    )
  },
})
