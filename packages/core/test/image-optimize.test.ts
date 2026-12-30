import { describe, expect, test } from "bun:test"
import {
  AIError,
  StreamEvent,
  Media,
  Message,
  ToolResultPart,
  type LLMRequest,
  type UserMessage,
} from "@opencode/ai/effect"
import { TestAI } from "@opencode/ai/testing"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { aiClient } from "@opencode/core/effect/app-node-platform"
import { EventSequenceTable } from "@opencode/core/event/sql"
import { ImageBank } from "@opencode/core/image/bank"
import { ImageBudget } from "@opencode/core/image/budget"
import { ImageFit } from "@opencode/core/image/fit"
import { PhotonNormalize } from "@opencode/core/image/photon-normalize"
import { Instructions } from "@opencode/core/instructions/index"
import { Location } from "@opencode/core/location"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionCompaction } from "@opencode/core/session/compaction"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { toLLMMessages } from "@opencode/core/session/runner/to-llm-message"
import { ImageTable } from "@opencode/core/image/sql"
import { LegacyBlobTable, SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Money } from "@opencode/schema/money"
import { Document, type Entry, Info } from "@opencode/schema/config"
import type { Tool } from "@opencode/schema/tool"
import { ImageTool } from "@opencode/core/tool/plugin/image"
import { DateTime, Effect, Fiber, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { eq } from "drizzle-orm"
import { chatModel, messagesModel, responsesModel } from "./fixture/ai-models"
import { withEnv } from "./fixture/env"
import { testEffect } from "./lib/effect"

// The rules of spec images, one test each: the size rule, the same bytes, the original kept, the line, the
// zoom's pixels, requests that only add, the exact token count, the warning once, the compaction at the limit, and
// other chats unchanged.

/** A 24-bit BMP drawn by `pixel`, which Bun.Image decodes; tests turn it into PNG or JPEG. */
function bmp(width: number, height: number, pixel: (x: number, y: number) => readonly [number, number, number]) {
  const header = 54
  const row = width * 3 + ((4 - ((width * 3) % 4)) % 4)
  const bytes = new Uint8Array(header + row * height)
  const view = new DataView(bytes.buffer)
  bytes.set([0x42, 0x4d])
  view.setUint32(2, bytes.length, true)
  view.setUint32(10, header, true)
  view.setUint32(14, 40, true)
  view.setInt32(18, width, true)
  view.setInt32(22, -height, true)
  view.setUint16(26, 1, true)
  view.setUint16(28, 24, true)
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixel(x, y)
      bytes.set([b, g, r], header + y * row + x * 3)
    }
  return bytes
}

const gradient = (width: number, height: number) =>
  new Bun.Image(
    bmp(width, height, (x, y) => [(x * 255) / width, (y * 255) / height, ((x + y) * 127) / (width + height)]),
  )
    .png()
    .bytes()

