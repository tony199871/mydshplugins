/**
 * Software-team orchestration for DeepSeek Harness.
 *
 * The service turns role contracts, cost limits, context isolation, and the
 * merge evidence gate into runtime denials. System prompts explain the
 * workflow, but they are not the enforcement boundary.
 *
 * Installed DSH 0.3 exposes the subagent capability as `ctx.subagents`; the
 * model-facing delegate tool is named `subagent`. The hard dependency below
 * uses the actual service name so the plugin stays inactive on a host that
 * lacks it instead of silently degrading.
 */

import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import {
  assertObjectJsonSchema,
  defineTool,
  validateJsonSchemaValue,
} from '@deepseek-ai/dsh-tools'

import { TeamError } from './lib/errors.js'
import {
  DELEGATION_MODES,
  DEFAULT_DELEGATION_MODE,
  isDelegationMode,
  leadPolicyFor,
} from './lib/lead-policy.js'
import { TeamLedger } from './lib/ledger.js'
import {
  analyzeMergeGuard,
  indexToolEvents,
  isProtectedInvocation,
  mergeGuardDecision,
  normalizeGuardConfig,
  validateVerificationCommand,
} from './lib/merge_guard.js'
import {
  DEFAULT_BLOCKED_DELEGATION_TOOLS,
  DEFAULT_INPUT_LIMITS,
  DEFAULT_LIMITS,
  DEFAULT_PRESET_IDS,
  DEFAULT_PROTECTED_TOOLS,
  DEFAULT_PROTECTED_TOOL_PATTERN,
  DEFAULT_READ_ONLY_TOOLS,
  DEFAULT_REVIEW_LIMITS,
  DEFAULT_SHELL_TOOLS,
  DEFAULT_TEST_COMMAND_PATTERNS,
  DISPATCH_ARG_KEYS,
  EVIDENCE_VERSION,
  MERGE_ARG_KEYS,
  META_KINDS,
  REVIEWER_ALLOWED_TOOLS,
  REVIEWER_EFFECTIVE_TOOLS,
  RUNTIME_INJECTED_VISIBLE_TOOLS,
  REVIEW_ARG_KEYS,
  REVIEW_ID_PREFIX,
  ROLE_IDS,
  TOOL_NAMES,
  VERIFICATION_COMMAND_MAX_CHARS,
  VERIFICATION_ID_PREFIX,
  VERIFICATION_LABEL_MAX_CHARS,
  VERIFICATION_META_OUTPUT_MAX_CHARS,
  VERIFICATION_OUTPUT_MAX_CHARS,
  VERIFICATION_WORKDIR_MAX_CHARS,
  VERIFY_ARG_KEYS,
} from './lib/protocol.js'
import { auditReadCoverage } from './lib/review_audit.js'
import { ROLE_DEFINITIONS, RoleRegistry } from './lib/roles.js'
import { isPlainObject } from './lib/schema.js'
import {
  blockedDelegationDecision,
  roleToolDecision,
} from './lib/tool-policy.js'
import { WorkspaceEvidenceStore } from './lib/workspace_evidence.js'

const DEFAULT_VERIFICATION_TIMEOUT_MS = 600_000
const DEFAULT_MAX_SUBAGENT_DEPTH = 1

const DEFAULT_CONFIG = Object.freeze({
  delegationMode: DEFAULT_DELEGATION_MODE,
  maxMembers: DEFAULT_LIMITS.maxMembers,
  maxConcurrent: DEFAULT_LIMITS.maxConcurrent,
  tokenBudget: DEFAULT_LIMITS.tokenBudget,
  memberTokenOverhead: DEFAULT_LIMITS.memberTokenOverhead,
  maxTaskSpecChars: DEFAULT_INPUT_LIMITS.maxTaskSpecChars,
  maxInterfacesChars: DEFAULT_INPUT_LIMITS.maxInterfacesChars,
  maxCompletionCriteriaChars: DEFAULT_INPUT_LIMITS.maxCompletionCriteriaChars,
  maxFocusChars: DEFAULT_INPUT_LIMITS.maxFocusChars,
  maxPayloadChars: DEFAULT_INPUT_LIMITS.maxPayloadChars,
  maxReviewDiffChars: DEFAULT_REVIEW_LIMITS.maxReviewDiffChars,
  maxDependencies: DEFAULT_INPUT_LIMITS.maxDependencies,
  verificationTimeoutMs: DEFAULT_VERIFICATION_TIMEOUT_MS,
  maxSubagentDepth: DEFAULT_MAX_SUBAGENT_DEPTH,
  spawnProvider: 'spawn',
  forkProvider: 'fork',
  protectedTools: [...DEFAULT_PROTECTED_TOOLS],
  protectedToolPattern: DEFAULT_PROTECTED_TOOL_PATTERN,
  readOnlyTools: [...DEFAULT_READ_ONLY_TOOLS],
  shellTools: [...DEFAULT_SHELL_TOOLS],
  testCommandPatterns: [...DEFAULT_TEST_COMMAND_PATTERNS],
  blockedDelegationTools: [...DEFAULT_BLOCKED_DELEGATION_TOOLS],
  presets: { ...DEFAULT_PRESET_IDS },
})

/** Cordis Config schema for the plugin row. Every upper bound has a safe default and is user-overridable. */
export const Config = z.object({
  delegationMode: z.union(DELEGATION_MODES).default(DEFAULT_CONFIG.delegationMode),
  maxMembers: z.number().step(1).min(1).default(DEFAULT_CONFIG.maxMembers),
  maxConcurrent: z.number().step(1).min(1).default(DEFAULT_CONFIG.maxConcurrent),
  tokenBudget: z.number().step(1).min(1).default(DEFAULT_CONFIG.tokenBudget),
  memberTokenOverhead: z.number().step(1).min(0).default(DEFAULT_CONFIG.memberTokenOverhead),
  maxTaskSpecChars: z.number().step(1).min(1).default(DEFAULT_CONFIG.maxTaskSpecChars),
  maxInterfacesChars: z.number().step(1).min(1).default(DEFAULT_CONFIG.maxInterfacesChars),
  maxCompletionCriteriaChars: z.number().step(1).min(1).default(DEFAULT_CONFIG.maxCompletionCriteriaChars),
  maxFocusChars: z.number().step(1).min(1).default(DEFAULT_CONFIG.maxFocusChars),
  maxPayloadChars: z.number().step(1).min(1).default(DEFAULT_CONFIG.maxPayloadChars),
  maxReviewDiffChars: z.number().step(1).min(128).default(DEFAULT_CONFIG.maxReviewDiffChars),
  maxDependencies: z.number().step(1).min(1).default(DEFAULT_CONFIG.maxDependencies),
  verificationTimeoutMs: z.number().step(1).min(1).default(DEFAULT_CONFIG.verificationTimeoutMs),
  maxSubagentDepth: z.number().step(1).min(1).default(DEFAULT_CONFIG.maxSubagentDepth),
  spawnProvider: z.string().default(DEFAULT_CONFIG.spawnProvider),
  forkProvider: z.string().default(DEFAULT_CONFIG.forkProvider),
  protectedTools: z.array(z.string()).default(DEFAULT_CONFIG.protectedTools),
  protectedToolPattern: z.string().default(DEFAULT_CONFIG.protectedToolPattern),
  readOnlyTools: z.array(z.string()).default(DEFAULT_CONFIG.readOnlyTools),
  shellTools: z.array(z.string()).default(DEFAULT_CONFIG.shellTools),
  testCommandPatterns: z.array(z.string()).default(DEFAULT_CONFIG.testCommandPatterns),
  blockedDelegationTools: z.array(z.string()).default(DEFAULT_CONFIG.blockedDelegationTools),
  presets: z.object({
    implementer: z.string().default(DEFAULT_PRESET_IDS.implementer),
    tester: z.string().default(DEFAULT_PRESET_IDS.tester),
    reviewer: z.string().default(DEFAULT_PRESET_IDS.reviewer),
  }).default(DEFAULT_CONFIG.presets),
})

class HarnessTeamError extends HarnessError {
  constructor(message, code, details) {
    super(message, code)
    this.name = 'TeamError'
    if (details !== undefined) this.details = details
  }
}

/** Preserve DSH error identity while keeping stable TeamError codes. */
function asHarnessError(error) {
  if (error instanceof HarnessError) return error
  if (error instanceof TeamError) return new HarnessTeamError(error.message, error.code, error.details)
  return error
}

/** @param {Record<string, unknown>} base @param {Record<string, unknown> | undefined} patch */
function mergeDefined(base, patch) {
  const result = { ...base }
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (value !== undefined) result[key] = value
  }
  return result
}

/** @param {unknown} value @param {string} name */
function requirePositiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TeamError(`${name} must be a positive safe integer`, 'TEAM_CONFIG_INVALID', { [name]: value })
  }
  return /** @type {number} */ (value)
}

/** @param {unknown} value @param {string} name */
function requireNonNegativeInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TeamError(`${name} must be a non-negative safe integer`, 'TEAM_CONFIG_INVALID', { [name]: value })
  }
  return /** @type {number} */ (value)
}

/** @param {unknown} value @param {string} name */
function requireNonEmptyString(value, name) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TeamError(`${name} must be a non-empty string`, 'TEAM_CONFIG_INVALID', { [name]: value })
  }
  return value
}

/** @param {unknown} value @param {string} name */
function requireStringArray(value, name) {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    throw new TeamError(`${name} must be an array of strings`, 'TEAM_CONFIG_INVALID', { [name]: value })
  }
  return value
}

/**
 * Validate and normalize the resolved plugin config.
 * @param {Record<string, any>} raw
 */
