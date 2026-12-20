export * as SessionPlace from "./session-place.js"

import { Schema } from "effect"
import { AbsolutePath, optional } from "./schema.js"

// openforge (workspace spec `docs/specs/enter-remote-folder.md`): every chat has a home, its Location, for life; an
// agent enters a folder on a machine, and every tool works there until it leaves. Only `session.place.updated`
// changes where a chat is.

/** The project a place's folder is, as openforge names it to CLIProxyPacer: its identity, its name and its remote. */
export const Project = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  remote: Schema.String.pipe(optional),
}).annotate({ identifier: "Session.Place.Project" })
export type Project = typeof Project.Type

/** A folder on a machine that a chat has entered. */
export const Inside = Schema.Struct({
  /** The machine's name, as `openforge machine add` gave it. */
  machine: Schema.String,
  /** The folder's absolute path on that machine. */
  folder: AbsolutePath,
  /** The folder's project, when it is one. */
  project: Project.pipe(optional),
}).annotate({ identifier: "Session.Place.Inside" })
export type Inside = typeof Inside.Type
