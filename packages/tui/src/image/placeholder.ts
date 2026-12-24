// openforge (spec image-view): Kitty graphics through Unicode placeholders, the part of kitty's graphics protocol made
// for multiplexers. The image goes to the terminal once, without a position (`a=t`, quietly, in chunks), with an
// invisible virtual placement of so many columns and rows (`a=p,U=1`). Text cells then show it: U+10EEEE with a
// diacritic for the row, one for the column and one for the high byte of the image's number, in the number as their
// foreground colour. tmux moves, clips and redraws those cells like any text, for every client. Inside tmux every
// sequence goes through tmux's passthrough (`ESC P tmux; … ESC \`, `allow-passthrough on`).
// Ghostty and kitty draw them; https://sw.kovidgoyal.net/kitty/graphics-protocol/#unicode-placeholders.

const PLACEHOLDER = 0x10eeee

/** kitty's rowcolumn-diacritics.txt, in order: the diacritic for 0, 1, 2, … */
// prettier-ignore
export const DIACRITICS = [
  0x0305, 0x030d, 0x030e, 0x0310, 0x0312, 0x033d, 0x033e, 0x033f, 0x0346, 0x034a, 0x034b, 0x034c,
  0x0350, 0x0351, 0x0352, 0x0357, 0x035b, 0x0363, 0x0364, 0x0365, 0x0366, 0x0367, 0x0368, 0x0369,
  0x036a, 0x036b, 0x036c, 0x036d, 0x036e, 0x036f, 0x0483, 0x0484, 0x0485, 0x0486, 0x0487, 0x0592,
  0x0593, 0x0594, 0x0595, 0x0597, 0x0598, 0x0599, 0x059c, 0x059d, 0x059e, 0x059f, 0x05a0, 0x05a1,
  0x05a8, 0x05a9, 0x05ab, 0x05ac, 0x05af, 0x05c4, 0x0610, 0x0611, 0x0612, 0x0613, 0x0614, 0x0615,
  0x0616, 0x0617, 0x0657, 0x0658, 0x0659, 0x065a, 0x065b, 0x065d, 0x065e, 0x06d6, 0x06d7, 0x06d8,
  0x06d9, 0x06da, 0x06db, 0x06dc, 0x06df, 0x06e0, 0x06e1, 0x06e2, 0x06e4, 0x06e7, 0x06e8, 0x06eb,
  0x06ec, 0x0730, 0x0732, 0x0733, 0x0735, 0x0736, 0x073a, 0x073d, 0x073f, 0x0740, 0x0741, 0x0743,
  0x0745, 0x0747, 0x0749, 0x074a, 0x07eb, 0x07ec, 0x07ed, 0x07ee, 0x07ef, 0x07f0, 0x07f1, 0x07f3,
  0x0816, 0x0817, 0x0818, 0x0819, 0x081b, 0x081c, 0x081d, 0x081e, 0x081f, 0x0820, 0x0821, 0x0822,
  0x0823, 0x0825, 0x0826, 0x0827, 0x0829, 0x082a, 0x082b, 0x082c, 0x082d, 0x0951, 0x0953, 0x0954,
  0x0f82, 0x0f83, 0x0f86, 0x0f87, 0x135d, 0x135e, 0x135f, 0x17dd, 0x193a, 0x1a17, 0x1a75, 0x1a76,
  0x1a77, 0x1a78, 0x1a79, 0x1a7a, 0x1a7b, 0x1a7c, 0x1b6b, 0x1b6d, 0x1b6e, 0x1b6f, 0x1b70, 0x1b71,
  0x1b72, 0x1b73, 0x1cd0, 0x1cd1, 0x1cd2, 0x1cda, 0x1cdb, 0x1ce0, 0x1dc0, 0x1dc1, 0x1dc3, 0x1dc4,
  0x1dc5, 0x1dc6, 0x1dc7, 0x1dc8, 0x1dc9, 0x1dcb, 0x1dcc, 0x1dd1, 0x1dd2, 0x1dd3, 0x1dd4, 0x1dd5,
  0x1dd6, 0x1dd7, 0x1dd8, 0x1dd9, 0x1dda, 0x1ddb, 0x1ddc, 0x1ddd, 0x1dde, 0x1ddf, 0x1de0, 0x1de1,
  0x1de2, 0x1de3, 0x1de4, 0x1de5, 0x1de6, 0x1dfe, 0x20d0, 0x20d1, 0x20d4, 0x20d5, 0x20d6, 0x20d7,
  0x20db, 0x20dc, 0x20e1, 0x20e7, 0x20e9, 0x20f0, 0x2cef, 0x2cf0, 0x2cf1, 0x2de0, 0x2de1, 0x2de2,
  0x2de3, 0x2de4, 0x2de5, 0x2de6, 0x2de7, 0x2de8, 0x2de9, 0x2dea, 0x2deb, 0x2dec, 0x2ded, 0x2dee,
  0x2def, 0x2df0, 0x2df1, 0x2df2, 0x2df3, 0x2df4, 0x2df5, 0x2df6, 0x2df7, 0x2df8, 0x2df9, 0x2dfa,
  0x2dfb, 0x2dfc, 0x2dfd, 0x2dfe, 0x2dff, 0xa66f, 0xa67c, 0xa67d, 0xa6f0, 0xa6f1, 0xa8e0, 0xa8e1,
  0xa8e2, 0xa8e3, 0xa8e4, 0xa8e5, 0xa8e6, 0xa8e7, 0xa8e8, 0xa8e9, 0xa8ea, 0xa8eb, 0xa8ec, 0xa8ed,
  0xa8ee, 0xa8ef, 0xa8f0, 0xa8f1, 0xaab0, 0xaab2, 0xaab3, 0xaab7, 0xaab8, 0xaabe, 0xaabf, 0xaac1,
  0xfe20, 0xfe21, 0xfe22, 0xfe23, 0xfe24, 0xfe25, 0xfe26, 0x10a0f, 0x10a38, 0x1d185, 0x1d186, 0x1d187,
  0x1d188, 0x1d189, 0x1d1aa, 0x1d1ab, 0x1d1ac, 0x1d1ad, 0x1d242, 0x1d243, 0x1d244,
]

