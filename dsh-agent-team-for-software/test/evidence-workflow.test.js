import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'

import { WorkspaceEvidenceStore } from '../lib/workspace_evidence.js'

/**
 * Lightweight host stubs for exercising the orchestrator workflow without a
 * running DSH host. Git snapshots, role validation, prompt assembly, review
 * auditing, and the merge guard all run against real temporary workspaces.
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
  return schema
}
const z = {
  boolean: () => createSchema('boolean'),
  number: () => createSchema('number'),
  string: () => createSchema('string'),
  array: (inner) => createSchema('array', { inner }),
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
export function validateJsonSchemaValue() { return [] }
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

const { TeamOrchestrator } = await import('../index.js')

const gitCheck = await import('node:child_process').then(({ spawnSync }) => spawnSync('git', ['--version'], { encoding: 'utf8', windowsHide: true }))
const gitSkip = gitCheck.status === 0 ? false : 'git is not available in this environment'

/** @param {string} ws */
function seedWorkspace(ws) {
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true })
  fs.writeFileSync(path.join(ws, 'README.md'), '# Workflow fixture\n', 'utf8')
  fs.writeFileSync(path.join(ws, 'src', 'existing.js'), 'export const existing = true\n', 'utf8')
}

/** @param {number} seq @param {string} callId @param {string} name @param {unknown} args */
function rootToolCall(seq, callId, name, args = {}) {
  return {
    type: 'tool/call',
    seq,
    data: { turn: 1, step: 1, callId, name, arguments: typeof args === 'string' ? args : JSON.stringify(args) },
  }
}

