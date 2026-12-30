import { existsSync } from "fs"
import path from "path"
import { render, useRenderer } from "@opentui/solid"
import { useTerminalDimensions } from "./util/terminal-dimensions"
import "./component/spinner-renderable"
import { Effect, Latch } from "effect"
import { Service, type Endpoint } from "@opencode/client/effect/service"
import { createResender, OpenCode, restartingNotice, switchingNotice, type SessionInfo } from "@opencode/client"
import { Global } from "@opencode/util/global"
import { Product } from "@opencode/schema/product"
import { noTimeoutFetch } from "@opencode/util/no-timeout-fetch"
import { ClipboardProvider, useClipboard } from "./context/clipboard"
import { LogProvider, type LogSink } from "./context/log"
import { ExitProvider, useExit } from "./context/exit"
import { EpilogueProvider } from "./context/epilogue"
import { epilogue, type SessionEpilogue } from "./util/presentation"
import { Selection } from "./util/selection"
import { createHighlightSet } from "./util/highlight-set"
import {
  CliRenderEvents,
  createCliRenderer,
  getTreeSitterClient,
  MouseButton,
  NativeSession,
  type CliRenderer,
  type CliRendererConfig,
  type ThemeMode,
} from "@opentui/core"
import { RouteProvider, useRoute } from "./context/route"
import {
  Switch,
  Match,
  createEffect,
  createMemo,
  ErrorBoundary,
  createSignal,
  onMount,
  onCleanup,
  batch,
  Show,
  on,
} from "solid-js"
import {
  TuiLifecycleProvider,
  TuiAppProvider,
  TuiPathsProvider,
  TuiStartupProvider,
  TuiTerminalEnvironmentProvider,
  useTuiApp,
  useTuiPaths,
  useTuiStartup,
  useTuiTerminalEnvironment,
  type TuiApp,
} from "./context/runtime"
import { DialogProvider, useDialog } from "./ui/dialog"
import { DialogIntegration } from "./component/dialog-integration"
import { ErrorComponent } from "./component/error-component"
import { PluginRouteMissing } from "./component/plugin-route-missing"
import { EditorContextProvider } from "./context/editor"
import { useEvent } from "./context/event"
import { ClientProvider, useClient } from "./context/client"
import { StartupLoading } from "./component/startup-loading"
import { DevToolsBar } from "./component/devtools-bar"
import { Reconnecting } from "./component/reconnecting"
import { SwitchNotice } from "./component/switch-notice"
import { MigrationOverlay } from "./component/migration-overlay"
import { DataProvider, useData } from "./context/data"
import { SessionTabsProvider, useSessionTabs } from "./context/session-tabs"
import { LocationProvider, useLocation } from "./context/location"
import { LocalProvider, useLocal } from "./context/local"
import { PermissionProvider } from "./context/permission"
import { DialogModel, openAfterSignIn } from "./component/dialog-model"
import { useConnected } from "./component/use-connected"
import { DialogMcp } from "./component/dialog-mcp"
import { DialogUsage } from "./component/usage"
import { DialogStatus } from "./component/dialog-status"
import { DialogConfig } from "./component/dialog-config"
import { DialogDebug } from "./component/dialog-debug"
import { DialogPair } from "./component/dialog-pair"
import { DialogHighlights } from "./component/dialog-highlights"
import { claim } from "./util/highlights"
import { DialogThemeList } from "./component/dialog-theme-list"
import { DialogThemeCustomize } from "./component/dialog-theme-customize"
import { DialogHelp } from "./ui/dialog-help"
import { DialogAgent } from "./component/dialog-agent"
import { DialogSessionList } from "./component/dialog-session-list"
import { DialogOpen, DialogOpenKey, moveOpenSession } from "./component/dialog-open"
import { SessionTabs } from "./component/session-tabs"
import { clampSessionTabsWidth, sessionTabsFitVertically, SESSION_SIDEBAR_WIDTH } from "./ui/layout"
import { createPaneResize } from "./ui/pane-resize"
import { PaneResizeHandle } from "./ui/pane-resize-handle"
import { clickedLink } from "./ui/link"
import { ThemeErrorToast } from "./component/theme-error-toast"
import { ConfigProblemToast } from "./component/config-problem-toast"
import { createThemeSource, ThemeProvider, useTheme, useThemes } from "./context/theme"
import { ThemeHueSync, ThemeSubjectSync } from "./context/theme-subject"
import { Home } from "./routes/home"
import { PromptHistoryProvider } from "./prompt/history"
import { FrecencyProvider } from "./prompt/frecency"
import { PromptStashProvider } from "./prompt/stash"
import { ToastProvider, useToast } from "./ui/toast"
import { isFallbackTitle } from "@opencode/util/session-title-fallback"
import * as Model from "./util/model"
import { ArgsProvider, useArgs, type Args } from "./context/args"
import { PromptRefProvider, usePromptRef } from "./context/prompt"
import { Config, ConfigProvider, useConfig } from "./config"
import { newSessionLocation } from "./config/new-session-location"
import { UpdateNotificationProvider, useUpdateNotification, type UpdateSource } from "./context/update-notification"
import { PluginProvider, usePlugin, type PackageSource } from "./plugin/context"
import { localPluginDirectories } from "./plugin/discovery"
import { PluginRoute, Slot } from "./plugin/render"
import { CommandPaletteDialog } from "./component/command-palette"
import { COMMAND_PALETTE_COMMAND, Keymap, type KeymapCommand } from "./context/keymap"

import { DialogVariant } from "./component/dialog-variant"
import { OpenWrites } from "./util/open-writes"
import { destroyRenderer, resumeRenderer, setTerminalTitle, suspendRenderer } from "./util/renderer"
import { cliErrorMessage, errorFormat } from "./util/error"
import { AttentionProvider } from "./context/attention"
import { askTmux, notificationEnvironment } from "./tmux-terminal"
import { createImageTerminal, ImageTerminalProvider, type ImageOutput } from "./image/terminal"
import { createMouseShift } from "./mouse-shift"
import { createPassthroughWriter } from "./passthrough-writer"
import { StorageProvider, useStorage } from "./context/storage"
import { SessionTerminalsProvider } from "./context/session-terminals"
import { pruneSidebarState } from "./context/sidebar-state"
import { ClientMcp } from "./context/client-mcp"
import { PanelProvider, usePanel } from "./context/panel"
import { PacerProvider } from "./context/pacer"
import { PacerNotices } from "./pacer/notices"
import { RepliesKeys } from "./replies/keys"
import { ReviewKeys } from "./review/sidebar"
import { MediaHost, MediaProvider, useMedia } from "./context/media"
import { SessionFrame } from "./component/session-frame"
import { useOpenInBrowser } from "./browser-elsewhere"
import { ClipboardHelperOffer, ElsewhereClipboardProvider } from "./clipboard-elsewhere"
import { createTuiClipboard, type OwnedClipboardService } from "./clipboard"

// Stopped while the media viewer is open: it shows one session's media, over that session.
const appGlobalBindingCommands = ["session.list", "session.new", "open.menu"] as const
// Longer than a release switch takes, a rollback included: a switch whose service stays away this long gets the
// full-screen reconnect overlay back.
const SWITCH_OVERDUE = 60_000

