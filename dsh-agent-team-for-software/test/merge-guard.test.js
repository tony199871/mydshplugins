import test from 'node:test'
import assert from 'node:assert/strict'

import {
  analyzeMergeGuard,
  isProtectedInvocation,
  mergeGuardDecision,
  normalizeGuardConfig,
  protectedShellNeedsSimpleCommand,
  shellWritesProtectedBranch,
  validateVerificationCommand,
} from '../lib/merge_guard.js'
import { EVIDENCE_VERSION, TOOL_NAMES } from '../lib/protocol.js'
import {
  DEFAULT_TREE_STATE,
  dispatchMeta,
  passingEvidence,
  reviewMeta,
  toolCall,
  toolResult,
  verificationMeta,
} from '../test-support/events.js'

const config = normalizeGuardConfig({ reviewerPreset: 'team-reviewer' })

function analyze(evidence, overrides = {}) {
  return analyzeMergeGuard({
    events: evidence.events,
    currentCallId: evidence.currentCallId,
    currentTool: evidence.currentTool,
    currentArgs: evidence.currentArgs,
    isLead: true,
    config,
    ...overrides,
  })
}

test('a passing verification and independent review after the last change allows merge', () => {
  const evidence = passingEvidence()
  const analysis = analyze(evidence)
  assert.equal(analysis.applicable, true)
  assert.equal(analysis.allowed, true)
  assert.equal(analysis.evidence.latestTaskId, 'impl-1')
  assert.equal(analysis.evidence.reviewId, 'review-1')
  assert.equal(analysis.evidence.verificationRunId, 'verify-1')
  assert.equal(mergeGuardDecision({
    events: evidence.events,
    currentCallId: evidence.currentCallId,
    currentTool: evidence.currentTool,
    currentArgs: evidence.currentArgs,
    isLead: true,
    config,
  }), undefined)
})

test('skipping review is denied with a structured reason; skipping tests is also denied', () => {
  const noReview = passingEvidence({ withReview: false })
  const reviewDenied = analyze(noReview)
  assert.equal(reviewDenied.allowed, false)
  assert.equal(reviewDenied.code, 'MERGE_REVIEW_MISSING')
  assert.equal(reviewDenied.denial.kind, 'deny')
  assert.equal(reviewDenied.denial.info.name, 'TeamMergeGuard')
  assert.match(reviewDenied.denial.reason, /review_agent/)

  const noTests = passingEvidence({ withVerification: false })
  const testsDenied = analyze(noTests)
  assert.equal(testsDenied.allowed, false)
  assert.equal(testsDenied.code, 'MERGE_VERIFICATION_MISSING')
})

test('the current guard call is excluded, so a valid merge call does not invalidate its own evidence', () => {
  const evidence = passingEvidence()
  // The builder includes the current merge_change call in the event list before the guard runs.
  assert.equal(evidence.events.at(-1).type, 'tool/call')
  assert.equal(evidence.events.at(-1).data.name, TOOL_NAMES.merge)
  const analysis = analyze(evidence)
  assert.equal(analysis.allowed, true)
})

test('a failed latest verification or review blocks merge even when an earlier attempt passed', () => {
  const evidence = passingEvidence()
  const events = evidence.events.slice(0, -1)
  const seq = events.at(-1).seq + 1
  events.push(toolCall(seq, 'verify-2', TOOL_NAMES.verify, { command: 'node --test' }))
  events.push(toolResult(seq + 1, 'verify-2', {
    meta: verificationMeta({ runId: 'verify-2', status: 'failed', passed: false, exitCode: 1 }),
  }))
  events.push(toolCall(seq + 2, 'merge-call', TOOL_NAMES.merge, { changeId: 'impl-1' }))
  const denied = analyze({
    events,
    currentCallId: 'merge-call',
    currentTool: TOOL_NAMES.merge,
    currentArgs: { changeId: 'impl-1' },
  })
  assert.equal(denied.allowed, false)
  assert.equal(denied.code, 'MERGE_VERIFICATION_FAILED')
  assert.match(denied.reason, /exitCode: 1/)

  const reviewEvents = evidence.events.slice(0, -1)
  const reviewSeq = reviewEvents.at(-1).seq + 1
  reviewEvents.push(toolCall(reviewSeq, 'review-2', TOOL_NAMES.review, { taskId: 'review-2', dependsOn: ['impl-1'] }))
  reviewEvents.push(toolResult(reviewSeq + 1, 'review-2', {
    meta: reviewMeta({ reviewId: 'review-2', verdict: 'changes_requested' }),
  }))
  reviewEvents.push(toolCall(reviewSeq + 2, 'merge-call', TOOL_NAMES.merge, { changeId: 'impl-1' }))
  const reviewDenied = analyze({
    events: reviewEvents,
    currentCallId: 'merge-call',
    currentTool: TOOL_NAMES.merge,
    currentArgs: { changeId: 'impl-1' },
  })
  assert.equal(reviewDenied.allowed, false)
  assert.equal(reviewDenied.code, 'MERGE_REVIEW_NOT_PASSED')
})

