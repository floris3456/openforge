export * as ConfigMedia from "./media.js"

import { Schema } from "effect"
import { AbsolutePath, optional, PositiveInt } from "../schema.js"

export class Image extends Schema.Class<Image>("Config.Media.Image")({
  auto_resize: Schema.Boolean.pipe(optional),
  max_width: PositiveInt.pipe(optional),
  max_height: PositiveInt.pipe(optional),
  max_base64_bytes: PositiveInt.pipe(optional),
  optimize: Schema.Boolean.pipe(optional).annotate({
    description:
      "Fit images to the model, keep the originals, and let the model zoom and recall them, for models that have image limits on record (default: false)",
  }),
}) {}

export class Info extends Schema.Class<Info>("Config.Media")({
  image: Image.pipe(optional),
  subagent_picture_days: PositiveInt.pipe(optional).annotate({
    description:
      "How many days after its last change a subagent's chat keeps its pictures, a whole number from 1 (default: 30). Other chats, and a subagent's in which a person wrote, keep theirs for 30 days. Read from global config only, and in force at once: a lower number removes the pictures of the chats past it, and they don't come back",
  }),
  archive_folder: AbsolutePath.pipe(optional).annotate({
    description:
      "A second folder, on a disk with more room, where openforge also looks for a chat's picture that isn't beside its database (default: none). It has the layout of the `media` folder there. openforge only reads it, in processes of its own, and puts what it read back beside the database; moving files there, and removing those no chat has any more, is up to whoever keeps that disk. While the disk is away its pictures are said to be out of reach, and open again once it is back. Read from global config only, and in force at once",
  }),
}) {}
