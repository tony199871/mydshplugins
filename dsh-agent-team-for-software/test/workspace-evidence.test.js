import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { TeamError } from '../lib/errors.js'
import { WorkspaceEvidenceStore, sha256Hex } from '../lib/workspace_evidence.js'

const gitCheck = spawnSync('git', ['--version'], { encoding: 'utf8', windowsHide: true })
const gitSkip = gitCheck.status === 0 ? false : 'git is not available in this environment'

/** @param {import('node:test').TestContext} t */
function makeWorkspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-team-evidence-ws-'))
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    } catch {
      // Best-effort test cleanup.
    }
  })
  return dir
}

/** @param {import('node:test').TestContext} t @param {Record<string, any>} [options] */
function makeStore(t, options) {
  const store = new WorkspaceEvidenceStore(options)
  t.after(() => store.dispose())
  return store
}

/** @param {string} root @param {string} [prefix] @returns {string[]} */
function listTree(root, prefix = '') {
  const entries = []
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const relative = prefix.length > 0 ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) entries.push(`${relative}/`, ...listTree(path.join(root, entry.name), relative))
    else entries.push(relative)
  }
  return entries.sort()
}

/** @param {string} cwd @param {string[]} args */
function runProjectGit(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true })
  assert.equal(result.status, 0, `project git ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout
}

/** @param {string} ws */
function seedWorkspace(ws) {
  fs.writeFileSync(path.join(ws, '.gitignore'), 'ignored/\n*.log\n', 'utf8')
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true })
  fs.writeFileSync(path.join(ws, 'src', 'a.txt'), 'one\n', 'utf8')
  fs.writeFileSync(path.join(ws, 'old.txt'), 'old\n', 'utf8')
  fs.writeFileSync(path.join(ws, 'keep.txt'), 'keep\n', 'utf8')
  fs.mkdirSync(path.join(ws, 'ignored'), { recursive: true })
  fs.writeFileSync(path.join(ws, 'ignored', 'x.txt'), 'ignored one\n', 'utf8')
  fs.writeFileSync(path.join(ws, 'debug.log'), 'log one\n', 'utf8')
}

test('shadow snapshot hashes a non-git workspace without creating metadata or touching files', { skip: gitSkip }, (t) => {
  const ws = makeWorkspace(t)
  seedWorkspace(ws)
  const before = listTree(ws)
  const store = makeStore(t)
  const baseline = store.captureTree(ws)
  assert.match(baseline.treeHash, /^[0-9a-f]{40}$/)
  assert.equal(baseline.workspaceRoot, path.resolve(ws))
  assert.deepEqual(listTree(ws), before, 'snapshot capture must not create, delete, or rewrite workspace files')
  assert.equal(fs.existsSync(path.join(ws, '.git')), false, 'no git metadata may appear in the workspace')
  assert.ok(store.tempDirectory, 'a temporary shadow directory must exist')
  const relative = path.relative(ws, store.tempDirectory)
  assert.ok(relative === '' || relative.startsWith('..') || path.isAbsolute(relative), 'shadow directory must live outside the workspace')
  const repeated = store.captureTree(ws)
  assert.equal(repeated.treeHash, baseline.treeHash, 'an unchanged tree must keep the same hash')
})

test('cumulative snapshot detects modifications, additions, deletions, and respects .gitignore', { skip: gitSkip }, (t) => {
  const ws = makeWorkspace(t)
  seedWorkspace(ws)
  const store = makeStore(t)
  const base = store.captureTree(ws).treeHash

  fs.writeFileSync(path.join(ws, 'src', 'a.txt'), 'two\n', 'utf8')
  fs.writeFileSync(path.join(ws, 'src', 'b.txt'), 'new\n', 'utf8')
  fs.rmSync(path.join(ws, 'old.txt'))
  fs.mkdirSync(path.join(ws, 'docs'), { recursive: true })
  fs.writeFileSync(path.join(ws, 'docs', 'ü note.md'), 'unicode addition\n', 'utf8')
  // Ignored files must not affect the tree hash or diff.
  fs.writeFileSync(path.join(ws, 'ignored', 'x.txt'), 'changed ignored\n', 'utf8')
  fs.writeFileSync(path.join(ws, 'debug.log'), 'changed log\n', 'utf8')
  fs.writeFileSync(path.join(ws, 'ignored', 'new-ignored.txt'), 'still ignored\n', 'utf8')

  const snap = store.snapshot(ws, { baseTreeHash: base })
  assert.notEqual(snap.treeHash, base)
  assert.equal(snap.baseTreeHash, base)
  assert.equal(snap.workspaceRoot, path.resolve(ws))
  assert.deepEqual([...snap.changedFiles].sort(), ['docs/ü note.md', 'old.txt', 'src/a.txt', 'src/b.txt'])
  assert.deepEqual([...snap.existingChangedFiles].sort(), ['docs/ü note.md', 'src/a.txt', 'src/b.txt'])
  assert.equal(snap.totalChangedFiles, 4)
  assert.equal(snap.changedFilesTruncated, false)
  assert.equal(snap.diffChars, snap.diffText.length)
  assert.equal(snap.diffHash, sha256Hex(snap.diffText))
  assert.equal(snap.diffHash, createHash('sha256').update(snap.diffText, 'utf8').digest('hex'))
  assert.match(snap.diffText, /-one\n\+two/)
  assert.match(snap.diffText, /deleted file mode[\s\S]*old\.txt[\s\S]*-old/)
  assert.match(snap.diffText, /new file mode[\s\S]*src\/b\.txt[\s\S]*\+new/)
  assert.match(snap.diffText, /ü note\.md/)
  assert.doesNotMatch(snap.diffText, /debug\.log|ignored\/|changed log|changed ignored|still ignored/)

  // Changing only ignored files leaves the tree hash and cumulative diff unchanged.
  fs.writeFileSync(path.join(ws, 'debug.log'), 'another log line\n', 'utf8')
  fs.writeFileSync(path.join(ws, 'ignored', 'x.txt'), 'ignored again\n', 'utf8')
  const afterIgnored = store.snapshot(ws, { baseTreeHash: base })
  assert.equal(afterIgnored.treeHash, snap.treeHash)
  assert.equal(afterIgnored.diffHash, snap.diffHash)
})

test('shadow snapshots in a real git repository leave the project .git directory, index, and refs untouched', { skip: gitSkip }, (t) => {
  const ws = makeWorkspace(t)
  runProjectGit(ws, ['init', '--quiet'])
  runProjectGit(ws, ['config', 'user.email', 'team-evidence@example.invalid'])
  runProjectGit(ws, ['config', 'user.name', 'Team Evidence Test'])
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true })
  fs.writeFileSync(path.join(ws, 'src', 'a.txt'), 'committed\n', 'utf8')
  fs.writeFileSync(path.join(ws, 'tracked.txt'), 'tracked\n', 'utf8')
  fs.writeFileSync(path.join(ws, 'keep.txt'), 'keep\n', 'utf8')
  runProjectGit(ws, ['add', '-A'])
  runProjectGit(ws, ['commit', '--quiet', '-m', 'initial'])
  const headBefore = runProjectGit(ws, ['rev-parse', 'HEAD']).trim()
  const refsBefore = runProjectGit(ws, ['for-each-ref'])

  const store = makeStore(t)
  const base = store.captureTree(ws).treeHash
  const indexBefore = fs.readFileSync(path.join(ws, '.git', 'index'))

  fs.writeFileSync(path.join(ws, 'src', 'a.txt'), 'modified in worktree\n', 'utf8')
  fs.rmSync(path.join(ws, 'tracked.txt'))
  fs.writeFileSync(path.join(ws, 'untracked.txt'), 'untracked addition\n', 'utf8')

  const snap = store.snapshot(ws, { baseTreeHash: base })
  const indexAfter = fs.readFileSync(path.join(ws, '.git', 'index'))
  assert.ok(indexBefore.equals(indexAfter), 'the project index must not be changed by shadow snapshots')
  assert.equal(runProjectGit(ws, ['rev-parse', 'HEAD']).trim(), headBefore)
  assert.equal(runProjectGit(ws, ['for-each-ref']), refsBefore)
  assert.deepEqual([...snap.changedFiles].sort(), ['src/a.txt', 'tracked.txt', 'untracked.txt'])
  assert.deepEqual([...snap.existingChangedFiles].sort(), ['src/a.txt', 'untracked.txt'])
  assert.ok(snap.changedFiles.every(file => !file.startsWith('.git')))
  assert.doesNotMatch(snap.diffText, /\.git\//)
  // The project still sees its own unstaged worktree changes unchanged.
  const status = runProjectGit(ws, ['status', '--porcelain'])
  assert.match(status, / M src\/a\.txt/)
  assert.match(status, / D tracked\.txt/)
  assert.match(status, /\?\? untracked\.txt/)
})

test('changed-file lists are capped but the existing-file set stays complete for audit', { skip: gitSkip }, (t) => {
  const ws = makeWorkspace(t)
  fs.writeFileSync(path.join(ws, 'base.txt'), 'base\n', 'utf8')
  const store = makeStore(t, { maxChangedFiles: 2 })
  const base = store.captureTree(ws).treeHash
  for (const name of ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt']) {
    fs.writeFileSync(path.join(ws, name), `${name}\n`, 'utf8')
  }
  const snap = store.snapshot(ws, { baseTreeHash: base })
  assert.equal(snap.totalChangedFiles, 5)
  assert.equal(snap.changedFiles.length, 2)
  assert.equal(snap.changedFilesTruncated, true)
  assert.equal(snap.existingChangedFiles.length, 5)
})

test('missing workspace, missing git, and invalid tree hashes fail closed with TEAM_EVIDENCE_UNAVAILABLE', { skip: gitSkip }, (t) => {
  const ws = makeWorkspace(t)
  fs.writeFileSync(path.join(ws, 'a.txt'), 'a\n', 'utf8')
  const store = makeStore(t)
  assert.throws(
    () => store.captureTree(path.join(ws, 'does-not-exist')),
    error => error instanceof TeamError && error.code === 'TEAM_EVIDENCE_UNAVAILABLE' && /cannot read workspace directory/.test(error.message),
  )
  assert.throws(
    () => store.captureTree(path.join(ws, 'a.txt')),
    error => error instanceof TeamError && error.code === 'TEAM_EVIDENCE_UNAVAILABLE' && /not a directory/.test(error.message),
  )
  assert.throws(
    () => store.captureTree(''),
    error => error instanceof TeamError && error.code === 'TEAM_EVIDENCE_UNAVAILABLE',
  )
  const tree = store.captureTree(ws).treeHash
  assert.throws(
    () => store.snapshot(ws, { baseTreeHash: 'not-a-tree-hash' }),
    error => error instanceof TeamError && error.code === 'TEAM_EVIDENCE_UNAVAILABLE' && /baseTreeHash/.test(error.message),
  )
  assert.throws(
    () => store.diffTrees(ws, tree, '../unsafe'),
    error => error instanceof TeamError && error.code === 'TEAM_EVIDENCE_UNAVAILABLE',
  )

  const missingGit = makeStore(t, { gitBinary: path.join(ws, 'no-such-git-executable') })
  assert.throws(
    () => missingGit.captureTree(ws),
    error => error instanceof TeamError
      && error.code === 'TEAM_EVIDENCE_UNAVAILABLE'
      && /git executable/.test(error.message)
      && /requires git/.test(error.message),
  )
})

test('dispose removes temporary shadow repositories and is idempotent', { skip: gitSkip }, (t) => {
  const ws = makeWorkspace(t)
  fs.writeFileSync(path.join(ws, 'a.txt'), 'a\n', 'utf8')
  const store = makeStore(t)
  store.captureTree(ws)
  const tempDir = store.tempDirectory
  assert.ok(tempDir && fs.existsSync(tempDir))
  assert.ok(fs.readdirSync(tempDir).some(name => name.endsWith('.git')))
  store.dispose()
  assert.equal(store.tempDirectory, undefined)
  assert.equal(fs.existsSync(tempDir), false)
  store.dispose()
  // A disposed store can still take fresh snapshots in a new temporary directory.
  const again = store.captureTree(ws)
  assert.match(again.treeHash, /^[0-9a-f]{40}$/)
  assert.ok(store.tempDirectory && fs.existsSync(store.tempDirectory))
  assert.notEqual(store.tempDirectory, tempDir)
})

test('persistent shadow repositories survive dispose and a new store recovers baseline objects', { skip: gitSkip }, (t) => {
  const ws = makeWorkspace(t)
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-team-evidence-persist-'))
  t.after(() => {
    try {
      fs.rmSync(baseDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    } catch {
      // Best-effort test cleanup.
    }
  })
  fs.writeFileSync(path.join(ws, 'a.txt'), 'before\n', 'utf8')
  const first = new WorkspaceEvidenceStore({ baseDir })
  assert.equal(first.hasRepository(ws), false, 'a repository does not exist before the first snapshot')
  const baseline = first.captureTree(ws)
  assert.equal(first.hasRepository(ws), true)
  first.dispose()
  assert.ok(fs.existsSync(baseDir), 'persistent base directory survives dispose')
  assert.ok(fs.readdirSync(baseDir).some(name => name.endsWith('.git')), 'persistent repository survives dispose')

  fs.writeFileSync(path.join(ws, 'a.txt'), 'after\n', 'utf8')
  fs.writeFileSync(path.join(ws, 'new.txt'), 'added\n', 'utf8')
  const second = new WorkspaceEvidenceStore({ baseDir })
  t.after(() => second.dispose())
  assert.equal(second.hasRepository(ws), true)
  const snap = second.snapshot(ws, { baseTreeHash: baseline.treeHash })
  assert.equal(snap.baseTreeHash, baseline.treeHash)
  assert.deepEqual([...snap.changedFiles].sort(), ['a.txt', 'new.txt'])
  assert.match(snap.diffText, /-before\n\+after/)
  second.dispose()
  assert.ok(fs.existsSync(baseDir), 'persistent base directory remains after the second dispose')
})

test('shadow worktrees capture the snapshot tree, support diffs, and clean up without project git metadata', { skip: gitSkip }, (t) => {
  const ws = makeWorkspace(t)
  const stateBase = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-team-evidence-wt-'))
  t.after(() => {
    try {
      fs.rmSync(stateBase, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    } catch {
      // Best-effort test cleanup.
    }
  })
  seedWorkspace(ws)
  fs.writeFileSync(path.join(ws, 'src', 'a.txt'), 'worktree base\n', 'utf8')
  const store = new WorkspaceEvidenceStore({ baseDir: stateBase })
  t.after(() => store.dispose())
  const base = store.captureTree(ws)
  const target = path.join(stateBase, 'worktrees', 'impl-1')
  const created = store.createWorktreeSnapshot(ws, base.treeHash, target)
  assert.equal(created.treeHash, base.treeHash)
  assert.match(created.commit, /^[0-9a-f]{40}$/)
  assert.ok(fs.existsSync(path.join(target, 'src', 'a.txt')))
  assert.equal(fs.readFileSync(path.join(target, 'src', 'a.txt'), 'utf8'), 'worktree base\n')
  assert.ok(fs.statSync(path.join(target, '.git')).isFile(), 'the worktree points at the shadow repo via a .git file')
  assert.equal(fs.existsSync(path.join(target, '.gitignore')), true)

  const wtStore = new WorkspaceEvidenceStore()
  t.after(() => wtStore.dispose())
  assert.equal(wtStore.captureTree(target).treeHash, base.treeHash, 'the worktree content hash equals the snapshot tree hash')
  fs.writeFileSync(path.join(target, 'src', 'a.txt'), 'worktree changed\n', 'utf8')
  fs.writeFileSync(path.join(target, 'src', 'new.txt'), 'added\n', 'utf8')
  const snap = wtStore.snapshot(target, { baseTreeHash: base.treeHash })
  assert.deepEqual([...snap.changedFiles].sort(), ['src/a.txt', 'src/new.txt'])
  assert.match(snap.diffText, /-worktree base\n\+worktree changed/)

  store.removeWorktree(ws, target)
  assert.equal(fs.existsSync(target), false)
  assert.equal(fs.existsSync(path.join(ws, '.git')), false, 'worktrees live under the state dir, not the project')
  assert.ok(fs.existsSync(path.join(stateBase, 'shadow-') ) || fs.readdirSync(stateBase).some(name => name.endsWith('.git')))
})