test('a mutation after verification invalidates stale evidence; a pending mutation blocks immediately', () => {
  const evidence = passingEvidence()
  const base = evidence.events.slice(0, -1)
  let seq = base.at(-1).seq + 1
  const staleEvents = [
    ...base,
    toolCall(seq++, 'write-1', 'write', { file_path: 'src/a.js' }),
    toolResult(seq++, 'write-1'),
    toolCall(seq++, 'merge-call', TOOL_NAMES.merge, { changeId: 'impl-1' }),
  ]
  const stale = analyze({
    events: staleEvents,
    currentCallId: 'merge-call',
    currentTool: TOOL_NAMES.merge,
    currentArgs: { changeId: 'impl-1' },
  })
  assert.equal(stale.allowed, false)
  assert.equal(stale.code, 'MERGE_VERIFICATION_STALE')
  assert.match(stale.denial.reason, /predates the most recent code-changing call/)

  const pendingEvents = [
    ...base,
    toolCall(seq++, 'write-1', 'write', { file_path: 'src/a.js' }),
    toolCall(seq++, 'merge-call', TOOL_NAMES.merge, { changeId: 'impl-1' }),
  ]
  const pending = analyze({
    events: pendingEvents,
    currentCallId: 'merge-call',
    currentTool: TOOL_NAMES.merge,
    currentArgs: { changeId: 'impl-1' },
  })
  assert.equal(pending.allowed, false)
  assert.equal(pending.code, 'MERGE_MUTATION_PENDING')
  assert.match(pending.denial.reason, /write/)
})

test('verification rerun after a mutation is fresh, but the old review is still stale', () => {
  const evidence = passingEvidence()
  const base = evidence.events.slice(0, -1)
  let seq = base.at(-1).seq + 1
  const events = [
    ...base,
    toolCall(seq++, 'write-1', 'write', { file_path: 'src/a.js' }),
    toolResult(seq++, 'write-1'),
    toolCall(seq++, 'verify-2', TOOL_NAMES.verify, { command: 'node --test' }),
    toolResult(seq++, 'verify-2', { meta: verificationMeta({ runId: 'verify-2' }) }),
    toolCall(seq++, 'merge-call', TOOL_NAMES.merge, { changeId: 'impl-1' }),
  ]
  const denied = analyze({
    events,
    currentCallId: 'merge-call',
    currentTool: TOOL_NAMES.merge,
    currentArgs: { changeId: 'impl-1' },
  })
  assert.equal(denied.allowed, false)
  assert.equal(denied.code, 'MERGE_REVIEW_STALE')
})