/** Detail a WebP at quality 95 can't fit within the cap, so a lower quality is chosen. */
const noisy = () => {
  const state = { seed: 1 }
  const random = () => (state.seed = (state.seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
  return new Bun.Image(
    bmp(1200, 900, (x, y) => {
      const noise = random() * 20
      return [(x / 5 + noise) & 255, (y / 4 + noise) & 255, ((x + y) / 7 + noise) & 255]
    }),
  )
    .png()
    .bytes()
}

const base64Length = (bytes: number) => Math.ceil(bytes / 3) * 4
const opus = ImageFit.MODELS["claude-opus-5-5"]
const deepseek = ImageFit.MODELS["deepseek-v4.1-flash"]
const astra = ImageFit.MODELS["gpt-6.3-astra"]
const MiB = 1024 * 1024
/** CLIProxyPacer as a provider of Open Responses models, which it is for every model but Claude. */
const cliproxypacer = { provider: "cliproxypacer", baseURL: "http://127.0.0.1:8317/v1" }

describe("the size rule, against Anthropic's table", () => {
  test("3840×2160 is shown at 2576×1449, 4,784 visual tokens", () => {
    expect(ImageFit.fit(3840, 2160, opus)).toEqual({ width: 2576, height: 1449 })
    expect(ImageFit.tokens(2576, 1449, opus)).toBe(4_784)
  })

  test("1920×1080 stays as it is, 2,691 visual tokens", () => {
    expect(ImageFit.fit(1920, 1080, opus)).toEqual({ width: 1920, height: 1080 })
    expect(ImageFit.tokens(1920, 1080, opus)).toBe(2_691)
  })

  test("4000×3000 is shown at 2212×1659, within 4,784 tokens", () => {
    expect(ImageFit.fit(4000, 3000, opus)).toEqual({ width: 2212, height: 1659 })
    expect(ImageFit.tokens(2212, 1659, opus)).toBeLessThanOrEqual(4_784)
  })

  test("an image is never enlarged", () => {
    expect(ImageFit.fit(300, 200, opus)).toEqual({ width: 300, height: 200 })
  })

  test("the scale a size is shown at", () => {
    expect(ImageFit.shownAs(1200, 900, opus)).toBe("shown at full resolution")
    expect(ImageFit.shownAs(4000, 3000, opus)).toBe("scaled to 2212×1659 (0.55×)")
  })
})

// Expected values from DeepSeek's image token calculator (api-docs.deepseek.com, Token & Token Usage, V4.1).
describe("the size rule, against DeepSeek's calculator", () => {
  test("1300×1300 stays as it is, 994 visual tokens; 2000×2000 and 5000×5000 are shown at 1302×1302", () => {
    expect(ImageFit.fit(1300, 1300, deepseek)).toEqual({ width: 1300, height: 1300 })
    expect(ImageFit.tokens(1300, 1300, deepseek)).toBe(994)
    expect(ImageFit.fit(2000, 2000, deepseek)).toEqual({ width: 1302, height: 1302 })
    expect(ImageFit.fit(5000, 5000, deepseek)).toEqual({ width: 1302, height: 1302 })
    expect(ImageFit.tokens(1302, 1302, deepseek)).toBe(994)
    // A pixel more is a 32nd column and row: DeepSeek shrinks it back.
    expect(ImageFit.tokens(1303, 1303, deepseek)).toBe(1_058)
  })

  test("3840×2160 is shown at 1722×969, 1,010 visual tokens, larger than DeepSeek's own 1708×966", () => {
    expect(ImageFit.fit(3840, 2160, deepseek)).toEqual({ width: 1722, height: 969 })
    expect(ImageFit.tokens(1722, 969, deepseek)).toBe(1_010)
    expect(ImageFit.tokens(1723, 969, deepseek)).toBe(1_034)
    expect(ImageFit.tokens(1708, 966, deepseek)).toBe(968)
    expect(ImageFit.fit(1920, 1080, deepseek)).toEqual({ width: 1722, height: 969 })
  })

  test("4,096 px a side at most, which DeepSeek asks once a request holds 15 images", () => {
    expect(ImageFit.fit(30_000, 40, deepseek)).toEqual({ width: 4096, height: 5 })
    expect(ImageFit.fit(600, 9000, deepseek)).toEqual({ width: 273, height: 4096 })
  })

  test("an image is never enlarged; a small one counts as DeepSeek scales it up, to 544×544 px of area", () => {
    expect(ImageFit.fit(300, 200, deepseek)).toEqual({ width: 300, height: 200 })
    expect(ImageFit.tokens(100, 100, deepseek)).toBe(184)
  })

  test("the scale a size is shown at", () => {
    expect(ImageFit.shownAs(1200, 900, deepseek)).toBe("shown at full resolution")
    expect(ImageFit.shownAs(4000, 3000, deepseek)).toBe("scaled to 1512×1134 (0.38×)")
  })
})

// OpenAI's vision guide for gpt-6-astra (memory c7ee9hzzvs07): 32-px patches, ⌈w/32⌉×⌈h/32⌉, billed ×1.2 rounded up;
// at the default detail an image is read at its own size and a request with one over 30,000 patches is refused, never
// shrunk. openforge's cap is 4,800 tokens (4,000 patches): what 97-98 % of the owner's pictures already fit.
describe("the size rule, against OpenAI's for gpt-6.3-astra", () => {
  test("⌈w/32⌉×⌈h/32⌉ patches, billed ×1.2 rounded up", () => {
    expect(ImageFit.tokens(1920, 1080, astra)).toBe(2_448)
    expect(ImageFit.tokens(2560, 1440, astra)).toBe(4_320)
    expect(ImageFit.tokens(2560, 1600, astra)).toBe(4_800)
    expect(ImageFit.tokens(2561, 1600, astra)).toBe(4_860)
    expect(ImageFit.tokens(1100, 349, astra)).toBe(462)
    expect(ImageFit.tokens(1, 1, astra)).toBe(2)
  })

  test("1920×1080 and 2560×1440 stay as they are; 3840×2160 is shown at 2675×1504, 4,738 tokens", () => {
    expect(ImageFit.fit(1920, 1080, astra)).toEqual({ width: 1920, height: 1080 })
    expect(ImageFit.fit(2560, 1440, astra)).toEqual({ width: 2560, height: 1440 })
    expect(ImageFit.fit(3840, 2160, astra)).toEqual({ width: 2675, height: 1504 })
    expect(ImageFit.tokens(2675, 1504, astra)).toBe(4_738)
    expect(ImageFit.fit(4000, 3000, astra)).toEqual({ width: 2305, height: 1728 })
    expect(ImageFit.shownAs(4000, 3000, astra)).toBe("scaled to 2305×1728 (0.58×)")
    expect(ImageFit.shownAs(2560, 1440, astra)).toBe("shown at full resolution")
  })

  test("never over 4,800 tokens, so never near the 30,000 patches OpenAI refuses; never enlarged", () => {
    for (const [width, height] of [
      [100_000, 100_000],
      [65_535, 40],
      [40, 65_535],
      [16_000, 9_000],
      [7_000, 7_000],
    ] as const) {
      const shown = ImageFit.fit(width, height, astra)
      expect(ImageFit.tokens(shown.width, shown.height, astra)).toBeLessThanOrEqual(4_800)
      expect(Math.ceil(shown.width / 32) * Math.ceil(shown.height / 32)).toBeLessThanOrEqual(4_000)
    }
    expect(ImageFit.fit(300, 200, astra)).toEqual({ width: 300, height: 200 })
  })
})

describe("conversion on arrival", () => {
  test("the same image always gives the same bytes, sized to the rule, as WebP", async () => {
    const source = await gradient(4000, 3000)
    const first = await ImageFit.convert(source, "image/png", opus)
    const second = await ImageFit.convert(new Uint8Array(source), "image/png", opus)
    expect(first).toBeDefined()
    expect(first!.mime).toBe("image/webp")
    expect({ width: first!.width, height: first!.height, shown: first!.shown }).toEqual({
      width: 4000,
      height: 3000,
      shown: { width: 2212, height: 1659 },
    })
    expect(await new Bun.Image(first!.data).metadata()).toMatchObject({ width: 2212, height: 1659, format: "webp" })
    expect(Buffer.from(second!.data).equals(Buffer.from(first!.data))).toBe(true)
  })

  test("the highest quality within 120 base64 bytes per visual token", async () => {
    const source = await noisy()
    const converted = await ImageFit.convert(source, "image/png", opus)
    const cap = opus.bytesPerToken * ImageFit.tokens(1200, 900, opus)
    expect(base64Length(converted!.data.length)).toBeLessThanOrEqual(cap)
    const qualities = [95, 90, 85, 80, 75, 70, 65, 60, 55, 50, 45, 40, 35, 30]
    const sizes = await Promise.all(
      qualities.map((quality) =>
        new Bun.Image(source).resize(1200, 900, { filter: "lanczos3" }).webp({ quality }).bytes(),
      ),
    )
    const chosen = sizes.findIndex((bytes) => Buffer.from(bytes).equals(Buffer.from(converted!.data)))
    // Below 95, and the quality one step higher would not have fit.
    expect(chosen).toBeGreaterThan(0)
    expect(base64Length(sizes[chosen - 1].length)).toBeGreaterThan(cap)
  })

  test("deepseek-v4.1-flash: sized to its rule, the highest quality within 270 base64 bytes per visual token", async () => {
    const photo = await ImageFit.convert(await gradient(4000, 3000), "image/png", deepseek)
    expect(photo!.shown).toEqual({ width: 1512, height: 1134 })
    expect(await new Bun.Image(photo!.data).metadata()).toMatchObject({ width: 1512, height: 1134, format: "webp" })
    const source = await noisy()
    const converted = await ImageFit.convert(source, "image/png", deepseek)
    // 1200×900 is 662 of DeepSeek's tokens: 178,740 bytes, the bytes a pixel Opus gets.
    const cap = 270 * ImageFit.tokens(1200, 900, deepseek)
    expect(cap).toBe(178_740)
    expect(base64Length(converted!.data.length)).toBeLessThanOrEqual(cap)
    const sizes = await Promise.all(
      [95, 90, 85, 80, 75, 70].map((quality) =>
        new Bun.Image(source).resize(1200, 900, { filter: "lanczos3" }).webp({ quality }).bytes(),
      ),
    )
    const chosen = sizes.findIndex((bytes) => Buffer.from(bytes).equals(Buffer.from(converted!.data)))
    expect(chosen).toBeGreaterThan(0)
    expect(base64Length(sizes[chosen - 1].length)).toBeGreaterThan(cap)
  })

  test("gpt-6.3-astra: sized to its rule, the highest quality within 130 base64 bytes per visual token", async () => {
    const photo = await ImageFit.convert(await gradient(4000, 3000), "image/png", astra)
    expect(photo!.shown).toEqual({ width: 2305, height: 1728 })
    expect(await new Bun.Image(photo!.data).metadata()).toMatchObject({ width: 2305, height: 1728, format: "webp" })
    const source = await noisy()
    const converted = await ImageFit.convert(source, "image/png", astra)
    // 1200×900 is 1,323 of its tokens: 171,990 bytes, about the bytes a pixel Opus gets (130 a 853-px token, 120 a
    // 784-px one).
    const cap = 130 * ImageFit.tokens(1200, 900, astra)
    expect(cap).toBe(171_990)
    expect(base64Length(converted!.data.length)).toBeLessThanOrEqual(cap)
    const sizes = await Promise.all(
      [95, 90, 85, 80, 75, 70].map((quality) =>
        new Bun.Image(source).resize(1200, 900, { filter: "lanczos3" }).webp({ quality }).bytes(),
      ),
    )
    const chosen = sizes.findIndex((bytes) => Buffer.from(bytes).equals(Buffer.from(converted!.data)))
    expect(chosen).toBeGreaterThan(0)
    expect(base64Length(sizes[chosen - 1].length)).toBeGreaterThan(cap)
  })

  // CLIProxyPacer zstd-compresses Codex bodies, and Codex answers a bare 400 once a piece of the body, about 16 KiB of
  // the compressed frame, decodes to over about 100× its size (openai/codex #61489): a blank picture stored without
  // compression does that alone. A converted picture never goes out so: it is WebP, at most 130 base64 bytes a token,
  // 624,000 bytes, less than the 1.6 MB a 16 KiB piece would have to decode to.
  test("gpt-6.3-astra: a converted picture is too small to be the zstd trap, even a blank one stored raw", async () => {
    const blank = await new Bun.Image(bmp(2000, 1500, () => [250, 250, 250])).png({ compressionLevel: 0 }).bytes()
    const base64 = (bytes: Uint8Array) => Buffer.from(Buffer.from(bytes).toString("base64"))
    // As it came, it is the trap: 12 MB of base64 that zstd makes over 100 times smaller.
    expect(base64(blank).length / Bun.zstdCompressSync(base64(blank), { level: 3 }).length).toBeGreaterThan(100)
    for (const source of [blank, await noisy(), await gradient(4000, 3000)]) {
      const converted = await ImageFit.convert(source, "image/png", astra)
      expect(converted!.mime).toBe("image/webp")
      expect(base64(converted!.data).length).toBeLessThanOrEqual(130 * 4_800)
    }
    expect(130 * 4_800).toBeLessThan(100 * 16 * 1024)
  })

  test("an image that already fits and is smaller than its WebP is kept as it came", async () => {
    const source = await new Bun.Image(
      bmp(640, 400, (x, y) => (((x >> 4) + (y >> 4)) % 2 ? [255, 255, 255] : [20, 40, 200])),
    )
      .png({ palette: true, colors: 2, compressionLevel: 9 })
      .bytes()
    const converted = await ImageFit.convert(source, "image/png", opus)
    expect(converted!.mime).toBe("image/png")
    expect(Buffer.from(converted!.data).equals(Buffer.from(source))).toBe(true)
  })

  test("the line before an image", () => {
    expect(ImageBank.line(7, "photo.jpg", { width: 4000, height: 3000, shown: { width: 2212, height: 1659 } })).toBe(
      "[Image 7: photo.jpg, 4000×3000, shown at 2212×1659; see it again or zoom with image.show]",
    )
  })
})

describe("zoom", () => {
  test("a region's pixels are the original's, cut where the shown pixels map to", async () => {
    const source = await gradient(4000, 3000)
    const cut = await Effect.runPromise(ImageFit.crop(source, { x: 100, y: 200, width: 300, height: 150 }, opus))
    if (typeof cut === "string") throw new Error(cut)
    // Shown at 2212×1659: one shown pixel is 4000/2212 original pixels across and 3000/1659 down.
    expect(cut.original).toEqual({
      left: Math.floor((100 * 4000) / 2212),
      top: Math.floor((200 * 3000) / 1659),
      width: Math.ceil((400 * 4000) / 2212) - Math.floor((100 * 4000) / 2212),
      height: Math.ceil((350 * 3000) / 1659) - Math.floor((200 * 3000) / 1659),
    })
    const photon = await PhotonNormalize.load()
    const original = photon.PhotonImage.new_from_byteslice(source)
    const expected = photon.crop(
      original,
      cut.original.left,
      cut.original.top,
      cut.original.left + cut.original.width,
      cut.original.top + cut.original.height,
    )
    const zoomed = photon.PhotonImage.new_from_byteslice(cut.bytes)
    expect([zoomed.get_width(), zoomed.get_height()]).toEqual([cut.original.width, cut.original.height])
    expect(Buffer.from(zoomed.get_raw_pixels()).equals(Buffer.from(expected.get_raw_pixels()))).toBe(true)
    original.free()
    expected.free()
    zoomed.free()
  })

  test("a region outside the image as shown is refused with its size", async () => {
    const source = await gradient(4000, 3000)
    expect(await Effect.runPromise(ImageFit.crop(source, { x: 2000, y: 0, width: 300, height: 10 }, opus))).toBe(
      "The zoom must lie within the image as shown, 2212×1659 pixels.",
    )
  })
  test("deepseek-v4.1-flash: a region is in pixels of the image as fitted to it, cut from the original", async () => {
    const source = await gradient(4000, 3000)
    const cut = await Effect.runPromise(ImageFit.crop(source, { x: 100, y: 200, width: 300, height: 150 }, deepseek))
    if (typeof cut === "string") throw new Error(cut)
    // Shown at 1512×1134: one shown pixel is 4000/1512 original pixels across and 3000/1134 down.
    expect(cut.shown).toEqual({ width: 1512, height: 1134 })
    expect(cut.original).toEqual({
      left: Math.floor((100 * 4000) / 1512),
      top: Math.floor((200 * 3000) / 1134),
      width: Math.ceil((400 * 4000) / 1512) - Math.floor((100 * 4000) / 1512),
      height: Math.ceil((350 * 3000) / 1134) - Math.floor((200 * 3000) / 1134),
    })
    // That region, 795×397 of the original, is within what DeepSeek reads: shown at full resolution.
    expect(ImageFit.shownAs(cut.original.width, cut.original.height, deepseek)).toBe("shown at full resolution")
    expect(await Effect.runPromise(ImageFit.crop(source, { x: 1300, y: 0, width: 300, height: 10 }, deepseek))).toBe(
      "The zoom must lie within the image as shown, 1512×1134 pixels.",
    )
  })
})

const image = (bytes: number): UserMessage["content"][number] => ({
  type: "media",
  media: Media.base64("A".repeat(bytes), "image/webp"),
  filename: "shot.webp",
})

describe("requests", () => {
  const limits = { count: 3, bytes: 1_000 }

  test("only add: every request repeats the one before, an image once sent is never changed", () => {
    const history = [100, 200, 300, 150, 50].map((bytes) => Message.user([image(bytes)]))
    const requests = history.map((_, index) => ImageBudget.bound(history.slice(0, index + 1), limits))
    requests.slice(1).forEach((request, index) => {
      expect(request.slice(0, index + 1)).toEqual([...requests[index]])
    })
    const last = requests.at(-1)!
    expect(last.slice(0, 3)).toEqual(history.slice(0, 3))
    // From the first image that does not fit on, each is a note where it arrived.
    expect(JSON.stringify(last.slice(3)).match(/Image not shown/g)).toHaveLength(2)
    expect(JSON.stringify(last.slice(3))).not.toContain("AAAA")
  })

  test("tool results' images count too", () => {
    const result = (bytes: number) =>
      Message.tool(
        ToolResultPart.make({
          id: `call_${bytes}`,
          name: "read",
          result: {
            type: "content",
            value: [{ type: "file", uri: `data:image/webp;base64,${"A".repeat(bytes)}`, mime: "image/webp" }],
          },
        }),
      )
    const sent = ImageBudget.bound([result(600), result(500)], limits)
    expect(JSON.stringify(sent[1])).toContain("Image not shown")
    expect(sent[0]).toEqual(result(600))
  })

  test("visual tokens count exactly, from the image's header", async () => {
    const webp = Buffer.from(await new Bun.Image(await gradient(2212, 1659)).webp({ quality: 90 }).bytes())
    const png = Buffer.from(await gradient(1920, 1080))
    const jpeg = Buffer.from(await new Bun.Image(png).jpeg({ quality: 80 }).bytes())
    expect(ImageFit.visualTokens(webp.toString("base64"), opus)).toBe(ImageFit.tokens(2212, 1659, opus))
    expect(ImageFit.visualTokens(png.toString("base64"), opus)).toBe(2_691)
    expect(ImageFit.visualTokens(jpeg.toString("base64"), opus)).toBe(2_691)
    // Larger than the model reads: counted at the size it reads it at.
    expect(ImageFit.visualTokens(Buffer.from(await gradient(4000, 3000)).toString("base64"), opus)).toBe(
      ImageFit.tokens(2212, 1659, opus),
    )
  })
  test("deepseek-v4.1-flash: 600 images and 18 MiB of images a request, below the bodies Command Code cuts", () => {
    expect(ImageFit.requestLimits(deepseek)).toEqual({ count: 600, bytes: 18 * MiB })
    const history = [10 * MiB, 4 * MiB, 4 * MiB - 100, 200, 50].map((bytes) => Message.user([image(bytes)]))
    const sent = ImageBudget.bound(history, ImageFit.requestLimits(deepseek))
    expect(sent.slice(0, 3)).toEqual(history.slice(0, 3))
    // Past 18 MiB, each is a note where it arrived, the small one after it too: nothing once sent changes.
    expect(JSON.stringify(sent.slice(3)).match(/Image not shown/g)).toHaveLength(2)
  })

  test("gpt-6.3-astra: 1,500 images and 120 MB of images a request, the most its context holds at 130 bytes a token", () => {
    expect(ImageFit.requestLimits(astra)).toEqual({ count: 1_500, bytes: 120_000_000 })
  })

  test("gpt-6.3-astra: visual tokens count exactly, at the size it reads", async () => {
    const png = Buffer.from(await gradient(1920, 1080))
    expect(ImageFit.visualTokens(png.toString("base64"), astra)).toBe(2_448)
    expect(ImageFit.visualTokens(Buffer.from(await gradient(4000, 3000)).toString("base64"), astra)).toBe(
      ImageFit.tokens(2305, 1728, astra),
    )
  })

  test("deepseek-v4.1-flash: visual tokens count exactly, at the size DeepSeek reads", async () => {
    const webp = Buffer.from(await new Bun.Image(await gradient(1722, 969)).webp({ quality: 90 }).bytes())
    expect(ImageFit.visualTokens(webp.toString("base64"), deepseek)).toBe(1_010)
    expect(ImageFit.visualTokens(Buffer.from(await gradient(4000, 3000)).toString("base64"), deepseek)).toBe(
      ImageFit.tokens(1512, 1134, deepseek),
    )
  })
})

describe("which chats", () => {
  test("claude-opus-5-5 on Anthropic's Messages API, from any provider; nothing else", () => {
    const pacer = messagesModel("claude-opus-5-5", { provider: "cliproxypacer" })
    expect(ImageFit.forModel({ model: pacer })).toBe(opus)
    expect(ImageFit.forModel({ model: messagesModel("claude-sonnet-5") })).toBeUndefined()
    expect(ImageFit.forModel({ model: chatModel("claude-opus-5-5") })).toBeUndefined()
  })

  // A version without a row of its own takes its family's newest row before it, however its name is written.
  test.each([
    "claude-opus-5-6",
    "claude-opus-5-9",
    "claude-opus-6",
    "claude-opus-10-1",
    "anthropic/claude-opus-5-6",
    "auto/anthropic/claude-opus-5.6",
    "claude-opus-5-6-20261001",
    "claude-opus-6-20270301",
    "claude-opus-5-6[1m]",
    "claude-opus-5-6(high)",
    "anthropic/claude-opus-5-6-20261001[1m](high)",
    "claude-opus-5-5-20261001",
  ])("%s has the limits of Claude Opus 5.5 and newer", (id) => {
    expect(ImageFit.forModel({ model: messagesModel(id) })).toBe(opus)
    expect(ImageFit.forModel({ model: chatModel(id) })).toBeUndefined()
  })

  test.each([
    "claude-opus-5",
    "claude-opus-5-20260601",
    "claude-opus-5[1m]",
    "claude-opus-5-4",
    "claude-opus-4-8",
    "claude-opus-4-20250514",
    "claude-3-opus-20240229",
    "claude-opus-20270301",
    "claude-opus-latest",
    "claude-sonnet-5-5",
    "claude-haiku-5-5",
    "claude-fable-5-2",
    // Bedrock's name: its requests carry less than the Claude API's.
    "anthropic.claude-opus-5-6",
  ])("%s has no entry", (id) => {
    expect(ImageFit.forModel({ model: messagesModel(id) })).toBeUndefined()
  })

  test("deepseek-v4.1-flash on Open Responses, as CLIProxyPacer serves it under Command Code's ID; nothing else", () => {
    const found = ImageFit.forModel({ model: responsesModel("deepseek/deepseek-v4.1-flash", cliproxypacer) })
    expect(found).toMatchObject({ protocol: "open-responses", edge: 4_096, tokens: 1_024 })
    expect(found).toBe(deepseek)
    expect(ImageFit.forModel({ model: responsesModel("deepseek-v4.1-flash", cliproxypacer) })).toBe(found)
    expect(ImageFit.forModel({ model: responsesModel("deepseek-v4.1-flash-free", cliproxypacer) })).toBeUndefined()
    expect(ImageFit.forModel({ model: responsesModel("deepseek/deepseek-v4-flash", cliproxypacer) })).toBeUndefined()
    // DeepSeek's own API speaks Chat Completions, with other limits.
    expect(ImageFit.forModel({ model: chatModel("deepseek-v4.1-flash") })).toBeUndefined()
  })

  test("gpt-6.3-astra on Open Responses, as CLIProxyPacer serves it; not its other versions or variants", () => {
    const found = ImageFit.forModel({ model: responsesModel("gpt-6.3-astra", cliproxypacer) })
    expect(found).toMatchObject({ protocol: "open-responses", tokens: 4_800 })
    expect(found).toBe(astra)
    expect(ImageFit.forModel({ model: responsesModel("openai/gpt-6.3-astra", cliproxypacer) })).toBe(astra)
    expect(ImageFit.forModel({ model: responsesModel("gpt-6-astra", cliproxypacer) })).toBeUndefined()
    expect(ImageFit.forModel({ model: responsesModel("gpt-6.3-astra-fast", cliproxypacer) })).toBeUndefined()
    expect(ImageFit.forModel({ model: responsesModel("gpt-6.4-astra", cliproxypacer) })).toBeUndefined()
    expect(ImageFit.forModel({ model: chatModel("gpt-6.3-astra") })).toBeUndefined()
  })

  test("the setting is off unless the last config that sets it turns it on", () => {
    const doc = (optimize?: boolean): Entry =>
      Document.make({
        type: "document",
        info: Info.make(optimize === undefined ? {} : { media: { image: { optimize } } }),
      })
    expect(ImageBank.setting([])).toBe(false)
    expect(ImageBank.setting([doc(true)])).toBe(true)
    expect(ImageBank.setting([doc(true), doc(false)])).toBe(false)
    expect(ImageBank.setting([doc(true), doc()])).toBe(true)
  })

  test("the tool states each model's zoom limits where the catalog shows them, the same text every time", () => {
    expect(ImageTool.ZOOM).toContain(
      "claude-opus-5-5 and newer: long edge 2,576 px and 4,784 visual tokens, ⌈w/28⌉×⌈h/28⌉, about 3.73 MP, e.g. 2576×1449",
    )
    expect(ImageTool.ZOOM).toContain(
      "deepseek-v4.1-flash: long edge 4,096 px and 1,024 visual tokens, (⌈w/42⌉+1)×⌈h/42⌉+2, about 1.70 MP, e.g. 1722×969",
    )
    expect(ImageTool.ZOOM).toContain(
      "gpt-6.3-astra: long edge 65,535 px and 4,800 visual tokens, ⌈1.2×⌈w/32⌉×⌈h/32⌉⌉, about 4.06 MP, e.g. 2675×1504",
    )
    expect(ImageTool.ZOOM).toContain("a larger region is scaled down to fit")
    // The catalog lists the first line, up to 120 characters, and the signature with `zoom`'s description.
    expect(ImageTool.DESCRIPTION.split("\n")[0].length).toBeLessThanOrEqual(120)
    expect(JSON.stringify(Schema.toJsonSchemaDocument(ImageTool.Input))).toContain("2,576 px")
  })
})

// The session store, projector, compaction and requests, with a model that answers every request with a summary, or
// begins one and then fails with `cut` while it is set.
let requests: LLMRequest[] = []
let cut: AIError | undefined
const client = TestAI.layer({
  stream: (request: LLMRequest) => {
    requests.push(request)
    if (cut)
      return Stream.make(StreamEvent.textDelta({ id: "summary", text: "## Objective\n- the sum" })).pipe(
        Stream.concat(Stream.fail(cut)),
      )
    return Stream.make(
      StreamEvent.textDelta({ id: "summary", text: "## Objective\n- the summary" }),
      StreamEvent.finish({ reason: "stop" }),
    )
  },
})
const facts = {
  capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
  cost: [
    {
      input: Money.USDPerMillionTokens.make(1),
      output: Money.USDPerMillionTokens.make(1),
      cache: { read: Money.USDPerMillionTokens.make(1), write: Money.USDPerMillionTokens.make(1) },
    },
  ],
  limit: { context: 1_000_000, output: 32_000 },
}
const resolved = SessionRunnerModel.resolved(messagesModel("claude-opus-5-5"), facts)
// As a chat on CLIProxyPacer has it: Command Code's ID, on Open Responses.
const deepseekResolved = SessionRunnerModel.resolved(
  responsesModel("deepseek/deepseek-v4.1-flash", cliproxypacer),
  facts,
)
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionProjector.node,
      SessionStore.node,
      SessionCompaction.node,
      SessionModelRequest.node,
      SessionInbox.node,
      PluginHooks.node,
    ]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      aiClient.replace(client),
      Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("/project") })),
    ],
  ),
)

