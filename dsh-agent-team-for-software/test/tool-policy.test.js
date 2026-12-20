import test from 'node:test'
import assert from 'node:assert/strict'

import {
  blockedDelegationDecision,
  roleToolDecision,
} from '../lib/tool-policy.js'
import { REVIEWER_ALLOWED_TOOLS, STRUCTURED_OUTPUT_TOOL, TOOL_NAMES } from '../lib/protocol.js'

test('built-in member creation tools are denied and expose a DSH-compatible denial', () => {
  for (const name of ['subagent', 'subagent_fork', 'workflow']) {
    const decision = blockedDelegationDecision(name)
    assert.ok(decision)
    assert.equal(decision.kind, 'deny')
    assert.equal(typeof decision.reason, 'string')
    assert.equal(decision.info.name, 'TeamDelegationGuard')
    assert.equal(decision.info.code, 'TEAM_DELEGATION_BYPASS')
    assert.match(decision.reason, /dispatch_task/)
  }
  assert.equal(blockedDelegationDecision(TOOL_NAMES.dispatch), undefined)
  assert.equal(blockedDelegationDecision(TOOL_NAMES.review), undefined)
  assert.equal(blockedDelegationDecision('read'), undefined)
})

test('reviewer guard allows only read/glob/grep plus structured capture', () => {
  for (const name of [...REVIEWER_ALLOWED_TOOLS, STRUCTURED_OUTPUT_TOOL]) {
    assert.equal(roleToolDecision(name, REVIEWER_ALLOWED_TOOLS, 'reviewer'), undefined)
  }
  for (const name of ['write', 'edit', 'apply_patch', 'pwsh', 'bash', TOOL_NAMES.review, TOOL_NAMES.merge, TOOL_NAMES.dispatch]) {
    const decision = roleToolDecision(name, REVIEWER_ALLOWED_TOOLS, 'reviewer')
    assert.ok(decision)
    assert.equal(decision.kind, 'deny')
    assert.equal(decision.info.code, 'TEAM_ROLE_TOOL_DENIED')
    assert.match(decision.reason, /reviewer/)
  }
})

test('implementer/tester cannot review, merge, or delegate', () => {
  const allowed = ['read', 'glob', 'grep', 'write', 'edit', 'apply_patch', 'pwsh', 'bash']
  for (const name of [TOOL_NAMES.review, TOOL_NAMES.merge, TOOL_NAMES.dispatch, 'subagent', 'delegate', 'write_tests']) {
    assert.ok(roleToolDecision(name, allowed, 'implementer'))
  }
  assert.equal(roleToolDecision('write', allowed, 'implementer'), undefined)
  assert.equal(roleToolDecision(STRUCTURED_OUTPUT_TOOL, allowed, 'implementer'), undefined)
  assert.equal(roleToolDecision('send_message', REVIEWER_ALLOWED_TOOLS, 'reviewer'), undefined)
  assert.equal(roleToolDecision('send_message', allowed, 'implementer'), undefined)
})
