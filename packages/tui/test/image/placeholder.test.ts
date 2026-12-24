import { describe, expect, test } from "bun:test"
import { deflateSync, inflateSync } from "node:zlib"
import {
  cell,
  cells,
  imageID,
  imageIDs,
  LIMIT,
  passthrough,
  randomNumber,
  remove,
  transmit,
} from "../../src/image/placeholder"

// openforge (spec image-view, Proof): the bytes for a placeholder image through tmux. Kitty's graphics protocol,
// "Unicode placeholders": https://sw.kovidgoyal.net/kitty/graphics-protocol/#unicode-placeholders

const codepoints = (text: string) => [...text].map((char) => char.codePointAt(0)!)

describe("the cells", () => {
  test("a cell is U+10EEEE with the row's, the column's and the high byte's diacritics", () => {
    // kitty's own example: row 0 is U+0305, row 1 U+030D, and 2 (a high byte) U+030E.
    expect(codepoints(cell(0, 0, 2))).toEqual([0x10eeee, 0x0305, 0x0305, 0x030e])
    expect(codepoints(cell(0, 1, 2))).toEqual([0x10eeee, 0x0305, 0x030d, 0x030e])
    expect(codepoints(cell(1, 0, 2))).toEqual([0x10eeee, 0x030d, 0x0305, 0x030e])
    expect(codepoints(cell(LIMIT - 1, LIMIT - 1, 255))).toEqual([0x10eeee, 0x1d244, 0x1d244, 0xa8e5])
  })

  test("a row's cells run from one column up to another", () => {
    const number = { index: 110, high: 7 }
    expect(cells(number, 3, 4, 7)).toBe(cell(3, 4, 7) + cell(3, 5, 7) + cell(3, 6, 7))
    expect(cells(number, 3, 4, 4)).toBe("")
  })

  test("there are 297 diacritics, so a placement has at most 297 rows and columns", () => {
    expect(LIMIT).toBe(297)
  })
})

describe("the numbers", () => {
  test("a number's colour is a cube index that is neither a grey nor one of the 16 basic colours", () => {
    const seen = new Set<number>()
    // Draws spread evenly over [0, 1), not random ones: 2000 random draws missed one of the 204 colours about once in a
    // hundred runs (204 × (203/204)^2000), which failed the test.
    const draws = 2040
    for (let draw = 0; draw < draws; draw++) {
      const values = [(draw + 0.5) / draws, ((draw * 7919) % draws) / draws]
      const number = randomNumber(() => values.shift()!)
      seen.add(number.index)
      expect(number.index).toBeGreaterThanOrEqual(16)
      expect(number.index).toBeLessThanOrEqual(231)
      const cube = number.index - 16
      const levels = [Math.floor(cube / 36), Math.floor(cube / 6) % 6, cube % 6]
      expect(levels.every((level) => level === levels[0])).toBe(false)
      expect(levels.every((level) => level === 0 || level === 5)).toBe(false)
      expect(number.high).toBeGreaterThanOrEqual(1)
      expect(number.high).toBeLessThanOrEqual(255)
    }
    // 216 cube colours less 6 greys and 6 basic colours.
    expect(seen.size).toBe(204)
  })

  test("numbers are drawn at random, so two TUIs in one terminal don't take each other's", () => {
    const first = randomNumber()
    const others = Array.from({ length: 20 }, () => randomNumber())
    expect(others.some((number) => number.index !== first.index || number.high !== first.high)).toBe(true)
    expect(randomNumber(() => 0)).toEqual({ index: 17, high: 1 })
    expect(randomNumber(() => 0.999999)).toEqual({ index: 230, high: 255 })
  })

  test("the image id is read from the colour as an index or as 24 bits, under the high byte", () => {
    // Index 110 is cube (2, 3, 4): 135, 175, 215.
    const number = { index: 110, high: 3 }
    expect(imageID(number, "index")).toBe(3 * 2 ** 24 + 110)
    expect(imageID(number, "rgb")).toBe(3 * 2 ** 24 + ((135 << 16) | (175 << 8) | 215))
  })

  test("written as an index, one id; written as 24 bits, both readings, since tmux may turn it back into the index", () => {
    const number = { index: 110, high: 3 }
    expect(imageIDs(number, true)).toEqual([imageID(number, "index")])
    expect(imageIDs(number, false)).toEqual([imageID(number, "index"), imageID(number, "rgb")])
  })
})