const insertSession = (id: Session.ID) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(SessionTable)
      .values({ id, project_id: Project.ID.global, slug: id, directory: "/project", title: id, version: "test" })
      .run()
      .pipe(Effect.orDie)
    const store = yield* SessionStore.Service
    const session = yield* store.get(id)
    if (!session) return yield* Effect.die(`session missing: ${id}`)
    return session
  })

const storeMessages = (sessionID: Session.ID, messages: readonly SessionMessage.Info[]) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    yield* db
      .insert(SessionMessageTable)
      .values(
        messages.map((message, index) => {
          const { id, type, ...data } = Schema.encodeSync(SessionMessage.Info)(message)
          return { id: SessionMessage.ID.make(id), session_id: sessionID, type, seq: index + 1, time_created: 0, data }
        }),
      )
      .run()
      .pipe(Effect.orDie)
    yield* Bus.reserveSequence(db, sessionID, messages.length)
  })

/** Stores `messages` after what the chat holds, as later steps and prompts. */
const appendMessages = (sessionID: Session.ID, messages: readonly SessionMessage.Info[]) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const last = yield* db
      .select({ seq: EventSequenceTable.seq })
      .from(EventSequenceTable)
      .where(eq(EventSequenceTable.aggregate_id, sessionID))
      .get()
      .pipe(Effect.orDie)
    const from = last?.seq ?? 0
    yield* db
      .insert(SessionMessageTable)
      .values(
        messages.map((message, index) => {
          const { id, type, ...data } = Schema.encodeSync(SessionMessage.Info)(message)
          return {
            id: SessionMessage.ID.make(id),
            session_id: sessionID,
            type,
            seq: from + index + 1,
            time_created: 0,
            data,
          }
        }),
      )
      .run()
      .pipe(Effect.orDie)
    yield* Bus.reserveSequence(db, sessionID, from + messages.length)
  })