test('read-only calls after evidence do not invalidate it, unknown tools do', () => {
  const evidence = passingEvidence()
  const base = evidence.events.slice(0, -1)
  let seq = base.at(-1).seq + 1
  const readOnlyEvents = [
    ...base,
    toolCall(seq++, 'read-1', 'read', { file_path: 'src/a.js' }),
    toolResult(seq++, 'read-1'),
    toolCall(seq++, 'todo-1', 'todo_write', {}),
    toolResult(seq++, 'todo-1'),
    toolCall(seq++, 'merge-call', TOOL_NAMES.merge, { changeId: 'impl-1' }),
  ]
  assert.equal(analyze({
    events: readOnlyEvents,
    currentCallId: 'merge-call',
    currentTool: TOOL_NAMES.merge,
    currentArgs: { changeId: 'impl-1' },
  }).allowed, true)

  const unknownEvents = [
    ...base,
    toolCall(seq++, 'custom-1', 'custom_writer', {}),
    toolResult(seq++, 'custom-1'),
    toolCall(seq++, 'merge-call', TOOL_NAMES.merge, { changeId: 'impl-1' }),
  ]
  const denied = analyze({
    events: unknownEvents,
    currentCallId: 'merge-call',
    currentTool: TOOL_NAMES.merge,
    currentArgs: { changeId: 'impl-1' },
  })
  assert.equal(denied.allowed, false)
  assert.equal(denied.code, 'MERGE_VERIFICATION_STALE')
})

test('configuration cannot make shell commands or protected operations read-only', () => {
  const relaxed = normalizeGuardConfig({
    reviewerPreset: 'team-reviewer',
    readOnlyTools: ['pwsh', 'commit_changes', 'merge_branch'],
  })
  const evidence = passingEvidence()
  const base = evidence.events.slice(0, -1)
  let seq = base.at(-1).seq + 1
  const events = [
    ...base,
    toolCall(seq++, 'shell-status', 'pwsh', { command: 'git status' }),
    toolResult(seq++, 'shell-status'),
    toolCall(seq++, 'merge-call', TOOL_NAMES.merge, { changeId: 'impl-1' }),
  ]
  const denied = analyzeMergeGuard({
    events,
    currentCallId: 'merge-call',
    currentTool: TOOL_NAMES.merge,
    currentArgs: { changeId: 'impl-1' },
    isLead: true,
    config: relaxed,
  })
  assert.equal(denied.allowed, false)
  assert.equal(denied.code, 'MERGE_VERIFICATION_STALE')
})

test('an empty test command pattern list is rejected as configuration', () => {
  assert.throws(
    () => normalizeGuardConfig({ reviewerPreset: 'team-reviewer', testCommandPatterns: [] }),
    error => error.code === 'TEAM_CONFIG_INVALID' && /testCommandPatterns/.test(error.message),
  )
})

test('review must be read-only, independent, preset-bound, and cover the latest completed task', () => {
  const evidence = passingEvidence({ review: reviewMeta({ reviewerTools: ['grep', 'write', 'structured_output'] }) })
  assert.equal(analyze(evidence).code, 'MERGE_REVIEW_AUDIT_INVALID')

  const notAudited = passingEvidence({ review: reviewMeta({ readOnlyAudit: false }) })
  assert.equal(analyze(notAudited).code, 'MERGE_REVIEW_AUDIT_INVALID')

  const selfReview = passingEvidence({ review: reviewMeta({ reviewerChildId: 'child-impl' }) })
  const selfDenied = analyze(selfReview)
  assert.equal(selfDenied.code, 'MERGE_SELF_REVIEW')
  assert.match(selfDenied.denial.reason, /implementation member/)

  const wrongPreset = passingEvidence({ review: reviewMeta({ reviewerPreset: 'standard' }) })
  assert.equal(analyze(wrongPreset).code, 'MERGE_REVIEW_PRESET_MISMATCH')

  const events = []
  let seq = 1
  events.push(toolCall(seq++, 'dispatch-1', TOOL_NAMES.dispatch, { role: 'implementer', taskId: 'impl-1' }))
  events.push(toolResult(seq++, 'dispatch-1', { meta: dispatchMeta({ taskId: 'impl-1', childId: 'child-impl' }) }))
  events.push(toolCall(seq++, 'dispatch-2', TOOL_NAMES.dispatch, { role: 'tester', taskId: 'test-2' }))
  events.push(toolResult(seq++, 'dispatch-2', { meta: dispatchMeta({ taskId: 'test-2', role: 'tester', outcome: 'passed', childId: 'child-tester' }) }))
  events.push(toolCall(seq++, 'verify-1', TOOL_NAMES.verify, { command: 'node --test' }))
  events.push(toolResult(seq++, 'verify-1', { meta: verificationMeta() }))
  events.push(toolCall(seq++, 'review-1', TOOL_NAMES.review, { taskId: 'review-1', dependsOn: ['impl-1'] }))
  events.push(toolResult(seq++, 'review-1', {
    meta: reviewMeta({ reviewedTaskIds: ['impl-1'], latestTaskId: 'test-2' }),
  }))
  events.push(toolCall(seq++, 'merge-call', TOOL_NAMES.merge, { changeId: 'test-2' }))
  const mismatch = analyze({
    events,
    currentCallId: 'merge-call',
    currentTool: TOOL_NAMES.merge,
    currentArgs: { changeId: 'test-2' },
  })
  assert.equal(mismatch.allowed, false)
  assert.equal(mismatch.code, 'MERGE_REVIEW_TASK_MISMATCH')
  assert.match(mismatch.denial.reason, /test-2/)
})

