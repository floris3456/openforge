export * as ImageTool from "./image.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { optional } from "@opencode/schema/schema"
import { Effect, Option, Schema, Stream } from "effect"
import { Config } from "../../config.js"
import { ConfigEntryObserver } from "../../config/plugin/entry-observer.js"
import type { Database } from "../../database/database.js"
import { ImageBank } from "../../image/bank.js"
import { ImageFit } from "../../image/fit.js"
import { ImageRuler } from "../../image/ruler.js"
import { MediaArchive } from "../../media/archive.js"
import { PacerClips } from "../../pacer/clips.js"
import { PacerModels } from "../../pacer/models.js"
import { PacerProject } from "../../pacer/project.js"
import { PacerTools } from "../../pacer/tools.js"
import { Session } from "../../session.js"
import { SessionBlob } from "../../session/blob.js"
import type { SessionSchema } from "../../session/schema.js"
import type { Tool } from "../../tool.js"
import { PictureRemoved } from "@opencode/util/picture-removed"

// The image bank's tool (spec images): `image.show` lists a chat's images, shows one again whole, or zooms into a region
// of its full-resolution original. Registered only while Settings › Session "Optimize images" is on; a Code Mode tool in
// the `image` group, beside opencode's `image.generate` (spec image-tools). What it shows is an image arriving like any
// other: numbered with its line, counted toward the limits. A model whose entry has `zoom` gets the enlarging zoom, with
// the owner's ruler when the entry has it, and a description of it with its own numbers (spec image-zoom). A review
// item's picture (`task`, `item`, `compare`; workspace spec agent-notes) only while the connected CLIProxyPacer says it
// has review items (`pacer.memory.review_items`) and its task tool does not read them itself (`item_read`, since
// 2026-12-14: the task tool's answer brings the picture, `PacerToolsPlugin`): otherwise the tool and its text are as
// they were before review items.

const Pixels = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

// A model's limits, from the table, so a description never changes between requests.
const limitsOf = (model: ImageFit.Model) => {
  const example = ImageFit.fit(16_000, 9_000, model)
  const square = ImageFit.fit(100_000, 100_000, model).width
  const grid = model.grid
  const columns = grid.row === 0 ? `⌈w/${grid.cell}⌉` : `(⌈w/${grid.cell}⌉+${grid.row})`
  const counted = `${columns}×⌈h/${grid.cell}⌉${grid.image === 0 ? "" : `+${grid.image}`}`
  const count = grid.bill === undefined ? counted : `⌈${grid.bill}×${counted}⌉`
  return `long edge ${model.edge.toLocaleString("en-US")} px and ${model.tokens.toLocaleString("en-US")} visual tokens, ${count}, about ${((square * square) / 1e6).toFixed(2)} MP, e.g. ${example.width}×${example.height}`
}

const fitted = (limits: string) =>
  `The region to show at full detail, in pixels of the image as shown. It is shown at its own resolution up to the model's limits (${limits}); a larger region is scaled down to fit. Omit it to show the whole image again.`

/** The zoom's description for a chat whose model has no entry: every entry's limits, as before spec image-zoom. */
export const ZOOM = fitted(
  Object.entries(ImageFit.MODELS)
    .map(([id, model]) => `${id}${model.newer ? " and newer" : ""}: ${limitsOf(model)}`)
    .join("; "),
)

/** The zoom's description for a chat whose model has this entry: its own numbers only, no name, as versions share one. */
export const zoomFor = (model: ImageFit.Model) => {
  const zoom = model.zoom
  if (!zoom) return fitted(limitsOf(model))
  const box = zoom.box
    ? `${zoom.box.long}×${zoom.box.short}`
    : `a long edge of ${model.edge.toLocaleString("en-US")} px`
  return `The region to show, in pixels of the image as shown. It is enlarged by the largest whole factor, up to ${zoom.enlarge}×, that keeps it within ${box} and ${model.tokens.toLocaleString("en-US")} visual tokens, and never shrunk: a region too large to show at its own resolution is refused, and the refusal gives the largest region of its shape that fits. Choose the region loosely, with room around what you want to see so that it is surely all in frame; it need not be tight.${zoom.ruler ? " It comes with rulers in a margin along its top and left, labelled in the original's pixels." : ""}`
}