const loaded = (
  session: Session.Info,
  messages: readonly SessionMessage.Info[],
  chat: { readonly model: SessionRunnerModel.Resolved; readonly images: ImageFit.Model } = {
    model: resolved,
    images: opus,
  },
) => ({
  session,
  messages,
  model: chat.model,
  agent: { id: Agent.defaultID, info: Agent.Info.default(Agent.defaultID) },
  initial: [{ key: Instructions.Key.make("test/session"), text: "Session instructions" }],
  tools: { definitions: [], execute: () => Effect.die("unused") },
  images: chat.images,
})

const user = (text: string) =>
  SessionMessage.User.make({
    id: SessionMessage.ID.create(),
    type: "user",
    text,
    time: { created: DateTime.makeUnsafe(0) },
  })

/** An assistant step whose tool returned this content. */
const toolResult = (content: ReadonlyArray<Tool.Content>) =>
  Schema.decodeUnknownSync(SessionMessage.Assistant)({
    id: SessionMessage.ID.create(),
    type: "assistant",
    agent: Agent.defaultID,
    model: { id: "claude-opus-5-5", providerID: "anthropic" },
    content: [
      {
        type: "tool",
        id: `call_${SessionMessage.ID.create()}`,
        name: "read",
        state: { status: "completed", input: {}, content },
        time: { created: 0 },
      },
    ],
    time: { created: 0, completed: 0 },
  })

