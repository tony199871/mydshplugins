import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'

import {
  LEAD_POLICY_ALWAYS,
  LEAD_POLICY_AUTO,
} from '../lib/lead-policy.js'
import { EVIDENCE_VERSION } from '../lib/protocol.js'

/**
 * The package has no installed peer dependencies in the unit-test environment.
 * These stubs provide just enough of the DSH host contracts to import
 * `index.js` and exercise Config, the Lead policy section registration, and
 * the team_roles/getLimits output without a running host.
 */
const CORDIS_STUB = `
export class Service {
  static init = 'dshServiceInit'
  constructor(ctx, name) {
    this.ctx = ctx
    this.name = name
  }
}
`

const SCHEMASTERY_STUB = `
function createSchema(type, props = {}) {
  const schema = { type, ...props, meta: {} }
  schema.default = (value) => { schema.meta.default = value; return schema }
  schema.step = () => schema
  schema.min = () => schema
  schema.max = () => schema
  schema.pattern = () => schema
  schema.description = () => schema
  return schema
}
const z = {
  boolean: () => createSchema('boolean'),
  number: () => createSchema('number'),
  string: () => createSchema('string'),
  array: (inner) => createSchema('array', { inner }),
  const: (value) => createSchema('const', { value }),
  union: (list) => createSchema('union', { list: [...list] }),
  object: (dict) => createSchema('object', { dict }),
}
export default z
`

const LLM_STUB = `
export class HarnessError extends Error {
  constructor(message, code) {
    super(message)
    this.name = 'HarnessError'
    this.code = code
  }
}
`

const TOOLS_STUB = `
export function defineTool(definition) { return definition }
export function validateJsonSchemaValue() { return { valid: true, errors: [] } }
export function assertObjectJsonSchema() {}
`

const toDataUrl = source => `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`

const STUBS = {
  '@deepseek-ai/cordis': toDataUrl(CORDIS_STUB),
  '@deepseek-ai/schemastery': toDataUrl(SCHEMASTERY_STUB),
  '@deepseek-ai/dsh-llm': toDataUrl(LLM_STUB),
  '@deepseek-ai/dsh-tools': toDataUrl(TOOLS_STUB),
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (Object.hasOwn(STUBS, specifier)) return { url: STUBS[specifier], shortCircuit: true }
    return nextResolve(specifier, context)
  },
})

const { Config, TeamOrchestrator } = await import('../index.js')

