import { writeFileSync } from "fs"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { beforeAll, describe, expect } from "bun:test"
import { Context, Effect, Fiber, Layer, SubscriptionRef } from "effect"
import { FetchHttpClient } from "effect/http"
import { PacerEndpoint } from "@opencode/core/pacer/endpoint"
import { PacerEnv } from "@opencode/core/pacer/env"
import { EnvFolders } from "@opencode/core/pacer/env-folders"
import { EnvKnown } from "@opencode/core/pacer/env-known"
import { EnvThread } from "@opencode/core/pacer/env-thread"
import { PacerHttp } from "@opencode/core/pacer/http"
import { PacerModels } from "@opencode/core/pacer/models"
import { Global } from "@opencode/util/global"
import { withEnv } from "../fixture/env"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

// What openforge hands CLIProxyPacer of a chat's .env files (workspace spec `docs/specs/env-redaction.md`, sections 2
// and 3): which files, which values, the set and its digest, and the set kept current.

const it = testEffect(Layer.empty)

// As a service makes it, before it has a repository to keep a list of.
beforeAll(() => fs.mkdir(Global.Path.state, { recursive: true }))

/** PacerEnv with no CPP set up: its sets need none. */
const start = Effect.gen(function* () {
  const endpoints = yield* SubscriptionRef.make<PacerEndpoint.Endpoint | undefined>(undefined)
  const catalogs = yield* SubscriptionRef.make<PacerModels.Catalog | undefined>(undefined)
  const endpointLayer = Layer.succeed(
    PacerEndpoint.Service,
    PacerEndpoint.Service.of({
      get: () => SubscriptionRef.get(endpoints),
      changes: () => SubscriptionRef.changes(endpoints),
    }),
  )
  const context = yield* Layer.build(
    Layer.fresh(PacerEnv.layer).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.fresh(PacerHttp.layer).pipe(Layer.provide(FetchHttpClient.layer), Layer.provide(endpointLayer)),
          endpointLayer,
          Layer.succeed(
            PacerModels.Service,
            PacerModels.Service.of({
              get: () => SubscriptionRef.get(catalogs),
              changes: () => SubscriptionRef.changes(catalogs),
              refresh: () => Effect.void,
            }),
          ),
        ),
      ),
    ),
  )
  return Context.get(context, PacerEnv.Service)
})

/** Writes `files` (path → text) under `root`, making their folders. */
const write = (root: string, files: Readonly<Record<string, string>>) =>
  Effect.promise(() =>
    Promise.all(
      Object.entries(files).map(async ([name, text]) => {
        await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true })
        await fs.writeFile(path.join(root, name), text)
      }),
    ),
  )

describe("PacerEnv.valueFile", () => {
  it.effect("takes .env and .env.<anything>, but not an example, a sample or a template", () =>
    Effect.sync(() => {
      for (const name of [".env", ".env.local", ".env.production", ".env.development.local", ".env.test"])
        expect([name, PacerEnv.valueFile(name)]).toEqual([name, true])
      for (const name of [
        ".env.example",
        ".env.local.sample",
        ".env.template",
        ".env.production.example",
        ".envrc",
        "env",
        "app.env",
        ".env.",
        ".environment",
      ])
        expect([name, PacerEnv.valueFile(name)]).toEqual([name, false])
    }),
  )
})