test('a review covering both the implementer and the latest tester task allows merge', () => {
  const events = []
  let seq = 1
  events.push(toolCall(seq++, 'dispatch-1', TOOL_NAMES.dispatch, { role: 'implementer', taskId: 'impl-1' }))
  events.push(toolResult(seq++, 'dispatch-1', { meta: dispatchMeta({ taskId: 'impl-1', childId: 'child-impl' }) }))
  events.push(toolCall(seq++, 'dispatch-2', TOOL_NAMES.dispatch, { role: 'tester', taskId: 'test-2' }))
  events.push(toolResult(seq++, 'dispatch-2', { meta: dispatchMeta({ taskId: 'test-2', role: 'tester', outcome: 'passed', childId: 'child-tester' }) }))
  events.push(toolCall(seq++, 'verify-1', TOOL_NAMES.verify, { command: 'node --test' }))
  events.push(toolResult(seq++, 'verify-1', { meta: verificationMeta() }))
  events.push(toolCall(seq++, 'review-1', TOOL_NAMES.review, { taskId: 'review-1', dependsOn: ['impl-1', 'test-2'] }))
  events.push(toolResult(seq++, 'review-1', {
    meta: reviewMeta({ reviewedTaskIds: ['impl-1', 'test-2'], latestTaskId: 'test-2' }),
  }))
  events.push(toolCall(seq++, 'merge-call', TOOL_NAMES.merge, { changeId: 'test-2' }))
  const allowed = analyze({
    events,
    currentCallId: 'merge-call',
    currentTool: TOOL_NAMES.merge,
    currentArgs: { changeId: 'test-2' },
  })
  assert.equal(allowed.allowed, true)
  assert.equal(allowed.evidence.latestTaskId, 'test-2')
  assert.deepEqual(allowed.evidence.reviewedTaskIds, ['impl-1', 'test-2'])
})

test('the latest review must follow the latest passing verification', () => {
  const events = []
  let seq = 1
  events.push(toolCall(seq++, 'dispatch-1', TOOL_NAMES.dispatch, { role: 'implementer', taskId: 'impl-1' }))
  events.push(toolResult(seq++, 'dispatch-1', { meta: dispatchMeta({ taskId: 'impl-1', childId: 'child-impl' }) }))
  events.push(toolCall(seq++, 'review-1', TOOL_NAMES.review, { taskId: 'review-1', dependsOn: ['impl-1'] }))
  events.push(toolResult(seq++, 'review-1', { meta: reviewMeta() }))
  events.push(toolCall(seq++, 'verify-1', TOOL_NAMES.verify, { command: 'node --test' }))
  events.push(toolResult(seq++, 'verify-1', { meta: verificationMeta() }))
  events.push(toolCall(seq++, 'merge-call', TOOL_NAMES.merge, { changeId: 'impl-1' }))
  const denied = analyze({
    events,
    currentCallId: 'merge-call',
    currentTool: TOOL_NAMES.merge,
    currentArgs: { changeId: 'impl-1' },
  })
  assert.equal(denied.allowed, false)
  assert.equal(denied.code, 'MERGE_REVIEW_BEFORE_VERIFICATION')
  assert.match(denied.reason, /predates the latest test run/)
})

