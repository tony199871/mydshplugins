import {
  EVIDENCE_VERSION,
  META_KINDS,
  TOOL_NAMES,
} from '../lib/protocol.js'

/** Stable fake tree hashes for unit fixtures; workspace-evidence tests use real git hashes. */
export const DEFAULT_TREE_STATE = Object.freeze({
  treeHash: 'a'.repeat(40),
  baseTreeHash: 'b'.repeat(40),
  diffHash: 'c'.repeat(64),
})

export function toolCall(seq, callId, name, args = {}) {
  return {
    type: 'tool/call',
    seq,
    data: {
      turn: 1,
      step: 1,
      callId,
      name,
      arguments: typeof args === 'string' ? args : JSON.stringify(args),
    },
  }
}

export function toolResult(seq, callId, { isError = false, meta, content = [], error } = {}) {
  return {
    type: 'tool/result',
    seq,
    data: {
      turn: 1,
      step: 1,
      message: {
        role: 'tool',
        toolCallId: callId,
        content,
        ...(isError ? { isError: true } : {}),
      },
      ...(meta === undefined ? {} : { meta }),
      ...(error === undefined ? {} : { error }),
    },
  }
}

export function dispatchMeta({
  taskId = 'impl-1',
  role = 'implementer',
  outcome = 'completed',
  childId = 'child-impl',
  taskStatus = 'completed',
} = {}) {
  return {
    kind: META_KINDS.dispatch,
    version: EVIDENCE_VERSION,
    taskId,
    role,
    outcome,
    taskStatus,
    childId,
  }
}

export function verificationMeta({
  runId = 'verify-1',
  status = 'passed',
  passed = true,
  exitCode = 0,
  timedOut = false,
  command = 'node --test',
  shellTool = 'pwsh',
  treeHash = DEFAULT_TREE_STATE.treeHash,
  baseTreeHash = DEFAULT_TREE_STATE.baseTreeHash,
  diffHash = DEFAULT_TREE_STATE.diffHash,
  outputExcerpt = 'tests 59\npass 59\n',
} = {}) {
  return {
    kind: META_KINDS.verification,
    version: EVIDENCE_VERSION,
    runId,
    status,
    passed,
    exitCode,
    timedOut,
    command,
    shellTool,
    treeHash,
    baseTreeHash,
    diffHash,
    outputExcerpt,
  }
}

export function reviewMeta({
  reviewId = 'review-1',
  taskId = 'review-task',
  verdict = 'pass',
  reviewerChildId = 'child-review',
  reviewerTools = ['grep', 'structured_output'],
  readOnlyAudit = true,
  reviewedTaskIds = ['impl-1'],
  latestTaskId = 'impl-1',
  reviewerPreset = 'team-reviewer',
  treeHash = DEFAULT_TREE_STATE.treeHash,
  baseTreeHash = DEFAULT_TREE_STATE.baseTreeHash,
  diffHash = DEFAULT_TREE_STATE.diffHash,
  changedFiles = ['src/a.js'],
  inspectedFiles = ['src/a.js'],
  diffTruncated = false,
  verificationRunId,
} = {}) {
  return {
    kind: META_KINDS.review,
    version: EVIDENCE_VERSION,
    reviewId,
    taskId,
    verdict,
    reviewerChildId,
    reviewerTools,
    readOnlyAudit,
    reviewedTaskIds,
    latestTaskId,
    reviewerPreset,
    treeHash,
    baseTreeHash,
    diffHash,
    changedFiles,
    inspectedFiles,
    diffTruncated,
    ...(verificationRunId === undefined ? {} : { verificationRunId }),
  }
}

/**
 * Build a complete, passing evidence chain.
 * @param {object} [options]
 */
export function passingEvidence({
  dispatch = dispatchMeta(),
  verification = verificationMeta(),
  review = reviewMeta(),
  withVerification = true,
  withReview = true,
  currentCallId = 'merge-call',
  currentTool = TOOL_NAMES.merge,
  currentArgs = { changeId: dispatch.taskId },
} = {}) {
  const events = []
  let seq = 1
  events.push(toolCall(seq++, 'dispatch-call', TOOL_NAMES.dispatch, {
    role: dispatch.role,
    taskId: dispatch.taskId,
    taskSpec: 'Implement the change',
    completionCriteria: 'Tests pass',
  }))
  events.push(toolResult(seq++, 'dispatch-call', { meta: dispatch }))
  let verifyCallId
  if (withVerification) {
    verifyCallId = 'verify-call'
    events.push(toolCall(seq++, verifyCallId, TOOL_NAMES.verify, { command: verification.command }))
    events.push(toolResult(seq++, verifyCallId, { meta: verification }))
  }
  let reviewCallId
  if (withReview) {
    reviewCallId = 'review-call'
    events.push(toolCall(seq++, reviewCallId, TOOL_NAMES.review, {
      taskId: review.taskId,
      dependsOn: review.reviewedTaskIds,
    }))
    events.push(toolResult(seq++, reviewCallId, { meta: review }))
  }
  events.push(toolCall(seq++, currentCallId, currentTool, currentArgs))
  return {
    events,
    seq,
    currentCallId,
    currentTool,
    currentArgs,
    dispatch,
    verification,
    review,
  }
}
