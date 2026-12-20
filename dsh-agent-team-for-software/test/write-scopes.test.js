import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  DEFAULT_IMPLEMENTER_WRITE_SCOPES,
  DEFAULT_TESTER_WRITE_SCOPES,
  defaultWriteScopesFor,
  matchesAnyWriteScope,
  matchesWriteScope,
  normalizeWriteScopes,
  outOfScopeChangedFiles,
  scopesAllowEverything,
  writeScopesCanRunInParallel,
  writePathsFromToolCall,
  writeScopeToolViolation,
} from '../lib/write_scopes.js'

test('writeScopes normalize workspace-relative globs and reject absolute or escaping patterns', () => {
  assert.deepEqual(
    normalizeWriteScopes(['src\\**\\*.js', './test/', 'src/**/*.js', 'docs/*.md']),
    ['src/**/*.js', 'test/**', 'docs/*.md'],
  )
  assert.deepEqual(normalizeWriteScopes([]), [])
  for (const invalid of [
    'src/**',
    42,
    null,
    [1],
    [''],
    ['/etc/passwd'],
    ['C:\\repo\\src\\a.js'],
    ['../outside.js'],
    ['src/../outside.js'],
    ['src/a\0.js'],
    ['x'.repeat(241)],
    Array.from({ length: 33 }, (_, index) => `src/file-${index}.js`),
  ]) {
    assert.throws(
      () => normalizeWriteScopes(invalid),
      error => error.code === 'TEAM_WRITE_SCOPES_INVALID',
      `writeScopes ${JSON.stringify(invalid)} must be rejected`,
    )
  }
})

test('role defaults and unrestricted detection are explicit', () => {
  assert.deepEqual(DEFAULT_IMPLEMENTER_WRITE_SCOPES, ['**'])
  assert.deepEqual(defaultWriteScopesFor('implementer'), ['**'])
  assert.ok(DEFAULT_TESTER_WRITE_SCOPES.includes('test/**'))
  assert.ok(DEFAULT_TESTER_WRITE_SCOPES.includes('**/*.test.*'))
  assert.deepEqual(defaultWriteScopesFor('tester'), [...DEFAULT_TESTER_WRITE_SCOPES])
  assert.equal(scopesAllowEverything(['**']), true)
  assert.equal(scopesAllowEverything(['src/**']), false)
  assert.equal(scopesAllowEverything([]), false)
})

test('write scope matching covers glob, literal directory, empty, and Windows case rules', () => {
  assert.equal(matchesWriteScope('src/a.js', 'src/**'), true)
  assert.equal(matchesWriteScope('src/deep/a.js', 'src/**'), true)
  assert.equal(matchesWriteScope('srcx/a.js', 'src/**'), false)
  assert.equal(matchesWriteScope('other/a.js', 'src/**'), false)
  assert.equal(matchesWriteScope('a.test.js', '**/*.test.js'), true)
  assert.equal(matchesWriteScope('test/a.test.js', '**/*.test.js'), true)
  assert.equal(matchesWriteScope('a.test.ts', '**/*.test.js'), false)
  assert.equal(matchesWriteScope('docs/a.md', 'docs/*.md'), true)
  assert.equal(matchesWriteScope('docs/sub/a.md', 'docs/*.md'), false)
  assert.equal(matchesWriteScope('src/a.js', 'src'), true)
  assert.equal(matchesWriteScope('src/deep/a.js', 'src'), true)
  assert.equal(matchesWriteScope('srcx/a.js', 'src'), false)
  assert.equal(matchesWriteScope('docs/a.md', 'docs/'), true, 'trailing slash is normalized to docs/**')
  assert.equal(matchesAnyWriteScope('src/a.js', []), false)
  assert.equal(matchesAnyWriteScope('src/a.js', ['src/**', 'test/**']), true)
  assert.equal(matchesWriteScope('SRC\\A.JS', 'src/**', 'win32'), true)
  assert.equal(matchesWriteScope('SRC\\A.JS', 'src/**', 'linux'), false)
})