describe("PacerEnv.values", () => {
  it.effect("takes each assignment's value as a dotenv reader does, plain or after export", () =>
    Effect.sync(() => {
      expect(
        PacerEnv.values(
          [
            "BUILD_REF=0123456789abcdef0123456789abcdef01234567",
            "export EXPORTED=exported-0123456789",
            "  SPACED = spaced-value-0123",
            "YAML: yaml-style-0123456789",
            "",
            "# COMMENTED=commented-0123456789",
            "   # INDENTED_COMMENT=indented-0123456789",
            "EMPTY=",
            "not an assignment at all, but long words like configuration",
          ].join("\n"),
        ),
      ).toEqual([
        "0123456789abcdef0123456789abcdef01234567",
        "exported-0123456789",
        "spaced-value-0123",
        "yaml-style-0123456789",
      ])
    }),
  )

  it.effect("unquotes quoted values, and takes a quoted value over several lines whole", () =>
    Effect.sync(() => {
      expect(
        PacerEnv.values(
          [
            "SINGLE='single-0123456789'",
            'DOUBLE="double-0123456789"',
            "BACKTICK=`backtick-0123456789`",
            'HASHED="quoted#hash-0123456" # a comment',
            // The header in two parts, so the secret scan's private-key rule doesn't take this made-up key for one.
            'PEM="-----BEGIN PRIVATE' + " KEY-----",
            "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC",
            "abcdefghijklmnopqrstuvwxyz012345",
            '-----END PRIVATE KEY-----"',
            'ESCAPED="-----BEGIN X-----\\nline-one-0123456789\\nline-two-0123456789\\n-----END X-----"',
            "LITERAL='kept\\nas-written-0123'",
            'OPEN="unclosed-0123456789',
          ].join("\n"),
        ),
      ).toEqual([
        "single-0123456789",
        "double-0123456789",
        "backtick-0123456789",
        "quoted#hash-0123456",
        "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC",
        "abcdefghijklmnopqrstuvwxyz012345",
        "line-one-0123456789",
        "line-two-0123456789",
        // A single-quoted value is literal: its backslash and n stay.
        "kept\\nas-written-0123",
        "unclosed-0123456789",
      ])
    }),
  )

  it.effect("ends a plain value at a comment, also as readers that end it at any # do", () =>
    Effect.sync(() => {
      expect(
        PacerEnv.values(
          [
            "COMMENTED=plain-0123456789 # with longwordsinside",
            "INSIDE=hash#inside0123456",
            "BOTH=0123456789abcdef#tail",
          ].join("\n"),
        ),
      ).toEqual(["plain-0123456789", "hash#inside0123456", "0123456789abcdef", "0123456789abcdef#tail"])
    }),
  )

  it.effect("cuts a value as layer 1 does: each token, each line, 12 bytes or more", () =>
    Effect.sync(() => {
      expect(
        PacerEnv.values(
          [
            "TWELVE=abcdefghijkl",
            "ELEVEN=abcdefghijk",
            // 'é' is two bytes: six of them are twelve, five and a digit eleven.
            "WIDE=éééééé",
            "NARROW=ééééé1",
            'AUTH="Bearer tok-0123456789abcdef"',
            'COOKIE="sid=cookie-0123456789; theme=dark"',
            'WORDS="a sentence of short words only"',
            "LIST=first-0123456789,second-0123456789",
            "CRLF=crlf-value-0123456\r",
            "NEXT=after-crlf-0123456",
          ].join("\n"),
        ),
      ).toEqual([
        "abcdefghijkl",
        "éééééé",
        "tok-0123456789abcdef",
        "cookie-0123456789",
        // Commas cut only a value that has spaces or semicolons, as layer 1 cuts one.
        "first-0123456789,second-0123456789",
        "crlf-value-0123456",
        "after-crlf-0123456",
      ])
    }),
  )

  it.effect("leaves out paths, plain URLs and password hashes, and takes a URL's password", () =>
    Effect.sync(() => {
      expect(
        PacerEnv.values(
          [
            "DIR=/var/lib/application/data",
            "REL=./relative/path/to/data",
            "HOME_DIR=~/some/long/folder",
            "SITE=https://example.com/a/long/path",
            "DATABASE_URL=postgres://user:db-password-0123@db.internal:5432/app",
            "SHORT_PASSWORD=postgres://user:short@db.internal:5432/app",
            "HASH=$2b$12$abcdefghijklmnopqrstuv",
          ].join("\n"),
        ),
      ).toEqual(["db-password-0123"])
    }),
  )
})

describe("PacerEnv's set and digest", () => {
  it.effect("sorts the values by their UTF-8 bytes, once each", () =>
    Effect.sync(() => {
      // U+FF5E is EF BD 9E in UTF-8 and U+1F600 is F0 9F 98 80, the other way round in UTF-16 (FF5E, D83D DE00).
      const wide = "\u{FF5E}-0123456789"
      const emoji = "\u{1F600}-0123456789"
      expect(PacerEnv.sorted([emoji, "b-0123456789ab", wide, "a-0123456789ab", "b-0123456789ab"])).toEqual([
        "a-0123456789ab",
        "b-0123456789ab",
        wide,
        emoji,
      ])
    }),
  )

  it.effect("is an HMAC-SHA-256 keyed with the client key over the values joined by NUL, in lower-case hex", () =>
    Effect.sync(() => {
      // printf '0123456789abcdef\0abcdefghijkl' | openssl dgst -sha256 -hmac client-key-test
      expect(PacerEnv.digest("client-key-test", ["0123456789abcdef", "abcdefghijkl"])).toBe(
        "3a231e74ae2c1ac8466ccc690db19c45e4017601230bc9cf3a6956ec13870871",
      )
      expect(PacerEnv.digest("client-key-test", ["only-one-value-x"])).toBe(
        "f5d20953e6828d7a4e44e79e9a889f6e6604987f194cecf38d3cd37358055bb5",
      )
    }),
  )
})

