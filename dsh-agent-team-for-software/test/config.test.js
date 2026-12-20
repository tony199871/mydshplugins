import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { registerHooks } from 'node:module'

import {
  LEAD_POLICY_ALWAYS,
  LEAD_POLICY_AUTO,
} from '../lib/lead-policy.js'
import { EVIDENCE_VERSION } from '../lib/protocol.js'
import { defaultStateDir } from '../lib/durable_state.js'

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
  for (const name of ['maxMembers', 'maxConcurrent', 'tokenBudget', 'memberTokenOverhead', 'maxPayloadChars', 'maxReviewDiffChars', 'stateDir', 'stateRetentionDays', 'otelEndpoint', 'otelServiceName', 'otelTimeoutMs', 'requireMergeApproval', 'memberTimeoutMs', 'maxMemberSteps', 'maxMemberRetries', 'memberPermissionPreset', 'isolationMode', 'reviewCoverage', 'requiredReviewPasses', 'reviewerPresets', 'reviewerModels', 'protectedTools', 'blockedDelegationTools', 'presets']) {
    assert.ok(Config.dict[name], `existing config field ${name} must remain in the schema`)
  }
  assert.equal(Config.dict.maxReviewDiffChars.type, 'number')
  assert.equal(Config.dict.maxReviewDiffChars.meta.default, 12000)
  assert.equal(Config.dict.stateDir.type, 'string')
  assert.equal(Config.dict.stateDir.meta.default, '')
  assert.equal(Config.dict.stateRetentionDays.type, 'number')
  assert.equal(Config.dict.stateRetentionDays.meta.default, 30)
  assert.equal(Config.dict.otelEndpoint.type, 'string')
  assert.equal(Config.dict.otelEndpoint.meta.default, '')
  assert.equal(Config.dict.otelServiceName.meta.default, 'dsh-agent-team-for-software')
  assert.equal(Config.dict.otelTimeoutMs.meta.default, 2000)
  assert.equal(Config.dict.requireMergeApproval.type, 'boolean')
  assert.equal(Config.dict.requireMergeApproval.meta.default, true)
  assert.equal(Config.dict.memberTimeoutMs.type, 'number')
  assert.equal(Config.dict.memberTimeoutMs.meta.default, 1800000)
  assert.equal(Config.dict.maxMemberSteps.type, 'number')
  assert.equal(Config.dict.maxMemberSteps.meta.default, 200)
  assert.equal(Config.dict.maxMemberRetries.type, 'number')
  assert.equal(Config.dict.maxMemberRetries.meta.default, 0)
  assert.equal(Config.dict.memberPermissionPreset.type, 'string')
  assert.equal(Config.dict.memberPermissionPreset.meta.default, '')
  assert.deepEqual(Config.dict.isolationMode.list, ['shared', 'worktree'])
  assert.equal(Config.dict.isolationMode.meta.default, 'shared')
  assert.deepEqual(Config.dict.reviewCoverage.list, ['any', 'all'])
  assert.equal(Config.dict.reviewCoverage.meta.default, 'any')
  assert.equal(Config.dict.requiredReviewPasses.type, 'number')
  assert.equal(Config.dict.requiredReviewPasses.meta.default, 1)
  assert.equal(Config.dict.reviewerPresets.type, 'array')
  assert.deepEqual(Config.dict.reviewerPresets.meta.default, [])
  assert.equal(Config.dict.reviewerModels.type, 'array')
  assert.deepEqual(Config.dict.reviewerModels.meta.default, [])
})