function resolveConfig(raw = {}) {
  const config = mergeDefined(DEFAULT_CONFIG, raw)
  config.presets = { ...DEFAULT_PRESET_IDS, ...(raw.presets ?? {}) }
  if (!isDelegationMode(config.delegationMode)) {
    throw new TeamError(
      `delegationMode must be one of: ${DELEGATION_MODES.join(', ')}`,
      'TEAM_CONFIG_INVALID',
      { delegationMode: config.delegationMode },
    )
  }
  for (const name of [
    'maxMembers',
    'maxConcurrent',
    'tokenBudget',
    'maxTaskSpecChars',
    'maxInterfacesChars',
    'maxCompletionCriteriaChars',
    'maxFocusChars',
    'maxPayloadChars',
    'maxReviewDiffChars',
    'maxDependencies',
    'verificationTimeoutMs',
    'maxSubagentDepth',
  ]) {
    requirePositiveInteger(config[name], name)
  }
  if (config.maxReviewDiffChars < 128) {
    throw new TeamError(
      'maxReviewDiffChars must be at least 128 so a truncated diff can always carry an explicit truncation marker',
      'TEAM_CONFIG_INVALID',
      { maxReviewDiffChars: config.maxReviewDiffChars },
    )
  }
  requireNonNegativeInteger(config.memberTokenOverhead, 'memberTokenOverhead')
  requireNonEmptyString(config.spawnProvider, 'spawnProvider')
  requireNonEmptyString(config.forkProvider, 'forkProvider')
  requireNonEmptyString(config.protectedToolPattern, 'protectedToolPattern')
  requireStringArray(config.protectedTools, 'protectedTools')
  requireStringArray(config.readOnlyTools, 'readOnlyTools')
  requireStringArray(config.shellTools, 'shellTools')
  requireStringArray(config.testCommandPatterns, 'testCommandPatterns')
  requireStringArray(config.blockedDelegationTools, 'blockedDelegationTools')
  for (const key of ['implementer', 'tester', 'reviewer']) {
    requireNonEmptyString(config.presets[key], `presets.${key}`)
  }
  return config
}

/**
 * Reject tool arguments outside the explicit allow-list. This is essential
 * because defineTool's implicit root is open; without this check, debug
 * traces or parent history could arrive as undeclared arguments.
 * @param {unknown} args
 * @param {readonly string[]} allowed
 * @param {string} toolName
 */
function assertOnlyKeys(args, allowed, toolName) {
  if (!isPlainObject(args)) {
    throw new TeamError(`${toolName} arguments must be an object`, 'TEAM_INPUT_INVALID')
  }
  const extra = Object.keys(args).filter(key => !allowed.includes(key))
  if (extra.length > 0) {
    throw new TeamError(
      `${toolName} does not accept argument(s): ${extra.join(', ')}. Only ${allowed.join(', ')} are accepted; parent history, raw conversation, and debug traces are never part of a member payload.`,
      'TEAM_UNKNOWN_ARGUMENT',
      { tool: toolName, extraKeys: extra },
    )
  }
}

/** @param {unknown} value @param {string} label */
function validateTaskId(value, label = 'taskId') {
  if (typeof value !== 'string' || value.length === 0 || value.length > 96 || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value)) {
    throw new TeamError(
      `${label} must match ^[A-Za-z0-9][A-Za-z0-9._:-]*$ and be at most 96 characters`,
      'TEAM_INPUT_INVALID',
      { field: label },
    )
  }
  return value
}

/** @param {unknown} value @param {number} max @param {string} label @param {boolean} required */
function optionalBoundedString(value, max, label, required = false) {
  if (value === undefined) {
    if (required) throw new TeamError(`${label} is required`, 'TEAM_INPUT_INVALID', { field: label })
    return undefined
  }
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TeamError(`${label} must be a non-empty string`, 'TEAM_INPUT_INVALID', { field: label })
  }
  if (value.length > max) {
    throw new TeamError(`${label} is ${value.length} characters; maximum is ${max}`, 'TEAM_INPUT_TOO_LARGE', { field: label })
  }
  return value
}

/** @param {string} text @param {number} max */
function excerpt(text, max) {
  if (text.length <= max) return text
  const head = Math.ceil(max * 0.65)
  const tail = Math.max(0, max - head - 32)
  return `${text.slice(0, head)}\n[truncated ${text.length - head - tail} chars]\n${tail > 0 ? text.slice(-tail) : ''}`
}

/** @param {readonly any[]} content */
function contentText(content) {
  if (!Array.isArray(content)) return ''
  return content
    .map(block => (block?.type === 'text' ? block.text : ''))
    .filter(Boolean)
    .join('\n')
}