const sessionTabBindingCommands = [
  "session.tab.next",
  "session.tab.previous",
  "session.tab.next_unread",
  "session.tab.previous_unread",
  "session.tab.close",
  "session.tab.reopen",
  "session.tab.select.1",
  "session.tab.select.2",
  "session.tab.select.3",
  "session.tab.select.4",
  "session.tab.select.5",
  "session.tab.select.6",
  "session.tab.select.7",
  "session.tab.select.8",
  "session.tab.select.9",
  "session.tab.select.10",
] as const

const pinnedSessionBindingCommands = [
  "session.quick_switch.1",
  "session.quick_switch.2",
  "session.quick_switch.3",
  "session.quick_switch.4",
  "session.quick_switch.5",
  "session.quick_switch.6",
  "session.quick_switch.7",
  "session.quick_switch.8",
  "session.quick_switch.9",
] as const

const appBindingCommands = [
  "command.palette.show",
  "model.list",
  "model.cycle_recent",
  "model.cycle_recent_reverse",
  "model.cycle_favorite",
  "model.cycle_favorite_reverse",
  "agent.list",
  "mcp.list",
  "usage.show",
  "agent.cycle",
  "agent.cycle.reverse",
  "variant.cycle",
  "variant.list",
  "provider.connect",
  "opencode.settings",
  "opencode.status",
  "opencode.update",
  "server.pair",
  "service.restart",
  "location.reload",
  "opencode.debug",
  "theme.switch",
  "theme.switch_mode",
  "theme.mode.lock",
  "help.show",
  "docs.open",
  "diff.open",
  "app.debug",
  "app.console",
  "terminal.title.toggle",
  "app.toggle.animations",
  "app.toggle.file_context",
  "app.toggle.diffwrap",
  "app.toggle.paste_summary",
] as const

export type TuiInput = {
  app: TuiApp
  server: {
    endpoint: Endpoint
    storageKey?: string
    local?: boolean
    service?: {
      reconnect: (signal: AbortSignal) => Promise<Endpoint>
      restart: () => Promise<void>
    }
  }
  args: Args
  config: Config.Interface
  updater?: UpdateSource
  packages: PackageSource
  environment?: Readonly<Record<string, string>>
  terminalHandoff?: () => Promise<
    | {
        readonly renderer: CliRenderer
        readonly mode: ThemeMode | null
        readonly complete: () => void
      }
    | undefined
  >
  reconnectDelay?: number
  log?: LogSink
  /** Milliseconds a write is resent while openforge switches before it is reported; 2 minutes unless a test shortens it. */
  resendLimit?: number
  /** Milliseconds a closing window waits for its open writes; `OpenWrites.CLOSE_LIMIT` unless a test sets its own. */
  closeLimit?: number
  /** openforge: a clipboard in place of the desktop's and the terminal's, for tests. */
  clipboard?: OwnedClipboardService
}