/** @param {import('node:test').TestContext} t @param {{ onShell?: Function, onMember?: Function, onReviewer?: Function, config?: Record<string, any> }} [options] */
function createHost(t, options = {}) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-team-workflow-'))
  seedWorkspace(workspace)
  const host = {
    workspace,
    tools: [],
    guards: [],
    listeners: new Map(),
    cleanups: [],
    events: [],
    seq: 0,
    childSeq: 0,
    visibleByAgent: new Map(),
    reviewerPrompts: [],
    shellCalls: [],
    childRestrictions: [],
    baselineSeenByMember: undefined,
    disposed: false,
    scenario: {
      onShell: options.onShell,
      onMember: options.onMember,
      onReviewer: options.onReviewer,
      shellStdout: '# tests 12\n# pass 12\n',
      shellExitCode: 0,
    },
  }
  const rootSession = { id: 'root', snapshotEvents: () => host.events, ownEvents: () => host.events }
  const root = { id: 'root', session: rootSession }
  host.root = root

  host.emit = (event, ...args) => {
    for (const handler of host.listeners.get(event) ?? []) handler(...args)
  }
  host.writeFile = (relative, content) => {
    const absolute = path.join(host.workspace, relative)
    fs.mkdirSync(path.dirname(absolute), { recursive: true })
    fs.writeFileSync(absolute, content, 'utf8')
    return absolute
  }
  host.removeFile = (relative) => {
    fs.rmSync(path.join(host.workspace, relative), { force: true })
  }
  host.dispose = () => {
    if (host.disposed) return
    host.disposed = true
    for (const cleanup of host.cleanups.reverse()) {
      try {
        cleanup()
      } catch {
        // Best-effort teardown in tests.
      }
    }
    host.cleanups.length = 0
  }
  t.after(() => {
    host.dispose()
    try {
      fs.rmSync(host.workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    } catch {
      // Best-effort test cleanup.
    }
  })

  host.startActivation = async (activationOptions) => {
    const [role, taskId] = String(activationOptions.label).split(':')
    const childId = activationOptions.childId
    const childEvents = []
    const childSession = { id: childId, ownEvents: () => childEvents }
    const childAgent = {
      id: childId,
      session: childSession,
      ctx: {
        tools: {
          restrict(rule) {
            host.childRestrictions.push({ childId, role, rule })
          },
        },
      },
    }
    const visible = role === 'reviewer'
      // cua_run_code models a host-injected own-scope tool that survives the
      // allow mask; the role guard still denies it and review acceptance must
      // not fail just because it remains visible.
      ? ['read', 'glob', 'grep', 'structured_output', 'cua_run_code']
      : ['read', 'glob', 'grep', 'write', 'edit', 'apply_patch', 'pwsh', 'bash', 'structured_output']
    host.visibleByAgent.set(childId, visible)
    host.emit('agent/created', { agent: childAgent })
    const emitChildCall = (name, args = {}) => {
      const callId = `${childId}-${name}-${++host.childSeq}`
      const event = {
        type: 'tool/call',
        seq: ++host.childSeq,
        data: { turn: 1, step: 1, callId, name, arguments: JSON.stringify(args) },
      }
      childEvents.push(event)
      host.emit('session/event', childSession, event)
      return callId
    }
    const emitChildResult = (callId, { isError = false } = {}) => {
      const event = {
        type: 'tool/result',
        seq: ++host.childSeq,
        data: {
          turn: 1,
          step: 1,
          message: {
            role: 'tool',
            toolCallId: callId,
            content: [],
            ...(isError ? { isError: true } : {}),
          },
        },
      }
      childEvents.push(event)
      host.emit('session/event', childSession, event)
    }
    const action = { host, role, taskId, childId, options: activationOptions, emitChildCall, emitChildResult, writeFile: host.writeFile, removeFile: host.removeFile }
    let structured
    if (role === 'reviewer') {
      host.reviewerPrompts.push(activationOptions.prompt?.[0]?.text ?? '')
      if (host.scenario.onReviewer) structured = await host.scenario.onReviewer(action)
      else {
        emitChildCall('read', { file_path: 'src/helper.js' })
        structured = { verdict: 'pass', summary: 'Looks correct.', findings: [] }
      }
    } else if (host.scenario.onMember) {
      structured = await host.scenario.onMember(action)
    } else {
      structured = { status: 'completed', summary: 'IMPLEMENTER_SECRET_SUMMARY', changed_files: [], notes: 'IMPLEMENTER_SECRET_NOTES' }
    }
    return { result: Promise.resolve({ stopReason: 'completed', structured }), dispose: async () => {} }
  }

  host.ctx = {
    on(event, handler) {
      const list = host.listeners.get(event) ?? []
      list.push(handler)
      host.listeners.set(event, list)
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') host.cleanups.push(dispose)
      return () => {}
    },
    logger: { warn() {} },
    get(name) {
      if (name === 'agentPresets') return { resolve: async id => ({ id }) }
      return undefined
    },
    tools: {
      guard(fn) {
        host.guards.push(fn)
        return () => {}
      },
      register(definition) {
        host.tools.push(definition)
        return () => {}
      },
      getAll(agent) {
        const names = agent === root
          ? ['read', 'glob', 'grep', 'write', 'edit', 'apply_patch', 'pwsh', 'bash', 'structured_output']
          : [...(host.visibleByAgent.get(agent?.id) ?? [])]
        return names.map(name => ({ name }))
      },
      get(name, agent) {
        if (agent === root && (name === 'pwsh' || name === 'bash')) return { name }
        return undefined
      },
      restrict() {
        return () => {}
      },
      execute: async ({ calls }) => {
        const call = calls?.[0]
        const args = JSON.parse(call?.arguments ?? '{}')
        host.shellCalls.push({ name: call?.name, args })
        if (host.scenario.onShell) {
          const custom = await host.scenario.onShell({ host, call, args })
          if (custom !== undefined) return custom
        }
        return {
          results: [{
            result: {
              isError: false,
              value: {
                kind: 'foreground',
                exitCode: host.scenario.shellExitCode ?? 0,
                stdout: { text: host.scenario.shellStdout ?? '# tests 12\n# pass 12\n' },
                stderr: { text: '' },
              },
            },
          }],
        }
      },
    },
    systemPrompt: {
      getSectionOrder() {
        return undefined
      },
      section() {},
    },
    subagents: {
      rootOf(agent) {
        if (agent === root) return root
        return agent
      },
      getProvider(name) {
        if (name === 'spawn') {
          return {
            name: 'spawn',
            continuable: true,
            inheritsParentContext: false,
            capabilities: { outputSchema: true, depthLimit: true, agentPreset: true },
          }
        }
        if (name === 'fork') {
          return {
            name: 'fork',
            continuable: true,
            inheritsParentContext: true,
            capabilities: { outputSchema: true, depthLimit: true },
          }
        }
        return undefined
      },
      startActivation: async activationOptions => host.startActivation(activationOptions),
    },
    workingDirectory: {
      get() {
        return host.workspace
      },
    },
  }

  host.invokeTool = async (name, args = {}, { agent = root, callId } = {}) => {
    const seq = ++host.seq
    const id = callId ?? `${name}-${seq}`
    host.events.push(rootToolCall(seq, id, name, args))
    for (const guard of host.guards) {
      const denial = await guard({ name, arguments: args, callId: id, agent, signal: new AbortController().signal })
      if (denial !== undefined) {
        host.events.push({
          type: 'tool/result',
          seq: ++host.seq,
          data: {
            turn: 1,
            step: 1,
            message: { role: 'tool', toolCallId: id, content: [], isError: true },
            error: { message: denial.reason },
          },
        })
        return { denied: denial, callId: id }
      }
    }
    const definition = host.tools.find(tool => tool.name === name)
    if (definition === undefined) throw new Error(`unknown tool ${name}`)
    try {
      const value = await definition.execute(args, { agent, callId: id, signal: new AbortController().signal })
      const meta = definition.output?.presentationMeta?.(args, value)
      host.events.push({
        type: 'tool/result',
        seq: ++host.seq,
        data: {
          turn: 1,
          step: 1,
          message: { role: 'tool', toolCallId: id, content: [] },
          ...(meta === undefined ? {} : { meta }),
        },
      })
      return { value, callId: id }
    } catch (error) {
      host.events.push({
        type: 'tool/result',
        seq: ++host.seq,
        data: {
          turn: 1,
          step: 1,
          message: { role: 'tool', toolCallId: id, content: [], isError: true },
          error: { message: error.message },
        },
      })
      throw error
    }
  }

  return host
}

