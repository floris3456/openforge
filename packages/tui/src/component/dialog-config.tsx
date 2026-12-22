import type { AutoUpdateStatus, ConfigEntry, ExperimentalConfigUpdateInput, PacerSettings } from "@opencode/client"
import { Attention } from "@opencode/schema/attention"
import { Schema } from "effect"
import { mapValues } from "remeda"
import { createEffect, createMemo, createSignal, on, useContext } from "solid-js"
import { attentionEventDefaults, copyMode, useConfig, useNewDesigns, type AttentionEvent } from "../config"
import { useOptionalAttention } from "../context/attention"
import { ClientContext } from "../context/client"
import { usePacer } from "../context/pacer"
import { useRichMedia } from "../config/flag"
import { useThemes } from "../context/theme"
import { DialogMuted, mutedSummary, type MutedModel } from "../pacer/muted"
import { RESET_SOON_DAYS } from "../pacer/resets"
import { AGENT_THEME, themeLabel } from "../theme/agent"
import { useDialog, type DialogContext } from "../ui/dialog"
import { DialogSelect, DialogSelectChoice } from "../ui/dialog-select"
import { useToast } from "../ui/toast"
import { DialogPictureDays } from "./dialog-picture-days"
import { DialogThemeList } from "./dialog-theme-list"
import { DialogThemeCustomize } from "./dialog-theme-customize"
import { DialogThemeAgent } from "./dialog-theme-agent"

type Setting = {
  title: string
  category: string
  path: string[]
  /** Shown below the list while the setting is selected, under the "new-designs" experiment. */
  description: string
  default: unknown
  /** The default under the `rich_media` flag, when it differs. */
  richMediaDefault?: unknown
  values?: readonly unknown[]
  labels?: readonly string[]
  step?: number
  min?: number
  max?: number
  format?: (value: unknown) => string
  keywords?: readonly string[]
  /** Under the "new-designs" experiment, enter opens this picker instead of cycling. ←/→ still cycle. */
  open?: (dialog: DialogContext, value: unknown) => void
  /**
   * Kept by CLIProxyPacer for all your chats instead of in the TUI config (spec cliproxypacer-cold-ask, section 2):
   * read from it when Settings opens, written to it, and shown only while one is set up and answering. `path` is then
   * only the setting's ID.
   */
  pacer?: keyof PacerSettings
  /** openforge: a sound row of this event, which plays the sound it moves to once, as a preview. */
  preview?: AttentionEvent
  /**
   * openforge (spec auto-update): the service's automatic updates, the `update` key of its global config, instead of
   * the TUI config: read from the service when Settings opens and written to it. Shown once the service answered.
   */
  update?: true
  /**
   * openforge (spec images): a key of the service's global config, which the service reads, instead of the
   * TUI config: read from the service when Settings opens and written to it. Shown once the service answered.
   */
  service?: ServiceKey
  /** openforge: the longer explanation a row's help shows. */
  help?: string
}

// openforge (notifications step 2): each event's notification switch and sound, and Subagent done's levels.
const eventRows = (
  [
    ["done", "Done", "a chat's final reply, when nothing it started still runs or it says it is done"],
    ["look", "Look", "a reply with something worth seeing now, while the chat's work may go on"],
    ["question", "Question", "a question, form or permission that waits for you, or a reply that asks"],
    ["blocked", "Blocked", "a reply of a chat that can't go on without you"],
    ["reply", "Reply", "every final reply of a chat, also while its subagents or shells run"],
    ["subagent_done", "Subagent done", "a subagent's final reply"],
    ["error", "Error", "a failed turn"],
    ["pacer", "Needs attention", "something new that needs your attention on CLIProxyPacer"],
  ] as const
).flatMap(([event, title, what]): Setting[] => [
  {
    title: `${title}: notification`,
    // CLIProxyPacer's rows show only while it answers.
    category: event === "pacer" ? "CLIProxyPacer" : "Alerts",
    path: ["attention", "events", event, "notification"],
    description: `Whether ${what} shows a system notification`,
    help: [
      event === "pacer"
        ? `A system notification for ${what}: an account that needs signing in, quota running out, a failing client and the rest of its dashboard's Needs attention, each once when it appears (again only after it was gone 30 minutes). Only one TUI raises it, with a link to the dashboard page where it is fixed; with no TUI open, \`openforge notify\` still gets it. Needs the owner to turn on "Needs attention" for this client key on CLIProxyPacer. It shows only while the terminal is not focused.`
        : `A system notification for ${what}. It shows only while the terminal is not focused (a terminal that doesn't report focus counts as not focused), and only for the chat this TUI shows, with its subagents: its other tabs raise none, and of several TUIs on one chat only one plays and shows it.`,
      ...(event === "question"
        ? ["A permission this TUI accepts by itself (Permissions: auto accept) raises none."]
        : []),
      'Needs "Notifications" on. Through tmux or ssh, see "Notification protocol".',
    ].join(" "),
    default: attentionEventDefaults[event].notification,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["alerts", "desktop notifications", event.replace("_", " ")],
  },
  {
    title: `${title}: sound`,
    category: event === "pacer" ? "CLIProxyPacer" : "Alerts",
    path: ["attention", "events", event, "sound"],
    description: `The sound for ${what}; a file set in cli.json shows as its path`,
    help: `The sound played for ${what}, also while the terminal is focused, for the chat this TUI shows and its subagents, once however many TUIs show it. Moving to a sound plays it once. A sound file set in cli.json shows here as its path. Needs "Sounds" on; "Volume" sets how loud. When \`openforge notify\` runs on the machine you sit at, the sound plays there instead.`,
    default: attentionEventDefaults[event].sound,
    values: ["off", ...Attention.sounds],
    keywords: ["alerts", "audio", "sound effects", event.replace("_", " ")],
    preview: event,
  },
  ...(event === "subagent_done"
    ? [
        {
          title: `${title}: levels`,
          category: "Alerts",
          path: ["attention", "events", event, "levels"],
          description: "How many levels of subagents below a chat count; 1 is the chat's own subagents",
          help: 'Which subagents\' final replies count as "Subagent done": 1 is the subagents a chat started, 2 adds the subagents those started, and so on.',
          default: 1,
          values: [1, 2, 3, 4, 5, 6, 7, 8, 9],
          keywords: ["alerts", "depth", "subagent done"],
        },
      ]
    : []),
])

