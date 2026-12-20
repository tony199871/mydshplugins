/**
 * Pure, side-effect-free summaries of software-team evidence in a Session log.
 * Used by the read-only team_status tool and the offline eval summary script.
 */

import { EVIDENCE_VERSION, META_KINDS, TOOL_NAMES } from './protocol.js'
import { isPlainObject } from './schema.js'

/** @param {unknown} value */
function nonEmpty(value) {
  return typeof value === 'string' && value.length > 0
}

/**
 * @param {readonly any[]} events
 */
export function summarizeTeamEvents(events) {
  const list = Array.isArray(events) ? events : []
  /** @type {Map<string, any>} */
  const callsById = new Map()
  /** @type {any[]} */
  const calls = []
  /** @type {Map<string, any>} */
  const resultsById = new Map()
  /** @type {any[]} */
  const results = []
  let rootAssistantTokens = 0
  let minTime = Infinity
  let maxTime = -Infinity
  for (const event of list) {
    if (Number.isFinite(event?.time)) {
      minTime = Math.min(minTime, event.time)
      maxTime = Math.max(maxTime, event.time)
    }
    if (event?.type === 'assistant/message') {
      const usage = event.data?.usage
      if (isPlainObject(usage)) {
        const tokens = Number.isFinite(usage.totalTokens)
          ? usage.totalTokens
          : (Number.isFinite(usage.inputTokens) ? usage.inputTokens : 0) + (Number.isFinite(usage.outputTokens) ? usage.outputTokens : 0)
        if (Number.isFinite(tokens) && tokens > 0) rootAssistantTokens += tokens
      }
    } else if (event?.type === 'tool/call' && isPlainObject(event.data) && nonEmpty(event.data.callId)) {
      const call = {
        seq: Number(event.seq),
        callId: String(event.data.callId),
        name: String(event.data.name ?? ''),
      }
      calls.push(call)
      callsById.set(call.callId, call)
    } else if (event?.type === 'tool/result' && isPlainObject(event.data)) {
      const message = isPlainObject(event.data.message) ? event.data.message : {}
      if (!nonEmpty(message.toolCallId)) continue
      const result = {
        seq: Number(event.seq),
        callId: String(message.toolCallId),
        isError: message.isError === true,
        meta: isPlainObject(event.data.meta) ? event.data.meta : undefined,
        error: event.data.error,
      }
      results.push(result)
      resultsById.set(result.callId, result)
    }
  }

  const tasks = []
  const verificationAttempts = []
  const reviewAttempts = []
  const mergeAttempts = []
  for (const result of results) {
    const call = callsById.get(result.callId)
    if (call === undefined || result.isError === true) continue
    const meta = result.meta
    if (!isPlainObject(meta) || meta.version !== EVIDENCE_VERSION) continue
    if (meta.kind === META_KINDS.dispatch && call.name === TOOL_NAMES.dispatch) {
      tasks.push({
        taskId: meta.taskId,
        role: meta.role,
        outcome: meta.outcome,
        taskStatus: meta.taskStatus,
        childId: meta.childId,
      })
    } else if (meta.kind === META_KINDS.verification && call.name === TOOL_NAMES.verify) {
      verificationAttempts.push({
        seq: result.seq,
        runId: meta.runId,
        status: meta.status,
        passed: meta.passed === true,
        exitCode: Number.isInteger(meta.exitCode) ? meta.exitCode : null,
        timedOut: meta.timedOut === true,
        command: meta.command,
        treeHash: meta.treeHash,
        baseTreeHash: meta.baseTreeHash,
        diffHash: meta.diffHash,
      })
    } else if (meta.kind === META_KINDS.review && call.name === TOOL_NAMES.review) {
      reviewAttempts.push({
        seq: result.seq,
        reviewId: meta.reviewId,
        verdict: meta.verdict,
        summary: typeof meta.summary === 'string' ? meta.summary : undefined,
        findings: Array.isArray(meta.findings) ? meta.findings.length : undefined,
        treeHash: meta.treeHash,
        baseTreeHash: meta.baseTreeHash,
        diffHash: meta.diffHash,
        changedFiles: Array.isArray(meta.changedFiles) ? meta.changedFiles.length : undefined,
        inspectedFiles: Array.isArray(meta.inspectedFiles) ? meta.inspectedFiles.length : undefined,
        diffTruncated: meta.diffTruncated === true,
      })
    } else if (meta.kind === META_KINDS.merge && call.name === TOOL_NAMES.merge) {
      mergeAttempts.push({
        seq: result.seq,
        changeId: meta.changeId,
        treeHash: meta.treeHash,
        baseTreeHash: meta.baseTreeHash,
        diffHash: meta.diffHash,
        humanApproved: meta.humanApproval?.approved === true,
      })
    }
  }

  const verificationPassed = verificationAttempts.filter(item => item.passed).length
  const reviewPassed = reviewAttempts.filter(item => item.verdict === 'pass').length
  const mergeAuthorized = mergeAttempts.filter(item => nonEmpty(item.changeId)).length
  const humanApproved = mergeAttempts.filter(item => item.humanApproved).length
  const latestVerification = verificationAttempts.at(-1)
  const latestReview = reviewAttempts.at(-1)
  const latestMerge = mergeAttempts.at(-1)
  const recentErrors = results
    .filter(result => result.isError === true)
    .slice(-10)
    .map(result => ({
      seq: result.seq,
      name: callsById.get(result.callId)?.name,
      message: typeof result.error?.message === 'string' ? result.error.message.slice(0, 300) : undefined,
    }))
  return {
    eventCount: list.length,
    durationMs: Number.isFinite(minTime) && Number.isFinite(maxTime) ? Math.max(0, maxTime - minTime) : null,
    rootAssistantTokens,
    tasks: {
      total: tasks.length,
      completed: tasks.filter(task => task.taskStatus === 'completed').length,
      taskIds: tasks.map(task => task.taskId),
      latestTaskId: tasks.at(-1)?.taskId,
    },
    verifications: {
      attempts: verificationAttempts.length,
      passed: verificationPassed,
      failed: verificationAttempts.length - verificationPassed,
      latest: latestVerification,
    },
    reviews: {
      attempts: reviewAttempts.length,
      passed: reviewPassed,
      changesRequested: reviewAttempts.length - reviewPassed,
      latest: latestReview,
    },
    merges: {
      attempts: mergeAttempts.length,
      authorized: mergeAuthorized,
      humanApproved,
      latest: latestMerge,
    },
    toolErrors: {
      total: results.filter(result => result.isError === true).length,
      recent: recentErrors,
    },
  }
}

export default summarizeTeamEvents
