import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

import {
  acquireRootLease,
  evidenceDirectory,
  pruneStateCache,
  rootStateFileName,
  stateDirectory,
  worktreesDirectory,
} from '../lib/durable_state.js'
import { sha256Hex } from '../lib/workspace_evidence.js'

/** @param {string} target @param {number} time */
function setMtime(target, time) {
  fs.utimesSync(target, new Date(time), new Date(time))
}

test('pruneStateCache removes only expired state, stale worktrees, and unreferenced old shadow repos', (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-team-gc-'))
  t.after(() => {
    try {
      fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    } catch {
      // Best-effort test cleanup.
    }
  })
  const now = Date.now()
  const old = now - 40 * 24 * 60 * 60 * 1000
  const fresh = now - 1_000
  const workspaceA = path.join(stateDir, 'ws-a')
  const workspaceB = path.join(stateDir, 'ws-b')
  const stateDirPath = stateDirectory(stateDir)
  const evidenceDirPath = evidenceDirectory(stateDir)
  const worktreeDirPath = worktreesDirectory(stateDir)
  fs.mkdirSync(stateDirPath, { recursive: true })
  fs.mkdirSync(evidenceDirPath, { recursive: true })
  fs.mkdirSync(worktreeDirPath, { recursive: true })

  const oldState = path.join(stateDirPath, rootStateFileName('root-old'))
  const freshState = path.join(stateDirPath, rootStateFileName('root-fresh'))
  fs.writeFileSync(oldState, JSON.stringify({ workspaceRoot: workspaceA }), 'utf8')
  fs.writeFileSync(freshState, JSON.stringify({ workspaceRoot: workspaceB }), 'utf8')
  setMtime(oldState, old)
  setMtime(freshState, fresh)
  const oldTemp = path.join(stateDirPath, 'crashed-write.tmp')
  const freshTemp = path.join(stateDirPath, 'live-write.tmp')
  fs.writeFileSync(oldTemp, 'partial', 'utf8')
  fs.writeFileSync(freshTemp, 'partial', 'utf8')
  setMtime(oldTemp, old)
  setMtime(freshTemp, fresh)

  const hash = workspace => sha256Hex(process.platform === 'win32' ? workspace.toLowerCase() : workspace).slice(0, 24)
  const referencedRepo = path.join(evidenceDirPath, `shadow-${hash(workspaceB)}.git`)
  const oldUnreferencedRepo = path.join(evidenceDirPath, `shadow-${hash(workspaceA)}.git`)
  const freshUnreferencedRepo = path.join(evidenceDirPath, `shadow-${'f'.repeat(24)}.git`)
  const staleOtherRepo = path.join(evidenceDirPath, `shadow-${'a'.repeat(24)}.git`)
  for (const dir of [referencedRepo, oldUnreferencedRepo, freshUnreferencedRepo, staleOtherRepo]) {
    fs.mkdirSync(dir, { recursive: true })
  }
  setMtime(referencedRepo, old)
  setMtime(oldUnreferencedRepo, old)
  setMtime(freshUnreferencedRepo, fresh)
  setMtime(staleOtherRepo, old)
  fs.writeFileSync(path.join(evidenceDirPath, 'unrelated.txt'), 'keep', 'utf8')

  const oldWorktree = path.join(worktreeDirPath, 'old-wt')
  const freshWorktree = path.join(worktreeDirPath, 'fresh-wt')
  const activeOldWorktree = path.join(worktreeDirPath, 'active-wt')
  for (const dir of [oldWorktree, freshWorktree, activeOldWorktree]) fs.mkdirSync(dir, { recursive: true })
  setMtime(oldWorktree, old)
  setMtime(freshWorktree, fresh)
  setMtime(activeOldWorktree, old)

  const summary = pruneStateCache(stateDir, {
    now,
    retentionDays: 30,
    worktreeRetentionMs: 24 * 60 * 60 * 1000,
    activeWorktrees: [activeOldWorktree],
  })
  assert.deepEqual(summary.stateFilesRemoved, [oldState])
  assert.deepEqual(summary.tempFilesRemoved, [oldTemp])
  assert.deepEqual(summary.worktreesRemoved, [oldWorktree])
  assert.deepEqual([...summary.shadowRepositoriesRemoved].sort(), [oldUnreferencedRepo, staleOtherRepo].sort())
  assert.deepEqual(summary.errors, [])
  assert.equal(fs.existsSync(oldState), false)
  assert.equal(fs.existsSync(freshState), true, 'fresh state is kept')
  assert.equal(fs.existsSync(oldTemp), false)
  assert.equal(fs.existsSync(freshTemp), true)
  assert.equal(fs.existsSync(oldWorktree), false)
  assert.equal(fs.existsSync(freshWorktree), true)
  assert.equal(fs.existsSync(activeOldWorktree), true, 'an explicitly active worktree is protected')
  assert.equal(fs.existsSync(referencedRepo), true, 'a repo referenced by fresh state is kept')
  assert.equal(fs.existsSync(oldUnreferencedRepo), false)
  assert.equal(fs.existsSync(freshUnreferencedRepo), true)
  assert.equal(fs.existsSync(path.join(evidenceDirPath, 'unrelated.txt')), true)
})

