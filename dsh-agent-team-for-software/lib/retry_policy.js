/**
 * Pure classification of member failures for automatic retry decisions.
 *
 * Only failures that happen before task acceptance in an isolated worktree are
 * retryable automatically; budget, cancellation, step-limit, scope, report,
 * integration, artifact, and state-persistence failures are never retried.
 */

const RETRYABLE = Object.freeze({
  TEAM_MEMBER_TIMEOUT: { category: 'timeout', reason: 'member exceeded its wall-clock deadline' },
  TEAM_MEMBER_ABORTED: { category: 'aborted', reason: 'member was aborted before a result could be accepted' },
  TEAM_OUTPUT_INVALID: { category: 'output-invalid', reason: 'member output or stop reason was invalid' },
  TEAM_TOOL_BOUNDARY_UNVERIFIED: { category: 'boundary-unverified', reason: 'member tool boundary could not be verified' },
  TEAM_WORKTREE_UNAVAILABLE: { category: 'worktree-unavailable', reason: 'isolated worktree snapshot could not be created' },
})

const NON_RETRYABLE = Object.freeze({
  TEAM_MEMBER_CANCELLED: { category: 'cancelled', reason: 'member was explicitly cancelled by the Lead' },
  TEAM_TOKEN_BUDGET: { category: 'budget', reason: 'token budget circuit breaker fired' },
  TEAM_MEMBER_STEPS_EXCEEDED: { category: 'step-limit', reason: 'member exceeded maxMemberSteps' },
  TEAM_WRITE_SCOPE_VIOLATION: { category: 'scope-violation', reason: 'member wrote outside writeScopes' },
  TEAM_CHANGED_FILES_MISMATCH: { category: 'report-mismatch', reason: 'changed_files did not match the actual diff' },
  TEAM_WORKTREE_INTEGRATION_CONFLICT: { category: 'integration-conflict', reason: 'main workspace changed concurrently' },
  TEAM_WORKTREE_INTEGRATION_UNSAFE: { category: 'integration-unsafe', reason: 'unsafe integration path or file type' },
  TEAM_WORKTREE_INTEGRATION_FAILED: { category: 'integration-failed', reason: 'worktree integration I/O failed' },
  TEAM_ARTIFACT_PERSIST_FAILED: { category: 'artifact-persist', reason: 'task artifact could not be persisted' },
  TEAM_STATE_PERSIST_FAILED: { category: 'state-persist', reason: 'durable state could not be persisted' },
  TEAM_STATE_LOCKED: { category: 'state-locked', reason: 'another live instance holds the root lease' },
})

/**
 * @param {unknown} error
 * @param {{ isolation?: 'shared'|'worktree', parentSignalAborted?: boolean }} [context]
 * @returns {{ retryable: boolean, category: string, reason: string, code?: string }}
 */
export function classifyMemberFailure(error, context = {}) {
  const code = typeof error?.code === 'string' ? error.code : undefined
  if (context.parentSignalAborted === true) {
    return { retryable: false, category: 'parent-abort', reason: 'the Team Lead call was aborted by its caller', code }
  }
  if (code !== undefined && NON_RETRYABLE[code] !== undefined) {
    return { retryable: false, ...NON_RETRYABLE[code], code }
  }
  if (code !== undefined && RETRYABLE[code] !== undefined) {
    if (context.isolation !== 'worktree') {
      return { retryable: false, ...RETRYABLE[code], reason: `${RETRYABLE[code].reason}; shared-workspace failures are not retried automatically to avoid ambiguous partial edits`, code }
    }
    return { retryable: true, ...RETRYABLE[code], code }
  }
  return {
    retryable: false,
    category: 'fatal',
    reason: code === undefined ? 'unclassified failure' : `failure code ${code} is not retryable`,
    ...(code === undefined ? {} : { code }),
  }
}

export default classifyMemberFailure
