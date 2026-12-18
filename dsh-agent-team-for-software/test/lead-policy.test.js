import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DELEGATION_MODES,
  DEFAULT_DELEGATION_MODE,
  LEAD_POLICIES,
  LEAD_POLICY,
  LEAD_POLICY_ALWAYS,
  LEAD_POLICY_AUTO,
  LEAD_POLICY_OFF,
  isDelegationMode,
  leadPolicyFor,
  leadPolicyText,
} from '../lib/lead-policy.js'

/** Workflow, tool-redirect, and limit instructions shared by both active policies. */
function assertWorkflowDirectives(text) {
  for (const pattern of [
    /The software-team workflow is enabled in this session/,
    /You are the Team Lead/,
    /1\. Dispatch `implementer` tasks with `dispatch_task`/,
    /2\. When independent test design or verification adds value, dispatch a `tester` task after its implementer task completes/,
    /3\. The Lead owns planning, integration, `run_verification`, `review_agent`, and final decisions/,
    /Use `run_verification` for the final test command, then `review_agent` for an independent read-only review of the latest completed task after the last code change/,
    /4\. Call `merge_change` only after fresh verification and an independent review both pass; it records authorization and does not run git/,
    /Evidence is bound to the real workspace tree/,
    /the blind reviewer receives the runtime diff and must read an existing changed file/,
    /any workspace change invalidates the evidence/,
    /Workspace tree evidence requires git/,
    /Built-in `subagent`, `subagent_fork`, and `workflow` member creation is denied/,
    /Do not call those tools, even if other prompt text suggests them/,
    /team_task_\*/,
    /do not substitute them for this workflow/,
    /create members with `dispatch_task` or `review_agent`/,
    /team_roles/,
    /Respect maxMembers, maxConcurrent, and tokenBudget/,
  ]) {
    assert.match(text, pattern)
  }
  const workflow = text.slice(text.indexOf('Workflow'))
  const positions = ['dispatch_task', 'tester', 'run_verification', 'review_agent', 'merge_change']
    .map(token => workflow.indexOf(token))
  assert.ok(positions.every(position => position >= 0), 'every workflow step must be present')
  assert.deepEqual([...positions].sort((a, b) => a - b), positions, 'workflow steps must be ordered')
}

test('always mode keeps the strong blanket delegation policy and workflow instructions', () => {
  assert.equal(LEAD_POLICIES.always, LEAD_POLICY_ALWAYS)
  assert.equal(LEAD_POLICY, LEAD_POLICY_ALWAYS)
  assert.match(LEAD_POLICY_ALWAYS, /For any request that changes repository code, delegate the implementation instead of doing all edits yourself/)
  assert.match(LEAD_POLICY_ALWAYS, /everything else that implements, tests, or reviews code belongs with the team/)
  assert.doesNotMatch(LEAD_POLICY_ALWAYS, /explicitly asks you to work directly/i)
  assertWorkflowDirectives(LEAD_POLICY_ALWAYS)
})

test('auto mode defaults substantial repository code changes to the team', () => {
  assert.equal(LEAD_POLICIES.auto, LEAD_POLICY_AUTO)
  assert.match(LEAD_POLICY_AUTO, /delegation mode "auto"/)
  assert.match(LEAD_POLICY_AUTO, /substantial or non-trivial repository code changes, default to using the team/i)
  assert.match(LEAD_POLICY_AUTO, /at least one `implementer` task/)
  assert.match(LEAD_POLICY_AUTO, /`tester` task or an independent review when risk, scope, or the need for verification warrants it/)
  assert.notEqual(LEAD_POLICY_AUTO, LEAD_POLICY_ALWAYS)
})

test('auto mode explicitly allows direct work for small, tightly coupled, unclear-context, or read-only tasks', () => {
  assert.match(LEAD_POLICY_AUTO, /Work directly as a single agent/)
  assert.match(LEAD_POLICY_AUTO, /small, tightly coupled, or read-only/)
  assert.match(LEAD_POLICY_AUTO, /context is still unclear/)
  assert.match(LEAD_POLICY_AUTO, /If you are unsure whether a task is small enough to justify doing it alone, delegate it/)
})

