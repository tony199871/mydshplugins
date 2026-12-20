import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'

import { sha256Hex, WorkspaceEvidenceStore } from '../lib/workspace_evidence.js'
import { readRootState, rootStateFile } from '../lib/durable_state.js'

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
  const ownsWorkspace = options.workspace === undefined
  const ownsStateDir = options.stateDir === undefined
  const workspace = ownsWorkspace ? fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-team-workflow-')) : path.resolve(options.workspace)
  const stateDir = ownsStateDir ? fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-team-state-')) : path.resolve(options.stateDir)
  if (ownsWorkspace) seedWorkspace(workspace)
  const sharedEvents = options.events ?? []
  const initialSeq = sharedEvents.reduce((max, event) => Math.max(max, Number.isSafeInteger(event?.seq) ? event.seq : 0), 0)
  const host = {
    workspace,
    stateDir,
    tools: [],
    guards: [],
    listeners: new Map(),
    cleanups: [],
    events: sharedEvents,
    seq: initialSeq,
    childSeq: 0,
    visibleByAgent: new Map(),
    reviewerPrompts: [],
    approvalRequests: [],
    shellCalls: [],
    childRestrictions: [],
    permissionAssignments: [],
    activationCwds: [],
    memberRoots: new Map(),
    baselineSeenByMember: undefined,
    disposed: false,
    scenario: {
      onShell: options.onShell,
      onMember: options.onMember,
      onReviewer: options.onReviewer,
      shellStdout: '# tests 12\n# pass 12\n',
      shellExitCode: 0,
      approvalAnswer: options.approvalAnswer ?? { answers: [{ id: 'merge-approval', selected: ['Approve'] }] },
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
    if (ownsWorkspace) {
      try {
        fs.rmSync(host.workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
      } catch {
        // Best-effort test cleanup.
      }
    }
    if (ownsStateDir) {
      try {
        fs.rmSync(host.stateDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
      } catch {
        // Best-effort test cleanup.
      }
    }
  })

  host.startActivation = async (activationOptions) => {
    const [role, taskId] = String(activationOptions.label).split(':')
    const childId = activationOptions.childId
    const memberRoot = activationOptions.cwd ?? host.workspace
    host.activationCwds.push({ childId, label: activationOptions.label, cwd: memberRoot })
    host.memberRoots.set(childId, memberRoot)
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
      ? ['read', 'glob', 'grep', 'structured_output', 'cua_run_code', 'send_message']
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
    const emitChildUsage = (tokens) => {
      const event = {
        type: 'assistant/message',
        seq: ++host.childSeq,
        data: { usage: { totalTokens: tokens } },
      }
      childEvents.push(event)
      host.emit('session/event', childSession, event)
    }
    const memberWriteFile = (relative, content) => {
      const absolute = path.join(memberRoot, relative)
      fs.mkdirSync(path.dirname(absolute), { recursive: true })
      fs.writeFileSync(absolute, content, 'utf8')
      return absolute
    }
    const memberRemoveFile = (relative) => {
      fs.rmSync(path.join(memberRoot, relative), { force: true })
    }
    const action = {
      host,
      role,
      taskId,
      childId,
      options: activationOptions,
      cwd: memberRoot,
      emitChildCall,
      emitChildResult,
      emitChildUsage,
      writeFile: memberWriteFile,
      removeFile: memberRemoveFile,
    }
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
      if (name === 'userQuestions') return options.throwingUserQuestionsGetter === true ? undefined : host.ctx.userQuestions
      if (name === 'permissionPresets' && options.withoutPermissionPresets !== true) {
        return {
          resolve: id => ({ name: id }),
          set: (session, preset) => {
            host.permissionAssignments.push({ sessionId: session?.id, preset })
          },
        }
      }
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
            capabilities: { outputSchema: true, depthLimit: true, agentPreset: true, agentOptions: true },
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
    ...(options.noUserQuestions === true
      ? {}
      : {
          userQuestions: {
            ask: async (request) => {
              host.approvalRequests.push(request)
              return host.scenario.approvalAnswer
            },
          },
        }),
  }

  if (options.throwingUserQuestionsGetter === true) {
    // Cordis throws when a non-injected service is read as a context property;
    // the plugin must use ctx.get('userQuestions') and fail closed instead.
    Object.defineProperty(host.ctx, 'userQuestions', {
      configurable: true,
      get() {
        throw new Error('cannot get property "userQuestions" without inject')
      },
    })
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
  const service = new TeamOrchestrator(host.ctx, { ...(options.config ?? {}), stateDir: options.config?.stateDir ?? host.stateDir })
  service.dshServiceInit()
  host.service = service
  return { host, service, root: host.root }
}

/** Simulate a plugin reload: a fresh host/Service over the same workspace, stateDir, and root Session log. */
function reloadService(t, oldHost, options = {}) {
  oldHost.dispose()
  return startService(t, {
    ...options,
    workspace: oldHost.workspace,
    stateDir: oldHost.stateDir,
    events: oldHost.events,
  })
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

async function prepareMergeEvidence(host) {
  await host.invokeTool('dispatch_task', dispatchRequest())
  await host.invokeTool('run_verification', { command: 'node --test' })
  return host.invokeTool('review_agent', reviewRequest())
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
  assert.equal(verifyValue.outputHash, sha256Hex(verifyValue.output))
  assert.equal(verifyValue.outputChars, verifyValue.output.length)
  const postVerify = probe.snapshot(host.workspace, { baseTreeHash: initialTreeHash })
  assert.equal(verifyValue.treeHash, postVerify.treeHash, 'verification is bound to the post-run workspace tree')
  assert.equal(verifyValue.diffHash, postVerify.diffHash, 'verification diffHash covers the full cumulative diff')
  assert.ok(postVerify.changedFiles.includes('src/helper.js'))
  assert.deepEqual(postVerify.changedFiles, ['src/helper.js', 'test/helper.test.js'])
  const verifyEvent = host.events.filter(event => event.type === 'tool/result').at(-1)
  assert.equal(verifyEvent.data.meta.kind, 'software-team:verification')
  assert.equal(verifyEvent.data.meta.outputHash, verifyValue.outputHash)
  assert.equal(verifyEvent.data.meta.outputChars, verifyValue.outputChars)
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

  // Teardown through the registered service effect keeps durable state/repos
  // so a reloaded Service can recover the same baseline and ledger.
  const tempDirectory = service.workspaceEvidence.tempDirectory
  assert.ok(tempDirectory && fs.existsSync(tempDirectory))
  assert.ok(fs.existsSync(path.join(host.stateDir, 'state')), 'durable state file must exist')
  host.dispose()
  assert.equal(fs.existsSync(tempDirectory), true, 'plugin dispose must keep persistent baseline repositories for recovery')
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
  assert.ok(fs.existsSync(path.join(host.stateDir, 'state')), 'dispatch persists durable state')
  fs.rmSync(host.stateDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  service.disposeEvidence()
  assert.equal(service.baselines.get(host.root.id), undefined)
  await assert.rejects(
    host.invokeTool('dispatch_task', dispatchRequest({ taskId: 'impl-2' })),
    error => error.code === 'TEAM_BASELINE_RECOVERY_REQUIRED' && /durable state file is missing|baseline/.test(error.message),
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

test('reload recovers durable baseline, ledger, and member accounting so old evidence authorizes merge', { skip: gitSkip }, async (t) => {
  const { host, service, root } = startService(t, { onMember: editHelper })
  await host.invokeTool('dispatch_task', dispatchRequest())
  const baseline = service.baselines.get(root.id)
  const verify = await host.invokeTool('run_verification', { command: 'node --test' })
  const review = await host.invokeTool('review_agent', reviewRequest())
  assert.equal(review.value.verdict, 'pass')
  const stateBefore = readRootState(host.stateDir, root.id)
  assert.ok(stateBefore)
  assert.equal(stateBefore.baseTreeHash, baseline.baseTreeHash)
  assert.equal(stateBefore.ledger.members, 2, 'implementer and reviewer are both counted')
  assert.equal(stateBefore.ledger.tasks.length, 1)
  assert.deepEqual(stateBefore.ledger.taskOrder, ['impl-1'])
  assert.ok(stateBefore.ledger.tokensSpent > 0)
  const tokensBefore = stateBefore.ledger.tokensSpent

  const { host: host2, service: service2 } = reloadService(t, host)
  assert.equal(service2.baselines.get(root.id), undefined, 'recovery happens lazily on a guarded/evidence call')
  const merge = await host2.invokeTool('merge_change', { changeId: 'impl-1' })
  assert.equal(merge.denied, undefined)
  assert.equal(merge.value.status, 'merge-authorized')
  assert.equal(merge.value.treeHash, verify.value.treeHash)
  assert.equal(merge.value.baseTreeHash, baseline.baseTreeHash)
  const recovered = service2.baselines.get(root.id)
  assert.equal(recovered.baseTreeHash, baseline.baseTreeHash)
  assert.equal(recovered.capturedAt, baseline.capturedAt, 'the recovered baseline must be the same one, not a new capture')
  assert.equal(service2.ledger.latestTask(root.id)?.taskId, 'impl-1')
  const snapshot = service2.ledger.snapshot(root.id)
  assert.equal(snapshot.members, 2)
  assert.equal(snapshot.active, 0)
  assert.equal(snapshot.tokensSpent, tokensBefore)
})

test('reload restores completed tasks for review dependencies without a new dispatch', { skip: gitSkip }, async (t) => {
  const { host, service, root } = startService(t, { onMember: editHelper })
  await host.invokeTool('dispatch_task', dispatchRequest())
  assert.equal(service.ledger.latestTask(root.id)?.taskId, 'impl-1')
  const { host: host2, service: service2 } = reloadService(t, host)
  assert.equal(service2.ledger.latestTask(root.id), undefined, 'ledger is restored lazily')

  const review = await host2.invokeTool('review_agent', reviewRequest())
  assert.equal(review.value.verdict, 'pass')
  assert.equal(review.value.latestTaskId, 'impl-1')
  assert.deepEqual(review.value.reviewedTaskIds, ['impl-1'])
  assert.equal(service2.ledger.latestTask(root.id)?.taskId, 'impl-1')
  assert.equal(service2.ledger.snapshot(root.id).members, 2)
  assert.match(host2.reviewerPrompts.at(-1), /impl-1/)
})

test('verification and review after reload bind to the recovered baseline and authorize merge', { skip: gitSkip }, async (t) => {
  const { host, service, root } = startService(t, { onMember: editHelper })
  await host.invokeTool('dispatch_task', dispatchRequest())
  const baseline = service.baselines.get(root.id)
  const { host: host2, service: service2 } = reloadService(t, host)
  const verify = await host2.invokeTool('run_verification', { command: 'node --test' })
  assert.equal(verify.value.baseTreeHash, baseline.baseTreeHash)
  assert.notEqual(verify.value.treeHash, baseline.baseTreeHash)
  assert.equal(service2.baselines.get(root.id)?.baseTreeHash, baseline.baseTreeHash)
  const review = await host2.invokeTool('review_agent', reviewRequest())
  assert.equal(review.value.verdict, 'pass')
  assert.equal(review.value.verificationRunId, verify.value.runId)
  assert.equal(review.value.treeHash, verify.value.treeHash)
  const merge = await host2.invokeTool('merge_change', { changeId: 'impl-1' })
  assert.equal(merge.denied, undefined)
  assert.equal(merge.value.treeHash, verify.value.treeHash)
  assert.equal(merge.value.baseTreeHash, baseline.baseTreeHash)
})

test('reload preserves member and token accounting limits', { skip: gitSkip }, async (t) => {
  const { host, service, root } = startService(t, { onMember: editHelper, config: { maxMembers: 1 } })
  await host.invokeTool('dispatch_task', dispatchRequest())
  const before = service.ledger.snapshot(root.id)
  assert.equal(before.members, 1)
  assert.ok(before.tokensSpent > 0, 'the settled member is charged its estimate without usage events')

  const { host: host2, service: service2 } = reloadService(t, host, { onMember: editHelper, config: { maxMembers: 1 } })
  await assert.rejects(
    host2.invokeTool('dispatch_task', dispatchRequest({ taskId: 'impl-2' })),
    error => error.code === 'TEAM_MAX_MEMBERS' && /Member limit reached/.test(error.message),
  )
  assert.equal(service2.ledger.snapshot(root.id).members, 1)
  assert.equal(host2.visibleByAgent.size, 0, 'a restored member limit must reject before creating a child')

  service2.config.maxMembers = 5
  service2.config.tokenBudget = before.tokensSpent + 1
  await assert.rejects(
    host2.invokeTool('dispatch_task', dispatchRequest({ taskId: 'impl-2' })),
    error => error.code === 'TEAM_TOKEN_BUDGET' && /tokens/.test(error.message),
  )
  assert.equal(host2.visibleByAgent.size, 0, 'restored token spend must reject before creating a child')
})

test('reload restores dependencies for a tester dispatch', { skip: gitSkip }, async (t) => {
  const onMember = async (action) => {
    if (action.role === 'tester') {
      return {
        status: 'passed',
        summary: 'Tester confirms the helper tests pass.',
        tests: [{ name: 'unit', command: 'node --test', exit_code: 0 }],
        findings: [],
      }
    }
    return editHelper(action)
  }
  const { host } = startService(t, { onMember })
  await host.invokeTool('dispatch_task', dispatchRequest())
  const { host: host2, service: service2, root } = reloadService(t, host, { onMember })
  const tester = await host2.invokeTool('dispatch_task', {
    role: 'tester',
    taskId: 'test-1',
    taskSpec: 'Run the unit tests and report the result.',
    completionCriteria: 'node --test exits 0 and no findings are reported.',
    focus: 'unit tests',
    dependsOn: ['impl-1'],
  })
  assert.equal(tester.value.outcome, 'passed')
  assert.deepEqual(tester.value.dependsOn, ['impl-1'])
  assert.equal(tester.value.taskId, 'test-1')
  assert.equal(service2.ledger.latestTask(root.id)?.taskId, 'test-1')
  const state = readRootState(host.stateDir, root.id)
  assert.deepEqual(state.ledger.taskOrder, ['impl-1', 'test-1'])
  assert.equal(state.ledger.members, 2)
})

test('corrupt durable state fails closed without being replaced', { skip: gitSkip }, async (t) => {
  const { host, service, root } = startService(t, { onMember: editHelper })
  await host.invokeTool('dispatch_task', dispatchRequest())
  const stateFile = rootStateFile(host.stateDir, root.id)
  assert.ok(fs.existsSync(stateFile))
  service.disposeEvidence()
  fs.writeFileSync(stateFile, '{ not valid json', 'utf8')
  const childrenBefore = host.visibleByAgent.size
  await assert.rejects(
    host.invokeTool('dispatch_task', dispatchRequest({ taskId: 'impl-2' })),
    error => error.code === 'TEAM_STATE_INVALID' && /Durable team state is invalid/.test(error.message),
  )
  assert.equal(fs.readFileSync(stateFile, 'utf8'), '{ not valid json', 'corrupt state must not be replaced')
  assert.equal(host.visibleByAgent.size, childrenBefore, 'no child may be created from corrupt state')
})

test('a missing persistent baseline repository fails closed instead of re-baselining', { skip: gitSkip }, async (t) => {
  const { host, service, root } = startService(t, { onMember: editHelper })
  await host.invokeTool('dispatch_task', dispatchRequest())
  fs.rmSync(path.join(host.stateDir, 'evidence'), { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  service.disposeEvidence()
  const childrenBefore = host.visibleByAgent.size
  await assert.rejects(
    host.invokeTool('dispatch_task', dispatchRequest({ taskId: 'impl-2' })),
    error => error.code === 'TEAM_BASELINE_RECOVERY_REQUIRED' && /baseline snapshot repository/.test(error.message),
  )
  assert.equal(service.baselines.get(root.id), undefined)
  assert.equal(host.visibleByAgent.size, childrenBefore, 'no child may be created without the baseline repository')
})

test('workspace switch captures and persists a new baseline while preserving the ledger', { skip: gitSkip }, async (t) => {
  const { host, service, root } = startService(t, { onMember: editHelper })
  await host.invokeTool('dispatch_task', dispatchRequest())
  const firstBaseline = service.baselines.get(root.id).baseTreeHash
  host.dispose() // release the root lease before a new Service takes over the same state dir
  const ws2 = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-team-workflow2-'))
  t.after(() => {
    try {
      fs.rmSync(ws2, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    } catch {
      // Best-effort test cleanup.
    }
  })
  seedWorkspace(ws2)
  fs.writeFileSync(path.join(ws2, 'README.md'), '# Second workspace fixture\n', 'utf8')
  const { host: host2, service: service2 } = startService(t, {
    workspace: ws2,
    stateDir: host.stateDir,
    events: host.events,
    onMember: editHelper,
  })
  assert.equal(service2.baselines.get(root.id), undefined)
  const second = await host2.invokeTool('dispatch_task', dispatchRequest({ taskId: 'impl-2' }))
  assert.equal(second.value.taskId, 'impl-2')
  const secondBaseline = service2.baselines.get(root.id).baseTreeHash
  assert.notEqual(secondBaseline, firstBaseline)
  assert.equal(service2.ledger.getTask(root.id, 'impl-1')?.taskId, 'impl-1', 'ledger survives the workspace switch')
  assert.deepEqual(service2.ledger.listTasks(root.id).map(task => task.taskId), ['impl-1', 'impl-2'])
  const state = readRootState(host.stateDir, root.id)
  assert.equal(path.resolve(state.workspaceRoot), path.resolve(ws2))
  assert.equal(state.baseTreeHash, secondBaseline)
  assert.deepEqual(state.ledger.taskOrder, ['impl-1', 'impl-2'])

  const { host: host3, service: service3 } = reloadService(t, host2, { onMember: editHelper })
  const recovered = service3.requireBaseline(host3.root)
  assert.equal(recovered.baseTreeHash, secondBaseline)
  assert.equal(path.resolve(recovered.workspaceRoot), path.resolve(ws2))
  assert.deepEqual(service3.ledger.listTasks(host3.root.id).map(task => task.taskId), ['impl-1', 'impl-2'])
})

test('state persistence failure before a member starts fails closed and rolls back the baseline', { skip: gitSkip }, async (t) => {
  const { host, service, root } = startService(t, { onMember: editHelper })
  fs.writeFileSync(path.join(host.stateDir, 'state'), 'blocked by a file', 'utf8')
  await assert.rejects(
    host.invokeTool('dispatch_task', dispatchRequest()),
    error => error.code === 'TEAM_STATE_PERSIST_FAILED' && /could not be written/.test(error.message),
  )
  assert.equal(service.baselines.get(root.id), undefined, 'a baseline without durable state must be rolled back')
  assert.equal(host.visibleByAgent.size, 0, 'no child may start when state cannot be persisted')
})

test('durable state with an unsupported schema fails closed', { skip: gitSkip }, async (t) => {
  const { host, service, root } = startService(t, { onMember: editHelper })
  await host.invokeTool('dispatch_task', dispatchRequest())
  service.disposeEvidence()
  fs.writeFileSync(rootStateFile(host.stateDir, root.id), JSON.stringify({ schemaVersion: 999 }), 'utf8')
  await assert.rejects(
    host.invokeTool('dispatch_task', dispatchRequest({ taskId: 'impl-2' })),
    error => error.code === 'TEAM_STATE_INVALID' && /unsupported schemaVersion/.test(error.message),
  )
})

test('writeScopes restrict file tools before execution and are recorded on the accepted task', { skip: gitSkip }, async (t) => {
  let guardCalls = []
  const onMember = async ({ host: memberHost, childId, writeFile }) => {
    const service = memberHost.service
    const member = service.members.get(childId)
    guardCalls = [
      service.guardRoleTools({ name: 'write', arguments: { file_path: 'src/helper.js', content: 'x' }, agent: member.agent, callId: 'scope-1' }),
      service.guardRoleTools({ name: 'write', arguments: { file_path: 'src/outside.js', content: 'x' }, agent: member.agent, callId: 'scope-2' }),
      service.guardRoleTools({ name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: src/helper.js\n@@\n-a\n+b\n*** End Patch' }, agent: member.agent, callId: 'scope-3' }),
      service.guardRoleTools({ name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: README.md\n@@\n-a\n+b\n*** End Patch' }, agent: member.agent, callId: 'scope-4' }),
      service.guardRoleTools({ name: 'write', arguments: { file_path: 'test/helper.test.js', content: 'x' }, agent: member.agent, callId: 'scope-5' }),
    ]
    writeFile('src/helper.js', 'export function helper() {\n  return "scoped"\n}\n')
    writeFile('test/helper.test.js', 'import { helper } from "../src/helper.js"\n')
    return {
      status: 'completed',
      summary: 'SCOPED_SUMMARY',
      changed_files: ['src/helper.js', 'test/helper.test.js'],
      notes: 'SCOPED_NOTES',
    }
  }
  const { host, service, root } = startService(t, { onMember })
  const dispatch = await host.invokeTool('dispatch_task', dispatchRequest({
    writeScopes: ['src/helper.js', 'test/**'],
  }))
  assert.deepEqual(dispatch.value.writeScopes, ['src/helper.js', 'test/**'])
  assert.equal(guardCalls[0], undefined, 'in-scope write is allowed')
  assert.equal(guardCalls[1]?.info?.code, 'TEAM_WRITE_SCOPE_DENIED')
  assert.match(guardCalls[1].reason, /src\/outside\.js/)
  assert.equal(guardCalls[2], undefined, 'in-scope apply_patch is allowed')
  assert.equal(guardCalls[3]?.info?.code, 'TEAM_WRITE_SCOPE_DENIED')
  assert.match(guardCalls[3].reason, /README\.md/)
  assert.equal(guardCalls[4], undefined, 'test/** allows the test file')
  const task = service.ledger.getTask(root.id, 'impl-1')
  assert.deepEqual(task.writeScopes, ['src/helper.js', 'test/**'])
  assert.equal(readRootState(host.stateDir, root.id).ledger.tasks[0].writeScopes[0], 'src/helper.js')
})

test('out-of-scope workspace changes (for example via shell) reject the task and are not recorded', { skip: gitSkip }, async (t) => {
  let childCount = 0
  const { host, service, root } = startService(t, {
    onMember: async ({ host: memberHost, writeFile }) => {
      childCount += 1
      memberHost.baselineSeenByMember = memberHost.service.baselines.get(memberHost.root.id)
      writeFile('src/helper.js', 'export function helper() { return "ok" }\n')
      writeFile('README.md', '# out-of-scope edit\n')
      return {
        status: 'completed',
        summary: 'SCOPE_VIOLATION_SUMMARY',
        changed_files: ['src/helper.js'],
        notes: 'SCOPE_VIOLATION_NOTES',
      }
    },
  })
  await assert.rejects(
    host.invokeTool('dispatch_task', dispatchRequest({ writeScopes: ['src/**', 'test/**'] })),
    error => error.code === 'TEAM_WRITE_SCOPE_VIOLATION'
      && error.details?.outOfScopeFiles?.includes('README.md')
      && /not recorded/.test(error.message),
  )
  assert.equal(childCount, 1, 'the member ran before the post-task audit rejected it')
  assert.equal(service.ledger.getTask(root.id, 'impl-1'), undefined, 'a violating task must not enter the ledger')
  assert.equal(readRootState(host.stateDir, root.id).ledger.tasks.length, 0)
  assert.equal(service.ledger.snapshot(root.id).members, 1, 'the member that ran remains counted')
  assert.match(fs.readFileSync(path.join(host.workspace, 'README.md'), 'utf8'), /out-of-scope edit/)
})

test('tester default writeScopes allow test changes and reject production changes', { skip: gitSkip }, async (t) => {
  const makeOnMember = (testerWrites) => async ({ host: memberHost, role, writeFile }) => {
    if (role !== 'tester') return editHelper({ host: memberHost, writeFile })
    for (const [relative, content] of Object.entries(testerWrites)) writeFile(relative, content)
    return {
      status: 'passed',
      summary: 'Tester finished.',
      tests: [{ name: 'unit', command: 'node --test', exit_code: 0 }],
      findings: [],
    }
  }
  const { host } = startService(t, {
    onMember: makeOnMember({ 'test/tester-extra.test.js': '// added by tester\n' }),
  })
  await host.invokeTool('dispatch_task', dispatchRequest())
  const allowed = await host.invokeTool('dispatch_task', {
    role: 'tester',
    taskId: 'test-1',
    taskSpec: 'Add a test file under test/ and run the unit tests.',
    completionCriteria: 'The new test file exists and node --test passes.',
    dependsOn: ['impl-1'],
  })
  assert.equal(allowed.value.outcome, 'passed')
  assert.ok(allowed.value.writeScopes.includes('test/**'))
  assert.ok(allowed.value.writeScopes.includes('**/*.test.*'))
  assert.ok(fs.existsSync(path.join(host.workspace, 'test', 'tester-extra.test.js')))

  const second = startService(t, {
    onMember: async (action) => {
      if (action.role === 'implementer') return editHelper(action)
      return makeOnMember({ 'src/helper.js': 'export function helper() { return "tester overwrote production" }\n' })(action)
    },
  })
  await second.host.invokeTool('dispatch_task', dispatchRequest())
  await assert.rejects(
    second.host.invokeTool('dispatch_task', {
      role: 'tester',
      taskId: 'test-2',
      taskSpec: 'Try to edit production code as a tester.',
      completionCriteria: 'No production edit.',
      dependsOn: ['impl-1'],
    }),
    error => error.code === 'TEAM_WRITE_SCOPE_VIOLATION'
      && error.details?.outOfScopeFiles?.includes('src/helper.js')
      && error.details?.role === 'tester',
  )
  assert.equal(second.service.ledger.getTask(second.root.id, 'test-2'), undefined)
})

test('concurrent writer tasks are serialized conservatively', { skip: gitSkip }, async (t) => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const onMember = async (action) => {
    if (action.taskId === 'impl-1') {
      await gate
      return editHelper(action)
    }
    action.writeFile('src/helper.js', 'export function helper() {\n  return "second"\n}\n')
    action.writeFile('test/helper.test.js', '// second task test\n')
    return {
      status: 'completed',
      summary: 'SECOND_TASK_SUMMARY',
      changed_files: ['src/helper.js', 'test/helper.test.js'],
      notes: 'SECOND_TASK_NOTES',
    }
  }
  const { host, service, root } = startService(t, { onMember })
  const first = host.invokeTool('dispatch_task', dispatchRequest())
  try {
    for (let attempt = 0; attempt < 200 && service.members.size === 0; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    assert.equal(service.members.size, 1, 'the first writer must be active')
    assert.equal(
      service.guardWorkspaceLease({ name: 'write', arguments: { file_path: 'README.md' }, agent: root, callId: 'lease-write' })?.info?.code,
      'TEAM_WRITE_LEASE_HELD',
      'the Lead must not edit while a writer member is active',
    )
    assert.equal(
      service.guardWorkspaceLease({ name: 'run_verification', arguments: { command: 'node --test' }, agent: root, callId: 'lease-verify' })?.info?.code,
      'TEAM_WRITE_LEASE_HELD',
      'the Lead must not run verification through a shell while a writer member is active',
    )
    assert.equal(service.guardWorkspaceLease({ name: 'read', arguments: { file_path: 'README.md' }, agent: root, callId: 'lease-read' }), undefined)
    assert.equal(service.guardWorkspaceLease({ name: 'team_roles', arguments: {}, agent: root, callId: 'lease-roles' }), undefined)
    const childrenBefore = host.visibleByAgent.size
    await assert.rejects(
      host.invokeTool('dispatch_task', dispatchRequest({ taskId: 'impl-2' })),
      error => error.code === 'TEAM_WRITE_SCOPE_CONFLICT'
        && /Shared-workspace writers are serialized/.test(error.message)
        && error.details?.activeTaskId === 'impl-1',
    )
    assert.equal(host.visibleByAgent.size, childrenBefore, 'the blocked writer must not create a child')
    assert.equal(service.ledger.getTask(root.id, 'impl-2'), undefined)
  } finally {
    release()
  }
  const firstResult = await first
  assert.equal(firstResult.value.taskId, 'impl-1')
  const second = await host.invokeTool('dispatch_task', dispatchRequest({ taskId: 'impl-2' }))
  assert.equal(second.value.taskId, 'impl-2')
  assert.equal(host.visibleByAgent.size, 2)
  assert.equal(service.ledger.latestTask(root.id)?.taskId, 'impl-2')
})

test('invalid writeScopes are rejected before any member or baseline is created', { skip: gitSkip }, async (t) => {
  const { host, service, root } = startService(t, { onMember: editHelper })
  await assert.rejects(
    host.invokeTool('dispatch_task', dispatchRequest({ writeScopes: ['../escape', 'C:\\abs'] })),
    error => error.code === 'TEAM_WRITE_SCOPES_INVALID' && /Invalid writeScopes/.test(error.message),
  )
  assert.equal(host.visibleByAgent.size, 0)
  assert.equal(service.baselines.get(root.id), undefined)
  assert.equal(fs.existsSync(path.join(host.stateDir, 'state')), false)
})

test('requireMergeApproval asks the human after the evidence gate and records approval', { skip: gitSkip }, async (t) => {
  const { host, service, root } = startService(t, { onMember: editHelper, config: { requireMergeApproval: true } })
  await prepareMergeEvidence(host)
  assert.equal(host.approvalRequests.length, 0, 'no approval question before merge_change is called')
  const shellBefore = service.guardMerge({
    name: 'pwsh',
    arguments: { command: 'git commit -m "ship"' },
    callId: 'shell-before-approval',
    agent: root,
  })
  assert.equal(shellBefore?.info?.code, 'MERGE_HUMAN_APPROVAL_REQUIRED', 'protected shell git must wait for human-approved merge_change')
  const merge = await host.invokeTool('merge_change', { changeId: 'impl-1', summary: 'approved change' })
  assert.equal(merge.denied, undefined)
  assert.equal(merge.value.status, 'merge-authorized')
  assert.deepEqual(merge.value.humanApproval, { required: true, approved: true, questionId: 'merge-approval' })
  assert.equal(host.approvalRequests.length, 1)
  const question = host.approvalRequests[0].questions[0]
  assert.equal(question.id, 'merge-approval')
  assert.equal(question.intent.kind, 'approval')
  assert.match(question.detail, /changeId: impl-1/)
  assert.match(question.detail, /reviewed tasks: impl-1/)
  assert.match(question.detail, /does not run git/)
  assert.equal(host.approvalRequests[0].agent, host.root)
  const shellAfter = service.guardMerge({
    name: 'pwsh',
    arguments: { command: 'git commit -m "ship"' },
    callId: 'shell-after-approval',
    agent: root,
  })
  assert.equal(shellAfter, undefined, 'an approved merge_change covers the protected shell git operation for the same tree')
})

test('requireMergeApproval fails closed on rejection, unavailable service, or a failed evidence gate', { skip: gitSkip }, async (t) => {
  const rejected = startService(t, {
    onMember: editHelper,
    config: { requireMergeApproval: true },
    approvalAnswer: { answers: [{ id: 'merge-approval', selected: ['Reject'] }] },
  })
  await prepareMergeEvidence(rejected.host)
  await assert.rejects(
    rejected.host.invokeTool('merge_change', { changeId: 'impl-1' }),
    error => error.code === 'TEAM_MERGE_APPROVAL_DENIED' && /not approved/.test(error.message),
  )
  assert.equal(rejected.host.approvalRequests.length, 1)
  assert.equal(rejected.host.events.filter(event => event.type === 'tool/result').at(-1).data.message.isError, true, 'a denied approval must not record a merge-authorized result')

  const unavailable = startService(t, {
    onMember: editHelper,
    config: { requireMergeApproval: true },
    noUserQuestions: true,
  })
  await prepareMergeEvidence(unavailable.host)
  await assert.rejects(
    unavailable.host.invokeTool('merge_change', { changeId: 'impl-1' }),
    error => error.code === 'TEAM_MERGE_APPROVAL_UNAVAILABLE' && /userQuestions/.test(error.message),
  )

  // Cordis throws on direct property access for a non-injected optional
  // service (observed live in headless). The plugin must use ctx.get and
  // surface its typed fail-closed error instead of leaking a raw property error.
  const cordisLike = startService(t, {
    onMember: editHelper,
    config: { requireMergeApproval: true },
    noUserQuestions: true,
    throwingUserQuestionsGetter: true,
  })
  await prepareMergeEvidence(cordisLike.host)
  await assert.rejects(
    cordisLike.host.invokeTool('merge_change', { changeId: 'impl-1' }),
    error => error.code === 'TEAM_MERGE_APPROVAL_UNAVAILABLE' && /userQuestions/.test(error.message),
  )

  const gated = startService(t, {
    onMember: editHelper,
    config: { requireMergeApproval: true },
  })
  await gated.host.invokeTool('dispatch_task', dispatchRequest())
  const gatedResult = await gated.host.invokeTool('merge_change', { changeId: 'impl-1' })
  assert.ok(gatedResult.denied, 'merge_change must be denied by the guard before approval')
  assert.match(gatedResult.denied.reason, /verif|evidence|review/i)
  assert.equal(gated.host.approvalRequests.length, 0, 'the human must not be asked when the deterministic evidence gate already denied')
})

test('requireMergeApproval=false keeps protected shell git governed by the evidence gate alone', { skip: gitSkip }, async (t) => {
  const { host, service, root } = startService(t, { onMember: editHelper, config: { requireMergeApproval: false } })
  await prepareMergeEvidence(host)
  const shell = service.guardMerge({
    name: 'pwsh',
    arguments: { command: 'git commit -m "ship"' },
    callId: 'shell-no-approval-required',
    agent: root,
  })
  assert.equal(shell, undefined)
  assert.equal(host.approvalRequests.length, 0)
})

test('memberTimeoutMs aborts a hanging member and records no task', { skip: gitSkip }, async (t) => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const { host, service, root } = startService(t, {
    onMember: async (action) => {
      await gate
      return editHelper(action)
    },
    config: { memberTimeoutMs: 80 },
  })
  try {
    await assert.rejects(
      host.invokeTool('dispatch_task', dispatchRequest()),
      error => error.code === 'TEAM_MEMBER_TIMEOUT'
        && error.details?.taskId === 'impl-1'
        && /memberTimeoutMs \(80 ms\)/.test(error.message),
    )
    assert.equal(service.members.size, 0, 'the timed-out member must be released')
    assert.equal(service.ledger.getTask(root.id, 'impl-1'), undefined)
    assert.equal(service.ledger.snapshot(root.id).active, 0)
    assert.equal(host.visibleByAgent.size, 1, 'a child had been created before the timeout')
  } finally {
    release()
  }
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(service.ledger.getTask(root.id, 'impl-1'), undefined, 'late member activity must not record a task')
})

test('token budget circuit breaker aborts a member whose observed usage exceeds the budget', { skip: gitSkip }, async (t) => {
  const { host, service, root } = startService(t, {
    onMember: async ({ emitChildUsage, host: memberHost }) => {
      memberHost.baselineSeenByMember = memberHost.service.baselines.get(memberHost.root.id)
      emitChildUsage(60_000_000)
      return { status: 'completed', summary: 'OVER_BUDGET', changed_files: [], notes: 'OVER_BUDGET_NOTES' }
    },
    config: { tokenBudget: 50_000_000 },
  })
  await assert.rejects(
    host.invokeTool('dispatch_task', dispatchRequest()),
    error => error.code === 'TEAM_TOKEN_BUDGET'
      && /Token budget exceeded while member/.test(error.message)
      && error.details?.tokensSpent >= 60_000_000
      && error.details?.taskId === 'impl-1',
  )
  assert.equal(service.ledger.getTask(root.id, 'impl-1'), undefined, 'an over-budget task must not be recorded')
  assert.ok(service.ledger.snapshot(root.id).tokensSpent >= 60_000_000)
  assert.equal(service.members.size, 0, 'the over-budget member must be released')
  assert.ok(readRootState(host.stateDir, root.id).ledger.tokensSpent >= 60_000_000, 'over-budget spend must be durable')
})

test('implementer changed_files report must match the actual task diff', { skip: gitSkip }, async (t) => {
  const { host, service, root } = startService(t, {
    onMember: async ({ host: memberHost, writeFile }) => {
      writeFile('src/helper.js', 'export function helper() {\n  return "reported"\n}\n')
      writeFile('test/helper.test.js', '// changed but omitted from the report\n')
      return {
        status: 'completed',
        summary: 'REPORT_MISMATCH_SUMMARY',
        changed_files: ['src/helper.js'],
        notes: 'REPORT_MISMATCH_NOTES',
      }
    },
  })
  await assert.rejects(
    host.invokeTool('dispatch_task', dispatchRequest()),
    error => error.code === 'TEAM_CHANGED_FILES_MISMATCH'
      && error.details?.notReported?.includes('test/helper.test.js')
      && error.details?.reportedChangedFiles?.includes('src/helper.js')
      && /not recorded/.test(error.message),
  )
  assert.equal(service.ledger.getTask(root.id, 'impl-1'), undefined)
  assert.ok(fs.existsSync(path.join(host.workspace, 'test', 'helper.test.js')), 'the member changes remain for inspection')
})

test('allowShell=false disables shell tools at runtime and in the guard while file tools remain scoped', { skip: gitSkip }, async (t) => {
  let shellDecision
  let readDecision
  const { host, service, root } = startService(t, {
    onMember: async ({ host: memberHost, childId, writeFile }) => {
      const member = memberHost.service.members.get(childId)
      shellDecision = memberHost.service.guardRoleTools({
        name: 'pwsh',
        arguments: { command: 'node --test' },
        agent: member.agent,
        callId: 'no-shell-1',
      })
      readDecision = memberHost.service.guardRoleTools({
        name: 'read',
        arguments: { file_path: 'README.md' },
        agent: member.agent,
        callId: 'no-shell-2',
      })
      writeFile('src/helper.js', 'export function helper() {\n  return "no-shell"\n}\n')
      writeFile('test/helper.test.js', '// no-shell task test\n')
      return {
        status: 'completed',
        summary: 'NO_SHELL_SUMMARY',
        changed_files: ['src/helper.js', 'test/helper.test.js'],
        notes: 'NO_SHELL_NOTES',
      }
    },
  })
  const dispatch = await host.invokeTool('dispatch_task', dispatchRequest({
    writeScopes: ['src/helper.js', 'test/**'],
    allowShell: false,
  }))
  assert.equal(dispatch.value.allowShell, false)
  assert.equal(dispatch.value.writeScopes.includes('src/helper.js'), true)
  assert.equal(shellDecision?.info?.code, 'TEAM_SHELL_DISABLED')
  assert.equal(readDecision, undefined)
  assert.ok(
    host.childRestrictions.some(entry => entry.rule?.deny?.includes('pwsh') && entry.rule?.deny?.includes('bash')),
    'the child boundary must deny shell tools when allowShell=false',
  )
  assert.equal(service.ledger.getTask(root.id, 'impl-1')?.allowShell, false)
  assert.equal(readRootState(host.stateDir, root.id).ledger.tasks[0].allowShell, false)
})

test('invalid allowShell is rejected before baseline or member creation', { skip: gitSkip }, async (t) => {
  const { host, service, root } = startService(t, { onMember: editHelper })
  await assert.rejects(
    host.invokeTool('dispatch_task', dispatchRequest({ allowShell: 'no' })),
    error => error.code === 'TEAM_INPUT_INVALID' && /allowShell/.test(error.message),
  )
  assert.equal(host.visibleByAgent.size, 0)
  assert.equal(service.baselines.get(root.id), undefined)
})

test('team_status is read-only and reports usage, tasks, baseline, merge readiness, and metrics', { skip: gitSkip }, async (t) => {
  const { host, service, root } = startService(t, { onMember: editHelper })
  await host.invokeTool('dispatch_task', dispatchRequest())
  const verify = await host.invokeTool('run_verification', { command: 'node --test' })
  await host.invokeTool('review_agent', reviewRequest())
  const status = await host.invokeTool('team_status', {})
  const value = status.value.status
  assert.deepEqual(JSON.parse(JSON.stringify(status.value)), status.value, 'team_status output must be lossless JSON')
  assert.equal(value.delegationMode, 'auto')
  assert.equal(value.config.requireMergeApproval, true)
  assert.equal(value.state.stateFileExists, true)
  assert.equal(value.state.hydrated, true)
  assert.equal(value.state.baseline.baseTreeHash, service.baselines.get(root.id).baseTreeHash)
  assert.equal(value.usage.members, 2)
  assert.equal(value.usage.active, 0)
  assert.ok(value.usage.tokensSpent > 0)
  assert.ok(value.usage.remainingTokens >= 0)
  assert.equal(value.usage.activeWriter, null)
  assert.deepEqual(value.tasks.map(task => task.taskId), ['impl-1'])
  assert.deepEqual(value.tasks[0].writeScopes, ['**'])
  assert.equal(value.tasks[0].allowShell, true)
  assert.equal(value.latestTaskId, 'impl-1')
  assert.equal(value.mergeReadiness.allowed, true, JSON.stringify(value.mergeReadiness))
  assert.equal(value.metrics.tasks.total, 1)
  assert.equal(value.metrics.verifications.passed, 1)
  assert.equal(value.metrics.reviews.passed, 1)
  assert.match(status.value.text, /Usage: members=2/)
  assert.match(status.value.text, /Merge readiness: allowed/)

  // The read-only status call must not make the verified/reviewed evidence stale.
  const merge = await host.invokeTool('merge_change', { changeId: 'impl-1' })
  assert.equal(merge.denied, undefined)
  assert.equal(merge.value.verificationRunId, verify.value.runId)
  assert.equal(merge.value.humanApproval.approved, true)
  const after = await host.invokeTool('team_status', {})
  assert.equal(after.value.status.metrics.merges.authorized, 1)
  assert.equal(after.value.status.metrics.merges.humanApproved, 1)
})

test('worktree isolation runs the member in a snapshot worktree and integrates accepted changes', { skip: gitSkip }, async (t) => {
  let memberCwd
  let mainDuringRun
  const { host, service, root } = startService(t, {
    onMember: async (action) => {
      memberCwd = action.cwd
      assert.notEqual(action.cwd, host.workspace, 'the member must not run in the main workspace')
      assert.equal(fs.existsSync(path.join(action.cwd, 'src', 'existing.js')), true, 'the snapshot includes tracked/non-ignored files')
      action.removeFile('src/existing.js')
      const result = await editHelper(action)
      result.changed_files.push('src/existing.js')
      mainDuringRun = {
        helper: fs.existsSync(path.join(host.workspace, 'src', 'helper.js')),
        existing: fs.existsSync(path.join(host.workspace, 'src', 'existing.js')),
      }
      return result
    },
  })
  const dispatch = await host.invokeTool('dispatch_task', dispatchRequest({ isolation: 'worktree' }))
  assert.equal(dispatch.value.isolation, 'worktree')
  assert.equal(dispatch.value.writeScopes.includes('**'), true)
  assert.notEqual(memberCwd, host.workspace)
  assert.equal(memberCwd.startsWith(path.join(host.stateDir, 'worktrees')), true)
  assert.deepEqual(mainDuringRun, { helper: false, existing: true }, 'the member edits stay out of the main workspace while it runs')
  assert.equal(host.activationCwds.at(-1).cwd, memberCwd, 'activation receives the isolated worktree as cwd')
  assert.equal(fs.existsSync(path.join(host.workspace, 'src', 'helper.js')), true, 'accepted worktree changes are integrated')
  assert.equal(fs.existsSync(path.join(host.workspace, 'test', 'helper.test.js')), true)
  assert.equal(fs.existsSync(path.join(host.workspace, 'src', 'existing.js')), false, 'accepted deletions are integrated')
  assert.equal(fs.existsSync(memberCwd), false, 'the worktree is removed after integration')
  assert.equal(service.ledger.getTask(root.id, 'impl-1')?.isolation, 'worktree')
  assert.equal(readRootState(host.stateDir, root.id).ledger.tasks[0].isolation, 'worktree')

  await host.invokeTool('run_verification', { command: 'node --test' })
  await host.invokeTool('review_agent', reviewRequest())
  const merge = await host.invokeTool('merge_change', { changeId: 'impl-1' })
  assert.equal(merge.denied, undefined)
  assert.equal(merge.value.humanApproval.approved, true)
})

test('worktree scope violations discard the worktree changes and leave the main workspace untouched', { skip: gitSkip }, async (t) => {
  let memberCwd
  const { host, service, root } = startService(t, {
    onMember: async (action) => {
      memberCwd = action.cwd
      action.writeFile('src/helper.js', 'export function helper() {\n  return "out of scope run"\n}\n')
      action.writeFile('README.md', '# out-of-scope worktree edit\n')
      return {
        status: 'completed',
        summary: 'OUT_OF_SCOPE_WORKTREE',
        changed_files: ['src/helper.js', 'README.md'],
        notes: 'OUT_OF_SCOPE_WORKTREE_NOTES',
      }
    },
  })
  await assert.rejects(
    host.invokeTool('dispatch_task', dispatchRequest({ isolation: 'worktree', writeScopes: ['src/**'] })),
    error => error.code === 'TEAM_WRITE_SCOPE_VIOLATION'
      && /discarded/.test(error.message)
      && /main workspace was not modified/.test(error.message)
      && error.details?.isolation === 'worktree'
      && error.details?.outOfScopeFiles?.includes('README.md'),
  )
  assert.equal(fs.readFileSync(path.join(host.workspace, 'README.md'), 'utf8'), '# Workflow fixture\n')
  assert.equal(fs.existsSync(path.join(host.workspace, 'src', 'helper.js')), false)
  assert.equal(fs.existsSync(memberCwd), false)
  assert.equal(service.ledger.getTask(root.id, 'impl-1'), undefined)
  assert.equal(service.members.size, 0)
})

test('worktree integration refuses to overwrite concurrent main-workspace changes', { skip: gitSkip }, async (t) => {
  let memberCwd
  const { host, service, root } = startService(t, {
    onMember: async (action) => {
      memberCwd = action.cwd
      host.writeFile('src/helper.js', '// external main workspace edit\n')
      action.writeFile('src/helper.js', '// worktree edit that must not overwrite main\n')
      return {
        status: 'completed',
        summary: 'WORKTREE_CONFLICT',
        changed_files: ['src/helper.js'],
        notes: 'WORKTREE_CONFLICT_NOTES',
      }
    },
  })
  await assert.rejects(
    host.invokeTool('dispatch_task', dispatchRequest({ isolation: 'worktree', writeScopes: ['src/helper.js'] })),
    error => error.code === 'TEAM_WORKTREE_INTEGRATION_CONFLICT'
      && /changed concurrently/.test(error.message)
      && /not overwritten/.test(error.message)
      && error.details?.conflictingFiles?.includes('src/helper.js'),
  )
  assert.equal(fs.readFileSync(path.join(host.workspace, 'src', 'helper.js'), 'utf8'), '// external main workspace edit\n')
  assert.equal(fs.existsSync(memberCwd), false)
  assert.equal(service.ledger.getTask(root.id, 'impl-1'), undefined)
})

test('parallel worktree writers with provably disjoint scopes both integrate into the main workspace', { skip: gitSkip }, async (t) => {
  let releaseA
  let releaseB
  const gateA = new Promise(resolve => { releaseA = resolve })
  const gateB = new Promise(resolve => { releaseB = resolve })
  const { host, service, root } = startService(t, {
    onMember: async (action) => {
      if (action.taskId === 'wt-a') {
        await gateA
        action.writeFile('src/a/a.js', 'export const a = 1\n')
        return { status: 'completed', summary: 'WORKTREE_A', changed_files: ['src/a/a.js'], notes: 'WORKTREE_A_NOTES' }
      }
      await gateB
      action.writeFile('src/b/b.js', 'export const b = 1\n')
      return { status: 'completed', summary: 'WORKTREE_B', changed_files: ['src/b/b.js'], notes: 'WORKTREE_B_NOTES' }
    },
    onReviewer: async ({ emitChildCall }) => {
      emitChildCall('read', { file_path: 'src/a/a.js' })
      emitChildCall('read', { file_path: 'src/b/b.js' })
      return { verdict: 'pass', summary: 'Both integrated worktree files were inspected.', findings: [] }
    },
  })
  const first = host.invokeTool('dispatch_task', dispatchRequest({ taskId: 'wt-a', isolation: 'worktree', writeScopes: ['src/a/**'] }))
  for (let attempt = 0; attempt < 400 && service.members.size < 1; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.equal(service.members.size, 1)
  let secondError
  const second = host.invokeTool('dispatch_task', dispatchRequest({ taskId: 'wt-b', isolation: 'worktree', writeScopes: ['src/b/**'] }))
    .catch(error => {
      secondError = error
      return undefined
    })
  for (let attempt = 0; attempt < 400 && service.members.size < 2 && secondError === undefined; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.equal(secondError, undefined, `the disjoint worktree writer must be allowed to start: ${secondError?.message ?? ''}`)
  assert.equal(service.members.size, 2, 'both disjoint worktree writers are active concurrently')
  const roots = [...service.members.values()].map(member => member.workspaceRoot)
  assert.equal(new Set(roots).size, 2, 'each writer gets its own worktree')
  assert.equal(roots.includes(host.workspace), false)
  assert.equal(fs.existsSync(path.join(host.workspace, 'src', 'a', 'a.js')), false)
  assert.equal(fs.existsSync(path.join(host.workspace, 'src', 'b', 'b.js')), false)

  releaseA()
  const firstResult = await first
  assert.equal(firstResult.value.taskId, 'wt-a')
  assert.equal(fs.existsSync(path.join(host.workspace, 'src', 'a', 'a.js')), true)
  assert.equal(fs.existsSync(path.join(host.workspace, 'src', 'b', 'b.js')), false)
  releaseB()
  const secondResult = await second
  assert.equal(secondResult?.value.taskId, 'wt-b')
  assert.equal(fs.existsSync(path.join(host.workspace, 'src', 'b', 'b.js')), true)
  assert.deepEqual(service.ledger.listTasks(root.id).map(task => task.taskId), ['wt-a', 'wt-b'])
  assert.equal(service.members.size, 0)

  await host.invokeTool('run_verification', { command: 'node --test' })
  const review = await host.invokeTool('review_agent', reviewRequest({
    taskId: 'review-1',
    taskSpec: 'Review both integrated worktree changes.',
    completionCriteria: 'Both files exist, are read, and tests pass.',
    dependsOn: ['wt-a', 'wt-b'],
  }))
  assert.equal(review.value.verdict, 'pass')
  const merge = await host.invokeTool('merge_change', { changeId: 'wt-b' })
  assert.equal(merge.denied, undefined)
  assert.equal(service.ledger.getTask(root.id, 'wt-a').isolation, 'worktree')
  assert.equal(service.ledger.getTask(root.id, 'wt-b').isolation, 'worktree')
})

test('parallel worktree writers require provably disjoint scopes and shared writers cannot overlap them', { skip: gitSkip }, async (t) => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const { host, service, root } = startService(t, {
    onMember: async (action) => {
      if (action.taskId === 'wt-a') {
        await gate
        action.writeFile('src/shared/a.js', 'export const sharedA = 1\n')
        return { status: 'completed', summary: 'SHARED_A', changed_files: ['src/shared/a.js'], notes: 'SHARED_A_NOTES' }
      }
      action.writeFile('docs/doc.md', '# docs\n')
      return { status: 'completed', summary: 'SHARED_DOC', changed_files: ['docs/doc.md'], notes: 'SHARED_DOC_NOTES' }
    },
  })
  const first = host.invokeTool('dispatch_task', dispatchRequest({ taskId: 'wt-a', isolation: 'worktree', writeScopes: ['src/shared/**'] }))
  for (let attempt = 0; attempt < 400 && service.members.size < 1; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.equal(service.members.size, 1)
  const childrenBefore = host.visibleByAgent.size
  await assert.rejects(
    host.invokeTool('dispatch_task', dispatchRequest({ taskId: 'wt-b', isolation: 'worktree', writeScopes: ['src/shared/b/**'] })),
    error => error.code === 'TEAM_WRITE_SCOPE_CONFLICT'
      && /provably disjoint/.test(error.message)
      && error.details?.activeIsolation === 'worktree'
      && error.details?.activeWriters?.[0]?.taskId === 'wt-a',
  )
  await assert.rejects(
    host.invokeTool('dispatch_task', dispatchRequest({ taskId: 'shared-1', isolation: 'shared', writeScopes: ['docs/**'] })),
    error => error.code === 'TEAM_WRITE_SCOPE_CONFLICT'
      && /Shared-workspace writers are serialized/.test(error.message)
      && error.details?.requestedIsolation === 'shared',
  )
  assert.equal(host.visibleByAgent.size, childrenBefore, 'rejected writers must not create children')
  assert.equal(service.members.size, 1)
  assert.equal(service.ledger.getTask(root.id, 'wt-b'), undefined)
  assert.equal(service.ledger.getTask(root.id, 'shared-1'), undefined)
  release()
  const result = await first
  assert.equal(result.value.taskId, 'wt-a')
  assert.equal(fs.readFileSync(path.join(host.workspace, 'src', 'shared', 'a.js'), 'utf8'), 'export const sharedA = 1\n')
})

test('reviewCoverage="all" rejects a partial review and accepts one that reads every existing changed file', { skip: gitSkip }, async (t) => {
  let readSecond = false
  const { host, service } = startService(t, {
    onMember: editHelper,
    onReviewer: async ({ emitChildCall }) => {
      emitChildCall('read', { file_path: 'src/helper.js' })
      if (readSecond) emitChildCall('read', { file_path: 'test/helper.test.js' })
      emitChildCall('glob', { pattern: '**/*' })
      return { verdict: 'pass', summary: 'Reviewed.', findings: [] }
    },
    config: { reviewCoverage: 'all' },
  })
  await host.invokeTool('dispatch_task', dispatchRequest())
  await host.invokeTool('run_verification', { command: 'node --test' })
  await assert.rejects(
    host.invokeTool('review_agent', reviewRequest()),
    error => error.code === 'TEAM_REVIEW_AUDIT_FAILED'
      && /reviewCoverage="all"/.test(error.message)
      && error.details?.reviewCoverage === 'all'
      && error.details?.uncoveredFiles?.includes('test/helper.test.js')
      && error.details?.inspectedFiles?.includes('src/helper.js'),
  )
  assert.match(host.reviewerPrompts.at(-1), /## Review coverage/)
  assert.equal(service.ledger.getTask(host.root.id, 'review-1'), undefined)
  assert.equal(host.visibleByAgent.size >= 2, true)

  readSecond = true
  const review = await host.invokeTool('review_agent', reviewRequest())
  assert.equal(review.value.verdict, 'pass')
  assert.deepEqual([...review.value.inspectedFiles].sort(), ['src/helper.js', 'test/helper.test.js'])
  const merge = await host.invokeTool('merge_change', { changeId: 'impl-1' })
  assert.equal(merge.denied, undefined)
})

test('isolationMode config is the dispatch default and invalid isolation values are rejected before a child', { skip: gitSkip }, async (t) => {
  const { host, service } = startService(t, { onMember: editHelper, config: { isolationMode: 'worktree' } })
  await assert.rejects(
    host.invokeTool('dispatch_task', dispatchRequest({ isolation: 'parallel' })),
    error => error.code === 'TEAM_INPUT_INVALID' && /isolation/.test(error.message),
  )
  assert.equal(host.visibleByAgent.size, 0)
  assert.equal(service.baselines.get(host.root.id), undefined)
  const dispatch = await host.invokeTool('dispatch_task', dispatchRequest())
  assert.equal(dispatch.value.isolation, 'worktree')
  assert.notEqual(host.activationCwds.at(-1).cwd, host.workspace)
  assert.equal(fs.existsSync(path.join(host.workspace, 'src', 'helper.js')), true)
  assert.equal(fs.existsSync(host.activationCwds.at(-1).cwd), false)
})

test('run_verification matrix runs every step and passes only when all steps pass', { skip: gitSkip }, async (t) => {
  const { host } = startService(t, { onMember: editHelper })
  await host.invokeTool('dispatch_task', dispatchRequest())
  const verify = await host.invokeTool('run_verification', {
    matrix: ['npm test', 'node --test'],
    labels: ['package', 'unit'],
  })
  assert.deepEqual(host.shellCalls.map(call => call.args.command), ['npm test', 'node --test'])
  const value = verify.value
  assert.equal(value.status, 'passed')
  assert.equal(value.passed, true)
  assert.equal(value.exitCode, 0)
  assert.equal(value.command, 'matrix(package,unit)')
  assert.equal(value.checks.length, 2)
  assert.deepEqual(value.checks.map(check => [check.label, check.status, check.exitCode, check.passed]), [
    ['package', 'passed', 0, true],
    ['unit', 'passed', 0, true],
  ])
  assert.equal(value.outputHash, sha256Hex(value.output))
  assert.equal(value.outputChars, value.output.length)
  assert.match(value.output, /\[matrix package\] npm test/)
  assert.match(value.output, /\[matrix unit\] node --test/)
  const verifyMeta = host.events.filter(event => event.type === 'tool/result' && event.data.meta?.kind === 'software-team:verification').at(-1).data.meta
  assert.equal(verifyMeta.checks.length, 2)
  assert.equal(verifyMeta.checks[0].outputHash, value.checks[0].outputHash)
  assert.equal('output' in verifyMeta.checks[0], false, 'matrix meta keeps per-step summaries without duplicating output')
  const review = await host.invokeTool('review_agent', reviewRequest())
  assert.equal(review.value.verdict, 'pass')
  const merge = await host.invokeTool('merge_change', { changeId: 'impl-1' })
  assert.equal(merge.denied, undefined)
  assert.equal(merge.value.verificationRunId, verify.value.runId)
})

test('a failed matrix step fails the whole verification, records all steps, and blocks merge evidence', { skip: gitSkip }, async (t) => {
  const { host } = startService(t, {
    onMember: editHelper,
    onShell: async ({ args }) => {
      const lint = args.command === 'npm test'
      return {
        results: [{
          result: {
            isError: false,
            value: {
              kind: 'foreground',
              exitCode: lint ? 1 : 0,
              stdout: { text: lint ? 'lint failed\n' : 'tests passed\n' },
              stderr: { text: '' },
            },
          },
        }],
      }
    },
  })
  await host.invokeTool('dispatch_task', dispatchRequest())
  const verify = await host.invokeTool('run_verification', {
    matrix: ['npm test', 'node --test'],
    labels: ['package', 'unit'],
  })
  assert.deepEqual(host.shellCalls.map(call => call.args.command), ['npm test', 'node --test'], 'a failed step does not skip later steps')
  assert.equal(verify.value.status, 'failed')
  assert.equal(verify.value.passed, false)
  assert.equal(verify.value.exitCode, 1)
  assert.deepEqual(verify.value.checks.map(check => [check.label, check.status, check.exitCode]), [
    ['package', 'failed', 1],
    ['unit', 'passed', 0],
  ])
  assert.match(verify.value.output, /lint failed/)
  assert.match(verify.value.output, /tests passed/)
  await host.invokeTool('review_agent', reviewRequest())
  const merge = await host.invokeTool('merge_change', { changeId: 'impl-1' })
  assert.equal(merge.denied?.info?.code, 'MERGE_VERIFICATION_FAILED', 'a failed matrix must not authorize a merge')
  assert.equal(host.approvalRequests.length, 0, 'the human must not be asked when verification failed')
})

test('run_verification matrix input validation rejects malformed combinations before running any shell', { skip: gitSkip }, async (t) => {
  const { host } = startService(t, { onMember: editHelper })
  const invalidCases = [
    { command: 'node --test', matrix: ['node --test'] },
    { labels: ['lint'], command: 'node --test' },
    { matrix: [] },
    { matrix: ['node --test', 'node --test'], labels: ['same', 'same'] },
    { matrix: ['node --test'], labels: ['a', 'b'] },
    { matrix: ['node --test'], labels: [''] },
    { matrix: Array.from({ length: 9 }, () => 'node --test') },
  ]
  for (const args of invalidCases) {
    await assert.rejects(
      host.invokeTool('run_verification', args),
      error => error.code === 'TEAM_INPUT_INVALID',
      `expected invalid matrix rejection for ${JSON.stringify(args)}`,
    )
  }
  assert.equal(host.shellCalls.length, 0)
})

test('requiredReviewPasses=2 requires two distinct passing reviewers before merge authorization', { skip: gitSkip }, async (t) => {
  const { host, service } = startService(t, { onMember: editHelper, config: { requiredReviewPasses: 2 } })
  await host.invokeTool('dispatch_task', dispatchRequest())
  await host.invokeTool('run_verification', { command: 'node --test' })
  const first = await host.invokeTool('review_agent', reviewRequest())
  assert.equal(first.value.verdict, 'pass')
  const denied = await host.invokeTool('merge_change', { changeId: 'impl-1' })
  assert.equal(denied.denied?.info?.code, 'MERGE_REVIEW_QUORUM')
  assert.equal(host.approvalRequests.length, 0, 'the human is not asked before the review quorum is met')
  assert.match(denied.denied.reason, /requires 2 distinct passing independent reviews/)

  const second = await host.invokeTool('review_agent', reviewRequest({ taskId: 'review-2' }))
  assert.equal(second.value.verdict, 'pass')
  const merge = await host.invokeTool('merge_change', { changeId: 'impl-1' })
  assert.equal(merge.denied, undefined)
  assert.equal(merge.value.reviewId, second.value.reviewId)
  assert.equal(merge.value.humanApproval.approved, true)
  const inspection = service.inspectMergeEvidence(host.root, {
    currentCallId: 'inspect-quorum',
    currentArgs: { changeId: 'impl-1' },
  })
  assert.equal(inspection.allowed, true)
  assert.equal(inspection.evidence.reviewQuorum.required, 2)
  assert.equal(inspection.evidence.reviewQuorum.received, 2)
  assert.equal(new Set(inspection.evidence.reviewQuorum.reviewerChildIds).size, 2, 'the two reviews must come from distinct reviewer children')
  assert.deepEqual(inspection.evidence.reviewQuorum.reviewIds.sort(), [first.value.reviewId, second.value.reviewId].sort())
})

test('a second live Service for the same root fails closed with TEAM_STATE_LOCKED until the first releases its lease', { skip: gitSkip }, async (t) => {
  const { host, root } = startService(t, { onMember: editHelper })
  await host.invokeTool('dispatch_task', dispatchRequest())
  const { host: host2, service: service2 } = startService(t, {
    workspace: host.workspace,
    stateDir: host.stateDir,
    events: host.events,
    onMember: async ({ writeFile }) => {
      writeFile('src/second.js', 'export const second = true\n')
      return { status: 'completed', summary: 'SECOND_SERVICE', changed_files: ['src/second.js'], notes: 'SECOND_SERVICE_NOTES' }
    },
  })
  await assert.rejects(
    host2.invokeTool('dispatch_task', dispatchRequest({ taskId: 'impl-2' })),
    error => error.code === 'TEAM_STATE_LOCKED' && /locked by another live plugin instance/.test(error.message),
    'a second live Service must not write the same root state concurrently',
  )
  assert.equal(service2.ledger.getTask(root.id, 'impl-2'), undefined)
  assert.equal(host.visibleByAgent.size, 1, 'the locked dispatch creates no child')
  host.dispose()
  const second = await host2.invokeTool('dispatch_task', dispatchRequest({ taskId: 'impl-2' }))
  assert.equal(second.value.taskId, 'impl-2')
  assert.equal(service2.ledger.getTask(root.id, 'impl-1')?.taskId, 'impl-1', 'state is recovered after the old lease is released')
  assert.deepEqual(service2.ledger.listTasks(root.id).map(task => task.taskId), ['impl-1', 'impl-2'])
  assert.equal(fs.existsSync(path.join(host2.workspace, 'src', 'second.js')), true)
})

test('read-only team_status does not acquire a root lease or create lock files', { skip: gitSkip }, async (t) => {
  const { host, service } = startService(t, { onMember: editHelper })
  const status = await host.invokeTool('team_status', {})
  assert.equal(status.value.status.usage.members, 0)
  assert.equal(service.rootLeases.size, 0, 'status must not take the writer lease')
  assert.equal(fs.existsSync(path.join(host.stateDir, 'locks')), false, 'status must not create a locks directory')
  // The first mutating/evidence operation still acquires the lease.
  await host.invokeTool('dispatch_task', dispatchRequest())
  assert.equal(service.rootLeases.size, 1)
})

test('reviewerPresets pool rotates distinct reviewer presets to satisfy review quorum', { skip: gitSkip }, async (t) => {
  const { host, service } = startService(t, {
    onMember: editHelper,
    config: {
      requiredReviewPasses: 2,
      reviewerPresets: ['team-reviewer', 'team-reviewer-alt'],
    },
  })
  await host.invokeTool('dispatch_task', dispatchRequest())
  await host.invokeTool('run_verification', { command: 'node --test' })
  const first = await host.invokeTool('review_agent', reviewRequest())
  assert.equal(first.value.verdict, 'pass')
  assert.equal(first.value.reviewerPreset, 'team-reviewer')
  const denied = await host.invokeTool('merge_change', { changeId: 'impl-1' })
  assert.equal(denied.denied?.info?.code, 'MERGE_REVIEW_QUORUM')
  assert.match(denied.denied.reason, /at least 2 distinct reviewer presets/)
  assert.equal(host.approvalRequests.length, 0)

  const second = await host.invokeTool('review_agent', reviewRequest({ taskId: 'review-2' }))
  assert.equal(second.value.verdict, 'pass')
  assert.equal(second.value.reviewerPreset, 'team-reviewer-alt', 'the next review rotates to the unused preset')
  const merge = await host.invokeTool('merge_change', { changeId: 'impl-1' })
  assert.equal(merge.denied, undefined)
  assert.equal(merge.value.humanApproval.approved, true)
  const inspection = service.inspectMergeEvidence(host.root, {
    currentCallId: 'inspect-reviewer-pool',
    currentArgs: { changeId: 'impl-1' },
  })
  assert.equal(inspection.allowed, true)
  assert.equal(inspection.evidence.reviewQuorum.requiredPresets, 2)
  assert.equal(inspection.evidence.reviewQuorum.receivedPresets, 2)
  assert.deepEqual(inspection.evidence.reviewQuorum.reviewerPresets.sort(), ['team-reviewer', 'team-reviewer-alt'])
})

test('reviewerModels routes each reviewer preset to its configured model and requires distinct routes in quorum', { skip: gitSkip }, async (t) => {
  const reviewerActivations = []
  const { host, service } = startService(t, {
    onMember: editHelper,
    onReviewer: async (action) => {
      reviewerActivations.push({
        preset: action.options.agentPreset,
        agentOptions: action.options.agentOptions,
      })
      action.emitChildCall('read', { file_path: 'src/helper.js' })
      return { verdict: 'pass', summary: 'Reviewed with routed model.', findings: [] }
    },
    config: {
      requiredReviewPasses: 2,
      reviewerPresets: ['team-reviewer', 'team-reviewer-alt'],
      reviewerModels: ['deepseek-official/deepseek-v4-flash', 'deepseek-official/deepseek-v4-pro'],
    },
  })
  await host.invokeTool('dispatch_task', dispatchRequest())
  await host.invokeTool('run_verification', { command: 'node --test' })
  const first = await host.invokeTool('review_agent', reviewRequest())
  assert.equal(first.value.reviewerPreset, 'team-reviewer')
  assert.equal(first.value.reviewerProvider, 'deepseek-official')
  assert.equal(first.value.reviewerModel, 'deepseek-v4-flash')
  assert.deepEqual(reviewerActivations[0], {
    preset: 'team-reviewer',
    agentOptions: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
  })
  const denied = await host.invokeTool('merge_change', { changeId: 'impl-1' })
  assert.equal(denied.denied?.info?.code, 'MERGE_REVIEW_QUORUM')
  assert.match(denied.denied.reason, /distinct reviewer model routes/)
  assert.equal(host.approvalRequests.length, 0)

  const second = await host.invokeTool('review_agent', reviewRequest({ taskId: 'review-2' }))
  assert.equal(second.value.reviewerPreset, 'team-reviewer-alt')
  assert.equal(second.value.reviewerModel, 'deepseek-v4-pro')
  assert.deepEqual(reviewerActivations[1], {
    preset: 'team-reviewer-alt',
    agentOptions: { provider: 'deepseek-official', model: 'deepseek-v4-pro' },
  })
  const merge = await host.invokeTool('merge_change', { changeId: 'impl-1' })
  assert.equal(merge.denied, undefined)
  const inspection = service.inspectMergeEvidence(host.root, {
    currentCallId: 'inspect-reviewer-models',
    currentArgs: { changeId: 'impl-1' },
  })
  assert.equal(inspection.allowed, true)
  assert.equal(inspection.evidence.reviewQuorum.requiredRoutes, 2)
  assert.equal(inspection.evidence.reviewQuorum.receivedRoutes, 2)
  assert.deepEqual(inspection.evidence.reviewQuorum.reviewerRoutes.sort(), [
    'deepseek-official/deepseek-v4-flash',
    'deepseek-official/deepseek-v4-pro',
  ])
})

test('reviewer runtime send_message calls are allowed and excluded from read-only audit tools', { skip: gitSkip }, async (t) => {
  const { host } = startService(t, {
    onMember: editHelper,
    onReviewer: async ({ emitChildCall }) => {
      emitChildCall('read', { file_path: 'src/helper.js' })
      emitChildCall('send_message', { message: 'Review status: pass' })
      return { verdict: 'pass', summary: 'Allowed communication tool.', findings: [] }
    },
  })
  await host.invokeTool('dispatch_task', dispatchRequest())
  await host.invokeTool('run_verification', { command: 'node --test' })
  const review = await host.invokeTool('review_agent', reviewRequest())
  assert.equal(review.value.verdict, 'pass')
  assert.equal(review.value.readOnlyAudit, true)
  assert.deepEqual(review.value.reviewerTools, ['read'], 'send_message is not counted as a workspace inspection tool')
  const merge = await host.invokeTool('merge_change', { changeId: 'impl-1' })
  assert.equal(merge.denied, undefined)
})

test('maxMemberSteps aborts a member that exceeds the step budget and records no task', { skip: gitSkip }, async (t) => {
  const { host, service, root } = startService(t, {
    config: { maxMemberSteps: 2 },
    onMember: async ({ writeFile, emitChildUsage }) => {
      writeFile('src/helper.js', 'export function helper() { return "over steps" }\n')
      emitChildUsage(10)
      emitChildUsage(10)
      emitChildUsage(10)
      return { status: 'completed', summary: 'OVER_STEPS', changed_files: ['src/helper.js'], notes: 'OVER_STEPS_NOTES' }
    },
  })
  await assert.rejects(
    host.invokeTool('dispatch_task', dispatchRequest({ isolation: 'worktree', writeScopes: ['src/**'] })),
    error => error.code === 'TEAM_MEMBER_STEPS_EXCEEDED'
      && /maxMemberSteps \(2\)/.test(error.message)
      && error.details?.steps === 3
      && error.details?.maxMemberSteps === 2,
  )
  assert.equal(service.ledger.getTask(root.id, 'impl-1'), undefined)
  assert.equal(service.members.size, 0)
  assert.equal(fs.existsSync(path.join(host.workspace, 'src', 'helper.js')), false, 'worktree changes are discarded')
  assert.ok(readRootState(host.stateDir, root.id).ledger.tokensSpent >= 30, 'observed step usage remains charged')
})

test('team_cancel aborts an active worktree member without touching main or recording a task', { skip: gitSkip }, async (t) => {
  let release
  let cancelled = false
  const gate = new Promise(resolve => { release = resolve })
  const { host, service, root } = startService(t, {
    onMember: async (action) => {
      await gate
      if (cancelled) {
        return { status: 'completed', summary: 'CANCELLED_MEMBER', changed_files: [], notes: 'CANCELLED_MEMBER_NOTES' }
      }
      action.writeFile('src/helper.js', 'export function helper() { return "late edit" }\n')
      return { status: 'completed', summary: 'LATE_MEMBER', changed_files: ['src/helper.js'], notes: 'LATE_MEMBER_NOTES' }
    },
  })
  const pending = host.invokeTool('dispatch_task', dispatchRequest({ isolation: 'worktree', writeScopes: ['src/**'] }))
  for (let attempt = 0; attempt < 400 && service.members.size < 1; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.equal(service.members.size, 1)
  const member = [...service.members.values()][0]
  const memberCwd = member.workspaceRoot
  const cancel = await host.invokeTool('team_cancel', { taskId: 'impl-1', reason: 'test cancellation' })
  assert.deepEqual(cancel.value, { cancelled: true, taskId: 'impl-1', childId: member.childId, role: 'implementer' })
  cancelled = true
  release()
  await assert.rejects(
    pending,
    error => error.code === 'TEAM_MEMBER_CANCELLED' && /cancelled by the Team Lead/.test(error.message) && /test cancellation/.test(error.message),
  )
  assert.equal(service.ledger.getTask(root.id, 'impl-1'), undefined)
  assert.equal(service.members.size, 0)
  assert.equal(fs.existsSync(path.join(host.workspace, 'src', 'helper.js')), false)
  assert.equal(fs.existsSync(memberCwd), false)
  await assert.rejects(
    host.invokeTool('team_cancel', { taskId: 'no-such-task' }),
    error => error.code === 'TEAM_MEMBER_NOT_FOUND',
  )
})

test('team_export writes a hash-bound root state bundle without invalidating evidence', { skip: gitSkip }, async (t) => {
  const { host, service } = startService(t, { onMember: editHelper })
  const dispatch = await host.invokeTool('dispatch_task', dispatchRequest())
  const artifact = dispatch.value.artifact
  assert.ok(artifact?.path?.includes(`${path.sep}artifacts${path.sep}`))
  assert.equal(fs.existsSync(artifact.path), true)
  const artifactText = fs.readFileSync(artifact.path, 'utf8')
  assert.equal(artifact.sha256, sha256Hex(artifactText))
  assert.equal(artifact.bytes, Buffer.byteLength(artifactText, 'utf8'))
  const artifactPayload = JSON.parse(artifactText)
  assert.equal(artifactPayload.kind, 'software-team-task-artifact')
  assert.equal(artifactPayload.record.taskId, 'impl-1')
  assert.equal(service.ledger.getTask(host.root.id, 'impl-1').artifact.sha256, artifact.sha256)
  await host.invokeTool('run_verification', { command: 'node --test' })
  await host.invokeTool('review_agent', reviewRequest())
  const exported = await host.invokeTool('team_export', {})
  const value = exported.value
  assert.equal(value.rootId, host.root.id)
  assert.equal(fs.existsSync(value.path), true)
  assert.equal(path.basename(path.dirname(value.path)), 'exports')
  const text = fs.readFileSync(value.path, 'utf8')
  assert.equal(value.sha256, sha256Hex(text))
  assert.equal(value.bytes, Buffer.byteLength(text, 'utf8'))
  const bundle = JSON.parse(text)
  assert.equal(bundle.kind, 'software-team-root-export')
  assert.equal(bundle.schemaVersion, 1)
  assert.equal(bundle.rootId, host.root.id)
  assert.equal(bundle.status.mergeReadiness.allowed, true)
  assert.deepEqual(bundle.status.tasks.map(task => task.taskId), ['impl-1'])
  assert.equal(bundle.durableState.ledger.tasks[0].taskId, 'impl-1')
  assert.equal(bundle.durableState.baseTreeHash, service.baselines.get(host.root.id).baseTreeHash)
  assert.equal(bundle.durableError, undefined)

  // Exporting is read-only for evidence: the verified/reviewed tree still authorizes merge.
  const merge = await host.invokeTool('merge_change', { changeId: 'impl-1' })
  assert.equal(merge.denied, undefined)
  assert.equal(merge.value.humanApproval.approved, true)
})

test('OTLP export emits dispatch, verification, review, and merge spans without affecting orchestration', { skip: gitSkip }, async (t) => {
  const requests = []
  const server = http.createServer((request, response) => {
    const chunks = []
    request.on('data', chunk => chunks.push(chunk))
    request.on('end', () => {
      requests.push({ url: request.url, body: Buffer.concat(chunks).toString('utf8') })
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end('{}')
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const { port } = server.address()
  const { host, service } = startService(t, {
    onMember: editHelper,
    config: {
      otelEndpoint: `http://127.0.0.1:${port}`,
      otelServiceName: 'team-workflow-test',
      reviewerModels: ['deepseek-official/deepseek-v4-flash'],
    },
  })
  await host.invokeTool('dispatch_task', dispatchRequest())
  await host.invokeTool('run_verification', { command: 'node --test' })
  await host.invokeTool('review_agent', reviewRequest())
  const merge = await host.invokeTool('merge_change', { changeId: 'impl-1' })
  assert.equal(merge.denied, undefined)
  await service.otel.flush()
  assert.equal(service.otel.stats.failed, 0)
  const spans = requests.flatMap(request => {
    assert.equal(request.url, '/v1/traces')
    const body = JSON.parse(request.body)
    return body.resourceSpans[0].scopeSpans[0].spans
  })
  const names = spans.map(span => span.name)
  for (const expected of ['team.dispatch.accepted', 'team.verification', 'team.review.completed', 'team.merge.authorized', 'team.merge.human_approved']) {
    assert.ok(names.includes(expected), `missing OTel span ${expected}; got ${names.join(', ')}`)
  }
  const attributesOf = span => Object.fromEntries(span.attributes.map(item => [item.key, item.value]))
  const dispatchSpan = spans.find(span => span.name === 'team.dispatch.accepted')
  const dispatchAttrs = attributesOf(dispatchSpan)
  assert.equal(dispatchAttrs['team.task.id'].stringValue, 'impl-1')
  assert.equal(dispatchAttrs['team.role'].stringValue, 'implementer')
  assert.match(dispatchAttrs['team.artifact.sha256'].stringValue, /^[0-9a-f]{64}$/)
  const reviewSpan = spans.find(span => span.name === 'team.review.completed')
  const reviewAttrs = attributesOf(reviewSpan)
  assert.equal(reviewAttrs['team.review.reviewer_model'].stringValue, 'deepseek-v4-flash')
  assert.equal(reviewAttrs['team.review.verdict'].stringValue, 'pass')
  const approvedSpan = spans.find(span => span.name === 'team.merge.human_approved')
  assert.equal(attributesOf(approvedSpan)['team.merge.change_id'].stringValue, 'impl-1')
  assert.equal(spans.every(span => /^[0-9a-f]{32}$/.test(span.traceId)), true)
  assert.equal(new Set(spans.map(span => span.traceId)).size, 1, 'one trace per Service')
})

test('maxMemberRetries retries a timed-out worktree member on a fresh worktree attempt', { skip: gitSkip }, async (t) => {
  let attempts = 0
  const { host, service, root } = startService(t, {
    config: { maxMemberRetries: 1, memberTimeoutMs: 150 },
    onMember: async (action) => {
      attempts += 1
      if (attempts === 1) await new Promise(() => {})
      action.writeFile('src/helper.js', 'export function helper() { return "retry ok" }\n')
      return { status: 'completed', summary: 'RETRY_OK', changed_files: ['src/helper.js'], notes: 'RETRY_OK_NOTES' }
    },
  })
  const dispatch = await host.invokeTool('dispatch_task', dispatchRequest({ isolation: 'worktree', writeScopes: ['src/**'] }))
  assert.equal(attempts, 2)
  assert.equal(dispatch.value.taskId, 'impl-1')
  assert.equal(host.activationCwds.length, 2, 'the first child and the retry child are distinct activations')
  assert.equal(fs.existsSync(host.activationCwds[0].cwd), false, 'the timed-out worktree is cleaned up')
  assert.equal(fs.existsSync(host.activationCwds[1].cwd), false)
  assert.equal(fs.existsSync(path.join(host.workspace, 'src', 'helper.js')), true)
  assert.equal(service.ledger.getTask(root.id, 'impl-1')?.outcome, 'completed')
  assert.equal(readRootState(host.stateDir, root.id).ledger.tasks.length, 1)
})

test('maxMemberRetries does not retry non-retryable step-limit failures and attaches classification', { skip: gitSkip }, async (t) => {
  let attempts = 0
  const { host, service } = startService(t, {
    config: { maxMemberRetries: 2, maxMemberSteps: 1 },
    onMember: async ({ emitChildUsage }) => {
      attempts += 1
      emitChildUsage(10)
      emitChildUsage(10)
      return { status: 'completed', summary: 'NEVER', changed_files: [], notes: 'NEVER' }
    },
  })
  await assert.rejects(
    host.invokeTool('dispatch_task', dispatchRequest({ isolation: 'worktree', writeScopes: ['src/**'] })),
    error => error.code === 'TEAM_MEMBER_STEPS_EXCEEDED'
      && error.details?.retryClassification?.retryable === false
      && error.details?.retryClassification?.category === 'step-limit'
      && error.details?.retryClassification?.code === 'TEAM_MEMBER_STEPS_EXCEEDED',
  )
  assert.equal(attempts, 1, 'step-limit failures must not be retried')
  assert.equal(service.members.size, 0)
})

test('memberPermissionPreset is applied to every member child and fails closed when unavailable', { skip: gitSkip }, async (t) => {
  const { host } = startService(t, {
    onMember: editHelper,
    config: { memberPermissionPreset: 'team-member-sandbox' },
  })
  const dispatch = await host.invokeTool('dispatch_task', dispatchRequest())
  await host.invokeTool('run_verification', { command: 'node --test' })
  const review = await host.invokeTool('review_agent', reviewRequest())
  assert.equal(host.permissionAssignments.length, 2, 'implementer and reviewer children each receive the member permission preset')
  assert.deepEqual(host.permissionAssignments.map(item => item.preset), ['team-member-sandbox', 'team-member-sandbox'])
  assert.deepEqual(
    host.permissionAssignments.map(item => item.sessionId).sort(),
    [dispatch.value.childId, review.value.reviewerChildId].sort(),
  )

  const unavailable = startService(t, {
    onMember: editHelper,
    config: { memberPermissionPreset: 'team-member-sandbox' },
    withoutPermissionPresets: true,
  })
  await assert.rejects(
    unavailable.host.invokeTool('dispatch_task', dispatchRequest()),
    error => error.code === 'TEAM_PERMISSION_PRESET_UNAVAILABLE' && /permissionPresets service is unavailable/.test(error.message),
  )
  assert.equal(unavailable.host.visibleByAgent.size, 0, 'no child may start when the configured member sandbox preset cannot be enforced')
  assert.equal(unavailable.service.ledger.getTask(unavailable.root.id, 'impl-1'), undefined)
  assert.equal(unavailable.service.members.size, 0)
})