test('cordis.patch.yml carries the auto default alongside the existing defaults', () => {
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assert.match(patch, /^\s+delegationMode: auto$/m)
  assert.match(patch, /^\s+maxMembers: 8$/m)
  assert.match(patch, /^\s+maxReviewDiffChars: 12000$/m)
  assert.match(patch, /^\s+stateDir: ''$/m)
  assert.match(patch, /^\s+stateRetentionDays: 30$/m)
  assert.match(patch, /^\s+otelEndpoint: ''$/m)
  assert.match(patch, /^\s+otelServiceName: dsh-agent-team-for-software$/m)
  assert.match(patch, /^\s+otelTimeoutMs: 2000$/m)
  assert.match(patch, /^\s+requireMergeApproval: true$/m)
  assert.match(patch, /^\s+memberTimeoutMs: 1800000$/m)
  assert.match(patch, /^\s+maxMemberSteps: 200$/m)
  assert.match(patch, /^\s+maxMemberRetries: 0$/m)
  assert.match(patch, /^\s+memberPermissionPreset: ''$/m)
  assert.match(patch, /^\s+isolationMode: shared$/m)
  assert.match(patch, /^\s+reviewCoverage: any$/m)
  assert.match(patch, /^\s+requiredReviewPasses: 1$/m)
  assert.match(patch, /^\s+reviewerPresets: \[\]$/m)
  assert.match(patch, /^\s+reviewerModels: \[\]$/m)
  assert.match(patch, /^\s+blockedDelegationTools:\s*$/m)
})