test('pending evidence calls and failed verification commands block merge', () => {
  const evidence = passingEvidence()
  const base = evidence.events.slice(0, -1)
  let seq = base.at(-1).seq + 1
  const pendingReview = [
    ...base,
    toolCall(seq++, 'review-2', TOOL_NAMES.review, { taskId: 'review-2', dependsOn: ['impl-1'] }),
    toolCall(seq++, 'merge-call', TOOL_NAMES.merge, { changeId: 'impl-1' }),
  ]
  const pending = analyze({
    events: pendingReview,
    currentCallId: 'merge-call',
    currentTool: TOOL_NAMES.merge,
    currentArgs: { changeId: 'impl-1' },
  })
  assert.equal(pending.code, 'MERGE_REVIEW_IN_PROGRESS')

  const pendingVerification = [
    ...base,
    toolCall(seq++, 'verify-2', TOOL_NAMES.verify, { command: 'node --test' }),
    toolCall(seq++, 'merge-call', TOOL_NAMES.merge, { changeId: 'impl-1' }),
  ]
  assert.equal(analyze({
    events: pendingVerification,
    currentCallId: 'merge-call',
    currentTool: TOOL_NAMES.merge,
    currentArgs: { changeId: 'impl-1' },
  }).code, 'MERGE_VERIFICATION_IN_PROGRESS')

  const badCommand = passingEvidence({
    verification: verificationMeta({ command: 'echo ok' }),
  })
  assert.equal(analyze(badCommand).code, 'MERGE_VERIFICATION_COMMAND_INVALID')
})

test('merge_change requires the exact latest reviewed changeId; other protected tools do not', () => {
  const missing = passingEvidence({ currentArgs: {} })
  assert.equal(analyze(missing).code, 'MERGE_CHANGE_ID_REQUIRED')

  const mismatch = passingEvidence({ currentArgs: { changeId: 'other-task' } })
  assert.equal(analyze(mismatch).code, 'MERGE_CHANGE_ID_MISMATCH')

  const external = passingEvidence({
    currentCallId: 'merge-tool-call',
    currentTool: 'git_merge',
    currentArgs: { branch: 'main' },
  })
  const allowed = analyze(external)
  assert.equal(allowed.allowed, true)
})

test('non-lead callers are denied and missing dispatch evidence blocks merge', () => {
  const evidence = passingEvidence()
  const nonLead = analyze(evidence, { isLead: false })
  assert.equal(nonLead.allowed, false)
  assert.equal(nonLead.code, 'MERGE_LEAD_REQUIRED')

  const noImplementation = [
    toolCall(1, 'verify-1', TOOL_NAMES.verify, { command: 'node --test' }),
    toolResult(2, 'verify-1', { meta: verificationMeta() }),
    toolCall(3, 'merge-call', TOOL_NAMES.merge, { changeId: 'impl-1' }),
  ]
  const denied = analyze({
    events: noImplementation,
    currentCallId: 'merge-call',
    currentTool: TOOL_NAMES.merge,
    currentArgs: { changeId: 'impl-1' },
  })
  assert.equal(denied.code, 'MERGE_IMPLEMENTATION_MISSING')
})

test('shell git commit/merge/push commands are protected; unrelated git and named tools are not', () => {
  assert.equal(shellWritesProtectedBranch('git commit -m "fix"'), true)
  assert.equal(shellWritesProtectedBranch('git -C repo merge origin/main'), true)
  assert.equal(shellWritesProtectedBranch('git -c user.name=x commit -m "fix"'), true)
  assert.equal(shellWritesProtectedBranch('git push origin feature'), true)
  assert.equal(shellWritesProtectedBranch('git branch -f target HEAD'), true)
  assert.equal(shellWritesProtectedBranch('git branch --list'), false)
  assert.equal(shellWritesProtectedBranch('git status'), false)
  assert.equal(shellWritesProtectedBranch('git log --grep merge'), false)
  assert.equal(shellWritesProtectedBranch('git switch -C target'), true)
  assert.equal(shellWritesProtectedBranch('gh pr merge 42'), true)

  assert.equal(isProtectedInvocation('pwsh', { command: 'git status' }, config), false)
  assert.equal(isProtectedInvocation('pwsh', { command: 'git merge main' }, config), true)
  assert.equal(isProtectedInvocation('bash', { command: 'git commit -am x' }, config), true)
  assert.equal(isProtectedInvocation('merge_change', {}, config), true)
  assert.equal(isProtectedInvocation('create_commit', {}, config), true)
  assert.equal(isProtectedInvocation('commit_all', {}, config), true)
  assert.equal(isProtectedInvocation('merge_pull_request', {}, config), true)
  assert.equal(isProtectedInvocation('merge_feature', {}, config), true)
  assert.equal(isProtectedInvocation('github_merge_pr', {}, config), true)
  assert.equal(isProtectedInvocation('git_merge', {}, config), true)
  assert.equal(isProtectedInvocation('commit_changes', {}, config), true)
  assert.equal(isProtectedInvocation('commitment', {}, config), false)
  assert.equal(isProtectedInvocation('push_notification', {}, config), false)
  assert.equal(isProtectedInvocation('read', {}, config), false)
})