export const run = Effect.fn("Tui.run")(function* (input: TuiInput) {
  const log = input.log ?? (() => {})
  const global = yield* Global.Service
  const configProblems = Config.createProblemBuffer(input.config.onProblem)
  const configService: Config.Interface = { ...input.config, onProblem: configProblems.onProblem }
  return yield* Effect.gen(function* () {
    const config = Config.resolve(yield* Effect.tryPromise(() => input.config.get()), {
      terminalSuspend: process.platform !== "win32",
    })
    // openforge: behind tmux, tmux is asked for the attached terminal (at most 300 ms) while the TUI connects, for the
    // notifications' `auto` and for images (spec image-view).
    const tmux = askTmux(process.env)
    const headers = Service.headers(input.server.endpoint)
    // Every write this screen sends outlasts a release switch: it is resent until the service takes it (see the client).
    const resender = createResender({ limit: input.resendLimit })
    const fetch = resender.fetch(noTimeoutFetch)
    const options = {
      baseUrl: input.server.endpoint.url,
      headers,
      fetch,
    }
    const api = OpenCode.make(options)
    const location = yield* Effect.tryPromise(() => api.file.list({ location: { directory: process.cwd() } })).pipe(
      Effect.map((response) => response.location),
      Effect.catch(() => Effect.tryPromise(() => api.location.get())),
    )
    const directory = location.directory
    const pluginDirectories = yield* Effect.promise(() => localPluginDirectories(process.cwd(), global.config))
    const mediaDirectory = path.join(global.cache, "media")
    const handoff = input.terminalHandoff ? yield* Effect.promise(input.terminalHandoff) : undefined
    const managed = input.server.service
    const service = managed
      ? {
          reconnect: async (signal: AbortSignal) => {
            const endpoint = await managed.reconnect(signal)
            const next = { baseUrl: endpoint.url, headers: Service.headers(endpoint), fetch }
            return { api: OpenCode.make(next), url: endpoint.url, headers: next.headers }
          },
          restart: managed.restart,
        }
      : undefined
    const exit = {
      session: undefined as SessionEpilogue | undefined,
      updatedVersion: undefined as string | undefined,
      reason: undefined as unknown,
    }
    const client = yield* Effect.promise(() => tmux)
    const environment = notificationEnvironment(config.attention.protocol, process.env, client)
    // openforge (spec image-view): images go to the terminal through the renderer's own ordered output.
    let output: ImageOutput | undefined
    const result = yield* Effect.scoped(
      Effect.gen(function* () {
        const options = {
          externalOutputMode: "passthrough",
          targetFps: 60,
          gatherStats: false,
          exitOnCtrlC: false,
          useKittyKeyboard: {},
          autoFocus: false,
          openConsoleOnError: false,
          useMouse: config.mouse,
          // Kitty frames pass through files in TMPDIR, which on a disk costs writes; the runtime directory is in memory.
          environment: process.env.XDG_RUNTIME_DIR ? { TMPDIR: process.env.XDG_RUNTIME_DIR } : undefined,
          consoleOptions: {
            keyBindings: [{ name: "y", ctrl: true, action: "copy-selection" }],
          },
          // openforge: a terminal OpenTUI can't recognise through tmux or ssh gets its notification sequence set.
          ...(environment && { environment }),
        } satisfies CliRendererConfig
        const renderer = yield* Effect.gen(function* () {
          if (handoff) {
            handoff.renderer.useMouse = options.useMouse
            return yield* Effect.acquireRelease(Effect.succeed(handoff.renderer), (renderer) =>
              Effect.promise(async () => {
                destroyRenderer(renderer)
                // closed rejects when the terminal is gone or the final flush times out; nothing is left to restore.
                await renderer.closed.catch(() => {})
              }),
            )
          }
          if (process.env.OPENCODE_DRIVE) {
            const { Drive } = yield* Effect.promise(() => import("@opencode/simulation/frontend"))
            return yield* Drive.create(options, input.app.version)
          }
          return yield* Effect.acquireRelease(
            Effect.tryPromise({
              try: () => {
                // The renderer owns the session once it is attached; the TUI keeps it to write images into its queue.
                const session = new NativeSession(process.stdout)
                output = { write: (bytes) => session.write(bytes), idle: () => session.idle() }
                return createCliRenderer({ ...options, nativeSession: session })
              },
              catch: (error) => (error instanceof Error ? error : new Error(String(error))),
            }),
            (renderer) =>
              Effect.promise(async () => {
                destroyRenderer(renderer)
                await renderer.closed.catch(() => {})
              }),
          )
        })
        renderer.setMaxListeners(15)
        const images = yield* Effect.acquireRelease(
          Effect.sync(() => createImageTerminal({ renderer, output, client, ask: () => askTmux(process.env) })),
          (images) => Effect.sync(images.dispose),
        )
        // openforge (spec click-selection-into-composer, C2 and C3): what passes through tmux goes out apart from frames,
        // and Shift with the mouse is asked of the terminal while the TUI has focus.
        const ordered = output
        const writer = ordered
          ? yield* Effect.acquireRelease(
              Effect.sync(() => createPassthroughWriter({ renderer, idle: () => ordered.idle() })),
              (writer) => Effect.sync(() => writer.dispose()),
            )
          : undefined
        const shift =
          ordered && writer && options.useMouse
            ? yield* Effect.acquireRelease(
                Effect.sync(() =>
                  createMouseShift({
                    renderer,
                    writer,
                    write: (bytes) => ordered.write(bytes),
                    tmux: Boolean(process.env.TMUX),
                  }),
                ),
                (shift) => Effect.sync(() => shift.dispose()),
              )
            : undefined
        const clipboard = yield* Effect.acquireRelease(
          Effect.sync(() => input.clipboard ?? createTuiClipboard(renderer, writer)),
          (clipboard) =>
            Effect.tryPromise(() => clipboard.dispose()).pipe(
              Effect.catch((error) => Effect.sync(() => log("error", "Failed to dispose TUI clipboard", { error }))),
            ),
        )
        const finalizers = new Set<() => Promise<void>>()
        yield* Effect.addFinalizer(() =>
          Effect.promise(async () => {
            const results = await Promise.allSettled([...finalizers].reverse().map((finalizer) => finalizer()))
            results
              .filter((result): result is PromiseRejectedResult => result.status === "rejected")
              .forEach((result) => log("error", "Failed to dispose TUI resource", { error: result.reason }))
          }),
        )
        const shutdown = yield* Latch.make()
        const onSighup = () => destroyRenderer(renderer)
        yield* Effect.acquireRelease(
          Effect.sync(() => process.on("SIGHUP", onSighup)),
          () => Effect.sync(() => process.off("SIGHUP", onSighup)),
        )
        renderer.once("destroy", () => shutdown.openUnsafe())
        yield* Effect.tryPromise(async () => {
          const mode = handoff?.mode ?? (await renderer.waitForThemeMode(1000)) ?? "dark"
          if (renderer.isDestroyed) return

          await render(() => {
            return (
              <LogProvider log={log}>
                <ExitProvider
                  exit={(reason) => {
                    if (renderer.isDestroyed) return
                    exit.reason = reason
                    destroyRenderer(renderer)
                  }}
                >
                  <EpilogueProvider
                    value={{
                      session: (value) => (exit.session = value),
                      updatedVersion: (version) => (exit.updatedVersion = version),
                    }}
                  >
                    <TuiAppProvider value={input.app}>
                      <ErrorBoundary
                        fallback={(error, reset) => (
                          <ClipboardProvider value={clipboard}>
                            <ErrorComponent error={error} reset={reset} mode={mode} />
                          </ClipboardProvider>
                        )}
                      >
                        <TuiPathsProvider
                          value={{
                            cwd: process.cwd(),
                            home: global.home,
                            state: global.state,
                            worktree: global.data + "/worktree",
                          }}
                        >
                          <StorageProvider serverKey={input.server.storageKey}>
                            <TuiLifecycleProvider
                              value={{
                                add(finalizer) {
                                  finalizers.add(finalizer)
                                  return () => finalizers.delete(finalizer)
                                },
                              }}
                            >
                              <TuiTerminalEnvironmentProvider
                                value={{
                                  platform: process.platform,
                                  variables: input.environment,
                                  localServer: input.server.local,
                                }}
                              >
                                <TuiStartupProvider
                                  value={{
                                    initialRoute: process.env.OPENCODE_STORY
                                      ? {
                                          type: "plugin",
                                          id: "opencode.storybook",
                                          name: "storybook",
                                          // OPENCODE_STORY=1 opens the index; any other value opens that story.
                                          data:
                                            process.env.OPENCODE_STORY === "1"
                                              ? undefined
                                              : { story: process.env.OPENCODE_STORY },
                                        }
                                      : process.env.OPENCODE_ROUTE
                                        ? JSON.parse(process.env.OPENCODE_ROUTE)
                                        : undefined,
                                    skipInitialLoading: Boolean(process.env.OPENCODE_FAST_BOOT),
                                  }}
                                >
                                  <ClipboardProvider value={clipboard}>
                                    <ImageTerminalProvider value={images}>
                                      <ArgsProvider {...input.args}>
                                        <ConfigProvider
                                          config={config}
                                          service={configService}
                                          options={{ terminalSuspend: process.platform !== "win32" }}
                                        >
                                          <Keymap.Provider>
                                            <ToastProvider>
                                              <ConfigProblemToast />
                                              <RouteProvider>
                                                <ClientProvider
                                                  api={api}
                                                  url={input.server.endpoint.url}
                                                  headers={headers}
                                                  service={service}
                                                  resender={resender}
                                                  reconnectDelay={input.reconnectDelay}
                                                >
                                                  <ElsewhereClipboardProvider>
                                                    <PermissionProvider>
                                                      <DataProvider directory={directory}>
                                                        <LocationProvider>
                                                          <SessionTabsProvider>
                                                            <SessionTerminalsProvider>
                                                              <ThemeProvider
                                                                mode={mode}
                                                                source={createThemeSource(global.config)}
                                                              >
                                                                <ThemeSubjectSync />
                                                                <ThemeErrorToast />
                                                                <ClientMcp />
                                                                <LocalProvider>
                                                                  <PromptStashProvider>
                                                                    <PacerProvider>
                                                                      <ThemeHueSync />
                                                                      <AttentionProvider>
                                                                        <DialogProvider>
                                                                          <ClipboardHelperOffer />
                                                                          <FrecencyProvider>
                                                                            <PromptHistoryProvider>
                                                                              <PromptRefProvider>
                                                                                <EditorContextProvider>
                                                                                  <UpdateNotificationProvider
                                                                                    updater={input.updater}
                                                                                  >
                                                                                    <PanelProvider>
                                                                                      <MediaProvider
                                                                                        directory={mediaDirectory}
                                                                                      >
                                                                                        <PluginProvider
                                                                                          packages={input.packages}
                                                                                          directories={
                                                                                            pluginDirectories
                                                                                          }
                                                                                        >
                                                                                          <App
                                                                                            onPointerMove={() =>
                                                                                              shift?.move()
                                                                                            }
                                                                                          />
                                                                                        </PluginProvider>
                                                                                      </MediaProvider>
                                                                                    </PanelProvider>
                                                                                  </UpdateNotificationProvider>
                                                                                </EditorContextProvider>
                                                                              </PromptRefProvider>
                                                                            </PromptHistoryProvider>
                                                                          </FrecencyProvider>
                                                                        </DialogProvider>
                                                                      </AttentionProvider>
                                                                    </PacerProvider>
                                                                  </PromptStashProvider>
                                                                </LocalProvider>
                                                              </ThemeProvider>
                                                            </SessionTerminalsProvider>
                                                          </SessionTabsProvider>
                                                        </LocationProvider>
                                                      </DataProvider>
                                                    </PermissionProvider>
                                                  </ElsewhereClipboardProvider>
                                                </ClientProvider>
                                              </RouteProvider>
                                            </ToastProvider>
                                          </Keymap.Provider>
                                        </ConfigProvider>
                                      </ArgsProvider>
                                    </ImageTerminalProvider>
                                  </ClipboardProvider>
                                </TuiStartupProvider>
                              </TuiTerminalEnvironmentProvider>
                            </TuiLifecycleProvider>
                          </StorageProvider>
                        </TuiPathsProvider>
                      </ErrorBoundary>
                    </TuiAppProvider>
                  </EpilogueProvider>
                </ExitProvider>
              </LogProvider>
            )
          }, renderer)
          if (handoff) {
            renderer.once(CliRenderEvents.FRAME, handoff.complete)
            renderer.requestRender()
          }
        })
        yield* shutdown.await
        return { session: exit.session, updatedVersion: exit.updatedVersion, reason: exit.reason }
      }),
    ).pipe(
      // openforge: however the window ends, by the person, a signal or an error, and once the terminal is restored.
      Effect.ensuring(
        Effect.promise(() => OpenWrites.settle(input.closeLimit)).pipe(
          Effect.tap((left) =>
            left > 0 ? Effect.sync(() => log("warn", "closed with writes still open", { writes: left })) : Effect.void,
          ),
        ),
      ),
    )
    const error =
      result.reason === undefined ? undefined : (cliErrorMessage(result.reason) ?? errorFormat(result.reason))
    yield* Effect.sync(() => {
      if (error !== undefined) process.stderr.write(error + "\n")
      const text = epilogue({ session: result.session, updatedVersion: result.updatedVersion })
      if (text) process.stdout.write(text + "\n")
    })
    // openforge: how the screen closed, for the CLI's record of the end (task 6h5p0kmm5xhz).
    return { error, sessionID: result.session?.sessionID }
  }).pipe(Effect.ensuring(Effect.sync(() => configProblems.dispose())))
})

