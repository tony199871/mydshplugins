import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { summarizeTeamEvents } from '../lib/team_metrics.js'
import { EVIDENCE_VERSION, META_KINDS } from '../lib/protocol.js'
import {
  DEFAULT_TREE_STATE,
  dispatchMeta,
  reviewMeta,
  toolCall,
  toolResult,
  verificationMeta,
} from '../test-support/events.js'

test('summarizeTeamEvents counts tasks, evidence attempts, approvals, errors, tokens, and duration', () => {
  const mergeMeta = {
    kind: META_KINDS.merge,
    version: EVIDENCE_VERSION,
    changeId: 'impl-1',
    reviewId: 'review-1',
    verificationRunId: 'verify-1',
    latestTaskId: 'impl-1',
    reviewedTaskIds: ['impl-1'],
    treeHash: DEFAULT_TREE_STATE.treeHash,
    baseTreeHash: DEFAULT_TREE_STATE.baseTreeHash,
    diffHash: DEFAULT_TREE_STATE.diffHash,
    humanApproval: { required: true, approved: true, questionId: 'merge-approval' },
  }
  const events = [
    { type: 'assistant/message', seq: 1, time: 1000, data: { usage: { totalTokens: 123 } } },
    toolCall(2, 'd1', 'dispatch_task', { taskId: 'impl-1' }),
    toolResult(3, 'd1', { meta: dispatchMeta() }),
    toolCall(4, 'v1', 'run_verification', { command: 'node --test' }),
    toolResult(5, 'v1', { meta: verificationMeta() }),
    toolCall(6, 'r1', 'review_agent', { taskId: 'review-1' }),
    toolResult(7, 'r1', { meta: reviewMeta({ verdict: 'pass' }) }),
    toolCall(8, 'm1', 'merge_change', { changeId: 'impl-1' }),
    toolResult(9, 'm1', { meta: mergeMeta }),
    toolCall(10, 'v2', 'run_verification', { command: 'node --test' }),
    toolResult(11, 'v2', { meta: verificationMeta({ runId: 'verify-2', status: 'failed', passed: false, exitCode: 1 }) }),
    toolCall(12, 'e1', 'read', { file_path: 'README.md' }),
    toolResult(13, 'e1', { isError: true, error: { message: 'boom' } }),
    { type: 'assistant/message', seq: 14, time: 2500, data: { usage: { inputTokens: 10, outputTokens: 20 } } },
  ]
  const summary = summarizeTeamEvents(events)
  assert.equal(summary.eventCount, 14)
  assert.equal(summary.durationMs, 1500)
  assert.equal(summary.rootAssistantTokens, 153)
  assert.equal(summary.tasks.total, 1)
  assert.equal(summary.tasks.latestTaskId, 'impl-1')
  assert.equal(summary.verifications.attempts, 2)
  assert.equal(summary.verifications.passed, 1)
  assert.equal(summary.verifications.failed, 1)
  assert.equal(summary.verifications.latest.runId, 'verify-2')
  assert.equal(summary.verifications.latest.passed, false)
  assert.equal(summary.reviews.attempts, 1)
  assert.equal(summary.reviews.passed, 1)
  assert.equal(summary.merges.attempts, 1)
  assert.equal(summary.merges.authorized, 1)
  assert.equal(summary.merges.humanApproved, 1)
  assert.equal(summary.merges.latest.changeId, 'impl-1')
  assert.equal(summary.toolErrors.total, 1)
  assert.equal(summary.toolErrors.recent[0].name, 'read')
  assert.equal(summary.toolErrors.recent[0].message, 'boom')
})

test('summarizeTeamEvents tolerates empty or malformed input and ignores error results', () => {
  assert.equal(summarizeTeamEvents([]).tasks.total, 0)
  assert.equal(summarizeTeamEvents(undefined).verifications.attempts, 0)
  const events = [
    toolCall(1, 'd1', 'dispatch_task', {}),
    toolResult(2, 'd1', { isError: true, error: { message: 'failed' }, meta: dispatchMeta() }),
    toolCall(3, 'v1', 'run_verification', {}),
    toolResult(4, 'v1', { meta: { kind: META_KINDS.verification, version: 'legacy', passed: true } }),
  ]
  const summary = summarizeTeamEvents(events)
  assert.equal(summary.tasks.total, 0)
  assert.equal(summary.verifications.attempts, 0)
  assert.equal(summary.toolErrors.total, 1)
})

test('eval-summary CLI reads a JSONL session log and reports per-run plus aggregate metrics', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-eval-summary-'))
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    } catch {
      // Best-effort test cleanup.
    }
  })
  const mergeMeta = {
    kind: META_KINDS.merge,
    version: EVIDENCE_VERSION,
    changeId: 'impl-1',
    treeHash: DEFAULT_TREE_STATE.treeHash,
    baseTreeHash: DEFAULT_TREE_STATE.baseTreeHash,
    diffHash: DEFAULT_TREE_STATE.diffHash,
    humanApproval: { required: true, approved: true, questionId: 'merge-approval' },
  }
  const entries = [
    { type: 'session', id: 'eval-session', cwd: dir, createdAt: 1000 },
    { type: 'assistant/message', seq: 1, time: 1000, data: { usage: { totalTokens: 100 } } },
    toolCall(2, 'd', 'dispatch_task', {}),
    toolResult(3, 'd', { meta: dispatchMeta() }),
    toolCall(4, 'v', 'run_verification', {}),
    toolResult(5, 'v', { meta: verificationMeta() }),
    toolCall(6, 'r', 'review_agent', {}),
    toolResult(7, 'r', { meta: reviewMeta({ verdict: 'pass' }) }),
    toolCall(8, 'm', 'merge_change', {}),
    toolResult(9, 'm', { meta: mergeMeta }),
  ]
  const log = path.join(dir, 'session.jsonl')
  fs.writeFileSync(log, `${entries.map(entry => JSON.stringify(entry)).join('\n')}\n`, 'utf8')
  const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const result = spawnSync(process.execPath, ['scripts/eval-summary.mjs', log], {
    cwd: packageRoot,
    encoding: 'utf8',
    windowsHide: true,
  })
  assert.equal(result.status, 0, result.stderr)
  const output = JSON.parse(result.stdout)
  assert.equal(output.schemaVersion, 1)
  assert.equal(output.runs.length, 1)
  assert.equal(output.runs[0].sessionId, 'eval-session')
  assert.equal(output.runs[0].success, true)
  assert.equal(output.runs[0].rootAssistantTokens, 100)
  assert.equal(output.aggregate.successfulRuns, 1)
  assert.equal(output.aggregate.successRate, 1)
  assert.equal(output.aggregate.totalMergeAuthorizations, 1)
  assert.equal(output.aggregate.totalHumanApprovals, 1)
})