test('pruneStateCache is a no-op when retentionDays is 0', (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-team-gc-off-'))
  t.after(() => {
    try {
      fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    } catch {
      // Best-effort test cleanup.
    }
  })
  const stateFile = path.join(stateDirectory(stateDir), rootStateFileName('root-old'))
  fs.mkdirSync(stateDirectory(stateDir), { recursive: true })
  fs.writeFileSync(stateFile, JSON.stringify({ workspaceRoot: stateDir }), 'utf8')
  setMtime(stateFile, Date.now() - 400 * 24 * 60 * 60 * 1000)
  const summary = pruneStateCache(stateDir, { retentionDays: 0 })
  assert.deepEqual(summary.stateFilesRemoved, [])
  assert.equal(fs.existsSync(stateFile), true)
})

test('root leases reject a live concurrent owner, release cleanly, and reclaim dead or stale locks', (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-team-lock-'))
  t.after(() => {
    try {
      fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    } catch {
      // Best-effort test cleanup.
    }
  })
  const rootId = 'root-lock'
  const first = acquireRootLease(stateDir, rootId)
  assert.equal(fs.existsSync(first.file), true)
  assert.throws(
    () => acquireRootLease(stateDir, rootId),
    error => error.code === 'TEAM_STATE_LOCKED' && /locked by another live plugin instance/.test(error.message),
    'a live owner (including a second Service in this process) must block concurrent writers',
  )
  const otherRoot = acquireRootLease(stateDir, 'root-other')
  otherRoot.release()
  assert.equal(fs.existsSync(otherRoot.file), false)
  first.release()
  assert.equal(fs.existsSync(first.file), false)
  const reacquired = acquireRootLease(stateDir, rootId)
  reacquired.release()

  // A lock owned by a dead PID is reclaimed immediately even if its timestamp is fresh.
  const exited = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { windowsHide: true })
  assert.ok(exited.pid > 0)
  fs.mkdirSync(path.dirname(first.file), { recursive: true })
  fs.writeFileSync(first.file, JSON.stringify({ rootId, pid: exited.pid, acquiredAt: Date.now(), token: 'dead' }), 'utf8')
  const reclaimed = acquireRootLease(stateDir, rootId)
  assert.equal(fs.existsSync(first.file), true)
  reclaimed.release()

  // An unreadable fresh lock is not stolen; once old enough it is reclaimed.
  fs.writeFileSync(first.file, 'not-json', 'utf8')
  assert.throws(() => acquireRootLease(stateDir, rootId), error => error.code === 'TEAM_STATE_LOCKED')
  setMtime(first.file, Date.now() - 25 * 60 * 60 * 1000)
  const recovered = acquireRootLease(stateDir, rootId)
  recovered.release()
  assert.equal(fs.existsSync(first.file), false)
})

test('release does not remove a lock file taken over by another owner', (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-team-lock-token-'))
  t.after(() => {
    try {
      fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    } catch {
      // Best-effort test cleanup.
    }
  })
  const lease = acquireRootLease(stateDir, 'root-token')
  const original = JSON.parse(fs.readFileSync(lease.file, 'utf8'))
  fs.writeFileSync(lease.file, JSON.stringify({ ...original, token: 'another-owner', pid: deadPidForTest() }), 'utf8')
  lease.release()
  assert.equal(fs.existsSync(lease.file), true, 'a lease must not release a lock whose token changed')
})

function deadPidForTest() {
  const exited = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { windowsHide: true })
  return exited.pid
}
