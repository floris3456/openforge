import { EOL, homedir, hostname } from "node:os"
import path from "node:path"
import { Service } from "@opencode/client/effect/service"
import { Attention } from "@opencode/schema/attention"
import { Product } from "@opencode/schema/product"
import { Effect, FileSystem, Option, Schema } from "effect"
import { Commands } from "../commands"
import { Config } from "../../config"
import { Runtime } from "../../framework/runtime"
import { ReleaseLayout } from "../../upgrade/layout"
import { Updater } from "../../upgrade/updater"
import { ServiceConfig } from "../../services/service-config"
import { errorMessage } from "../../util/error"
import { Install } from "../../notify/install"
import type { Follow } from "../../notify/follow"
import type { Keys } from "../../notify/keys"
import { Global } from "@opencode/util/global"
import { OomRank } from "@opencode/util/oom-rank"

// `openforge notify [<ssh-target>]`: plays the notification sounds of one service's chats on this machine, and with
// --desktop shows its notifications here. The service is never started: notify waits for one.

export default Runtime.handler(
  Commands.commands.notify,
  Effect.fn("cli.notify")(function* (input) {
    const target = Option.getOrUndefined(input.target)
    const via = Option.getOrUndefined(input.via)
    const test = Option.getOrUndefined(input.test)
    // `--test question` leaves `question` as the ssh target: the event goes after an equals sign.
    if (target !== undefined && (Attention.testKinds as readonly string[]).includes(target))
      return yield* Effect.fail(
        new Error(`"${target}" would be the ssh target; give the test's event after an equals sign: --test=${target}`),
      )
    if (target !== undefined && via !== undefined)
      return yield* Effect.fail(new Error("Give an ssh target or --via, not both"))
    if (input.relay && (target !== undefined || via !== undefined))
      return yield* Effect.fail(new Error("--relay follows this machine's service; it takes no ssh target or --via"))
    if (input.clipboard && !input.install) return yield* Effect.fail(new Error("--clipboard goes with --install"))
    if (input.clipboard && input.noClipboard)
      return yield* Effect.fail(new Error("Give --clipboard or --no-clipboard, not both"))
    if (Option.isSome(input.find)) {
      if (!input.install || target !== undefined || via !== undefined)
        return yield* Effect.fail(new Error("--find goes with --install, in place of an ssh target or --via"))
      return yield* found(input, input.find.value)
    }
    if (input.install || input.uninstall) return yield* service(input, target, via)
    OomRank.takeBack()

    const { Follow } = yield* Effect.promise(() => import("../../notify/follow"))
    const { Relay } = yield* Effect.promise(() => import("../../notify/relay"))
    const { Front } = yield* Effect.promise(() => import("../../notify/front"))
    const run = Effect.runPromiseWith(yield* Effect.context<FileSystem.FileSystem>())
    const registration = (yield* ServiceConfig.options()).file
    // Found through its registration file and asked how it is, never started: following alone is no reason to run one.
    const discover = async () => {
      const info = Option.getOrUndefined(
        decodeRegistration(
          await Bun.file(registration)
            .text()
            .catch(() => ""),
        ),
      )
      if (info === undefined) return undefined
      return run(Service.incumbent({ file: registration, url: info.url }))
    }

    if (input.relay) {
      const write = (line: typeof Relay.Line.Encoded) => process.stdout.write(Relay.encode(line))
      const send = Relay.createSender(write, (file) => Bun.file(file).bytes())
      write({ type: "hello", version: Relay.VERSION, at: `${hostname()}:${homedir()}` })
      return yield* Effect.promise((signal) => {
        // The player went away: ssh, or the --via command, closed this end's stdin, or the player stopped saying it
        // is there. OPENFORGE_RELAY_QUIET_MS shortens the wait for tests.
        const gone = new AbortController()
        const clipboard = Relay.clipboard(write)
        const fronts = Front.held((word) => void process.stdout.write(Relay.front(word)))
        void Relay.playerGone(
          Bun.stdin.stream(),
          Number(process.env.OPENFORGE_RELAY_QUIET_MS) || Relay.PLAYER_QUIET_MS,
          (line) => {
            if (line.type === "front") return fronts.set(Front.wordOf(line))
            clipboard.said(line)
          },
        ).then(() => gone.abort())
        process.stdout.on("error", () => gone.abort())
        const alive = setInterval(() => write({ type: "alive" }), Relay.ALIVE_MS)
        return clipboard
          .player()
          .then(() =>
            Follow.local(
              {
                desktop: input.desktop,
                test,
                discover,
                registration,
                say: (text) => write({ type: "status", text }),
                debug: input.verbose ? (text) => write({ type: "debug", text }) : () => {},
                following: (url, version) => write({ type: "following", url, version }),
                occurrence: (occurrence, isTest) =>
                  void send({ occurrence, ...(isTest ? { test: true as const } : {}) }),
                clipboard: clipboard.control(),
                browser: clipboard.browser(),
                fronts,
              },
              AbortSignal.any([signal, gone.signal]),
            ),
          )
          .finally(() => clearInterval(alive))
      })
    }

    const { Handover } = yield* Effect.promise(() => import("../../notify/handover"))
    const { Desktop } = yield* Effect.promise(() => import("../../notify/desktop"))
    const { Player } = yield* Effect.promise(() => import("../../notify/player"))
    const { Once } = yield* Effect.promise(() => import("../../notify/once"))
    const { Speaker } = yield* Effect.promise(() => import("../../notify/speaker"))
    // The TUI's own built-in sounds, from this install.
    const { SOUND_FILES } = yield* Effect.promise(() => import("@opencode/tui/attention"))
    const log = (line: string) => process.stdout.write(`${clock()} ${line}${EOL}`)
    const debug = input.verbose ? log : () => {}
    // A stand-in says nothing of its own: the player it stands in for does.
    const say = input.standIn ? debug : log
    const desktop = input.desktop ? Desktop.notifier() : undefined
    if (desktop !== undefined && "error" in desktop) log(`Desktop notifications are off: ${desktop.error}.`)
    const show = desktop !== undefined && "show" in desktop ? desktop.show : undefined
    const speaker = Option.match(input.soundCommand, {
      onNone: () => Speaker.openTui(),
      onSome: (command) => Speaker.command(Relay.via(command)),
    })
    const route = target !== undefined ? { target } : via !== undefined ? { via: Relay.via(via) } : undefined
    const label = target ?? via ?? "this machine"
    const global = yield* Global.Service
    const installRoute: Install.Route =
      target !== undefined
        ? { type: "ssh", target }
        : via !== undefined
          ? { type: "via", command: Relay.via(via) }
          : { type: "local" }
    const handover = Handover.file(global, installRoute)
    // The release this player restarts on, once it is installed.
    const restarting = { on: undefined as string | undefined }
    // Custom sound files the relay sent along; on this machine they are read from disk.
    const files = new Map<string, Uint8Array | Error>()
    const player = Player.create({
      play: Speaker.player({
        speaker,
        volume: input.volume,
        builtin: (id) => SOUND_FILES[id],
        custom:
          route === undefined
            ? (file) => Bun.file(file).bytes()
            : async (file) => {
                const sent = files.get(file)
                if (sent instanceof Error) throw sent
                if (sent === undefined) throw new Error(`${label} did not send it`)
                return sent
              },
      }),
      show,
      log,
      debug,
      first: Once.shared(path.join(global.state, "told")),
    })
    // The one that shows notifications here is at the person's desktop. A stand-in reads it as well: a paste may
    // come while the player restarts.
    const config = yield* Config.Service
    const { pastesFromElsewhere, watchConfigFile } = yield* Effect.promise(() => import("@opencode/tui/config"))
    const mayPaste = input.desktop && !input.noClipboard
    const clipboardState = {
      active: false,
      keys: undefined as Keys.Watch | undefined,
      clipboard: undefined as (Follow.ClipboardOf & { readonly dispose: () => void }) | undefined,
    }
    const listeners = new Set<(next: Follow.ClipboardOf | undefined) => void>()
    const notifyClipboard = (next: Follow.ClipboardOf | undefined) => {
      for (const listener of listeners) listener(next)
    }
    const applyClipboard = async (next: boolean) => {
      if (next === clipboardState.active) return
      if (!next) {
        clipboardState.active = false
        clipboardState.clipboard?.dispose()
        clipboardState.clipboard = undefined
        clipboardState.keys?.close()
        clipboardState.keys = undefined
        notifyClipboard(undefined)
        debug("Clipboard paste turned off in cli.json.")
        return
      }
      clipboardState.active = true
      const { PlayerClipboard } = await import("../../notify/clipboard")
      const { Keys } = await import("../../notify/keys")
      const { DesktopSession } = await import("../../notify/session")
      const keys = await Keys.watch()
      if (!clipboardState.active) {
        keys?.close()
        return
      }
      clipboardState.keys = keys
      clipboardState.clipboard = PlayerClipboard.create({
        route,
        keys,
        desktop: () => DesktopSession.refresh(input.installed || input.standIn),
      })
      notifyClipboard(clipboardState.clipboard)
      debug("Clipboard paste turned on in cli.json.")
    }
    if (mayPaste && pastesFromElsewhere(yield* config.get())) yield* Effect.promise(() => applyClipboard(true))
    const clipboardControl: Follow.ClipboardControl | undefined = mayPaste
      ? {
          get: () => clipboardState.clipboard,
          onChange(listener) {
            listeners.add(listener)
            return () => listeners.delete(listener)
          },
        }
      : undefined
    const runConfig = Effect.runPromiseWith(yield* Effect.context<FileSystem.FileSystem | Config.Service>())
    let configReload: Promise<void> = Promise.resolve()
    const configWatchers = mayPaste
      ? watchConfigFile(config.path, () => {
          configReload = configReload
            .then(() => runConfig(config.get()))
            .then((info) => applyClipboard(pastesFromElsewhere(info)))
            .catch(() => {})
        })
      : []
    const { PlayerBrowser } = yield* Effect.promise(() => import("../../notify/browser"))
    const { PlayerClipboard } = yield* Effect.promise(() => import("../../notify/clipboard"))
    const fronts = Front.shared(path.join(global.state, "front"), Install.slug(installRoute))
    const events = {
      say,
      fronts,
      debug,
      following: (url: string, version: string) => {
        if (input.standIn) void Handover.follows(handover)
        // Not the player that waits for its stand-in, whose service may restart meanwhile as well.
        if (input.installed && restarting.on === undefined) void Handover.end(handover)
        say(
          `Following the ${Product.name} ${version} service at ${url}${route === undefined ? "" : ` on ${label}`}: ${show === undefined ? "its sounds play" : "its sounds play and its notifications show"} here.`,
        )
      },
      occurrence: (occurrence: Attention.Occurrence, isTest: boolean) => player.receive(occurrence, isTest),
      ...(clipboardControl === undefined ? {} : { clipboard: clipboardControl }),
      ...(input.desktop
        ? {
            browser: PlayerBrowser.create({
              pressed: () => PlayerClipboard.pressedHere(route, clipboardState.keys),
              open: (url) => PlayerBrowser.open(url, input.installed || input.standIn),
            }),
          }
        : {}),
    }
    if (route !== undefined) say(`Connecting to ${label}...`)
    const updater = yield* Updater.Service
    const update = { running: false }
    if (input.installed) {
      const { AutoUpdateDriver } = yield* Effect.promise(() => import("../../upgrade/auto-update"))
      yield* AutoUpdateDriver.withoutService({
        say: log,
        updating: (running) => (update.running = running),
      }).pipe(Effect.ignore, Effect.forkScoped)
    }
    const restart = new AbortController()
    if (input.standIn) void Handover.ended(handover).then(() => restart.abort())
    yield* Effect.promise((outer) => {
      const signal = AbortSignal.any([outer, restart.signal])
      // Run by the service --install wrote: when <data>/current points at another release, restart on it, but not
      // while its own update still finishes: that runs beside it, and the service may end both.
      const watch = input.installed
        ? setInterval(
            () => {
              if (update.running || restarting.on !== undefined) return
              void Install.upgraded(global.data, process.execPath).then(async (version) => {
                // A switch still under way may go back to the release it left.
                if (version === undefined || (await run(updater.switching()))) return
                if (update.running || restarting.on !== undefined) return
                restarting.on = version
                log(`${Product.name} ${version} is installed; restarting`)
                await Handover.begin(handover, Handover.standIn()).catch((error: unknown) =>
                  log(`Nobody follows while this restarts: ${errorMessage(error)}.`),
                )
                restart.abort()
              })
            },
            Number(process.env.OPENFORGE_PLAYER_CHECK_MS) || Install.UPGRADE_CHECK_MS,
          )
        : undefined
      // Ctrl+C: release the sound device at once.
      outer.addEventListener(
        "abort",
        () => {
          speaker.dispose()
          say("Stopped.")
        },
        { once: true },
      )
      const desktopOn = show !== undefined
      const follow =
        route === undefined
          ? Follow.local({ ...events, desktop: desktopOn, test, discover, registration }, signal)
          : Follow.remote(
              {
                ...events,
                route,
                label,
                desktop: desktopOn,
                verbose: input.verbose,
                test,
                soundFile: (file, data) => files.set(file, data),
              },
              signal,
            )
      return follow
        .finally(() => clearInterval(watch))
        .then(() => (restart.signal.aborted && !outer.aborted ? Bun.sleep(Handover.LINGER_MS) : undefined))
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          speaker.dispose()
          fronts.dispose()
          configWatchers.forEach((watcher) => watcher?.close())
          clipboardState.active = false
          clipboardState.clipboard?.dispose()
          clipboardState.keys?.close()
        }),
      ),
    )
    const execve = process.execve?.bind(process)
    if (!input.installed || !restart.signal.aborted || execve === undefined) return
    // The same process to the service that keeps it running, so nothing waits before it is there again. Should it fail,
    // this one ends and that service starts the new release.
    const binary = path.join(ReleaseLayout.at(global.data).current, Product.binary)
    yield* Effect.try(() => execve(binary, [binary, ...process.argv.slice(2)], process.env)).pipe(
      Effect.catch((error) => Effect.sync(() => log(`Could not restart in place: ${errorMessage(error)}.`))),
    )
  }),
)