describe("PacerEnv's sets", () => {
  it.live("reads every .env file of a repository, nested repositories included, but not node_modules or .git", () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped()).path
      const outside = (yield* tmpdirScoped()).path
      yield* write(outside, { ".env": "OUTSIDE=outside-0123456789\n", "dir/.env": "LINKED=linked-dir-0123456\n" })
      yield* write(root, {
        ".env": "ROOT=root-value-0123456\n",
        ".env.local": "LOCAL=local-value-012345\n",
        ".env.production": "PRODUCTION=production-0123456\n",
        ".env.example": "EXAMPLE=example-0123456789\n",
        ".env.local.sample": "SAMPLE=sample-0123456789\n",
        ".env.template": "TEMPLATE=template-0123456789\n",
        "nested/.git/HEAD": "ref: refs/heads/main\n",
        "nested/.env": "NESTED=nested-value-01234\n",
        "deep/er/still/.env.development": "DEEP=deep-value-0123456\n",
        "node_modules/package/.env": "MODULE=module-value-01234\n",
        "nested/node_modules/package/.env": "NESTED_MODULE=nested-module-0123\n",
        ".git/.env": "GIT=git-folder-0123456\n",
        "README.md": "ROOT_DOC=not-a-dotenv-file-0123\n",
      })
      yield* Effect.promise(async () => {
        await fs.symlink(path.join(outside, ".env"), path.join(root, ".env.linked"))
        await fs.symlink(path.join(outside, "dir"), path.join(root, "linked-dir"))
        await fs.symlink(path.join(root, "nested", ".env"), path.join(root, ".env.inside"))
      })
      const env = yield* start
      expect(yield* env.current({ root, deep: true })).toEqual([
        "deep-value-0123456",
        "local-value-012345",
        "nested-value-01234",
        "production-0123456",
        "root-value-0123456",
      ])
    }),
  )

  it.live("reads only the .env files right in the folder of a chat in no project", () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped()).path
      yield* write(root, { ".env": "OWN=own-value-0123456\n", "child/.env": "CHILD=child-value-012345\n" })
      const env = yield* start
      expect(yield* env.current({ root, deep: false })).toEqual(["own-value-0123456"])
    }),
  )

  it.live("reads none in the home folder or a folder that holds it", () =>
    Effect.gen(function* () {
      const home = (yield* tmpdirScoped()).path
      yield* write(home, { ".env": "HOME_VALUE=home-value-0123456\n", "project/.env": "IN=project-value-01234\n" })
      const env = yield* start
      yield* withEnv({ OPENCODE_TEST_HOME: home }, () =>
        Effect.gen(function* () {
          expect(yield* env.current({ root: home, deep: false })).toEqual([])
          expect(yield* env.current({ root: home, deep: true })).toEqual([])
          expect(yield* env.current({ root: path.dirname(home), deep: true })).toEqual([])
          expect(yield* env.current({ root: "/", deep: true })).toEqual([])
          expect(yield* env.current({ root: "/", deep: false })).toEqual([])
          // A repository inside the home folder is read as any.
          expect(yield* env.current({ root: path.join(home, "project"), deep: true })).toEqual(["project-value-01234"])
        }),
      )
    }),
  )

  it.live("keeps a set current: a value changed, a file made at the root or beside an example, a file removed", () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped()).path
      yield* write(root, { "README.md": "docs\n", "apps/web/.env.example": "EXAMPLE=example-0123456789\n" })
      const env = yield* start
      const place = { root, deep: true }
      expect(yield* env.current(place)).toEqual([])

      yield* write(root, { ".env": "FIRST=first-value-0123\n" })
      expect(yield* env.current(place)).toEqual(["first-value-0123"])

      yield* write(root, { ".env": "FIRST=changed-value-012345\n" })
      expect(yield* env.current(place)).toEqual(["changed-value-012345"])

      yield* write(root, { "apps/web/.env.local": "WEB=web-local-0123456\n" })
      expect(yield* env.current(place)).toEqual(["changed-value-012345", "web-local-0123456"])

      yield* Effect.promise(() => fs.rm(path.join(root, ".env")))
      expect(yield* env.current(place)).toEqual(["web-local-0123456"])
    }),
  )

  it.live("takes a .env file a tool call named, in a folder that held none, from the next look on", () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped()).path
      yield* write(root, { ".env": "ROOT=root-value-0123456\n" })
      const env = yield* start
      const place = { root, deep: true }
      expect(yield* env.current(place)).toEqual(["root-value-0123456"])

      // A tool writes it, named absolutely or from the chat's folder, as write tools and shell commands name files.
      yield* write(root, {
        "packages/fresh/.env": "FRESH=fresh-value-0123456\n",
        "services/other/.env.local": "OTHER=other-value-0123456\n",
      })
      yield* env.named(place, { filePath: path.join(root, "packages/fresh/.env") }, root)
      yield* env.named(place, { command: "printf 'OTHER=…' > services/other/.env.local && cat it" }, root)
      expect(yield* env.current(place)).toEqual(["fresh-value-0123456", "other-value-0123456", "root-value-0123456"])
    }),
  )
})

