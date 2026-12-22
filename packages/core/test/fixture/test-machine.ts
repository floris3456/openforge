import fs from "node:fs/promises"
import path from "node:path"
import { Effect } from "effect"

// A machine for tests: a container this test starts, reached by `docker exec`, as the spec's tests ask. It runs
// openforge's worker from this checkout (mounted read-only, with the Bun running the tests), which the service brings
// as a small script in place of a release binary. Without docker (or its image) the tests that need it are skipped.

/** Debian with git, curl and the rest of a build machine's tools, and no ripgrep: the box has none either. */
export const IMAGE = process.env.OPENFORGE_TEST_MACHINE_IMAGE ?? "buildpack-deps:bookworm-scm"

const checkout = path.resolve(import.meta.dir, "../../../..")
const entry = path.join(checkout, "packages/cli/src/index.ts")

export const available = await (async () => {
  if (process.platform !== "linux") return false
  const docker = Bun.spawnSync(["docker", "image", "inspect", IMAGE], { stdout: "ignore", stderr: "ignore" })
  return docker.exitCode === 0
})()

export interface TestMachine {
  readonly name: string
  /** The machine's command, as `openforge machine add --command` takes it. */
  readonly command: ReadonlyArray<string>
  /** Runs a shell script on the machine and gives its stdout; fails on a non-zero exit. */
  readonly sh: (script: string) => Promise<string>
  readonly stop: () => Promise<void>
}

/**
 * Mounts `directory` read-only at the same path in the container. When this test runs in a container whose folder is
 * a docker volume (the workspace's own), the daemon sees the volume, not this path: the volume's part is mounted then.
 */
const mount = async (directory: string) => {
  const mounts = (await fs.readFile("/proc/self/mountinfo", "utf8").catch(() => ""))
    .split("\n")
    .map((line) => line.split(" "))
    .filter((fields) => fields.length > 5 && directory.startsWith(fields[4]!))
    .toSorted((a, b) => b[4]!.length - a[4]!.length)
  const volume = mounts[0] && /^(?:\/@)?\/var\/lib\/docker\/volumes\/([^/]+)\/_data(\/.*)?$/.exec(mounts[0][3]!)
  if (!volume || !mounts[0]) return ["-v", `${directory}:${directory}:ro`]
  const subpath = path.join(volume[2] ?? "", path.relative(mounts[0][4]!, directory)).replace(/^\//, "")
  return ["--mount", `type=volume,src=${volume[1]},dst=${directory},volume-subpath=${subpath},readonly`]
}

export const start = async (): Promise<TestMachine> => {
  const name = `openforge-test-${crypto.randomUUID().slice(0, 8)}`
  const run = Bun.spawnSync(
    [
      "docker",
      "run",
      "-d",
      "--rm",
      "--name",
      name,
      "--hostname",
      name,
      ...(await mount(checkout)),
      ...(await mount(path.dirname(process.execPath))),
      IMAGE,
      "sleep",
      "infinity",
    ],
    { stdout: "pipe", stderr: "pipe" },
  )
  if (run.exitCode !== 0) throw new Error(`docker run failed: ${run.stderr.toString()}`)
  const sh = async (script: string) => {
    const child = Bun.spawn(["docker", "exec", "-i", name, "sh", "-c", script], { stdout: "pipe", stderr: "pipe" })
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    if (code !== 0) throw new Error(`on ${name}: ${script}\n${stderr}`)
    return stdout
  }
  return {
    name,
    command: ["docker", "exec", "-i", name],
    sh,
    stop: async () => {
      Bun.spawnSync(["docker", "rm", "-f", name], { stdout: "ignore", stderr: "ignore" })
    },
  }
}

/** The worker a test service brings: this checkout's CLI, run by the Bun that runs the tests. */
export const workerScript = async (directory: string, version?: string) => {
  const file = path.join(directory, version ? `openforge-worker-${version}` : "openforge-worker")
  const env = version ? `env OPENFORGE_WORKER_VERSION=${JSON.stringify(version)} ` : ""
  await fs.writeFile(file, `#!/bin/sh\nexec ${env}${JSON.stringify(process.execPath)} ${JSON.stringify(entry)} "$@"\n`)
  await fs.chmod(file, 0o755)
  return file
}

/**
 * A ripgrep binary the service can bring to the machine, which has none: the one on PATH, or the binary a wrapper
 * script on PATH runs (this workspace's `bin/rg`).
 */
export const ripgrep = async () => {
  const found = Bun.which("rg")
  if (!found) return undefined
  const head = await fs.readFile(found, "utf8").catch(() => "")
  if (!head.startsWith("#!")) return found
  return /(\/\S+\/rg)\b/.exec(head)?.[1]
}

/** Stops the workers a stand-in machine keeps in `sockets`, as a machine that stops would. */
export const stopDaemons = (sockets: string) =>
  Effect.promise(async () => {
    const names = await fs.readdir(sockets).catch(() => [])
    for (const name of names.filter((name) => name.endsWith(".pid"))) {
      try {
        process.kill(Number(await fs.readFile(path.join(sockets, name), "utf8")), "SIGTERM")
      } catch {}
    }
  })
