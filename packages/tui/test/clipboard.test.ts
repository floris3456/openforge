import { expect, test } from "bun:test"
import {
  createClipboard,
  type ClipboardClearResult,
  type ClipboardReadOptions,
  type ClipboardReadResult,
  type ClipboardService as CoreClipboardService,
  type ClipboardWriteOptions,
  type ClipboardWriteResult,
  type HostClipboardService,
} from "@opentui/core"
import { createClipboardAdapter, createTuiClipboard } from "../src/clipboard"
import { createPassthroughWriter } from "../src/passthrough-writer"
import { recordedTerminal, redrawBefore, writeOf } from "./fixture/terminal-output"

function coreClipboard(options: {
  read?: ClipboardReadResult
  write?: ClipboardWriteResult
  clear?: ClipboardClearResult
  onRead?: (input: ClipboardReadOptions) => void
  onWrite?: (text: string, input: ClipboardWriteOptions) => void
  onClear?: (input: ClipboardWriteOptions) => void
}): CoreClipboardService {
  return {
    async read(input) {
      options.onRead?.(input)
      return options.read ?? { status: "empty" }
    },
    async writeText(text, input) {
      options.onWrite?.(text, input)
      return (
        options.write ?? {
          host: { status: "written" },
          terminal: { status: "not-attempted", capability: "unknown" },
        }
      )
    },
    async clear(input) {
      options.onClear?.(input)
      return (
        options.clear ?? {
          host: { status: "cleared" },
          terminal: { status: "not-attempted", capability: "unknown" },
        }
      )
    },
    async dispose() {},
  }
}

const textRead = (text: string): ClipboardReadResult => ({
  status: "read",
  representation: { mimeType: "text/plain", bytes: new TextEncoder().encode(text) },
})

test("knows the clipboard's text from the local desktop, else from openforge's own last copy", async () => {
  const reads: ClipboardReadOptions["preferredTypes"][] = []
  const local = (read: ClipboardReadResult) =>
    createClipboardAdapter(coreClipboard({ read, onRead: (input) => reads.push(input.preferredTypes) }), {
      remote: false,
    })
  const signal = () => AbortSignal.timeout(5_000)

  expect(await local(textRead("from the desktop")).text(signal())).toBe("from the desktop")
  // Nothing, or no text (an image), is known: nothing to put back.
  expect(await local({ status: "empty" }).text(signal())).toBe("")
  const unsupported = local({ status: "unsupported" })
  expect(await unsupported.text(signal())).toBeUndefined()
  await unsupported.write("own copy")
  expect(await unsupported.text(signal())).toBe("own copy")
  expect(reads).toEqual([["text/plain"], ["text/plain"], ["text/plain"], ["text/plain"]])

  // Over SSH the process's clipboard is the server's, not the person's: it is not read.
  const remote = createClipboardAdapter(
    coreClipboard({ read: textRead("the server's"), onRead: (input) => reads.push(input.preferredTypes) }),
    { remote: true },
  )
  expect(await remote.text(signal())).toBeUndefined()
  await remote.write("own\0 copy")
  expect(await remote.text(signal())).toBe("own copy")
  expect(reads).toHaveLength(4)
})

test("a desktop read that outlasts its signal gives openforge's own last copy", async () => {
  const clipboard = createClipboardAdapter(
    { ...coreClipboard({}), read: () => new Promise<ClipboardReadResult>(() => {}) },
    { remote: false },
  )
  await clipboard.write("own copy")
  const controller = new AbortController()
  const text = clipboard.text(controller.signal)
  controller.abort()
  expect(await text).toBe("own copy")
})

test("clears every route and forgets openforge's own copy", async () => {
  const clears: ClipboardWriteOptions[] = []
  const clipboard = createClipboardAdapter(coreClipboard({ onClear: (input) => clears.push(input) }), {
    remote: true,
  })
  await clipboard.write("own copy")
  expect(await clipboard.clear()).toBeUndefined()
  expect(clears).toEqual([{ destination: "all-available", selection: "clipboard" }])
  expect(await clipboard.text(AbortSignal.timeout(5_000))).toBeUndefined()

  const failure = new Error("native clear failed")
  const failed = createClipboardAdapter(
    coreClipboard({
      clear: {
        host: { status: "failed", error: failure },
        terminal: { status: "local-failure", capability: "supported" },
      },
    }),
  )
  expect(await failed.clear().then(undefined, (error) => error)).toBe(failure)
  const terminal = createClipboardAdapter(
    coreClipboard({
      clear: { host: { status: "not-attempted" }, terminal: { status: "attempted", capability: "supported" } },
    }),
  )
  expect(await terminal.clear()).toBeUndefined()
})

test("adapts OpenTUI image and text reads", async () => {
  const requests: ClipboardReadOptions[] = []
  const image = createClipboardAdapter(
    coreClipboard({
      read: {
        status: "read",
        representation: { mimeType: "image/png", bytes: new Uint8Array([0, 1, 2, 255]) },
      },
      onRead: (input) => requests.push(input),
    }),
  )
  const text = "line 1\r\n\t世界"
  const plain = createClipboardAdapter(
    coreClipboard({
      read: {
        status: "read",
        representation: { mimeType: "text/plain", bytes: new TextEncoder().encode(text) },
      },
    }),
  )

  expect(await image.read()).toEqual({ data: "AAEC/w==", mime: "image/png" })
  expect(await plain.read()).toEqual({ data: text, mime: "text/plain" })
  expect(requests).toEqual([{ preferredTypes: ["image/png", "text/plain"], selection: "clipboard" }])
})