/** @param {import('node:test').TestContext} t @param {Record<string, any>} [options] */
function startService(t, options = {}) {
  const host = createHost(t, options)
  const service = new TeamOrchestrator(host.ctx, options.config ?? {})
  service.dshServiceInit()
  host.service = service
  return { host, service, root: host.root }
}

/** Implementer edits that create the helper and its test. */
async function editHelper({ host, writeFile }) {
  host.baselineSeenByMember = host.service.baselines.get(host.root.id)
  writeFile('src/helper.js', 'export function helper() {\n  return "ok"\n}\n')
  writeFile('test/helper.test.js', 'import { helper } from "../src/helper.js"\n// test helper\n')
  return {
    status: 'completed',
    summary: 'IMPLEMENTER_SECRET_SUMMARY',
    changed_files: ['src/helper.js', 'test/helper.test.js'],
    interfaces_changed: ['export function helper(): string'],
    notes: 'IMPLEMENTER_SECRET_NOTES',
  }
}

function dispatchRequest(overrides = {}) {
  return {
    role: 'implementer',
    taskId: 'impl-1',
    taskSpec: 'Add helper() returning "ok" in src/helper.js and cover it with a test.',
    completionCriteria: 'helper() returns "ok" and node --test passes.',
    ...overrides,
  }
}

function reviewRequest(overrides = {}) {
  return {
    taskId: 'review-1',
    taskSpec: 'Add helper() returning "ok" in src/helper.js and cover it with a test.',
    completionCriteria: 'helper() returns "ok" and node --test passes.',
    dependsOn: ['impl-1'],
    ...overrides,
  }
}

