import { afterEach, beforeEach } from "bun:test"
import { Server } from "node:http"

/**
 * Gives the tests of a file a free port for the fixed one the program listens on, which two test runs on one machine
 * can't both have. The program still asks for `port` and names it in its addresses and errors: only a listener on
 * exactly that port is moved. Whatever listens on it again within the test gets the same free port, so a listener that
 * was not released is still in its way. Returns where an address on `port` is answered.
 */
export function ownPort(port: number) {
  const listen = Server.prototype.listen
  const call = (server: Server, args: unknown[]) =>
    (listen as (this: Server, ...args: unknown[]) => Server).apply(server, args)
  let own = 0

  beforeEach(() => {
    own = 0
    Server.prototype.listen = function (this: Server, ...args: unknown[]) {
      if (args[0] !== port) return call(this, args)
      this.once("listening", () => {
        const address = this.address()
        if (address && typeof address === "object") own = address.port
      })
      return call(this, [own, ...args.slice(1)])
    } as typeof listen
  })
  afterEach(() => {
    Server.prototype.listen = listen
  })

  return (address: string | URL) => {
    const url = new URL(address)
    if (url.port !== String(port)) throw new Error(`${url.origin} is not on port ${port}`)
    if (!own) throw new Error(`Nothing has listened on port ${port}`)
    url.port = String(own)
    return url
  }
}