test("uses all available routes but skips the process host remotely", async () => {
  const writes = { host: 0, terminal: 0 }
  const host: HostClipboardService = {
    maxWriteBytes: 8 * 1024 * 1024,
    async read() {
      return { status: "empty" }
    },
    async writeText() {
      writes.host++
      return { status: "written" }
    },
    async clear() {
      return { status: "cleared" }
    },
    async dispose() {},
  }
  const clipboard = createClipboardAdapter(
    createClipboard({
      host,
      terminal: {
        remote: true,
        writeText() {
          writes.terminal++
          return { status: "attempted", capability: "supported" }
        },
        clear() {
          return { status: "attempted", capability: "supported" }
        },
      },
    }),
  )

  expect(await clipboard.write("hello")).toBeUndefined()
  expect(writes).toEqual({ host: 0, terminal: 1 })
})

test("removes NUL characters before writing", async () => {
  const writes: string[] = []
  const clipboard = createClipboardAdapter(
    coreClipboard({
      onWrite: (text) => writes.push(text),
    }),
  )

  expect(await clipboard.write("before\0after")).toBeUndefined()
  expect(await clipboard.write("clean")).toBeUndefined()
  expect(writes).toEqual(["beforeafter", "clean"])
})

test("rejects only when no clipboard route accepted the write", async () => {
  const writes: [string, ClipboardWriteOptions][] = []
  const failure = new Error("native clipboard failed")
  const fallback = createClipboardAdapter(
    coreClipboard({
      write: {
        host: { status: "written" },
        terminal: { status: "local-failure", capability: "supported" },
      },
    }),
  )
  const clipboard = createClipboardAdapter(
    coreClipboard({
      write: {
        host: { status: "failed", error: failure },
        terminal: { status: "local-failure", capability: "supported" },
      },
      onWrite: (text, input) => writes.push([text, input]),
    }),
  )

  expect(await fallback.write("hello")).toBeUndefined()
  expect(await clipboard.write("hello").then(undefined, (error) => error)).toBe(failure)
  expect(writes).toEqual([["hello", { destination: "all-available", selection: "clipboard" }]])
})

test.each([
  { selections: undefined, failed: "primary", writes: ["clipboard"], rejects: false },
  { selections: ["clipboard", "primary"], failed: "primary", writes: ["clipboard", "primary"], rejects: false },
  { selections: ["clipboard", "primary"], failed: "clipboard", writes: ["clipboard", "primary"], rejects: true },
  { selections: ["primary"], failed: "clipboard", writes: ["primary"], rejects: false },
  { selections: ["primary"], failed: "primary", writes: ["primary"], rejects: true },
] as const)("the first selection decides the write: %o", async (input) => {
  const writes: string[] = []
  const failure = new Error("selection failed")
  const clipboard = createClipboardAdapter(
    createClipboard({
      host: {
        maxWriteBytes: 8 * 1024 * 1024,
        async read() {
          return { status: "empty" }
        },
        async writeText(_text, options) {
          writes.push(options?.selection ?? "clipboard")
          return options?.selection === input.failed ? { status: "failed", error: failure } : { status: "written" }
        },
        async clear() {
          return { status: "cleared" }
        },
        async dispose() {},
      },
      terminal: {
        remote: false,
        writeText() {
          return { status: "not-attempted", capability: "unsupported" }
        },
        clear() {
          return { status: "not-attempted", capability: "unsupported" }
        },
      },
    }),
  )

  const result = await clipboard.write("text", input.selections).then(undefined, (error) => error)
  expect(result).toBe(input.rejects ? failure : undefined)
  expect(writes).toEqual([...input.writes])
})

test.each([
  { selections: ["clipboard", "primary"], rejected: "primary", rejects: false },
  { selections: ["clipboard", "primary"], rejected: "clipboard", rejects: true },
] as const)("only rejects when the first selection rejects: %o", async (input) => {
  const writes: string[] = []
  const failure = new Error("selection rejected")
  const clipboard = createClipboardAdapter(
    coreClipboard({
      onWrite: (_text, options) => {
        const selection = options.selection ?? "clipboard"
        writes.push(selection)
        if (selection === input.rejected) throw failure
      },
    }),
  )

  const result = await clipboard.write("text", input.selections).then(undefined, (error) => error)
  expect(result).toBe(input.rejects ? failure : undefined)
  expect(writes).toEqual([...input.selections])
})

test("rejects reads when no clipboard route is supported", async () => {
  const clipboard = createClipboardAdapter(coreClipboard({ read: { status: "unsupported" } }))

  await expect(clipboard.read()).rejects.toThrow("Clipboard read is not supported on this system")
})

test("a copy or a clear just after a frame goes out apart from it, so tmux keeps it", async () => {
  await using terminal = await recordedTerminal({ tmux: true })
  const writer = createPassthroughWriter({ renderer: terminal.setup.renderer, idle: () => terminal.session.idle() })
  const clipboard = createTuiClipboard(terminal.setup.renderer, writer)
  const apart = (needle: string) => {
    const found = writeOf(terminal.writes, needle)!
    expect(found).toBeDefined()
    expect(redrawBefore(found.write.text, found.offset)).toBe(false)
    expect(found.write.at - found.before!.at).toBeGreaterThanOrEqual(9)
  }
  await terminal.frame("two")
  const copying = clipboard.write("copied text")
  await terminal.frame("three")
  await copying
  await terminal.session.idle()
  apart(Buffer.from("copied text").toString("base64"))
  await terminal.frame("four")
  const clearing = clipboard.clear()
  await terminal.frame("five")
  await clearing
  await terminal.session.idle()
  apart("]52;c;\x1b")
  await clipboard.dispose()
  writer.dispose()
})