/** An assistant step whose tool returned these images, each after its line. */
const toolImages = (images: ReadonlyArray<{ line: string; data: string }>) =>
  Schema.decodeUnknownSync(SessionMessage.Assistant)({
    id: SessionMessage.ID.create(),
    type: "assistant",
    agent: Agent.defaultID,
    model: { id: "claude-opus-5-5", providerID: "anthropic" },
    content: [
      {
        type: "tool",
        id: `call_${SessionMessage.ID.create()}`,
        name: "read",
        state: {
          status: "completed",
          input: {},
          content: images.flatMap((image) => [
            { type: "text", text: image.line },
            { type: "file", uri: `data:image/webp;base64,${image.data}`, mime: "image/webp", name: "shot.webp" },
          ]),
        },
        time: { created: 0 },
      },
    ],
    time: { created: 0, completed: 0 },
  })

const textOf = (item: Tool.Content | undefined) => (item?.type === "text" ? item.text : item?.mime)

describe("arrival in a chat", () => {
  it.effect("keeps each original, numbers images in order, puts its line before each, and repeats a known one", () =>
    Effect.gen(function* () {
      const session = yield* insertSession(Session.ID.make("ses_image_arrival"))
      const db = (yield* Database.Service).db
      const photo = Buffer.from(yield* Effect.promise(() => gradient(4000, 3000)))
      const small = Buffer.from(yield* Effect.promise(() => gradient(300, 200)))
      const content = yield* ImageBank.arriveContent(db, session.id, opus, "read", [
        { type: "text", text: "Read two images" },
        {
          type: "file",
          uri: `data:image/png;base64,${photo.toString("base64")}`,
          mime: "image/png",
          name: "photo.png",
        },
        { type: "file", uri: `data:image/png;base64,${small.toString("base64")}`, mime: "image/png" },
      ])
      expect(content.map(textOf)).toEqual([
        "Read two images",
        "[Image 1: photo.png, 4000×3000, shown at 2212×1659; see it again or zoom with image.show]",
        "image/webp",
        "[Image 2: image from read, 300×200, shown at 300×200; see it again with image.show]",
        expect.stringMatching(/^image\/(png|webp)$/),
      ])
      const blob = yield* db
        .select()
        .from(LegacyBlobTable)
        .where(eq(LegacyBlobTable.hash, new Bun.CryptoHasher("sha256").update(photo).digest("hex")))
        .get()
        .pipe(Effect.orDie)
      expect(blob).toMatchObject({ mime: "image/png", width: 4000, height: 3000, bytes: photo.length })
      expect(Buffer.from(blob!.data).equals(photo)).toBe(true)
      const found = yield* ImageBank.get(db, session.id, 1)
      expect(found?.original).toMatchObject({ data: Buffer.from(photo) })
      expect(found?.image).toMatchObject({ name: "photo.png", width: 4000, height: 3000, shown_width: 2212 })
      // Shown again: the same number, line and bytes.
      const again = yield* ImageBank.arriveContent(db, session.id, opus, "image", [
        {
          type: "file",
          uri: `data:image/png;base64,${photo.toString("base64")}`,
          mime: "image/png",
          name: "photo.png",
        },
      ])
      expect(again).toEqual(content.slice(1, 3))
      expect(yield* ImageBank.list(db, session.id)).toHaveLength(2)
    }),
  )

  it.effect("images arriving at once never share a number", () =>
    Effect.gen(function* () {
      const session = yield* insertSession(Session.ID.make("ses_image_parallel"))
      const db = (yield* Database.Service).db
      const sources = yield* Effect.promise(() => Promise.all([1, 2, 3, 4].map((n) => gradient(100 * n, 80))))
      const results = yield* Effect.forEach(
        sources,
        (source) =>
          ImageBank.arriveContent(db, session.id, opus, "read", [
            { type: "file", uri: `data:image/png;base64,${Buffer.from(source).toString("base64")}`, mime: "image/png" },
          ]),
        { concurrency: "unbounded" },
      )
      const numbers = results.map((content) => Number(/^\[Image (\d+):/.exec(textOf(content[0]) ?? "")?.[1]))
      expect(numbers.toSorted()).toEqual([1, 2, 3, 4])
      const rows = yield* db
        .select()
        .from(ImageTable)
        .where(eq(ImageTable.session_id, session.id))
        .all()
        .pipe(Effect.orDie)
      expect(rows.map((row) => row.number).toSorted()).toEqual([1, 2, 3, 4])
    }),
  )
})

describe("forks", () => {
  it.effect("a fork carries the images its history names, under the same numbers, with their originals", () =>
    Effect.gen(function* () {
      const session = yield* insertSession(Session.ID.make("ses_image_fork_parent"))
      const db = (yield* Database.Service).db
      const bus = yield* Bus.Service
      const sources = yield* Effect.promise(() => Promise.all([gradient(300, 200), gradient(400, 300)]))
      const [first, second] = yield* Effect.forEach(sources, (source) =>
        ImageBank.arriveContent(db, session.id, opus, "read", [
          { type: "file", uri: `data:image/png;base64,${Buffer.from(source).toString("base64")}`, mime: "image/png" },
        ]),
      )
      const named = toolResult(first)
      const later = toolResult(second)
      yield* storeMessages(session.id, [user("look"), named, later])
      const childID = Session.ID.make("ses_image_fork_child")
      yield* bus.publish(SessionEvent.Forked, {
        sessionID: childID,
        parentID: session.id,
        boundary: { type: "through", messageID: named.id },
      })
      // Image 1 is in the fork's history; image 2 came after the boundary.
      expect((yield* ImageBank.list(db, childID)).map((image) => image.number)).toEqual([1])
      const found = yield* ImageBank.get(db, childID, 1)
      expect(found?.original).toMatchObject({ data: Buffer.from(sources[0]) })
      // The fork keeps it with the parent gone.
      yield* bus.publish(SessionEvent.Deleted, { sessionID: session.id })
      expect((yield* ImageBank.get(db, childID, 1))?.original).toMatchObject({ data: Buffer.from(sources[0]) })
    }),
  )
})

describe("before a step", () => {
  const shot = (n: number) => ({
    line: `[Image ${n}: shot.webp, 10×10, shown at 10×10; see it again or zoom with image]`,
    data: "A".repeat(400),
  })

  it.effect("the image that leaves less room than one more full-size image gets one warning", () =>
    withEnv({ OPENFORGE_TEST_IMAGE_LIMITS: "3,1000000" }, () =>
      Effect.gen(function* () {
        const session = yield* insertSession(Session.ID.make("ses_image_warning"))
        const first = [user("look"), toolImages([shot(1)])]
        const second = toolImages([shot(2)])
        yield* storeMessages(session.id, [...first, second])
        const compaction = yield* SessionCompaction.Service
        const bus = yield* Bus.Service
        const inbox = yield* SessionInbox.Service
        const store = yield* SessionStore.Service
        const estimate = { measured: 0, estimated: 0 }
        // One image: room for two more, no warning.
        expect(yield* ImageBudget.before({ loaded: loaded(session, first), estimate, compaction, bus, inbox })).toBe(
          false,
        )
        expect(
          yield* ImageBudget.before({ loaded: loaded(session, [...first, second]), estimate, compaction, bus, inbox }),
        ).toBe(true)
        const after = yield* store.context(session.id)
        expect(after.filter((message) => message.type === "synthetic")).toMatchObject([
          { text: ImageBudget.WARNING, description: ImageBudget.WARNING },
        ])
        expect(ImageBudget.WARNING).toBe("The next image will compact this chat first.")
        // Once: the next step's check sees the warning already there.
        expect(yield* ImageBudget.before({ loaded: loaded(session, after), estimate, compaction, bus, inbox })).toBe(
          false,
        )
        expect((yield* store.context(session.id)).filter((message) => message.type === "synthetic")).toHaveLength(1)
      }),
    ),
  )

  it.effect(
    "an image that would not fit compacts first; the summary keeps the numbers, the image goes out after it",
    () =>
      withEnv({ OPENFORGE_TEST_IMAGE_LIMITS: "3,1000000" }, () =>
        Effect.gen(function* () {
          requests = []
          const session = yield* insertSession(Session.ID.make("ses_image_limit"))
          const messages = [
            user("look"),
            toolImages([shot(1), shot(2), shot(3)]),
            user("and this"),
            toolImages([shot(4)]),
          ]
          yield* storeMessages(session.id, messages)
          const compaction = yield* SessionCompaction.Service
          const bus = yield* Bus.Service
          const inbox = yield* SessionInbox.Service
          const store = yield* SessionStore.Service
          expect(
            yield* ImageBudget.before({
              loaded: loaded(session, messages),
              estimate: { measured: 0, estimated: 0 },
              compaction,
              bus,
              inbox,
            }),
          ).toBe(true)
          // The summary is written from what was already sent: three images, the fourth a note.
          expect(requests).toHaveLength(1)
          const sent = JSON.stringify(requests[0].messages)
          expect(sent.match(/data:image\/webp;base64/g)).toHaveLength(3)
          expect(sent).toContain("Image not shown")
          expect(sent).toContain("keeping its number")
          const after = yield* store.context(session.id)
          expect(after.map((message) => message.type)).toEqual(["compaction", "user"])
          const carried = after[1]
          if (carried.type !== "user") throw new Error("expected the carried images")
          expect(carried.files).toHaveLength(1)
          expect(carried.files![0]).toMatchObject({ mime: "image/webp", data: "A".repeat(400) })
          // The next request: the summary, then image 4 with its line.
          const next = JSON.stringify(toLLMMessages(after, resolved.ref))
          expect(next.indexOf("the summary")).toBeLessThan(next.indexOf("[Image 4: shot.webp"))
          expect(next.match(/"mediaType":"image\/webp"/g)).toHaveLength(1)
        }),
      ),
  )
})

// DeepSeek's own limits, no test limits: what fills first is the 18 MiB of images, one image at most 270 × 1,024 bytes.
describe("before a step, deepseek-v4.1-flash", () => {
  const chat = { model: deepseekResolved, images: deepseek }
  const shot = (n: number, bytes: number) => ({
    line: `[Image ${n}: shot.png, 4000×3000, shown at 1512×1134; see it again or zoom with image.show]`,
    data: "A".repeat(bytes),
  })

  it.effect("the image that leaves less than one full-size image of the 18 MiB gets one warning", () =>
    withEnv({ OPENFORGE_TEST_IMAGE_LIMITS: undefined }, () =>
      Effect.gen(function* () {
        const session = yield* insertSession(Session.ID.make("ses_image_deepseek_warning"))
        // 300,000 bytes left: room for one more image of 276,480 (270 bytes × 1,024 tokens).
        const first = [user("look"), toolImages([shot(1, 9 * MiB), shot(2, 9 * MiB - 300_000)])]
        const second = toolImages([shot(3, 30_000)])
        yield* storeMessages(session.id, [...first, second])
        const compaction = yield* SessionCompaction.Service
        const bus = yield* Bus.Service
        const inbox = yield* SessionInbox.Service
        const store = yield* SessionStore.Service
        const estimate = { measured: 0, estimated: 0 }
        expect(
          yield* ImageBudget.before({ loaded: loaded(session, first, chat), estimate, compaction, bus, inbox }),
        ).toBe(false)
        // 270,000 left.
        expect(
          yield* ImageBudget.before({
            loaded: loaded(session, [...first, second], chat),
            estimate,
            compaction,
            bus,
            inbox,
          }),
        ).toBe(true)
        const after = yield* store.context(session.id)
        expect(after.filter((message) => message.type === "synthetic")).toMatchObject([{ text: ImageBudget.WARNING }])
        expect(
          yield* ImageBudget.before({ loaded: loaded(session, after, chat), estimate, compaction, bus, inbox }),
        ).toBe(false)
      }),
    ),
  )

  it.effect(
    "an image past the 18 MiB compacts first; the summary is written from what was sent, the image follows",
    () =>
      withEnv({ OPENFORGE_TEST_IMAGE_LIMITS: undefined }, () =>
        Effect.gen(function* () {
          requests = []
          const session = yield* insertSession(Session.ID.make("ses_image_deepseek_limit"))
          const messages = [
            user("look"),
            toolImages([shot(1, 9 * MiB), shot(2, 9 * MiB - 100)]),
            user("and this"),
            toolImages([shot(3, 200)]),
          ]
          yield* storeMessages(session.id, messages)
          const compaction = yield* SessionCompaction.Service
          const bus = yield* Bus.Service
          const inbox = yield* SessionInbox.Service
          const store = yield* SessionStore.Service
          expect(
            yield* ImageBudget.before({
              loaded: loaded(session, messages, chat),
              estimate: { measured: 0, estimated: 0 },
              compaction,
              bus,
              inbox,
            }),
          ).toBe(true)
          expect(requests).toHaveLength(1)
          expect(String(requests[0].model.id)).toBe("deepseek/deepseek-v4.1-flash")
          const sent = JSON.stringify(requests[0].messages)
          expect(sent.match(/data:image\/webp;base64/g)).toHaveLength(2)
          expect(sent).toContain("Image not shown")
          const after = yield* store.context(session.id)
          expect(after.map((message) => message.type)).toEqual(["compaction", "user"])
          const carried = after[1]
          if (carried.type !== "user") throw new Error("expected the carried image")
          expect(carried.files).toMatchObject([{ mime: "image/webp", data: "A".repeat(200) }])
          const next = JSON.stringify(toLLMMessages(after, deepseekResolved.ref))
          expect(next.indexOf("the summary")).toBeLessThan(next.indexOf("[Image 3: shot.png"))
        }),
      ),
  )
})

// Production, 3 Dec 2026 (task ppt0ytdffepp): a DeepSeek chat's images filled its requests, and Command Code cut every
// summary of its 25.5 MB about 35 s in. Each compaction went out 11 times, and the chat compacted again before each of
// its next steps, 33 times in 4 hours. The fake model replays it: it begins the summary, then CPP's error event.
describe("before a step, a compaction that is cut every time", () => {
  const shot = (n: number) => ({
    line: `[Image ${n}: shot.webp, 10×10, shown at 10×10; see it again or zoom with image]`,
    data: "A".repeat(400),
  })
  const chat = { model: deepseekResolved, images: deepseek }
  const streamCut = new AIError({
    reason: new AIError.Provider({ problem: "unknown", message: "CommandCode stream ended before it finished" }),
  })
  /** A step of the chat's own model whose tool returned these images. */
  const stepWith = (images: ReadonlyArray<{ line: string; data: string }>) => ({
    ...toolImages(images),
    model: deepseekResolved.ref,
  })

  it.effect("goes out 3 times, and not again before the next steps until a prompt comes", () =>
    withEnv({ OPENFORGE_TEST_IMAGE_LIMITS: "3,1000000" }, () =>
      Effect.gen(function* () {
        requests = []
        cut = streamCut
        const session = yield* insertSession(Session.ID.make("ses_image_cut"))
        yield* storeMessages(session.id, [
          user("look"),
          stepWith([shot(1), shot(2), shot(3)]),
          user("and this"),
          stepWith([shot(4)]),
        ])
        const compaction = yield* SessionCompaction.Service
        const bus = yield* Bus.Service
        const inbox = yield* SessionInbox.Service
        const store = yield* SessionStore.Service
        // The check before a step, on the chat as stored, with the clock moved past every retry's wait.
        const beforeStep = Effect.gen(function* () {
          const messages = yield* store.context(session.id)
          const fiber = yield* ImageBudget.before({
            loaded: loaded(session, messages, chat),
            estimate: { measured: 0, estimated: 0 },
            compaction,
            bus,
            inbox,
          }).pipe(Effect.forkChild({ startImmediately: true }))
          for (let tick = 0; tick < 60; tick++) {
            yield* Effect.yieldNow
            yield* TestClock.adjust("15 seconds")
          }
          return yield* Fiber.join(fiber)
        })

        // Not compacted: the step goes out with the fourth image left out.
        expect(yield* beforeStep).toBe(false)
        expect(requests).toHaveLength(3)
        expect((yield* store.context(session.id)).at(-1)).toMatchObject({ type: "compaction", status: "failed" })

        // The next steps add an image each: no compaction before them.
        yield* appendMessages(session.id, [stepWith([shot(5)])])
        expect(yield* beforeStep).toBe(false)
        yield* appendMessages(session.id, [stepWith([shot(6)])])
        expect(yield* beforeStep).toBe(false)
        expect(requests).toHaveLength(3)

        // A prompt: the chat tries once more, again at most 3 sends.
        yield* appendMessages(session.id, [user("go on"), stepWith([shot(7)])])
        expect(yield* beforeStep).toBe(false)
        expect(requests).toHaveLength(6)
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            cut = undefined
          }),
        ),
      ),
    ),
  )
})

