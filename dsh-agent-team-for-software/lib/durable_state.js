/**
 * Durable Team Lead state: baseline metadata and the task/cost ledger.
 *
 * The state file is a plugin-owned cache under the DSH cache directory. It is
 * written atomically after baseline capture and ledger changes, and read back
 * when a reloaded Service has no in-memory baseline. Evidence itself remains in
 * the Session log; this file lets the new Service recover the baseline objects
 * and the task/cost accounting needed to continue the same Team Lead.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

import { TeamError } from './errors.js'
import { isPlainObject } from './schema.js'
import { sha256Hex } from './workspace_evidence.js'

export const DURABLE_STATE_SCHEMA_VERSION = 1
export const STATE_DIR_NAME = 'state'
export const EVIDENCE_DIR_NAME = 'evidence'
export const WORKTREES_DIR_NAME = 'worktrees'
export const LOCKS_DIR_NAME = 'locks'
export const ARTIFACTS_DIR_NAME = 'artifacts'
export const EXPORTS_DIR_NAME = 'exports'

const TREE_HASH_PATTERN = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i

/** @param {string} message @param {Record<string, unknown>} [details] */
function invalidState(message, details = {}) {
  return new TeamError(
    `Durable team state is invalid: ${message}. Refusing to reset or guess: start a new Team Lead Session if the state cannot be recovered.`,
    'TEAM_STATE_INVALID',
    details,
  )
}

/** Default plugin cache directory. Uses DSH_HOME when the Host sets it. @returns {string} */
export function defaultStateDir() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'cache', 'agent-team-for-software')
}

/**
 * Resolve the configured stateDir. Empty means the DSH cache default; a
 * non-empty value must be an absolute path. Never resolves against process.cwd().
 * @param {unknown} value
 */
export function resolveStateDir(value) {
  if (typeof value !== 'string') {
    throw new TeamError('stateDir must be an absolute directory path or empty for the default DSH cache directory', 'TEAM_CONFIG_INVALID', { stateDir: value })
  }
  const trimmed = value.trim()
  if (trimmed.length === 0) return defaultStateDir()
  if (!path.isAbsolute(trimmed)) {
    throw new TeamError(
      `stateDir must be an absolute directory path or empty for the default DSH cache directory; received "${value}"`,
      'TEAM_CONFIG_INVALID',
      { stateDir: value },
    )
  }
  return path.normalize(trimmed)
}

/** @param {string} stateDir */
export function stateDirectory(stateDir) {
  return path.join(stateDir, STATE_DIR_NAME)
}

/** @param {string} stateDir */
export function evidenceDirectory(stateDir) {
  return path.join(stateDir, EVIDENCE_DIR_NAME)
}

/** @param {string} stateDir */
export function worktreesDirectory(stateDir) {
  return path.join(stateDir, WORKTREES_DIR_NAME)
}

/** @param {string} stateDir */
export function locksDirectory(stateDir) {
  return path.join(stateDir, LOCKS_DIR_NAME)
}

/** @param {string} stateDir */
export function artifactsDirectory(stateDir) {
  return path.join(stateDir, ARTIFACTS_DIR_NAME)
}

/** @param {string} stateDir */
export function exportsDirectory(stateDir) {
  return path.join(stateDir, EXPORTS_DIR_NAME)
}

/**
 * State files are keyed by a hash of the root id so arbitrary Session ids never
 * become path components.
 * @param {string} rootId
 */
export function rootStateFileName(rootId) {
  return `${sha256Hex(rootId)}.json`
}

/** @param {string} stateDir @param {string} rootId */
export function rootStateFile(stateDir, rootId) {
  return path.join(stateDirectory(stateDir), rootStateFileName(rootId))
}

/** @param {unknown} value */
function nonNegativeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/** @param {unknown} value */
function nonNegativeInteger(value) {
  return Number.isSafeInteger(value) && /** @type {number} */ (value) >= 0
}

/**
 * Serialize the in-memory root state. `ledgerState` is `TeamLedger.stateOf(rootId)`.
 * @param {{ rootId: string, workspaceRoot: string, baseTreeHash: string, capturedAt: number, ledgerState: any, previous?: any }} input
 */
