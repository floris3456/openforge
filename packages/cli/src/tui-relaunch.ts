// openforge: what a TUI that restarts itself on a new release opens again. The chat it showed; else the folder it
// showed, unless that is where the process runs, as a folder on a machine (`devbox:/path`) never is. Without the
// folder, a TUI opened on a machine came back in the local folder it was started from.

/** The arguments of the restarted process, after the binary. */
export function args(
  to: { readonly sessionID?: string; readonly directory?: string },
  options: { readonly cwd: string; readonly auto: boolean },
) {
  return [
    ...(to.sessionID ? ["--session", to.sessionID] : []),
    ...(options.auto ? ["--auto"] : []),
    ...(!to.sessionID && to.directory && to.directory !== options.cwd ? [to.directory] : []),
  ]
}

export * as TuiRelaunch from "./tui-relaunch"
