/**
 * Workspace tree evidence via a shadow bare git repository.
 *
 * The user's workspace is never used as a git repository. Each snapshot runs
 * `git add -A` against a temporary bare repository with an external index, so
 * tracked, untracked, and deleted non-ignored files are captured without
 * creating `.git` metadata or touching the project's own `.git` directory,
 * index, or refs. This also works when the workspace is not a git repository.
 *
 * Every operation is synchronous and uses fixed argv (no shell). Failures are
 * fail-closed: no tree hash or diff evidence is returned unless git completed
 * successfully within the configured time and output bounds.
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { TeamError } from './errors.js'

const GIT_TIMEOUT_MS = 30_000
const MAX_GIT_OUTPUT_BYTES = 64 * 1024 * 1024
const DEFAULT_MAX_CHANGED_FILES = 200
const TREE_HASH_PATTERN = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i

/** Environment keys a clean git subprocess needs to start on Windows/POSIX. */
const ENV_PASSTHROUGH = [
  'PATH',
  'Path',
  'PATHEXT',
  'SystemRoot',
  'SYSTEMROOT',
  'WINDIR',
  'ComSpec',
  'COMSPEC',
  'TEMP',
  'TMP',
  'TMPDIR',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'OS',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
]

/** @param {string} text */
export function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** @param {string} message @param {string} workspace @param {Record<string, unknown>} [details] */
function evidenceUnavailable(message, workspace, details = {}) {
  return new TeamError(message, 'TEAM_EVIDENCE_UNAVAILABLE', { workspace, ...details })
}

/**
 * Build a clean environment for git. Inherited GIT_* variables, global/system
 * config, hooks, pager, and credentials helpers are all excluded.
 */
function baseGitEnvironment() {
  /** @type {Record<string, string>} */
  const env = {}
  for (const key of ENV_PASSTHROUGH) {
    const value = process.env[key]
    if (typeof value === 'string' && value.length > 0) env[key] = value
  }
  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null'
  env.GIT_TERMINAL_PROMPT = '0'
  env.GIT_PAGER = 'cat'
  env.PAGER = 'cat'
  return env
}

/** @param {string} workspaceDir */
function normalizeWorkspaceDirectory(workspaceDir) {
  if (typeof workspaceDir !== 'string' || workspaceDir.trim().length === 0) {
    throw evidenceUnavailable(
      'Workspace tree evidence is unavailable: the Team Lead session has no workspace directory.',
      String(workspaceDir ?? ''),
    )
  }
  const workspaceRoot = path.resolve(workspaceDir)
  let stat
  try {
    stat = fs.statSync(workspaceRoot)
  } catch (error) {
    throw evidenceUnavailable(
      `Workspace tree evidence is unavailable: cannot read workspace directory "${workspaceRoot}": ${error instanceof Error ? error.message : String(error)}`,
      workspaceRoot,
      { stage: 'workspace' },
    )
  }
  if (!stat.isDirectory()) {
    throw evidenceUnavailable(
      `Workspace tree evidence is unavailable: "${workspaceRoot}" is not a directory.`,
      workspaceRoot,
      { stage: 'workspace' },
    )
  }
  return workspaceRoot
}

/** @param {unknown} value @param {string} label @param {string} workspace */
function validateTreeHash(value, label, workspace) {
  if (typeof value !== 'string' || !TREE_HASH_PATTERN.test(value)) {
    throw evidenceUnavailable(
      `Workspace tree evidence is unavailable: ${label} is not a valid git tree hash.`,
      workspace,
      { stage: 'validate-tree', [label]: value },
    )
  }
  return value
}

/**
 * Parse `git diff --name-status -z --no-renames` output.
 * @param {string} output
 * @returns {{ status: string, path: string }[]}
 */
function parseNameStatus(output) {
  const tokens = output.split('\0')
  /** @type {{ status: string, path: string }[]} */
  const entries = []
  let index = 0
  while (index < tokens.length) {
    const status = tokens[index]
    if (status === undefined || status.length === 0) {
      index += 1
      continue
    }
    const code = status[0]
    // Rename detection is disabled, but tolerate a rename/copy record if a
    // future git version emits one: it carries both an old and a new path.
    if (code === 'R' || code === 'C') {
      const next = tokens[index + 2]
      if (typeof next === 'string' && next.length > 0) entries.push({ status: code, path: next })
      index += 3
      continue
    }
    const file = tokens[index + 1]
    if (typeof file === 'string' && file.length > 0) entries.push({ status: code, path: file })
    index += 2
  }
  return entries
}