describe("many chats of one project at once", () => {
  // Each took its turn at the look, and the next one's began a turn of the event loop later: on a busy service 200 chats'
  // requests left one by one, each a whole turn after the last (workspace task 7vj4w2mryg37).
  it.live("get the set together: the looks of 200 chats don't take a turn of the event loop each", () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped()).path
      yield* write(root, { ".env": "ROOT=root-value-0123456\n" })
      const env = yield* start
      const place = { root, deep: true }
      yield* env.current(place)

      let turns = 0
      let waiting = true
      const turn = () => {
        turns++
        if (waiting) setImmediate(turn)
      }
      setImmediate(turn)
      const sets = yield* Effect.forEach(Array.from({ length: 200 }), () => env.current(place), {
        concurrency: "unbounded",
      }).pipe(Effect.ensuring(Effect.sync(() => (waiting = false))))
      expect(sets.every((set) => set.length === 1 && set[0] === "root-value-0123456")).toBe(true)
      // 199 when each took its turn.
      expect(turns).toBeLessThanOrEqual(3)
    }),
  )

  it.live("never get a look that began before they asked", () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped()).path
      yield* write(root, { ".env": "ROOT=root-value-0123456\n", "apps/web/.env": "WEB=web-value-0123456\n" })
      const env = yield* start
      const place = { root, deep: true }
      yield* env.current(place)

      // The look has stat'ed both files and now reads the changed one, when the other changes too.
      writeFileSync(path.join(root, ".env"), "ROOT=second-value-0123456\n")
      const early = yield* env.current(place).pipe(Effect.forkChild({ startImmediately: true }))
      yield* Effect.promise(async () => {
        for (let i = 0; i < 5; i++) await Promise.resolve()
      })
      writeFileSync(path.join(root, "apps/web/.env"), "WEB=later-web-value-0123456\n")
      const late = yield* Effect.all([env.current(place), env.current(place)], { concurrency: "unbounded" })
      const now = ["later-web-value-0123456", "second-value-0123456"]
      expect(late).toEqual([now, now])
      yield* Fiber.join(early)
    }),
  )
})

/** A disk that notes what is marked. */
const marking = (marked: (folder: string) => void): EnvFolders.Disk => ({
  ...EnvFolders.held,
  mark: (file) => {
    marked(file)
    return EnvFolders.held.mark(file)
  },
})