const fields = (zoom: string) => ({
  id: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
    .annotate({ description: "The image's number, from the line before it: [Image 7: …]. Omit it to list the images." })
    .pipe(optional),
  zoom: Schema.Struct({
    x: Pixels.annotate({ description: "Left edge, in pixels of the image as shown" }),
    y: Pixels.annotate({ description: "Top edge, in pixels of the image as shown" }),
    width: Pixels.annotate({ description: "Width, in pixels of the image as shown" }),
    height: Pixels.annotate({ description: "Height, in pixels of the image as shown" }),
  })
    .annotate({ description: zoom })
    .pipe(optional),
})

const REVIEW_FIELDS = {
  task: Schema.String.annotate({
    description: "A task's id, with item: shows that review item's picture, in its own pixels",
  }).pipe(optional),
  item: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
    .annotate({ description: "The review item's place in the task's round, with task" })
    .pipe(optional),
  compare: Schema.Boolean.annotate({ description: "With task and item: show its comparison instead" }).pipe(optional),
}

const input = (zoom: string) => Schema.Struct(fields(zoom))
const reviewInput = (zoom: string) => Schema.Struct({ ...fields(zoom), ...REVIEW_FIELDS })

export const Input = input(ZOOM)
/** The input while CLIProxyPacer has review items. */
export const ReviewInput = reviewInput(ZOOM)

// The catalog shows the first line; the zoom's limits are in its signature, where `zoom` is described.
export const DESCRIPTION = [
  "See this chat's images again, zoom into them, or list them; each result says the scale it is shown at.",
  "Every image in the chat is numbered; the line before it gives its number, original size and the size it is shown at. `image.show({ id })` shows image `id` again, whole, such as after a compaction. `image.show({ id, zoom: { x, y, width, height } })` cuts that region, in pixels of the image as shown, from the full-resolution original. `image.show({})` lists the images.",
].join("\n")

/** The description while CLIProxyPacer has review items. */
export const REVIEW_DESCRIPTION = `${DESCRIPTION} \`image.show({ task, item })\` shows a review item's picture (\`compare: true\` its comparison) in its own pixels, the ones the task tool's marks take.`

/** The Code Mode group of the image tools: `image.show` here, `image.generate` in image-generate.ts. */
export const GROUP = "image"
/** The tool's registered name, its group's and its own (`Tool.Variant`). */
const ID = `${GROUP}_show`

// One variant per entry, built once, so a chat on one model is offered the same text at every step.
const VARIANTS = new Map(
  Object.entries(ImageFit.MODELS).map(([id, model]): [ImageFit.Model, Tool.Variant] => {
    const shaped = input(zoomFor(model))
    const reviewShaped = reviewInput(zoomFor(model))
    // The registration says whether CLIProxyPacer has review items: its description names them only then.
    return [
      model,
      {
        key: `${ID}:${id}`,
        tool: (tool) =>
          tool.id === ID ? { ...tool, input: tool.description === REVIEW_DESCRIPTION ? reviewShaped : shaped } : tool,
      },
    ]
  }),
)

/** The tools as a chat on the model of `entry` is offered them (`Tool.snapshot`): `image.show` with its own text. */
export const variant = (entry: ImageFit.Model | undefined) => (entry === undefined ? undefined : VARIANTS.get(entry))

const NOT_HERE =
  "image.show works only in chats whose model has optimized images (Settings › Session › Optimize images); this chat's model has none."

// What a call names is used or refused, never left out.
const ONE_PICTURE = "Name one picture: an image of this chat by id, or a review item by task and item."
const ITEM_ZOOM =
  "A review item is shown whole: image.show({ task, item }) first, then zoom into it by the number on its line, image.show({ id, zoom })."