test('the same evidence gate applies to a shell git commit, and skipping it is denied', () => {
  const shellArgs = { command: 'git commit -m "ship it"' }
  const passing = passingEvidence({
    currentCallId: 'shell-commit',
    currentTool: 'pwsh',
    currentArgs: shellArgs,
  })
  const allowed = analyze(passing)
  assert.equal(allowed.allowed, true)
  assert.equal(allowed.evidence.latestTaskId, 'impl-1')

  const noReview = passingEvidence({
    withReview: false,
    currentCallId: 'shell-commit',
    currentTool: 'pwsh',
    currentArgs: shellArgs,
  })
  const denied = analyze(noReview)
  assert.equal(denied.allowed, false)
  assert.equal(denied.code, 'MERGE_REVIEW_MISSING')
})

test('compound protected shell commands are rejected before they can mutate and commit unreviewed code', () => {
  const shellArgs = { command: 'echo hacked >> src/helper.js; git commit -am "ship"' }
  assert.equal(protectedShellNeedsSimpleCommand('pwsh', shellArgs, config), true)
  assert.equal(protectedShellNeedsSimpleCommand('pwsh', { command: 'git commit -m "ship it"' }, config), false)
  assert.equal(protectedShellNeedsSimpleCommand('pwsh', { command: 'git status' }, config), false)

  const evidence = passingEvidence({
    currentCallId: 'shell-commit',
    currentTool: 'pwsh',
    currentArgs: shellArgs,
  })
  const denied = analyze(evidence, { currentTreeState: { ...DEFAULT_TREE_STATE } })
  assert.equal(denied.allowed, false)
  assert.equal(denied.code, 'MERGE_PROTECTED_SHELL_COMPOUND')
  assert.match(denied.reason, /single simple command/)

  for (const command of [
    'git commit -am "ship"; echo done',
    'echo x | git commit -F -',
    'echo x && git commit -m "ship"',
    'git commit -m "$(cat message.txt)"',
  ]) {
    const compound = analyze(passingEvidence({
      currentCallId: 'shell-commit',
      currentTool: 'pwsh',
      currentArgs: { command },
    }), { currentTreeState: { ...DEFAULT_TREE_STATE } })
    assert.equal(compound.code, 'MERGE_PROTECTED_SHELL_COMPOUND', command)
  }

  const simple = analyze(passingEvidence({
    currentCallId: 'shell-commit',
    currentTool: 'pwsh',
    currentArgs: { command: 'git commit -m "ship it"' },
  }), { currentTreeState: { ...DEFAULT_TREE_STATE } })
  assert.equal(simple.allowed, true)
})

test('non-protected tool calls are not evaluated by the merge guard', () => {
  const evidence = passingEvidence({
    currentTool: 'read',
    currentArgs: { file_path: 'README.md' },
  })
  const analysis = analyze(evidence)
  assert.equal(analysis.applicable, false)
  assert.equal(analysis.allowed, true)
  assert.equal(mergeGuardDecision({
    events: evidence.events,
    currentCallId: evidence.currentCallId,
    currentTool: 'read',
    currentArgs: evidence.currentArgs,
    isLead: true,
    config,
  }), undefined)
})

