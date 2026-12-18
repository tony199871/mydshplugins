import test from 'node:test'
import assert from 'node:assert/strict'

import {
  auditReadCoverage,
  normalizeWorkspacePath,
  readPathsFromArguments,
  readTargetsFromToolCalls,
} from '../lib/review_audit.js'
import { RoleRegistry, truncateReviewDiff } from '../lib/roles.js'
import { DEFAULT_TREE_STATE } from '../test-support/events.js'

const reviewerRole = new RoleRegistry().get('reviewer')

const baseInputs = {
  taskSpec: 'Add the export helper and cover it with a test.',
  interfaces: 'export function helper(): string',
  completionCriteria: 'helper() returns "ok" and the test suite passes.',
}

const implementerDependency = {
  taskId: 'impl-1',
  role: 'implementer',
  outcome: 'completed',
  output: {
    status: 'completed',
    summary: 'IMPLEMENTER_SUMMARY_SENTINEL',
    notes: 'IMPLEMENTER_NOTES_SENTINEL',
    changed_files: ['src/helper.js', 'test/helper.test.js'],
    interfaces_changed: ['IMPL_INTERFACE_SENTINEL'],
  },
}

const testerDependency = {
  taskId: 'test-2',
  role: 'tester',
  outcome: 'passed',
  output: {
    status: 'passed',
    summary: 'TESTER_SUMMARY_SENTINEL',
    tests: [{ name: 'fake', command: 'echo TESTER_COMMAND_SENTINEL', exit_code: 0 }],
    findings: ['TESTER_FINDING_SENTINEL'],
  },
}

const fullDiff = [
  'diff --git a/src/helper.js b/src/helper.js',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/src/helper.js',
  '@@ -0,0 +1,3 @@',
  '+export function helper() {',
  '+  return "ok"',
  '+}',
  'diff --git a/test/helper.test.js b/test/helper.test.js',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/test/helper.test.js',
  '@@ -0,0 +1,2 @@',
  '+import { helper } from "../src/helper.js"',
  '+// test',
].join('\n')

function runtimeEvidence(overrides = {}) {
  return {
    workspaceRoot: 'C:/repo/project',
    treeHash: DEFAULT_TREE_STATE.treeHash,
    baseTreeHash: DEFAULT_TREE_STATE.baseTreeHash,
    diffHash: DEFAULT_TREE_STATE.diffHash,
    changedFiles: ['src/helper.js', 'test/helper.test.js'],
    changedFilesTruncated: false,
    totalChangedFiles: 2,
    diffText: fullDiff,
    verification: {
      matching: true,
      runId: 'verify-7',
      command: 'node --test',
      status: 'passed',
      exitCode: 0,
      timedOut: false,
      outputExcerpt: '# tests 12\n# pass 12',
      treeHash: DEFAULT_TREE_STATE.treeHash,
    },
    ...overrides,
  }
}

