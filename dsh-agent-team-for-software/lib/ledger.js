/** In-memory cost, concurrency, membership, and task ledger per Team Lead Session. */

import { TeamError } from './errors.js'

/** @typedef {{
 *   rootId: string,
 *   members: number,
 *   active: number,
 *   tokensSpent: number,
 *   reservations: Map<string, { estimatedTokens: number, kind: string }>,
 *   chargedByMember: Map<string, number>,
 *   tasks: Map<string, Record<string, any>>,
 *   taskOrder: string[],
 * }} RootState */

/** @param {unknown} value @param {string} name */
function positiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TeamError(`${name} must be a positive safe integer`, 'TEAM_CONFIG_INVALID', { [name]: value })
  }
  return /** @type {number} */ (value)
}

export class TeamLedger {
  constructor() {
    /** @type {Map<string, RootState>} */
    this.roots = new Map()
  }

  /** @param {string} rootId @returns {RootState} */
  stateOf(rootId) {
    let state = this.roots.get(rootId)
    if (state === undefined) {
      state = {
        rootId,
        members: 0,
        active: 0,
        tokensSpent: 0,
        reservations: new Map(),
        chargedByMember: new Map(),
        tasks: new Map(),
        taskOrder: [],
      }
      this.roots.set(rootId, state)
    }
    return state
  }

  /** Tokens already consumed plus conservative holds for running members. @param {string} rootId */
  committedTokens(rootId) {
    const state = this.stateOf(rootId)
    let reserved = 0
    for (const reservation of state.reservations.values()) reserved += reservation.estimatedTokens
    return state.tokensSpent + reserved
  }

  /**
   * Atomically reserve one member slot, one active slot, and one token hold.
   * This is called synchronously at the dispatch entry before any await, so
   * concurrent calls cannot oversubscribe the configured limits.
   * @param {object} request
   * @param {string} request.rootId
   * @param {string} request.memberId
   * @param {number} request.estimatedTokens
   * @param {string} request.kind
   * @param {number} request.maxMembers
   * @param {number} request.maxConcurrent
   * @param {number} request.tokenBudget
   */
  reserve({ rootId, memberId, estimatedTokens, kind, maxMembers, maxConcurrent, tokenBudget }) {
    if (!Number.isSafeInteger(estimatedTokens) || estimatedTokens < 0) {
      throw new TeamError('estimatedTokens must be a non-negative safe integer', 'TEAM_INTERNAL_INVALID')
    }
    positiveInteger(maxMembers, 'maxMembers')
    positiveInteger(maxConcurrent, 'maxConcurrent')
    positiveInteger(tokenBudget, 'tokenBudget')
    const state = this.stateOf(rootId)
    if (state.members >= maxMembers) {
      throw new TeamError(
        `Member limit reached: ${state.members} of ${maxMembers} members already created for this Team Lead. Increase maxMembers or finish without creating another member.`,
        'TEAM_MAX_MEMBERS',
        { rootId, members: state.members, maxMembers },
      )
    }
    if (state.active >= maxConcurrent) {
      throw new TeamError(
        `Concurrency limit reached: ${state.active} of ${maxConcurrent} members are active. Wait for a member to finish before dispatching another.`,
        'TEAM_MAX_CONCURRENT',
        { rootId, active: state.active, maxConcurrent },
      )
    }
    const committed = this.committedTokens(rootId)
    if (committed + estimatedTokens > tokenBudget) {
      throw new TeamError(
        `Token budget exceeded: ${committed} tokens are already spent or reserved and this member is estimated at ${estimatedTokens}; tokenBudget is ${tokenBudget}.`,
        'TEAM_TOKEN_BUDGET',
        { rootId, committed, estimatedTokens, tokenBudget },
      )
    }
    state.members += 1
    state.active += 1
    state.reservations.set(memberId, { estimatedTokens, kind })
    return { rootId, memberId, estimatedTokens, kind }
  }

  /**
   * Release a reservation after the member settles. A member that never
   * became a child releases its membership slot; a member that ran without
   * observable usage events is charged its preflight estimate as a fallback.
   * @param {{ rootId: string, memberId: string }} reservation
   * @param {{ established: boolean }} [options]
   */
  finishReservation(reservation, { established = false } = {}) {
    const state = this.stateOf(reservation.rootId)
    const held = state.reservations.get(reservation.memberId)
    if (held === undefined) return this.snapshot(reservation.rootId)
    state.reservations.delete(reservation.memberId)
    state.active = Math.max(0, state.active - 1)
    if (!established) {
      state.members = Math.max(0, state.members - 1)
    } else if ((state.chargedByMember.get(reservation.memberId) ?? 0) === 0) {
      state.tokensSpent += held.estimatedTokens
      state.chargedByMember.set(reservation.memberId, held.estimatedTokens)
    }
    return this.snapshot(reservation.rootId)
  }

  /**
   * Add observed child token usage to the root's spent total.
   * @param {string} rootId
   * @param {string} memberId
   * @param {number} tokens
   */
  chargeTokens(rootId, memberId, tokens) {
    if (!Number.isFinite(tokens) || tokens <= 0) return
    const state = this.stateOf(rootId)
    state.tokensSpent += tokens
    state.chargedByMember.set(memberId, (state.chargedByMember.get(memberId) ?? 0) + tokens)
  }

  /**
   * @param {string} rootId
   * @param {Record<string, any>} record
   */
  recordTask(rootId, record) {
    const state = this.stateOf(rootId)
    if (state.tasks.has(record.taskId)) {
      throw new TeamError(
        `Task id "${record.taskId}" already exists for this Team Lead`,
        'TEAM_TASK_DUPLICATE',
        { rootId, taskId: record.taskId },
      )
    }
    state.tasks.set(record.taskId, record)
    state.taskOrder.push(record.taskId)
    return record
  }

  /** @param {string} rootId @param {string} taskId */
  getTask(rootId, taskId) {
    return this.stateOf(rootId).tasks.get(taskId)
  }

  /** @param {string} rootId @param {string} taskId */
  hasTask(rootId, taskId) {
    return this.stateOf(rootId).tasks.has(taskId)
  }

  /** Roll back a task record when durable state could not be written. @param {string} rootId @param {string} taskId */
  removeTask(rootId, taskId) {
    const state = this.stateOf(rootId)
    if (!state.tasks.delete(taskId)) return false
    state.taskOrder = state.taskOrder.filter(id => id !== taskId)
    return true
  }

  /** Latest completed dispatch task in completion order. @param {string} rootId */
  latestTask(rootId) {
    const state = this.stateOf(rootId)
    for (let index = state.taskOrder.length - 1; index >= 0; index -= 1) {
      const taskId = state.taskOrder[index]
      const record = state.tasks.get(taskId)
      if (record !== undefined) return record
    }
    return undefined
  }

  /** @param {string} rootId */
  listTasks(rootId) {
    return [...this.stateOf(rootId).tasks.values()]
  }

  /** @param {string} rootId */
  snapshot(rootId) {
    const state = this.stateOf(rootId)
    return {
      members: state.members,
      active: state.active,
      tokensSpent: state.tokensSpent,
      reservedTokens: this.committedTokens(rootId) - state.tokensSpent,
      tasks: state.taskOrder.length,
    }
  }
}