export function buildRootState({ rootId, workspaceRoot, baseTreeHash, capturedAt, ledgerState, previous }) {
  const taskOrder = Array.isArray(ledgerState.taskOrder) ? [...ledgerState.taskOrder] : []
  const tasks = []
  for (const taskId of taskOrder) {
    const task = ledgerState.tasks?.get?.(taskId)
    if (task !== undefined) tasks.push(task)
  }
  return {
    schemaVersion: DURABLE_STATE_SCHEMA_VERSION,
    rootId,
    workspaceRoot,
    baseTreeHash,
    capturedAt: Number.isFinite(capturedAt) ? capturedAt : Date.now(),
    updatedAt: Date.now(),
    ...(previous?.workspaceRoot !== undefined && previous.workspaceRoot !== workspaceRoot
      ? { previousWorkspaceRoot: previous.workspaceRoot }
      : {}),
    ledger: {
      members: ledgerState.members,
      active: ledgerState.active,
      tokensSpent: ledgerState.tokensSpent,
      chargedByMember: [...(ledgerState.chargedByMember?.entries?.() ?? [])],
      tasks,
      taskOrder,
    },
  }
}

/**
 * Validate a parsed state document. Throws TEAM_STATE_INVALID on any shape or
 * consistency problem; never repairs or guesses.
 * @param {unknown} value
 * @param {string} [expectedRootId]
 */
export function validateRootState(value, expectedRootId) {
  if (!isPlainObject(value)) throw invalidState('state document is not an object')
  if (value.schemaVersion !== DURABLE_STATE_SCHEMA_VERSION) {
    throw invalidState(`unsupported schemaVersion ${String(value.schemaVersion)}`, { schemaVersion: value.schemaVersion })
  }
  if (typeof value.rootId !== 'string' || value.rootId.length === 0) throw invalidState('rootId is missing')
  if (expectedRootId !== undefined && value.rootId !== expectedRootId) {
    throw invalidState('rootId does not match this Team Lead', { expectedRootId, rootId: value.rootId })
  }
  if (typeof value.workspaceRoot !== 'string' || !path.isAbsolute(value.workspaceRoot)) {
    throw invalidState('workspaceRoot must be an absolute path')
  }
  if (typeof value.baseTreeHash !== 'string' || !TREE_HASH_PATTERN.test(value.baseTreeHash)) {
    throw invalidState('baseTreeHash is not a valid git tree hash')
  }
  if (!nonNegativeInteger(value.capturedAt)) throw invalidState('capturedAt is invalid')
  if (!isPlainObject(value.ledger)) throw invalidState('ledger is missing')
  const ledger = value.ledger
  if (!nonNegativeInteger(ledger.members)) throw invalidState('ledger.members is invalid')
  if (!nonNegativeInteger(ledger.active)) throw invalidState('ledger.active is invalid')
  if (!nonNegativeNumber(ledger.tokensSpent)) throw invalidState('ledger.tokensSpent is invalid')
  if (!Array.isArray(ledger.chargedByMember)) throw invalidState('ledger.chargedByMember is invalid')
  const chargedByMember = []
  for (const entry of ledger.chargedByMember) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || entry[0].length === 0 || !nonNegativeNumber(entry[1])) {
      throw invalidState('ledger.chargedByMember contains an invalid entry')
    }
    chargedByMember.push([entry[0], entry[1]])
  }
  if (!Array.isArray(ledger.tasks)) throw invalidState('ledger.tasks is invalid')
  if (!Array.isArray(ledger.taskOrder)) throw invalidState('ledger.taskOrder is invalid')
  if (ledger.taskOrder.some(id => typeof id !== 'string' || id.length === 0)) {
    throw invalidState('ledger.taskOrder contains an invalid task id')
  }
  if (new Set(ledger.taskOrder).size !== ledger.taskOrder.length) {
    throw invalidState('ledger.taskOrder contains duplicate task ids')
  }
  const tasks = new Map()
  for (const task of ledger.tasks) {
    if (!isPlainObject(task)) throw invalidState('ledger.tasks contains a non-object task')
    if (typeof task.taskId !== 'string' || task.taskId.length === 0) throw invalidState('a task is missing taskId')
    if (tasks.has(task.taskId)) throw invalidState(`duplicate task id "${task.taskId}"`)
    if (typeof task.role !== 'string' || task.role.length === 0) throw invalidState(`task "${task.taskId}" is missing role`)
    if (typeof task.outcome !== 'string' || task.outcome.length === 0) throw invalidState(`task "${task.taskId}" is missing outcome`)
    if (task.taskStatus !== 'completed') throw invalidState(`task "${task.taskId}" has invalid taskStatus`)
    if (!isPlainObject(task.output)) throw invalidState(`task "${task.taskId}" is missing structured output`)
    if (task.dependsOn !== undefined && (!Array.isArray(task.dependsOn) || task.dependsOn.some(id => typeof id !== 'string'))) {
      throw invalidState(`task "${task.taskId}" has invalid dependsOn`)
    }
    tasks.set(task.taskId, task)
  }
  if (tasks.size !== ledger.taskOrder.length) {
    throw invalidState('ledger.tasks and ledger.taskOrder disagree')
  }
  for (const id of ledger.taskOrder) {
    if (!tasks.has(id)) throw invalidState(`ledger.taskOrder references missing task "${id}"`)
  }
  if (ledger.members < tasks.size) throw invalidState('ledger.members is smaller than the recorded task count')
  const chargedTotal = chargedByMember.reduce((sum, entry) => sum + entry[1], 0)
  if (chargedTotal > ledger.tokensSpent + 1e-6) throw invalidState('ledger.chargedByMember exceeds tokensSpent')
  return {
    ...value,
    ledger: {
      members: ledger.members,
      active: ledger.active,
      tokensSpent: ledger.tokensSpent,
      chargedByMember,
      tasks: ledger.taskOrder.map(id => tasks.get(id)),
      taskOrder: [...ledger.taskOrder],
    },
  }
}

