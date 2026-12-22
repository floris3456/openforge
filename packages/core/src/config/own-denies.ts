export * as ConfigOwnDenies from "./own-denies.js"

import type { Permission } from "@opencode/schema/permission"
import { PermissionPolicy } from "../permission/policy.js"
import { Wildcard } from "../util/wildcard.js"

// openforge (the workspace's task 91hkcb8qbn5c): the config's global rules come after the rules a built-in agent brings
// (General may start no subagent, Explore may not edit), and the last matching rule wins. A global `* *: allow` lifted
// those denies: on 11 Dec TheorySnap's planner's General started four more. Each global rule that allows or asks is now
// followed by the agent's own rules within its reach, a deny still denying and any other rule taking the global effect,
// so the agent's own denies hold whatever the global rules allow, and a global deny or ask still binds its allows.
// Rules written for the agent itself (`agents.<id>.permissions`, its Markdown file) come after these and may lift them.

/** The config's global `rules` for an agent whose own rules are `own`, ready to append after them. */
export function under(own: Permission.Ruleset, rules: Permission.Ruleset): Permission.Ruleset {
  if (!own.some((rule) => rule.effect === "deny")) return rules
  return rules.flatMap((rule) => (rule.effect === "deny" ? [rule] : [rule, ...within(own, rule)]))
}

/** `own` within the reach of the global rule `outer`, taking its effect where they don't deny. */
function within(own: Permission.Ruleset, outer: Permission.Rule): Permission.Ruleset {
  return own.flatMap((rule): Permission.Ruleset => {
    const action = intersect(rule.action, outer.action)
    const resource = intersect(rule.resource, outer.resource)
    if (action === null || resource === null) return []
    // No single pattern says where both apply: the deny holds everywhere and the exception is dropped, so the agent
    // is refused rather than let through. None of our configs gets here (run/evidence/91hkcb8qbn5c).
    if (action === undefined || resource === undefined) return rule.effect === "deny" ? [rule] : []
    return [rule.effect === "deny" ? { ...rule, action, resource } : { action, resource, effect: outer.effect }]
  })
}

/**
 * The pattern that matches exactly what both patterns match (`Wildcard.match`): null when nothing does, undefined when
 * no single pattern does, as for `src/*` and `*.ts`.
 */
export function intersect(a: string, b: string): string | null | undefined {
  if (PermissionPolicy.isUniversalPattern(a)) return b
  if (PermissionPolicy.isUniversalPattern(b)) return a
  if (!wild(a)) return literal(a, b)
  if (!wild(b)) return literal(b, a)
  if (contains(b, a)) return a
  if (contains(a, b)) return b
  return undefined
}

const wild = (pattern: string) => /[*?]/.test(pattern)

/** A plain value against a pattern; undefined when only a match without case (paths on macOS) finds it. */
function literal(value: string, pattern: string) {
  const exact = Wildcard.match(value, pattern)
  if (exact !== Wildcard.match(value, pattern, true)) return undefined
  return exact ? value : null
}

/**
 * Whether everything `inner` matches, `outer` matches too: `inner` read as plain text matches `outer`. That holds only
 * while `outer` has no `?`, which could stand for one of `inner`'s `*`.
 */
function contains(outer: string, inner: string) {
  return !outer.includes("?") && Wildcard.match(inner, outer)
}
