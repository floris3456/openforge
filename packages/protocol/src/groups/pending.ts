import { Form } from "@opencode/schema/form"
import { Permission } from "@opencode/schema/permission"
import { Schema } from "effect"
import { HttpApiEndpoint, OpenApi } from "effect/http-api"

const EXPERIMENTAL = "Experimental: may change without compatibility guarantees."
const annotations = (identifier: string, summary: string, description: string) =>
  OpenApi.annotations({
    identifier: `experimental.${identifier}`,
    summary,
    description: `${description} ${EXPERIMENTAL}`,
    transform: (operation) => ({ ...operation, tags: ["experimental"] }),
  })

/**
 * openforge: what waits on the person in every Location the service holds, in one read each, for a tree of chats
 * spread over as many Locations as it has worktrees (task 2gxea2qs4gy6). Lives in the `server.experimental` group
 * (see `groups/experimental.ts`).
 */
export const PendingEndpoints = [
  HttpApiEndpoint.get("permission.request.list", "/api/experimental/permission/request", {
    success: Schema.Struct({ data: Schema.Array(Permission.Request) }),
  }).annotateMerge(
    annotations(
      "permission.request.list",
      "List pending permission requests of every location",
      "Retrieve the pending permission requests of every location the service holds now, its sessions' own instances included, in one list; each names its session. Builds no location: one the service doesn't hold has none pending.",
    ),
  ),
  HttpApiEndpoint.get("form.list", "/api/experimental/form", {
    success: Schema.Struct({ data: Schema.Array(Form.Info) }),
  }).annotateMerge(
    annotations(
      "form.list",
      "List pending forms of every location",
      "Retrieve the pending forms of sessions in every location the service holds now, its sessions' own instances included, in one list; a location's own forms (session `global`) are not in it. Builds no location: a stored open question is shown again where its session is, which holds that location.",
    ),
  ),
] as const
