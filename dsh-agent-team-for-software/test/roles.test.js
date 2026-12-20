import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ROLE_DEFINITIONS,
  RoleRegistry,
} from '../lib/roles.js'
import { ROLE_IDS, STRUCTURED_OUTPUT_TOOL } from '../lib/protocol.js'

const registry = new RoleRegistry()

const validImplementer = {
  taskSpec: 'Add a small helper and tests.',
  interfaces: 'export function helper(): string',
  completionCriteria: 'Helper returns "ok"; tests pass.',
}

const validImplementerOutput = {
  status: 'completed',
  summary: 'Added helper and tests.',
  changed_files: ['src/helper.js', 'test/helper.test.js'],
  interfaces_changed: ['src/helper.js'],
}

const validReviewerOutput = {
  verdict: 'pass',
  summary: 'Change satisfies the criteria.',
  findings: [],
}

test('reviewer is read-only and cannot be dispatched as an implementation member', () => {
  const reviewer = registry.get(ROLE_IDS.reviewer)
  assert.deepEqual(reviewer.allowedTools, ['read', 'glob', 'grep'])
  assert.deepEqual(reviewer.allowedContextModes, ['spawn'])
  assert.equal(reviewer.dispatchable, false)
  assert.throws(() => registry.getDispatchRole(ROLE_IDS.reviewer), error => error.code === 'TEAM_ROLE_NOT_DISPATCHABLE')
})

test('unknown roles and fields fail closed', () => {
  assert.throws(() => registry.get('architect'), error => error.code === 'TEAM_ROLE_UNKNOWN')
  const role = registry.getDispatchRole(ROLE_IDS.implementer)
  assert.throws(
    () => registry.validateInputs(role, { ...validImplementer, debugTrace: 'secret parent stdout' }),
    error => error.code === 'TEAM_INPUT_UNKNOWN' && /debugTrace/.test(error.message),
  )
  assert.throws(
    () => registry.validateInputs(role, { ...validImplementer, parentHistory: [{ role: 'user' }] }),
    error => error.code === 'TEAM_INPUT_UNKNOWN',
  )
})

test('input contracts enforce required fields, optional role fields, and size caps', () => {
  const implementer = registry.getDispatchRole(ROLE_IDS.implementer)
  const tester = registry.getDispatchRole(ROLE_IDS.tester)
  const reviewer = registry.get(ROLE_IDS.reviewer)

  assert.throws(
    () => registry.validateInputs(implementer, { taskSpec: 'x', completionCriteria: 'y', focus: 'not for implementers' }),
    error => error.code === 'TEAM_INPUT_UNKNOWN' && /focus/.test(error.message),
  )
  assert.deepEqual(
    registry.validateInputs(tester, { taskSpec: 'x', completionCriteria: 'y', focus: 'edge cases' }),
    { taskSpec: 'x', completionCriteria: 'y', focus: 'edge cases' },
  )
  assert.deepEqual(
    registry.validateInputs(reviewer, { taskSpec: 'x', completionCriteria: 'y' }),
    { taskSpec: 'x', completionCriteria: 'y' },
  )
  assert.throws(
    () => registry.validateInputs(implementer, { taskSpec: 'x' }),
    error => error.code === 'TEAM_INPUT_INVALID' && /completionCriteria/.test(error.message),
  )
  assert.throws(
    () => registry.validateInputs(implementer, { taskSpec: '   ', completionCriteria: 'y' }),
    error => error.code === 'TEAM_INPUT_INVALID',
  )
  assert.throws(
    () => registry.validateInputs(implementer, { taskSpec: 'x'.repeat(20_000), completionCriteria: 'y' }),
    error => error.code === 'TEAM_INPUT_TOO_LARGE',
  )
})