/** The most rows or columns a placement can have: one diacritic for each. */
export const LIMIT = DIACRITICS.length

/** The levels of the 256-colour cube (indices 16 to 231), as OpenTUI and tmux both have them. */
const CUBE = [0, 95, 135, 175, 215, 255]

/**
 * The cube indices an image's number may use: none that is a grey or one of the 16 basic colours, which a terminal or
 * tmux turning a colour into 256 could pick instead of the cube's own index.
 */
const INDICES = Array.from({ length: 216 }, (_, cube) => cube).flatMap((cube) => {
  const levels = [Math.floor(cube / 36), Math.floor(cube / 6) % 6, cube % 6]
  if (levels.every((level) => level === levels[0])) return []
  if (levels.every((level) => level === 0 || level === 5)) return []
  return [16 + cube]
})

/**
 * An image's number: the 256-colour index its cells are drawn in and the high byte its third diacritic carries. The
 * terminal reads the image id from the cell's colour: the index itself when the colour comes as `38;5;<index>`, or the
 * 24-bit colour when it comes as `38;2;r;g;b`, each with the high byte on top.
 */
export type ImageNumber = { readonly index: number; readonly high: number }

/** A number drawn at random, so two TUIs in one terminal don't overwrite each other's images. */
export function randomNumber(random = Math.random): ImageNumber {
  return {
    index: INDICES[Math.floor(random() * INDICES.length)]!,
    high: 1 + Math.floor(random() * 255),
  }
}

/** The image id the terminal reads from a cell of this number, when its colour arrives as an index or as 24 bits. */
export function imageID(number: ImageNumber, reading: "index" | "rgb") {
  return number.high * 2 ** 24 + (reading === "index" ? number.index : rgb(number.index))
}

/**
 * The ids an image goes under. The cells' colour is the index, and OpenTUI writes it as `38;5;<index>` when it knows
 * the terminal has 256 colours; tmux passes that to every client as it is. Otherwise OpenTUI writes the index's 24-bit
 * colour, which tmux passes as it is to a client with `RGB` and turns back into the index for the others.
 */
export function imageIDs(number: ImageNumber, indexed: boolean) {
  return indexed ? [imageID(number, "index")] : [imageID(number, "index"), imageID(number, "rgb")]
}

/** One placeholder cell: the image's part at `row` and `column` of its placement. */
export function cell(row: number, column: number, high: number) {
  return String.fromCodePoint(PLACEHOLDER, DIACRITICS[row]!, DIACRITICS[column]!, DIACRITICS[high]!)
}

/** The cells of `row` from column `from` up to `to`. */
export function cells(number: ImageNumber, row: number, from: number, to: number) {
  return Array.from({ length: Math.max(0, to - from) }, (_, offset) => cell(row, from + offset, number.high)).join("")
}

/** What the terminal is sent for an image: pixels in RGBA, deflated with zlib (RFC 1950). */
export type Pixels = { readonly width: number; readonly height: number; readonly deflated: Uint8Array }

/** A chunk holds at most this many base64 bytes, a multiple of 4. */
const CHUNK = 4096

/**
 * The sequences that put an image in the terminal under `id`, without showing it, and its virtual placement of
 * `columns` × `rows` cells, which the image is fitted to with its aspect ratio kept. Every one is quiet (`q=2`), so no
 * answer comes back through tmux into the TUI's input. Sending an id again replaces its image and placements.
 *
 * The first one ends a transfer that was left open, as by a TUI that was closed or restarted while it sent an image: a
 * terminal takes whatever comes next as the rest of that one, so this image would be lost. With none open it does
 * nothing.
 */
export function transmit(id: number, pixels: Pixels, columns: number, rows: number) {
  const data = Buffer.from(pixels.deflated).toString("base64")
  const chunks = Array.from({ length: Math.max(1, Math.ceil(data.length / CHUNK)) }, (_, index) =>
    data.slice(index * CHUNK, (index + 1) * CHUNK),
  )
  return [
    END,
    ...chunks.map((chunk, index) => {
      const more = index < chunks.length - 1 ? 1 : 0
      const keys =
        index === 0 ? `a=t,q=2,f=32,o=z,s=${pixels.width},v=${pixels.height},i=${id},m=${more}` : `q=2,m=${more}`
      return apc(`${keys};${chunk}`)
    }),
    apc(`a=p,U=1,q=2,i=${id},c=${columns},r=${rows}`),
  ]
}

/** The last piece of a transfer, empty. */
const END = apc("q=2,m=0;")

/** Removes the image `id` and its placements, and frees its data. */
export function remove(id: number) {
  return apc(`a=d,d=I,q=2,i=${id}`)
}

/** Wraps a sequence in tmux's passthrough, doubling every ESC in it. */
export function passthrough(sequence: string) {
  return `\x1bPtmux;${sequence.replaceAll("\x1b", "\x1b\x1b")}\x1b\\`
}

function apc(body: string) {
  return `\x1b_G${body}\x1b\\`
}

function rgb(index: number) {
  const cube = index - 16
  return (CUBE[Math.floor(cube / 36)]! << 16) | (CUBE[Math.floor(cube / 6) % 6]! << 8) | CUBE[cube % 6]!
}