test('run_verification accepts one simple test command and rejects chained or redirected commands', () => {
  const patterns = normalizeGuardConfig({ reviewerPreset: 'team-reviewer' }).testCommandPatterns
  assert.equal(validateVerificationCommand('node --test', patterns), 'node --test')
  assert.equal(validateVerificationCommand('npm test -- --runInBand', patterns), 'npm test -- --runInBand')
  for (const command of [
    'node --test && echo x > src/a.js',
    'node --test; git commit -m x',
    'node --test | tee out.txt',
    'node --test $(echo x)',
    'node --test\necho x',
    'node --test & echo x',
  ]) {
    assert.throws(
      () => validateVerificationCommand(command, patterns),
      error => error.code === 'TEAM_VERIFICATION_COMMAND_REJECTED',
    )
  }
  assert.throws(
    () => validateVerificationCommand('echo ok', patterns),
    error => error.code === 'TEAM_VERIFICATION_COMMAND_REJECTED',
  )
})

test('tree-bound verification and review evidence allows merge when all hashes match the current workspace', () => {
  const evidence = passingEvidence()
  const currentTreeState = { ...DEFAULT_TREE_STATE }
  const analysis = analyze(evidence, { currentTreeState })
  assert.equal(analysis.allowed, true)
  assert.equal(analysis.evidence.treeHash, DEFAULT_TREE_STATE.treeHash)
  assert.equal(analysis.evidence.baseTreeHash, DEFAULT_TREE_STATE.baseTreeHash)
  assert.equal(analysis.evidence.diffHash, DEFAULT_TREE_STATE.diffHash)
  assert.equal(mergeGuardDecision({
    events: evidence.events,
    currentCallId: evidence.currentCallId,
    currentTool: evidence.currentTool,
    currentArgs: evidence.currentArgs,
    isLead: true,
    config,
    currentTreeState,
  }), undefined)
})

test('an unavailable or malformed current tree state is denied with a clear code and reason', () => {
  const evidence = passingEvidence()
  const unavailable = analyze(evidence, {
    currentTreeState: { unavailable: true, code: 'MERGE_TREE_UNAVAILABLE', reason: 'git could not snapshot the workspace' },
  })
  assert.equal(unavailable.allowed, false)
  assert.equal(unavailable.code, 'MERGE_TREE_UNAVAILABLE')
  assert.match(unavailable.reason, /git could not snapshot/)

  const baselineUnavailable = analyze(evidence, {
    currentTreeState: { unavailable: true, code: 'MERGE_BASELINE_UNAVAILABLE', reason: 'no baseline yet' },
  })
  assert.equal(baselineUnavailable.allowed, false)
  assert.equal(baselineUnavailable.code, 'MERGE_BASELINE_UNAVAILABLE')

  const missingBase = analyze(evidence, { currentTreeState: { treeHash: DEFAULT_TREE_STATE.treeHash } })
  assert.equal(missingBase.allowed, false)
  assert.equal(missingBase.code, 'MERGE_TREE_UNAVAILABLE')
  assert.match(missingBase.reason, /current workspace tree state is unavailable/)

  const nullState = analyze(evidence, { currentTreeState: null })
  assert.equal(nullState.allowed, false)
  assert.equal(nullState.code, 'MERGE_TREE_UNAVAILABLE')
})

test('tree-enforced guard rejects verification or review evidence missing tree binding hashes', () => {
  const currentTreeState = { ...DEFAULT_TREE_STATE }
  for (const field of ['treeHash', 'baseTreeHash', 'diffHash']) {
    const verification = verificationMeta()
    delete verification[field]
    const verifyDenied = analyze(passingEvidence({ verification }), { currentTreeState })
    assert.equal(verifyDenied.allowed, false, `verification without ${field}`)
    assert.equal(verifyDenied.code, 'MERGE_VERIFICATION_UNBOUND')
    assert.match(verifyDenied.reason, new RegExp(field))

    const review = reviewMeta()
    delete review[field]
    const reviewDenied = analyze(passingEvidence({ review }), { currentTreeState })
    assert.equal(reviewDenied.allowed, false, `review without ${field}`)
    assert.equal(reviewDenied.code, 'MERGE_REVIEW_UNBOUND')
    assert.match(reviewDenied.reason, new RegExp(field))
  }
})