test('context mode rules: spawn default, fork only with explicit need, reviewer never forks', () => {
  const implementer = registry.getDispatchRole(ROLE_IDS.implementer)
  const reviewer = registry.get(ROLE_IDS.reviewer)

  assert.deepEqual(registry.validateContextMode(implementer, undefined, undefined), {
    contextMode: 'spawn',
    needsParentContext: false,
  })
  assert.deepEqual(registry.validateContextMode(implementer, 'fork', true), {
    contextMode: 'fork',
    needsParentContext: true,
  })
  assert.throws(
    () => registry.validateContextMode(implementer, 'fork', false),
    error => error.code === 'TEAM_PARENT_CONTEXT_REQUIRED',
  )
  assert.throws(
    () => registry.validateContextMode(implementer, 'fork', undefined),
    error => error.code === 'TEAM_PARENT_CONTEXT_REQUIRED',
  )
  assert.throws(
    () => registry.validateContextMode(implementer, 'spawn', true),
    error => error.code === 'TEAM_CONTEXT_MODE_FORBIDDEN',
  )
  assert.throws(
    () => registry.validateContextMode(reviewer, 'fork', true),
    error => error.code === 'TEAM_CONTEXT_MODE_FORBIDDEN',
  )
  assert.throws(
    () => registry.validateContextMode(implementer, 'inherit', undefined),
    error => error.code === 'TEAM_CONTEXT_MODE_INVALID',
  )
})

test('dependency contracts require a completed implementer and reject missing or blocked tasks', () => {
  const tester = registry.getDispatchRole(ROLE_IDS.tester)
  const reviewer = registry.get(ROLE_IDS.reviewer)
  const tasks = new Map([
    ['impl-ok', { taskId: 'impl-ok', role: 'implementer', outcome: 'completed', taskStatus: 'completed' }],
    ['impl-blocked', { taskId: 'impl-blocked', role: 'implementer', outcome: 'blocked', taskStatus: 'completed' }],
    ['tester-1', { taskId: 'tester-1', role: 'tester', outcome: 'passed', taskStatus: 'completed' }],
  ])
  const lookup = id => tasks.get(id)

  assert.deepEqual(registry.validateDependencies(tester, ['impl-ok'], lookup).map(task => task.taskId), ['impl-ok'])
  assert.throws(
    () => registry.validateDependencies(tester, ['impl-blocked'], lookup),
    error => error.code === 'TEAM_DEPENDENCY_UNSATISFIED',
  )
  assert.throws(
    () => registry.validateDependencies(tester, ['missing'], lookup),
    error => error.code === 'TEAM_DEPENDENCY_MISSING',
  )
  assert.throws(
    () => registry.validateDependencies(tester, ['impl-ok', 'impl-ok'], lookup),
    error => error.code === 'TEAM_DEPENDENCY_INVALID',
  )
  assert.throws(
    () => registry.validateDependencies(tester, ['tester-1'], lookup),
    error => error.code === 'TEAM_DEPENDENCY_UNSATISFIED',
  )
  assert.deepEqual(
    registry.validateDependencies(reviewer, ['impl-ok', 'tester-1'], lookup).map(task => task.taskId),
    ['impl-ok', 'tester-1'],
  )
})