const pacerRows = eventRows.filter((row) => row.category === "CLIProxyPacer")

export const settings: Setting[] = [
  {
    title: "Theme",
    category: "Appearance",
    path: ["theme", "name"],
    description: "Color theme of this project, else the global theme",
    help: 'The colors of the whole interface, for the project on screen: its own theme, or the global theme while it has none. Enter opens the list of themes, with a preview as you move through it; picking a theme saves it for this project, and picking the global theme returns the project to it. Outside a project it sets the global theme. The list holds Agent colours (see that setting), the built-in themes and any theme files you added. Light and dark variants follow "Color mode".',
    default: "opencode",
    keywords: ["color scheme", "colors", "project theme"],
    open: (dialog) =>
      dialog.replace(() => (
        <DialogThemeList onClose={() => dialog.replace(() => <DialogConfig current="theme.name" />)} />
      )),
  },
  {
    title: "Global theme",
    category: "Appearance",
    // openforge (spec project-themes): only the row's ID; it reads and writes the global theme through the theme.
    path: ["theme", "global"],
    description: "Color theme of every project without its own",
    help: "The theme every project shows while it has no theme of its own, and the screen outside a project. Enter opens the list of themes; a project with its own theme keeps it.",
    default: "opencode",
    keywords: ["color scheme", "colors", "default theme"],
    open: (dialog) =>
      dialog.replace(() => (
        <DialogThemeList scope="global" onClose={() => dialog.replace(() => <DialogConfig current="theme.global" />)} />
      )),
  },
  {
    title: "Your themes",
    category: "Appearance",
    // openforge (spec custom-themes): only the row's ID; Enter opens the customizer, whose command is "Customize themes".
    path: ["theme", "customize"],
    description: "Your own themes: copy one, choose which colour goes where, import a scheme",
    help: "Your own themes, each a file in the global themes folder. Copy any theme into one of your own under a name you give, set which colour each part of the screen uses, or import a colour scheme from a scheme site (base16 or base24, an opencode theme, or a terminal scheme of iTerm2, Windows Terminal, Ghostty, kitty, Alacritty, Xresources, Gogh or terminal.sexy).",
    default: "",
    keywords: ["custom theme", "colors", "import", "base16", "color scheme"],
    open: (dialog) =>
      dialog.replace(() => (
        <DialogThemeCustomize onClose={() => dialog.replace(() => <DialogConfig current="theme.customize" />)} />
      )),
  },
  {
    title: "Agent colours",
    category: "Appearance",
    // openforge (spec agent-theme): Enter opens the agent theme's settings, kept in theme.agent.
    path: ["theme", "agent"],
    description: "Tell agent chats apart: parts of the screen take the colour of the chat's agent",
    help: "A special theme, first in the list of themes, that tells agent chats (and the windows that show them) apart: the parts of the screen you choose take the colour of the agent of the chat on screen, and every other colour stays its base theme's. Status, diff and code colours never change. Enter opens its settings: use it, its base theme, how strongly, and which parts follow (background, panels, borders, accents, headings and links, text). Picking any other theme turns it off.",
    default: "off",
    keywords: ["agent theme", "agent color", "tint", "tell windows apart", "colors"],
    open: (dialog) =>
      dialog.replace(() => (
        <DialogThemeAgent onClose={() => dialog.replace(() => <DialogConfig current="theme.agent" />)} />
      )),
  },
  {
    title: "Color mode",
    category: "Appearance",
    path: ["theme", "mode"],
    description: "Dark or light variant, or follow the system",
    help: 'Picks the dark or light variant of the theme. "system" follows the light or dark mode the terminal reports, and changes with it.',
    default: "system",
    values: ["system", "dark", "light"],
    keywords: ["dark mode", "light mode", "system theme"],
  },
  {
    title: "Animations",
    category: "Appearance",
    path: ["animations"],
    description: "Whether spinners and transitions animate",
    help: "Turns on spinners, shimmering titles and other small motion. Off, the same states show as still marks, and the screen redraws only when something changes.",
    default: false,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["motion", "effects"],
  },
  {
    title: "Sidebar",
    category: "Session",
    path: ["session", "sidebar"],
    description: "Whether the sidebar shows when there is room, until you show or hide it in a chat",
    help: 'The side panel next to a chat, with its usage, files and other details. "auto" shows it when the window is wider than 120 columns, not counting vertical tabs; in a narrower window it opens over the chat with its key. "hide" keeps it closed until you open it. This is the default: showing or hiding the sidebar with its key, or folding its sections, changes only the chat on screen, in every window, and a subagent\'s chat follows its main chat until you change it there.',
    default: "auto",
    values: ["hide", "auto"],
    keywords: ["side panel"],
  },
  {
    title: "Scrollbar",
    category: "Session",
    path: ["session", "scrollbar"],
    description: "Whether a scrollbar is shown next to the chat",
    help: "Shows a scrollbar at the right edge of the chat.",
    default: false,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["scroll bar"],
  },
  {
    title: "Scroll on send",
    category: "Session",
    path: ["session", "submit_scroll"],
    description: "Whether sending a prompt jumps to the latest message",
    help: 'Where the chat is when you send a prompt: "jump to latest" scrolls to the newest message, "keep position" stays where you were reading.',
    default: "bottom",
    values: ["bottom", "keep"],
    labels: ["jump to latest", "keep position"],
    keywords: ["submit", "scroll position", "jump to latest", "follow"],
  },
  {
    title: "Thinking",
    category: "Session",
    path: ["session", "thinking"],
    description: "Whether model thinking is shown in the chat",
    help: 'Whether the model\'s thinking (its reasoning before an answer) shows in the chat. Only models that send their thinking have any. The key "session.toggle.thinking", unbound by default, switches it too.',
    default: "hide",
    values: ["hide", "show"],
    keywords: ["reasoning", "chain of thought"],
  },
  {
    title: "Markdown",
    category: "Session",
    path: ["session", "markdown"],
    description: "Whether chat markdown is rendered or shown as source",
    help: '"rendered" hides Markdown\'s markers (asterisks, backticks, link brackets) and shows the formatting; "source" shows the text as the model wrote it, markers included.',
    default: "rendered",
    values: ["source", "rendered"],
    keywords: ["syntax", "concealment", "rendering"],
  },
  {
    title: "Open links in",
    category: "Session",
    path: ["links", "open"],
    description: "Where a click on a task, a review, a chat or anything else a chat names opens it",
    help: 'What a chat names by an id, a reference or an address of CLIProxyPacer\'s dashboard shows by its kind and name, and a click opens it. "openforge" opens it here, and in your browser only what openforge has no screen for; "browser" always opens its page on the dashboard. The reviews and questions of the toolbar and the sidebar open there too.',
    default: "openforge",
    values: ["openforge", "browser"],
    keywords: ["click", "dashboard", "task", "review", "chat", "browser"],
  },
  {
    title: "Arrows go on when zoomed",
    category: "Session",
    path: ["review", "arrows_go_on"],
    description: "Whether the arrows go to another item or review on a zoomed picture too",
    help: 'In a review, ← and → go to another item and ↑ and ↓ to another review. "off": on a zoomed picture they move the picture instead. "on": they go on there too, and Shift with an arrow moves the picture. Where a note is selected, Shift with an arrow sizes the note either way.',
    default: false,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["review", "picture", "zoom", "arrow keys", "item", "move"],
  },
  {
    title: "Tool grouping",
    category: "Session",
    path: ["session", "grouping"],
    description: "Whether consecutive reads and searches are grouped",
    help: '"auto" folds a run of consecutive file reads and searches into one item; "none" shows each tool call on its own.',
    default: "auto",
    values: ["none", "auto"],
    keywords: ["transcript", "messages", "reads", "searches"],
  },
  {
    title: "Verbosity",
    category: "Session",
    path: ["session", "verbosity"],
    description: "How much tool activity is shown in the chat",
    help: 'How much of a chat\'s tool work shows. "low" sums up each run of tools and thinking; "medium" shows each tool call; "high" also opens the groups of reads, searches and instructions.',
    // openforge: each tool call shows, as before upstream 2.3 (the specs' rows); upstream defaults to "low".
    default: "medium",
    values: ["low", "medium", "high"],
    keywords: ["detail", "activity", "summary", "transcript"],
  },
  {
    title: "Optimize images",
    category: "Session",
    path: ["media", "image", "optimize"],
    service: "optimize",
    description: "Fit images to the model, keep the originals, and let the model zoom and recall them",
    help: [
      "Every image that reaches the chat (pasted, attached, or read by a tool) is converted once, on this machine, to the largest size the model reads without shrinking it itself, as WebP at the highest quality within the model's bytes per image. The full-resolution original is kept with the chat.",
      "Each image is numbered, with one line before it saying its name, original size and the size it is shown at. The model's image tool lists the chat's images, shows one again (also after a compaction), or zooms into a region of the original at full detail.",
      "Images are never changed or cut once sent, so the model's prompt cache keeps working. When the images sent leave room for less than one more full-size image, the chat says so once; the next image that would not fit compacts the chat first, and the image goes out after the summary.",
      "For now this works for Claude Opus 5.5 and newer (through Anthropic's Messages API), deepseek-v4.1-flash and gpt-6.3-astra (through Open Responses, as CLIProxyPacer serves them), from any provider; other models keep today's handling. Kept in the service's global config.",
    ].join("\n\n"),
    default: false,
    richMediaDefault: true,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["images", "optimize", "zoom", "screenshots", "vision", "originals"],
  },
  {
    title: "TPS",
    category: "Session",
    path: ["session", "tps"],
    description: "Whether tokens per second are shown for responses",
    help: "Shows the average tokens per second of a reply in the chat.",
    default: true,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["tokens per second", "throughput"],
  },
  {
    title: "New session location",
    category: "Session",
    path: ["session", "new_location"],
    description: "Directory new sessions start in",
    help: "The folder a new chat starts in: the one openforge was started in, or the folder of the chat you are in, for example its worktree.",
    default: "launch",
    values: ["launch", "inherit"],
    labels: ["launch directory", "active session"],
    keywords: ["directory", "cwd", "inherit"],
  },
  {
    title: "Permissions",
    category: "Session",
    path: ["session", "permissions"],
    description: "Whether permission requests ask you or auto accept",
    help: '"prompt" asks you before a tool does something that needs permission. "auto accept" answers yes, once each, to every request of the chat you are looking at and its subagents, and raises no notification for them. Starting openforge with --auto does the same.',
    default: "prompt",
    values: ["prompt", "autoaccept"],
    labels: ["prompt", "auto accept"],
    keywords: ["approve", "accept", "permission requests"],
  },
  {
    title: "Mode",
    category: "Tabs",
    path: ["tabs", "mode"],
    description: "Whether sessions open in tabs",
    help: 'Session tabs keep several chats open at once. "auto" turns them on, except inside herdr, which has tabs of its own; "on" and "off" always or never.',
    default: "auto",
    values: ["off", "on", "auto"],
  },
  {
    title: "Scope",
    category: "Tabs",
    path: ["tabs", "scope"],
    description: "Whether tabs are per directory or shared everywhere",
    help: '"current directory" keeps a set of tabs for each folder you start openforge in; "global" shares one set everywhere.',
    default: "cwd",
    values: ["cwd", "global"],
    labels: ["current directory", "global"],
  },
  {
    title: "Layout",
    category: "Tabs",
    path: ["tabs", "layout"],
    description: "Whether tabs run along the top or down the side",
    help: '"horizontal" puts the tabs in a strip at the top; "vertical" in a column on the left, which leaves less width for the chat.',
    default: "horizontal",
    values: ["horizontal", "vertical"],
    keywords: ["sidebar", "orientation", "left"],
  },
  {
    title: "Indicators",
    category: "Tabs",
    path: ["tabs", "indicators"],
    description: "Whether tabs show status icons or always numbers",
    help: '"status icons" marks each tab with its chat\'s state, such as working or waiting for you; "always show numbers" shows the tab\'s number instead.',
    default: "status",
    values: ["status", "numbers"],
    labels: ["status icons", "always show numbers"],
    keywords: ["tab numbers", "number mode", "status icons"],
  },
  {
    title: "Layout",
    category: "Diffs",
    path: ["diffs", "view"],
    description: "Whether diffs are side by side or in one column",
    help: 'How the diff viewer lays out changes. "auto" shows old and new side by side when the panel is wide enough, else one column; "split" and "unified" always pick one.',
    default: "auto",
    values: ["auto", "split", "unified"],
    keywords: ["diff layout", "split diff", "unified diff"],
  },
  {
    title: "Wrapping",
    category: "Diffs",
    path: ["diffs", "wrap"],
    description: "Whether long lines in diffs wrap",
    help: '"word" wraps long lines in diffs at word boundaries; "none" cuts them at the edge, so each line keeps one row.',
    default: "word",
    values: ["none", "word"],
    keywords: ["diff wrap", "word wrap", "line wrap"],
  },
  {
    title: "File tree",
    category: "Diffs",
    path: ["diffs", "tree"],
    description: "Whether a file tree is shown next to diffs",
    help: "Shows the changed files as a tree beside the diff, when the panel is wide enough. Click a file to go to it, or a folder to open or close it.",
    default: true,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["diff files"],
  },
  {
    title: "Single patch",
    category: "Diffs",
    path: ["diffs", "single"],
    description: "Whether diffs show one file at a time",
    help: "Shows one file's changes at a time instead of all files in one scroll; n and p move to the next and previous file.",
    default: false,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["one file", "selected file"],
  },
  {
    title: "Scroll speed",
    category: "Input",
    path: ["scroll", "speed"],
    description: "How far each scroll step moves",
    help: 'How many lines one step of the mouse wheel or touchpad scrolls. Not used while "Acceleration" is on.',
    default: 3,
    step: 0.25,
    min: 0.25,
    max: 10,
    format: (value) => Number(value).toFixed(2),
    keywords: ["scrolling"],
  },
  {
    title: "Acceleration",
    category: "Input",
    path: ["scroll", "acceleration"],
    description: "Whether scrolling speeds up the faster you scroll",
    help: 'Scrolls further the faster you turn the wheel or swipe, as macOS does. While it is on, "Scroll speed" is not used.',
    default: false,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["scroll acceleration"],
  },
  {
    title: "Mouse",
    category: "Input",
    path: ["mouse"],
    description: "Whether the interface responds to the mouse",
    help: "Lets the interface take clicks, the wheel and drag selection. Off, the mouse goes to the terminal itself, for its own selection and scrollback.",
    default: true,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["mouse capture"],
  },
  {
    title: "Editor context",
    category: "Input",
    path: ["prompt", "editor"],
    description: "Whether your editor's selection is added to prompts",
    help: "When an editor is connected (through its extension, or Zed), its open file and selection show above the prompt and are sent with your next message. You can dismiss one selection there; this switches the whole feature.",
    default: true,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["file context", "prompt context", "editor selection"],
  },
  {
    title: "Large pastes",
    category: "Input",
    path: ["prompt", "paste"],
    description: "Whether large pastes are summarized or shown in full",
    help: '"compact" shows a paste of three or more lines, or over 150 characters, as one "[Pasted ~N lines]" placeholder; the full text is still sent. "full" puts the whole text in the prompt.',
    default: "compact",
    values: ["compact", "full"],
    keywords: ["paste summary", "clipboard", "pasted content"],
  },
  {
    title: "Image previews",
    category: "Input",
    path: ["prompt", "image_preview"],
    description: "Whether attached images are previewed in the prompt",
    help: "Shows thumbnails of the images attached to the prompt, above it, before you send them. Clicking one opens it in the image viewer. Inside tmux, with Ghostty 1.4 or later or kitty attached and allow-passthrough on, they are drawn with the terminal's own graphics.",
    default: false,
    richMediaDefault: true,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["attachments", "clipboard", "images", "prompt"],
  },
  {
    title: "Shortcut hints",
    category: "Input",
    path: ["prompt", "hints"],
    description: "Whether agent and command shortcuts are shown under the prompt",
    help: "The line under the prompt that names the keys for switching agents and for the command list. Off leaves that space empty; the keys go on working.",
    default: true,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["footer hints", "keybind hints", "tab agents", "ctrl+p commands", "prompt"],
  },
  {
    title: "Leader timeout",
    category: "Input",
    path: ["leader", "timeout"],
    description: "How long the leader key waits for the next key",
    help: "Shortcuts like <leader>q start with the leader key. This is how long openforge waits after it for the next key before giving up.",
    default: 2000,
    step: 250,
    min: 250,
    max: 10000,
    format: (value) => `${value} ms`,
    keywords: ["leader key", "shortcut timeout"],
  },
  {
    title: "Notifications",
    category: "Alerts",
    path: ["attention", "notifications"],
    description: "Whether to notify when a session needs attention",
    help: "The main switch for system notifications; each event below has its own switch too. A notification shows only while the terminal is not focused (a terminal that doesn't report focus counts as not focused), and only for the chat this TUI shows, with its subagents: its other tabs raise none, and of several TUIs on one chat only one plays and shows it.",
    default: true,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["system notifications", "desktop notifications", "alerts"],
  },
  {
    title: "Sounds",
    category: "Alerts",
    path: ["attention", "sound"],
    description: "Whether a sound plays when a session needs attention",
    help: "The main switch for alert sounds; each event below picks its own sound too. Sounds play also while the terminal is focused, only for the chat this TUI shows and its subagents, once however many TUIs show it. When `openforge notify` runs on the machine you sit at, the sound plays there instead.",
    default: true,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["audio", "sound effects", "alerts"],
  },
  {
    title: "Volume",
    category: "Alerts",
    path: ["attention", "volume"],
    description: "Volume of alert sounds",
    help: "How loud alert sounds play, from 0 to 100%.",
    default: 0.4,
    step: 0.1,
    min: 0,
    max: 1,
    format: (value) => `${Math.round(Number(value) * 100)}%`,
    keywords: ["sound volume", "audio volume"],
  },
  {
    title: "Away after",
    category: "Alerts",
    path: ["attention", "away_after"],
    description: "How long you count as being at this PC after you last used openforge",
    help: "A reply makes one sound. While you are at this PC it plays here, and your phone shows the reply without one; while the app is open in front of you, it plays there and this PC stays silent; of the two, the one you used last counts. You are at this PC until this long after your last key, mouse or change of window in openforge. Away from both, each sounds as it is set.",
    default: 3,
    step: 0.5,
    min: 0.5,
    max: 60,
    format: (value) => `${value} min`,
    keywords: ["phone", "sound", "at the pc", "one sound", "quiet"],
  },
  {
    title: "Notification protocol",
    category: "Alerts",
    path: ["attention", "protocol"],
    description:
      "The terminal's notification sequence; set one when tmux or ssh hides the terminal. Applies on restart",
    help: 'The escape sequence that asks the terminal for a notification. "auto" picks it from the terminal\'s name; behind tmux it asks tmux which terminal is attached. Set one when that fails, for example over ssh: OSC 99 (kitty, foot), OSC 777 (Ghostty, WezTerm, Konsole, GNOME and other VTE terminals, Windows Terminal), OSC 9 (iTerm2, Terminal.app). Applies when openforge starts.',
    default: "auto",
    values: ["auto", "osc99", "osc777", "osc9"],
    labels: ["auto", "OSC 99", "OSC 777", "OSC 9"],
    keywords: ["tmux", "ssh", "osc", "escape sequence", "desktop notifications"],
  },
  ...eventRows.filter((row) => row.category === "Alerts"),
  {
    title: "Release highlights",
    category: "Alerts",
    path: ["highlights"],
    description: "Whether release highlights are shown after an update",
    help: "After openforge updates, it shows a short list of what is new in that release once, on an idle home screen.",
    default: true,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["what's new", "changelog", "release notes"],
  },
  // openforge (spec attention-notifications): CLIProxyPacer's Needs attention, an event of its own, under its heading.
  ...pacerRows,
  // Cache notices (spec cliproxypacer-cache-notices, section 4): OpenCodePlus's rows and defaults, this TUI's own.
  {
    title: "Cache notices",
    category: "CLIProxyPacer",
    path: ["cliproxypacer", "notices", "enabled"],
    description: "Whether a cache miss or partial reuse shows a card; none for an expired cache or a compaction",
    help: "While a chat's requests go through CLIProxyPacer, a card shows in a corner when a request missed the prompt cache or reused only part of it, and so paid for more tokens than it needed. An expired cache or a compaction shows none: those are expected. The rows below tune which cards show and for how long.",
    default: true,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["cache miss", "notices", "partial", "notifications"],
  },
  {
    title: "Cache notices from",
    category: "CLIProxyPacer",
    path: ["cliproxypacer", "notices", "from"],
    description: "Whose cache notices show: all chats', or the shown chat's and its subagents'",
    help: '"all chats" shows the cache notices of every chat of this service; "this chat and its subagents" only those of the chat on screen and its subagents.',
    default: "all",
    values: ["all", "chat"],
    labels: ["all chats", "this chat and its subagents"],
    keywords: ["cache miss", "notices", "sessions", "subagents"],
  },
  {
    title: "Cache notice lifetime",
    category: "CLIProxyPacer",
    path: ["cliproxypacer", "notices", "lifetime"],
    description: "How long a cache notice stays after its request",
    help: "How long a cache notice stays, counted from its request, unless you open or dismiss it first.",
    default: 15,
    values: [15, 30, 60, 120],
    labels: ["15 minutes", "30 minutes", "60 minutes", "120 minutes"],
    keywords: ["cache miss", "notices", "persist", "minutes"],
  },
  {
    title: "Cache notice minimum",
    category: "CLIProxyPacer",
    path: ["cliproxypacer", "notices", "minimum"],
    description: "The fewest tokens not reused that show a cache notice",
    help: 'A cache notice shows only when at least this many prompt tokens were not reused. "any loss" shows them all.',
    default: 0,
    values: [0, 1000, 10000, 50000, 100000],
    labels: ["any loss", "1K tokens", "10K tokens", "50K tokens", "100K tokens"],
    keywords: ["cache miss", "notices", "threshold", "tokens"],
  },
  {
    title: "Cache notices for",
    category: "CLIProxyPacer",
    path: ["cliproxypacer", "notices", "kinds"],
    description: "Whether partial reuse shows a cache notice too, or misses only",
    help: '"misses and partial reuse" shows a card for both; "misses only" leaves out requests that reused part of the cache.',
    default: "all",
    values: ["all", "misses"],
    labels: ["misses and partial reuse", "misses only"],
    keywords: ["cache miss", "notices", "partial"],
  },
  {
    title: "Opened cache notice disappears",
    category: "CLIProxyPacer",
    path: ["cliproxypacer", "notices", "dismiss"],
    description: "Whether an opened or dismissed cache notice leaves every TUI, or only this one for a day",
    help: '"in every TUI" removes a notice you opened or dismissed from all TUIs of this service; "only in this TUI" removes it here only and keeps it dismissed for a day.',
    default: "every-tui",
    values: ["every-tui", "this-tui"],
    labels: ["in every TUI", "only in this TUI"],
    keywords: ["cache miss", "notices", "dismiss", "every tui"],
  },
  {
    title: "Usage reset ends soon",
    category: "CLIProxyPacer",
    path: ["cliproxypacer", "resets", "soon_days"],
    description: "How long before its end an unused usage reset stands out in the sidebar",
    help: "The sidebar lists the usage resets your accounts have unused. One stands out when it ends within this time, or when it refills a week that is nearly used up.",
    default: RESET_SOON_DAYS,
    values: [1, 3, 7, 14, 30],
    labels: ["1 day", "3 days", "7 days", "14 days", "30 days"],
    keywords: ["usage", "reset", "quota", "limit", "refill", "expires"],
  },
  // openforge (2026-11-21): muted models, a list that Enter opens in its own picker.
  {
    title: "Muted models",
    category: "CLIProxyPacer",
    path: ["cliproxypacer", "notices", "muted"],
    description: "Models of a provider whose cache misses show no card when the provider caused them",
    help: "A muted model of a provider shows no cache notice for a loss the provider caused: nothing openforge sent changed, yet the provider didn't reuse its cache, or CLIProxyPacer couldn't tell why. A loss openforge, CLIProxyPacer or the chat caused (a changed prompt, another account or model) still shows a card. Enter opens the list: the muted models first, then every model CLIProxyPacer serves, under its provider; Enter mutes or unmutes one. In an opened cache notice, \"mute model\" mutes its model.",
    default: [],
    format: (value) => mutedSummary(value as readonly MutedModel[]),
    keywords: ["cache miss", "notices", "mute", "provider", "model", "hide"],
    open: (dialog) =>
      dialog.replace(() => (
        <DialogMuted onClose={() => dialog.replace(() => <DialogConfig current="cliproxypacer.notices.muted" />)} />
      )),
  },
  {
    title: "Automatic updates",
    category: "Updates",
    path: ["update"],
    update: true,
    description:
      "Whether the background service installs a new release by itself and switches to it, at the end of the running steps; it checks every 15 minutes",
    help: "With it on, this machine's background service looks for a new openforge release when it starts and every 15 minutes, installs it next to the running one and switches to it as `openforge upgrade` does: running chats pause at the end of their step and go on after. A failed update rolls back and that release isn't tried again. Off (the default), nothing is checked in the background, and a TUI that starts says when an update is out. Each machine has its own setting, in its global config. Shows \"unavailable\", with the reason, where openforge can't update itself, such as a source checkout.",
    default: false,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["upgrade", "update", "release", "auto update", "version"],
  },
  {
    title: "Database on its own thread",
    category: "Service",
    path: ["database", "own_thread"],
    service: "ownThread",
    description:
      "Whether the background service works on its database apart from the chats, so that no slow read or write holds them all up",
    help: "The background service keeps all chats in one database. On (the default), a thread of its own reads and writes that database, and only the chat that needs a slow read or write waits for it; the service takes some more memory. Off, the thread that runs every chat does it, so one slow read or write makes all of them stand still. A change is in force at once, both ways: nothing restarts, running chats go on, and nothing stored is lost. Kept in the service's global config, so each machine has its own.",
    default: true,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["storage", "sqlite", "freeze", "standstill", "performance", "thread"],
  },
  {
    title: "Keep subagents' pictures",
    category: "Service",
    path: ["media", "subagent_picture_days"],
    service: "pictureDays",
    description: "How many days after its last change a subagent's chat keeps its pictures",
    help: [
      "Pictures take most of the space chats need. A chat that nothing changed for some days loses its pictures: a line of text stands where each was, and its messages stay. This is the number of days for the chats of subagents; 30 is usual.",
      "A lower number removes the pictures of every subagent's chat older than that at once, and they don't come back. A higher number keeps what is still there. The change is in force at once, and ends a removal that is under way.",
      "Your own chats keep their pictures for 30 days whatever this says, and so does a subagent's chat you wrote in. A picture that another chat still shows stays. Enter opens the number to type; type 30 to go back. Kept in the service's global config, so each machine has its own.",
    ].join("\n\n"),
    default: 30,
    format: (value) => (value === 1 ? "1 day" : `${value} days`),
    keywords: ["images", "screenshots", "storage", "disk space", "remove", "delete", "expire", "agents"],
    open: (dialog, value) =>
      dialog.replace(() => (
        <DialogPictureDays
          value={Number(value)}
          usual={30}
          onClose={() => dialog.replace(() => <DialogConfig current="media.subagent_picture_days" />)}
        />
      )),
  },
  {
    title: "Window title",
    category: "Terminal",
    path: ["terminal", "title"],
    description: "Whether the window title shows the current session",
    help: "Sets the terminal window's title to the chat you are in (its first 40 characters), or to openforge on the home screen.",
    default: true,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["terminal title", "tab title"],
  },
  {
    title: "Copy behavior",
    category: "Terminal",
    path: ["terminal", "copy"],
    description: "Whether selecting text copies it",
    help: '"select" copies text to the clipboard as soon as you finish selecting it with the mouse; "manual" copies a selection when you right-click; "primary" copies it for a middle click only, and "both" to the clipboard as well.',
    default: copyMode({}),
    values: ["manual", "select", "primary", "both"],
    keywords: ["selection", "clipboard", "primary selection", "middle click"],
  },
  {
    title: "Compact cold chats first",
    category: "CLIProxyPacer",
    path: ["cliproxypacer", "compact_cold_first"],
    pacer: "compactColdFirst",
    description:
      "For all chats: whether a large chat whose cache went cold compacts on a cheap model before its next step",
    help: "When a large chat's prompt cache has gone cold, its next step would pay for its whole history again. With this on, CLIProxyPacer asks openforge to compact the chat first on a cheap model it picks, so that step starts from a short summary. Only chats that compact automatically do it. This row is CLIProxyPacer's setting for all your chats; <leader>f switches it for one chat. Works only while CLIProxyPacer is connected.",
    default: false,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["cliproxypacer", "compaction", "summary", "cold cache", "cheap model"],
  },
  {
    title: "Compact before cold",
    category: "CLIProxyPacer",
    path: ["cliproxypacer", "compact_before_cold"],
    pacer: "compactBeforeCold",
    description: "For all chats: whether an idle chat compacts on its own model before its cache goes cold",
    help: "With this on, an idle chat compacts on its own model shortly before its prompt cache goes cold, while the summary can still read the cache cheaply. On follows each provider's ping settings where CLIProxyPacer has them, which can leave a provider's chats alone. A chat with a running or queued step is left alone. The toolbar shows when it will compact. This row is CLIProxyPacer's setting for all your chats; <leader>j switches it for one chat. Works only while CLIProxyPacer is connected.",
    default: false,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["cliproxypacer", "compaction", "summary", "warm cache", "idle"],
  },
  {
    title: "Summaries written by",
    category: "CLIProxyPacer",
    path: ["cliproxypacer", "summary_writer"],
    pacer: "summaryWriter",
    description:
      "For all chats: who writes a chat's summary when it compacts; openforge does whenever CLIProxyPacer can't",
    help: "Who writes a chat's summary when it compacts. \"CLIProxyPacer\" uses its own summary prompt, on a cheap model when the chat is cold; openforge keeps the summary as its own, so the chat goes on the same way on any provider. Claude chats follow it too: CLIProxyPacer writes their summary from the chat's last request, so it reads the chat's cache while it is warm. Where CLIProxyPacer can't write one, openforge does. \"openforge\" always writes it; on a Claude model it sends the chat's own request, which also reads the cache. Kept by CLIProxyPacer for all your chats.",
    default: "cliproxypacer",
    values: ["cliproxypacer", "openforge"],
    labels: ["CLIProxyPacer", "openforge"],
    keywords: ["cliproxypacer", "compaction", "summary", "writer", "server"],
  },
  {
    title: "Keep my messages in summaries",
    category: "CLIProxyPacer",
    path: ["cliproxypacer", "keep_user_messages"],
    pacer: "keepUserMessages",
    description:
      "For all chats: whether CLIProxyPacer keeps the earlier messages word for word after its summaries, yours first",
    help: "When CLIProxyPacer writes a chat's summary, it also keeps the chat's earlier messages word for word after it, so the model still sees exactly what you asked: yours first, then what other agents and scripts sent, as far as there is room. Makes the summary longer, and has no effect when openforge writes the summary. Kept by CLIProxyPacer for all your chats.",
    default: false,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["cliproxypacer", "compaction", "summary", "user messages", "prompts"],
  },
  {
    title: "Developer tools",
    category: "Debug",
    path: ["debug", "devtools"],
    description: "Whether the developer tools bar is shown",
    help: "Shows a bar of diagnostics: the service, the theme, the tools, and the interface's own CPU, memory and delay. While it shows, it samples them every 2 seconds.",
    default: false,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["debug bar", "developer tools"],
  },
]

