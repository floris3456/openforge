import { describe, expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { deflateSync } from "node:zlib"
import { imageID, passthrough, remove, transmit } from "../../src/image/placeholder"
import { createImageTerminal, DEFAULT_CELL, type ImageOutput } from "../../src/image/terminal"
import { QUESTION } from "../../src/tmux-passthrough"
import type { TmuxClient } from "../../src/tmux-terminal"

// openforge (spec image-view, Proof): inside tmux with a terminal that draws placeholders, images go through the
// renderer's ordered output, wrapped for tmux; they go again after a resize or a focus change, and are deleted when
// they go. A TUI that can't ask tmux asks the terminal behind it through the passthrough. Everywhere else nothing is
// sent.

const ghostty: TmuxClient = { termtype: "ghostty 1.4.0", passthrough: true, cell: { width: 19, height: 42 } }
const number = { index: 110, high: 3 }
const image = {
  pixels: { width: 2, height: 1, deflated: deflateSync(new Uint8Array(8).fill(200)) },
  columns: 1,
  rows: 1,
}

function fixture(
  input: {
    client?: TmuxClient
    ansi256?: boolean
    ask?: () => Promise<TmuxClient | undefined>
    /** Whether OpenTUI knows it runs inside tmux; so whenever tmux's client is given. */
    multiplexer?: "tmux" | "none"
    passthroughMs?: number
    /** The terminal's answer to the question whether it has read everything: at once, unless the test gives it. */
    read?: "never" | "given"
  } = {},
) {
  const client = "client" in input ? input.client : ghostty
  const handlers: ((sequence: string) => boolean)[] = []
  const frames: (() => Promise<void>)[] = []
  const renderer = Object.assign(new EventEmitter(), {
    capabilities: {
      ansi256: input.ansi256 ?? true,
      multiplexer: input.multiplexer ?? (client ? "tmux" : "none"),
    },
    resolution: null as { width: number; height: number } | null,
    terminalWidth: 100,
    terminalHeight: 30,
    setFrameCallback: (callback: () => Promise<void>) => frames.push(callback),
    removeFrameCallback: (callback: () => Promise<void>) => frames.splice(frames.indexOf(callback), 1),
    prependInputHandler: (handler: (sequence: string) => boolean) => handlers.unshift(handler),
    removeInputHandler: (handler: (sequence: string) => boolean) => handlers.splice(handlers.indexOf(handler), 1),
    keyInput: new EventEmitter(),
  })
  const written: string[] = []
  const output: ImageOutput = {
    write: (bytes) => {
      const sequence = Buffer.from(bytes).toString("latin1")
      written.push(sequence)
      if (sequence === READ && !input.read) queueMicrotask(() => answer([READ_BY_NOW]))
      return true
    },
    idle: async () => {},
  }
  const terminal = createImageTerminal({
    renderer,
    output,
    client,
    ask: input.ask,
    settleMs: 1,
    passthroughMs: input.passthroughMs ?? 60_000,
    readMs: input.read === "never" ? 1 : 60_000,
  })
  // The settle delay, then every write it led to.
  const settle = async () => {
    await Bun.sleep(5)
    await terminal.drained()
  }
  /** Input coming back from the terminal, as OpenTUI hands it to its handlers: which of it one of them took. */
  const answer = (sequences: readonly string[]) => sequences.map((sequence) => handlers.some((h) => h(sequence)))
  /** What the renderer does before it draws a frame: it waits for its callbacks. */
  const before = () => Promise.all(frames.map((frame) => frame()))
  return { renderer, written, terminal, output, settle, answer, before }
}

/** The question whether the terminal has read everything, not wrapped, so that tmux itself passes it on; its answer. */
const READ = "\x1b]4;255;?\x1b\\"
const READ_BY_NOW = "\x1b]4;255;rgb:eeee/eeee/eeee\x1b\\"

/** The answers of Ghostty 1.4 with 19×42 cells, as tmux hands them to the pane. */
const GHOSTTY = ["\x1b_Gi=7254017;OK\x1b\\", "\x1b[6;42;19t", "\x1bP>|ghostty 1.4.0-arch1.1\x1b\\"]
/** Another client's: Ghostty 1.4 with 18×37 cells. */
const MAC = ["\x1b_Gi=7254017;OK\x1b\\", "\x1b[6;37;18t", "\x1bP>|ghostty 1.4.0\x1b\\"]

/** Waits for the question, which goes once the settle delay is over; the answers come after it. */
async function asked(written: readonly string[]) {
  const deadline = Date.now() + 2_000
  while (written.length === 0 && Date.now() < deadline) await Bun.sleep(1)
}

const expected = (id: number) => transmit(id, image.pixels, image.columns, image.rows).map(passthrough)

describe("when images use placeholders", () => {
  test("inside tmux, with Ghostty 1.4 or kitty attached and passthrough on", () => {
    expect(fixture().terminal.placeholders).toBe(true)
    expect(fixture({ client: { ...ghostty, termtype: "kitty(0.36.4)" } }).terminal.placeholders).toBe(true)
    expect(fixture({ client: { ...ghostty, termtype: "ghostty 1.3.1" } }).terminal.placeholders).toBe(false)
    expect(fixture({ client: { ...ghostty, termtype: "WezTerm 20240203" } }).terminal.placeholders).toBe(false)
    expect(fixture({ client: { ...ghostty, passthrough: false } }).terminal.placeholders).toBe(false)
    expect(fixture({ client: undefined }).terminal.placeholders).toBe(false)
  })

  test("without placeholders nothing is sent", () => {
    const { terminal, written } = fixture({ client: undefined })
    terminal.show(number, image)
    terminal.hide(number)
    expect(written).toEqual([])
  })
})

describe("sending", () => {
  test("an image goes through tmux's passthrough, every chunk whole and in order, then its placement", async () => {
    const { terminal, written, settle } = fixture()
    terminal.show(number, image)
    await settle()
    expect(written).toEqual(expected(imageID(number, "index")))
  })

  test("written as 24 bits, it goes under both readings", async () => {
    const { terminal, written, settle } = fixture({ ansi256: false })
    terminal.show(number, image)
    await settle()
    expect(written).toEqual([...expected(imageID(number, "index")), ...expected(imageID(number, "rgb"))])
  })

  test("output under pressure is waited out, and the order kept", async () => {
    const { terminal, written, output, settle } = fixture()
    let refusals = 2
    let idles = 0
    const write = output.write
    Object.assign(output, {
      write: (bytes: Uint8Array) => (refusals-- > 0 ? false : write(bytes)),
      idle: async () => {
        idles++
      },
    })
    terminal.show(number, image)
    await settle()
    expect(idles).toBe(2)
    expect(written).toEqual(expected(imageID(number, "index")))
  })

  test("a large image leaves room in the output for what the renderer writes meanwhile, such as a title", async () => {
    const { terminal, output, settle } = fixture()
    const pixels = {
      width: 300,
      height: 300,
      deflated: deflateSync(crypto.getRandomValues(new Uint8Array(65_536 * 5))),
    }
    let waiting = 0
    let most = 0
    Object.assign(output, {
      write: (bytes: Uint8Array) => {
        waiting += bytes.length
        most = Math.max(most, waiting)
        return true
      },
      idle: async () => {
        waiting = 0
      },
    })
    terminal.show(number, { pixels, columns: 30, rows: 15 })
    await settle()
    expect(most).toBeGreaterThan(50_000)
    expect(most).toBeLessThanOrEqual(65_536)
  })

  // tmux drops what it reads until it has drawn a frame: a picture of many pieces lost one, and its place stayed empty.
  test("after a frame no piece goes before the terminal has read everything, however long it takes", async () => {
    const { terminal, renderer, written, output, answer, settle } = fixture({ read: "given" })
    const pixels = { width: 60, height: 60, deflated: deflateSync(crypto.getRandomValues(new Uint8Array(60 * 60 * 4))) }
    const id = imageID(number, "index")
    const pieces = transmit(id, pixels, 6, 3).map(passthrough)
    expect(pieces.length).toBeGreaterThan(4)
    const write = output.write
    Object.assign(output, {
      write: (bytes: Uint8Array) => {
        write(bytes)
        // Another frame after the third piece.
        if (written.length === 4) renderer.emit("frame")
        return true
      },
    })
    renderer.emit("frame")
    terminal.show(number, { pixels, columns: 6, rows: 3 })
    await Bun.sleep(100)
    expect(written).toEqual([READ])
    expect(answer([READ_BY_NOW])).toEqual([true])
    await Bun.sleep(100)
    expect(written).toEqual([READ, ...pieces.slice(0, 3), READ])
    answer([READ_BY_NOW])
    await settle()
    expect(written).toEqual([READ, ...pieces.slice(0, 3), READ, ...pieces.slice(3)])
  })

  test("a tmux that never answers is asked three times, then a quiet gap is enough until the client changes", async () => {
    const { terminal, renderer, written, settle } = fixture({ read: "never" })
    const id = imageID(number, "index")
    for (const asked of [3, 0, 0]) {
      written.length = 0
      renderer.emit("frame")
      terminal.show(number, image)
      await settle()
      expect(written).toEqual([...Array(asked).fill(READ), ...expected(id)])
    }
    renderer.emit("focus")
    await settle()
    written.length = 0
    renderer.emit("frame")
    terminal.show(number, image)
    await settle()
    expect(written).toEqual([READ, READ, READ, ...expected(id)])
  })

  // OpenTUI tells of a frame a moment after its bytes went out: pieces written in between came right behind its end.
  test("from a frame's begin until it is out no piece goes, nor when it begins between two images", async () => {
    const { terminal, renderer, written, before, settle } = fixture()
    await before()
    terminal.show(number, image)
    await Bun.sleep(50)
    expect(written).toEqual([])
    renderer.emit("frame")
    await settle()
    expect(written).toEqual([READ, ...expected(imageID(number, "index"))])
    written.length = 0

    // The frame waited for the first image; the second, shown meanwhile, goes out before it, too.
    const other = { index: 40, high: 9 }
    terminal.show(number, image)
    await Bun.sleep(0)
    const begun = before()
    terminal.show(other, image)
    await begun
    const early = written.length
    await Bun.sleep(50)
    expect(written.length).toBe(early)
    renderer.emit("frame")
    await settle()
    const [first, second] = [number, other].map((one) => expected(imageID(one, "index")))
    expect([
      [...first!, ...second!],
      [...first!, READ, ...second!],
    ]).toContainEqual(written)
  })

  test("a frame that turns out to have nothing to draw doesn't hold an image up for long", async () => {
    const { terminal, written, before, settle } = fixture()
    await before()
    terminal.show(number, image)
    await settle()
    expect(written).toEqual([READ, ...expected(imageID(number, "index"))])
  })

  // A frame's end makes tmux drop the pieces that follow it: it comes before an image or after it, not within.
  test("a frame waits for the images going out and for those that wait for the terminal, but not for long", async () => {
    const { terminal, renderer, output, before } = fixture()
    const pixels = { width: 60, height: 60, deflated: deflateSync(crypto.getRandomValues(new Uint8Array(60 * 60 * 4))) }
    const pieces = transmit(imageID(number, "index"), pixels, 6, 3).length
    let written = 0
    let stuck = false
    const write = output.write
    Object.assign(output, {
      write: (bytes: Uint8Array) => {
        written++
        return !stuck && write(bytes)
      },
      idle: () => Bun.sleep(stuck ? 60_000 : 2),
    })
    terminal.show(number, { pixels, columns: 6, rows: 3 })
    while (written === 0) await Bun.sleep(0)
    await before()
    expect(written).toBe(pieces)

    renderer.emit("frame")
    terminal.show(number, { pixels, columns: 6, rows: 3 })
    await Bun.sleep(0)
    await before()
    // The question, then all of its pieces.
    expect(written).toBe(2 * pieces + 1)
    renderer.emit("frame")
    terminal.show(number, image)
    await terminal.drained()

    stuck = true
    const soFar = written
    terminal.show(number, { pixels, columns: 6, rows: 3 })
    while (written === soFar) await Bun.sleep(0)
    const from = performance.now()
    await before()
    expect(performance.now() - from).toBeLessThan(2_000)
  })

  test("an image goes once; one replaced or gone before its turn doesn't go at all, as under a drag", async () => {
    const { terminal, written, settle } = fixture()
    for (let at = 0; at < 6; at++) terminal.show(number, image)
    await settle()
    expect(written).toEqual(expected(imageID(number, "index")))
    written.length = 0
    terminal.show(number, image)
    terminal.hide(number)
    await settle()
    expect(written).toEqual([passthrough(remove(imageID(number, "index")))])
  })

  // tmux types a terminal's answers into the pane active when they come. Asked for each image, they came into the
  // person's other pane, also with focus events, as he had left openforge's meanwhile (workspace task d930g1095e70).
  test.each([
    ["with focus events, while its pane has focus", { client: ghostty }, ["focus"]],
    ["without focus events, TMUX set, after a key", { client: ghostty }, ["keypress"]],
    ["without focus events and without TMUX, after a key", { client: undefined, multiplexer: "tmux" }, ["keypress"]],
  ] as const)("no image asks the terminal for an answer: %s", async (_, given, events) => {
    const { terminal, renderer, written, settle, answer } = fixture(given)
    if (!given.client) answer(GHOSTTY)
    await settle()
    for (const event of events) (event === "focus" ? renderer : renderer.keyInput).emit(event, {})
    await settle()
    written.length = 0
    terminal.show(number, image)
    await settle()
    expect(written.length).toBeGreaterThan(0)
    expect(written.filter((sequence) => !/(_G|,)q=2,/.test(sequence))).toEqual([])
  })

  test("an image that goes is deleted from the terminal, and not sent again", async () => {
    const { terminal, written, renderer, settle } = fixture()
    terminal.show(number, image)
    terminal.hide(number)
    await settle()
    expect(written.slice(-1)).toEqual([passthrough(remove(imageID(number, "index")))])
    written.length = 0
    renderer.emit("resize", 120, 40)
    await settle()
    expect(written).toEqual([])
  })
})

describe("sending again", () => {
  test.each(["resize", "focus"])("after a %s every image goes again, once for a burst", async (event) => {
    const { terminal, written, renderer, settle } = fixture()
    terminal.show(number, image)
    const other = { index: 40, high: 9 }
    terminal.show(other, image)
    await settle()
    written.length = 0
    renderer.emit(event)
    renderer.emit(event)
    renderer.emit(event)
    await settle()
    expect(written).toEqual([...expected(imageID(number, "index")), ...expected(imageID(other, "index"))])
  })

  test("tmux is asked again; a new cell size refits the images instead", async () => {
    let asked = 0
    const { terminal, written, renderer, settle } = fixture({
      ask: async () => {
        asked++
        return { ...ghostty, cell: { width: 10, height: 21 } }
      },
    })
    terminal.show(number, image)
    await settle()
    written.length = 0
    expect(terminal.cell()).toEqual({ width: 19, height: 42 })
    renderer.emit("resize", 120, 40)
    await settle()
    expect(asked).toBe(1)
    expect(terminal.cell()).toEqual({ width: 10, height: 21 })
    // Each image's view fits it to the new cell and shows it; nothing old goes again.
    expect(written).toEqual([])
  })
})

describe("the client attached now", () => {
  test("a TUI started before a client attached draws placeholders once one that shows them attaches", async () => {
    const { terminal, renderer, settle } = fixture({
      client: { termtype: "", passthrough: true },
      ask: async () => ghostty,
    })
    expect(terminal.placeholders).toBe(false)
    renderer.emit("resize", 140, 47)
    await settle()
    expect(terminal.placeholders).toBe(true)
    expect(terminal.cell()).toEqual({ width: 19, height: 42 })
  })

  // tmux tells every pane the theme once a client has attached and named its colours, also without focus events.
  test("one that attaches without a change of size or focus is asked for when tmux tells its theme", async () => {
    const { terminal, answer, settle, written } = fixture({
      client: { termtype: "", passthrough: true },
      ask: async () => ghostty,
    })
    // The report stays OpenTUI's: nobody takes it.
    expect(answer(["\x1b[?997;1n"])).toEqual([false])
    await settle()
    expect(terminal.placeholders).toBe(true)
    terminal.show(number, image)
    await settle()
    written.length = 0
    // Gone and attached again, its terminal has lost the images.
    answer(["\x1b[?997;1n"])
    await settle()
    expect(written).toEqual(expected(imageID(number, "index")))
  })

  test("where tmux tells nothing, the first key asks, once for a terminal without a name", async () => {
    let asked = 0
    let next: TmuxClient = { termtype: "", passthrough: true }
    const { terminal, renderer, settle } = fixture({
      client: next,
      ask: async () => {
        asked++
        return next
      },
    })
    for (let at = 0; at < 3; at++) {
      renderer.keyInput.emit("keypress", {})
      await settle()
    }
    expect(asked).toBe(1)
    next = ghostty
    renderer.emit("resize", 140, 47)
    await settle()
    expect(terminal.placeholders).toBe(true)
    renderer.keyInput.emit("keypress", {})
    await settle()
    expect(asked).toBe(2)
  })

  test("a client whose terminal can't show them turns them off, and nothing old is sent again", async () => {
    const { terminal, renderer, settle, written } = fixture({
      ask: async () => ({ termtype: "WezTerm 20240203", passthrough: true }),
    })
    terminal.show(number, image)
    await settle()
    written.length = 0
    renderer.emit("focus")
    await settle()
    expect(terminal.placeholders).toBe(false)
    expect(written).toEqual([])
  })

  test("outside tmux nothing is asked", () => {
    const { renderer } = fixture({ client: undefined })
    expect(renderer.listenerCount("resize")).toBe(0)
    expect(renderer.listenerCount("focus")).toBe(0)
  })
})

describe("the cell size", () => {
  test("inside tmux, tmux's client's (or another client's), else the renderer's unless tmux made it up, else 9×20", () => {
    expect(fixture().terminal.cell()).toEqual({ width: 19, height: 42 })
    const { renderer, terminal } = fixture({ client: { ...ghostty, cell: undefined } })
    expect(terminal.cell()).toEqual(DEFAULT_CELL)
    // 16×32 a cell is what tmux answers for a window none of whose clients told it their cell.
    renderer.resolution = { width: 1600, height: 960 }
    expect(terminal.cell()).toEqual(DEFAULT_CELL)
    renderer.resolution = { width: 1900, height: 1260 }
    expect(terminal.cell()).toEqual({ width: 19, height: 42 })
    expect(DEFAULT_CELL).toEqual({ width: 9, height: 20 })
  })

  test("outside tmux, the terminal's from its pixels, else 9×20", () => {
    const { renderer, terminal } = fixture({ client: undefined })
    expect(terminal.cell()).toEqual(DEFAULT_CELL)
    renderer.resolution = { width: 1000, height: 600 }
    expect(terminal.cell()).toEqual({ width: 10, height: 20 })
  })
})

describe("a TUI that can't ask tmux (no TMUX, as through docker exec)", () => {
  const behind = { client: undefined, multiplexer: "tmux" } as const

  test("asks the terminal behind tmux at once, and with Ghostty 1.4's answers draws placeholders at its cell", async () => {
    const { terminal, written, answer, settle } = fixture(behind)
    expect(terminal.placeholders).toBe(false)
    answer(GHOSTTY)
    await terminal.drained()
    expect(written).toEqual([passthrough(QUESTION)])
    expect(terminal.placeholders).toBe(true)
    expect(terminal.cell()).toEqual({ width: 19, height: 42 })
    written.length = 0
    terminal.show(number, image)
    await settle()
    expect(written).toEqual(expected(imageID(number, "index")))
  })

  test("answers that come after the question has waited long enough still count, once", async () => {
    const { terminal, written, answer, settle } = fixture({ ...behind, passthroughMs: 1 })
    await terminal.drained()
    await Bun.sleep(5)
    expect(terminal.placeholders).toBe(false)
    answer(GHOSTTY)
    expect(terminal.placeholders).toBe(true)
    expect(terminal.cell()).toEqual({ width: 19, height: 42 })
    // Another TUI's, typed into this pane: nothing was asked since.
    answer(MAC)
    expect(terminal.cell()).toEqual({ width: 19, height: 42 })
    written.length = 0
    terminal.show(number, image)
    await settle()
    expect(written).toEqual(expected(imageID(number, "index")))
  })

  // The report comes to every pane: the answers would be typed into the active one, so a key must show it is this one.
  test("with nobody attached at first, it asks again on the first key after tmux tells the theme", async () => {
    const { terminal, renderer, written, answer, settle } = fixture({ ...behind, passthroughMs: 1 })
    await terminal.drained()
    written.length = 0
    renderer.keyInput.emit("keypress", {})
    answer(["\x1b[?997;1n"])
    await settle()
    expect(written).toEqual([])
    renderer.keyInput.emit("keypress", {})
    await asked(written)
    expect(written).toEqual([passthrough(QUESTION)])
  })

  test("a terminal that doesn't answer keeps the blocks, its cell the renderer's unless tmux made it up", async () => {
    const { terminal, renderer, written } = fixture({ ...behind, passthroughMs: 1 })
    await terminal.drained()
    expect(written).toEqual([passthrough(QUESTION)])
    expect(terminal.placeholders).toBe(false)
    expect(terminal.cell()).toEqual(DEFAULT_CELL)
    renderer.resolution = { width: 1600, height: 960 }
    expect(terminal.cell()).toEqual(DEFAULT_CELL)
    renderer.resolution = { width: 1900, height: 1260 }
    expect(terminal.cell()).toEqual({ width: 19, height: 42 })
  })

  test.each([
    ["Ghostty 1.3", ["\x1b_Gi=7254017;OK\x1b\\", "\x1bP>|ghostty 1.3.1\x1b\\"]],
    ["a refused Kitty query", ["\x1b_Gi=7254017;ENOTSUPPORTED:off\x1b\\", "\x1bP>|ghostty 1.4.0\x1b\\"]],
    ["no Kitty answer", ["\x1bP>|kitty(0.36.4)\x1b\\"]],
    ["WezTerm", ["\x1b_Gi=7254017;OK\x1b\\", "\x1bP>|WezTerm 20240203-110809-5046fc22\x1b\\"]],
  ])("%s keeps the blocks", async (_, answers) => {
    const { terminal, answer } = fixture(behind)
    answer(answers)
    await terminal.drained()
    expect(terminal.placeholders).toBe(false)
  })

  test("kitty 0.28 or later draws placeholders too", async () => {
    const { terminal, answer } = fixture(behind)
    answer(["\x1b_Gi=7254017;OK\x1b\\", "\x1bP>|kitty(0.36.4)\x1b\\"])
    await terminal.drained()
    expect(terminal.placeholders).toBe(true)
  })

  test("asks once OpenTUI learns it runs inside tmux, from tmux's answer to its XTVERSION", async () => {
    const { terminal, renderer, written, answer, settle } = fixture({ client: undefined })
    await settle()
    expect(written).toEqual([])
    renderer.capabilities.multiplexer = "tmux"
    renderer.emit("capabilities")
    answer(GHOSTTY)
    await terminal.drained()
    expect(written).toEqual([passthrough(QUESTION)])
    expect(terminal.placeholders).toBe(true)
  })

  // With tmux's focus-events the TUI knows when its pane is the active one, which gets the answers.
  test.each([
    ["a focus change", ["focus"]],
    ["a resize while its pane has focus", ["focus", "resize"]],
  ])("with focus events, asks again after %s: another client's terminal and cell", async (_, events) => {
    const { terminal, renderer, written, answer, settle } = fixture(behind)
    answer(GHOSTTY)
    await terminal.drained()
    written.length = 0
    events.forEach((event) => renderer.emit(event))
    await asked(written)
    answer(MAC)
    await settle()
    expect(written).toEqual([passthrough(QUESTION)])
    expect(terminal.cell()).toEqual({ width: 18, height: 37 })
  })

  // Without them (the owner's tmux) a resize also comes to a pane that isn't the active one: a client of another size
  // attaching resizes every window of the session. Its answers would be typed into the active pane's input.
  test.each(["keypress", "paste"])(
    "without focus events, a resize asks nothing until a %s in the pane, then asks once",
    async (event) => {
      const { terminal, renderer, written, answer, settle } = fixture({ ...behind, passthroughMs: 100 })
      answer(GHOSTTY)
      await terminal.drained()
      written.length = 0
      renderer.emit("resize", 120, 40)
      await settle()
      expect(written).toEqual([])
      expect(terminal.placeholders).toBe(true)
      expect(terminal.cell()).toEqual({ width: 19, height: 42 })
      renderer.keyInput.emit(event, {})
      renderer.keyInput.emit(event, {})
      await asked(written)
      answer(MAC)
      await settle()
      renderer.keyInput.emit(event, {})
      await settle()
      expect(written).toEqual([passthrough(QUESTION)])
      expect(terminal.cell()).toEqual({ width: 18, height: 37 })
    },
  )

  test("without focus events, keys ask nothing while no resize came", async () => {
    const { terminal, renderer, written, answer, settle } = fixture(behind)
    answer(GHOSTTY)
    await terminal.drained()
    written.length = 0
    renderer.keyInput.emit("keypress", {})
    await settle()
    expect(written).toEqual([])
  })

  test("a pane that lost focus asks nothing on a resize, and keeps what it knew", async () => {
    const { terminal, renderer, written, answer, settle } = fixture(behind)
    answer(GHOSTTY)
    await terminal.drained()
    written.length = 0
    renderer.emit("blur")
    renderer.emit("resize", 120, 40)
    await settle()
    expect(written).toEqual([])
    expect(terminal.placeholders).toBe(true)
  })

  test("outside tmux nothing is asked", async () => {
    const { written, settle, renderer } = fixture({ client: undefined })
    await settle()
    expect(written).toEqual([])
    expect(renderer.listenerCount("resize")).toBe(0)
  })
})