test('auto mode honors an explicit user request to work directly or single-agent', () => {
  assert.match(LEAD_POLICY_AUTO, /If the user explicitly asks you to work directly or as a single agent, honor that request/)
  assert.match(LEAD_POLICY_AUTO, /Honoring a direct-work request changes who edits, not those guards/)
  assert.match(LEAD_POLICY_AUTO, /guards do not depend on this mode/i)
})

test('auto mode prefers spawn for isolated tasks and fork only for a real need for parent turns', () => {
  assert.match(LEAD_POLICY_AUTO, /default `spawn` context for isolated tasks/)
  assert.match(LEAD_POLICY_AUTO, /Use `fork` only when the task truly needs the parent's completed turns/)
  assert.match(LEAD_POLICY_AUTO, /needsParentContext: true/)
})

test('auto mode scales the team to task complexity and avoids micromanagement', () => {
  assert.match(LEAD_POLICY_AUTO, /Scale the team to the task's complexity/)
  assert.match(LEAD_POLICY_AUTO, /a focused change usually needs one implementer/)
  assert.match(LEAD_POLICY_AUTO, /avoid heavy managerial micromanagement/)
})

test('auto mode keeps the supported workflow, built-in tool denial, and team_task_* redirection', () => {
  assertWorkflowDirectives(LEAD_POLICY_AUTO)
})

test('off mode returns empty policy text and the mode metadata covers exactly auto, always, and off', () => {
  assert.equal(LEAD_POLICY_OFF, '')
  assert.equal(LEAD_POLICIES.off, '')
  assert.equal(leadPolicyText('off'), '')
  assert.deepEqual([...DELEGATION_MODES], ['auto', 'always', 'off'])
  assert.equal(DEFAULT_DELEGATION_MODE, 'auto')
  for (const mode of DELEGATION_MODES) assert.equal(isDelegationMode(mode), true)
  for (const value of ['', 'AUTO', 'never', null, undefined, 1]) assert.equal(isDelegationMode(value), false)
  assert.equal(leadPolicyText(), LEAD_POLICY_AUTO)
  assert.equal(leadPolicyText('auto'), LEAD_POLICY_AUTO)
  assert.equal(leadPolicyText('always'), LEAD_POLICY_ALWAYS)
  assert.equal(leadPolicyText('sometimes'), LEAD_POLICY_AUTO, 'unknown modes fall back to the default auto policy')
})

test('Lead policy text is attached only to the root Agent in every mode', () => {
  const root = { id: 'root' }
  const child = { id: 'child' }
  const subagents = {
    rootOf(agent) {
      return agent === child ? root : agent
    },
  }
  for (const [mode, expected] of [['auto', LEAD_POLICY_AUTO], ['always', LEAD_POLICY_ALWAYS], ['off', '']]) {
    assert.equal(leadPolicyFor(root, subagents, mode), expected, `root in ${mode} mode`)
    assert.equal(leadPolicyFor(child, subagents, mode), '', `child in ${mode} mode`)
    assert.equal(leadPolicyFor(undefined, subagents, mode), '')
    assert.equal(leadPolicyFor(null, subagents, mode), '')
    assert.equal(leadPolicyFor(root, undefined, mode), '')
    assert.equal(leadPolicyFor(root, null, mode), '')
    assert.equal(leadPolicyFor(root, {}, mode), '')
    assert.equal(leadPolicyFor(root, { rootOf() { throw new Error('no root') } }, mode), '')
  }
})

test('leadPolicyFor defaults to auto and honors an explicit mode for the root only', () => {
  const root = { id: 'root' }
  const child = { id: 'child' }
  const subagents = {
    rootOf(agent) {
      return agent === child ? root : agent
    },
  }
  assert.equal(leadPolicyFor(root, subagents), LEAD_POLICY_AUTO)
  assert.equal(leadPolicyFor(root, subagents, undefined), LEAD_POLICY_AUTO)
  assert.equal(leadPolicyFor(root, subagents, 'auto'), LEAD_POLICY_AUTO)
  assert.equal(leadPolicyFor(root, subagents, 'always'), LEAD_POLICY_ALWAYS)
  assert.equal(leadPolicyFor(root, subagents, 'off'), '')
  assert.equal(leadPolicyFor(root, subagents, 'unknown'), LEAD_POLICY_AUTO)
  assert.equal(leadPolicyFor(child, subagents, 'always'), '')
})