test('tester defaults allow test files and reject production code', () => {
  const scopes = defaultWriteScopesFor('tester')
  for (const file of ['test/helper.test.js', 'tests/integration/a.js', 'src/foo.test.ts', 'src/foo.spec.ts', 'src/__tests__/x.js']) {
    assert.equal(matchesAnyWriteScope(file, scopes), true, file)
  }
  for (const file of ['src/helper.js', 'README.md', 'docs/guide.md']) {
    assert.equal(matchesAnyWriteScope(file, scopes), false, file)
  }
  assert.deepEqual(
    outOfScopeChangedFiles(['src/helper.js', 'test/helper.test.js', 'README.md'], scopes),
    ['src/helper.js', 'README.md'],
  )
  assert.deepEqual(outOfScopeChangedFiles(['src/helper.js'], []), ['src/helper.js'])
  assert.deepEqual(outOfScopeChangedFiles([], []), [])
})

test('write/edit/apply_patch path extraction covers patch headers, moves, and escapes', () => {
  const ws = path.resolve('fake-workspace')
  assert.deepEqual(writePathsFromToolCall('write', { file_path: 'src/new.js', content: 'x' }, ws), ['src/new.js'])
  assert.deepEqual(writePathsFromToolCall('edit', { path: 'src/a.js', old_string: 'a', new_string: 'b' }, ws), ['src/a.js'])
  assert.deepEqual(
    writePathsFromToolCall('write', { file_path: path.join(ws, 'src', 'a.js'), content: 'x' }, ws),
    ['src/a.js'],
  )
  const patch = [
    '*** Begin Patch',
    '*** Add File: src/new.js',
    '+export const created = true',
    '*** Update File: src/old.js',
    '*** Move to: src/moved.js',
    '@@',
    '-old',
    '+new',
    '*** Delete File: docs/obsolete.md',
    '*** End Patch',
  ].join('\n')
  assert.deepEqual(
    writePathsFromToolCall('apply_patch', { input: patch }, ws).sort(),
    ['docs/obsolete.md', 'src/moved.js', 'src/new.js', 'src/old.js'],
  )
  assert.deepEqual(writePathsFromToolCall('write', JSON.stringify({ file_path: 'src/from-string.js' }), ws), ['src/from-string.js'])
  assert.deepEqual(writePathsFromToolCall('pwsh', { command: 'echo hi' }, ws), [], 'shell tools are not path-extracted')

  assert.throws(
    () => writePathsFromToolCall('write', { file_path: '../outside.js' }, ws),
    error => error.code === 'TEAM_WRITE_SCOPE_OUTSIDE_WORKSPACE',
  )
  assert.throws(
    () => writePathsFromToolCall('apply_patch', { input: '*** Begin Patch\n*** Add File: ../escape.js\n+x\n*** End Patch' }, ws),
    error => error.code === 'TEAM_WRITE_SCOPE_OUTSIDE_WORKSPACE',
  )
  assert.throws(
    () => writePathsFromToolCall('write', 'not-json', ws),
    error => error.code === 'TEAM_WRITE_SCOPE_UNVERIFIABLE',
  )
  assert.throws(
    () => writePathsFromToolCall('apply_patch', { input: '*** Begin Patch\n*** End Patch' }, ws),
    error => error.code === 'TEAM_WRITE_SCOPE_UNVERIFIABLE',
  )
})