describe("the sequences", () => {
  const apc = /^\x1b_G([^;]*)(?:;(.*))?\x1b\\$/s

  test("an image is transmitted without a placement, quietly, in chunks of at most 4096, then placed virtually", () => {
    // Noise, which deflate can't shrink, so it takes several chunks.
    const rgba = crypto.getRandomValues(new Uint8Array(64 * 64 * 4))
    const deflated = deflateSync(rgba)
    const sequences = transmit(42, { width: 64, height: 64, deflated }, 8, 4)
    const parsed = sequences.map((sequence) => apc.exec(sequence)!)
    expect(parsed.every(Boolean)).toBe(true)
    const chunks = parsed.slice(1, -1)
    expect(chunks.length).toBe(Math.ceil(Buffer.from(deflated).toString("base64").length / 4096))
    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks[0]![1]).toBe("a=t,q=2,f=32,o=z,s=64,v=64,i=42,m=1")
    chunks.slice(1, -1).forEach((chunk) => expect(chunk[1]).toBe("q=2,m=1"))
    expect(chunks.at(-1)![1]).toBe("q=2,m=0")
    chunks.forEach((chunk) => expect(chunk[2]!.length).toBeLessThanOrEqual(4096))
    chunks.slice(0, -1).forEach((chunk) => expect(chunk[2]!.length % 4).toBe(0))
    expect(inflateSync(Buffer.from(chunks.map((chunk) => chunk[2]).join(""), "base64"))).toEqual(Buffer.from(rgba))
    expect(parsed.at(-1)![1]).toBe("a=p,U=1,q=2,i=42,c=8,r=4")
    // No real placement anywhere (`a=T`), which would stay behind as a ghost when the cells move.
    expect(sequences.join("")).not.toContain("a=T")
  })

  test("a small image goes in one chunk", () => {
    const sequences = transmit(7, { width: 1, height: 1, deflated: deflateSync(new Uint8Array(4)) }, 1, 1)
    expect(sequences).toHaveLength(3)
    expect(apc.exec(sequences[1]!)![1]).toBe("a=t,q=2,f=32,o=z,s=1,v=1,i=7,m=0")
  })

  // Seen on 24 Dec 2026: a TUI restarted while a large image went out, and the first small one of the next stayed empty.
  test("an image arrives whole after one that was cut off anywhere", () => {
    const noise = (size: number) => ({
      width: size,
      height: size,
      deflated: deflateSync(crypto.getRandomValues(new Uint8Array(size * size * 4))),
    })
    const cut = transmit(1, noise(64), 8, 4)
    const next = noise(40)
    for (let pieces = 0; pieces <= cut.length; pieces++) {
      const shown = received([...cut.slice(0, pieces), ...transmit(2, next, 4, 2)])
      expect(shown.get(2)).toEqual(Buffer.from(next.deflated))
      expect(shown.has(1)).toBe(pieces >= cut.length - 1)
    }
  })

  /**
   * The images a terminal has after these sequences. As in Ghostty 1.4's `graphics_exec.zig` and kitty's `graphics.c`,
   * what comes while a transfer is open is its next piece, whatever its keys say, and one that doesn't unpack is dropped.
   */
  function received(sequences: readonly string[]) {
    const images = new Map<number, Buffer>()
    let open: { readonly id: number; readonly data: string[] } | undefined
    for (const sequence of sequences) {
      const [, keys, data = ""] = apc.exec(sequence)!
      const command = new Map(keys!.split(",").map((pair) => pair.split("=") as [string, string]))
      if ((command.get("a") ?? "t") !== "t") continue
      open ??= { id: Number(command.get("i") ?? 0), data: [] }
      open.data.push(data)
      if (command.get("m") === "1") continue
      const { id, data: pieces } = open
      open = undefined
      const deflated = Buffer.from(pieces.join(""), "base64")
      try {
        inflateSync(deflated)
      } catch {
        continue
      }
      images.set(id, deflated)
    }
    return images
  }

  test("an image that goes is deleted with its data", () => {
    expect(remove(42)).toBe("\x1b_Ga=d,d=I,q=2,i=42\x1b\\")
  })

  test("tmux's passthrough wraps a sequence and doubles its ESCs", () => {
    expect(passthrough("\x1b_Ga=d,d=I,q=2,i=42\x1b\\")).toBe("\x1bPtmux;\x1b\x1b_Ga=d,d=I,q=2,i=42\x1b\x1b\\\x1b\\")
  })
})
