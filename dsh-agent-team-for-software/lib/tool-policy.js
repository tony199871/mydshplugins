/** Monotonic guard decisions for member creation bypasses and child role tools. */

import { DEFAULT_BLOCKED_DELEGATION_TOOLS, MEMBER_COMMUNICATION_TOOLS, STRUCTURED_OUTPUT_TOOL } from './protocol.js'

/**
 * Build a DSH-compatible guard denial. The `kind` field is retained because
 * the module contract describes it as a deny object; DSH's current
 * `ToolGuardDenial` consumes `reason` and optional `info`, so both forms agree
 * at runtime.
 * @param {string} reason
 * @param {string} code
 * @param {string} [name]
 */
export function guardDenial(reason, code, name = 'TeamGuard') {
  return { kind: 'deny', reason, info: { name, code } }
}

/**
 * Direct member-creation tools would bypass maxMembers, maxConcurrent, and
 * tokenBudget. Deny them while this orchestrator is active; callers must use
 * dispatch_task or review_agent, which reserve through the ledger first.
 * @param {string} toolName
 * @param {readonly string[]} blockedTools
 */
export function blockedDelegationDecision(toolName, blockedTools = DEFAULT_BLOCKED_DELEGATION_TOOLS) {
  if (!blockedTools.includes(toolName)) return undefined
  return guardDenial(
    `Tool "${toolName}" is disabled while the team orchestrator owns member creation. Use dispatch_task (or review_agent for a read-only review) so maxMembers, maxConcurrent, and tokenBudget are enforced.`,
    'TEAM_DELEGATION_BYPASS',
    'TeamDelegationGuard',
  )
}

/**
 * A team child may call only its role's allowed tools plus the runtime's
 * structured-output capture tool. Visibility restrictions plus this guard keep
 * the role contract true even if a preset or another plugin leaks a tool.
 * @param {string} toolName
 * @param {readonly string[]} allowedTools
 * @param {string} roleId
 */
export function roleToolDecision(toolName, allowedTools, roleId) {
  if (toolName === STRUCTURED_OUTPUT_TOOL || MEMBER_COMMUNICATION_TOOLS.includes(toolName) || allowedTools.includes(toolName)) return undefined
  return guardDenial(
    `Tool "${toolName}" is outside the ${roleId} role contract. Allowed tools: ${allowedTools.join(', ')}${roleId === 'reviewer' ? ' (plus structured_output)' : ''}.`,
    'TEAM_ROLE_TOOL_DENIED',
    'TeamRoleToolGuard',
  )
}