test('writeScopeToolViolation allows in-scope file tools and denies out-of-scope or unverifiable calls', () => {
  const ws = path.resolve('fake-workspace')
  const scopes = ['src/helper.js', 'test/**']
  assert.equal(writeScopeToolViolation({
    toolName: 'write', args: { file_path: 'src/helper.js', content: 'ok' }, workspaceRoot: ws, scopes,
  }), undefined)
  assert.equal(writeScopeToolViolation({
    toolName: 'pwsh', args: { command: 'node --test' }, workspaceRoot: ws, scopes,
  }), undefined, 'shell commands are not path-scoped here; post-task audit covers them')
  assert.equal(writeScopeToolViolation({
    toolName: 'read', args: { file_path: 'README.md' }, workspaceRoot: ws, scopes,
  }), undefined)

  const denied = writeScopeToolViolation({
    toolName: 'write', args: { file_path: 'src/other.js', content: 'x' }, workspaceRoot: ws, scopes,
  })
  assert.equal(denied.code, 'TEAM_WRITE_SCOPE_DENIED')
  assert.deepEqual(denied.paths, ['src/other.js'])
  assert.match(denied.reason, /outside this task's writeScopes/)

  const patchDenied = writeScopeToolViolation({
    toolName: 'apply_patch',
    args: { input: '*** Begin Patch\n*** Update File: README.md\n@@\n-a\n+b\n*** End Patch' },
    workspaceRoot: ws,
    scopes,
  })
  assert.equal(patchDenied.code, 'TEAM_WRITE_SCOPE_DENIED')
  assert.deepEqual(patchDenied.paths, ['README.md'])

  const emptyScope = writeScopeToolViolation({
    toolName: 'edit', args: { file_path: 'src/helper.js' }, workspaceRoot: ws, scopes: [],
  })
  assert.equal(emptyScope.code, 'TEAM_WRITE_SCOPE_DENIED')

  const unverifiable = writeScopeToolViolation({
    toolName: 'write', args: 'not json', workspaceRoot: ws, scopes,
  })
  assert.equal(unverifiable.code, 'TEAM_WRITE_SCOPE_UNVERIFIABLE')
})

test('write paths reject symlink/junction escapes outside the workspace', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-scope-symlink-'))
  t.after(() => {
    try {
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    } catch {
      // Best-effort test cleanup.
    }
  })
  const ws = path.join(base, 'ws')
  const outside = path.join(base, 'outside')
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true })
  fs.mkdirSync(outside, { recursive: true })
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret\n', 'utf8')
  try {
    fs.symlinkSync(outside, path.join(ws, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    t.skip(`cannot create a directory link in this environment: ${error.code ?? error.message}`)
    return
  }
  assert.throws(
    () => writePathsFromToolCall('write', { file_path: 'link/new.txt', content: 'x' }, ws),
    error => error.code === 'TEAM_WRITE_SCOPE_OUTSIDE_WORKSPACE' && /symlink|junction/.test(error.message),
    'a file tool must not create a file through a link that points outside the workspace',
  )
  assert.throws(
    () => writePathsFromToolCall('apply_patch', { input: '*** Begin Patch\n*** Add File: link/patch.txt\n+x\n*** End Patch' }, ws),
    error => error.code === 'TEAM_WRITE_SCOPE_OUTSIDE_WORKSPACE',
  )
  assert.deepEqual(writePathsFromToolCall('write', { file_path: 'src/ok.txt', content: 'ok' }, ws), ['src/ok.txt'])

  try {
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(ws, 'escape.txt'), 'file')
  } catch {
    return
  }
  assert.throws(
    () => writePathsFromToolCall('write', { file_path: 'escape.txt', content: 'overwrite' }, ws),
    error => error.code === 'TEAM_WRITE_SCOPE_OUTSIDE_WORKSPACE',
    'a file symlink pointing outside must be rejected too',
  )
})

test('writeScopesCanRunInParallel proves disjoint scopes conservatively', () => {
  // Provably disjoint.
  assert.equal(writeScopesCanRunInParallel(['src/a/**'], ['src/b/**'], 'win32'), true)
  assert.equal(writeScopesCanRunInParallel(['docs/**'], ['src/**'], 'linux'), true)
  assert.equal(writeScopesCanRunInParallel(['src/a.js'], ['src/b.js'], 'linux'), true)
  assert.equal(writeScopesCanRunInParallel(['src/a/**'], ['src/b.js'], 'linux'), true)
  assert.equal(writeScopesCanRunInParallel([], ['**'], 'linux'), true, 'an empty scope writes nothing')
  assert.equal(writeScopesCanRunInParallel(['**'], [], 'linux'), true)
  assert.equal(writeScopesCanRunInParallel(['src/a/**', 'docs/**'], ['test/**', 'src/b/**'], 'linux'), true)

  // Potentially overlapping or not provably disjoint.
  assert.equal(writeScopesCanRunInParallel(['**'], ['src/**'], 'linux'), false)
  assert.equal(writeScopesCanRunInParallel(['src/**'], ['src/a/**'], 'linux'), false)
  assert.equal(writeScopesCanRunInParallel(['src/*.js'], ['src/a/**'], 'linux'), false)
  assert.equal(writeScopesCanRunInParallel(['src'], ['src/a/**'], 'linux'), false)
  assert.equal(writeScopesCanRunInParallel(['src/a.js'], ['src/**'], 'linux'), false)
  assert.equal(writeScopesCanRunInParallel(['src/a/**'], ['src/a/**'], 'linux'), false)
  assert.equal(writeScopesCanRunInParallel(['src/foo*/x'], ['src/foobar/x'], 'linux'), false)
  assert.equal(writeScopesCanRunInParallel(['**/*.test.*'], ['src/**'], 'linux'), false)
  assert.equal(writeScopesCanRunInParallel(['SRC/A/**'], ['src/a/**'], 'win32'), false, 'Windows comparison is case-insensitive')
})
