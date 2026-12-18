import test from 'node:test'
import assert from 'node:assert/strict'

import { TeamLedger } from '../lib/ledger.js'

const limits = { maxMembers: 2, maxConcurrent: 1, tokenBudget: 10_000 }

test('maxMembers rejects the maxMembers + 1 member at reserve entry', () => {
  const ledger = new TeamLedger()
  const first = ledger.reserve({ rootId: 'root', memberId: 'm1', estimatedTokens: 100, kind: 'implementer', ...limits, maxConcurrent: 2 })
  const second = ledger.reserve({ rootId: 'root', memberId: 'm2', estimatedTokens: 100, kind: 'tester', ...limits, maxConcurrent: 2 })
  assert.equal(ledger.snapshot('root').members, 2)
  assert.throws(
    () => ledger.reserve({ rootId: 'root', memberId: 'm3', estimatedTokens: 100, kind: 'reviewer', ...limits, maxConcurrent: 2 }),
    error => error.code === 'TEAM_MAX_MEMBERS'
      && error.details.members === 2
      && error.details.maxMembers === 2
      && /maxMembers\+1|Member limit reached/.test(error.message),
  )
  ledger.finishReservation(first, { established: true })
  ledger.finishReservation(second, { established: true })
  assert.equal(ledger.snapshot('root').members, 2)
  assert.throws(
    () => ledger.reserve({ rootId: 'root', memberId: 'm4', estimatedTokens: 100, kind: 'implementer', ...limits, maxConcurrent: 2 }),
    error => error.code === 'TEAM_MAX_MEMBERS',
  )
})

test('maxConcurrent rejects a second active member and releases on settle', () => {
  const ledger = new TeamLedger()
  const first = ledger.reserve({ rootId: 'root', memberId: 'm1', estimatedTokens: 100, kind: 'implementer', maxMembers: 5, maxConcurrent: 1, tokenBudget: 10_000 })
  assert.throws(
    () => ledger.reserve({ rootId: 'root', memberId: 'm2', estimatedTokens: 100, kind: 'tester', maxMembers: 5, maxConcurrent: 1, tokenBudget: 10_000 }),
    error => error.code === 'TEAM_MAX_CONCURRENT' && error.details.active === 1,
  )
  ledger.finishReservation(first, { established: true })
  const second = ledger.reserve({ rootId: 'root', memberId: 'm2', estimatedTokens: 100, kind: 'tester', maxMembers: 5, maxConcurrent: 1, tokenBudget: 10_000 })
  ledger.finishReservation(second, { established: true })
  assert.equal(ledger.snapshot('root').active, 0)
})

test('tokenBudget counts spent tokens and in-flight holds, and rejects over-budget dispatch', () => {
  const ledger = new TeamLedger()
  const first = ledger.reserve({ rootId: 'root', memberId: 'm1', estimatedTokens: 600, kind: 'implementer', maxMembers: 5, maxConcurrent: 5, tokenBudget: 1_000 })
  assert.equal(ledger.committedTokens('root'), 600)
  assert.throws(
    () => ledger.reserve({ rootId: 'root', memberId: 'm2', estimatedTokens: 401, kind: 'tester', maxMembers: 5, maxConcurrent: 5, tokenBudget: 1_000 }),
    error => error.code === 'TEAM_TOKEN_BUDGET' && error.details.committed === 600,
  )
  ledger.chargeTokens('root', 'm1', 450)
  ledger.finishReservation(first, { established: true })
  assert.equal(ledger.snapshot('root').tokensSpent, 450)
  assert.equal(ledger.committedTokens('root'), 450)
  assert.throws(
    () => ledger.reserve({ rootId: 'root', memberId: 'm2', estimatedTokens: 551, kind: 'tester', maxMembers: 5, maxConcurrent: 5, tokenBudget: 1_000 }),
    error => error.code === 'TEAM_TOKEN_BUDGET',
  )
  const second = ledger.reserve({ rootId: 'root', memberId: 'm2', estimatedTokens: 550, kind: 'tester', maxMembers: 5, maxConcurrent: 5, tokenBudget: 1_000 })
  ledger.finishReservation(second, { established: true })
  assert.equal(ledger.snapshot('root').tokensSpent, 1_000)
})

test('a child that never became established releases member and active slots', () => {
  const ledger = new TeamLedger()
  const reservation = ledger.reserve({ rootId: 'root', memberId: 'm1', estimatedTokens: 500, kind: 'implementer', maxMembers: 1, maxConcurrent: 1, tokenBudget: 1_000 })
  ledger.chargeTokens('root', 'm1', 30)
  ledger.finishReservation(reservation, { established: false })
  const snapshot = ledger.snapshot('root')
  assert.deepEqual(snapshot, { members: 0, active: 0, tokensSpent: 30, reservedTokens: 0, tasks: 0 })
  const retry = ledger.reserve({ rootId: 'root', memberId: 'm2', estimatedTokens: 500, kind: 'implementer', maxMembers: 1, maxConcurrent: 1, tokenBudget: 1_000 })
  ledger.finishReservation(retry, { established: true })
})

test('established members with no observed usage are charged their preflight estimate', () => {
  const ledger = new TeamLedger()
  const reservation = ledger.reserve({ rootId: 'root', memberId: 'm1', estimatedTokens: 700, kind: 'reviewer', maxMembers: 2, maxConcurrent: 2, tokenBudget: 1_000 })
  ledger.finishReservation(reservation, { established: true })
  assert.equal(ledger.snapshot('root').tokensSpent, 700)
  const next = ledger.reserve({ rootId: 'root', memberId: 'm2', estimatedTokens: 300, kind: 'implementer', maxMembers: 2, maxConcurrent: 2, tokenBudget: 1_000 })
  ledger.finishReservation(next, { established: true })
  assert.equal(ledger.snapshot('root').tokensSpent, 1_000)
})

test('task records are unique, lookupable, and ordered by completion', () => {
  const ledger = new TeamLedger()
  ledger.recordTask('root', { taskId: 'impl-1', role: 'implementer', outcome: 'completed', taskStatus: 'completed' })
  ledger.recordTask('root', { taskId: 'test-1', role: 'tester', outcome: 'passed', taskStatus: 'completed' })
  assert.equal(ledger.getTask('root', 'impl-1').role, 'implementer')
  assert.equal(ledger.latestTask('root').taskId, 'test-1')
  assert.throws(
    () => ledger.recordTask('root', { taskId: 'impl-1', role: 'implementer', outcome: 'completed', taskStatus: 'completed' }),
    error => error.code === 'TEAM_TASK_DUPLICATE',
  )
  assert.equal(ledger.listTasks('root').length, 2)
  assert.equal(ledger.getTask('other-root', 'impl-1'), undefined)
})
