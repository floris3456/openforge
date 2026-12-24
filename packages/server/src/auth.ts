export * as ServerAuth from "./auth"

import { Context, Layer, Option, Redacted } from "effect"
import { createHash, createHmac, timingSafeEqual } from "node:crypto"

export type DecodedCredentials = {
  readonly username: string
  readonly password: Redacted.Redacted
}

export type Info = {
  readonly password: Option.Option<string>
  readonly username: string
}

/** openforge: how long a paired device stays signed in. Upstream's sessions last until the password changes. */
export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60
export const FILE_TICKET_TTL_SECONDS = 60 * 60

/** The basic-auth user. */
export const USERNAME = "openforge"
/** The user before openforge 0.0.4, still accepted: its clients reach a newer service during a switch. */
export const LEGACY_USERNAME = "opencode"

export class Config extends Context.Service<Config, Info>()("@opencode/ServerAuthConfig") {
  static configLayer(input: Pick<Info, "password">) {
    return Layer.succeed(this, this.of({ ...input, username: USERNAME }))
  }

  static get layer() {
    return this.configLayer({ password: Option.none() })
  }
}

function passwordOf(config: Info) {
  if (Option.isNone(config.password) || config.password.value === "") return undefined
  return config.password.value
}

function equalSecret(actual: string, expected: string) {
  return timingSafeEqual(createHash("sha256").update(actual).digest(), createHash("sha256").update(expected).digest())
}

export function required(config: Info) {
  return passwordOf(config) !== undefined
}

export function accepts(username: string, config: Info) {
  return username === config.username || username === LEGACY_USERNAME
}

// Session tokens issued by pairing links are accepted anywhere the password is.
export function authorized(credentials: DecodedCredentials, config: Info) {
  const expected = passwordOf(config)
  if (expected === undefined) return false
  if (!accepts(credentials.username, config)) return false
  const password = Redacted.value(credentials.password)
  return equalSecret(password, expected) || verifySession(password, config)
}

// Sessions are signed with a key derived from the server password, so rotating the password revokes every session.
// A token is `<seconds>.<mac>`: when it ends, and the signature over that.
export function issueSession(config: Info, now = Date.now()) {
  const password = passwordOf(config)
  if (password === undefined) return
  const expires = String(Math.floor(now / 1000) + SESSION_TTL_SECONDS)
  return `${expires}.${sign(password, expires)}`
}

export function verifySession(token: string, config: Info, now = Date.now()) {
  return sessionEnd(token, config, now) !== undefined
}

/** When a session token that is still good ends, in milliseconds; undefined for one that isn't. */
export function sessionEnd(token: string, config: Info, now = Date.now()) {
  const password = passwordOf(config)
  if (password === undefined) return
  const expires = verifySignature(token, (timestamp) => sign(password, timestamp))
  return expires !== undefined && expires * 1000 > now ? expires * 1000 : undefined
}

// File tickets stand in for credentials on media URLs, which cannot carry a header. Each is signed with its own key
// over its expiry and the exact machine path, so it reads that one file, can't pass as a session or the reverse, and
// is revoked with the password like a session. `expires` is in milliseconds, as the API reports times.
// openforge: a ticket a paired device asks for ends with its session at the latest, `until`.
export function issueFileTicket(config: Info, path: string, now = Date.now(), until = Infinity) {
  const password = passwordOf(config)
  if (password === undefined) return
  const expires = String(Math.floor(Math.min(now / 1000 + FILE_TICKET_TTL_SECONDS, until / 1000)))
  return {
    ticket: `${expires}.${sign(password, `${expires}\n${path}`, FILE_TICKET_KEY)}`,
    expires: Number(expires) * 1000,
  }
}

export function verifyFileTicket(ticket: string, path: string, config: Info, now = Date.now()) {
  const password = passwordOf(config)
  if (password === undefined) return false
  const expires = verifySignature(ticket, (timestamp) => sign(password, `${timestamp}\n${path}`, FILE_TICKET_KEY))
  return expires !== undefined && expires * 1000 > now
}

function verifySignature(token: string, mac: (timestamp: string) => string) {
  const parts = token.split(".")
  if (parts.length !== 2 || !/^\d+$/.test(parts[0])) return undefined
  const timestamp = Number(parts[0])
  if (!Number.isSafeInteger(timestamp)) return undefined
  const expected = Buffer.from(mac(parts[0]))
  const actual = Buffer.from(parts[1])
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return undefined
  return timestamp
}

const SESSION_KEY = "opencode-session-v1"
const FILE_TICKET_KEY = "opencode-machine-file-v1"

function sign(password: string, payload: string, label = SESSION_KEY) {
  const key = createHmac("sha256", password).update(label).digest()
  return createHmac("sha256", key).update(payload).digest("base64url")
}