type Input = Runtime.Input<typeof Commands.commands.notify>

// --install --find: the same for the route a terminal here shows that machine by.
const found = Effect.fnUntraced(function* (input: Input, place: string) {
  const { Find } = yield* Effect.promise(() => import("../../notify/find"))
  const machine = Install.machine(yield* Global.Service)
  // A player that leads there already is the one to renew: a second one would play every sound twice.
  const installed = machine === undefined ? [] : yield* Effect.promise(() => Install.installed(machine))
  const routes = Find.routes(yield* Effect.promise(() => Find.commands()))
  const route = yield* Effect.promise(() => Find.to(place, [...installed.map((player) => player.route), ...routes]))
  const before = installed.find((player) => player.route === route)
  if (route !== undefined)
    return yield* service(
      before === undefined ? input : { ...input, volume: before.volume },
      route.type === "ssh" ? route.target : undefined,
      route.type === "via" ? route.command.join(" ") : undefined,
    )
  return yield* Effect.fail(
    new Error(
      routes.length === 0
        ? `No terminal here shows ${place} over ssh or docker. Open one that does, or name the way there: ${Product.binary} notify <ssh-target> --install`
        : `None of the ways the terminals here use leads to ${place} without a question (a password, say): ${routes.map(Install.label).join(", ")}`,
    ),
  )
})