test('registered tool output schemas declare additionalProperties on every object schema', () => {
  const { state } = startService({})
  assert.ok(state.tools.length >= 6, 'all six tools must be registered')
  const walk = (schema, location) => {
    if (schema === null || typeof schema !== 'object') return
    if (schema.type === 'object') {
      assert.ok(
        schema.additionalProperties === true || schema.additionalProperties === false,
        `${location}: DSH requires explicit additionalProperties on object schemas`,
      )
      for (const [key, child] of Object.entries(schema.properties ?? {})) walk(child, `${location}.${key}`)
    }
    if (Array.isArray(schema.oneOf)) schema.oneOf.forEach((child, index) => walk(child, `${location}.oneOf[${index}]`))
    if (Array.isArray(schema.anyOf)) schema.anyOf.forEach((child, index) => walk(child, `${location}.anyOf[${index}]`))
    if (schema.items !== undefined) walk(schema.items, `${location}[]`)
  }
  for (const tool of state.tools) {
    walk(tool.parameters, `${tool.name}.parameters`)
    walk(tool.output?.schema, `${tool.name}.output`)
  }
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
    memberTimeoutMs: 1800000,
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

test('stateDir defaults to the DSH cache directory and accepts only absolute overrides', () => {
  const { service } = startService({})
  assert.equal(service.config.stateDir, defaultStateDir())
  const custom = path.resolve('dsh-team-state-test')
  const customService = startService({ stateDir: custom }).service
  assert.equal(customService.config.stateDir, custom)
  for (const stateDir of ['relative/state', 42, null]) {
    assert.throws(
      () => startService({ stateDir }),
      error => error.code === 'TEAM_CONFIG_INVALID' && /stateDir/.test(error.message),
      `stateDir ${JSON.stringify(stateDir)} must be rejected`,
    )
  }
})

test('requireMergeApproval defaults to true and accepts only booleans', () => {
  assert.equal(startService({}).service.config.requireMergeApproval, true)
  assert.equal(startService({ requireMergeApproval: false }).service.config.requireMergeApproval, false)
  assert.equal(startService({ requireMergeApproval: true }).service.config.requireMergeApproval, true)
  for (const value of ['yes', 1, null, {}]) {
    assert.throws(
      () => startService({ requireMergeApproval: value }),
      error => error.code === 'TEAM_CONFIG_INVALID' && /requireMergeApproval/.test(error.message),
      `requireMergeApproval ${JSON.stringify(value)} must be rejected`,
    )
  }
})

test('memberTimeoutMs is a positive integer config with a 30-minute default', () => {
  assert.equal(startService({}).service.config.memberTimeoutMs, 1_800_000)
  assert.equal(startService({ memberTimeoutMs: 80 }).service.config.memberTimeoutMs, 80)
  for (const value of [0, -1, 1.5, '1800000', null]) {
    assert.throws(
      () => startService({ memberTimeoutMs: value }),
      error => error.code === 'TEAM_CONFIG_INVALID' && /memberTimeoutMs/.test(error.message),
      `memberTimeoutMs ${JSON.stringify(value)} must be rejected`,
    )
  }
})

test('maxMemberSteps is a positive integer config with a 200-step default', () => {
  assert.equal(startService({}).service.config.maxMemberSteps, 200)
  assert.equal(startService({ maxMemberSteps: 5 }).service.config.maxMemberSteps, 5)
  for (const value of [0, -1, 1.5, '200', null]) {
    assert.throws(
      () => startService({ maxMemberSteps: value }),
      error => error.code === 'TEAM_CONFIG_INVALID' && /maxMemberSteps/.test(error.message),
      `maxMemberSteps ${JSON.stringify(value)} should be rejected`,
    )
  }
})

test('maxMemberRetries defaults to 0 and accepts integers 0..3', () => {
  assert.equal(startService({}).service.config.maxMemberRetries, 0)
  assert.equal(startService({ maxMemberRetries: 2 }).service.config.maxMemberRetries, 2)
  for (const value of [-1, 4, 1.5, '1', null]) {
    assert.throws(
      () => startService({ maxMemberRetries: value }),
      error => error.code === 'TEAM_CONFIG_INVALID' && /maxMemberRetries/.test(error.message),
      `maxMemberRetries ${JSON.stringify(value)} must be rejected`,
    )
  }
})

test('memberPermissionPreset defaults to inherit and accepts only strings', () => {
  assert.equal(startService({}).service.config.memberPermissionPreset, '')
  assert.equal(startService({ memberPermissionPreset: 'team-member-sandbox' }).service.config.memberPermissionPreset, 'team-member-sandbox')
  for (const value of [42, null, {}]) {
    assert.throws(
      () => startService({ memberPermissionPreset: value }),
      error => error.code === 'TEAM_CONFIG_INVALID' && /memberPermissionPreset/.test(error.message),
      `memberPermissionPreset ${JSON.stringify(value)} must be rejected`,
    )
  }
})

test('isolationMode defaults to shared and accepts only shared or worktree', () => {
  assert.equal(startService({}).service.config.isolationMode, 'shared')
  assert.equal(startService({ isolationMode: 'worktree' }).service.config.isolationMode, 'worktree')
  for (const value of ['parallel', 'WORKTREE', '', null, 1]) {
    assert.throws(
      () => startService({ isolationMode: value }),
      error => error.code === 'TEAM_CONFIG_INVALID' && /isolationMode/.test(error.message),
      `isolationMode ${JSON.stringify(value)} must be rejected`,
    )
  }
})

test('stateRetentionDays defaults to 30, allows 0 to disable, and rejects invalid values', () => {
  assert.equal(startService({}).service.config.stateRetentionDays, 30)
  assert.equal(startService({ stateRetentionDays: 0 }).service.config.stateRetentionDays, 0)
  assert.equal(startService({ stateRetentionDays: 7 }).service.config.stateRetentionDays, 7)
  for (const value of [-1, 1.5, '30', null]) {
    assert.throws(
      () => startService({ stateRetentionDays: value }),
      error => error.code === 'TEAM_CONFIG_INVALID' && /stateRetentionDays/.test(error.message),
      `stateRetentionDays ${JSON.stringify(value)} must be rejected`,
    )
  }
})

test('OTLP export config is disabled by default and validates endpoint and timeout', () => {
  const service = startService({}).service
  assert.equal(service.config.otelEndpoint, '')
  assert.equal(service.config.otelServiceName, 'dsh-agent-team-for-software')
  assert.equal(service.config.otelTimeoutMs, 2000)
  assert.equal(service.otel.enabled, false)
  const enabled = startService({
    otelEndpoint: 'http://127.0.0.1:4318',
    otelServiceName: 'team-eval',
    otelTimeoutMs: 500,
  }).service
  assert.equal(enabled.otel.enabled, true)
  assert.equal(enabled.otel.url, 'http://127.0.0.1:4318/v1/traces')
  assert.equal(enabled.otel.stats.emitted, 0)
  for (const otelEndpoint of ['not-a-url', 'ftp://host/v1/traces', 'http://', 42]) {
    assert.throws(
      () => startService({ otelEndpoint }),
      error => error.code === 'TEAM_CONFIG_INVALID' && /otelEndpoint/.test(error.message),
      `otelEndpoint ${JSON.stringify(otelEndpoint)} must be rejected`,
    )
  }
  for (const otelTimeoutMs of [0, -1, 1.5, '2000', null]) {
    assert.throws(
      () => startService({ otelTimeoutMs }),
      error => error.code === 'TEAM_CONFIG_INVALID' && /otelTimeoutMs/.test(error.message),
      `otelTimeoutMs ${JSON.stringify(otelTimeoutMs)} must be rejected`,
    )
  }
})

test('reviewCoverage defaults to any and accepts only any or all', () => {
  assert.equal(startService({}).service.config.reviewCoverage, 'any')
  assert.equal(startService({ reviewCoverage: 'all' }).service.config.reviewCoverage, 'all')
  for (const value of ['every', 'ALL', '', null, 1]) {
    assert.throws(
      () => startService({ reviewCoverage: value }),
      error => error.code === 'TEAM_CONFIG_INVALID' && /reviewCoverage/.test(error.message),
      `reviewCoverage ${JSON.stringify(value)} must be rejected`,
    )
  }
})

test('requiredReviewPasses defaults to 1 and accepts integers 1..9', () => {
  assert.equal(startService({}).service.config.requiredReviewPasses, 1)
  assert.equal(startService({ requiredReviewPasses: 2 }).service.config.requiredReviewPasses, 2)
  assert.equal(startService({ requiredReviewPasses: 9 }).service.config.requiredReviewPasses, 9)
  for (const value of [0, -1, 1.5, 10, '2', null]) {
    assert.throws(
      () => startService({ requiredReviewPasses: value }),
      error => error.code === 'TEAM_CONFIG_INVALID' && /requiredReviewPasses/.test(error.message),
      `requiredReviewPasses ${JSON.stringify(value)} must be rejected`,
    )
  }
})

test('reviewerPresets defaults to an empty override pool and rejects malformed pools', () => {
  assert.deepEqual(startService({}).service.config.reviewerPresets, [])
  assert.deepEqual(
    startService({ reviewerPresets: ['team-reviewer', 'team-reviewer-alt'] }).service.config.reviewerPresets,
    ['team-reviewer', 'team-reviewer-alt'],
  )
  for (const value of [['team-reviewer', 'team-reviewer'], [''], ['  '], [1], 'team-reviewer', Array.from({ length: 9 }, (_, index) => `preset-${index}`)]) {
    assert.throws(
      () => startService({ reviewerPresets: value }),
      error => error.code === 'TEAM_CONFIG_INVALID' && /reviewerPresets/.test(error.message),
      `reviewerPresets ${JSON.stringify(value)} must be rejected`,
    )
  }
})

test('reviewerModels routes align with the reviewer preset pool and reject malformed routes', () => {
  const routes = ['deepseek-official/deepseek-v4-flash', 'deepseek-official/deepseek-v4-pro']
  assert.deepEqual(startService({}).service.config.reviewerModels, [])
  const configured = startService({
    reviewerPresets: ['team-reviewer', 'team-reviewer-alt'],
    reviewerModels: routes,
  }).service
  assert.deepEqual(configured.config.reviewerModels, routes)
  assert.deepEqual(configured.reviewerModelPool().map(route => route.key), routes)
  assert.equal(configured.reviewerRouteForPreset('team-reviewer-alt').provider, 'deepseek-official')
  assert.equal(configured.reviewerRouteForPreset('team-reviewer-alt').model, 'deepseek-v4-pro')
  for (const value of [
    ['deepseek-official/deepseek-v4-flash'],
    ['deepseek-official/deepseek-v4-flash', 'deepseek-official/deepseek-v4-pro', 'deepseek-official/deepseek-v4-flash'],
    ['deepseek-official/deepseek-v4-flash', 'deepseek-official/deepseek-v4-flash'],
    ['badroute', 'deepseek-official/deepseek-v4-pro'],
    ['/model', 'deepseek-official/deepseek-v4-pro'],
    ['provider/', 'deepseek-official/deepseek-v4-pro'],
    ['has space/model', 'deepseek-official/deepseek-v4-pro'],
  ]) {
    assert.throws(
      () => startService({ reviewerPresets: ['team-reviewer', 'team-reviewer-alt'], reviewerModels: value }),
      error => error.code === 'TEAM_CONFIG_INVALID' && /reviewerModels|route/.test(error.message),
      `reviewerModels ${JSON.stringify(value)} must be rejected`,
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