/**
 * Read one root state file. Returns undefined only when the file does not
 * exist; unreadable or corrupt files throw TEAM_STATE_INVALID.
 * @param {string} stateDir
 * @param {string} rootId
 */
export function readRootState(stateDir, rootId) {
  const file = rootStateFile(stateDir, rootId)
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw invalidState(`cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`, { file })
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw invalidState(`cannot parse ${file}: ${error instanceof Error ? error.message : String(error)}`, { file })
  }
  return validateRootState(parsed, rootId)
}

/**
 * Atomically write one root state file. Throws TEAM_STATE_PERSIST_FAILED on
 * any filesystem failure.
 * @param {string} stateDir
 * @param {Record<string, any>} state
 */
export function writeRootState(stateDir, state) {
  const directory = stateDirectory(stateDir)
  const file = rootStateFile(stateDir, state.rootId)
  const temporary = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`
  try {
    fs.mkdirSync(directory, { recursive: true })
    fs.writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    fs.renameSync(temporary, file)
    return file
  } catch (error) {
    try {
      fs.rmSync(temporary, { force: true })
    } catch {
      // Best-effort cleanup of the temporary file.
    }
    throw new TeamError(
      `Durable team state could not be written to "${file}": ${error instanceof Error ? error.message : String(error)}`,
      'TEAM_STATE_PERSIST_FAILED',
      { file },
    )
  }
}

/** @param {unknown} pid */
function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM means the process exists but belongs to another user.
    return error?.code === 'EPERM'
  }
}

/**
 * Acquire a per-root, cross-process lease under `<stateDir>/locks/`. The lease
 * is held for the lifetime of the Service that owns the Team Lead state and
 * makes concurrent writers fail closed instead of overwriting each other's
 * ledger/baseline. Locks owned by a dead process are reclaimed; a lock whose
 * PID is still alive is never stolen based on age (a long-running Session may
 * legitimately exceed the stale threshold). Same-PID second Services are also
 * rejected until the first releases or the plugin reloads/disposes.
 * @param {string} stateDir
 * @param {string} rootId
 * @param {{ now?: number, staleMs?: number }} [options]
 * @returns {{ file: string, token: string, rootId: string, acquiredAt: number, release: () => void }}
 */
export function acquireRootLease(stateDir, rootId, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const staleMs = Number.isFinite(options.staleMs) ? options.staleMs : 24 * 60 * 60 * 1000
  const directory = locksDirectory(stateDir)
  const file = path.join(directory, rootStateFileName(rootId).replace(/\.json$/, '.lock'))
  const token = randomUUID()
  const payload = { rootId, pid: process.pid, acquiredAt: now, token }
  const locked = (owner) => new TeamError(
    `Durable team state for this Team Lead is locked by another live plugin instance${owner?.pid ? ` (pid ${owner.pid})` : ''}. Refusing concurrent writers: finish/close the other session or reload the plugin before retrying. Lock file: ${file}`,
    'TEAM_STATE_LOCKED',
    { rootId, lockFile: file, ownerPid: owner?.pid, acquiredAt: owner?.acquiredAt },
  )
  try {
    fs.mkdirSync(directory, { recursive: true })
  } catch (error) {
    throw new TeamError(
      `Durable team state lock directory could not be created: ${error instanceof Error ? error.message : String(error)}`,
      'TEAM_STATE_LOCK_FAILED',
      { rootId, lockFile: file },
    )
  }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const fd = fs.openSync(file, 'wx')
      try {
        fs.writeFileSync(fd, `${JSON.stringify(payload)}\n`, 'utf8')
      } finally {
        fs.closeSync(fd)
      }
      return {
        file,
        token,
        rootId,
        acquiredAt: now,
        release() {
          try {
            if (!fs.existsSync(file)) return
            const current = JSON.parse(fs.readFileSync(file, 'utf8'))
            if (current?.token === token) fs.rmSync(file, { force: true })
          } catch {
            // Best-effort release; a stale dead-PID lock is reclaimed later.
          }
        },
      }
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        throw new TeamError(
          `Durable team state lock could not be acquired: ${error instanceof Error ? error.message : String(error)}`,
          'TEAM_STATE_LOCK_FAILED',
          { rootId, lockFile: file },
        )
      }
    }
    let owner
    try {
      owner = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      owner = undefined
    }
    const ownerAlive = isPlainObject(owner) && typeof owner.pid === 'number' && processAlive(owner.pid)
    let stale = owner !== undefined && !ownerAlive
    if (ownerAlive) stale = false
    if (!isPlainObject(owner) || (owner !== undefined && !ownerAlive)) {
      // Invalid/empty lock files are only reclaimed when old enough; a dead
      // owner's lock can be reclaimed immediately.
      if (!isPlainObject(owner)) {
        try {
          stale = now - fs.statSync(file).mtimeMs > staleMs
        } catch {
          stale = true
        }
      }
    }
    if (!stale) throw locked(isPlainObject(owner) ? owner : undefined)
    try {
      fs.rmSync(file, { force: true })
    } catch (error) {
      throw new TeamError(
        `Durable team state lock is stale but could not be reclaimed: ${error instanceof Error ? error.message : String(error)}`,
        'TEAM_STATE_LOCK_FAILED',
        { rootId, lockFile: file, ownerPid: owner?.pid },
      )
    }
  }
  throw locked(undefined)
}

/**
 * Best-effort retention GC for the plugin cache. Called once when the Service
 * initializes (never in the middle of a task):
 * - state JSON files older than `retentionDays` are removed (with their cached
 *   task outputs); fresh state files are never modified;
 * - worktrees under `<stateDir>/worktrees/` older than `worktreeRetentionMs`
 *   (default 24h) that are not listed in `activeWorktrees` are removed;
 * - shadow repositories under `<stateDir>/evidence/` older than `retentionDays`
 *   whose workspace is not referenced by any remaining state file are removed;
 * - orphaned state write temp files older than 24h are removed.
 * `retentionDays <= 0` disables all pruning. Errors are collected, not thrown.
 * This is age-based and single-profile: another live DSH process pruning the
 * same cache concurrently is not locked (atomic state writes still apply).
 * @param {string} stateDir
 * @param {{ now?: number, retentionDays?: number, worktreeRetentionMs?: number, activeWorktrees?: readonly string[] }} [options]
 */
export function pruneStateCache(stateDir, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const retentionDays = options.retentionDays ?? 30
  const worktreeRetentionMs = options.worktreeRetentionMs ?? 24 * 60 * 60 * 1000
  const summary = {
    stateFilesRemoved: [],
    worktreesRemoved: [],
    shadowRepositoriesRemoved: [],
    tempFilesRemoved: [],
    locksRemoved: [],
    artifactsRemoved: [],
    exportsRemoved: [],
    errors: [],
  }
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) return summary
  const retentionMs = retentionDays * 24 * 60 * 60 * 1000
  const active = new Set((options.activeWorktrees ?? []).map(item => path.resolve(String(item))))
  /** @param {string} target @param {string[]} bucket */
  const remove = (target, bucket) => {
    try {
      fs.rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
      bucket.push(target)
    } catch (error) {
      summary.errors.push(`${target}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  /** @param {string} workspaceRoot */
  const shadowHash = workspaceRoot => {
    const key = process.platform === 'win32' ? workspaceRoot.toLowerCase() : workspaceRoot
    return sha256Hex(key).slice(0, 24)
  }
  const referencedHashes = new Set()
  // 1. State files and orphaned state temp files.
  try {
    const directory = stateDirectory(stateDir)
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      const full = path.join(directory, entry.name)
      let stat
      try {
        stat = fs.statSync(full)
      } catch (error) {
        summary.errors.push(`${full}: ${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      const age = now - stat.mtimeMs
      if (entry.name.endsWith('.tmp')) {
        // A live write temp file is short-lived; 24h is safely stale.
        if (age > 24 * 60 * 60 * 1000) remove(full, summary.tempFilesRemoved)
        continue
      }
      if (!entry.name.endsWith('.json')) continue
      if (age > retentionMs) {
        remove(full, summary.stateFilesRemoved)
        const artifactDirectory = path.join(artifactsDirectory(stateDir), entry.name.replace(/\.json$/, ''))
        if (fs.existsSync(artifactDirectory)) remove(artifactDirectory, summary.artifactsRemoved)
        continue
      }
      try {
        const parsed = JSON.parse(fs.readFileSync(full, 'utf8'))
        if (typeof parsed?.workspaceRoot === 'string' && parsed.workspaceRoot.length > 0) {
          referencedHashes.add(shadowHash(parsed.workspaceRoot))
        }
      } catch {
        // A fresh but unreadable state file is reported by normal recovery;
        // GC leaves it in place rather than hiding a recoverable problem.
      }
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') summary.errors.push(`state: ${error instanceof Error ? error.message : String(error)}`)
  }
  // 2. Stale worktrees. Directory mtime reflects recent entry changes; active
  // worktrees are additionally protected by the caller's active set.
  try {
    const directory = worktreesDirectory(stateDir)
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const full = path.resolve(directory, entry.name)
      if (active.has(full)) continue
      let stat
      try {
        stat = fs.statSync(full)
      } catch (error) {
        summary.errors.push(`${full}: ${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      if (now - stat.mtimeMs > worktreeRetentionMs) remove(full, summary.worktreesRemoved)
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') summary.errors.push(`worktrees: ${error instanceof Error ? error.message : String(error)}`)
  }
  // 3. Unreferenced, old shadow repositories.
  try {
    const directory = evidenceDirectory(stateDir)
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const match = /^shadow-([0-9a-f]{24})\.git$/i.exec(entry.name)
      if (match === null) continue
      if (referencedHashes.has(match[1].toLowerCase())) continue
      const full = path.join(directory, entry.name)
      let stat
      try {
        stat = fs.statSync(full)
      } catch (error) {
        summary.errors.push(`${full}: ${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      if (now - stat.mtimeMs > retentionMs) remove(full, summary.shadowRepositoriesRemoved)
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') summary.errors.push(`evidence: ${error instanceof Error ? error.message : String(error)}`)
  }
  // 4. Stale root leases. A live owner is never pruned; dead/malformed old
  // locks are reclaimed so a crashed process cannot block the root forever.
  try {
    const directory = locksDirectory(stateDir)
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.lock')) continue
      const full = path.join(directory, entry.name)
      let owner
      try {
        owner = JSON.parse(fs.readFileSync(full, 'utf8'))
      } catch {
        owner = undefined
      }
      if (isPlainObject(owner) && typeof owner.pid === 'number' && processAlive(owner.pid)) continue
      let oldEnough = true
      try {
        oldEnough = now - fs.statSync(full).mtimeMs > 24 * 60 * 60 * 1000
      } catch {
        oldEnough = false
      }
      // A dead owner's lock is immediately reclaimable; unreadable locks only
      // once old enough to avoid racing a freshly created file.
      if (isPlainObject(owner) || oldEnough) remove(full, summary.locksRemoved)
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') summary.errors.push(`locks: ${error instanceof Error ? error.message : String(error)}`)
  }
  // 5. Old exported bundles. Task artifacts are removed with their expired state.
  try {
    const directory = exportsDirectory(stateDir)
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      const full = path.join(directory, entry.name)
      let stat
      try {
        stat = fs.statSync(full)
      } catch (error) {
        summary.errors.push(`${full}: ${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      if (now - stat.mtimeMs > retentionMs) remove(full, summary.exportsRemoved)
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') summary.errors.push(`exports: ${error instanceof Error ? error.message : String(error)}`)
  }
  return summary
}

export default {
  DURABLE_STATE_SCHEMA_VERSION,
  buildRootState,
  defaultStateDir,
  evidenceDirectory,
  acquireRootLease,
  artifactsDirectory,
  exportsDirectory,
  locksDirectory,
  pruneStateCache,
  readRootState,
  resolveStateDir,
  rootStateFile,
  validateRootState,
  worktreesDirectory,
  writeRootState,
}