export function settingID(setting: Setting) {
  return setting.path.join(".")
}

// openforge (spec project-themes): the Theme row sets the shown project's theme, the Global theme row the global one.
function themeRow(setting: Setting) {
  const id = settingID(setting)
  if (id === "theme.name") return "project"
  if (id === "theme.global") return "global"
  if (id === "theme.customize") return "customize"
  if (id === "theme.agent") return "agent"
}

/**
 * Which Settings rows show, one rule for Settings and the command palette: the palette lists a row only where Settings
 * would show it. Each reads CLIProxyPacer's own settings when it opens, and again when CLIProxyPacer answers again
 * while it is open.
 */
export function useShownSettings() {
  const pacer = usePacer()
  // Automatic updates are the service's: read once when Settings opens. Without a service, as in some tests, the row
  // stays hidden.
  const client = useContext(ClientContext)
  const [updateStatus, setUpdateStatus] = createSignal<AutoUpdateStatus>()
  void client?.api.experimental.update.get().then(setUpdateStatus, () => undefined)
  // The service's own config keys: the last document that sets each, as the service reads them. Their rows show while
  // the read is under way, so the list doesn't move when it answers; null hides them: no service, or no answer.
  const [serviceConfig, setServiceConfig] = createSignal<ServiceConfig | null | undefined>(client ? undefined : null)
  const readServiceConfig = () =>
    client?.api.config.get().then(
      (entries) =>
        setServiceConfig(
          mapValues(SERVICE_KEYS, (key) =>
            entries
              .flatMap((entry) => (entry.type === "document" ? [key.read(entry.info)] : []))
              .findLast((value) => value !== undefined),
          ),
        ),
      () => setServiceConfig(null),
    )
  void readServiceConfig()
  // CLIProxyPacer's rows: each shown while it is on and its read answered with the row's value.
  const [pacerValues, setPacerValues] = createSignal<PacerSettings>()
  createEffect(
    on(
      () => pacer?.state() === "on",
      (answering) => {
        setPacerValues(undefined)
        if (!answering) return
        pacer!.settings().then(
          (values) => setPacerValues(values),
          () => undefined,
        )
      },
    ),
  )
  // Settings › CLIProxyPacer shows only while CLIProxyPacer answers, as its other screens do: its own settings are read
  // from it, and the cache notices' rows tune what only it sends.
  const shown = (setting: Setting) => {
    if (setting.update) return updateStatus() !== undefined
    if (setting.service) return serviceConfig() !== null
    return (
      setting.category !== "CLIProxyPacer" ||
      (pacer?.state() === "on" && (setting.pacer === undefined || pacerValues()?.[setting.pacer] !== undefined))
    )
  }
  return {
    shown,
    pacerValues,
    setPacerValues,
    updateStatus,
    setUpdateStatus,
    client,
    serviceConfig,
    readServiceConfig,
  }
}