test('output contracts validate shape, enums, nested arrays, and reject extra fields', () => {
  const implementer = registry.getDispatchRole(ROLE_IDS.implementer)
  const tester = registry.getDispatchRole(ROLE_IDS.tester)
  const reviewer = registry.get(ROLE_IDS.reviewer)

  assert.deepEqual(registry.validateOutput(implementer, validImplementerOutput), validImplementerOutput)
  assert.throws(
    () => registry.validateOutput(implementer, { ...validImplementerOutput, debug: 'leak' }),
    error => error.code === 'TEAM_OUTPUT_INVALID' && /additional property/.test(error.message),
  )
  assert.throws(
    () => registry.validateOutput(implementer, { status: 'completed', summary: 'x' }),
    error => error.code === 'TEAM_OUTPUT_INVALID' && /changed_files/.test(error.message),
  )
  assert.throws(
    () => registry.validateOutput(implementer, { ...validImplementerOutput, status: 'done' }),
    error => error.code === 'TEAM_OUTPUT_INVALID',
  )
  assert.deepEqual(registry.validateOutput(reviewer, validReviewerOutput), validReviewerOutput)
  assert.throws(
    () => registry.validateOutput(reviewer, { ...validReviewerOutput, verdict: 'looks-good' }),
    error => error.code === 'TEAM_OUTPUT_INVALID',
  )
  const testerOutput = {
    status: 'passed',
    summary: 'All tests pass.',
    tests: [{ name: 'unit', command: 'node --test', exit_code: 0 }],
    findings: [],
  }
  assert.deepEqual(registry.validateOutput(tester, testerOutput), testerOutput)
  assert.throws(
    () => registry.validateOutput(tester, { ...testerOutput, tests: [{ command: 'node --test' }] }),
    error => error.code === 'TEAM_OUTPUT_INVALID' && /exit_code/.test(error.message),
  )
})

test('spawn payload contains only declared inputs and compact dependency artifacts', () => {
  const role = registry.getDispatchRole(ROLE_IDS.tester)
  const dependency = {
    taskId: 'impl-1',
    role: 'implementer',
    outcome: 'completed',
    output: {
      ...validImplementerOutput,
      secretParentTranscript: 'SHOULD-NOT-APPEAR',
    },
  }
  const prompt = registry.buildPrompt({
    role,
    taskId: 'test-1',
    inputs: {
      ...validImplementer,
      debugTrace: 'SHOULD-NOT-APPEAR-EITHER',
    },
    dependencies: [dependency],
    contextMode: 'spawn',
  })
  assert.match(prompt.text, /Task specification/)
  assert.match(prompt.text, /Add a small helper and tests\./)
  assert.match(prompt.text, /Relevant interfaces/)
  assert.match(prompt.text, /Completion criteria/)
  assert.match(prompt.text, /spawn/)
  assert.match(prompt.text, /changedFiles/)
  assert.doesNotMatch(prompt.text, /SHOULD-NOT-APPEAR/)
  assert.doesNotMatch(prompt.text, /debugTrace/)
  assert.doesNotMatch(prompt.text, /parentHistory/)
  assert.doesNotMatch(prompt.text, /secretParentTranscript/)
})

