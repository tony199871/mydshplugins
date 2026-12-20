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

function writeSuccessfulTeamLog(file) {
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
  const entries = [
    { type: 'session', id: 'team-run', cwd: 'fixture', createdAt: 1000 },
    { type: 'assistant/message', seq: 1, time: 1000, data: { usage: { totalTokens: 100 } } },
    toolCall(2, 'd', 'dispatch_task', {}),
    toolResult(3, 'd', { meta: dispatchMeta() }),
    toolCall(4, 'v', 'run_verification', {}),
    toolResult(5, 'v', { meta: verificationMeta() }),
    toolCall(6, 'r', 'review_agent', {}),
    toolResult(7, 'r', { meta: reviewMeta({ verdict: 'pass' }) }),
    toolCall(8, 'm', 'merge_change', {}),
    toolResult(9, 'm', { meta: mergeMeta }),
    { type: 'assistant/message', seq: 10, time: 2500, data: { usage: { totalTokens: 50 } } },
  ]
  fs.writeFileSync(file, `${entries.map(entry => JSON.stringify(entry)).join('\n')}\n`, 'utf8')
}

test('summarizeTeamEvents exposes the fields eval-compare relies on', () => {
  const summary = summarizeTeamEvents([])
  assert.equal(summary.rootAssistantTokens, 0)
  assert.equal(summary.merges.authorized, 0)
  assert.equal(summary.verifications.attempts, 0)
})

test('eval-compare CLI computes pass@1, pass@k, token cost, rework, and deltas for both arms', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-eval-compare-'))
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    } catch {
      // Best-effort test cleanup.
    }
  })
  fs.mkdirSync(path.join(dir, 'logs'))
  writeSuccessfulTeamLog(path.join(dir, 'logs', 'team-a.jsonl'))
  writeSuccessfulTeamLog(path.join(dir, 'logs', 'team-b.jsonl'))
  const manifest = {
    name: 'synthetic-compare',
    tasks: [
      {
        id: 'task-1',
        single: [
          { success: true, tokens: 1_000, durationMs: 500 },
          { success: false, tokens: 1_200, durationMs: 700, rework: 1 },
        ],
        team: ['logs/team-a.jsonl', 'logs/team-b.jsonl'],
      },
    ],
  }
  const manifestPath = path.join(dir, 'manifest.json')
  fs.writeFileSync(manifestPath, JSON.stringify(manifest), 'utf8')
  const outPath = path.join(dir, 'result.json')
  const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const result = spawnSync(process.execPath, ['scripts/eval-compare.mjs', '--manifest', manifestPath, '--out', outPath], {
    cwd: packageRoot,
    encoding: 'utf8',
    windowsHide: true,
  })
  assert.equal(result.status, 0, result.stderr)
  const output = JSON.parse(fs.readFileSync(outPath, 'utf8'))
  assert.equal(output.schemaVersion, 1)
  assert.equal(output.name, 'synthetic-compare')
  assert.equal(output.single.tasks, 1)
  assert.equal(output.single.trials, 2)
  assert.equal(output.single.successes, 1)
  assert.equal(output.single.passAt1, 0.5)
  assert.equal(output.single.passAtK, 0)
  assert.equal(output.single.k, 2)
  assert.equal(output.single.totalTokens, 2_200)
  assert.equal(output.single.tokensPerSuccess, 2_200)
  assert.equal(output.single.rework, 1)
  assert.equal(output.team.trials, 2)
  assert.equal(output.team.successes, 2)
  assert.equal(output.team.passAt1, 1)
  assert.equal(output.team.passAtK, 1)
  assert.equal(output.team.totalTokens, 300, 'team log root usage is 150 per trial')
  assert.equal(output.team.tokensPerSuccess, 150)
  assert.equal(output.team.humanApprovals, 2)
  assert.equal(output.delta.passAt1, 0.5)
  assert.equal(output.delta.passAtK, 1)
  assert.equal(output.delta.totalTokens, -1_900)
  assert.ok(output.note.includes('tokensSpent'))
  assert.equal(output.team.perTask[0].id, 'task-1')
})