/**
 * Synchronous shadow-git snapshot store. One instance is owned by the
 * orchestrator Service and disposed with it.
 */
export class WorkspaceEvidenceStore {
  /**
   * @param {object} [options]
   * @param {string} [options.gitBinary]
   * @param {string} [options.tempParent]
   * @param {string} [options.baseDir] Persistent shadow-repository directory.
   *   When supplied, repositories survive `dispose()` and are reused by a new
   *   store for the same workspace. When omitted, snapshots live in a random
   *   temporary directory removed on dispose.
   * @param {number} [options.timeoutMs]
   * @param {number} [options.maxOutputBytes]
   * @param {number} [options.maxChangedFiles]
   */
  constructor({
    gitBinary = 'git',
    tempParent = os.tmpdir(),
    baseDir,
    timeoutMs = GIT_TIMEOUT_MS,
    maxOutputBytes = MAX_GIT_OUTPUT_BYTES,
    maxChangedFiles = DEFAULT_MAX_CHANGED_FILES,
  } = {}) {
    this.gitBinary = gitBinary
    this.tempParent = tempParent
    this.baseDir = typeof baseDir === 'string' && baseDir.length > 0 ? path.resolve(baseDir) : undefined
    this.persistent = this.baseDir !== undefined
    this.timeoutMs = timeoutMs
    this.maxOutputBytes = maxOutputBytes
    this.maxChangedFiles = maxChangedFiles
    /** @type {string | undefined} */
    this.tempDir = this.baseDir
    /** @type {Map<string, { workspaceRoot: string, shadowDir: string, sequence: number }>} */
    this.repos = new Map()
    this.baseEnv = baseGitEnvironment()
  }

  /** The active temporary snapshot directory, when one has been created. */
  get tempDirectory() {
    return this.tempDir
  }

  /** @param {string} workspaceRoot */
  repoKey(workspaceRoot) {
    return process.platform === 'win32' ? workspaceRoot.toLowerCase() : workspaceRoot
  }

  ensureTempDirectory() {
    if (this.tempDir !== undefined && fs.existsSync(this.tempDir)) return this.tempDir
    try {
      if (this.persistent) {
        fs.mkdirSync(/** @type {string} */ (this.baseDir), { recursive: true })
        this.tempDir = this.baseDir
      } else {
        this.tempDir = fs.mkdtempSync(path.join(this.tempParent, 'dsh-team-evidence-'))
      }
    } catch (error) {
      throw evidenceUnavailable(
        `Workspace tree evidence is unavailable: cannot create the shadow git directory: ${error instanceof Error ? error.message : String(error)}`,
        '',
        { stage: 'temp-dir' },
      )
    }
    return this.tempDir
  }

  /** @param {string} workspaceRoot @param {string} baseDir */
  shadowDirectoryFor(workspaceRoot, baseDir) {
    return path.join(baseDir, `shadow-${sha256Hex(this.repoKey(workspaceRoot)).slice(0, 24)}.git`)
  }

  /**
   * Return true when a persistent shadow repository already exists for this
   * workspace. Never creates or initializes a repository.
   * @param {string} workspaceDir
   */
  hasRepository(workspaceDir) {
    try {
      const workspaceRoot = normalizeWorkspaceDirectory(workspaceDir)
      const baseDir = this.tempDir ?? this.baseDir
      if (baseDir === undefined || !fs.existsSync(baseDir)) return false
      const shadowDir = this.shadowDirectoryFor(workspaceRoot, baseDir)
      return fs.statSync(shadowDir).isDirectory() && fs.existsSync(path.join(shadowDir, 'HEAD'))
    } catch {
      return false
    }
  }