type ConfigInfo = Extract<ConfigEntry, { type: "document" }>["info"]
type ServiceKey = "optimize" | "ownThread" | "pictureDays"
/** Without a value where the config says nothing: the row's default holds then. */
type ServiceConfig = Readonly<Record<ServiceKey, unknown>>

/**
 * The keys of the service's global config that Settings shows: where each is read, and how a switch is written; one
 * without `write` is written by the picker its row opens.
 */
const SERVICE_KEYS: Record<
  ServiceKey,
  {
    readonly read: (info: ConfigInfo) => unknown
    readonly write?: (value: boolean) => ExperimentalConfigUpdateInput
  }
> = {
  optimize: {
    read: (info) => info.media?.image?.optimize,
    write: (optimize) => ({ media: { image: { optimize } } }),
  },
  ownThread: {
    read: (info) => info.database?.own_thread,
    write: (own_thread) => ({ database: { own_thread } }),
  },
  pictureDays: {
    read: (info) => info.media?.subagent_picture_days,
  },
}

export function DialogConfig(props: { current?: string }) {
  const config = useConfig()
  const newDesigns = useNewDesigns()
  const richMedia = useRichMedia()
  const dialog = useDialog()
  const toast = useToast()
  const themes = useThemes()
  const pacer = usePacer()
  const attention = useOptionalAttention()
  const current = Math.max(
    0,
    settings.findIndex((setting) => settingID(setting) === props.current),
  )
  const [selected, setSelected] = createSignal(current)
  const [saving, setSaving] = createSignal(false)
  const {
    shown,
    pacerValues,
    setPacerValues,
    updateStatus,
    setUpdateStatus,
    client,
    serviceConfig,
    readServiceConfig,
  } = useShownSettings()
  // The setting Settings opens at, once it shows: a CLIProxyPacer row shows once its read answered. A memo, so a write's
  // new values don't move the selection back to it.
  const opening = createMemo(() => (shown(settings[current]) ? current : undefined))

  const value = (setting: Setting) => {
    const theme = themeRow(setting)
    if (theme === "customize") {
      const count = Object.keys(themes.all()).filter(themes.custom).length
      return count === 1 ? "1 of yours" : `${count} of yours`
    }
    if (theme === "agent") {
      if (themes.own === AGENT_THEME) return "on · this project"
      if (!themes.own && themes.global === AGENT_THEME) return "on · global"
      return themes.global === AGENT_THEME ? "on · global, not here" : "off"
    }
    if (theme) return theme === "global" ? themes.global : (themes.own ?? themes.global)
    if (setting.pacer) return pacerValues()?.[setting.pacer] ?? setting.default
    if (setting.update) return updateStatus()?.enabled ?? setting.default
    if (setting.service) return serviceConfig()?.[setting.service] ?? setting.default
    const current = setting.path.reduce<unknown>((result, key) => {
      if (!result || typeof result !== "object") return undefined
      return (result as Record<string, unknown>)[key]
    }, config.data)
    return current ?? (richMedia() && "richMediaDefault" in setting ? setting.richMediaDefault : setting.default)
  }
  const values = (setting: Setting) =>
    themeRow(setting) === "project" || themeRow(setting) === "global"
      ? [
          AGENT_THEME,
          ...Object.keys(themes.all()).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" })),
        ]
      : setting.values
  // A list, such as Muted models, has no value to step to: it changes in its own picker only, which Enter opens.
  const list = (setting: Setting) => !values(setting) && setting.step === undefined
  const display = (setting: Setting) => {
    if (setting.update && updateStatus()?.unavailable) return "unavailable"
    const current = value(setting)
    if (themeRow(setting) === "project" && themes.project)
      return `${themeLabel(String(current))} · ${themes.level === "project" ? "this project" : "global"}`
    if (themeRow(setting) === "project" || themeRow(setting) === "global") return themeLabel(String(current))
    if (setting.format) return setting.format(current)
    const index = setting.values?.indexOf(current)
    return index === undefined || index < 0 ? String(current) : (setting.labels?.[index] ?? String(current))
  }
  const options = createMemo(() =>
    settings.map((setting, index) => ({
      title: setting.title,
      category: setting.category,
      searchText: setting.keywords?.join(" "),
      footer: newDesigns() ? (
        <DialogSelectChoice value={display(setting)} active={selected() === index} open={setting.open !== undefined} />
      ) : (
        display(setting)
      ),
      footerOverhang: newDesigns() ? 2 : undefined,
      detail: newDesigns() ? (setting.update && updateStatus()?.unavailable) || setting.description : undefined,
      help: setting.help,
      disabled: !shown(setting),
      value: index,
    })),
  )

  async function change(direction: number, index = selected()) {
    if (saving()) return
    const setting = settings[index]
    if (!shown(setting)) return
    // Where it can't update, the row says why instead of changing.
    const unavailable = setting.update ? updateStatus()?.unavailable : undefined
    if (unavailable) return toast.show({ variant: "info", message: unavailable })
    const current = value(setting)
    const choices = values(setting)
    if (list(setting)) return
    const next = choices
      ? choices[(choices.indexOf(current) + direction + choices.length) % choices.length]
      : Math.min(setting.max!, Math.max(setting.min!, Number(current) + direction * setting.step!))
    if (next === current) return
    const theme = themeRow(setting)
    if (theme === "customize") return
    if (theme) {
      if (theme === "global") themes.setGlobal(String(next))
      else if (themes.project && next === themes.global) themes.useGlobal()
      else themes.set(String(next))
      return
    }
    if (setting.preview && Schema.is(Attention.SoundID)(next)) preview(setting.preview, next)
    setSaving(true)
    if (setting.update) {
      await client!.api.experimental.update
        .set({ enabled: next === true })
        .then(setUpdateStatus)
        .catch(toast.error)
        .finally(() => setSaving(false))
      return
    }
    const write = setting.service && SERVICE_KEYS[setting.service].write
    if (write) {
      await client!.api.experimental.config
        .update(write(next === true))
        .then(readServiceConfig)
        .catch(toast.error)
        .finally(() => setSaving(false))
      return
    }
    if (setting.pacer) {
      await pacer!
        // One of the row's own values, which are the setting's.
        .updateSettings({ [setting.pacer]: next } as Partial<PacerSettings>)
        .then((values) => setPacerValues(values))
        .catch(toast.error)
        .finally(() => setSaving(false))
      return
    }
    await config
      .update((draft) => {
        const parent = setting.path.slice(0, -1).reduce<Record<string, unknown>>((result, key) => {
          if (!result[key] || typeof result[key] !== "object") result[key] = {}
          return result[key] as Record<string, unknown>
        }, draft)
        parent[setting.path.at(-1)!] = next
      })
      .catch(toast.error)
      .finally(() => setSaving(false))
  }

  // Through the same report as an event, so a connected player plays it where you sit; never a notification. Each
  // preview has a key of its own: moving back to a sound plays it again, however soon.
  function preview(event: AttentionEvent, id: Attention.SoundID) {
    void attention?.raise({
      kind: event === "pacer" ? "default" : event,
      key: `preview/${crypto.randomUUID()}`,
      message: `Sound preview: ${id}`,
      notification: false,
      sound: { when: "always", id },
    })
  }

  return (
    <DialogSelect
      title="Settings"
      searchInTitle
      titlePlaceholder="Search settings"
      options={options()}
      // Under new designs the opening setting is focused without the current-item marker; changing a value keeps the
      // selection where it is.
      current={newDesigns() ? undefined : opening()}
      focusTarget={newDesigns() ? opening() : undefined}
      preserveSelection={newDesigns()}
      filterThreshold={0.7}
      onMove={(option) => setSelected(option.value)}
      onSelect={(option) => {
        const setting = settings[option.value]
        if (setting.open && (newDesigns() || list(setting) || themeRow(setting)))
          return setting.open(dialog, value(setting))
        void change(1, option.value)
      }}
      footerHints={
        newDesigns()
          ? []
          : themeRow(settings[selected()]) === "project" || themeRow(settings[selected()]) === "global"
            ? [
                { title: "open", label: "enter" },
                { title: "change", label: "←/→" },
              ]
            : [list(settings[selected()]) ? { title: "open", label: "enter" } : { title: "change", label: "←/→" }]
      }
      bindings={[
        {
          bind: "left",
          title: "Previous value",
          group: "Settings",
          run: () => void change(-1),
        },
        {
          bind: "right",
          title: "Next value",
          group: "Settings",
          run: () => void change(1),
        },
      ]}
    />
  )
}