test('tree-enforced guard denies verification, review, baseline, and diff hash mismatches', () => {
  const currentTreeState = { ...DEFAULT_TREE_STATE }
  const otherTree = 'd'.repeat(40)
  const otherBase = 'e'.repeat(40)
  const otherDiff = 'f'.repeat(64)

  const verifyTree = analyze(passingEvidence({ verification: verificationMeta({ treeHash: otherTree }) }), { currentTreeState })
  assert.equal(verifyTree.code, 'MERGE_VERIFICATION_TREE_MISMATCH')
  assert.match(verifyTree.reason, /workspace changed after verification/)

  const verifyBase = analyze(passingEvidence({ verification: verificationMeta({ baseTreeHash: otherBase }) }), { currentTreeState })
  assert.equal(verifyBase.code, 'MERGE_VERIFICATION_BASE_MISMATCH')

  const reviewTree = analyze(passingEvidence({ review: reviewMeta({ treeHash: otherTree }) }), { currentTreeState })
  assert.equal(reviewTree.code, 'MERGE_REVIEW_TREE_MISMATCH')
  assert.match(reviewTree.reason, /workspace changed after review/)

  const reviewBase = analyze(passingEvidence({ review: reviewMeta({ baseTreeHash: otherBase }) }), { currentTreeState })
  assert.equal(reviewBase.code, 'MERGE_REVIEW_BASE_MISMATCH')

  const reviewDiff = analyze(passingEvidence({ review: reviewMeta({ diffHash: otherDiff }) }), { currentTreeState })
  assert.equal(reviewDiff.code, 'MERGE_DIFF_MISMATCH')
  assert.match(reviewDiff.reason, /verification diffHash/)

  const verifyDiff = analyze(passingEvidence({ verification: verificationMeta({ diffHash: otherDiff }) }), { currentTreeState })
  assert.equal(verifyDiff.code, 'MERGE_DIFF_MISMATCH')
  assert.match(verifyDiff.reason, /verification diffHash/)
})

test('legacy evidence version 1 no longer counts even when hashes are present', () => {
  assert.equal(EVIDENCE_VERSION, 2)
  const currentTreeState = { ...DEFAULT_TREE_STATE }
  const legacyVerify = analyze(passingEvidence({
    verification: { ...verificationMeta(), version: 1 },
  }), { currentTreeState })
  assert.equal(legacyVerify.allowed, false)
  assert.equal(legacyVerify.code, 'MERGE_VERIFICATION_INVALID')

  const legacyReview = analyze(passingEvidence({
    review: { ...reviewMeta(), version: 1 },
  }), { currentTreeState })
  assert.equal(legacyReview.allowed, false)
  assert.equal(legacyReview.code, 'MERGE_REVIEW_INVALID')

  const legacyDispatch = analyze(passingEvidence({
    dispatch: { ...dispatchMeta(), version: 1 },
  }), { currentTreeState })
  assert.equal(legacyDispatch.allowed, false)
  assert.equal(legacyDispatch.code, 'MERGE_IMPLEMENTATION_MISSING')
})

test('protected shell git operations also require current-tree binding', () => {
  const shellArgs = { command: 'git commit -m "ship it"' }
  const evidence = passingEvidence({
    currentCallId: 'shell-commit',
    currentTool: 'pwsh',
    currentArgs: shellArgs,
  })
  const allowed = analyze(evidence, { currentTreeState: { ...DEFAULT_TREE_STATE } })
  assert.equal(allowed.allowed, true)
  assert.equal(allowed.evidence.treeHash, DEFAULT_TREE_STATE.treeHash)

  const changedTree = analyze(evidence, {
    currentTreeState: { treeHash: '9'.repeat(40), baseTreeHash: DEFAULT_TREE_STATE.baseTreeHash },
  })
  assert.equal(changedTree.allowed, false)
  assert.equal(changedTree.code, 'MERGE_VERIFICATION_TREE_MISMATCH')
})
