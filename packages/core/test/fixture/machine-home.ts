import fs from "node:fs/promises"
import { Effect } from "effect"
import { Machines } from "@opencode/core/machine/machines"
import { AbsolutePath } from "@opencode/core/schema"
import { Document, Info } from "@opencode/schema/config"
import { ConfigMachines } from "@opencode/schema/config/machines"
import { makeWorker } from "./machine-worker"
import { tmpdirScoped } from "./tmpdir"

/** A connected machine of the service, its files in memory. */
export const connected = (name: string) =>
  Effect.gen(function* () {
    const machines = yield* Machines.Service
    const id = yield* machines.add(name)
    const worker = yield* makeWorker({ connect: (connection) => machines.connect(id, connection) }, undefined, {
      os: "linux",
      home: "/home/worker",
      shell: "bash",
    })
    yield* worker.restore
    return { id, worker, files: (yield* machines.get(id)).files }
  })

export const git = (cwd: string, ...args: string[]) => {
  const run = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd })
  if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr.toString()}`)
  return run.stdout.toString().trim()
}

/**
 * A home as a service has one: a sparse, blobless clone of the repository of `devbox:/root/app`, with only `AGENTS.md`
 * and `.opencode/` checked out. `push` commits files to the remote. `remote` says how the remote answers a request
 * after the next one (the fetch of the branch), which is the checkout's download of the files' contents.
 */
export const sparseHome = Effect.gen(function* () {
  const tmp = yield* tmpdirScoped()
  const origin = `${tmp.path}/origin.git`
  const writer = `${tmp.path}/writer`
  const home = AbsolutePath.make(`${tmp.path}/home`)
  const push = (files: Record<string, string>) =>
    Effect.promise(async () => {
      for (const [file, content] of Object.entries(files)) await Bun.write(`${writer}/${file}`, content)
      git(writer, "add", "-A")
      git(writer, "commit", "-qm", "change")
      git(writer, "push", "-q", "origin", "HEAD:main")
    })
  git(tmp.path, "init", "-q", "--bare", "-b", "main", origin)
  git(origin, "config", "uploadpack.allowFilter", "true")
  git(origin, "config", "uploadpack.allowAnySHA1InWant", "true")
  git(tmp.path, "clone", "-q", origin, writer)
  yield* push({
    "AGENTS.md": "# first\n",
    ".opencode/agent/lead.md": "first\n",
    "main.ts": "code\n",
    "src/main.ts": "first\n",
  })
  git(tmp.path, "clone", "-q", "--filter=blob:none", "--no-checkout", "-b", "main", `file://${origin}`, home)
  git(home, "sparse-checkout", "set", "--no-cone", "/AGENTS.md", "/.opencode/")
  git(home, "checkout", "-q")
  yield* Effect.promise(() =>
    Bun.write(
      `${tmp.path}/upload-pack`,
      `#!/bin/sh
cd '${tmp.path}'
echo >> requests
if [ -e held ]; then
  touch waiting
  while [ -e held ]; do sleep 0.02; done
fi
if [ -e answer ]; then
  if [ -e asked ]; then
    touch downloading
    . ./answer
  fi
  touch asked
fi
exec git-upload-pack "$@"
`,
    ),
  )
  yield* Effect.promise(() => fs.chmod(`${tmp.path}/upload-pack`, 0o755))
  git(home, "config", "remote.origin.uploadpack", `${tmp.path}/upload-pack`)
  const remote = (answer: "ends" | "hangs" | "serves") =>
    Effect.promise(async () => {
      for (const file of ["answer", "asked", "downloading"]) await fs.rm(`${tmp.path}/${file}`, { force: true })
      if (answer !== "serves")
        await Bun.write(`${tmp.path}/answer`, answer === "hangs" ? "exec sleep 300\n" : "exit 1\n")
    })
  const exists = (file: string) => Effect.promise(() => Bun.file(`${tmp.path}/${file}`).exists())
  return {
    /** How often the home asked its remote: once for a fetch, and once more for a checkout's files. */
    requests: Effect.promise(async () =>
      (await Bun.file(`${tmp.path}/requests`).exists()) ? (await Bun.file(`${tmp.path}/requests`).text()).length : 0,
    ),
    /** Lets the remote answer nothing until `release`; `waiting` tells that the home asks. */
    hold: Effect.promise(() => Bun.write(`${tmp.path}/held`, "")).pipe(Effect.asVoid),
    release: Effect.promise(() => fs.rm(`${tmp.path}/held`, { force: true })),
    waiting: exists("waiting"),
    home,
    origin,
    push,
    remote,
    downloading: `${tmp.path}/downloading`,
    file: (name: string) =>
      Effect.promise(async () =>
        (await Bun.file(`${home}/${name}`).exists()) ? Bun.file(`${home}/${name}`).text() : undefined,
      ),
    entries: [
      new Document({
        type: "document",
        info: new Info({ machines: new ConfigMachines.Info({ homes: { [home]: "devbox:/root/app" } }) }),
      }),
    ],
  }
})
