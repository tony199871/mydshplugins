import test from 'node:test'
import assert from 'node:assert/strict'

let captured
globalThis.window = {
  __ModuleLoader__: {
    load(entry) {
      captured = entry
    },
  },
}

await import('../client.js')

const reactStub = {
  createElement() {
    return null
  },
  useState(initial) {
    return [typeof initial === 'function' ? initial() : initial, () => {}]
  },
  useRef(initial) {
    return { current: initial }
  },
  useEffect() {},
}

const client = captured.factory((id) => {
  if (id === 'react') return reactStub
  throw new Error(`unexpected client require: ${id}`)
})

test('the browser module registers under the package name with the expected plugin contract', () => {
  assert.equal(captured.id, 'dsh-agent-team-for-software')
  assert.deepEqual(client.inject, ['slots', 'locale', 'uiSession', 'uiSession.sessionStatus'])
  assert.equal(typeof client.apply, 'function')
  assert.equal(typeof client.model.buildTeamView, 'function')
})

test('the client plugin registers bilingual copy and a session-scoped composer overlay', () => {
  const localeRegistrations = []
  const slotRegistrations = []
  const ctx = {
    effect(fn) {
      const dispose = fn()
      return () => {
        if (typeof dispose === 'function') dispose()
      }
    },
    locale: {
      register(namespace, dictionaries) {
        localeRegistrations.push({ namespace, dictionaries })
        return () => {}
      },
    },
    slots: {
      inject(name, register) {
        assert.equal(name, 'conversation.input.overlay')
        register()
        return () => {}
      },
      register(options, component) {
        slotRegistrations.push({ options, component })
        return () => {}
      },
    },
  }
  client.apply(ctx)

  assert.equal(localeRegistrations.length, 1)
  const { namespace, dictionaries } = localeRegistrations[0]
  assert.equal(namespace, 'team-monitor')
  assert.deepEqual(Object.keys(dictionaries.zh).sort(), Object.keys(dictionaries.en).sort())
  for (const [locale, dictionary] of Object.entries(dictionaries)) {
    for (const [key, value] of Object.entries(dictionary)) {
      assert.equal(typeof value, 'string', `${locale}.${key} must be a string`)
      assert.ok(value.length > 0, `${locale}.${key} must not be empty`)
    }
  }
  assert.equal(dictionaries.zh['status.inactive'], '未运行')
  assert.equal(dictionaries.en['status.inactive'], 'Inactive')

  assert.equal(slotRegistrations.length, 1)
  const { options, component } = slotRegistrations[0]
  assert.equal(options.name, 'conversation.input.overlay')
  assert.equal(options.id, 'team-monitor')
  assert.equal(options.locale, 'team-monitor')
  assert.equal(typeof component, 'function')
})

test('role labels and token/duration helpers are deterministic', () => {
  const { parseMemberLabel, totalTokens, formatCompactNumber, formatDuration, deriveAgentState } = client.model
  assert.deepEqual(parseMemberLabel('implementer:impl-1'), { role: 'implementer', task: 'impl-1' })
  assert.deepEqual(parseMemberLabel('tester:test-2'), { role: 'tester', task: 'test-2' })
  assert.deepEqual(parseMemberLabel('reviewer:review-1'), { role: 'reviewer', task: 'review-1' })
  assert.deepEqual(parseMemberLabel('legacy-task'), { role: undefined, task: 'legacy-task' })
  assert.deepEqual(parseMemberLabel('custom:task'), { role: undefined, task: 'custom:task' })
  assert.deepEqual(parseMemberLabel(undefined), { role: undefined, task: '' })

  assert.equal(totalTokens({ uncachedInputTokens: 100, outputTokens: 50, cacheReadTokens: 10, cacheWriteTokens: 5 }), 165)
  assert.equal(totalTokens({ outputTokens: 7 }), 7)
  assert.equal(totalTokens({}), undefined)
  assert.equal(totalTokens(null), undefined)

  assert.equal(formatCompactNumber(0), '0')
  assert.equal(formatCompactNumber(999), '999')
  assert.equal(formatCompactNumber(1_250), '1.3k')
  assert.equal(formatCompactNumber(2_400_000), '2.4M')
  assert.equal(formatDuration(0), '0s')
  assert.equal(formatDuration(12_400), '12s')
  assert.equal(formatDuration(125_000), '2m 5s')
  assert.equal(formatDuration(7_320_000), '2h 2m')

  assert.equal(deriveAgentState({ running: true, pending: true, external: false, completed: false }), 'running')
  assert.equal(deriveAgentState({ running: false, pending: true, external: false, completed: false }), 'waiting')
  assert.equal(deriveAgentState({ running: false, pending: false, external: false, completed: true }), 'done')
  assert.equal(deriveAgentState({ running: false, pending: false, external: true, completed: true }), 'external')
  assert.equal(deriveAgentState({ running: false, pending: false, external: false, completed: false }), 'idle')
})

