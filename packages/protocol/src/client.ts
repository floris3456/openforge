import { LocationNotFoundError, LocationUnavailableError, InvalidRequestError, SessionNotFoundError } from "./errors.js"
import { makeDefaultApi } from "./api.js"
import type { Api } from "./api.js"
import type { Context } from "effect"
import { HttpApiMiddleware } from "effect/http-api"
import type { EventGroup } from "./groups/event.js"

class LocationMiddleware extends HttpApiMiddleware.Service<LocationMiddleware>()(
  "@opencode/client/LocationMiddleware",
  { error: [LocationNotFoundError, LocationUnavailableError] },
) {}

class SessionLocationMiddleware extends HttpApiMiddleware.Service<SessionLocationMiddleware>()(
  "@opencode/client/SessionLocationMiddleware",
  { error: [InvalidRequestError, SessionNotFoundError, LocationNotFoundError, LocationUnavailableError] },
) {}

type ClientApiShape = Api<
  Context.Service.Identifier<typeof LocationMiddleware>,
  Context.Service.Shape<typeof LocationMiddleware>,
  Context.Service.Identifier<typeof SessionLocationMiddleware>,
  Context.Service.Shape<typeof SessionLocationMiddleware>,
  Context.Service.Identifier<typeof SessionLocationMiddleware>,
  Context.Service.Shape<typeof SessionLocationMiddleware>,
  typeof EventGroup
>

export const ClientApi: ClientApiShape = makeDefaultApi({
  locationMiddleware: LocationMiddleware,
  // The real server uses a form-specific middleware with an undocumented `global` sentinel branch.
  // The generated client only needs a middleware identity for API typing.
  formLocationMiddleware: SessionLocationMiddleware,
  sessionLocationMiddleware: SessionLocationMiddleware,
})

export const groupNames = {
  "server.server": "server",
  "server.debug": "debug",
  "server.migration": "migration",
  "server.location": "location",
  "server.agent": "agent",
  "server.plugin": "plugin",
  "server.session": "session",
  "server.message": "message",
  "server.model": "model",
  "server.generate": "generate",
  "server.voice": "voice",
  "server.provider": "provider",
  "server.integration": "integration",
  "server.websearch": "websearch",
  "server.usage": "usage",
  "server.flag": "flag",
  "server.credential": "credential",
  "server.form": "form",
  "server.permission": "permission",
  "server.fs": "file",
  "server.command": "command",
  "server.skill": "skill",
  "server.rpc": "rpc",
  "server.event": "event",
  "server.pty": "pty",
  "server.experimental": "experimental",
  "server.shell": "shell",
  "server.mcp": "mcp",
  "server.reference": "reference",
  "server.project": "project",
  "server.worktree": "worktree",
  "server.vcs": "vcs",
  "server.config": "config",
} as const

// Experimental routes carry no compatibility promise, so the generated clients nest them under
// `client.experimental` instead of beside stable methods. The URL decides rather than the OpenAPI
// id, because the URL is what callers depend on and an id can miss its `experimental.` prefix.
export const clientNamespace = (endpoint: { readonly path: string }) =>
  endpoint.path === "/api/experimental" || endpoint.path.startsWith("/api/experimental/") ? "experimental" : undefined

// The client paths that shipped before experimental methods moved under `client.experimental`. Each keeps a
// deprecated alias until the next minor. Frozen: endpoints added since never had another path.
export const deprecatedClientPaths = new Set([
  "config.update",
  "file.unwatch",
  "file.watch",
  "file.write",
  "generate.decisions",
  "generate.image",
  "generate.text",
  "integration.wellknown.add",
  "mcp.add",
  "mcp.client.token",
  "mcp.connect",
  "mcp.disconnect",
  "mcp.remove",
  "migration.v1.status",
  "session.export",
  "session.import",
  "session.instructions.entry.list",
  "session.instructions.entry.put",
  "session.instructions.entry.remove",
  "session.log",
  "session.skill",
  "session.stats",
  "session.wait",
  // openforge: our client shipped it before the route moved under experimental.
  "shell.watch",
  "usage.limits",
  "voice.models",
  "voice.session",
])