describe("the walk through a repository", () => {
  it.live("marks only the folders it will look at again, so it reads no more of the disk than it must", () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped()).path
      yield* write(root, {
        ".env": "KEY=abcdefghijklmnop\n",
        "nested/.git/HEAD": "ref: refs/heads/main\n",
        "examples/.env.example": "KEY=\n",
        ...Object.fromEntries(Array.from({ length: 200 }, (_, index) => [`src/${index}/deep/file.ts`, ""])),
      })
      const marked: string[] = []
      const found = yield* Effect.promise(() =>
        EnvFolders.walk(
          marking((file) => marked.push(file)),
          root,
        ),
      )
      const names = ["", "examples", "nested"].map((name) => path.join(root, name))
      expect(marked.toSorted()).toEqual([...names, path.join(root, ".env")].toSorted())
      expect(found.folders.map(([folder]) => folder).toSorted()).toEqual(names)
      expect(found.files.map((file) => file.file)).toEqual([path.join(root, ".env")])
    }),
  )

  it.live("misses no .env file made in a folder while that folder is read", () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped()).path
      yield* write(root, { "app/.env": "KEY=abcdefghijklmnop\n" })
      const app = path.join(root, "app")
      // Made just before the folder's time is taken: no later look would see that time change.
      const disk = marking((folder) => {
        if (folder === app) writeFileSync(path.join(app, ".env.local"), "OTHER=abcdefghijklmnop\n")
      })
      const found = yield* Effect.promise(() => EnvFolders.walk(disk, root))
      expect(found.files.map((file) => file.file).toSorted()).toEqual([
        path.join(app, ".env"),
        path.join(app, ".env.local"),
      ])
    }),
  )

  it.effect("knows the mounts that answer over a network, and leaves a disk of this computer alone", () =>
    Effect.sync(() => {
      expect(
        EnvFolders.distantIn(
          [
            "29 1 0:26 /@ / rw,noatime shared:1 - btrfs /dev/nvme0n1p2 rw,ssd",
            "1241 1159 0:141 / /work/run/hard\\040disk rw,nosuid master:535 - fuse.sshfs me@host:/srv rw,allow_other",
            "77 29 0:55 / /mnt/share rw shared:9 - nfs4 host:/share rw",
            "78 29 8:1 / /mnt/second rw - ext4 /dev/sda1 rw",
            "79 29 0:56 / /tmp rw - tmpfs tmpfs rw",
          ].join("\n"),
        ),
      ).toEqual(["/work/run/hard disk", "/mnt/share"])
      expect(
        EnvFolders.distantOut(
          [
            "/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)",
            "//me@host/share on /Volumes/my share (smbfs, nodev, nosuid, mounted by me)",
            "me@host:/srv on /Users/me/work/far (macfuse, nodev)",
          ].join("\n"),
        ),
      ).toEqual(["/Volumes/my share", "/Users/me/work/far"])
    }),
  )
})

/** The thread that looks for .env files, with the listing of some folders held until they are let go (env-gate.ts). */
const gated = Effect.acquireRelease(
  Effect.sync(() => {
    const url = EnvThread.entry.url
    const gate = new Int32Array(new SharedArrayBuffer(8))
    EnvThread.entry.url = new URL("../fixture/env-gate.ts", import.meta.url)
    EnvThread.entry.data = { gate, held: `${path.sep}held` }
    return {
      /** Resolves once a thread stands in such a folder. */
      reached: Effect.promise(async () => {
        while (Atomics.load(gate, 0) === 0) await Bun.sleep(1)
      }),
      open: Effect.sync(() => {
        Atomics.store(gate, 1, 1)
        Atomics.notify(gate, 1)
      }),
      url,
    }
  }),
  (gate) =>
    gate.open.pipe(
      Effect.andThen(
        Effect.sync(() => {
          EnvThread.entry.url = gate.url
          EnvThread.entry.data = undefined
        }),
      ),
    ),
)

/** Lets what goes on behind a request come to its end: `is` turns true. */
const until = (is: Effect.Effect<boolean>) =>
  Effect.gen(function* () {
    while (!(yield* is)) yield* Effect.promise(() => Bun.sleep(1))
  })

/** Has the kernel's list of mounts name each folder as one of `sshfs`. */
const mounted = (...folders: string[]) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const { file } = EnvFolders.mounts
      const list = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "mounts-")), "mountinfo")
      await fs.writeFile(
        list,
        folders.map((folder) => `41 1 0:141 / ${folder} rw - fuse.sshfs me@host:/srv rw\n`).join(""),
      )
      EnvFolders.mounts.file = list
      return file
    }),
    (file) => Effect.sync(() => void (EnvFolders.mounts.file = file)),
  )

const onLinux = process.platform === "linux" ? it.live : it.live.skip