/** `onPointerMove`: the mouse moved with no button held. */
function App(props: { onPointerMove?: () => void }) {
  const app = useTuiApp()
  const startup = useTuiStartup()
  const config = useConfig()
  const devtools = createMemo(() => config.data.debug?.devtools ?? app.channel === "local")
  const route = useRoute()
  const dimensions = useTerminalDimensions()
  const renderer = useRenderer()
  const dialog = useDialog()
  const local = useLocal()
  const sessionTabs = useSessionTabs()
  const media = useMedia()
  const panels = usePanel()
  const keymap = Keymap.use()
  const event = useEvent()
  const client = useClient()
  const toast = useToast()
  const openInBrowser = useOpenInBrowser()
  const updater = useUpdateNotification()
  const theme = useTheme()
  const { mode, supports, setMode, locked, lock, unlock, afterPaint } = useThemes()
  const data = useData()
  const location = useLocation()
  const exit = useExit()
  const promptRef = usePromptRef()
  const plugins = usePlugin()
  const clipboard = useClipboard()
  const terminalEnvironment = useTuiTerminalEnvironment()
  let paletteTimer: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  // OpenTUI draws Markdown prose natively, so the first thought or code fence would start the tree-sitter worker
  // and load the markdown grammars itself. Do that once the first frame is out, off the main thread.
  const warmHighlighter = async () => {
    if (disposed) return
    const client = getTreeSitterClient()
    await client.initialize()
    for (const filetype of ["markdown", "markdown_inline"]) {
      if (disposed) return
      await client.preloadParser(filetype)
    }
  }
  const afterFrame = () => {
    // The native writer can still be flushing the frame when FRAME fires. Keep OSC probes behind visible app output.
    paletteTimer = setTimeout(() => {
      afterPaint()
      warmHighlighter().catch(() => {})
    }, 50)
  }
  onMount(() => renderer.once(CliRenderEvents.FRAME, afterFrame))
  onCleanup(() => {
    disposed = true
    renderer.off(CliRenderEvents.FRAME, afterFrame)
    if (paletteTimer) clearTimeout(paletteTimer)
  })
  createEffect(() => {
    if (client.connection.status() !== "connected") return
    if (route.data.type !== "session") return
    const session = data.session.get(route.data.sessionID)
    if (!session) return
    if (data.session.creating(session.id)) return
    if (terminalEnvironment.variables === undefined) return
    void client.api.session
      .environment({ sessionID: session.id, variables: terminalEnvironment.variables })
      .catch(toast.error)
  })
  const [layout, updateLayout] = useStorage().store<{ verticalTabsWidth?: number }>("layout", {
    initial: { verticalTabsWidth: SESSION_SIDEBAR_WIDTH },
  })
  const tabsResize = createPaneResize({
    value: () => layout.verticalTabsWidth ?? SESSION_SIDEBAR_WIDTH,
    defaultValue: () => SESSION_SIDEBAR_WIDTH,
    clamp: (width) => clampSessionTabsWidth(width, dimensions().width),
    fromMouse: (event) => event.x + 1,
    contains: (event, width) => event.x >= width - 1 && event.x <= width,
    onCommit: (width) => {
      void updateLayout((draft) => {
        draft.verticalTabsWidth = width
      }).catch((error) => console.error("Failed to persist TUI layout", error))
    },
  })
  pruneSidebarState()
  const [openSessions, setOpenSessions] = createSignal<SessionInfo[]>([])
  // Toast once when an MCP server enters a failed or needs-auth state so the user knows to act,
  // without having to open the status panel. Tracking the last alerted status avoids re-toasting
  // the same problem on every refresh while still re-alerting if the state changes.
  const mcpAlerted: Record<string, string> = {}
  createEffect(() => {
    for (const server of data.location.mcp.server.list() ?? []) {
      const status = server.status
      if (status.status !== "failed" && status.status !== "needs_auth") {
        delete mcpAlerted[server.name]
        continue
      }
      if (mcpAlerted[server.name] === status.status) continue
      mcpAlerted[server.name] = status.status
      if (status.status === "needs_auth")
        toast.show({
          variant: "warning",
          title: "MCP server needs authentication",
          message: `Connect "${server.name}" to use its tools.`,
          action: { label: "Open MCP servers", run: () => keymap.dispatch("mcp.list") },
        })
      else
        toast.show({
          variant: "error",
          title: `MCP server failed: ${server.name}`,
          message: "Run /mcps to view details.",
          action: { label: "Open MCP servers", run: () => keymap.dispatch("mcp.list") },
        })
    }
  })

  const copyOnSelectEnabled = () => ["select", "both"].includes(Config.copyMode(config.data))

  // openforge: several highlights at once, and a click on one puts them into the composer.
  const highlights = createHighlightSet({
    renderer,
    clipboard,
    toast,
    enabled: () => copyOnSelectEnabled() && dialog.stack.length === 0,
    selections: () => Selection.selectionsOf(Config.copyMode(config.data)),
    composer: () => (dialog.stack.length === 0 ? promptRef.current : undefined),
  })

  // Selection copy/dismiss must precede both app bindings and the terminal pane's raw key forwarding.
  const offSelectionKeys = keymap.intercept(
    "key",
    ({ event }) => {
      highlights.key(event)
      Selection.handleSelectionKey(renderer, toast, event, clipboard, copyOnSelectEnabled())
    },
    { priority: 101 },
  )
  onCleanup(() => {
    offSelectionKeys()
    highlights.dispose()
  })

  // Wire up console copy-to-clipboard via opentui's onCopySelection callback
  renderer.console.onCopySelection = async (text: string) => {
    if (!text || text.length === 0) return

    await clipboard
      .write(text)
      .then(() => toast.show({ message: "Copied to clipboard", variant: "info" }))
      .catch(toast.error)

    renderer.clearSelection()
  }
  const args = useArgs()
  // Explicit --session (existing or new) takes precedence over --continue.
  const shouldContinue = Boolean(args.continue && !args.sessionID && !args.newSessionID)
  const startupText = args.sessionID || shouldContinue ? args.takePrompt() : undefined
  const startupPrompt = startupText ? { text: startupText, files: [], agents: [], pasted: [] } : undefined
  // Only --fork with --session, or --continue without an explicit --session, waits on the server before mounting.
  const [resolving, setResolving] = createSignal(Boolean(args.sessionID ? args.fork : shouldContinue))
  const finishStartup = (sessionID?: string) => {
    batch(() => {
      route.navigate(
        sessionID
          ? { type: "session", sessionID, prompt: startupPrompt }
          : startupPrompt
            ? { type: "home", prompt: startupPrompt }
            : { type: "home" },
      )
      setResolving(false)
    })
  }
  const failStartup = (error: unknown) => {
    if (disposed) return
    toast.error(error)
    finishStartup()
  }
  const terminalTitleEnabled = () => config.data.terminal?.title ?? true
  const pasteSummaryEnabled = () => config.data.prompt?.paste !== "full"
  const tabsVertical = () =>
    config.data.tabs.layout === "vertical" && sessionTabsFitVertically(dimensions().width, tabsResize.size())
  const tabsAvailable = () =>
    !resolving() && sessionTabs.enabled() && sessionTabs.tabs().length > 0 && route.data.type !== "plugin"
  const fullscreenPanel = () =>
    route.data.type === "session" &&
    panels.current()?.sessionID === route.data.sessionID &&
    panels.presentation() === "fullscreen"
  const tabsVisible = () => tabsAvailable() && !fullscreenPanel()
  const verticalTabsVisible = () => tabsVisible() && tabsVertical()

  // Measure the prospective split layout, even while full-screen hides the tabs.
  createEffect(() => panels.setWidth(dimensions().width - (tabsAvailable() && tabsVertical() ? tabsResize.size() : 0)))
  createEffect(() => {
    const current = panels.current()
    if (!current || (route.data.type === "session" && route.data.sessionID === current.sessionID)) return
    panels.close()
  })

  createEffect(() => {
    renderer.useMouse = config.data.mouse
  })

  let active: { id: string; title?: string } | undefined
  // Update terminal window title based on current route and session
  createEffect(() => {
    const session = route.data.type === "session" ? data.session.get(route.data.sessionID) : undefined
    if (session) active = { id: session.id, title: session.title }
    if (!terminalTitleEnabled()) return

    if (route.data.type === "home") {
      setTerminalTitle(renderer, Product.name)
      return
    }

    if (route.data.type === "session") {
      const title = session?.title
      if (!title || isFallbackTitle(title)) {
        setTerminalTitle(renderer, Product.name)
        return
      }

      setTerminalTitle(renderer, `${Product.short} | ${title.length > 40 ? title.slice(0, 37) + "…" : title}`)
      return
    }

    if (route.data.type === "plugin") {
      setTerminalTitle(renderer, `${Product.short} | ${route.data.name}`)
    }
  })

  onMount(() => {
    batch(() => {
      if (args.agent) local.agent.set(args.agent)
      if (args.model) {
        const { providerID, modelID } = Model.parse(args.model)
        if (!providerID || !modelID) {
          toast.show({
            variant: "warning",
            message: `Invalid model format: ${args.model}`,
            duration: 3000,
          })
        }
        if (providerID && modelID) local.model.set({ providerID, modelID }, { recent: true })
      }
      if (args.sessionID && !args.fork) {
        route.navigate({
          type: "session",
          sessionID: args.sessionID,
          prompt: startupPrompt,
        })
      }
    })
  })

  let continued = false
  createEffect(() => {
    if (continued || !shouldContinue) return
    continued = true
    const location = data.location.default()
    void client.api.session
      .list({
        limit: 1,
        order: "desc",
        parentID: null,
        archived: false,
        directory: location.directory,
      })
      .then((response) => {
        if (disposed) return
        const match = response.data[0]?.id
        if (!match) {
          finishStartup()
          return
        }
        if (!args.fork) {
          finishStartup(match)
          return
        }
        void client.api.session
          .fork({ sessionID: match })
          .then((result) => {
            if (disposed) return
            finishStartup(result.id)
          })
          .catch(failStartup)
      })
      .catch(failStartup)
  })

  // Handle --session with --fork once.
  let forked = false
  createEffect(() => {
    if (forked || !args.sessionID || !args.fork) return
    forked = true
    void client.api.session
      .fork({ sessionID: args.sessionID })
      .then((result) => {
        if (disposed) return
        finishStartup(result.id)
      })
      .catch(failStartup)
  })

  // Opens the release highlights once after an update, but only into an idle home screen during startup.
  const storage = useStorage()
  const paths = useTuiPaths()
  let highlighted = false
  createEffect(() => {
    if (highlighted || !plugins.ready() || client.connection.status() !== "connected") return
    highlighted = true
    const items = app.highlights ?? []
    if (config.data.highlights === false) return
    if (route.data.type !== "home" || dialog.stack.length > 0 || promptRef.current?.current.text) return
    if (args.prompt || args.continue || args.sessionID || args.newSessionID) return
    if (process.env.OPENCODE_DRIVE || process.env.OPENCODE_STORY || process.env.OPENCODE_ROUTE) return
    void claim(storage, {
      version: app.version,
      count: items.length,
      history: existsSync(path.join(paths.state, "prompt-history.jsonl")),
    })
      .then((show) => {
        if (show && dialog.stack.length === 0)
          dialog.replace(() => <DialogHighlights version={app.version} items={items} />)
      })
      .catch(toast.error)
  })

  const connected = useConnected()
  const appCommands = createMemo(() =>
    [
      {
        name: COMMAND_PALETTE_COMMAND,
        title: "Show command palette",
        category: "System",
        palette: undefined,
        run: () => {
          dialog.replace(() => <CommandPaletteDialog />)
        },
      },
      {
        name: "session.list",
        title: "Switch session",
        category: "Session",
        suggested: data.session.list().length > 0,
        slash: { name: "sessions", aliases: ["resume", "continue"] },
        run: () => {
          dialog.replace(() => <DialogSessionList />)
        },
      },
      {
        name: "session.new",
        title: "New session",
        suggested: route.data.type === "session",
        category: "Session",
        slash: { name: "new" },
        run: () => {
          const model = local.model.current()
          const agent = local.agent.current()
          const current =
            route.data.type === "session"
              ? (data.session.get(route.data.sessionID)?.location ?? location.ref)
              : undefined
          route.navigate({
            type: "home",
            location: newSessionLocation(
              config.data.session.new_location,
              data.location.default().directory,
              current,
              location.error?.location,
            ),
          })
          if (agent) local.agent.set(agent.id)
          if (model) local.model.set(model)
          dialog.clear()
        },
      },
      {
        name: "session.clear",
        title: "Clear session",
        category: "Session",
        slash: { name: "clear" },
        run: () => {
          const model = local.model.current()
          const agent = local.agent.current()
          const current =
            route.data.type === "session"
              ? (data.session.get(route.data.sessionID)?.location ?? location.ref)
              : undefined
          sessionTabs.close()
          route.navigate({
            type: "home",
            location: newSessionLocation(
              config.data.session.new_location,
              data.location.default().directory,
              current,
              location.error?.location,
            ),
          })
          if (agent) local.agent.set(agent.id)
          if (model) local.model.set(model)
          dialog.clear()
        },
      },
      {
        name: "open.menu",
        title: "Open session or project",
        category: "Session",
        slash: { name: "open", aliases: ["projects", "project"] },
        run: () => {
          if (dialog.key === DialogOpenKey) return
          dialog.replace(() => <DialogOpen sessions={openSessions()} onLoad={setOpenSessions} />, undefined, {
            key: DialogOpenKey,
            size: "large",
          })
        },
      },
      ...Array.from({ length: 9 }, (_, i) => ({
        name: `session.quick_switch.${i + 1}`,
        title: `Switch to session in quick slot ${i + 1}`,
        category: "Session",
        palette: undefined,
        enabled: () => !sessionTabs.enabled(),
        run: () => local.session.quickSwitch(i + 1),
      })),
      {
        name: "session.tab.next",
        title: "Next tab",
        category: "Session",
        palette: undefined,
        enabled: sessionTabs.enabled,
        run: () => sessionTabs.cycle(1),
      },
      {
        name: "session.tab.previous",
        title: "Previous tab",
        category: "Session",
        palette: undefined,
        enabled: sessionTabs.enabled,
        run: () => sessionTabs.cycle(-1),
      },
      {
        name: "session.tab.next_unread",
        title: "Next unread tab",
        category: "Session",
        palette: undefined,
        enabled: sessionTabs.enabled,
        run: () => sessionTabs.cycleUnread(1),
      },
      {
        name: "session.tab.previous_unread",
        title: "Previous unread tab",
        category: "Session",
        palette: undefined,
        enabled: sessionTabs.enabled,
        run: () => sessionTabs.cycleUnread(-1),
      },
      {
        name: "session.tab.close",
        title: "Close tab",
        category: "Session",
        enabled: sessionTabs.enabled,
        run: () => sessionTabs.close(),
      },
      {
        name: "session.tab.reopen",
        title: "Reopen closed tab",
        category: "Session",
        enabled: sessionTabs.enabled,
        run: () => sessionTabs.reopen(),
      },
      ...Array.from({ length: 10 }, (_, i) => ({
        name: `session.tab.select.${i + 1}`,
        title: `Switch to tab ${i + 1}`,
        category: "Session",
        palette: undefined,
        enabled: sessionTabs.enabled,
        run: () => sessionTabs.selectIndex(i),
      })),
      {
        name: "model.list",
        title: "Switch model",
        suggested: true,
        category: "Agent",
        slash: { name: "models" },
        run: () => {
          dialog.replace(() => <DialogModel />)
        },
      },
      {
        name: "model.cycle_recent",
        title: "Model cycle",
        category: "Agent",
        palette: undefined,
        run: () => {
          local.model.cycle(1)
        },
      },
      {
        name: "model.cycle_recent_reverse",
        title: "Model cycle reverse",
        category: "Agent",
        palette: undefined,
        run: () => {
          local.model.cycle(-1)
        },
      },
      {
        name: "model.cycle_favorite",
        title: "Favorite cycle",
        category: "Agent",
        palette: undefined,
        run: () => {
          local.model.cycleFavorite(1)
        },
      },
      {
        name: "model.cycle_favorite_reverse",
        title: "Favorite cycle reverse",
        category: "Agent",
        palette: undefined,
        run: () => {
          local.model.cycleFavorite(-1)
        },
      },
      {
        name: "agent.list",
        title: "Switch agent",
        category: "Agent",
        slash: { name: "agents" },
        run: () => {
          dialog.replace(() => <DialogAgent />)
        },
      },
      {
        name: "usage.show",
        title: "View usage",
        category: "Agent",
        slash: { name: "usage" },
        run: () => {
          dialog.replace(() => <DialogUsage />)
        },
      },
      {
        name: "mcp.list",
        title: "MCP servers",
        category: "Agent",
        slash: { name: "mcps" },
        run: () => {
          dialog.replace(() => <DialogMcp />)
        },
      },
      {
        name: "agent.cycle",
        title: "Agent cycle",
        category: "Agent",
        palette: undefined,
        run: () => {
          local.agent.move(1)
        },
      },
      {
        name: "variant.cycle",
        title: "Variant cycle",
        category: "Agent",
        run: () => {
          local.model.variant.cycle()
        },
      },
      {
        name: "variant.list",
        title: "Switch model variant",
        category: "Agent",
        palette: local.model.variant.list().length === 0 ? undefined : (true as const),
        slash: { name: "variants", aliases: ["thinking", "effort"] },
        run: () => {
          if (local.model.variant.list().length === 0) {
            return toast.show({
              title: "No variants available",
              message: "The current model does not support any variants.",
              variant: "info",
            })
          }
          dialog.replace(() => <DialogVariant />)
        },
      },
      {
        name: "agent.cycle.reverse",
        title: "Agent cycle reverse",
        category: "Agent",
        palette: undefined,
        run: () => {
          local.agent.move(-1)
        },
      },
      {
        name: "provider.connect",
        title: "Connect an integration",
        suggested: !connected(),
        slash: { name: "connect", aliases: ["login", "auth"] },
        run: () => {
          dialog.replace(() => (
            <DialogIntegration onConnected={(integrationID) => openAfterSignIn(local, dialog, integrationID)} />
          ))
        },
        category: "Integration",
      },
      ...(app.highlights?.length
        ? [
            {
              name: "opencode.highlights",
              title: "Show release highlights",
              slash: { name: "highlights" },
              run: () => dialog.replace(() => <DialogHighlights version={app.version} items={app.highlights ?? []} />),
              category: "System",
            },
          ]
        : []),
      {
        name: "opencode.settings",
        title: "Open settings",
        suggested: true,
        slash: { name: "settings" },
        run: () => {
          dialog.replace(() => <DialogConfig />)
        },
        category: "System",
      },
      {
        name: "opencode.status",
        title: "View status",
        slash: { name: "status" },
        run: () => {
          dialog.replace(() => <DialogStatus />)
        },
        category: "System",
      },
      ...(updater.open
        ? [
            {
              name: "opencode.update",
              title: "Upgrade openforge",
              slash: { name: "update", aliases: ["upgrade"] },
              run: () => updater.open?.(),
              category: "System",
            },
          ]
        : []),
      {
        name: "server.pair",
        title: "Pair device",
        slash: { name: "pair", aliases: ["web"] },
        run: () => {
          dialog.replace(() => <DialogPair />)
        },
        category: "System",
      },
      ...(client.restart
        ? [
            {
              name: "service.restart",
              title: "Restart service",
              slash: { name: "restart" },
              run: async () => {
                const restart = client.restart
                if (!restart) return
                dialog.clear()
                toast.show({ variant: "info", message: "Restarting service…", duration: 30000 })
                // restart resolves once the replacement service is healthy; the
                // event stream reattaches through the reconnect loop.
                await restart()
                  .then(() => toast.show({ variant: "success", message: "Service restarted" }))
                  .catch(toast.error)
              },
              category: "System",
            },
          ]
        : []),
      {
        name: "location.reload",
        title: "Reload configuration",
        slash: { name: "reload" },
        run: async () => {
          dialog.clear()
          toast.show({ variant: "info", message: "Reloading configuration…", duration: 30000 })
          await client.api.location
            .reload()
            .then(() => {
              toast.show({ variant: "success", message: "Configuration reloaded" })
            })
            .catch(toast.error)
        },
        category: "System",
      },
      {
        name: "opencode.debug",
        title: "View debug info",
        slash: { name: "debug" },
        run: () => {
          dialog.replace(() => <DialogDebug />)
        },
        category: "System",
      },
      {
        name: "theme.switch",
        title: "Switch theme",
        slash: { name: "themes" },
        run: () => {
          dialog.replace(() => <DialogThemeList />)
        },
        category: "System",
      },
      {
        name: "theme.customize",
        title: "Customize themes",
        slash: { name: "customize-themes" },
        run: () => {
          dialog.replace(() => <DialogThemeCustomize />)
        },
        category: "System",
      },
      {
        name: "theme.switch_mode",
        title: mode() === "dark" ? "Switch to light mode" : "Switch to dark mode",
        palette: undefined,
        enabled: () => supports(mode() === "dark" ? "light" : "dark"),
        run: () => {
          setMode(mode() === "dark" ? "light" : "dark")
          dialog.clear()
        },
        category: "System",
      },
      {
        name: "theme.mode.lock",
        title: locked() ? "Unlock theme mode" : "Lock theme mode",
        palette: undefined,
        run: () => {
          if (locked()) unlock()
          else lock()
          dialog.clear()
        },
        category: "System",
      },
      {
        name: "help.show",
        title: "Help",
        slash: { name: "help" },
        run: () => {
          dialog.replace(() => <DialogHelp />)
        },
        category: "System",
      },
      {
        name: "docs.open",
        title: "Open docs",
        run: () => {
          void openInBrowser("https://opencode.ai/docs")
          dialog.clear()
        },
        category: "System",
      },
      {
        name: "app.exit",
        title: "Exit the app",
        slash: { name: "exit", aliases: ["quit", "q"] },
        run: () => exit(),
        category: "System",
      },
      {
        name: "app.debug",
        title: "Toggle debug panel",
        category: "System",
        palette: undefined,
        run: () => {
          renderer.toggleDebugOverlay()
          dialog.clear()
        },
      },
      {
        name: "app.console",
        title: "Toggle console",
        category: "System",
        run: () => {
          renderer.console.toggle()
          dialog.clear()
        },
      },
      {
        name: "terminal.suspend",
        title: "Suspend terminal",
        category: "System",
        palette: undefined,
        enabled: process.platform !== "win32",
        run: async () => {
          await suspendRenderer(renderer)
          process.once("SIGCONT", () => void resumeRenderer(renderer))
          process.kill(0, "SIGTSTP")
        },
      },
      {
        name: "terminal.title.toggle",
        title: terminalTitleEnabled() ? "Disable terminal title" : "Enable terminal title",
        category: "System",
        palette: undefined,
        run: () => {
          const next = !terminalTitleEnabled()
          if (!next) setTerminalTitle(renderer, "")
          void config
            .update((draft) => {
              draft.terminal = { ...draft.terminal, title: next }
            })
            .catch(toast.error)
          dialog.clear()
        },
      },
      {
        name: "app.toggle.animations",
        title: (config.data.animations ?? true) ? "Disable animations" : "Enable animations",
        category: "System",
        palette: undefined,
        run: () => {
          void config
            .update((draft) => {
              draft.animations = !(config.data.animations ?? true)
            })
            .catch(toast.error)
          dialog.clear()
        },
      },
      {
        name: "app.toggle.file_context",
        title: (config.data.prompt?.editor ?? true) ? "Disable file context" : "Enable file context",
        category: "System",
        palette: undefined,
        run: () => {
          void config
            .update((draft) => {
              draft.prompt = { ...draft.prompt, editor: !(config.data.prompt?.editor ?? true) }
            })
            .catch(toast.error)
          dialog.clear()
        },
      },
      {
        name: "app.toggle.diffwrap",
        title: (config.data.diffs?.wrap ?? "word") === "word" ? "Disable diff wrapping" : "Enable diff wrapping",
        category: "System",
        palette: undefined,
        run: () => {
          void config
            .update((draft) => {
              draft.diffs = {
                ...draft.diffs,
                wrap: (config.data.diffs?.wrap ?? "word") === "word" ? "none" : "word",
              }
            })
            .catch(toast.error)
          dialog.clear()
        },
      },
      {
        name: "app.toggle.paste_summary",
        title: pasteSummaryEnabled() ? "Disable paste summary" : "Enable paste summary",
        category: "System",
        palette: undefined,
        run: () => {
          void config
            .update((draft) => {
              draft.prompt = { ...draft.prompt, paste: pasteSummaryEnabled() ? "full" : "compact" }
            })
            .catch(toast.error)
          dialog.clear()
        },
      },
    ].map(
      ({ name, category, ...command }) =>
        ({
          id: name,
          group: category,
          bind: false,
          palette: true as const,
          ...command,
        }) satisfies KeymapCommand,
    ),
  )

  Keymap.createLayer(() => ({
    mode: "global",
    commands: appCommands(),
  }))

  Keymap.createLayer(() => ({
    bindings: appBindingCommands,
  }))

  Keymap.createLayer(() => ({
    mode: "global",
    bindings: ["terminal.suspend"],
  }))

  Keymap.createLayer(() => ({
    mode: "global",
    enabled: () => !media.viewer(),
    bindings: appGlobalBindingCommands,
  }))

  Keymap.createLayer(() => ({
    mode: "global",
    enabled: () => sessionTabs.enabled() && !media.viewer(),
    bindings: sessionTabBindingCommands,
  }))

  Keymap.createLayer(() => ({
    mode: "global",
    enabled: () => !sessionTabs.enabled() && !media.viewer(),
    bindings: pinnedSessionBindingCommands,
  }))

  // A route change, however it comes, closes the viewer over the session it left.
  createEffect(
    on(
      () => (route.data.type === "session" ? route.data.sessionID : route.data.type),
      () => media.closeViewer(),
      { defer: true },
    ),
  )

  Keymap.createLayer(() => ({
    enabled: () => {
      const current = promptRef.current
      if (!current?.focused) return true
      return current.current.text === ""
    },
    bindings: ["app.exit"],
  }))

  event.on("tui.command.execute", (evt, { directory }) => {
    if (directory !== (location.current?.directory ?? data.location.default().directory)) return
    keymap.dispatch(evt.data.command)
  })

  event.on("tui.toast.show", (evt, { directory }) => {
    if (directory !== (location.current?.directory ?? data.location.default().directory)) return
    toast.show({
      title: evt.data.title,
      message: evt.data.message,
      variant: evt.data.variant,
      duration: evt.data.duration,
    })
  })

  event.on("tui.session.select", (evt, { directory }) => {
    if (directory !== (location.current?.directory ?? data.location.default().directory)) return
    route.navigate({
      type: "session",
      sessionID: evt.data.sessionID,
    })
  })

  event.on("session.moved", (evt) => {
    setOpenSessions((sessions) =>
      sessions.map((session) => (session.id !== evt.data.sessionID ? session : moveOpenSession(session, evt))),
    )
  })

  event.on("session.deleted", (evt) => {
    setOpenSessions((sessions) => sessions.filter((session) => session.id !== evt.data.sessionID))
    if (route.data.type === "session" && route.data.sessionID === evt.data.sessionID) {
      const title = active?.id === evt.data.sessionID ? active.title : undefined
      route.navigate({ type: "home" })
      toast.show({
        variant: "info",
        message: title ? `Session "${title}" was deleted` : "The current session was deleted",
      })
    }
  })

  // Suppress the full-screen overlay for transient startup and event-stream retry states.
  // Initial connection gets a longer grace period; retries surface more quickly.
  const [showReconnecting, setShowReconnecting] = createSignal(false)
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  createEffect(() => {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = undefined
    }
    const status = client.connection.status()
    if (status === "connected") {
      setShowReconnecting(false)
      return
    }
    reconnectTimer = setTimeout(
      () => {
        reconnectTimer = undefined
        setShowReconnecting(true)
      },
      status === "reconnecting" ? 1000 : 5000,
    ).unref()
  })
  onCleanup(() => {
    if (reconnectTimer) clearTimeout(reconnectTimer)
  })

  // A release switch under way, started from this screen or seen in the service's pause events. Its notice is one line
  // at the screen's bottom, counting what the switch waits for and naming no chat; the update dialog has the titles.
  // The full-screen overlay comes back once the switch is overdue.
  const switching = createMemo(() => {
    const pause = data.service.pause()
    const current = updater.state()
    const own = current?.type === "switching" ? current : undefined
    if (!pause && !own) return undefined
    // openforge: a switch that left no service is over; the full-screen overlay says why.
    if (client.connection.failure() !== undefined) return undefined
    const version = own?.version ?? pause?.version
    // openforge: once the switch has stopped the service, nothing on the screen moves until the new release is up, so
    // the notice says it comes back by itself; a screen that looked dead was quit during 0.0.115's 32 s switch.
    if (client.connection.status() !== "connected") return { ...restartingNotice(version), away: true }
    const waiting = pause?.state === "pausing" ? pause.waiting : own?.waiting
    return { message: switchingNotice(version, waiting), compact: switchingNotice(version), away: false }
  })
  const inSwitch = createMemo(() => switching() !== undefined)
  const [switchOverdue, setSwitchOverdue] = createSignal(false)
  createEffect(() => {
    setSwitchOverdue(false)
    if (!inSwitch() || client.connection.status() === "connected") return
    const timer = setTimeout(() => setSwitchOverdue(true), SWITCH_OVERDUE)
    onCleanup(() => clearTimeout(timer))
  })

  return (
    <box
      width={dimensions().width}
      height={dimensions().height}
      flexDirection="column"
      backgroundColor={theme.background.base}
      onMouseDown={(evt) => {
        highlights.down(evt)
        if (copyOnSelectEnabled()) return
        if (evt.button !== MouseButton.RIGHT) return

        if (!Selection.copy(renderer, toast, clipboard)) return
        evt.preventDefault()
        evt.stopPropagation()
      }}
      onMouseDrag={(event) => highlights.drag(event)}
      onMouseMove={() => props.onPointerMove?.()}
      onMouseUp={(event) => {
        if (highlights.up(event)) return
        const url = clickedLink(renderer, event)
        if (url) return void openInBrowser(url)
        Selection.copyOnSelectRelease(event, renderer, toast, highlights.clipboard, Config.copyMode(config.data))
      }}
    >
      <box
        flexGrow={1}
        minHeight={0}
        flexDirection="row"
        position="relative"
        onMouseDrag={tabsResize.onMouseDrag}
        onMouseDragEnd={tabsResize.onMouseDragEnd}
        onMouseUp={tabsResize.onMouseUp}
      >
        <Show when={verticalTabsVisible()}>
          <SessionTabs orientation="vertical" width={tabsResize.size()} />
        </Show>
        <box flexGrow={1} minWidth={0} flexDirection="column">
          <Show when={plugins.ready() && !resolving()}>
            <box flexGrow={1} minHeight={0} flexDirection="column">
              <Show when={tabsVisible() && !tabsVertical()}>
                <SessionTabs />
              </Show>
              <Switch>
                <Match when={route.data.type === "home"}>
                  <Home />
                </Match>
                <Match when={route.data.type === "session"}>
                  <Show when={route.data.type === "session" ? route.data.sessionID : undefined} keyed>
                    {(sessionID) => (
                      <SessionFrame
                        sessionID={sessionID}
                        verticalTabsWidth={verticalTabsVisible() ? tabsResize.size() : 0}
                      />
                    )}
                  </Show>
                </Match>
                <Match when={route.data.type === "plugin"}>
                  <PluginRoute
                    fallback={(id, name) => (
                      <PluginRouteMissing id={id} name={name} onHome={() => route.navigate({ type: "home" })} />
                    )}
                  />
                </Match>
              </Switch>
              {/* One row at the screen's bottom, under the prompt and its footer: nothing worth reading sits there. */}
              <Show when={!switchOverdue() && !updater.dialogOpen() && switching()}>
                {(notice) => (
                  <SwitchNotice message={notice().message} compact={notice().compact} away={notice().away} />
                )}
              </Show>
            </box>
            <Slot path="app" />
            <PacerNotices />
            <ReviewKeys />
            <RepliesKeys />
          </Show>
        </box>
        <Show when={verticalTabsVisible()}>
          <PaneResizeHandle resize={tabsResize} left={tabsResize.size() - 1} />
        </Show>
      </box>
      <Show when={devtools() && !(route.data.type === "plugin" && route.data.id === "opencode.stats")}>
        <DevToolsBar />
      </Show>
      <Show when={!startup.skipInitialLoading}>
        <StartupLoading
          ready={() => plugins.ready() && !resolving()}
          label={() => (plugins.ready() ? "Loading session…" : "Loading plugins…")}
        />
      </Show>
      <Show when={showReconnecting() && (!inSwitch() || switchOverdue())}>
        <Reconnecting managed={client.restart !== undefined} failure={client.connection.failure()} />
      </Show>
      <MediaHost />
      <MigrationOverlay />
    </box>
  )
}