/** @param {unknown} value @returns {string} */
function messageOf(value) {
  if (value instanceof Error) return value.message
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

/** @param {string} text @returns {{ type: 'text', text: string }[]} */
function textBlock(text) {
  return [{ type: 'text', text }]
}

/** @param {any} output @param {string} roleId */
function renderRoleOutput(output, roleId) {
  if (!isPlainObject(output)) return ''
  if (roleId === ROLE_IDS.implementer) {
    const files = Array.isArray(output.changed_files) ? output.changed_files : []
    return [
      `summary: ${String(output.summary ?? '')}`,
      `changed_files: ${files.length > 0 ? files.join(', ') : '(none)'}`,
      ...(Array.isArray(output.interfaces_changed) && output.interfaces_changed.length > 0
        ? [`interfaces_changed: ${output.interfaces_changed.join(', ')}`]
        : []),
      ...(typeof output.notes === 'string' && output.notes.length > 0 ? [`notes: ${output.notes}`] : []),
    ].join('\n')
  }
  if (roleId === ROLE_IDS.tester) {
    const tests = Array.isArray(output.tests) ? output.tests : []
    const findings = Array.isArray(output.findings) ? output.findings : []
    return [
      `summary: ${String(output.summary ?? '')}`,
      'tests:',
      ...tests.map(item => `- ${String(item?.command ?? '')} -> exit ${String(item?.exit_code ?? '')}${item?.name ? ` (${String(item.name)})` : ''}`),
      ...(findings.length > 0 ? ['findings:', ...findings.map(item => `- ${String(item)}`)] : []),
    ].join('\n')
  }
  if (roleId === ROLE_IDS.reviewer) {
    const findings = Array.isArray(output.findings) ? output.findings : []
    return [
      `verdict: ${String(output.verdict ?? '')}`,
      `summary: ${String(output.summary ?? '')}`,
      ...(findings.length > 0
        ? ['findings:', ...findings.map((item) => {
          const where = [item?.file, item?.line].filter(value => value !== undefined).join(':')
          return `- [${String(item?.severity ?? '')}]${where ? ` ${where}` : ''} ${String(item?.message ?? '')}`
        })]
        : ['findings: (none)']),
    ].join('\n')
  }
  return JSON.stringify(output)
}

/** @param {string} text */
function truncateOutput(text, max = 4_000) {
  return text.length <= max ? text : excerpt(text, max)
}

/** @param {any} agent */
function readOwnEvents(agent) {
  try {
    if (agent?.session && typeof agent.session.ownEvents === 'function') return agent.session.ownEvents()
    if (agent?.session && typeof agent.session.snapshotEvents === 'function') return agent.session.snapshotEvents()
  } catch {
    // The session may be detached during teardown; the live listener remains the fallback.
  }
  return undefined
}

/** @param {unknown} value */
function parseToolArguments(value) {
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}

/**
 * Record one reviewer/member tool call with its arguments for the read
 * coverage audit. Both the raw `arguments` field and the parsed `args` are kept.
 * @param {{ callId: string, name: string, arguments?: unknown }} data
 */
function recordedToolCall(data) {
  return {
    callId: data.callId,
    name: data.name,
    arguments: data.arguments,
    args: parseToolArguments(data.arguments),
  }
}

/** @param {any} member @param {any} data */
function addRecordedToolCall(member, data) {
  if (member.toolCalls.some(call => call.callId === data.callId)) return
  const call = recordedToolCall(data)
  if (member.toolResults?.has(data.callId)) call.isError = member.toolResults.get(data.callId)
  member.toolCalls.push(call)
}

/** @param {any} member @param {any} event */
function applyRecordedToolResult(member, event) {
  if (event?.type !== 'tool/result') return
  const callId = event.data?.message?.toolCallId
  if (typeof callId !== 'string') return
  const isError = event.data?.message?.isError === true || event.data?.isError === true
  if (member.toolResults === undefined) member.toolResults = new Map()
  member.toolResults.set(callId, isError)
  const call = member.toolCalls.find(item => item.callId === callId)
  if (call !== undefined) call.isError = isError
}

/** @param {any} usage */
function usageTokens(usage) {
  if (!isPlainObject(usage)) return 0
  if (Number.isFinite(usage.totalTokens)) return Math.max(0, Number(usage.totalTokens))
  const input = Number.isFinite(usage.inputTokens) ? Number(usage.inputTokens) : 0
  const output = Number.isFinite(usage.outputTokens) ? Number(usage.outputTokens) : 0
  return Math.max(0, input + output)
}

export class TeamOrchestrator extends Service {
  static inject = ['tools', 'subagents', 'systemPrompt', 'workingDirectory']
  static Config = Config

  /**
   * @param {any} ctx
   * @param {Record<string, any>} [config]
   */
  constructor(ctx, config = {}) {
    super(ctx, 'teamOrchestrator')
    this.config = resolveConfig(config)
    this.roles = new RoleRegistry({
      limits: {
        maxTaskSpecChars: this.config.maxTaskSpecChars,
        maxInterfacesChars: this.config.maxInterfacesChars,
        maxCompletionCriteriaChars: this.config.maxCompletionCriteriaChars,
        maxFocusChars: this.config.maxFocusChars,
        maxPayloadChars: this.config.maxPayloadChars,
        maxReviewDiffChars: this.config.maxReviewDiffChars,
        maxDependencies: this.config.maxDependencies,
      },
      presets: this.config.presets,
    })
    this.ledger = new TeamLedger()
    this.guardConfig = normalizeGuardConfig({
      protectedTools: this.config.protectedTools,
      protectedToolPattern: this.config.protectedToolPattern,
      readOnlyTools: this.config.readOnlyTools,
      shellTools: this.config.shellTools,
      testCommandPatterns: this.config.testCommandPatterns,
      reviewerAllowedTools: REVIEWER_ALLOWED_TOOLS,
      reviewerPreset: this.config.presets.reviewer,
    })
    this.blockedDelegationTools = [...new Set([
      ...DEFAULT_BLOCKED_DELEGATION_TOOLS,
      ...this.config.blockedDelegationTools,
    ])]
    /** @type {Map<string, any>} */
    this.members = new Map()
    /** Shadow-git tree evidence store; temporary directories are removed on dispose. */
    this.workspaceEvidence = new WorkspaceEvidenceStore()
    /** @type {Map<string, { rootId: string, workspaceRoot: string, baseTreeHash: string, capturedAt: number }>} */
    this.baselines = new Map()
  }

  [Service.init]() {
    const ctx = this.ctx
    for (const role of Object.values(ROLE_DEFINITIONS)) {
      try {
        assertObjectJsonSchema(role.outputSchema)
      } catch (error) {
        throw new TeamError(
          `Role ${role.id} has an output schema DSH cannot enforce: ${messageOf(error)}`,
          'TEAM_CONFIG_INVALID',
        )
      }
    }
    ctx.on('agent/created', ({ agent }) => this.onAgentCreated(agent))
    ctx.on('session/event', (session, event) => this.onSessionEvent(session, event))
    ctx.effect(() => () => this.disposeEvidence())
    ctx.tools.guard(exec => this.guardDelegationBypass(exec))
    ctx.tools.guard(exec => this.guardRoleTools(exec))
    ctx.tools.guard(exec => this.guardMerge(exec))
    for (const definition of [
      this.teamRolesTool(),
      this.dispatchTaskTool(),
      this.reviewAgentTool(),
      this.runVerificationTool(),
      this.mergeChangeTool(),
    ]) {
      ctx.effect(() => ctx.tools.register(definition))
    }
    // The Lead policy is a root-Agent system-prompt section. It is placed near
    // the end of first-party guidance, after built-in tool guidance (which tells
    // the model to call subagent/subagent_fork) and just before any deployment
    // persona suffix, so its redirect to dispatch_task/review_agent is the last
    // delegation instruction the model reads. It is present even when the
    // built-in Agent Teams Team mode is off. Only the root Agent receives it;
    // members already get their role instructions from the dispatch prompt.
    // The text is selected by the profile-level `delegationMode`: `auto` and
    // `always` inject their policy, while `off` yields empty text. The section
    // itself stays registered so the tools and guards remain active.
    const suffixOrder = typeof ctx.systemPrompt.getSectionOrder === 'function'
      ? ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_SUFFIX')
      : undefined
    ctx.systemPrompt.section({
      name: 'software-team:lead-policy',
      order: Number.isFinite(suffixOrder) ? suffixOrder - 10 : 10190,
      interpolate: false,
      retirement: 'The software-team workflow is no longer active. Its delegation instructions no longer apply.',
      text: ({ agent }) => leadPolicyFor(agent, ctx.subagents, this.config.delegationMode),
    })
  }

  /** Current hard limits and the active delegation mode, for other plugins and discovery. */
  getLimits() {
    return {
      delegationMode: this.config.delegationMode,
      maxMembers: this.config.maxMembers,
      maxConcurrent: this.config.maxConcurrent,
      tokenBudget: this.config.tokenBudget,
      memberTokenOverhead: this.config.memberTokenOverhead,
      maxSubagentDepth: this.config.maxSubagentDepth,
      maxPayloadChars: this.config.maxPayloadChars,
    }
  }

  /** Role contracts plus current limits. */
  listRoleContracts() {
    return {
      limits: this.getLimits(),
      roles: this.roles.listSummaries(),
    }
  }

  // ---------------------------------------------------------------------------
  // Workspace tree evidence: shadow-git baseline, snapshots, and guard state
  // ---------------------------------------------------------------------------

  /** Remove temporary shadow-git directories and in-memory baselines on dispose. */
  disposeEvidence() {
    this.workspaceEvidence.dispose()
    this.baselines.clear()
  }

  /** @param {any} agent */
  eventsFor(agent) {
    try {
      return agent?.session?.snapshotEvents?.() ?? []
    } catch {
      return []
    }
  }

  /** @param {string} left @param {string} right */
  sameWorkspace(left, right) {
    return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
  }

  /**
   * Resolve the Team Lead's workspace from DSH's session working directory,
   * never from process.cwd(). Missing service/directory fails closed.
   * @param {any} agent
   */
  resolveWorkspaceRoot(agent) {
    let directory
    try {
      directory = this.ctx.workingDirectory?.get?.(agent?.session)
    } catch (error) {
      throw new TeamError(
        `Workspace tree evidence is unavailable: the session working directory could not be resolved: ${messageOf(error)}`,
        'TEAM_EVIDENCE_UNAVAILABLE',
        { stage: 'working-directory' },
      )
    }
    if (typeof directory !== 'string' || directory.trim().length === 0) {
      throw new TeamError(
        'Workspace tree evidence is unavailable: the workingDirectory service returned no directory for this Team Lead session.',
        'TEAM_EVIDENCE_UNAVAILABLE',
        { stage: 'working-directory' },
      )
    }
    // DSH's workingDirectory service records an absolute directory. Never
    // resolve a relative value against process.cwd(): that would bind evidence
    // to a directory the Session is not actually working in.
    if (!path.isAbsolute(directory)) {
      throw new TeamError(
        `Workspace tree evidence is unavailable: workingDirectory.get(session) returned a non-absolute directory "${directory}".`,
        'TEAM_EVIDENCE_UNAVAILABLE',
        { stage: 'working-directory' },
      )
    }
    const workspaceRoot = path.normalize(directory)
    try {
      if (!fs.statSync(workspaceRoot).isDirectory()) throw new Error('path is not a directory')
    } catch (error) {
      throw new TeamError(
        `Workspace tree evidence is unavailable: workspace directory "${workspaceRoot}" cannot be read: ${messageOf(error)}`,
        'TEAM_EVIDENCE_UNAVAILABLE',
        { stage: 'workspace', workspaceRoot },
      )
    }
    return workspaceRoot
  }

  /**
   * Capture the baseline tree at the start of dispatch_task, before the member
   * can edit anything. The first baseline for a root/workspace is reused by
   * later dispatches, verification, review, and merge while that tree is the
   * cumulative change under review. A different workspace gets a new baseline.
   * @param {any} root
   */
  ensureBaseline(root) {
    const workspaceRoot = this.resolveWorkspaceRoot(root)
    const existing = this.baselines.get(root.id)
    if (existing !== undefined && this.sameWorkspace(existing.workspaceRoot, workspaceRoot)) return existing
    // The baseline snapshot lives in memory (and its shadow objects in a
    // temporary store). After a plugin reload it is gone. Re-baselining a tree
    // that already has tree-bound (version 2) evidence would silently hide
    // pre-existing changes from the cumulative diff, so fail closed until
    // durable baseline recovery exists.
    if (existing === undefined && this.hasPriorVersion2Evidence(root)) {
      throw new TeamError(
        `The original workspace baseline for this Team Lead is no longer available (the plugin was reloaded), and this Session already has tree-bound version ${EVIDENCE_VERSION} evidence. Refusing to adopt the current tree as a new baseline because earlier changes could disappear from the cumulative diff. Start a new Team Lead Session to begin a fresh tree-bound change, or wait for durable baseline recovery.`,
        'TEAM_BASELINE_RECOVERY_REQUIRED',
        { workspaceRoot },
      )
    }
    const { treeHash } = this.workspaceEvidence.captureTree(workspaceRoot)
    const baseline = {
      rootId: root.id,
      workspaceRoot,
      baseTreeHash: treeHash,
      capturedAt: Date.now(),
    }
    this.baselines.set(root.id, baseline)
    return baseline
  }

  /**
   * Require an existing baseline for this root and workspace. Verification and
   * review never create a baseline lazily: evidence must be bound to the tree
   * captured before the dispatched member started editing.
   * @param {any} root
   */
  requireBaseline(root) {
    const workspaceRoot = this.resolveWorkspaceRoot(root)
    const baseline = this.baselines.get(root.id)
    if (baseline === undefined || !this.sameWorkspace(baseline.workspaceRoot, workspaceRoot)) {
      throw new TeamError(
        `No workspace tree baseline is recorded for this Team Lead and workspace. Call ${TOOL_NAMES.dispatch} first; the baseline is captured before the member starts editing.`,
        'TEAM_BASELINE_UNAVAILABLE',
        { workspaceRoot },
      )
    }
    return baseline
  }

  /**
   * Detect prior tree-bound evidence for this root. Legacy version 1 evidence
   * did not capture tree/baseline bindings and does not trigger the guard.
   * @param {any} root
   */
  hasPriorVersion2Evidence(root) {
    for (const event of this.eventsFor(root)) {
      if (event?.type !== 'tool/result') continue
      const meta = event.data?.meta
      if (!isPlainObject(meta) || meta.version !== EVIDENCE_VERSION) continue
      if (
        meta.kind === META_KINDS.dispatch
        || meta.kind === META_KINDS.verification
        || meta.kind === META_KINDS.review
      ) return true
    }
    return false
  }

  /** @param {{ workspaceRoot: string, baseTreeHash: string }} baseline */
  snapshotWorkspace(baseline) {
    return this.workspaceEvidence.snapshot(baseline.workspaceRoot, { baseTreeHash: baseline.baseTreeHash })
  }

  /**
   * Resolve a verification workdir inside the Team Lead's workspace. Evidence is
   * bound to that workspace tree, so running tests from an outside directory
   * would produce misleading proof. Reject lexical escapes and, where the path
   * exists, symlink/junction escapes.
   * @param {string} workspaceRoot
   * @param {string | undefined} requested
   */
  resolveVerificationWorkdir(workspaceRoot, requested) {
    const root = path.resolve(workspaceRoot)
    const candidate = requested === undefined ? root : path.resolve(root, requested)
    const within = (base, target) => {
      const normalize = value => (process.platform === 'win32' ? value.toLowerCase() : value)
      const relative = path.relative(normalize(base), normalize(target))
      return relative === ''
        || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
    }
    if (!within(root, candidate)) {
      throw new TeamError(
        `Verification workdir "${candidate}" is outside the Team Lead workspace "${root}". Test evidence must be produced inside the workspace tree under review.`,
        'TEAM_VERIFICATION_WORKDIR_OUTSIDE',
        { workspaceRoot: root, workdir: candidate },
      )
    }
    let canonicalRoot = root
    let existing = candidate
    const suffix = []
    try {
      canonicalRoot = fs.realpathSync.native(root)
      while (!fs.existsSync(existing)) {
        const parent = path.dirname(existing)
        if (parent === existing) break
        suffix.unshift(path.basename(existing))
        existing = parent
      }
      const canonicalExisting = fs.realpathSync.native(existing)
      const canonicalCandidate = suffix.length > 0 ? path.join(canonicalExisting, ...suffix) : canonicalExisting
      if (!within(canonicalRoot, canonicalCandidate)) {
        throw new TeamError(
          `Verification workdir "${candidate}" resolves outside the Team Lead workspace "${root}". Test evidence must be produced inside the workspace tree under review.`,
          'TEAM_VERIFICATION_WORKDIR_OUTSIDE',
          { workspaceRoot: root, workdir: candidate },
        )
      }
    } catch (error) {
      if (error instanceof TeamError) throw error
      throw new TeamError(
        `Verification workdir "${candidate}" could not be validated against the workspace: ${messageOf(error)}`,
        'TEAM_EVIDENCE_UNAVAILABLE',
        { workspaceRoot: root, workdir: candidate },
      )
    }
    if (fs.existsSync(candidate) && !fs.statSync(candidate).isDirectory()) {
      throw new TeamError(
        `Verification workdir "${candidate}" is not a directory.`,
        'TEAM_VERIFICATION_WORKDIR_INVALID',
        { workspaceRoot: root, workdir: candidate },
      )
    }
    return path.normalize(candidate)
  }

  /**
   * Current tree state for the live guard. Returns an unavailable sentinel
   * instead of throwing so the guard can deny with a structured reason.
   * @param {any} agent
   */
  currentTreeStateForAgent(agent) {
    try {
      const workspaceRoot = this.resolveWorkspaceRoot(agent)
      const baseline = this.baselines.get(agent?.id)
      if (baseline === undefined || !this.sameWorkspace(baseline.workspaceRoot, workspaceRoot)) {
        return {
          unavailable: true,
          code: 'MERGE_BASELINE_UNAVAILABLE',
          reason: `Merge blocked: no workspace tree baseline is recorded for this Team Lead and workspace. Call ${TOOL_NAMES.dispatch} and complete the implementation before verification, review, and merge.`,
        }
      }
      const state = this.snapshotWorkspace(baseline)
      return { treeHash: state.treeHash, baseTreeHash: state.baseTreeHash, diffHash: state.diffHash }
    } catch (error) {
      return {
        unavailable: true,
        code: 'MERGE_TREE_UNAVAILABLE',
        reason: `Merge blocked: the current workspace tree state cannot be captured, so test and review evidence cannot be verified: ${messageOf(error)}`,
      }
    }
  }

  /**
   * Latest verification evidence from the Team Lead session log, returned only
   * when its tree binding matches the state the reviewer is judging.
   * @param {any} root
   * @param {{ treeHash: string, baseTreeHash: string, diffHash: string }} state
   */
  matchingVerificationEvidence(root, state) {
    const { calls, resultsById } = indexToolEvents(this.eventsFor(root))
    let latest
    for (const call of calls) {
      if (call.name !== TOOL_NAMES.verify) continue
      if (latest === undefined || call.seq > latest.seq) latest = call
    }
    if (latest === undefined) return { matching: false }
    const result = resultsById.get(latest.callId)
    const meta = result?.meta
    if (
      result === undefined
      || result.isError === true
      || !isPlainObject(meta)
      || meta.kind !== META_KINDS.verification
      || meta.version !== EVIDENCE_VERSION
      || typeof meta.runId !== 'string'
      || typeof meta.command !== 'string'
    ) {
      return { matching: false }
    }
    const matches = typeof meta.treeHash === 'string'
      && typeof meta.baseTreeHash === 'string'
      && typeof meta.diffHash === 'string'
      && meta.treeHash === state.treeHash
      && meta.baseTreeHash === state.baseTreeHash
      && meta.diffHash === state.diffHash
    if (!matches) return { matching: false }
    return {
      matching: true,
      runId: meta.runId,
      command: meta.command,
      status: typeof meta.status === 'string' ? meta.status : 'unknown',
      exitCode: Number.isInteger(meta.exitCode) ? meta.exitCode : null,
      timedOut: meta.timedOut === true,
      workdir: typeof meta.workdir === 'string' ? meta.workdir : undefined,
      outputExcerpt: typeof meta.outputExcerpt === 'string' ? meta.outputExcerpt : '',
      treeHash: meta.treeHash,
    }
  }

  /**
   * Synchronously inspect the evidence gate for an agent, using the same
   * logic as the monotonic guard.
   * @param {any} agent
   * @param {{ currentCallId?: string, currentTool?: string, currentArgs?: unknown }} [request]
   */
  inspectMergeEvidence(agent, request = {}) {
    return this.analyzeMergeForAgent(agent, {
      currentCallId: request.currentCallId,
      currentTool: request.currentTool ?? TOOL_NAMES.merge,
      currentArgs: request.currentArgs,
    })
  }

  /** @param {any} agent */
  analyzeMergeForAgent(agent, { currentCallId, currentTool, currentArgs }) {
    const events = this.eventsFor(agent)
    const isLead = this.isLead(agent)
    let currentTreeState
    if (isLead && isProtectedInvocation(currentTool, currentArgs, this.guardConfig)) {
      currentTreeState = this.currentTreeStateForAgent(agent)
    }
    return analyzeMergeGuard({
      events,
      currentCallId,
      currentTool,
      currentArgs,
      isLead,
      config: this.guardConfig,
      currentTreeState,
    })
  }

  /** @param {any} agent */
  isLead(agent) {
    if (agent === undefined || agent === null) return false
    try {
      return this.ctx.subagents.rootOf(agent) === agent
    } catch {
      return false
    }
  }

  /** @param {any} agent @param {string} capability */
  requireLead(agent, capability) {
    if (agent === undefined || agent === null) {
      throw new TeamError(`${capability} requires a live Team Lead agent`, 'TEAM_LEAD_REQUIRED')
    }
    let root
    try {
      root = this.ctx.subagents.rootOf(agent)
    } catch (error) {
      throw new TeamError(
        `${capability} requires a live Team Lead agent: ${messageOf(error)}`,
        'TEAM_LEAD_REQUIRED',
      )
    }
    if (root !== agent) {
      throw new TeamError(
        `${capability} may only be called by the Team Lead (the root agent of this subagent tree)`,
        'TEAM_LEAD_REQUIRED',
      )
    }
    return root
  }

  /** @param {any} exec */
  guardDelegationBypass(exec) {
    return blockedDelegationDecision(exec.name, this.blockedDelegationTools)
  }

  /** @param {any} exec */
  guardRoleTools(exec) {
    if (exec.agent === undefined || exec.agent === null) return undefined
    const member = this.members.get(exec.agent.id)
    if (member === undefined) return undefined
    return roleToolDecision(exec.name, member.role.allowedTools, member.roleId)
  }

  /** @param {any} exec */
  guardMerge(exec) {
    const isLead = this.isLead(exec.agent)
    const currentTool = exec.name
    const currentArgs = exec.arguments
    // Capture live current-tree state only for protected calls from the Team
    // Lead. Other calls keep the cheap non-protected/no-op behavior.
    let currentTreeState
    if (isLead && isProtectedInvocation(currentTool, currentArgs, this.guardConfig)) {
      currentTreeState = this.currentTreeStateForAgent(exec.agent)
    }
    return mergeGuardDecision({
      events: this.eventsFor(exec.agent),
      currentCallId: exec.callId,
      currentTool,
      currentArgs,
      isLead,
      config: this.guardConfig,
      currentTreeState,
    })
  }

  /**
   * Apply the role's allowedTools as a hard boundary to the child's scope,
   * then audit the effective surface. This also explicitly re-applies the
   * boundary for fork children, which do not inherit the parent's tool
   * restrictions or permissions.
   * @param {any} agent
   */
  onAgentCreated(agent) {
    const member = this.members.get(agent.id)
    if (member === undefined) return
    member.agent = agent
    try {
      const available = this.ctx.tools.getAll(agent).map(tool => tool.name)
      const plan = this.roles.planToolBoundary(member.role, available)
      if (plan.missingRequired.length > 0 || plan.missingAnyOf.length > 0) {
        throw new TeamError(
          `Role ${member.roleId} cannot be composed: missing required tool(s) ${plan.missingRequired.join(', ') || '(none)'}${plan.missingAnyOf.length > 0 ? ` and at least one of ${plan.missingAnyOf.map(group => group.join('/')).join(', ')}` : ''}. The child was not given an unenforced role.`,
          'TEAM_TOOL_BOUNDARY_VIOLATION',
          { role: member.roleId, missingRequired: plan.missingRequired, missingAnyOf: plan.missingAnyOf },
        )
      }
      if (plan.allow.length === 0) {
        throw new TeamError(`Role ${member.roleId} resolved no allowed tools`, 'TEAM_TOOL_BOUNDARY_VIOLATION', { role: member.roleId })
      }
      agent.ctx.tools.restrict({ allow: plan.allow })
      // Host-injected own-scope tools (for example CUA) can survive the allow
      // mask; deny them explicitly as well. The runtime guard remains the
      // hard boundary for any tool that still stays visible.
      agent.ctx.tools.restrict({ deny: [...RUNTIME_INJECTED_VISIBLE_TOOLS] })
      const visible = this.ctx.tools.getAll(agent).map(tool => tool.name)
      const audit = this.roles.auditVisibleTools(member.role, visible)
      if (audit.extras.length > 0 || audit.missingRequired.length > 0 || audit.missingAnyOf.length > 0) {
        throw new TeamError(
          `Role ${member.roleId} tool boundary audit failed after restriction: extras=[${audit.extras.join(', ')}], missing=[${audit.missingRequired.join(', ')}]`,
          'TEAM_TOOL_BOUNDARY_VIOLATION',
          { role: member.roleId, audit },
        )
      }
      member.boundary = {
        visibleTools: visible,
        allowedTools: plan.allow,
        roleAllowedTools: [...member.role.allowedTools],
        contextMode: member.contextMode,
        appliedTools: 'restrict(allow)+audit',
      }
    } catch (error) {
      throw asHarnessError(error)
    }
  }

  /** @param {any} session @param {any} event */
  onSessionEvent(session, event) {
    const member = this.members.get(session?.id)
    if (member === undefined) return
    if (event?.type === 'tool/call' && typeof event.data?.name === 'string' && typeof event.data.callId === 'string') {
      addRecordedToolCall(member, event.data)
    } else if (event?.type === 'tool/result') {
      applyRecordedToolResult(member, event)
    } else if (event?.type === 'assistant/message') {
      const tokens = usageTokens(event.data?.usage)
      if (tokens > 0) {
        member.usageTokens += tokens
        member.chargedTokens = (member.chargedTokens ?? 0) + tokens
        this.ledger.chargeTokens(member.rootId, member.childId, tokens)
      }
    }
  }

  /**
   * Reconcile listener observations with the child's own session events. This
   * captures any event that raced with the listener and must use ownEvents so
   * a fork child never re-charges inherited parent usage.
   * @param {any} member
   */
  collectChildEvidence(member) {
    const events = readOwnEvents(member.agent)
    if (!Array.isArray(events)) return
    let total = 0
    for (const event of events) {
      if (event?.type === 'tool/call' && typeof event.data?.name === 'string' && typeof event.data.callId === 'string') {
        addRecordedToolCall(member, event.data)
      } else if (event?.type === 'tool/result') {
        applyRecordedToolResult(member, event)
      } else if (event?.type === 'assistant/message') {
        total += usageTokens(event.data?.usage)
      }
    }
    if (total > (member.chargedTokens ?? 0)) {
      const extra = total - (member.chargedTokens ?? 0)
      member.chargedTokens = total
      member.usageTokens = total
      this.ledger.chargeTokens(member.rootId, member.childId, extra)
    }
  }

  /**
   * Resolve and validate the provider for a context mode before any member
   * slot is reserved.
   * @param {'spawn'|'fork'} contextMode
   * @param {{ needsPreset: boolean }} requirements
   */
  requireProvider(contextMode, requirements) {
    const providerName = contextMode === 'fork' ? this.config.forkProvider : this.config.spawnProvider
    const provider = this.ctx.subagents.getProvider(providerName)
    if (provider === undefined) {
      throw new TeamError(
        `Subagent provider "${providerName}" is not registered; the ${contextMode} context mode cannot be used`,
        'TEAM_PROVIDER_UNAVAILABLE',
        { provider: providerName, contextMode },
      )
    }
    if (provider.continuable !== true) {
      throw new TeamError(
        `Subagent provider "${providerName}" is not a local continuable provider; member evidence and token accounting cannot be guaranteed`,
        'TEAM_PROVIDER_UNSUPPORTED',
        { provider: providerName },
      )
    }
    const expectedInheritance = contextMode === 'fork'
    if (provider.inheritsParentContext !== expectedInheritance) {
      throw new TeamError(
        `Context mode "${contextMode}" requires provider "${providerName}" with inheritsParentContext=${expectedInheritance}, but it declares ${String(provider.inheritsParentContext)}`,
        'TEAM_PROVIDER_CONTEXT_MISMATCH',
        { provider: providerName, contextMode },
      )
    }
    const capabilities = provider.capabilities ?? {}
    const missing = []
    if (capabilities.outputSchema !== true) missing.push('outputSchema')
    if (capabilities.depthLimit !== true) missing.push('depthLimit')
    if (requirements.needsPreset && capabilities.agentPreset !== true) missing.push('agentPreset')
    if (missing.length > 0) {
      throw new TeamError(
        `Subagent provider "${providerName}" lacks required capability: ${missing.join(', ')}`,
        'TEAM_PROVIDER_UNSUPPORTED',
        { provider: providerName, missing },
      )
    }
    return { name: providerName, provider }
  }

  /** @param {string} presetId */
  async requirePresetReady(presetId) {
    const presets = this.ctx.get('agentPresets')
    if (presets === undefined) {
      throw new TeamError(
        `Role preset "${presetId}" requires the agentPresets service, which is unavailable; the role composition cannot be enforced`,
        'TEAM_PRESET_UNAVAILABLE',
        { presetId },
      )
    }
    let preset
    try {
      preset = await presets.resolve(presetId)
    } catch (error) {
      throw new TeamError(
        `Role preset "${presetId}" is unavailable: ${messageOf(error)}`,
        'TEAM_PRESET_UNAVAILABLE',
        { presetId },
      )
    }
    if (preset?.broken !== undefined) {
      throw new TeamError(
        `Role preset "${presetId}" is broken: ${preset.broken}`,
        'TEAM_PRESET_BROKEN',
        { presetId },
      )
    }
    return preset
  }

  /**
   * Start one member and wait for its structured result. All limit checks are
   * made synchronously through the ledger before startActivation is called.
   * @param {object} request
   * @param {any} exec
   */
  async runMember({ role, taskId, prompt, contextMode, presetId, label, exec, root }) {
    const childId = randomUUID()
    const reservation = this.ledger.reserve({
      rootId: root.id,
      memberId: childId,
      estimatedTokens: prompt.estimatedTokens + this.config.memberTokenOverhead,
      kind: role.id,
      maxMembers: this.config.maxMembers,
      maxConcurrent: this.config.maxConcurrent,
      tokenBudget: this.config.tokenBudget,
    })
    const member = {
      childId,
      rootId: root.id,
      roleId: role.id,
      role,
      contextMode,
      rootAgent: root,
      agent: undefined,
      boundary: undefined,
      toolCalls: [],
      toolResults: new Map(),
      usageTokens: 0,
      chargedTokens: 0,
    }
    this.members.set(childId, member)
    let activation
    let established = false
    try {
      if (presetId !== undefined) await this.requirePresetReady(presetId)
      activation = await this.ctx.subagents.startActivation({
        provider: contextMode === 'fork' ? this.config.forkProvider : this.config.spawnProvider,
        label,
        childId,
        prompt: [{ type: 'text', text: prompt.text }],
        parent: exec.agent,
        signal: exec.signal,
        outputSchema: role.outputSchema,
        maxDepth: this.config.maxSubagentDepth,
        delivery: 'caller',
        ...(presetId === undefined ? {} : { agentPreset: presetId }),
      })
      established = true
      const result = await activation.result
      this.collectChildEvidence(member)
      return { activation, member, result, established }
    } catch (error) {
      throw error
    } finally {
      if (activation !== undefined) {
        try {
          await activation.dispose()
        } catch (error) {
          this.ctx.logger?.warn?.(`team orchestrator: member "${childId}" teardown failed: ${messageOf(error)}`)
        }
      }
      this.members.delete(childId)
      this.ledger.finishReservation(reservation, { established })
    }
  }

  /**
   * Public orchestration entry point behind dispatch_task.
   * @param {Record<string, any>} request
   * @param {{ agent?: any, signal: AbortSignal, callId?: string }} exec
   */
  async dispatchTask(request, exec) {
    const root = this.requireLead(exec.agent, TOOL_NAMES.dispatch)
    assertOnlyKeys(request, DISPATCH_ARG_KEYS, TOOL_NAMES.dispatch)
    const role = this.roles.getDispatchRole(request.role)
    const roleArgs = [
      'role',
      'taskId',
      ...Object.keys(role.inputs),
      'dependsOn',
      'contextMode',
      'needsParentContext',
    ]
    assertOnlyKeys(request, roleArgs, TOOL_NAMES.dispatch)
    const taskId = validateTaskId(request.taskId)
    if (this.ledger.hasTask(root.id, taskId)) {
      throw new TeamError(`Task id "${taskId}" already exists for this Team Lead`, 'TEAM_TASK_DUPLICATE', { taskId })
    }
    const rawInputs = Object.fromEntries(Object.keys(role.inputs).map(key => [key, request[key]]))
    const inputs = this.roles.validateInputs(role, rawInputs)
    const context = this.roles.validateContextMode(role, request.contextMode, request.needsParentContext)
    const dependencies = this.roles.validateDependencies(
      role,
      request.dependsOn,
      dependencyId => this.ledger.getTask(root.id, dependencyId),
    )
    const presetId = this.roles.presetIdFor(role, context.contextMode)
    this.requireProvider(context.contextMode, { needsPreset: presetId !== undefined })
    const prompt = this.roles.buildPrompt({
      role,
      taskId,
      inputs,
      dependencies,
      contextMode: context.contextMode,
    })
    // Capture the workspace baseline before the member starts editing. If git
    // or the workspace is unavailable this fails closed before a child exists.
    this.ensureBaseline(root)
    const execution = await this.runMember({
      role,
      taskId,
      prompt,
      contextMode: context.contextMode,
      presetId,
      // The subagent catalog keeps this label; the client team monitor parses
      // "role:taskId" to display each member's role and task.
      label: `${role.id}:${taskId}`,
      exec,
      root,
    })
    const { result, member } = execution
    if (result.stopReason !== 'completed') {
      throw new TeamError(
        `Role ${role.id} task "${taskId}" ended with stopReason "${result.stopReason}"${result.diagnostic ? `: ${excerpt(result.diagnostic, 2_000)}` : ''}`,
        'TEAM_OUTPUT_INVALID',
        { role: role.id, taskId, stopReason: result.stopReason },
      )
    }
    if (result.structured === undefined) {
      throw new TeamError(
        `Role ${role.id} task "${taskId}" finished without structured output; the task did not satisfy its output schema`,
        'TEAM_OUTPUT_INVALID',
        { role: role.id, taskId },
      )
    }
    const output = this.roles.validateOutput(role, result.structured)
    const dshViolations = validateJsonSchemaValue(role.outputSchema, output, '')
    if (dshViolations.length > 0) {
      throw new TeamError(
        `Role ${role.id} output failed DSH schema validation: ${dshViolations.join('; ')}`,
        'TEAM_OUTPUT_INVALID',
        { role: role.id, violations: dshViolations },
      )
    }
    if (member.boundary === undefined) {
      throw new TeamError(
        `Role ${role.id} finished without a verified tool boundary; the member result is not accepted`,
        'TEAM_TOOL_BOUNDARY_UNVERIFIED',
        { role: role.id, taskId },
      )
    }
    const outcome = this.roles.outcomeOf(role, output)
    const record = {
      taskId,
      role: role.id,
      childId: member.childId,
      outcome,
      taskStatus: 'completed',
      output,
      dependsOn: dependencies.map(dep => dep.taskId),
      contextMode: context.contextMode,
      boundary: member.boundary,
    }
    this.ledger.recordTask(root.id, record)
    return {
      taskId,
      role: role.id,
      outcome,
      taskStatus: 'completed',
      childId: member.childId,
      contextMode: context.contextMode,
      visibleTools: member.boundary.visibleTools,
      allowedTools: member.boundary.allowedTools,
      dependsOn: record.dependsOn,
      output,
    }
  }

  /**
   * Public orchestration entry point behind review_agent.
   * @param {Record<string, any>} request
   * @param {{ agent?: any, signal: AbortSignal, callId?: string }} exec
   */
  async reviewChange(request, exec) {
    const root = this.requireLead(exec.agent, TOOL_NAMES.review)
    const role = this.roles.get(ROLE_IDS.reviewer)
    assertOnlyKeys(request, REVIEW_ARG_KEYS, TOOL_NAMES.review)
    const taskId = validateTaskId(request.taskId)
    const rawInputs = Object.fromEntries(Object.keys(role.inputs).map(key => [key, request[key]]))
    const inputs = this.roles.validateInputs(role, rawInputs)
    const context = this.roles.validateContextMode(role, 'spawn', false)
    const dependencies = this.roles.validateDependencies(
      role,
      request.dependsOn,
      dependencyId => this.ledger.getTask(root.id, dependencyId),
    )
    const latestTask = this.ledger.latestTask(root.id)
    if (latestTask === undefined) {
      throw new TeamError(
        'review_agent requires at least one completed implementation task',
        'TEAM_DEPENDENCY_UNSATISFIED',
      )
    }
    if (!dependencies.some(dep => dep.taskId === latestTask.taskId)) {
      throw new TeamError(
        `review_agent must review the latest completed task "${latestTask.taskId}"; add it to dependsOn so the review covers the current implementation`,
        'TEAM_REVIEW_LATEST_TASK_REQUIRED',
        { latestTaskId: latestTask.taskId },
      )
    }
    const presetId = this.roles.presetIdFor(role, context.contextMode)
    this.requireProvider(context.contextMode, { needsPreset: true })
    // Bind the review to the real workspace tree as it is before the reviewer
    // starts. Runtime evidence is generated from this snapshot and is
    // authoritative data; implementer summaries/notes never enter the prompt.
    const baseline = this.requireBaseline(root)
    const before = this.snapshotWorkspace(baseline)
    const verification = this.matchingVerificationEvidence(root, before)
    const prompt = this.roles.buildPrompt({
      role,
      taskId,
      inputs,
      dependencies,
      contextMode: context.contextMode,
      runtimeEvidence: {
        workspaceRoot: baseline.workspaceRoot,
        treeHash: before.treeHash,
        baseTreeHash: before.baseTreeHash,
        diffHash: before.diffHash,
        changedFiles: before.changedFiles,
        existingChangedFiles: before.existingChangedFiles,
        changedFilesTruncated: before.changedFilesTruncated,
        totalChangedFiles: before.totalChangedFiles,
        diffText: before.diffText,
        verification,
      },
    })
    const execution = await this.runMember({
      role,
      taskId,
      prompt,
      contextMode: context.contextMode,
      presetId,
      label: `${role.id}:${taskId}`,
      exec,
      root,
    })
    const { result, member } = execution
    // Recapture the workspace after the reviewer settles. Any change to the
    // current tree, baseline, or cumulative diff while reviewing rejects the
    // review rather than recording evidence for a state that was not judged.
    const after = this.snapshotWorkspace(baseline)
    if (
      after.treeHash !== before.treeHash
      || after.baseTreeHash !== before.baseTreeHash
      || after.diffHash !== before.diffHash
    ) {
      throw new TeamError(
        `Review rejected: the workspace tree changed while the reviewer was running (before treeHash ${before.treeHash}, after treeHash ${after.treeHash}). The review verdict does not describe the current workspace; rerun verification and review on a stable tree.`,
        'TEAM_REVIEW_WORKSPACE_CHANGED',
        {
          taskId,
          before: { treeHash: before.treeHash, baseTreeHash: before.baseTreeHash, diffHash: before.diffHash },
          after: { treeHash: after.treeHash, baseTreeHash: after.baseTreeHash, diffHash: after.diffHash },
        },
      )
    }
    if (result.stopReason !== 'completed') {
      throw new TeamError(
        `Reviewer task "${taskId}" ended with stopReason "${result.stopReason}"${result.diagnostic ? `: ${excerpt(result.diagnostic, 2_000)}` : ''}`,
        'TEAM_OUTPUT_INVALID',
        { role: role.id, taskId, stopReason: result.stopReason },
      )
    }
    if (result.structured === undefined) {
      throw new TeamError(
        `Reviewer task "${taskId}" finished without structured output; the review is not valid evidence`,
        'TEAM_OUTPUT_INVALID',
        { role: role.id, taskId },
      )
    }
    const output = this.roles.validateOutput(role, result.structured)
    const dshViolations = validateJsonSchemaValue(role.outputSchema, output, '')
    if (dshViolations.length > 0) {
      throw new TeamError(
        `Reviewer output failed DSH schema validation: ${dshViolations.join('; ')}`,
        'TEAM_OUTPUT_INVALID',
        { role: role.id, violations: dshViolations },
      )
    }
    if (member.boundary === undefined) {
      throw new TeamError(
        'Reviewer finished without a verified read-only tool boundary; the review is rejected',
        'TEAM_TOOL_BOUNDARY_UNVERIFIED',
        { taskId },
      )
    }
    const boundaryExtras = member.boundary.visibleTools.filter(name =>
      !REVIEWER_EFFECTIVE_TOOLS.includes(name) && !RUNTIME_INJECTED_VISIBLE_TOOLS.includes(name))
    if (boundaryExtras.length > 0) {
      throw new TeamError(
        `Reviewer tool boundary contains disallowed tool(s): ${boundaryExtras.join(', ')}; the review is rejected`,
        'TEAM_REVIEW_AUDIT_FAILED',
        { boundaryExtras },
      )
    }
    const usedTools = [...new Set(member.toolCalls.map(call => call.name))].sort()
    const illegalTools = usedTools.filter(name => !REVIEWER_EFFECTIVE_TOOLS.includes(name))
    if (illegalTools.length > 0) {
      throw new TeamError(
        `Reviewer called tool(s) outside the read-only contract: ${illegalTools.join(', ')}; the review is rejected`,
        'TEAM_REVIEW_AUDIT_FAILED',
        { illegalTools, usedTools },
      )
    }
    const coverage = auditReadCoverage({
      toolCalls: member.toolCalls,
      existingChangedFiles: before.existingChangedFiles,
      workspaceRoot: baseline.workspaceRoot,
    })
    let inspectedFiles
    if (coverage.requiresChangedFileRead) {
      if (!coverage.covered) {
        throw new TeamError(
          `Reviewer returned a verdict without reading any existing changed file. The cumulative diff contains ${coverage.existingChangedFiles.length} existing changed file(s); at least one read call must target one of them (for example ${coverage.existingChangedFiles.slice(0, 5).join(', ')}). Calling glob/grep alone or reading only unrelated/deleted files is not sufficient inspection evidence.`,
          'TEAM_REVIEW_AUDIT_FAILED',
          {
            usedTools,
            inspectedFiles: coverage.inspectedFiles,
            existingChangedFiles: coverage.existingChangedFiles.slice(0, 100),
            readTargets: coverage.readTargets.slice(0, 100),
          },
        )
      }
      inspectedFiles = coverage.inspectedFiles
    } else {
      if (!coverage.successfulInspection) {
        throw new TeamError(
          'Reviewer returned a verdict without a successful read, glob, or grep call; inspection is required before a review counts as evidence',
          'TEAM_REVIEW_AUDIT_FAILED',
          { usedTools },
        )
      }
      inspectedFiles = []
    }
    const diffTruncated = prompt.evidence?.diffTruncated === true
    const verificationRunId = prompt.evidence?.verificationIncluded === true
      && typeof prompt.evidence.verificationRunId === 'string'
      ? prompt.evidence.verificationRunId
      : undefined
    const reviewId = `${REVIEW_ID_PREFIX}${randomUUID()}`
    return {
      reviewId,
      taskId,
      verdict: output.verdict,
      summary: output.summary,
      findings: output.findings,
      reviewerChildId: member.childId,
      reviewerTools: usedTools,
      readOnlyAudit: true,
      reviewedTaskIds: dependencies.map(dep => dep.taskId),
      latestTaskId: latestTask.taskId,
      reviewerPreset: presetId,
      visibleTools: member.boundary.visibleTools,
      treeHash: before.treeHash,
      baseTreeHash: before.baseTreeHash,
      diffHash: before.diffHash,
      changedFiles: before.changedFiles,
      inspectedFiles,
      diffTruncated,
      ...(verificationRunId === undefined ? {} : { verificationRunId }),
      output,
    }
  }

  /**
   * Public entry point behind run_verification.
   * @param {Record<string, any>} request
   * @param {{ agent?: any, signal: AbortSignal, callId?: string }} exec
   */
  async runVerification(request, exec) {
    const root = this.requireLead(exec.agent, TOOL_NAMES.verify)
    assertOnlyKeys(request, VERIFY_ARG_KEYS, TOOL_NAMES.verify)
    const command = optionalBoundedString(request.command, VERIFICATION_COMMAND_MAX_CHARS, 'command', true)
    const workdir = optionalBoundedString(request.workdir, VERIFICATION_WORKDIR_MAX_CHARS, 'workdir')
    const label = optionalBoundedString(request.label, VERIFICATION_LABEL_MAX_CHARS, 'label')
    validateVerificationCommand(command, this.guardConfig.testCommandPatterns)
    // Fail closed before running anything if the workspace, git, or the
    // dispatch-captured baseline is unavailable. The result is bound to the
    // post-run tree state captured in verificationResult.
    const baseline = this.requireBaseline(root)
    const verificationWorkdir = this.resolveVerificationWorkdir(baseline.workspaceRoot, workdir)
    const shellName = this.resolveShellTool(exec.agent)
    const shellArgs = {
      command,
      description: label ?? 'Run verification tests',
      timeoutMs: this.config.verificationTimeoutMs,
      run_in_background: false,
      workdir: verificationWorkdir,
    }
    const runId = `${VERIFICATION_ID_PREFIX}${randomUUID()}`
    const startedAt = Date.now()
    let shellResult
    try {
      const batch = await this.ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: `team-verify-${randomUUID()}`,
          name: shellName,
          arguments: JSON.stringify(shellArgs),
        }],
        signal: exec.signal,
        agent: root,
      })
      shellResult = batch.results[0]?.result
    } catch (error) {
      if (exec.signal?.aborted) throw error
      return this.verificationResult({
        runId,
        status: 'error',
        exitCode: null,
        timedOut: false,
        signal: null,
        command,
        workdir: verificationWorkdir,
        label,
        output: `Could not run the test command through ${shellName}: ${excerpt(messageOf(error), VERIFICATION_OUTPUT_MAX_CHARS)}`,
        shellTool: shellName,
        startedAt,
        baseline,
      })
    }
    if (shellResult === undefined) {
      return this.verificationResult({
        runId,
        status: 'error',
        exitCode: null,
        timedOut: false,
        signal: null,
        command,
        workdir: verificationWorkdir,
        label,
        output: 'The host shell returned no result.',
        shellTool: shellName,
        startedAt,
        baseline,
      })
    }
    if (shellResult.isError === true) {
      const errorMessage = contentText(shellResult.content)
        || shellResult.error?.message
        || 'The host shell reported an error.'
      return this.verificationResult({
        runId,
        status: 'error',
        exitCode: null,
        timedOut: false,
        signal: null,
        command,
        workdir: verificationWorkdir,
        label,
        output: excerpt(errorMessage, VERIFICATION_OUTPUT_MAX_CHARS),
        shellTool: shellName,
        startedAt,
        baseline,
      })
    }
    const value = shellResult.value
    if (!isPlainObject(value)) {
      return this.verificationResult({
        runId,
        status: 'error',
        exitCode: null,
        timedOut: false,
        signal: null,
        command,
        workdir: verificationWorkdir,
        label,
        output: 'The host shell returned an unexpected result shape.',
        shellTool: shellName,
        startedAt,
        baseline,
      })
    }
    const kind = value.kind
    const exitCode = kind === 'foreground' && Number.isInteger(value.exitCode) ? value.exitCode : null
    const timedOut = value.timedOut === true || (kind !== undefined && kind !== 'foreground')
    const signal = typeof value.signal === 'string' ? value.signal : null
    const aborted = value.aborted === true
    const stopped = typeof value.stopped === 'string' ? value.stopped : undefined
    const sandbox = isPlainObject(value.sandbox) ? value.sandbox : undefined
    const sandboxDenied = sandbox?.denied === true || sandbox?.runnerFailed === true
    const stdout = typeof value.stdout?.text === 'string' ? value.stdout.text : ''
    const stderr = typeof value.stderr?.text === 'string' ? value.stderr.text : ''
    const passed = kind === 'foreground'
      && exitCode === 0
      && !timedOut
      && !aborted
      && signal === null
      && stopped === undefined
      && !sandboxDenied
    const status = passed ? 'passed' : (kind === 'foreground' ? 'failed' : 'error')
    const parts = []
    if (stdout.length > 0) parts.push(stdout)
    if (stderr.length > 0) parts.push(`[stderr]\n${stderr}`)
    if (sandbox instanceof Object && sandboxDenied) parts.push(`[sandbox denied or failed in mode ${String(sandbox.mode ?? 'unknown')}]`)
    if (timedOut) parts.push('[timed out or not a foreground result]')
    if (signal !== null) parts.push(`[killed by signal: ${signal}]`)
    if (stopped !== undefined) parts.push(`[stopped: ${stopped}]`)
    if (kind !== undefined && kind !== 'foreground') parts.push(`[shell result kind: ${String(kind)}]`)
    const output = parts.length > 0 ? parts.join('\n') : '(no output)'
    return this.verificationResult({
      runId,
      status,
      exitCode,
      timedOut,
      signal,
      command,
      workdir: verificationWorkdir,
      label,
      output,
      shellTool: shellName,
      startedAt,
      baseline,
    })
  }

  /** @param {any} agent */
  resolveShellTool(agent) {
    const preferred = process.platform === 'win32' ? ['pwsh', 'bash'] : ['bash', 'pwsh']
    for (const name of preferred) {
      try {
        if (this.ctx.tools.get(name, agent) !== undefined) return name
      } catch {
        // Fall through to the next shell candidate.
      }
    }
    throw new TeamError(
      'run_verification needs the host pwsh or bash tool in the Team Lead tool surface; no shell tool is available in this composition',
      'TEAM_SHELL_UNAVAILABLE',
    )
  }

  verificationResult({ runId, status, exitCode, timedOut, signal, command, workdir, label, output, shellTool, startedAt, baseline }) {
    // Capture the post-run workspace state synchronously. A capture failure
    // throws from here, so no unbound verification result is ever recorded.
    const treeState = this.workspaceEvidence.snapshot(baseline.workspaceRoot, { baseTreeHash: baseline.baseTreeHash })
    return {
      runId,
      status,
      passed: status === 'passed',
      exitCode,
      timedOut,
      signal,
      command,
      ...(workdir === undefined ? {} : { workdir }),
      ...(label === undefined ? {} : { label }),
      durationMs: Math.max(0, Date.now() - startedAt),
      output: truncateOutput(output, VERIFICATION_OUTPUT_MAX_CHARS),
      shellTool,
      treeHash: treeState.treeHash,
      baseTreeHash: treeState.baseTreeHash,
      diffHash: treeState.diffHash,
    }
  }

  /**
   * Public entry point behind merge_change. The monotonic guard runs before
   * this body; this method re-checks the same evidence for direct service
   * callers and returns the verified evidence identifiers.
   * @param {Record<string, any>} request
   * @param {{ agent?: any, signal: AbortSignal, callId?: string }} exec
   */
  authorizeMerge(request, exec) {
    const root = this.requireLead(exec.agent, TOOL_NAMES.merge)
    assertOnlyKeys(request, MERGE_ARG_KEYS, TOOL_NAMES.merge)
    const changeId = validateTaskId(request.changeId, 'changeId')
    const targetBranch = optionalBoundedString(request.targetBranch, 200, 'targetBranch')
    const summary = optionalBoundedString(request.summary, 2_000, 'summary')
    const analysis = this.analyzeMergeForAgent(root, {
      currentCallId: exec.callId,
      currentTool: TOOL_NAMES.merge,
      currentArgs: request,
    })
    if (!analysis.applicable || !analysis.allowed) {
      throw new TeamError(
        analysis.reason ?? 'Merge evidence is incomplete',
        analysis.code ?? 'TEAM_MERGE_BLOCKED',
      )
    }
    const evidence = analysis.evidence
    if (typeof evidence.treeHash !== 'string' || typeof evidence.baseTreeHash !== 'string') {
      throw new TeamError(
        'Merge blocked: merge authorization requires verified workspace tree hashes.',
        'MERGE_TREE_UNAVAILABLE',
      )
    }
    return {
      status: 'merge-authorized',
      changeId,
      ...(targetBranch === undefined ? {} : { targetBranch }),
      ...(summary === undefined ? {} : { summary }),
      reviewId: evidence.reviewId,
      verificationRunId: evidence.verificationRunId,
      latestTaskId: evidence.latestTaskId,
      reviewedTaskIds: evidence.reviewedTaskIds,
      treeHash: evidence.treeHash,
      baseTreeHash: evidence.baseTreeHash,
      note: 'Evidence gate passed for this workspace tree. This tool records merge authorization only and does not run git; any actual merge/commit tool or git command is guarded by the same evidence and current-tree check.',
    }
  }

  // ---------------------------------------------------------------------------
  // Tool definitions
  // ---------------------------------------------------------------------------

  teamRolesTool() {
    return defineTool({
      name: TOOL_NAMES.roles,
      description: 'List the software-team roles, their required inputs and dependencies, their enforced tool sets, the current hard limits, and the active delegation mode. Read-only.',
      parameters: {},
      host: 'independent',
      isConcurrencySafe: () => true,
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            limits: { type: 'json', required: true },
            roles: { type: 'array', items: { type: 'json' }, required: true },
            text: { type: 'string', required: true },
          },
        },
        render: (_args, value) => textBlock(value.text),
      },
      execute: async () => {
        return this.roleContractResult()
      },
    })
  }

  roleContractResult() {
    const limits = this.getLimits()
    const roles = this.roles.listSummaries()
    const lines = [
      `Delegation mode: ${limits.delegationMode}.`,
      `Hard limits: maxMembers=${limits.maxMembers}, maxConcurrent=${limits.maxConcurrent}, tokenBudget=${limits.tokenBudget}, memberTokenOverhead=${limits.memberTokenOverhead}, maxPayloadChars=${limits.maxPayloadChars}.`,
      '',
      'Roles:',
      ...roles.map((role) => {
        const required = role.requiredInputs.join(', ') || '(none)'
        const optional = role.optionalInputs.join(', ') || '(none)'
        const deps = role.dependencies.length === 0
          ? 'none'
          : role.dependencies.map(dep => `${dep.role} (${dep.acceptedOutcomes.join('/')})`).join(', ')
        return [
          `- ${role.id}: ${role.description}`,
          `  dispatchable=${String(role.dispatchable)}; required inputs: ${required}; optional inputs: ${optional}; dependencies: ${deps}; context modes: ${role.allowedContextModes.join(', ')}.`,
          `  tools: ${role.allowedTools.join(', ')}; outcome field: ${role.outcomeField} (${role.acceptedOutcomes.join('/')}).`,
        ].join('\n')
      }),
      '',
      'Workflow: dispatch_task (implementer) -> optional dispatch_task (tester) -> run_verification -> review_agent (after the final verification) -> merge_change. Direct built-in subagent/workflow tools are denied; merge/commit shell commands and protected tools require fresh test evidence followed by an independent review after the last code change. Evidence is bound to the real workspace tree: dispatch_task captures a baseline before the member edits, run_verification binds its result to the post-run tree, the blind reviewer must read an existing changed file when the diff contains one, and any edit after verification or during review invalidates the evidence. Workspace tree evidence requires git and uses a temporary shadow repository that does not modify the workspace.',
    ]
    return { limits, roles, text: lines.join('\n') }
  }

  dispatchTaskTool() {
    return defineTool({
      name: TOOL_NAMES.dispatch,
      description:
        'Create one software-team member (implementer or tester) and wait for its structured result. '
        + 'Members get a clean spawn context by default; fork is only for a task that explicitly needs the parent\'s completed turns. '
        + 'Hard limits (maxMembers, maxConcurrent, tokenBudget) are enforced before creation; tester requires a completed implementer dependency. '
        + 'Direct built-in subagent/workflow creation is disabled while this orchestrator is active. '
        + 'Before the member starts editing, the workspace tree baseline is captured through git in a temporary shadow repository; if git or the workspace directory is unavailable the dispatch fails closed.',
      parameters: {
        role: {
          type: 'string',
          enum: [ROLE_IDS.implementer, ROLE_IDS.tester],
          required: true,
          description: 'Member role. Reviewers are started only through review_agent.',
        },
        taskId: { type: 'string', required: true, description: 'Unique task id in this Team Lead session; later tasks depend on it.' },
        taskSpec: { type: 'string', required: true, description: 'The complete, scoped task and relevant interfaces.' },
        interfaces: { type: 'string', description: 'Relevant interface definitions, if any.' },
        completionCriteria: { type: 'string', required: true, description: 'Concrete criteria the member must satisfy.' },
        focus: { type: 'string', description: 'Tester only: optional focus for the test pass.' },
        dependsOn: {
          type: 'array',
          items: { type: 'string' },
          description: 'Completed task ids whose compact artifacts enter the member payload. Tester requires a completed implementer task.',
        },
        contextMode: {
          type: 'string',
          enum: ['spawn', 'fork'],
          description: 'Default spawn (clean context, minimal payload). fork only when the task explicitly needs the parent\'s completed turns.',
        },
        needsParentContext: {
          type: 'boolean',
          description: 'Set true only with contextMode "fork" to declare that the task needs the parent\'s completed turns. Never set for a clean spawn.',
        },
      },
      host: 'independent',
      isConcurrencySafe: () => true,
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            taskId: { type: 'string', required: true },
            role: { type: 'string', enum: [ROLE_IDS.implementer, ROLE_IDS.tester], required: true },
            outcome: { type: 'string', required: true },
            taskStatus: { type: 'string', enum: ['completed'], required: true },
            childId: { type: 'string', required: true },
            contextMode: { type: 'string', enum: ['spawn', 'fork'], required: true },
            visibleTools: { type: 'array', items: { type: 'string' }, required: true },
            allowedTools: { type: 'array', items: { type: 'string' }, required: true },
            dependsOn: { type: 'array', items: { type: 'string' }, required: true },
            output: { type: 'json', required: true },
          },
        },
        render: (_args, value) => textBlock([
          `Task ${value.taskId} (${value.role}) finished with outcome "${value.outcome}" and taskStatus "${value.taskStatus}".`,
          `child: ${value.childId}; context: ${value.contextMode}; tools: ${value.visibleTools.join(', ') || '(none)'}`,
          renderRoleOutput(value.output, value.role),
        ].filter(Boolean).join('\n')),
        presentationMeta: (_args, value) => ({
          kind: META_KINDS.dispatch,
          version: EVIDENCE_VERSION,
          taskId: value.taskId,
          role: value.role,
          outcome: value.outcome,
          taskStatus: value.taskStatus,
          childId: value.childId,
        }),
      },
      execute: async (args, exec) => {
        try {
          return await this.dispatchTask(args, exec)
        } catch (error) {
          throw asHarnessError(error)
        }
      },
    })
  }

  reviewAgentTool() {
    return defineTool({
      name: TOOL_NAMES.review,
      description:
        'Start an independent read-only reviewer and wait for its structured verdict. '
        + 'The reviewer always uses a fresh spawn context and is restricted to read, glob, and grep; it cannot modify files, run tests, merge, or review itself. '
        + 'The review is blind: implementer summaries and notes are withheld, and the prompt receives the runtime-generated cumulative diff, changed-file list, Lead task criteria, and verification evidence only when it matches the current workspace tree. '
        + 'dependsOn must include the latest completed task and at least one completed implementer task. A failed read-only audit, a workspace change during review, or missing inspection rejects the evidence; when existing changed files are present, at least one read call must target one of them. For merge evidence, this review must follow the latest run_verification and be followed by no code-changing call. Counts toward maxMembers, maxConcurrent, and tokenBudget.',
      parameters: {
        taskId: { type: 'string', required: true, description: 'Unique review task id.' },
        taskSpec: { type: 'string', required: true, description: 'The task the implementation was meant to satisfy.' },
        interfaces: { type: 'string', description: 'Relevant interface definitions, if any.' },
        completionCriteria: { type: 'string', required: true, description: 'Criteria the review must judge.' },
        focus: { type: 'string', description: 'Optional review focus.' },
        dependsOn: {
          type: 'array',
          items: { type: 'string' },
          required: true,
          description: 'Completed task ids to review; must include the latest completed task and a completed implementer task.',
        },
      },
      host: 'independent',
      isConcurrencySafe: () => true,
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            reviewId: { type: 'string', required: true },
            taskId: { type: 'string', required: true },
            verdict: { type: 'string', enum: ['pass', 'changes_requested'], required: true },
            summary: { type: 'string', required: true },
            findings: { type: 'json', required: true },
            reviewerChildId: { type: 'string', required: true },
            reviewerTools: { type: 'array', items: { type: 'string' }, required: true },
            readOnlyAudit: { type: 'boolean', required: true },
            reviewedTaskIds: { type: 'array', items: { type: 'string' }, required: true },
            latestTaskId: { type: 'string', required: true },
            reviewerPreset: { type: 'string', required: true },
            visibleTools: { type: 'array', items: { type: 'string' }, required: true },
            treeHash: { type: 'string', required: true },
            baseTreeHash: { type: 'string', required: true },
            diffHash: { type: 'string', required: true },
            changedFiles: { type: 'array', items: { type: 'string' }, required: true },
            inspectedFiles: { type: 'array', items: { type: 'string' }, required: true },
            diffTruncated: { type: 'boolean', required: true },
            verificationRunId: { type: 'string' },
            output: { type: 'json', required: true },
          },
        },
        render: (_args, value) => textBlock([
          `Review ${value.reviewId} for ${value.taskId}: verdict "${value.verdict}".`,
          `reviewer: ${value.reviewerChildId}; tools used: ${value.reviewerTools.join(', ') || '(none)'}; reviewed tasks: ${value.reviewedTaskIds.join(', ')}`,
          `tree: ${value.treeHash} (baseline ${value.baseTreeHash}); diff: ${value.diffHash}${value.diffTruncated ? ' (truncated in reviewer prompt)' : ''}; changed files: ${value.changedFiles.length}; inspected changed files: ${value.inspectedFiles.join(', ') || '(none)'}`,
          renderRoleOutput(value.output, ROLE_IDS.reviewer),
        ].filter(Boolean).join('\n')),
        presentationMeta: (_args, value) => ({
          kind: META_KINDS.review,
          version: EVIDENCE_VERSION,
          reviewId: value.reviewId,
          taskId: value.taskId,
          verdict: value.verdict,
          reviewerChildId: value.reviewerChildId,
          reviewerTools: value.reviewerTools,
          readOnlyAudit: value.readOnlyAudit,
          reviewedTaskIds: value.reviewedTaskIds,
          latestTaskId: value.latestTaskId,
          reviewerPreset: value.reviewerPreset,
          treeHash: value.treeHash,
          baseTreeHash: value.baseTreeHash,
          diffHash: value.diffHash,
          changedFiles: value.changedFiles,
          inspectedFiles: value.inspectedFiles,
          diffTruncated: value.diffTruncated,
          ...(typeof value.verificationRunId === 'string' ? { verificationRunId: value.verificationRunId } : {}),
        }),
      },
      execute: async (args, exec) => {
        try {
          return await this.reviewChange(args, exec)
        } catch (error) {
          throw asHarnessError(error)
        }
      },
    })
  }

  runVerificationTool() {
    return defineTool({
      name: TOOL_NAMES.verify,
      description:
        'Run the current test command through the host shell and record its exit code as merge-gate evidence in the Team Lead session log. '
        + 'Only one simple command matching the configured testCommandPatterns is accepted; shell control operators and redirection are rejected. A failed or timed-out run also records evidence and blocks merge until a later run passes. '
        + 'The result is bound to the post-run workspace tree state (treeHash, baseline baseTreeHash, cumulative diffHash); if the workspace tree state cannot be captured the tool fails instead of recording unbound evidence. Only the Team Lead may call this tool.',
      parameters: {
        command: { type: 'string', required: true, description: 'The test command to run; must match a configured test command pattern.' },
        workdir: { type: 'string', description: 'Optional working directory. Relative paths resolve from the session workspace; paths outside the workspace are rejected. Test evidence is always bound to the workspace tree.' },
        label: { type: 'string', description: 'Optional short label for the verification run.' },
      },
      host: 'independent',
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            runId: { type: 'string', required: true },
            status: { type: 'string', enum: ['passed', 'failed', 'error'], required: true },
            passed: { type: 'boolean', required: true },
            exitCode: { oneOf: [{ type: 'integer' }, { type: 'null' }], required: true },
            timedOut: { type: 'boolean', required: true },
            signal: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            command: { type: 'string', required: true },
            workdir: { type: 'string' },
            label: { type: 'string' },
            durationMs: { type: 'number', required: true },
            output: { type: 'string', required: true },
            shellTool: { type: 'string', required: true },
            treeHash: { type: 'string', required: true },
            baseTreeHash: { type: 'string', required: true },
            diffHash: { type: 'string', required: true },
          },
        },
        render: (_args, value) => textBlock([
          `Verification ${value.runId}: status "${value.status}", exitCode ${value.exitCode === null ? 'null' : String(value.exitCode)}, timedOut ${String(value.timedOut)}.`,
          `command: ${value.command}`,
          `tree: ${value.treeHash} (baseline ${value.baseTreeHash}); diff: ${value.diffHash}`,
          `output:\n${value.output}`,
        ].join('\n')),
        presentationMeta: (_args, value) => ({
          kind: META_KINDS.verification,
          version: EVIDENCE_VERSION,
          runId: value.runId,
          status: value.status,
          passed: value.passed,
          exitCode: value.exitCode,
          timedOut: value.timedOut,
          command: value.command,
          shellTool: value.shellTool,
          ...(typeof value.workdir === 'string' ? { workdir: value.workdir } : {}),
          treeHash: value.treeHash,
          baseTreeHash: value.baseTreeHash,
          diffHash: value.diffHash,
          outputExcerpt: excerpt(String(value.output ?? ''), VERIFICATION_META_OUTPUT_MAX_CHARS),
        }),
      },
      execute: async (args, exec) => {
        try {
          return await this.runVerification(args, exec)
        } catch (error) {
          throw asHarnessError(error)
        }
      },
    })
  }

  mergeChangeTool() {
    return defineTool({
      name: TOOL_NAMES.merge,
      description:
        'Authorize a merge for the reviewed change. A monotonic context guard checks the session log for a passing run_verification, a later passing independent review_agent, no code-changing call after that evidence, and review coverage of the latest completed task. '
        + 'The guard also captures the current workspace tree and requires verification and review evidence to carry matching treeHash, baseTreeHash, and diffHash; missing, legacy, stale-tree, or unavailable-tree evidence is denied. '
        + 'Denied calls never execute. This tool records authorization only and does not run git; actual merge/commit tools and git merge/commit/push shell commands are guarded by the same evidence gate. Only the Team Lead may call it.',
      parameters: {
        changeId: { type: 'string', required: true, description: 'Latest completed task id; must match the reviewed task.' },
        targetBranch: { type: 'string', description: 'Optional target branch recorded in the authorization.' },
        summary: { type: 'string', description: 'Optional short merge summary recorded in the authorization.' },
      },
      host: 'independent',
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            status: { type: 'string', enum: ['merge-authorized'], required: true },
            changeId: { type: 'string', required: true },
            targetBranch: { type: 'string' },
            summary: { type: 'string' },
            reviewId: { type: 'string', required: true },
            verificationRunId: { type: 'string', required: true },
            latestTaskId: { type: 'string', required: true },
            reviewedTaskIds: { type: 'array', items: { type: 'string' }, required: true },
            treeHash: { type: 'string', required: true },
            baseTreeHash: { type: 'string', required: true },
            note: { type: 'string', required: true },
          },
        },
        render: (_args, value) => textBlock([
          `Merge authorized for change "${value.changeId}" (latest task ${value.latestTaskId}).`,
          `verification: ${value.verificationRunId}; review: ${value.reviewId}; reviewed tasks: ${value.reviewedTaskIds.join(', ')}`,
          `tree: ${value.treeHash} (baseline ${value.baseTreeHash})`,
          value.note,
        ].join('\n')),
      },
      execute: async (args, exec) => {
        try {
          return this.authorizeMerge(args, exec)
        } catch (error) {
          throw asHarnessError(error)
        }
      },
    })
  }
}

export default TeamOrchestrator