const NO_TASK = "item and compare name a review item with its task: image.show({ task, item })."
const NO_IMAGE = "A zoom needs the image's number: image.show({ id, zoom }). image.show({}) lists the images."

// A zoom's name, which its line shows and a zoom of it is refused by; before spec image-zoom, `region W×H of image N`.
const ZOOMED = /^zoom of image (\d+), x (\d+)–(\d+) y (\d+)–(\d+)$/
const ZOOMED_BEFORE = /^region \d+×\d+ of image (\d+)$/

export const Plugin = {
  id: "openforge.tool.image",
  effect: Effect.fn("ImageTool.Plugin")(function* (ctx: Context) {
    const config = yield* Config.Service
    const loaded = yield* ConfigEntryObserver.observe(config, ctx.event, ctx.tool.reload())
    const failure = (message: string) => new ToolFailure({ message })
    // A review item comes from CLIProxyPacer (spec agent-notes): optional, so a host without it still has the tool.
    const review = {
      calls: Option.getOrUndefined(yield* Effect.serviceOption(PacerTools.Service)),
      clips: Option.getOrUndefined(yield* Effect.serviceOption(PacerClips.Service)),
      sessions: Option.getOrUndefined(yield* Effect.serviceOption(Session.Service)),
      projects: Option.getOrUndefined(yield* Effect.serviceOption(PacerProject.Service)),
    }
    // Whether image.show reads review items: while the connected CLIProxyPacer has them and its task tool does not read
    // them itself. A change of either registers the tool again.
    const models = Option.getOrUndefined(yield* Effect.serviceOption(PacerModels.Service))
    const reads = (memory: { readonly reviewItems: boolean; readonly itemRead: boolean } | undefined) =>
      memory?.reviewItems === true && memory.itemRead !== true
    const offers = { review: models ? reads((yield* models.get())?.pacer?.memory) : false }
    if (models)
      yield* models.changes().pipe(
        Stream.runForEach((catalog) => {
          const review = reads(catalog?.pacer?.memory)
          if (review === offers.review) return Effect.void
          offers.review = review
          return ctx.tool.reload()
        }),
        Effect.forkScoped({ startImmediately: true }),
      )

    /** A review item's picture or comparison, whole, from the chat's store or else CLIProxyPacer, by its hash. */
    const reviewItem = Effect.fnUntraced(function* (
      chat: { readonly db: Database.Interface["db"]; readonly model: ImageFit.Model },
      sessionID: SessionSchema.ID,
      input: { readonly task: string; readonly item?: number; readonly compare?: boolean },
    ) {
      if (input.item === undefined)
        return yield* failure("A review item needs its place too: image.show({ task, item }).")
      const calls = review.calls
      const session = review.sessions
        ? yield* review.sessions.get(sessionID).pipe(Effect.orElseSucceed(() => undefined))
        : undefined
      const project = session && review.projects ? yield* review.projects.session(session) : undefined
      if (project !== undefined && project.project === undefined)
        return yield* failure(`Review items are on CLIProxyPacer's task board. ${project.why}`)
      if (!calls || !session || project?.project === undefined)
        return yield* failure("Review items are on CLIProxyPacer, and this chat has no project there.")
      const found = yield* calls
        .reviewItem({
          sessionID,
          parentID: session.parentID,
          identity: project.project,
          project: project.headers,
          task: input.task,
          item: input.item,
        })
        .pipe(Effect.mapError((error) => failure(error.message)))
      const named = `Item ${found.n} of task ${found.task}`
      if (found.kind === "decision") return yield* failure(`${named} is a decision: it has no picture.`)
      if (found.kind === "text")
        return yield* failure(`${named} is a text of ${found.file?.lines ?? 0} lines: mark it by its lines.`)
      if (input.compare === true && !found.compare) return yield* failure(`${named} has no comparison.`)
      const file = input.compare === true ? found.compare : found.file
      if (!file) return yield* failure(`${named} has no picture.`)
      // A picture item's own file is always a picture: only its comparison may be a text.
      if (file.mime.startsWith("text/"))
        return yield* failure(
          `${named}: its comparison is a text of ${file.lines ?? 0} lines; mark it by its lines, with compare: true.`,
        )
      if (file.clip && review.clips) {
        const seen = yield* review.clips.see(file.sha256).pipe(Effect.mapError((error) => failure(error.message)))
        const which = input.compare === true ? `item ${found.n}'s comparison` : `item ${found.n}`
        const name = input.compare === true ? (found.compare_name ?? "comparison") : found.name
        const what = `${file.clip.kind === "video" ? "a video" : "a sound file"} of ${PacerClips.time(file.clip.ms)}`
        return {
          content: [
            {
              type: "text" as const,
              text: `Task ${found.task}'s round ${found.round}, ${which}, ${name}: ${what}. ${seen.marks} ${seen.transcript}`,
            },
            ...seen.pictures.map((one) => ({
              type: "file" as const,
              uri: `data:${one.mime};base64,${Buffer.from(one.bytes).toString("base64")}`,
              mime: one.mime,
              name: `task ${found.task} ${which}, ${name}. ${one.name}`,
            })),
          ],
        }
      }
      if (file.mime === "image/svg+xml")
        return yield* failure(`${named} is an SVG drawing, which image.show cannot show.`)
      const held = yield* SessionBlob.read(chat.db, file.sha256)
      const bytes =
        held && held !== MediaArchive.AWAY
          ? { bytes: held.data, mime: held.mime }
          : yield* calls
              .download(file.sha256)
              .pipe(
                Effect.mapError((error) =>
                  failure(
                    error._tag === "PacerHttp.NotFound"
                      ? `Item ${found.n}'s picture is no longer kept by CLIProxyPacer.`
                      : error.message,
                  ),
                ),
              )
      const name = input.compare === true ? (found.compare_name ?? "comparison") : found.name
      const which = input.compare === true ? `item ${found.n}'s comparison` : `item ${found.n}`
      const read = chat.model.zoom?.ruler
        ? "zoom into it by the number on its line and read them off the ruler."
        : "zoom into it by the number on its line; each zoom says which of these pixels it shows."
      return {
        content: [
          {
            type: "text" as const,
            text: `Task ${found.task}'s round ${found.round}, ${which}, ${name}: ${file.width}×${file.height}. Marks take these pixels: ${read}`,
          },
          {
            type: "file" as const,
            uri: `data:${bytes.mime};base64,${Buffer.from(bytes.bytes).toString("base64")}`,
            mime: bytes.mime,
            name: `task ${found.task} ${which}, ${name}`,
          },
        ],
      }
    })

    yield* ctx.tool
      .transform((editor) => {
        editor.namespace({
          name: GROUP,
          description: "See this chat's images again and zoom into them, or make new ones.",
        })
        if (!ImageBank.setting(loaded.entries)) return
        const review = offers.review
        editor.add({
          name: "show",
          description: review ? REVIEW_DESCRIPTION : DESCRIPTION,
          input: review ? ReviewInput : Input,
          options: { namespace: GROUP },
          execute: (input, context) =>
            Effect.gen(function* () {
              const chat = yield* ImageBank.Current
              if (!chat) return yield* failure(NOT_HERE)
              const named: typeof ReviewInput.Type = input
              if (review && named.task !== undefined) {
                if (named.id !== undefined) return yield* failure(ONE_PICTURE)
                if (named.zoom !== undefined) return yield* failure(ITEM_ZOOM)
                return yield* reviewItem(chat, context.sessionID, { ...named, task: named.task })
              }
              if (review && (named.item !== undefined || named.compare === true)) return yield* failure(NO_TASK)
              if (input.id === undefined && input.zoom !== undefined) return yield* failure(NO_IMAGE)
              if (input.id === undefined) {
                const images = yield* ImageBank.list(chat.db, chat.sessionID)
                return {
                  content:
                    images.length === 0
                      ? "This chat has no images yet."
                      : images
                          .map(
                            (image) =>
                              `Image ${image.number}: ${image.name}, ${image.width}×${image.height}, shown at ${image.shown_width}×${image.shown_height}${image.hash === "" ? ` (removed: ${PictureRemoved.reason})` : ""}`,
                          )
                          .join("\n"),
                }
              }
              const found = yield* ImageBank.get(chat.db, chat.sessionID, input.id)
              if (!found) return yield* failure(`This chat has no image ${input.id}.`)
              if (found.original === MediaArchive.AWAY)
                return yield* failure(
                  `Image ${input.id} is kept, but the disk it lies on doesn't answer now. Try again later.`,
                )
              if (!found.original) return { content: `${PictureRemoved.shown(`Image ${input.id}`)}.` }
              const zoom = input.zoom
              if (!zoom)
                return {
                  content: [
                    {
                      type: "text" as const,
                      text: `Image ${input.id}, whole: ${found.image.width}×${found.image.height}, ${ImageFit.shownAs(found.image.width, found.image.height, chat.model)}.`,
                    },
                    {
                      type: "file" as const,
                      uri: `data:${found.original.mime};base64,${found.original.data.toString("base64")}`,
                      mime: found.original.mime,
                      name: found.image.name,
                    },
                  ],
                }
              const settings = chat.model.zoom
              if (settings) {
                const zoomed = ZOOMED.exec(found.image.name)
                const before = ZOOMED_BEFORE.exec(found.image.name)
                if (zoomed)
                  return yield* failure(
                    `Image ${input.id} is a zoom and is not zoomed again; zoom into image ${zoomed[1]} instead: this zoom shows its x ${zoomed[2]}–${zoomed[3]}, y ${zoomed[4]}–${zoomed[5]}.`,
                  )
                if (before)
                  return yield* failure(
                    `Image ${input.id} is a zoom and is not zoomed again; zoom into image ${before[1]} instead.`,
                  )
                const cut = yield* ImageFit.zoom(found.original.data, zoom, chat.model, settings)
                if (typeof cut === "string") return yield* failure(cut)
                const o = cut.original
                const x = `${o.left}–${o.left + o.width - 1}`
                const y = `${o.top}–${o.top + o.height - 1}`
                const size = `${cut.size.width}×${cut.size.height}`
                return {
                  content: [
                    {
                      type: "text" as const,
                      text: `Region ${o.width}×${o.height} of image ${input.id} (x=${zoom.x} y=${zoom.y} ${zoom.width}×${zoom.height} as shown): x ${x} and y ${y} of the original's pixels, ${cut.factor > 1 ? `enlarged ${cut.factor}× to ${size}` : `shown at its own resolution, ${size}`}.${settings.ruler ? ` ${ImageRuler.note(cut.margin, chat.model.grid.cell)}` : ""}`,
                    },
                    {
                      type: "file" as const,
                      uri: `data:image/png;base64,${Buffer.from(cut.bytes).toString("base64")}`,
                      mime: "image/png",
                      name: `zoom of image ${input.id}, x ${x} y ${y}`,
                    },
                  ],
                }
              }
              const cut = yield* ImageFit.crop(found.original.data, zoom, chat.model)
              if (typeof cut === "string") return yield* failure(cut)
              const size = `${cut.original.width}×${cut.original.height}`
              return {
                content: [
                  {
                    type: "text" as const,
                    text: `Region ${size} of image ${input.id} (x=${zoom.x} y=${zoom.y} ${zoom.width}×${zoom.height} as shown), ${ImageFit.shownAs(cut.original.width, cut.original.height, chat.model)}.`,
                  },
                  {
                    type: "file" as const,
                    uri: `data:image/png;base64,${Buffer.from(cut.bytes).toString("base64")}`,
                    mime: "image/png",
                    name: `region ${size} of image ${input.id}`,
                  },
                ],
              }
            }),
        })
      })
      .pipe(Effect.orDie)
  }),
}