describe("the first request after a start", () => {
  const place = (root: string) => ({ root, deep: true })

  it.live("holds nobody else's file call while a repository never seen before is walked", () =>
    Effect.gen(function* () {
      const gate = yield* gated
      const root = (yield* tmpdirScoped()).path
      yield* write(root, {
        ".env": "ROOT=root-value-0123456\n",
        ...Object.fromEntries(Array.from({ length: 64 }, (_, index) => [`held/${index}/file.ts`, ""])),
      })
      const env = yield* start
      const order: string[] = []
      const asked = yield* env.current(place(root)).pipe(
        Effect.tap(() => Effect.sync(() => order.push("the walk"))),
        Effect.forkChild({ startImmediately: true }),
      )
      yield* gate.reached
      yield* Effect.promise(() => fs.stat(import.meta.path))
      order.push("another folder's file")
      yield* gate.open
      expect(yield* Fiber.join(asked)).toEqual(["root-value-0123456"])
      expect(order).toEqual(["another folder's file", "the walk"])
    }).pipe(Effect.scoped),
  )

  it.live("waits only for the folders known from before, and gets what the walk behind it finds later", () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped()).path
      yield* write(root, {
        "app/.env": "APP=app-value-01234567\n",
        "held/README.md": "",
        "gone/.env": "G=gone-value-0123456\n",
      })
      expect(yield* (yield* start).current(place(root))).toEqual(["app-value-01234567", "gone-value-0123456"])
      const kept = () => fs.readFile(EnvKnown.file(), "utf8")
      yield* until(Effect.promise(async () => (await EnvKnown.of(root)) !== undefined))
      const text = yield* Effect.promise(kept)
      expect(text).toContain(path.join(root, "app"))
      expect(text).not.toContain("value-0")
      if (process.platform !== "win32")
        expect((yield* Effect.promise(() => fs.stat(EnvKnown.file()))).mode & 0o777).toBe(0o600)

      // While the service was down: a value changed, a file more in a known folder, one in a folder that held none.
      yield* write(root, {
        "app/.env": "APP=app-changed-012345\n",
        "app/.env.local": "LOCAL=local-value-012345\n",
        "held/.env": "NEW=new-value-01234567\n",
        "named/.env": "NAMED=named-value-012345\n",
      })
      yield* Effect.promise(() => fs.rm(path.join(root, "gone"), { recursive: true }))
      const gate = yield* gated
      const env = yield* start
      const known = ["app-changed-012345", "local-value-012345"]
      expect(yield* env.current(place(root))).toEqual(known)
      yield* gate.reached
      // The walk stands still, and a file a tool call names is there at the next request all the same.
      yield* env.named(place(root), { filePath: path.join(root, "named/.env") }, root)
      expect(yield* env.current(place(root))).toEqual([...known, "named-value-012345"])
      yield* gate.open
      yield* until(env.current(place(root)).pipe(Effect.map((set) => set.includes("new-value-01234567"))))
    }).pipe(Effect.scoped),
  )

  it.live("keeps the list for the repositories used last, however many there were", () =>
    Effect.gen(function* () {
      const base = (yield* tmpdirScoped()).path
      const root = (index: number) => path.join(base, String(index))
      const known = { folders: [base], holding: [] }
      yield* Effect.promise(async () => {
        for (let index = 0; index < EnvKnown.MOST; index++) await EnvKnown.keep(root(index), known)
        // The first is in use all the time.
        await EnvKnown.keep(root(EnvKnown.MOST), known, [root(0)])
        expect(await EnvKnown.of(root(0))).toEqual(known)
        expect(await EnvKnown.of(root(1))).toBeUndefined()
        expect(await EnvKnown.of(root(2))).toEqual(known)
        expect(await EnvKnown.of(root(EnvKnown.MOST))).toEqual(known)
      })
    }),
  )

  // Such a mount may never answer again: whoever waits for it then waits for good.
  onLinux(
    "waits for nothing behind a network mount that never answers, but for the chat whose tool call named a file there",
    () =>
      Effect.gen(function* () {
        const gate = yield* gated
        const [root, other] = [(yield* tmpdirScoped()).path, (yield* tmpdirScoped()).path]
        yield* write(root, { ".env": "ROOT=root-value-0123456\n", "run/held/deep/.env": "FAR=far-value-01234567\n" })
        yield* write(other, { ".env": "OTHER=other-value-012345\n" })
        yield* mounted(path.join(root, "run/held"))
        const env = yield* start
        expect(yield* env.current(place(root), "ses_reads")).toEqual(["root-value-0123456"])
        yield* gate.reached

        yield* env.named(place(root), { command: "cat run/held/deep/.env" }, root, "ses_reads")
        expect(yield* env.current(place(root), "ses_other")).toEqual(["root-value-0123456"])
        const waits = yield* env.current(place(root), "ses_reads").pipe(Effect.forkChild({ startImmediately: true }))
        expect(yield* env.current(place(root), "ses_other")).toEqual(["root-value-0123456"])
        expect(yield* env.current(place(other), "ses_elsewhere")).toEqual(["other-value-012345"])
        expect(waits.pollUnsafe()).toBeUndefined()
        // Its person stops it: that ends the wait, and the chat's next request waits again.
        yield* Fiber.interrupt(waits)
        const again = yield* env.current(place(root), "ses_reads").pipe(Effect.forkChild({ startImmediately: true }))
        yield* env.current(place(root), "ses_other")
        expect(again.pollUnsafe()).toBeUndefined()

        yield* gate.open
        expect(yield* Fiber.join(again)).toEqual(["far-value-01234567", "root-value-0123456"])
        expect(yield* env.current(place(root), "ses_other")).toEqual(["far-value-01234567", "root-value-0123456"])
      }).pipe(Effect.scoped),
  )

  onLinux("waits for the folder behind a network mount that held values before the start, and for no other there", () =>
    Effect.gen(function* () {
      const [root, plain] = [(yield* tmpdirScoped()).path, (yield* tmpdirScoped()).path]
      yield* write(root, { ".env": "ROOT=root-value-0123456\n", "run/held/deep/.env": "FAR=far-value-01234567\n" })
      yield* write(plain, {
        ".env": "PLAIN=plain-value-012345\n",
        "run/held/app/.env.example": "FAR=\n",
        "run/held/nested/.git/HEAD": "ref: refs/heads/main\n",
      })
      yield* mounted(path.join(root, "run/held"), path.join(plain, "run/held"))
      const both = ["far-value-01234567", "root-value-0123456"]
      yield* Effect.gen(function* () {
        const env = yield* start
        for (const [folder, behind] of [
          [root, "deep"],
          [plain, "nested"],
        ] as const) {
          yield* env.current(place(folder))
          // What the walk behind it finds is kept for the next start.
          const found = path.join(folder, "run/held", behind)
          yield* until(Effect.promise(async () => (await EnvKnown.of(folder))?.folders.includes(found) === true))
        }
      }).pipe(Effect.scoped)
      expect((yield* Effect.promise(() => EnvKnown.of(root)))!.holding.toSorted()).toEqual([
        root,
        path.join(root, "run/held/deep"),
      ])

      const gate = yield* gated
      const env = yield* start
      const first = yield* env.current(place(root), "ses_first").pipe(Effect.forkChild({ startImmediately: true }))
      yield* gate.reached
      expect(yield* env.current(place(plain), "ses_plain")).toEqual(["plain-value-012345"])
      const second = yield* env.current(place(root), "ses_second").pipe(Effect.forkChild({ startImmediately: true }))
      yield* env.current(place(plain), "ses_plain")
      expect([first.pollUnsafe(), second.pollUnsafe()]).toEqual([undefined, undefined])
      yield* gate.open
      expect([yield* Fiber.join(first), yield* Fiber.join(second)]).toEqual([both, both])
    }).pipe(Effect.scoped),
  )
})