test('member prompt includes effective writeScopes and omits the section when scopes are not supplied', () => {
  const role = registry.getDispatchRole(ROLE_IDS.implementer)
  const scoped = registry.buildPrompt({
    role,
    taskId: 'impl-1',
    inputs: validImplementer,
    dependencies: [],
    contextMode: 'spawn',
    writeScopes: ['src/helper.js', 'test/**'],
  })
  assert.match(scoped.text, /## Write scopes/)
  assert.match(scoped.text, /- src\/helper\.js/)
  assert.match(scoped.text, /- test\/\*\*/)
  assert.match(scoped.text, /Shell commands are not path-scoped/)
  const noShell = registry.buildPrompt({
    role,
    taskId: 'impl-1',
    inputs: validImplementer,
    dependencies: [],
    contextMode: 'spawn',
    writeScopes: ['src/helper.js'],
    allowShell: false,
  })
  assert.match(noShell.text, /## Shell access/)
  assert.match(noShell.text, /Shell tools \(pwsh\/bash\) are disabled/)
  const worktree = registry.buildPrompt({
    role,
    taskId: 'impl-1',
    inputs: validImplementer,
    dependencies: [],
    contextMode: 'spawn',
    writeScopes: ['src/helper.js'],
    isolation: 'worktree',
  })
  assert.match(worktree.text, /## Isolated worktree/)
  assert.match(worktree.text, /only changed files inside writeScopes are integrated/)
  const unscoped = registry.buildPrompt({
    role,
    taskId: 'impl-1',
    inputs: validImplementer,
    dependencies: [],
    contextMode: 'spawn',
  })
  assert.doesNotMatch(unscoped.text, /## Write scopes/)
})

test('fork payload declares the snapshot and non-inherited boundary; oversized payloads fail', () => {
  const role = registry.getDispatchRole(ROLE_IDS.implementer)
  const forkPrompt = registry.buildPrompt({
    role,
    taskId: 'impl-1',
    inputs: validImplementer,
    dependencies: [],
    contextMode: 'fork',
  })
  assert.match(forkPrompt.text, /one-time snapshot/)
  assert.match(forkPrompt.text, /not inherited/)

  const tinyRegistry = new RoleRegistry({ limits: { maxPayloadChars: 200 } })
  assert.throws(
    () => tinyRegistry.buildPrompt({
      role,
      taskId: 'impl-1',
      inputs: validImplementer,
      dependencies: [],
      contextMode: 'spawn',
    }),
    error => error.code === 'TEAM_PAYLOAD_TOO_LARGE',
  )
})

test('tool boundary plan enforces allowed tools and rejects missing or extra surfaces', () => {
  const reviewer = registry.get(ROLE_IDS.reviewer)
  const implementer = registry.getDispatchRole(ROLE_IDS.implementer)
  const standardTools = [
    'read', 'glob', 'grep', 'write', 'edit', 'apply_patch', 'pwsh', 'bash',
    'read_image', 'subagent', STRUCTURED_OUTPUT_TOOL,
  ]
  const reviewerPlan = registry.planToolBoundary(reviewer, standardTools)
  assert.deepEqual(reviewerPlan.allow, ['read', 'glob', 'grep'])
  assert.deepEqual(reviewerPlan.missingRequired, [])
  assert.deepEqual(reviewerPlan.missingAnyOf, [])
  const reviewerVisible = [...reviewerPlan.allow, STRUCTURED_OUTPUT_TOOL]
  assert.deepEqual(registry.auditVisibleTools(reviewer, reviewerVisible), {
    extras: [], missingRequired: [], missingAnyOf: [],
  })
  assert.deepEqual(
    registry.auditVisibleTools(reviewer, [...reviewerVisible, 'write']).extras,
    ['write'],
  )
  // A host-injected own-scope tool can survive the allow mask; the role guard
  // still denies it, so it must not fail the visibility audit.
  assert.deepEqual(
    registry.auditVisibleTools(reviewer, [...reviewerVisible, 'cua_run_code']).extras,
    [],
  )
  assert.deepEqual(
    registry.auditVisibleTools(reviewer, ['read', STRUCTURED_OUTPUT_TOOL]).missingRequired,
    ['glob', 'grep'],
  )

  const implementerPlan = registry.planToolBoundary(implementer, standardTools)
  assert.deepEqual(implementerPlan.allow, [
    'read', 'glob', 'grep', 'write', 'edit', 'apply_patch', 'pwsh', 'bash',
  ])
  const noShell = implementerPlan.allow.filter(name => name !== 'pwsh' && name !== 'bash')
  assert.deepEqual(
    registry.auditVisibleTools(implementer, [...noShell, STRUCTURED_OUTPUT_TOOL]).missingAnyOf,
    [],
  )
  assert.deepEqual(
    registry.planToolBoundary(implementer, ['read', 'glob', 'grep', 'write', 'edit', 'apply_patch']).missingAnyOf,
    [],
  )
  assert.deepEqual(
    registry.planToolBoundary(implementer, ['read', 'glob', 'grep', 'write', 'edit', 'apply_patch']).missingRequired,
    [],
  )
})

test('role contracts are code-defined with the required fields', () => {
  for (const role of Object.values(ROLE_DEFINITIONS)) {
    assert.ok(role.requiredInputs === undefined || Array.isArray(role.requiredInputs) || role.inputs)
    assert.ok(role.outputSchema && role.outputSchema.type === 'object')
    assert.ok(Array.isArray(role.allowedTools) && role.allowedTools.length > 0)
    assert.ok(role.inputs)
  }
})