test('team view derives Lead and all direct member states from existing Client data', () => {
  const now = 1_000_000
  const projectionsBySession = {
    root: {
      values: {
        subagentCatalog: [
          { id: 'child-impl', name: 'agent-1', label: 'implementer:impl-1', mode: 'continuable', createdAt: now - 5_000 },
          { id: 'child-review', name: 'agent-2', label: 'reviewer:review-1', mode: 'continuable', createdAt: now - 2_000 },
          { id: 'child-old', name: 'agent-3', label: 'legacy-task', mode: 'continuable', createdAt: now - 1_000 },
        ],
      },
    },
  }
  const summaries = {
    root: {
      displayTitle: 'Ship the feature',
      running: false,
      projectionValues: {
        tokenUsage: { uncachedInputTokens: 100, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
    },
    'child-impl': {
      running: false,
      projectionValues: {
        subagentTiming: { lastTurnCompleted: true, lastTurnEndedAt: now - 1_000, settledMs: 4_000 },
        tokenUsage: { uncachedInputTokens: 200, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
    },
    'child-review': {
      running: true,
      projectionValues: {
        subagentTiming: { active: { since: now - 1_500, through: now }, settledMs: 0 },
      },
    },
    'child-old': {
      running: false,
      projectionValues: {},
    },
  }
  const statuses = new Map([
    ['root', { running: false }],
    ['child-impl', { running: false }],
    ['child-review', { running: true }],
    ['child-old', { running: false, pendingInteraction: { key: 'approval-1', kind: 'approval', sessionId: 'child-old' } }],
  ])
  const view = client.model.buildTeamView({ sessionId: 'root', projectionsBySession, summaries, statuses, now })

  assert.equal(view.visible, true)
  assert.equal(view.total, 4)
  assert.equal(view.runningCount, 1)
  assert.equal(view.root.state, 'idle')
  assert.equal(view.root.title, 'Ship the feature')
  assert.equal(view.root.tokens, 140)

  assert.equal(view.members.length, 3)
  assert.deepEqual(
    {
      id: view.members[0].id,
      task: view.members[0].task,
      role: view.members[0].role,
      roleKey: view.members[0].roleKey,
      state: view.members[0].state,
      tokens: view.members[0].tokens,
      durationMs: view.members[0].durationMs,
      name: view.members[0].name,
    },
    {
      id: 'child-impl',
      task: 'impl-1',
      role: 'implementer',
      roleKey: 'role.implementer',
      state: 'done',
      tokens: 250,
      durationMs: undefined,
      name: 'agent-1',
    },
  )
  assert.equal(view.members[1].state, 'running')
  assert.equal(view.members[1].durationMs, 1_500)
  assert.equal(view.members[1].role, 'reviewer')
  assert.equal(view.members[2].state, 'waiting')
  assert.equal(view.members[2].role, undefined)
  assert.equal(view.members[2].roleKey, 'role.member')
  assert.equal(view.members[2].task, 'legacy-task')
})

test('team view handles root running, root waiting, hidden idle sessions, and external leaves', () => {
  const now = 50_000
  const running = client.model.buildTeamView({
    sessionId: 'root',
    projectionsBySession: {},
    summaries: { root: { displayTitle: 'Solo task', running: true } },
    statuses: new Map([['root', { running: true }]]),
    now,
  })
  assert.equal(running.visible, true)
  assert.equal(running.total, 1)
  assert.equal(running.runningCount, 1)
  assert.equal(running.root.state, 'running')
  assert.equal(running.members.length, 0)

  const idle = client.model.buildTeamView({
    sessionId: 'root',
    projectionsBySession: {},
    summaries: {},
    statuses: new Map(),
    now,
  })
  assert.equal(idle.visible, false)
  assert.equal(idle.root.state, 'idle')
  assert.equal(idle.runningCount, 0)

  const waiting = client.model.buildTeamView({
    sessionId: 'root',
    projectionsBySession: {},
    summaries: {},
    statuses: new Map([['root', { running: false, pendingInteraction: { key: 'q', kind: 'question', sessionId: 'root' } }]]),
    now,
  })
  assert.equal(waiting.visible, true)
  assert.equal(waiting.root.state, 'waiting')

  const external = client.model.buildTeamView({
    sessionId: 'root',
    projectionsBySession: {
      root: {
        values: {
          subagentCatalog: [
            { id: 'external-1', name: 'agent-9', label: 'external task', mode: 'external', createdAt: now },
          ],
        },
      },
    },
    summaries: { root: { running: false } },
    statuses: new Map(),
    now,
  })
  assert.equal(external.visible, true)
  assert.equal(external.members[0].state, 'external')
  assert.equal(external.members[0].task, 'external task')
  assert.equal(external.members[0].name, 'agent-9')
  assert.equal(external.runningCount, 0)
})
