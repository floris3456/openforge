export * as PermissionRefusal from "./refusal.js"

import { Permission } from "@opencode/schema/permission"
import { Wildcard } from "../util/wildcard.js"
import { PermissionPolicy } from "./policy.js"

// openforge: a refusal says why and what to do instead (the workspace's task apwm0ahjafbz): the rule that denies the
// request, and what the same rules still allow. Without it, agents' instructions spelled out what each refusal meant.

/** What a refusal knows: the rules of its action in precedence order (`PermissionPolicy.relevant`), the action, and the
 *  resources it asked for. */
export interface Refused {
  readonly rules: Permission.Ruleset
  readonly permission: string
  readonly resources: ReadonlyArray<string>
}

/** How many allowed targets a refusal names. */
const NAMED = 8

/**
 * "Permission denied: subagent `general`. The rule `subagent *: deny` refuses it. Only these are allowed: helper." A
 * caller that knows better what the agent may do instead (the subagents it may start) says so in `instead`; one that
 * refuses a whole tool whose permission has another name names the tool as `subject`. The rule's own message comes last
 * (workspace spec `docs/specs/rule-messages.md`).
 */
export function message(refused: Refused, instead?: string, subject = refused.permission) {
  const found = denied(refused)
  if (found === undefined)
    return [
      `Permission denied: ${target(subject, refused.resources)}.`,
      "A permission policy refuses it.",
      instead ?? "Don't retry it.",
    ].join(" ")
  const refusal = [
    `Permission denied: ${target(subject, found.resources)}.`,
    `The rule \`${found.rule.action} ${found.rule.resource}: deny\` refuses it.`,
    instead ?? allowed(refused.rules, refused.permission, subject),
  ].join(" ")
  return Permission.withMessage(refusal, found.rule)
}

/** Whether the rule that refuses has a message of its own to show. */
export const hasMessage = (refused: Refused) => Permission.withMessage("", denied(refused)?.rule) !== ""

/** The rule that denies the first resource it denies, and the resources that rule denies. */
function denied(refused: Refused) {
  const policy = PermissionPolicy.fromRules(refused.rules)
  const matches = refused.resources.map((resource) => ({
    resource,
    rule: PermissionPolicy.evaluate(policy, refused.permission, resource),
  }))
  const first = matches.find((match) => match.rule.effect === "deny")
  if (first === undefined) return undefined
  return {
    rule: first.rule,
    resources: matches.filter((match) => match.rule === first.rule).map((match) => match.resource),
  }
}

function target(action: string, resources: ReadonlyArray<string>) {
  const named = resources.filter((resource) => resource !== "*")
  return named.length === 0 ? action : `${action} ${named.map((resource) => `\`${resource}\``).join(", ")}`
}

/** What the rules still allow of `action`: the rest of its targets, the few they name, or nothing at all. */
function allowed(rules: Permission.Ruleset, action: string, subject: string) {
  // The rules after the last one for every target, later ones winning per target; before any, a request asks.
  const scoped = new Map<string, Permission.Effect>()
  let rest: Permission.Effect = "ask"
  for (const rule of rules) {
    if (!Wildcard.match(action, rule.action)) continue
    if (PermissionPolicy.isUniversalPattern(rule.resource)) {
      scoped.clear()
      rest = rule.effect
      continue
    }
    scoped.delete(rule.resource)
    scoped.set(rule.resource, rule.effect)
  }
  if (rest !== "deny") return `Other ${action} targets are allowed.`
  const named = [...scoped].filter(([, effect]) => effect !== "deny").map(([resource]) => resource)
  if (named.length === 0) return `This agent may not use ${subject} at all: don't retry it.`
  const more = named.length - NAMED
  return `Only these are allowed: ${named.slice(0, NAMED).join(", ")}${more > 0 ? ` and ${more} more` : ""}.`
}