describe("before a step, a prompt no request carried", () => {
  const shot = (n: number) => ({
    line: `[Image ${n}: shot.webp, 10×10, shown at 10×10; see it again or zoom with image]`,
    data: "A".repeat(400),
  })

  // It follows the summary as itself, its image with it (`SessionRecentText.UNSENT`), so the image is not carried again.
  it.effect("an image it brings that would not fit compacts first, and goes out once, in the prompt", () =>
    withEnv({ OPENFORGE_TEST_IMAGE_LIMITS: "3,1000000" }, () =>
      Effect.gen(function* () {
        requests = []
        const session = yield* insertSession(Session.ID.make("ses_image_unsent"))
        const prompt = SessionMessage.User.make({
          id: SessionMessage.ID.create(),
          type: "user",
          text: "and this",
          files: [{ data: shot(4).data, mime: "image/webp", name: "shot.webp", source: { type: "inline" } }],
          metadata: { imageLines: [shot(4).line] },
          time: { created: DateTime.makeUnsafe(0) },
        })
        const messages = [user("look"), toolImages([shot(1), shot(2), shot(3)]), prompt]
        yield* storeMessages(session.id, messages)
        const compaction = yield* SessionCompaction.Service
        const bus = yield* Bus.Service
        const inbox = yield* SessionInbox.Service
        const store = yield* SessionStore.Service
        expect(
          yield* ImageBudget.before({
            loaded: loaded(session, messages),
            estimate: { measured: 0, estimated: 0 },
            compaction,
            bus,
            inbox,
          }),
        ).toBe(true)
        // The summary is written from what was sent: the three images, not the prompt.
        expect(requests).toHaveLength(1)
        const sent = JSON.stringify(requests[0].messages)
        expect(sent.match(/data:image\/webp;base64/g)).toHaveLength(3)
        expect(sent).not.toContain("and this")
        const after = yield* store.context(session.id)
        expect(after.map((message) => message.id)).toEqual([after[0]!.id, prompt.id])
        const next = JSON.stringify(toLLMMessages(after, resolved.ref))
        expect(next.indexOf("the summary")).toBeLessThan(next.indexOf("[Image 4: shot.webp"))
        expect(next.match(/"mediaType":"image\/webp"/g)).toHaveLength(1)
      }),
    ),
  )
})