/** Minimal host context that captures the section, guards, tools, and listeners the Service registers. */
function createHost() {
  const state = { sections: [], guards: [], tools: [], listeners: [] }
  const root = { id: 'root' }
  const child = { id: 'child' }
  const ctx = {
    on(event, handler) {
      state.listeners.push({ event, handler })
    },
    effect(fn) {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    tools: {
      guard(fn) {
        state.guards.push(fn)
        return () => {}
      },
      register(definition) {
        state.tools.push(definition)
        return () => {}
      },
    },
    systemPrompt: {
      getSectionOrder(name) {
        if (name === 'DEPLOYMENT_PERSONA_SUFFIX') return 10200
        if (name === 'TOOLS') return 500
        return undefined
      },
      section(section) {
        state.sections.push(section)
      },
    },
    subagents: {
      rootOf(agent) {
        return agent === child ? root : agent
      },
    },
  }
  return { ctx, state, root, child }
}

function startService(config) {
  const host = createHost()
  const service = new TeamOrchestrator(host.ctx, config)
  service.dshServiceInit()
  return { ...host, service }
}

test('Config exposes delegationMode as an auto | always | off enum defaulting to auto', () => {
  const field = Config.dict.delegationMode
  assert.equal(field.type, 'union')
  assert.deepEqual(field.list, ['auto', 'always', 'off'])
  assert.equal(field.meta.default, 'auto')
  for (const name of ['maxMembers', 'maxConcurrent', 'tokenBudget', 'memberTokenOverhead', 'maxPayloadChars', 'maxReviewDiffChars', 'protectedTools', 'blockedDelegationTools', 'presets']) {
    assert.ok(Config.dict[name], `existing config field ${name} must remain in the schema`)
  }
  assert.equal(Config.dict.maxReviewDiffChars.type, 'number')
  assert.equal(Config.dict.maxReviewDiffChars.meta.default, 12000)
})

test('cordis.patch.yml carries the auto default alongside the existing defaults', () => {
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assert.match(patch, /^\s+delegationMode: auto$/m)
  assert.match(patch, /^\s+maxMembers: 8$/m)
  assert.match(patch, /^\s+maxReviewDiffChars: 12000$/m)
  assert.match(patch, /^\s+blockedDelegationTools:\s*$/m)
})

test('default Service registers the Lead policy section with auto text for the root only', () => {
  const { service, state, root, child } = startService({})
  assert.equal(state.sections.length, 1)
  const section = state.sections[0]
  assert.equal(section.name, 'software-team:lead-policy')
  assert.equal(section.order, 10190)
  assert.equal(section.interpolate, false)
  assert.match(section.retirement, /software-team workflow is no longer active/)
  assert.equal(section.text({ agent: root }), LEAD_POLICY_AUTO)
  assert.equal(section.text({ agent: child }), '')
  assert.equal(service.getLimits().delegationMode, 'auto')
})

test('getLimits, listRoleContracts, and team_roles expose the active delegation mode', async () => {
  for (const [mode, expectedText] of [['auto', LEAD_POLICY_AUTO], ['always', LEAD_POLICY_ALWAYS], ['off', '']]) {
    const { service, state, root } = startService({ delegationMode: mode })
    assert.equal(state.sections[0].text({ agent: root }), expectedText, `${mode} policy text`)
    assert.equal(service.getLimits().delegationMode, mode)
    assert.equal(service.listRoleContracts().limits.delegationMode, mode)

    const rolesTool = state.tools.find(tool => tool.name === 'team_roles')
    assert.ok(rolesTool, 'team_roles tool must be registered')
    const output = await rolesTool.execute({})
    assert.equal(output.limits.delegationMode, mode)
    assert.match(output.text, new RegExp(`Delegation mode: ${mode}\\.`))
    assert.match(output.text, /Hard limits: maxMembers=8, maxConcurrent=4, tokenBudget=50000000/)
    assert.equal(output.roles.length, 3)
  }
})

test('existing config overrides keep working and delegationMode falls back to auto when omitted', () => {
  const { service } = startService({
    maxMembers: 3,
    tokenBudget: 5000,
    maxPayloadChars: 2048,
    protectedTools: ['custom_merge'],
  })
  assert.deepEqual(service.getLimits(), {
    delegationMode: 'auto',
    maxMembers: 3,
    maxConcurrent: 4,
    tokenBudget: 5000,
    memberTokenOverhead: 4000,
    maxSubagentDepth: 1,
    maxPayloadChars: 2048,
  })
  assert.deepEqual(service.config.protectedTools, ['custom_merge'])
  assert.equal(service.config.maxTaskSpecChars, 12000)
  assert.equal(service.config.maxReviewDiffChars, 12000)
})

test('maxReviewDiffChars is a positive integer config of at least 128 with a 12000 default', () => {
  const { service } = startService({ maxReviewDiffChars: 4096 })
  assert.equal(service.config.maxReviewDiffChars, 4096)
  assert.equal(service.roles.limits.maxReviewDiffChars, 4096)
  for (const value of [0, -1, 1, 127, 1.5, '12000', null]) {
    assert.throws(
      () => startService({ maxReviewDiffChars: value }),
      error => error.code === 'TEAM_CONFIG_INVALID' && /maxReviewDiffChars/.test(error.message),
      `maxReviewDiffChars ${JSON.stringify(value)} must be rejected`,
    )
  }
})

test('an unsupported delegationMode is rejected as a config error', () => {
  for (const delegationMode of ['sometimes', 'AUTO', '', null, 1]) {
    assert.throws(
      () => startService({ delegationMode }),
      error => error.code === 'TEAM_CONFIG_INVALID' && /delegationMode must be one of: auto, always, off/.test(error.message),
      `delegationMode ${JSON.stringify(delegationMode)} must be rejected`,
    )
  }
})

test('evidence tool schemas and presentationMeta expose version 2 tree-binding fields', () => {
  const { state } = startService({})
  const tools = Object.fromEntries(state.tools.map(tool => [tool.name, tool]))
  assert.deepEqual(TeamOrchestrator.inject, ['tools', 'subagents', 'systemPrompt', 'workingDirectory'])
  assert.equal(EVIDENCE_VERSION, 2)

  const verify = tools.run_verification
  for (const field of ['treeHash', 'baseTreeHash', 'diffHash']) {
    assert.equal(verify.output.schema.properties[field]?.required, true, `verification schema must require ${field}`)
  }
  const verifyValue = {
    runId: 'verify-wiring',
    status: 'passed',
    passed: true,
    exitCode: 0,
    timedOut: false,
    signal: null,
    command: 'node --test',
    durationMs: 5,
    output: '# tests 3\n# pass 3\n',
    shellTool: 'pwsh',
    treeHash: 'a'.repeat(40),
    baseTreeHash: 'b'.repeat(40),
    diffHash: 'c'.repeat(64),
  }
  const verifyMeta = verify.output.presentationMeta({}, verifyValue)
  assert.equal(verifyMeta.kind, 'software-team:verification')
  assert.equal(verifyMeta.version, 2)
  assert.equal(verifyMeta.treeHash, verifyValue.treeHash)
  assert.equal(verifyMeta.baseTreeHash, verifyValue.baseTreeHash)
  assert.equal(verifyMeta.diffHash, verifyValue.diffHash)
  assert.match(verifyMeta.outputExcerpt, /# tests 3/)

  const review = tools.review_agent
  for (const field of ['treeHash', 'baseTreeHash', 'diffHash', 'changedFiles', 'inspectedFiles', 'diffTruncated']) {
    assert.equal(review.output.schema.properties[field]?.required, true, `review schema must require ${field}`)
  }
  assert.equal(review.output.schema.properties.verificationRunId?.type, 'string')
  assert.equal(review.output.schema.properties.verificationRunId?.required, undefined)
  const reviewValue = {
    reviewId: 'review-wiring',
    taskId: 'review-wiring',
    verdict: 'pass',
    summary: 'ok',
    findings: [],
    reviewerChildId: 'child-review',
    reviewerTools: ['read'],
    readOnlyAudit: true,
    reviewedTaskIds: ['impl-1'],
    latestTaskId: 'impl-1',
    reviewerPreset: 'team-reviewer',
    visibleTools: ['read', 'glob', 'grep', 'structured_output'],
    treeHash: verifyValue.treeHash,
    baseTreeHash: verifyValue.baseTreeHash,
    diffHash: verifyValue.diffHash,
    changedFiles: ['src/a.js'],
    inspectedFiles: ['src/a.js'],
    diffTruncated: true,
    verificationRunId: 'verify-wiring',
    output: { verdict: 'pass', summary: 'ok', findings: [] },
  }
  const reviewMeta = review.output.presentationMeta({}, reviewValue)
  assert.equal(reviewMeta.kind, 'software-team:review')
  assert.equal(reviewMeta.version, 2)
  for (const field of ['treeHash', 'baseTreeHash', 'diffHash', 'changedFiles', 'inspectedFiles', 'diffTruncated', 'verificationRunId']) {
    assert.deepEqual(reviewMeta[field], reviewValue[field], `review meta ${field}`)
  }
  const reviewWithoutVerification = { ...reviewValue }
  delete reviewWithoutVerification.verificationRunId
  const reviewMetaWithoutVerification = review.output.presentationMeta({}, reviewWithoutVerification)
  assert.equal('verificationRunId' in reviewMetaWithoutVerification, false)

  const merge = tools.merge_change
  assert.equal(merge.output.schema.properties.treeHash?.required, true)
  assert.equal(merge.output.schema.properties.baseTreeHash?.required, true)
  const mergeValue = {
    status: 'merge-authorized',
    changeId: 'impl-1',
    reviewId: 'review-wiring',
    verificationRunId: 'verify-wiring',
    latestTaskId: 'impl-1',
    reviewedTaskIds: ['impl-1'],
    treeHash: verifyValue.treeHash,
    baseTreeHash: verifyValue.baseTreeHash,
    note: 'ok',
  }
  assert.match(merge.output.render({}, mergeValue)[0].text, new RegExp(`tree: ${verifyValue.treeHash}`))
})

test('index.d.ts declares the evidence fields, new config, and workingDirectory dependency', () => {
  const types = readFileSync(new URL('../index.d.ts', import.meta.url), 'utf8')
  for (const token of [
    'maxReviewDiffChars: number',
    'treeHash: string',
    'baseTreeHash: string',
    'diffHash: string',
    'changedFiles: string[]',
    'inspectedFiles: string[]',
    'diffTruncated: boolean',
    'verificationRunId?: string',
    "readonly ['tools', 'subagents', 'systemPrompt', 'workingDirectory']",
  ]) {
    assert.ok(types.includes(token), `index.d.ts must declare ${token}`)
  }
})