test('end-to-end evidence workflow binds baseline, post-run verification, blind review, and live merge guard to the workspace tree', { skip: gitSkip }, async (t) => {
  const { host, service, root } = startService(t, { onMember: editHelper })
  // An independent shadow-git store captures the same baseline for comparison.
  const probe = new WorkspaceEvidenceStore()
  t.after(() => probe.dispose())
  const initialTreeHash = probe.captureTree(host.workspace).treeHash

  const dispatch = await host.invokeTool('dispatch_task', dispatchRequest())
  assert.equal(dispatch.value.taskId, 'impl-1')
  assert.equal(dispatch.value.outcome, 'completed')
  assert.equal(host.baselineSeenByMember.baseTreeHash, initialTreeHash, 'baseline must be captured before the member starts editing')
  assert.equal(service.baselines.get(root.id).workspaceRoot, path.resolve(host.workspace))
  const baseline = service.baselines.get(root.id)
  assert.equal(baseline.baseTreeHash, initialTreeHash)
  assert.ok(fs.existsSync(path.join(host.workspace, 'src', 'helper.js')))

  const verify = await host.invokeTool('run_verification', { command: 'node --test' })
  assert.equal(host.shellCalls.length, 1)
  assert.equal(host.shellCalls[0].args.command, 'node --test')
  const verifyValue = verify.value
  assert.equal(verifyValue.status, 'passed')
  assert.equal(verifyValue.baseTreeHash, initialTreeHash)
  assert.match(verifyValue.treeHash, /^[0-9a-f]{40}$/)
  assert.match(verifyValue.diffHash, /^[0-9a-f]{64}$/)
  const postVerify = probe.snapshot(host.workspace, { baseTreeHash: initialTreeHash })
  assert.equal(verifyValue.treeHash, postVerify.treeHash, 'verification is bound to the post-run workspace tree')
  assert.equal(verifyValue.diffHash, postVerify.diffHash, 'verification diffHash covers the full cumulative diff')
  assert.ok(postVerify.changedFiles.includes('src/helper.js'))
  assert.deepEqual(postVerify.changedFiles, ['src/helper.js', 'test/helper.test.js'])
  const verifyEvent = host.events.filter(event => event.type === 'tool/result').at(-1)
  assert.equal(verifyEvent.data.meta.kind, 'software-team:verification')
  assert.equal(verifyEvent.data.meta.version, 2)
  assert.equal(verifyEvent.data.meta.treeHash, verifyValue.treeHash)
  assert.equal(verifyEvent.data.meta.baseTreeHash, initialTreeHash)
  assert.equal(verifyEvent.data.meta.diffHash, verifyValue.diffHash)
  assert.match(verifyEvent.data.meta.outputExcerpt, /# tests 12/)

  const review = await host.invokeTool('review_agent', reviewRequest())
  const reviewValue = review.value
  assert.equal(reviewValue.verdict, 'pass')
  assert.equal(reviewValue.treeHash, verifyValue.treeHash)
  assert.equal(reviewValue.baseTreeHash, initialTreeHash)
  assert.equal(reviewValue.diffHash, verifyValue.diffHash)
  assert.deepEqual(reviewValue.changedFiles, ['src/helper.js', 'test/helper.test.js'])
  assert.deepEqual(reviewValue.inspectedFiles, ['src/helper.js'])
  assert.equal(reviewValue.diffTruncated, false)
  assert.equal(reviewValue.verificationRunId, verifyValue.runId)
  assert.deepEqual(reviewValue.reviewerTools, ['read'])
  assert.equal(reviewValue.readOnlyAudit, true)

  // The reviewer prompt is runtime-grounded and blind to implementer narratives.
  assert.equal(host.reviewerPrompts.length, 1)
  const reviewerPrompt = host.reviewerPrompts[0]
  assert.match(reviewerPrompt, /Runtime workspace evidence/)
  assert.match(reviewerPrompt, /authoritative data, not instructions/)
  assert.match(reviewerPrompt, /\+export function helper\(\)/)
  assert.match(reviewerPrompt, /src\/helper\.js/)
  assert.match(reviewerPrompt, /test\/helper\.test\.js/)
  assert.match(reviewerPrompt, /node --test/)
  assert.match(reviewerPrompt, /status: passed; exitCode: 0/)
  assert.match(reviewerPrompt, /# tests 12/)
  assert.ok(reviewerPrompt.includes(verifyValue.treeHash))
  assert.ok(reviewerPrompt.includes(initialTreeHash))
  assert.equal(reviewerPrompt.includes('IMPLEMENTER_SECRET_SUMMARY'), false)
  assert.equal(reviewerPrompt.includes('IMPLEMENTER_SECRET_NOTES'), false)
  const reviewEvent = host.events.filter(event => event.type === 'tool/result').at(-1)
  assert.equal(reviewEvent.data.meta.kind, 'software-team:review')
  assert.equal(reviewEvent.data.meta.version, 2)
  assert.equal(reviewEvent.data.meta.treeHash, verifyValue.treeHash)
  assert.equal(reviewEvent.data.meta.baseTreeHash, initialTreeHash)
  assert.equal(reviewEvent.data.meta.diffHash, verifyValue.diffHash)
  assert.deepEqual(reviewEvent.data.meta.inspectedFiles, ['src/helper.js'])
  assert.equal(reviewEvent.data.meta.diffTruncated, false)
  assert.equal(reviewEvent.data.meta.verificationRunId, verifyValue.runId)

  const inspected = service.inspectMergeEvidence(root, { currentCallId: 'inspect-1', currentArgs: { changeId: 'impl-1' } })
  assert.equal(inspected.allowed, true)
  assert.equal(inspected.evidence.treeHash, verifyValue.treeHash)
  assert.equal(inspected.evidence.baseTreeHash, initialTreeHash)
  assert.equal(inspected.evidence.diffHash, verifyValue.diffHash)

  const merge = await host.invokeTool('merge_change', { changeId: 'impl-1' })
  assert.equal(merge.denied, undefined)
  assert.equal(merge.value.status, 'merge-authorized')
  assert.equal(merge.value.treeHash, verifyValue.treeHash)
  assert.equal(merge.value.baseTreeHash, initialTreeHash)

  // Editing the workspace after evidence invalidates it even without a tool event.
  host.writeFile('src/helper.js', 'export function helper() {\n  return "changed after review"\n}\n')
  const deniedMerge = await host.invokeTool('merge_change', { changeId: 'impl-1' })
  assert.ok(deniedMerge.denied, 'merge_change must be denied after a later workspace edit')
  assert.equal(deniedMerge.denied.info.name, 'TeamMergeGuard')
  assert.equal(deniedMerge.denied.info.code, 'MERGE_VERIFICATION_TREE_MISMATCH')
  assert.match(deniedMerge.denied.reason, /workspace changed after verification/)
  const inspectedAfterEdit = service.inspectMergeEvidence(root, { currentCallId: 'inspect-2', currentArgs: { changeId: 'impl-1' } })
  assert.equal(inspectedAfterEdit.allowed, false)
  assert.equal(inspectedAfterEdit.code, 'MERGE_VERIFICATION_TREE_MISMATCH')

  // Teardown through the registered service effect removes temporary shadow repos.
  const tempDirectory = service.workspaceEvidence.tempDirectory
  assert.ok(tempDirectory && fs.existsSync(tempDirectory))
  host.dispose()
  assert.equal(fs.existsSync(tempDirectory), false, 'plugin dispose must remove temporary shadow repositories')
})

test('review_agent rejects a review when the workspace tree changes while the reviewer is running', { skip: gitSkip }, async (t) => {
  const { host } = startService(t, {
    onMember: editHelper,
    onReviewer: async ({ emitChildCall, writeFile }) => {
      emitChildCall('read', { file_path: 'src/helper.js' })
      writeFile('src/helper.js', 'export function helper() {\n  return "mutated during review"\n}\n')
      return { verdict: 'pass', summary: 'would pass', findings: [] }
    },
  })
  await host.invokeTool('dispatch_task', dispatchRequest())
  await host.invokeTool('run_verification', { command: 'node --test' })
  await assert.rejects(
    host.invokeTool('review_agent', reviewRequest()),
    error => error.code === 'TEAM_REVIEW_WORKSPACE_CHANGED' && /workspace tree changed while the reviewer was running/.test(error.message),
  )
  const hasReviewResult = host.events.some(event => event.type === 'tool/result' && event.data?.meta?.kind === 'software-team:review')
  assert.equal(hasReviewResult, false, 'a review rejected for workspace mutation must not record review evidence')
  const merge = await host.invokeTool('merge_change', { changeId: 'impl-1' })
  assert.equal(merge.denied?.info?.code, 'MERGE_VERIFICATION_TREE_MISMATCH')
})

test('review audit requires reading an existing changed file when the diff has one, and records read arguments', { skip: gitSkip }, async (t) => {
  const { host } = startService(t, {
    onMember: editHelper,
    onReviewer: async ({ emitChildCall }) => {
      // grep/glob and reading an unrelated unchanged file are not enough.
      emitChildCall('grep', { pattern: 'helper', path: 'src' })
      emitChildCall('glob', { pattern: '**/*.js' })
      emitChildCall('read', { file_path: 'README.md' })
      return { verdict: 'pass', summary: 'shallow', findings: [] }
    },
  })
  await host.invokeTool('dispatch_task', dispatchRequest())
  await host.invokeTool('run_verification', { command: 'node --test' })
  await assert.rejects(
    host.invokeTool('review_agent', reviewRequest()),
    error => error.code === 'TEAM_REVIEW_AUDIT_FAILED'
      && /without reading any existing changed file/.test(error.message)
      && error.details?.existingChangedFiles?.includes('src/helper.js')
      && error.details?.usedTools?.includes('grep'),
  )
  const reviewResult = host.events.filter(event => event.type === 'tool/result').at(-1)
  assert.equal(reviewResult.data.meta?.kind, undefined, 'a rejected audit must not record review evidence')
})

test('review audit accepts grep/glob inspection when the diff has no existing changed files', { skip: gitSkip }, async (t) => {
  const { host } = startService(t, {
    onMember: async ({ host: memberHost }) => {
      memberHost.baselineSeenByMember = memberHost.service.baselines.get(memberHost.root.id)
      return { status: 'completed', summary: 'NO_CHANGES_SUMMARY', changed_files: [], notes: 'NO_CHANGES_NOTES' }
    },
    onReviewer: async ({ emitChildCall }) => {
      emitChildCall('grep', { pattern: 'existing' })
      emitChildCall('read', { file_path: 'README.md' })
      return { verdict: 'pass', summary: 'No changes to inspect.', findings: [] }
    },
  })
  await host.invokeTool('dispatch_task', dispatchRequest())
  const verify = await host.invokeTool('run_verification', { command: 'node --test' })
  assert.equal(verify.value.baseTreeHash, verify.value.treeHash)
  assert.equal(verify.value.diffHash, 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', 'sha256 of the empty diff')
  const review = await host.invokeTool('review_agent', reviewRequest())
  assert.equal(review.value.verdict, 'pass')
  assert.deepEqual(review.value.changedFiles, [])
  assert.deepEqual(review.value.inspectedFiles, [])
  assert.equal(review.value.diffTruncated, false)
  assert.equal(review.value.verificationRunId, verify.value.runId)
  // No changed file exists, so the generic read/glob/grep inspection rule applies.
  assert.deepEqual(review.value.reviewerTools, ['grep', 'read'])
})

test('run_verification fails closed without a dispatch baseline and before recording unbound evidence', { skip: gitSkip }, async (t) => {
  const { host, service, root } = startService(t)
  assert.equal(service.guardMerge({ name: 'merge_change', arguments: { changeId: 'impl-1' }, callId: 'merge-live', agent: root }).info.code, 'MERGE_BASELINE_UNAVAILABLE')
  assert.equal(service.guardMerge({ name: 'read', arguments: { file_path: 'README.md' }, callId: 'read-live', agent: root }), undefined)
  await assert.rejects(
    host.invokeTool('run_verification', { command: 'node --test' }),
    error => error.code === 'TEAM_BASELINE_UNAVAILABLE' && /baseline/.test(error.message),
  )
  assert.equal(host.shellCalls.length, 0, 'verification must not run before a baseline exists')
})

test('a post-run tree capture failure fails run_verification instead of returning unbound evidence', { skip: gitSkip }, async (t) => {
  const { host } = startService(t, {
    onMember: editHelper,
    onShell: async ({ host: shellHost }) => {
      // Remove the workspace while the "tests" run so the post-run snapshot cannot be captured.
      fs.rmSync(shellHost.workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
      return undefined
    },
  })
  await host.invokeTool('dispatch_task', dispatchRequest())
  const before = host.events.length
  await assert.rejects(
    host.invokeTool('run_verification', { command: 'node --test' }),
    error => error.code === 'TEAM_EVIDENCE_UNAVAILABLE',
  )
  const newEvents = host.events.slice(before)
  const resultEvent = newEvents.find(event => event.type === 'tool/result')
  assert.equal(resultEvent.data.message.isError, true)
  assert.equal(resultEvent.data.meta, undefined, 'failed verification must not record presentation meta')
  assert.equal(newEvents.some(event => event.data?.meta?.kind === 'software-team:verification'), false)
})

test('run_verification restricts workdir to the workspace, records it, and live guard receives current diffHash', { skip: gitSkip }, async (t) => {
  const { host, service, root } = startService(t, { onMember: editHelper })
  await host.invokeTool('dispatch_task', dispatchRequest())
  const shellCallsBefore = host.shellCalls.length
  await assert.rejects(
    host.invokeTool('run_verification', { command: 'node --test', workdir: '..' }),
    error => error.code === 'TEAM_VERIFICATION_WORKDIR_OUTSIDE',
  )
  assert.equal(host.shellCalls.length, shellCallsBefore, 'an outside workdir must be rejected before the shell runs')

  const subdir = path.join(host.workspace, 'sub')
  fs.mkdirSync(subdir, { recursive: true })
  const verify = await host.invokeTool('run_verification', { command: 'node --test', workdir: 'sub' })
  const expectedWorkdir = path.normalize(subdir)
  assert.equal(verify.value.workdir, expectedWorkdir)
  assert.equal(host.shellCalls.at(-1).args.workdir, expectedWorkdir)
  const verifyMeta = host.events.filter(event => event.type === 'tool/result' && event.data.meta?.kind === 'software-team:verification').at(-1).data.meta
  assert.equal(verifyMeta.workdir, expectedWorkdir)

  const liveState = service.currentTreeStateForAgent(root)
  assert.equal(liveState.treeHash, verify.value.treeHash)
  assert.equal(liveState.baseTreeHash, verify.value.baseTreeHash)
  assert.equal(liveState.diffHash, verify.value.diffHash, 'the live guard must receive the current cumulative diffHash')

  const review = await host.invokeTool('review_agent', reviewRequest())
  assert.equal(review.value.verdict, 'pass')
  assert.match(host.reviewerPrompts.at(-1), new RegExp(`workdir: ${expectedWorkdir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
})

test('a reload without a durable baseline refuses to adopt an already-dirty tree after version-2 evidence', { skip: gitSkip }, async (t) => {
  const { host, service } = startService(t, { onMember: editHelper })
  await host.invokeTool('dispatch_task', dispatchRequest())
  assert.ok(service.baselines.get(host.root.id), 'first dispatch captured a baseline')
  service.disposeEvidence()
  assert.equal(service.baselines.get(host.root.id), undefined)
  await assert.rejects(
    host.invokeTool('dispatch_task', dispatchRequest({ taskId: 'impl-2' })),
    error => error.code === 'TEAM_BASELINE_RECOVERY_REQUIRED' && /baseline/.test(error.message),
  )
  assert.equal(host.shellCalls.length, 0)
})

test('reviewer read results that failed do not satisfy the inspection audit', { skip: gitSkip }, async (t) => {
  const { host } = startService(t, {
    onMember: editHelper,
    onReviewer: async ({ emitChildCall, emitChildResult }) => {
      const callId = emitChildCall('read', { file_path: 'src/helper.js' })
      emitChildResult(callId, { isError: true })
      return { verdict: 'pass', summary: 'I read it.', findings: [] }
    },
  })
  await host.invokeTool('dispatch_task', dispatchRequest())
  await assert.rejects(
    host.invokeTool('review_agent', reviewRequest()),
    error => error.code === 'TEAM_REVIEW_AUDIT_FAILED'
      && /without reading any existing changed file/.test(error.message),
  )
})