describe("other chats", () => {
  it.effect("keep today's cut of old images; a chat with optimized images never cuts one", () =>
    Effect.gen(function* () {
      const session = yield* insertSession(Session.ID.make("ses_image_other"))
      const prepared = yield* SessionModelRequest.Service
      // 30 MiB of images: past today's 25 MiB trigger, within 120 MB.
      const messages = Array.from({ length: 6 }, () => Message.user([image(5 * 1024 * 1024)]))
      const prepare = (images?: ImageFit.Model) =>
        prepared.primary({ session, agent: Agent.defaultID, model: resolved, system: [], messages, images })
      expect(JSON.stringify((yield* prepare()).request.messages)).toContain("This image was removed")
      expect((yield* prepare(opus)).request.messages).toEqual(messages)
    }),
  )

  it.effect(
    "a deepseek-v4.1-flash chat never cuts one either: images past its 18 MiB are notes where they arrive",
    () =>
      withEnv({ OPENFORGE_TEST_IMAGE_LIMITS: undefined }, () =>
        Effect.gen(function* () {
          const session = yield* insertSession(Session.ID.make("ses_image_deepseek_request"))
          const prepared = yield* SessionModelRequest.Service
          const messages = Array.from({ length: 6 }, () => Message.user([image(4 * MiB)]))
          const sent = (yield* prepared.primary({
            session,
            agent: Agent.defaultID,
            model: deepseekResolved,
            system: [],
            messages,
            images: ImageFit.forModel(deepseekResolved),
          })).request.messages
          expect(sent.slice(0, 4)).toEqual(messages.slice(0, 4))
          expect(JSON.stringify(sent.slice(4)).match(/Image not shown/g)).toHaveLength(2)
          expect(JSON.stringify(sent)).not.toContain("This image was removed")
        }),
      ),
  )

  it.effect("estimate images at 1,500 tokens; a chat with optimized images counts them exactly", () =>
    Effect.gen(function* () {
      const session = yield* insertSession(Session.ID.make("ses_image_estimate"))
      const webp = Buffer.from(
        yield* Effect.promise(async () => new Bun.Image(await gradient(1920, 1080)).webp().bytes()),
      )
      const messages = [user("look"), toolImages([{ line: "[Image 1]", data: webp.toString("base64") }])]
      const exact = SessionCompaction.estimatePrompt(loaded(session, messages))
      const today = SessionCompaction.estimatePrompt({ ...loaded(session, messages), images: undefined })
      expect(today.estimated - exact.estimated).toBe(1_500 - 2_691)
    }),
  )
})