  /**
   * @param {string} stage
   * @param {string[]} args
   * @param {{ cwd: string, env: Record<string, string>, workspaceRoot: string }} options
   */
  runGit(stage, args, { cwd, env, workspaceRoot }) {
    const result = spawnSync(this.gitBinary, args, {
      cwd,
      env,
      encoding: 'utf8',
      timeout: this.timeoutMs,
      maxBuffer: this.maxOutputBytes,
      windowsHide: true,
      shell: false,
    })
    if (result.error !== undefined) {
      const code = /** @type {any} */ (result.error).code
      const hint = code === 'ENOENT'
        ? `git executable "${this.gitBinary}" was not found on PATH; workspace tree evidence requires git`
        : code === 'ETIMEDOUT'
          ? `git ${stage} exceeded the ${this.timeoutMs} ms timeout`
          : code === 'ENOBUFS'
            ? `git ${stage} exceeded the ${this.maxOutputBytes}-byte output bound`
            : `git ${stage} could not run: ${result.error.message}`
      throw evidenceUnavailable(`Workspace tree evidence is unavailable: ${hint}.`, workspaceRoot, {
        stage,
        errorCode: code,
      })
    }
    if (result.status !== 0) {
      const stderr = typeof result.stderr === 'string' ? result.stderr.trim().slice(0, 2_000) : ''
      throw evidenceUnavailable(
        `Workspace tree evidence is unavailable: git ${stage} exited with code ${String(result.status)}${stderr.length > 0 ? `: ${stderr}` : ''}`,
        workspaceRoot,
        { stage, exitCode: result.status, stderr },
      )
    }
    return typeof result.stdout === 'string' ? result.stdout : ''
  }

  /**
   * @param {string} workspaceRoot
   * @param {{ gitDir: string, indexFile: string }} options
   */
  gitEnv(workspaceRoot, { gitDir, indexFile }) {
    return {
      ...this.baseEnv,
      GIT_DIR: gitDir,
      GIT_WORK_TREE: workspaceRoot,
      GIT_INDEX_FILE: indexFile,
    }
  }