// --install and --uninstall: the player of one route as a service of this machine.
const service = Effect.fnUntraced(function* (input: Input, target: string | undefined, via: string | undefined) {
  if (input.install && input.uninstall) return yield* Effect.fail(new Error("Give --install or --uninstall, not both"))
  const flag = input.install ? "--install" : "--uninstall"
  const other = [
    input.relay ? "--relay" : undefined,
    Option.isSome(input.test) ? "--test" : undefined,
    Option.isSome(input.soundCommand) ? "--sound-command" : undefined,
  ].filter((item) => item !== undefined)
  if (other.length) return yield* Effect.fail(new Error(`${flag} can't be combined with ${other.join(" or ")}`))
  const machine = Install.machine(yield* Global.Service)
  if (machine === undefined)
    return yield* Effect.fail(
      new Error(`${flag} is not supported on ${process.platform}: a player runs as a service only on macOS and Linux`),
    )
  const route: Install.Route =
    target !== undefined
      ? { type: "ssh", target }
      : via !== undefined
        ? { type: "via", command: (yield* Effect.promise(() => import("../../notify/relay"))).Relay.via(via) }
        : { type: "local" }
  const print = (line: string) => process.stdout.write(`${line}${EOL}`)
  const label = Install.label(route)

  if (input.uninstall) {
    const named = Install.names(machine, route)
    if (!(yield* Effect.promise(() => Install.uninstall(machine, route))))
      return print(`No player is installed for ${label} (${named.file} does not exist).`)
    return print(`Removed the player for ${label}: ${named.name}, ${named.file}.`)
  }

  const refused = yield* Effect.promise(() => Install.notInstalled(machine))
  if (refused !== undefined) return yield* Effect.fail(new Error(refused))
  if (input.clipboard) {
    const config = yield* Config.Service
    yield* config.update((draft) => {
      draft.experimental = { ...draft.experimental, "clipboard-elsewhere": true }
    })
  }
  const kind = machine.platform === "darwin" ? "LaunchAgent" : "systemd user unit"
  const result = yield* Effect.tryPromise({
    try: () =>
      Install.install(machine, {
        route,
        desktop: input.desktop,
        noClipboard: input.noClipboard,
        volume: input.volume,
        verbose: input.verbose,
      }),
    // What the service manager said.
    catch: (cause) => cause,
  })
  const details = [
    `  Name    ${result.name}`,
    `  File    ${result.file}`,
    `  Log     ${result.log}`,
    `  Remove  ${Install.uninstallCommand(route)}`,
  ]
  if (!result.running) {
    process.stderr.write(
      [
        `The player for ${label} is installed as a ${kind} but does not run: ${result.why}.`,
        ...details,
        result.tail ? `The last lines of its log:${EOL}${result.tail}` : "Its log is empty.",
        "",
      ].join(EOL),
    )
    process.exitCode = 1
    return
  }
  print(`The player for ${label} runs as a ${kind}: it starts at login and again when it stops.`)
  details.forEach(print)
})

const decodeRegistration = Schema.decodeUnknownOption(Schema.fromJsonString(Service.Info))

function clock() {
  const now = new Date()
  return `${now.toTimeString().slice(0, 8)}.${String(now.getMilliseconds()).padStart(3, "0")}`
}