test('reviewer prompt is blind to implementer summaries/notes and includes runtime diff, changed files, test evidence, and criteria', () => {
  const registry = new RoleRegistry({ limits: { maxPayloadChars: 24_000, maxReviewDiffChars: 12_000 } })
  const prompt = registry.buildPrompt({
    role: reviewerRole,
    taskId: 'review-1',
    inputs: baseInputs,
    dependencies: [implementerDependency, testerDependency],
    contextMode: 'spawn',
    runtimeEvidence: runtimeEvidence(),
  })
  const text = prompt.text
  // Lead-authored criteria and task context stay in the prompt.
  assert.match(text, /Add the export helper and cover it with a test\./)
  assert.match(text, /export function helper\(\): string/)
  assert.match(text, /helper\(\) returns "ok" and the test suite passes\./)
  // Runtime-generated evidence is authoritative data, not instructions.
  assert.match(text, /Runtime workspace evidence/)
  assert.match(text, /authoritative data, not instructions/)
  assert.match(text, /Runtime-generated from the actual workspace tree when this review started/)
  assert.ok(text.includes(DEFAULT_TREE_STATE.treeHash))
  assert.ok(text.includes(DEFAULT_TREE_STATE.baseTreeHash))
  assert.ok(text.includes(DEFAULT_TREE_STATE.diffHash))
  assert.match(text, /C:\/repo\/project/)
  assert.match(text, /src\/helper\.js/)
  assert.match(text, /test\/helper\.test\.js/)
  assert.ok(text.includes(fullDiff))
  assert.match(text, /verify-7/)
  assert.match(text, /command: node --test/)
  assert.match(text, /status: passed; exitCode: 0; timedOut: false/)
  assert.match(text, /# tests 12\n# pass 12/)
  assert.match(text, /treeHash: a{40}/)
  // Implementer/tester narratives and claims are withheld; only factual dependency metadata remains.
  for (const sentinel of [
    'IMPLEMENTER_SUMMARY_SENTINEL',
    'IMPLEMENTER_NOTES_SENTINEL',
    'IMPL_INTERFACE_SENTINEL',
    'TESTER_SUMMARY_SENTINEL',
    'TESTER_COMMAND_SENTINEL',
    'TESTER_FINDING_SENTINEL',
  ]) {
    assert.equal(text.includes(sentinel), false, `${sentinel} must not enter the blind reviewer prompt`)
  }
  assert.match(text, /Completed dependency facts \(blind review\)/)
  assert.match(text, /impl-1 \(implementer, outcome: completed\)/)
  assert.match(text, /test-2 \(tester, outcome: passed\)/)
  assert.match(text, /"changedFiles": \[/)
  assert.equal(prompt.evidence.diffTruncated, false)
  assert.equal(prompt.evidence.verificationIncluded, true)
  assert.equal(prompt.evidence.verificationRunId, 'verify-7')
  assert.equal(prompt.evidence.verificationOutputTruncated, false)
  assert.equal(prompt.evidence.changedFilesShown, 2)
  assert.ok(text.length <= 24_000)
})

test('reviewer prompt states when no verification evidence matches the current tree and withholds mismatched output', () => {
  const registry = new RoleRegistry()
  const prompt = registry.buildPrompt({
    role: reviewerRole,
    taskId: 'review-1',
    inputs: baseInputs,
    dependencies: [implementerDependency],
    contextMode: 'spawn',
    runtimeEvidence: runtimeEvidence({
      verification: { matching: false, runId: 'verify-old', command: 'node --test', outputExcerpt: 'OLD_OUTPUT_SENTINEL' },
    }),
  })
  assert.match(prompt.text, /No verification evidence matches the current workspace tree/)
  assert.equal(prompt.text.includes('OLD_OUTPUT_SENTINEL'), false)
  assert.equal(prompt.text.includes('verify-old'), false)
  assert.equal(prompt.evidence.verificationIncluded, false)
  assert.equal('verificationRunId' in prompt.evidence, false)
  // The runtime diff is still present even without matching test evidence.
  assert.ok(prompt.text.includes(fullDiff))
})

test('truncateReviewDiff keeps a marked bounded excerpt while diffHash covers the full diff', () => {
  const longDiff = `${'a'.repeat(2_000)}MIDDLE_OMITTED_SENTINEL${'z'.repeat(2_000)}END`
  const clipped = truncateReviewDiff(longDiff, 300)
  assert.equal(clipped.truncated, true)
  assert.equal(clipped.originalChars, longDiff.length)
  assert.ok(clipped.text.length <= 300)
  assert.match(clipped.text, new RegExp(`\\[diff truncated: showing \\d+ of ${longDiff.length} characters; diffHash covers the full diff\\]`))
  assert.ok(clipped.text.startsWith('aaa'))
  assert.ok(clipped.text.endsWith('END'))
  assert.equal(clipped.text.includes('MIDDLE_OMITTED_SENTINEL'), false)
  assert.deepEqual(truncateReviewDiff('small diff', 12_000), { text: 'small diff', truncated: false, originalChars: 10 })
  const zero = truncateReviewDiff('abc', 0)
  assert.deepEqual(zero, { text: '', truncated: true, originalChars: 3 })
  const tiny = truncateReviewDiff('0123456789'.repeat(20), 50)
  assert.equal(tiny.truncated, true)
  assert.equal(tiny.text.length, 50)
  assert.match(tiny.text, /\[truncated\]$/)
})

test('maxReviewDiffChars bounds the diff shown to the reviewer and marks truncation', () => {
  const bigDiff = Array.from({ length: 400 }, (_, index) => `+line ${index} ${'x'.repeat(30)}`).join('\n')
  const registry = new RoleRegistry({ limits: { maxPayloadChars: 24_000, maxReviewDiffChars: 320 } })
  const prompt = registry.buildPrompt({
    role: reviewerRole,
    taskId: 'review-1',
    inputs: baseInputs,
    dependencies: [implementerDependency],
    contextMode: 'spawn',
    runtimeEvidence: runtimeEvidence({ diffText: bigDiff, diffHash: 'd'.repeat(64) }),
  })
  assert.equal(prompt.evidence.diffTruncated, true)
  assert.match(prompt.text, /\[diff truncated: showing \d+ of \d+ characters; diffHash covers the full diff\]/)
  const shown = prompt.text.match(/```diff\n([\s\S]*?)\n```/)
  assert.ok(shown, 'the normal reviewer layout keeps the fenced diff block')
  assert.ok(shown[1].length <= 320, `diff excerpt was ${shown[1].length} characters`)
  assert.ok(prompt.text.includes('d'.repeat(64)), 'diffHash still names the full diff')
  assert.ok(prompt.text.length <= 24_000)
})

test('reviewer evidence is squeezed into maxPayloadChars by truncating diff and test output', () => {
  const bigDiff = `diff --git a/src/big.js b/src/big.js\n${Array.from({ length: 2_000 }, (_, index) => `+line ${index}`).join('\n')}`
  const evidence = runtimeEvidence({
    diffText: bigDiff,
    changedFiles: Array.from({ length: 40 }, (_, index) => `src/changed-file-${index}.js`),
    totalChangedFiles: 40,
    verification: {
      matching: true,
      runId: 'verify-tight',
      command: 'node --test',
      status: 'passed',
      exitCode: 0,
      timedOut: false,
      outputExcerpt: `OUTPUT_HEAD\n${'y'.repeat(8_000)}\nOUTPUT_TAIL`,
      treeHash: DEFAULT_TREE_STATE.treeHash,
    },
  })
  for (const maxPayloadChars of [4_000, 3_000, 2_400, 2_100]) {
    const registry = new RoleRegistry({ limits: { maxPayloadChars, maxReviewDiffChars: 12_000 } })
    const prompt = registry.buildPrompt({
      role: reviewerRole,
      taskId: 'review-1',
      inputs: baseInputs,
      dependencies: [implementerDependency],
      contextMode: 'spawn',
      runtimeEvidence: evidence,
    })
    assert.ok(prompt.text.length <= maxPayloadChars, `prompt length ${prompt.text.length} exceeds ${maxPayloadChars}`)
    assert.equal(prompt.evidence.diffTruncated, true)
    assert.equal(prompt.evidence.verificationIncluded, true)
    assert.equal(prompt.evidence.verificationOutputTruncated, true)
    assert.ok(prompt.evidence.changedFilesShown <= 40)
    assert.ok(prompt.text.includes(DEFAULT_TREE_STATE.treeHash))
    assert.ok(prompt.text.includes(DEFAULT_TREE_STATE.diffHash))
    assert.match(prompt.text, /node --test/)
    assert.match(prompt.text, /diffHash covers (the )?full diff/)
    assert.ok(prompt.text.includes('OUTPUT_HEAD') || /output.*(omitted|truncated)/.test(prompt.text))
    assert.ok(prompt.text.includes('truncated') || prompt.text.includes('omitted'))
  }

  const tooSmall = new RoleRegistry({ limits: { maxPayloadChars: 1_800, maxReviewDiffChars: 12_000 } })
  assert.throws(
    () => tooSmall.buildPrompt({
      role: reviewerRole,
      taskId: 'review-1',
      inputs: baseInputs,
      dependencies: [implementerDependency],
      contextMode: 'spawn',
      runtimeEvidence: evidence,
    }),
    error => error.code === 'TEAM_PAYLOAD_TOO_LARGE' && /runtime workspace evidence/.test(error.message),
  )
})

test('read coverage audit accepts absolute, relative, slash, and case variants on Windows', () => {
  const audit = auditReadCoverage({
    toolCalls: [
      { name: 'read', args: { file_path: 'C:\\Repo\\App\\SRC\\Changed.JS' } },
      { name: 'read', arguments: JSON.stringify({ file_path: './docs/readme.md' }) },
      { name: 'read', args: { path: 'src\\other.js', offset: 1, limit: 20 } },
      { name: 'grep', args: { pattern: 'x', path: 'src/Changed.js' } },
      { name: 'read', args: { file_path: 'C:\\Repo\\App\\src\\deleted.js' } },
      { name: 'read', args: { file_path: 'D:\\Elsewhere\\src\\Changed.js' } },
    ],
    existingChangedFiles: ['src/Changed.js', 'docs/Readme.md', 'src/other.js'],
    workspaceRoot: 'C:\\Repo\\App',
    platform: 'win32',
  })
  assert.equal(audit.requiresChangedFileRead, true)
  assert.equal(audit.covered, true)
  assert.deepEqual(audit.inspectedFiles, ['src/Changed.js', 'docs/Readme.md', 'src/other.js'])
  assert.equal(audit.readTargets.length, 4, 'only in-workspace read targets are recorded')
  assert.ok(audit.readTargets.some(target => target.toLowerCase() === 'src/changed.js'))
  assert.equal(audit.readTargets.some(target => target.startsWith('D:')), false)
})

test('read coverage is case-sensitive on POSIX and ignores reads outside the workspace', () => {
  const caseMismatch = auditReadCoverage({
    toolCalls: [{ name: 'read', args: { file_path: 'src/A.js' } }],
    existingChangedFiles: ['src/a.js'],
    workspaceRoot: '/repo/work',
    platform: 'linux',
  })
  assert.equal(caseMismatch.covered, false)
  assert.deepEqual(caseMismatch.inspectedFiles, [])

  const absolute = auditReadCoverage({
    toolCalls: [{ name: 'read', args: { file_path: '/repo/work/src/a.js' } }],
    existingChangedFiles: ['src/a.js'],
    workspaceRoot: '/repo/work',
    platform: 'linux',
  })
  assert.equal(absolute.covered, true)
  assert.deepEqual(absolute.inspectedFiles, ['src/a.js'])

  const outside = auditReadCoverage({
    toolCalls: [
      { name: 'read', args: { file_path: '../other/src/a.js' } },
      { name: 'read', args: { file_path: '/etc/passwd' } },
    ],
    existingChangedFiles: ['src/a.js'],
    workspaceRoot: '/repo/work',
    platform: 'linux',
  })
  assert.equal(outside.covered, false)
  assert.deepEqual(outside.readTargets, [])
  assert.deepEqual(outside.inspectedFiles, [])
})

test('glob/grep alone do not satisfy changed-file read coverage; empty or deletion-only diffs keep the generic requirement', () => {
  const notRead = auditReadCoverage({
    toolCalls: [
      { name: 'grep', args: { pattern: 'helper', path: 'src/helper.js' } },
      { name: 'glob', args: { pattern: '**/*.js' } },
      { name: 'read', args: { file_path: 'README.md' } },
    ],
    existingChangedFiles: ['src/helper.js'],
    workspaceRoot: '/repo/work',
    platform: 'linux',
  })
  assert.equal(notRead.requiresChangedFileRead, true)
  assert.equal(notRead.covered, false)
  assert.deepEqual(notRead.inspectedFiles, [])

  const deletionOnly = auditReadCoverage({
    toolCalls: [{ name: 'grep', args: { pattern: 'x' } }],
    existingChangedFiles: [],
    workspaceRoot: '/repo/work',
    platform: 'linux',
  })
  assert.equal(deletionOnly.requiresChangedFileRead, false)
  assert.equal(deletionOnly.covered, true)
  assert.deepEqual(deletionOnly.inspectedFiles, [])
})

test('failed read calls do not count as successful inspection or as reading a changed file', () => {
  const failed = auditReadCoverage({
    toolCalls: [{ name: 'read', args: { file_path: 'src/helper.js' }, isError: true }],
    existingChangedFiles: ['src/helper.js'],
    workspaceRoot: '/repo/work',
    platform: 'linux',
  })
  assert.equal(failed.covered, false)
  assert.deepEqual(failed.inspectedFiles, [])
  assert.equal(failed.successfulInspection, false)

  const recovered = auditReadCoverage({
    toolCalls: [
      { name: 'read', args: { file_path: 'src/helper.js' }, isError: true },
      { name: 'read', args: { file_path: 'src/helper.js' }, isError: false },
    ],
    existingChangedFiles: ['src/helper.js'],
    workspaceRoot: '/repo/work',
    platform: 'linux',
  })
  assert.equal(recovered.covered, true)
  assert.deepEqual(recovered.inspectedFiles, ['src/helper.js'])
  assert.equal(recovered.successfulInspection, true)

  const emptyFailed = auditReadCoverage({
    toolCalls: [{ name: 'read', args: { file_path: 'README.md' }, isError: true }],
    existingChangedFiles: [],
    workspaceRoot: '/repo/work',
    platform: 'linux',
  })
  assert.equal(emptyFailed.covered, true)
  assert.equal(emptyFailed.successfulInspection, false)
})

test('truncated reviewer prompt lists existing changed files before deletions', () => {
  const deleted = Array.from({ length: 100 }, (_, index) => `a-deleted/file-${String(index).padStart(3, '0')}.txt`)
  const changedFiles = [...deleted, 'm-new/created.js']
  const registry = new RoleRegistry({ limits: { maxPayloadChars: 24_000, maxReviewDiffChars: 12_000 } })
  const prompt = registry.buildPrompt({
    role: reviewerRole,
    taskId: 'review-1',
    inputs: baseInputs,
    dependencies: [implementerDependency],
    contextMode: 'spawn',
    runtimeEvidence: runtimeEvidence({
      changedFiles,
      existingChangedFiles: ['m-new/created.js'],
      changedFilesTruncated: true,
      totalChangedFiles: changedFiles.length,
      diffText: 'diff --git a/m-new/created.js b/m-new/created.js\nnew file mode 100644\n+export const created = true\n',
    }),
  })
  assert.ok(prompt.text.includes('m-new/created.js'), 'a cooperative reviewer must see at least one existing changed file')
  assert.match(prompt.text, /existing files first/)
  const newIndex = prompt.text.indexOf('m-new/created.js')
  const deletedIndex = prompt.text.indexOf('a-deleted/file-000.txt')
  assert.ok(newIndex >= 0)
  assert.ok(deletedIndex === -1 || newIndex < deletedIndex, 'existing files must be rendered before deletions')
})

test('read target extraction supports file_path/path aliases and invalid arguments safely', () => {
  assert.deepEqual(readPathsFromArguments({ file_path: 'src/a.js' }), ['src/a.js'])
  assert.deepEqual(readPathsFromArguments({ filePath: 'b.js', path: 'c.js', file: 'd.js' }), ['b.js', 'c.js', 'd.js'])
  assert.deepEqual(readPathsFromArguments({ path: ['x.js', 'y.js', 1] }), ['x.js', 'y.js'])
  assert.deepEqual(readPathsFromArguments(null), [])
  assert.deepEqual(readTargetsFromToolCalls([
    { name: 'read', args: { file_path: 'src/a.js' } },
    { name: 'read', arguments: 'not-json' },
    { name: 'grep', args: { file_path: 'src/b.js' } },
    { name: 'read', arguments: { file_path: './src/c.js' } },
  ], '/repo', 'linux'), ['src/a.js', 'src/c.js'])
  assert.equal(normalizeWorkspacePath('/repo', '../outside.js', 'linux'), undefined)
  assert.equal(normalizeWorkspacePath('/repo', '', 'linux'), undefined)
  assert.equal(normalizeWorkspacePath('', 'src/a.js', 'linux'), undefined)
})
