// What openforge's shell tool tells the command of a chat, the one place the CLI reads it. A person's own terminal, and
// a command he types into a chat himself (`!`), have none of it.

/** The address of the service the chat runs on, and the command's token, which opens its inspection routes alone. */
export const URL_VARIABLE = "OPENFORGE_CPP_URL"
export const TOKEN_VARIABLE = "OPENFORGE_CPP_TOKEN"

export interface Chat {
  readonly session?: string
  /** None for a command on another machine, which the service's address is no use to. */
  readonly service?: { readonly url: string; readonly token: string }
}

/** The chat whose command this is; undefined outside one. */
export function chat(env: NodeJS.ProcessEnv = process.env): Chat | undefined {
  const session = env.OPENCODE_SESSION_ID || undefined
  const url = env[URL_VARIABLE]
  const token = env[TOKEN_VARIABLE]
  const service = url && token ? { url, token } : undefined
  return session || service ? { session, service } : undefined
}
