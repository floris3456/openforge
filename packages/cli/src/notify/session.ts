export * as DesktopSession from "./session"

import { readdirSync } from "node:fs"
import { Libc } from "./libc"

// Where this computer's desktop is, for a player that runs as a service. It starts as soon as the person logs in, before
// the desktop, whose address systemd learns only then, and it may outlive that desktop. So it is asked for at each paste.

const NAMES = ["WAYLAND_DISPLAY", "DISPLAY", "XAUTHORITY"] as const
const ASK_MS = 1_000

export interface Where {
  readonly env: Record<string, string | undefined>
  /** What the service manager tells the programs it starts now; undefined where there is none. */
  readonly manager: () => Promise<string | undefined>
  /** The names in the folder of the person's session. */
  readonly sockets: (folder: string) => readonly string[]
}

/** The desktop's variables as they are now, without those that already are so. */
export async function changed(where: Where, service: boolean): Promise<Record<string, string>> {
  // Run by hand in a terminal, it is told by that.
  if (!service && (where.env.WAYLAND_DISPLAY || where.env.DISPLAY)) return {}
  const told = parse((await where.manager()) ?? "", NAMES)
  const found =
    told.WAYLAND_DISPLAY || told.DISPLAY || where.env.WAYLAND_DISPLAY || where.env.DISPLAY ? told : one(where)
  return Object.fromEntries(Object.entries(found).filter(([name, value]) => where.env[name] !== value))
}

/** A desktop that tells the service manager nothing still has its socket; with several there is no telling which. */
function one(where: Where): Record<string, string> {
  const folder = where.env.XDG_RUNTIME_DIR
  const found = folder ? where.sockets(folder).filter((name) => /^wayland-\d+$/.test(name)) : []
  return found.length === 1 ? { WAYLAND_DISPLAY: found[0]! } : {}
}

/**
 * `systemctl --user show-environment`, all of it or these `names`: a line for each, whose value is quoted where it holds
 * more than plain letters.
 */
export function parse(text: string, names?: readonly string[]): Record<string, string> {
  return Object.fromEntries(
    text.split("\n").flatMap((line) => {
      const at = line.indexOf("=")
      const name = line.slice(0, at)
      const value = line.slice(at + 1)
      return at > 0 && (names === undefined || names.includes(name)) && value !== "" && !value.startsWith("$'")
        ? [[name, value]]
        : []
    }),
  )
}

/** Brings this process's own variables up to date, also for the system's libraries, which read them past JavaScript. */
export async function refresh(service: boolean) {
  if (process.platform !== "linux") return
  const values = await changed({ env: process.env, manager, sockets }, service)
  const names = Object.keys(values)
  if (names.length === 0) return
  const libc = await Libc.open({ setenv: { args: ["ptr", "ptr", "i32"], returns: "i32" } })
  for (const name of names) {
    process.env[name] = values[name]
    libc?.setenv(Libc.text(name), Libc.text(values[name]!), 1)
  }
}

/**
 * What the service manager tells the programs of the person's desktop now, by which a system's command knows that desktop
 * and its browser; undefined where there is no systemd.
 */
export async function environment() {
  if (process.platform !== "linux") return undefined
  const text = await manager()
  return text === undefined ? undefined : parse(text)
}

async function manager() {
  try {
    const child = Bun.spawn(["systemctl", "--user", "show-environment"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: ASK_MS,
    })
    const text = await new Response(child.stdout).text()
    return (await child.exited) === 0 ? text : undefined
  } catch {
    // No systemd here.
    return undefined
  }
}

function sockets(folder: string) {
  try {
    return readdirSync(folder)
  } catch {
    return []
  }
}