  /**
   * Initialize (once per workspace) the shadow bare repository used only for
   * tree snapshots and tree-to-tree diffs.
   * @param {string} workspaceRoot
   */
  ensureRepo(workspaceRoot) {
    const key = this.repoKey(workspaceRoot)
    const existing = this.repos.get(key)
    if (existing !== undefined) return existing
    const tempDir = this.ensureTempDirectory()
    const shadowDir = this.shadowDirectoryFor(workspaceRoot, tempDir)
    if (fs.existsSync(shadowDir)) {
      if (!fs.existsSync(path.join(shadowDir, 'HEAD'))) {
        throw evidenceUnavailable(
          `Workspace tree evidence is unavailable: the existing shadow repository "${shadowDir}" is incomplete; refusing to replace it because its baseline objects may be needed for recovery.`,
          workspaceRoot,
          { stage: 'init', shadowDir },
        )
      }
    } else {
      try {
        fs.mkdirSync(shadowDir, { recursive: true })
      } catch (error) {
        throw evidenceUnavailable(
          `Workspace tree evidence is unavailable: cannot create the shadow repository directory: ${error instanceof Error ? error.message : String(error)}`,
          workspaceRoot,
          { stage: 'init' },
        )
      }
      this.runGit('init --bare', ['init', '--bare', '--quiet', shadowDir], {
        cwd: tempDir,
        env: this.baseEnv,
        workspaceRoot,
      })
    }
    // Never capture the project's own git metadata. A `.git` file (worktree or
    // submodule pointer) is excluded as well as a `.git` directory, at any
    // depth; this mirrors git's own refusal to track `.git`.
    const excludeLines = ['.git']
    const relativeShadow = path.relative(workspaceRoot, shadowDir)
    if (relativeShadow.length > 0 && !relativeShadow.startsWith('..') && !path.isAbsolute(relativeShadow)) {
      const ignoredShadow = relativeShadow.split(path.sep).join('/').replace(/[\\*?[\]!#]/g, '\\$&')
      excludeLines.push(`/${ignoredShadow}/`)
    }
    try {
      fs.mkdirSync(path.join(shadowDir, 'info'), { recursive: true })
      fs.writeFileSync(path.join(shadowDir, 'info', 'exclude'), `${excludeLines.join('\n')}\n`, 'utf8')
    } catch (error) {
      throw evidenceUnavailable(
        `Workspace tree evidence is unavailable: cannot initialize shadow repository excludes: ${error instanceof Error ? error.message : String(error)}`,
        workspaceRoot,
        { stage: 'init' },
      )
    }
    const repo = { workspaceRoot, shadowDir, sequence: 0 }
    this.repos.set(key, repo)
    return repo
  }

  /**
   * Capture one immutable tree hash of the workspace's current contents.
   * Each snapshot uses a fresh external index so deletions, additions, and
   * previously ignored files are always reflected.
   * @param {string} workspaceDir
   * @returns {{ workspaceRoot: string, treeHash: string }}
   */
  captureTree(workspaceDir) {
    const workspaceRoot = normalizeWorkspaceDirectory(workspaceDir)
    const repo = this.ensureRepo(workspaceRoot)
    repo.sequence += 1
    const indexFile = path.join(repo.shadowDir, `snapshot-${repo.sequence}.index`)
    const env = this.gitEnv(workspaceRoot, { gitDir: repo.shadowDir, indexFile })
    try {
      this.runGit('add -A', [
        '-c', 'core.autocrlf=false',
        '-c', 'core.safecrlf=false',
        '-c', 'core.quotepath=false',
        'add',
        '-A',
      ], { cwd: workspaceRoot, env, workspaceRoot })
      const output = this.runGit('write-tree', ['write-tree'], { cwd: workspaceRoot, env, workspaceRoot })
      const treeHash = output.trim()
      if (!TREE_HASH_PATTERN.test(treeHash)) {
        throw evidenceUnavailable(
          'Workspace tree evidence is unavailable: git write-tree returned an unexpected tree hash.',
          workspaceRoot,
          { stage: 'write-tree', output: treeHash.slice(0, 200) },
        )
      }
      return { workspaceRoot, treeHash }
    } finally {
      try {
        fs.rmSync(indexFile, { force: true })
        fs.rmSync(`${indexFile}.lock`, { force: true })
      } catch {
        // The temporary tree is removed at dispose; a leftover index is harmless.
      }
    }
  }

  /**
   * Compute the cumulative tree-to-tree diff and changed-file lists.
   * `diffHash` is the sha256 of the complete diff text.
   * @param {string} workspaceDir
   * @param {string} baseTreeHash
   * @param {string} currentTreeHash
   * @param {{ maxChangedFiles?: number }} [options]
   */
  diffTrees(workspaceDir, baseTreeHash, currentTreeHash, options = {}) {
    const workspaceRoot = normalizeWorkspaceDirectory(workspaceDir)
    const base = validateTreeHash(baseTreeHash, 'baseTreeHash', workspaceRoot)
    const current = validateTreeHash(currentTreeHash, 'treeHash', workspaceRoot)
    const repo = this.ensureRepo(workspaceRoot)
    const indexFile = path.join(repo.shadowDir, 'diff.index')
    const env = this.gitEnv(workspaceRoot, { gitDir: repo.shadowDir, indexFile })
    const common = ['-c', 'core.quotepath=false', '-c', 'core.autocrlf=false', 'diff']
    const diffText = this.runGit('diff', [
      ...common,
      '--no-color',
      '--no-ext-diff',
      '--no-textconv',
      '--no-renames',
      base,
      current,
    ], { cwd: workspaceRoot, env, workspaceRoot })
    const nameStatus = this.runGit('diff --name-status', [
      ...common,
      '--name-status',
      '-z',
      '--no-renames',
      base,
      current,
    ], { cwd: workspaceRoot, env, workspaceRoot })
    const entries = parseNameStatus(nameStatus)
    const maxChangedFiles = options.maxChangedFiles ?? this.maxChangedFiles
    const changedFiles = entries.slice(0, maxChangedFiles).map(entry => entry.path)
    return {
      workspaceRoot,
      treeHash: current,
      baseTreeHash: base,
      diffHash: sha256Hex(diffText),
      diffText,
      diffChars: diffText.length,
      changedFiles,
      changedFilesTruncated: entries.length > changedFiles.length,
      totalChangedFiles: entries.length,
      existingChangedFiles: entries.filter(entry => entry.status !== 'D').map(entry => entry.path),
    }
  }

  /**
   * Capture the current tree and, when a baseline is supplied, bind it to the
   * cumulative diff since that baseline.
   * @param {string} workspaceDir
   * @param {{ baseTreeHash?: string, maxChangedFiles?: number }} [options]
   */
  snapshot(workspaceDir, options = {}) {
    const { workspaceRoot, treeHash } = this.captureTree(workspaceDir)
    if (options.baseTreeHash === undefined) return { workspaceRoot, treeHash }
    return this.diffTrees(workspaceRoot, options.baseTreeHash, treeHash, options)
  }

  /**
   * Create a detached git worktree from an existing snapshot tree in the shadow
   * repository. The snapshot commit lives only in the shadow repo; the project
   * repository and its refs are untouched. The resulting directory contains the
   * non-ignored files captured by the snapshot plus a `.git` pointer back to
   * the shadow repo, so the member can use git-aware tools inside the worktree.
   * @param {string} workspaceDir
   * @param {string} treeHash
   * @param {string} targetDir - absolute worktree path; must not exist yet.
   */
  createWorktreeSnapshot(workspaceDir, treeHash, targetDir) {
    const workspaceRoot = normalizeWorkspaceDirectory(workspaceDir)
    const base = validateTreeHash(treeHash, 'treeHash', workspaceRoot)
    const target = path.resolve(targetDir)
    if (fs.existsSync(target)) {
      throw evidenceUnavailable(
        `Workspace tree evidence is unavailable: worktree target "${target}" already exists.`,
        workspaceRoot,
        { stage: 'worktree-add', target },
      )
    }
    const repo = this.ensureRepo(workspaceRoot)
    const env = {
      ...this.baseEnv,
      GIT_DIR: repo.shadowDir,
      GIT_AUTHOR_NAME: 'DSH Team',
      GIT_AUTHOR_EMAIL: 'team@dsh.local',
      GIT_COMMITTER_NAME: 'DSH Team',
      GIT_COMMITTER_EMAIL: 'team@dsh.local',
    }
    try {
      const commit = this.runGit('commit-tree', ['commit-tree', base, '-m', 'dsh-team snapshot'], {
        cwd: workspaceRoot,
        env,
        workspaceRoot,
      }).trim()
      if (!TREE_HASH_PATTERN.test(commit)) {
        throw evidenceUnavailable(
          'Workspace tree evidence is unavailable: git commit-tree returned an unexpected commit hash.',
          workspaceRoot,
          { stage: 'worktree-commit' },
        )
      }
      fs.mkdirSync(path.dirname(target), { recursive: true })
      this.runGit('worktree add', ['worktree', 'add', '--detach', target, commit], {
        cwd: workspaceRoot,
        env,
        workspaceRoot,
      })
      return { worktreeDir: target, commit, treeHash: base }
    } catch (error) {
      try {
        fs.rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
      } catch {
        // Best-effort cleanup of a partially created worktree.
      }
      throw error
    }
  }

  /**
   * Best-effort removal of a worktree created by createWorktreeSnapshot. Always
   * removes the directory; metadata is pruned from the shadow repo when possible.
   * Never throws during teardown.
   * @param {string} workspaceDir
   * @param {string} targetDir
   */
  removeWorktree(workspaceDir, targetDir) {
    const target = path.resolve(targetDir)
    try {
      const workspaceRoot = normalizeWorkspaceDirectory(workspaceDir)
      const repo = this.ensureRepo(workspaceRoot)
      const env = { ...this.baseEnv, GIT_DIR: repo.shadowDir }
      try {
        this.runGit('worktree remove', ['worktree', 'remove', '--force', target], {
          cwd: workspaceRoot,
          env,
          workspaceRoot,
        })
      } catch {
        // A missing/partially removed worktree is cleaned up below.
      }
      try {
        this.runGit('worktree prune', ['worktree', 'prune'], {
          cwd: workspaceRoot,
          env,
          workspaceRoot,
        })
      } catch {
        // Metadata pruning is best effort during teardown.
      }
    } catch {
      // Best-effort cleanup only.
    } finally {
      try {
        fs.rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
      } catch {
        // Best-effort cleanup only.
      }
    }
  }

  /**
   * Clear in-memory repository handles. Ephemeral stores also remove their
   * random temporary directory; persistent stores keep their repositories so a
   * reloaded Service can recover the baseline tree objects.
   */
  dispose() {
    const tempDir = this.tempDir
    this.tempDir = undefined
    this.repos.clear()
    if (tempDir === undefined) return
    if (this.persistent) return
    try {
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    } catch {
      // Cleanup is best-effort during plugin teardown; never throw from dispose.
    }
  }
}

export default WorkspaceEvidenceStore