describe("a known folder moved away, with a link left in its place", () => {
  const place = (root: string) => ({ root, deep: true })
  const move = (from: string, to: string, leads = to) =>
    Effect.promise(async () => {
      await fs.mkdir(path.dirname(to), { recursive: true })
      await fs.rename(from, to)
      await fs.symlink(leads, from)
    })
  const kept = (root: string) =>
    Effect.promise(async () =>
      (await EnvKnown.of(root))?.folders.map((folder) => path.relative(root, folder)).toSorted(),
    )

  /** What the service asks of the disk behind `links` or in `far`, whose disk may never answer. */
  const asking = (links: ReadonlyArray<string>, far: string) =>
    Effect.gen(function* () {
      const asked: string[] = []
      const behind = (name: string, file: string) =>
        file.startsWith(far + path.sep) ||
        links.some((link) => file.startsWith(link + path.sep) || (file === link && name !== "own" && name !== "link"))
      for (const disk of [EnvFolders.held, EnvFolders.pooled] as Array<Record<string, any>>) {
        const before = { ...disk }
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            for (const [name, ask] of Object.entries(before))
              disk[name] = (file: string) => {
                if (behind(name, file)) asked.push(`${name} ${file}`)
                return ask(file)
              }
          }),
          () => Effect.sync(() => Object.assign(disk, before)),
        )
      }
      return asked
    })

  onLinux("is forgotten while the service runs, and never asked for behind the link", () =>
    Effect.gen(function* () {
      const [root, far] = [(yield* tmpdirScoped()).path, path.join((yield* tmpdirScoped()).path, "disk")]
      yield* write(root, {
        ".env": "ROOT=root-value-0123456\n",
        "run/stays/app/.env": "STAYS=stays-value-012345\n",
        "run/above/deep/app/.env": "ABOVE=above-value-012345\n",
        "run/itself/.env": "ITSELF=itself-value-01234\n",
      })
      yield* mounted(far)
      const env = yield* start
      expect(yield* env.current(place(root))).toHaveLength(4)
      const [above, itself] = [path.join(root, "run/above"), path.join(root, "run/itself")]
      yield* move(above, path.join(far, "above"))
      yield* move(itself, path.join(far, "itself"))

      const asked = yield* asking([above, itself], far)
      const left = ["root-value-0123456", "stays-value-012345"]
      expect(yield* env.current(place(root))).toEqual(left)
      // Nor when a tool call names a file there.
      yield* env.named(place(root), { command: "cat run/above/deep/app/.env run/itself/.env" }, root, "ses_reads")
      expect(yield* env.current(place(root), "ses_reads")).toEqual(left)
      expect(asked).toEqual([])
      yield* until(Effect.map(kept(root), (folders) => folders?.length === 2))
      expect(yield* kept(root)).toEqual(["", "run/stays/app"])
    }).pipe(Effect.scoped),
  )

  it.live("is forgotten when it moved while the service was down", () =>
    Effect.gen(function* () {
      const [root, far] = [(yield* tmpdirScoped()).path, (yield* tmpdirScoped()).path]
      yield* write(root, {
        ".env": "ROOT=root-value-0123456\n",
        "above/held/deep/.env": "ABOVE=above-value-012345\n",
        "itself/held/.env": "ITSELF=itself-value-01234\n",
      })
      yield* Effect.gen(function* () {
        yield* (yield* start).current(place(root))
        yield* until(Effect.map(kept(root), (folders) => folders?.length === 3))
      }).pipe(Effect.scoped)
      yield* move(path.join(root, "above/held"), path.join(far, "above"))
      yield* move(path.join(root, "itself/held"), path.join(far, "itself"))

      yield* gated
      const env = yield* start
      expect(yield* env.current(place(root)).pipe(Effect.timeout("5 seconds"))).toEqual(["root-value-0123456"])
      yield* until(Effect.map(kept(root), (folders) => folders?.length === 1))
    }).pipe(Effect.scoped),
  )

  it.live("is known where it lies now when that is in the repository, and no value is lost", () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped()).path
      yield* write(root, {
        "run/app/.env": "APP=app-value-01234567\n",
        "run/other/deep/.env": "OTHER=other-value-012345\n",
        "plain/file.ts": "",
      })
      const both = ["app-value-01234567", "other-value-012345"]
      yield* Effect.gen(function* () {
        const env = yield* start
        expect(yield* env.current(place(root))).toEqual(both)
        yield* move(path.join(root, "run/app"), path.join(root, "kept/app"), "../kept/app")
        expect(yield* env.current(place(root))).toEqual(both)
        // What is made there later is seen, too.
        yield* write(root, { "kept/app/.env.local": "LATER=later-value-012345\n" })
        expect(yield* env.current(place(root))).toEqual(["app-value-01234567", "later-value-012345", both[1]!])
        yield* until(Effect.map(kept(root), (folders) => folders?.includes("kept/app") === true))
        expect(yield* kept(root)).not.toContain("run/app")
      }).pipe(Effect.scoped)

      yield* move(path.join(root, "run/other"), path.join(root, "kept/other"))
      const all = ["app-value-01234567", "later-value-012345", both[1]!]
      const env = yield* start
      expect(yield* env.current(place(root))).toEqual(all)
      // A tool call names a file by a link to a folder that held none.
      yield* Effect.promise(() => fs.symlink("plain", path.join(root, "alias")))
      yield* write(root, { "plain/.env": "PLAIN=plain-value-012345\n" })
      yield* env.named(place(root), { path: "alias/.env" }, root)
      expect(yield* env.current(place(root))).toEqual([...all, "plain-value-012345"])
    }).pipe(Effect.scoped),
  )
})
