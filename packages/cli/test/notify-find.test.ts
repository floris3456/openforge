import { describe, expect, test } from "bun:test"
import { Find } from "../src/notify/find"

const via = (command: string) => ({ type: "via" as const, command: command.split(" ") })

describe("the way to another machine, off the command in a terminal here", () => {
  test("is docker's without its terminal, folder and environment", () => {
    const shown = ["-it", "-u", "me", "-w", "/home/me", "-e", "TERM=xterm", "-e", "COLORTERM=truecolor", "Box"]
    const command = ["sh", "-c", 'export TERM; exec "$@"', "sh", "tmux", "attach"]
    expect(Find.route(["docker", "exec", ...shown, ...command])).toEqual(via("docker exec -i -u me Box"))
    expect(Find.route(["docker", "--context", "desk", "exec", "-i", "-t", ...shown.slice(1), "bash"])).toEqual(
      via("docker --context desk exec -i -u me Box"),
    )
    expect(Find.route(["/usr/local/bin/podman", "exec", "-ti", "--user=me", "Box", "sh"])).toEqual(
      via("/usr/local/bin/podman exec -i --user=me Box"),
    )
  })

  test("is ssh's target, with only the options that a second connection needs", () => {
    expect(Find.route(["ssh", "desk"])).toEqual({ type: "ssh", target: "desk" })
    expect(Find.route(["ssh", "-t", "-L", "8080:localhost:80", "me@desk", "tmux", "attach"])).toEqual({
      type: "ssh",
      target: "me@desk",
    })
    expect(Find.route(["ssh", "-Atp", "2222", "-i/keys/one", "-oUser=me", "desk"])).toEqual(
      via("ssh -A -p 2222 -i /keys/one -o User=me desk"),
    )
  })

  test("goes through ssh into a container there", () => {
    expect(Find.route(["ssh", "-t", "desk", "docker exec -it -u me Box tmux new -A"])).toEqual(
      via("ssh desk docker exec -i -u me Box"),
    )
  })

  test("isn't made up where a command leads nowhere, or can't be written as one line", () => {
    for (const command of [
      [],
      ["ssh"],
      ["docker", "ps"],
      ["docker", "exec", "-it"],
      ["vim", "ssh"],
      ["ssh", "-i", "/my keys/one", "desk"],
    ])
      expect(Find.route(command)).toBeUndefined()
  })

  test("is one for two terminals to the same place", () => {
    expect(Find.routes([["ssh", "desk"], ["bash"], ["ssh", "-t", "desk", "htop"], ["ssh", "other"]])).toEqual([
      { type: "ssh", target: "desk" },
      { type: "ssh", target: "other" },
    ])
  })

  test("is the one whose other end is that machine and home", async () => {
    const routes = Find.routes([
      ["ssh", "desk"],
      ["docker", "exec", "-it", "Box", "sh"],
    ])
    const asked: string[] = []
    const ends = async (route: (typeof routes)[number]) => {
      const words = route.type === "ssh" ? ["ssh", route.target] : route.type === "via" ? route.command : []
      asked.push(words.join(" "))
      const home = words.find((word) => word.startsWith("HOME="))?.slice(5) ?? "/home/me"
      return `${words[0] === "ssh" ? "desk" : "inside"}:${home}`
    }
    expect(await Find.to("inside:/home/me", routes, ends)).toEqual(via("docker exec -i Box"))
    expect(asked).toEqual(["ssh desk", "docker exec -i Box"])
    expect(await Find.to("inside:/other", routes, ends)).toEqual(via("docker exec -i Box env HOME=/other"))
    expect(await Find.to("desk:/other", routes, ends)).toEqual(via("ssh desk env HOME=/other"))
    expect(await Find.to("elsewhere:/home/me", routes, ends)).toBeUndefined()
    expect(await Find.to("inside:/home/me", routes, async () => undefined)).toBeUndefined()
  })
})