export const promiseOmitEndpoints = new Set([
  "pty.connect",
  "persistentPty.connect",
  "mcp.client",
  "machine.link",
  "generate.textLegacy",
  // openforge: `openforge cpp`'s routes pass CLIProxyPacer's answer on as it came, its text too; the CLI reads them.
  "pacer.inspect.projects",
  "pacer.inspect.tasks",
  "pacer.inspect.goals",
  "pacer.inspect.recall",
  "pacer.inspect.entries",
  "pacer.inspect.items",
  "pacer.inspect.review",
  "pacer.inspect.verdicts",
  "pacer.inspect.feed",
  "pacer.inspect.rules",
  "pacer.inspect.ruleAdd",
  "pacer.inspect.ruleEdit",
  "pacer.inspect.ruleEnd",
  "pacer.inspect.taskAdd",
  "pacer.inspect.taskEdit",
  "pacer.inspect.taskNote",
  "pacer.inspect.taskDrop",
  "pacer.inspect.file",
  "pacer.inspect.handIn",
  "pacer.inspect.goalAdd",
  "pacer.inspect.goalEdit",
  "pacer.inspect.datasets",
  "pacer.inspect.dataset",
  "pacer.inspect.datasetExport",
  "pacer.inspect.datasetAdd",
  "pacer.inspect.datasetImport",
  "pacer.inspect.cloudAccounts",
  "pacer.inspect.cloudEnvironments",
  "pacer.inspect.cloudSessions",
  "pacer.inspect.cloudStart",
  "pacer.inspect.cloudSession",
  "pacer.inspect.cloudSend",
  "pacer.inspect.cloudTranscript",
  "pacer.inspect.cloudInterrupt",
  "pacer.inspect.cloudArchive",
  "pacer.inspect.cloudUnarchive",
  "pacer.inspect.admin",
  "pacer.inspect.adminSettings",
  "pacer.inspect.guard",
  "pacer.inspect.guardAsk",
  "pacer.inspect.guardSet",
  "pacer.inspect.guardCall",
])
export const effectOmitEndpoints = new Set([
  "fs.read",
  "fs.write",
  "media.get",
  "artifacts.view",
  "skill.file",
  "pty.connect",
  "persistentPty.connect",
  "mcp.client",
  "machine.link",
  "generate.textLegacy",
  // openforge: `openforge cpp`'s routes pass CLIProxyPacer's answer on as it came, its text too; the CLI reads them.
  "pacer.inspect.projects",
  "pacer.inspect.tasks",
  "pacer.inspect.goals",
  "pacer.inspect.recall",
  "pacer.inspect.entries",
  "pacer.inspect.items",
  "pacer.inspect.review",
  "pacer.inspect.verdicts",
  "pacer.inspect.feed",
  "pacer.inspect.rules",
  "pacer.inspect.ruleAdd",
  "pacer.inspect.ruleEdit",
  "pacer.inspect.ruleEnd",
  "pacer.inspect.taskAdd",
  "pacer.inspect.taskEdit",
  "pacer.inspect.taskNote",
  "pacer.inspect.taskDrop",
  "pacer.inspect.file",
  "pacer.inspect.handIn",
  "pacer.inspect.goalAdd",
  "pacer.inspect.goalEdit",
  "pacer.inspect.datasets",
  "pacer.inspect.dataset",
  "pacer.inspect.datasetExport",
  "pacer.inspect.datasetAdd",
  "pacer.inspect.datasetImport",
  "pacer.inspect.cloudAccounts",
  "pacer.inspect.cloudEnvironments",
  "pacer.inspect.cloudSessions",
  "pacer.inspect.cloudStart",
  "pacer.inspect.cloudSession",
  "pacer.inspect.cloudSend",
  "pacer.inspect.cloudTranscript",
  "pacer.inspect.cloudInterrupt",
  "pacer.inspect.cloudArchive",
  "pacer.inspect.cloudUnarchive",
  "pacer.inspect.admin",
  "pacer.inspect.adminSettings",
  "pacer.inspect.guard",
  "pacer.inspect.guardAsk",
  "pacer.inspect.guardSet",
  "pacer.inspect.guardCall",
])
