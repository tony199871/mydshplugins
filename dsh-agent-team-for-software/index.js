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
import { createOtelEmitter } from './lib/otel.js'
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
  CANCEL_ARG_KEYS,
  DISPATCH_ARG_KEYS,
  EXPORT_ARG_KEYS,
  EVIDENCE_VERSION,
  MERGE_ARG_KEYS,
  MAX_VERIFICATION_MATRIX_STEPS,
  MEMBER_COMMUNICATION_TOOLS,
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
import { auditReadCoverage, normalizeWorkspacePath } from './lib/review_audit.js'
import { ROLE_DEFINITIONS, RoleRegistry } from './lib/roles.js'
import { classifyMemberFailure } from './lib/retry_policy.js'
import { isPlainObject } from './lib/schema.js'
import { summarizeTeamEvents } from './lib/team_metrics.js'
import {
  acquireRootLease,
  buildRootState,
  evidenceDirectory,
  pruneStateCache,
  readRootState,
  resolveStateDir,
  rootStateFile,
  worktreesDirectory,
  writeRootState,
} from './lib/durable_state.js'
import {
  blockedDelegationDecision,
  guardDenial,
  roleToolDecision,
} from './lib/tool-policy.js'
import { sha256Hex, WorkspaceEvidenceStore } from './lib/workspace_evidence.js'
import {
  assertWritePathContained,
  defaultWriteScopesFor,
  normalizeWriteScopes,
  outOfScopeChangedFiles,
  scopesAllowEverything,
  writeScopesCanRunInParallel,
  writeScopeToolViolation,
} from './lib/write_scopes.js'

const DEFAULT_VERIFICATION_TIMEOUT_MS = 600_000
const DEFAULT_MAX_SUBAGENT_DEPTH = 1
const ISOLATION_MODES = Object.freeze(['shared', 'worktree'])
const DEFAULT_ISOLATION_MODE = 'shared'
const REVIEW_COVERAGE_MODES = Object.freeze(['any', 'all'])
const DEFAULT_REVIEW_COVERAGE = 'any'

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
  memberTimeoutMs: 1_800_000,
  maxMemberSteps: 200,
  maxMemberRetries: 0,
  memberPermissionPreset: '',
  isolationMode: DEFAULT_ISOLATION_MODE,
  reviewCoverage: DEFAULT_REVIEW_COVERAGE,
  requiredReviewPasses: 1,
  stateRetentionDays: 30,
  maxSubagentDepth: DEFAULT_MAX_SUBAGENT_DEPTH,
  stateDir: '',
  requireMergeApproval: true,
  spawnProvider: 'spawn',
  forkProvider: 'fork',
  protectedTools: [...DEFAULT_PROTECTED_TOOLS],
  protectedToolPattern: DEFAULT_PROTECTED_TOOL_PATTERN,
  readOnlyTools: [...DEFAULT_READ_ONLY_TOOLS],
  shellTools: [...DEFAULT_SHELL_TOOLS],
  testCommandPatterns: [...DEFAULT_TEST_COMMAND_PATTERNS],
  blockedDelegationTools: [...DEFAULT_BLOCKED_DELEGATION_TOOLS],
  presets: { ...DEFAULT_PRESET_IDS },
  reviewerPresets: [],
  reviewerModels: [],
  otelEndpoint: '',
  otelServiceName: 'dsh-agent-team-for-software',
  otelTimeoutMs: 2_000,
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
  stateDir: z.string().default(DEFAULT_CONFIG.stateDir),
  requireMergeApproval: z.boolean().default(DEFAULT_CONFIG.requireMergeApproval),
  maxDependencies: z.number().step(1).min(1).default(DEFAULT_CONFIG.maxDependencies),
  verificationTimeoutMs: z.number().step(1).min(1).default(DEFAULT_CONFIG.verificationTimeoutMs),
  memberTimeoutMs: z.number().step(1).min(1).default(DEFAULT_CONFIG.memberTimeoutMs),
  maxMemberSteps: z.number().step(1).min(1).default(DEFAULT_CONFIG.maxMemberSteps),
  maxMemberRetries: z.number().step(1).min(0).default(DEFAULT_CONFIG.maxMemberRetries),
  memberPermissionPreset: z.string().default(DEFAULT_CONFIG.memberPermissionPreset),
  isolationMode: z.union(ISOLATION_MODES).default(DEFAULT_CONFIG.isolationMode),
  reviewCoverage: z.union(REVIEW_COVERAGE_MODES).default(DEFAULT_CONFIG.reviewCoverage),
  requiredReviewPasses: z.number().step(1).min(1).default(DEFAULT_CONFIG.requiredReviewPasses),
  stateRetentionDays: z.number().step(1).min(0).default(DEFAULT_CONFIG.stateRetentionDays),
  maxSubagentDepth: z.number().step(1).min(1).default(DEFAULT_CONFIG.maxSubagentDepth),
  spawnProvider: z.string().default(DEFAULT_CONFIG.spawnProvider),
  forkProvider: z.string().default(DEFAULT_CONFIG.forkProvider),
  protectedTools: z.array(z.string()).default(DEFAULT_CONFIG.protectedTools),
  protectedToolPattern: z.string().default(DEFAULT_CONFIG.protectedToolPattern),
  readOnlyTools: z.array(z.string()).default(DEFAULT_CONFIG.readOnlyTools),
  shellTools: z.array(z.string()).default(DEFAULT_CONFIG.shellTools),
  testCommandPatterns: z.array(z.string()).default(DEFAULT_CONFIG.testCommandPatterns),
  blockedDelegationTools: z.array(z.string()).default(DEFAULT_CONFIG.blockedDelegationTools),
  reviewerPresets: z.array(z.string()).default(DEFAULT_CONFIG.reviewerPresets),
  reviewerModels: z.array(z.string()).default(DEFAULT_CONFIG.reviewerModels),
  otelEndpoint: z.string().default(DEFAULT_CONFIG.otelEndpoint),
  otelServiceName: z.string().default(DEFAULT_CONFIG.otelServiceName),
  otelTimeoutMs: z.number().step(1).min(1).default(DEFAULT_CONFIG.otelTimeoutMs),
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
  config.stateDir = resolveStateDir(config.stateDir)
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
    'memberTimeoutMs',
    'maxMemberSteps',
    'otelTimeoutMs',
    'requiredReviewPasses',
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
  if (typeof config.requireMergeApproval !== 'boolean') {
    throw new TeamError(
      'requireMergeApproval must be a boolean',
      'TEAM_CONFIG_INVALID',
      { requireMergeApproval: config.requireMergeApproval },
    )
  }
  if (!ISOLATION_MODES.includes(config.isolationMode)) {
    throw new TeamError(
      `isolationMode must be one of: ${ISOLATION_MODES.join(', ')}`,
      'TEAM_CONFIG_INVALID',
      { isolationMode: config.isolationMode },
    )
  }
  if (!REVIEW_COVERAGE_MODES.includes(config.reviewCoverage)) {
    throw new TeamError(
      `reviewCoverage must be one of: ${REVIEW_COVERAGE_MODES.join(', ')}`,
      'TEAM_CONFIG_INVALID',
      { reviewCoverage: config.reviewCoverage },
    )
  }
  if (config.requiredReviewPasses > 9) {
    throw new TeamError(
      'requiredReviewPasses must be between 1 and 9',
      'TEAM_CONFIG_INVALID',
      { requiredReviewPasses: config.requiredReviewPasses },
    )
  }
  requireNonNegativeInteger(config.memberTokenOverhead, 'memberTokenOverhead')
  requireNonNegativeInteger(config.stateRetentionDays, 'stateRetentionDays')
  requireNonNegativeInteger(config.maxMemberRetries, 'maxMemberRetries')
  if (config.maxMemberRetries > 3) {
    throw new TeamError('maxMemberRetries must be between 0 and 3', 'TEAM_CONFIG_INVALID', { maxMemberRetries: config.maxMemberRetries })
  }
  requireNonEmptyString(config.spawnProvider, 'spawnProvider')
  requireNonEmptyString(config.forkProvider, 'forkProvider')
  requireNonEmptyString(config.protectedToolPattern, 'protectedToolPattern')
  requireNonEmptyString(config.otelServiceName, 'otelServiceName')
  if (typeof config.memberPermissionPreset !== 'string') {
    throw new TeamError('memberPermissionPreset must be a string (empty inherits the root session permission preset)', 'TEAM_CONFIG_INVALID', { memberPermissionPreset: config.memberPermissionPreset })
  }
  if (typeof config.otelEndpoint !== 'string') {
    throw new TeamError('otelEndpoint must be a string (empty disables OTLP export)', 'TEAM_CONFIG_INVALID', { otelEndpoint: config.otelEndpoint })
  }
  if (config.otelEndpoint.trim().length > 0) {
    let parsed
    try {
      parsed = new URL(config.otelEndpoint.trim())
    } catch {
      parsed = undefined
    }
    if (parsed === undefined || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
      throw new TeamError(
        'otelEndpoint must be an http(s) OTLP endpoint URL or empty to disable export',
        'TEAM_CONFIG_INVALID',
        { otelEndpoint: config.otelEndpoint },
      )
    }
  }
  requireStringArray(config.protectedTools, 'protectedTools')
  requireStringArray(config.readOnlyTools, 'readOnlyTools')
  requireStringArray(config.shellTools, 'shellTools')
  requireStringArray(config.testCommandPatterns, 'testCommandPatterns')
  requireStringArray(config.blockedDelegationTools, 'blockedDelegationTools')
  for (const key of ['implementer', 'tester', 'reviewer']) {
    requireNonEmptyString(config.presets[key], `presets.${key}`)
  }
  if (
    !Array.isArray(config.reviewerPresets)
    || config.reviewerPresets.length > 8
    || config.reviewerPresets.some(id => typeof id !== 'string' || id.trim().length === 0)
    || new Set(config.reviewerPresets).size !== config.reviewerPresets.length
  ) {
    throw new TeamError(
      'reviewerPresets must be an array of at most 8 unique non-empty preset ids',
      'TEAM_CONFIG_INVALID',
      { reviewerPresets: config.reviewerPresets },
    )
  }
  {
    const reviewerPool = config.reviewerPresets.length > 0 ? config.reviewerPresets : [config.presets.reviewer]
    if (!Array.isArray(config.reviewerModels) || config.reviewerModels.some(route => typeof route !== 'string')) {
      throw new TeamError('reviewerModels must be an array of "provider/model" route strings', 'TEAM_CONFIG_INVALID', { reviewerModels: config.reviewerModels })
    }
    if (config.reviewerModels.length > 0) {
      if (config.reviewerModels.length !== reviewerPool.length) {
        throw new TeamError(
          `reviewerModels must have exactly one route per reviewer preset in the effective pool (${reviewerPool.length}), or be empty`,
          'TEAM_CONFIG_INVALID',
          { reviewerModels: config.reviewerModels, reviewerPool },
        )
      }
      const seenRoutes = new Set()
      for (const route of config.reviewerModels) {
        const slash = route.indexOf('/')
        const provider = slash > 0 ? route.slice(0, slash).trim() : ''
        const model = slash > 0 ? route.slice(slash + 1).trim() : ''
        if (provider.length === 0 || model.length === 0 || /\s/.test(provider) || /\s/.test(model)) {
          throw new TeamError(
            `reviewerModels entry "${route}" must be a "provider/model" route with non-empty provider and model`,
            'TEAM_CONFIG_INVALID',
            { route },
          )
        }
        if (seenRoutes.has(route)) {
          throw new TeamError(`reviewerModels routes must be unique; duplicate "${route}"`, 'TEAM_CONFIG_INVALID', { route })
        }
        seenRoutes.add(route)
      }
    }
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
      presets: {
        ...this.config.presets,
        ...(this.config.reviewerPresets.length > 0 ? { reviewer: this.config.reviewerPresets[0] } : {}),
      },
    })
    this.ledger = new TeamLedger()
    this.guardConfig = normalizeGuardConfig({
      protectedTools: this.config.protectedTools,
      protectedToolPattern: this.config.protectedToolPattern,
      readOnlyTools: this.config.readOnlyTools,
      shellTools: this.config.shellTools,
      testCommandPatterns: this.config.testCommandPatterns,
      reviewerAllowedTools: REVIEWER_ALLOWED_TOOLS,
      reviewerPresets: this.reviewerPresetPool(),
    })
    this.blockedDelegationTools = [...new Set([
      ...DEFAULT_BLOCKED_DELEGATION_TOOLS,
      ...this.config.blockedDelegationTools,
    ])]
    /** @type {Map<string, any>} */
    this.members = new Map()
    /** Durable plugin cache directory (validated to be absolute or resolved default). */
    this.stateDir = this.config.stateDir
    /**
     * Persistent shadow-git tree evidence store. Repositories live under
     * `<stateDir>/evidence` so a reloaded Service can recover baseline objects;
     * they are never placed in the workspace.
     */
    this.workspaceEvidence = new WorkspaceEvidenceStore({ baseDir: evidenceDirectory(this.stateDir) })
    /** @type {Map<string, { rootId: string, workspaceRoot: string, baseTreeHash: string, capturedAt: number }>} */
    this.baselines = new Map()
    /** Roots whose durable state (ledger + baseline if applicable) is already loaded. */
    this.hydratedRoots = new Set()
    /** Last cache retention summary (read-only diagnostics). */
    this.lastStatePrune = undefined
    this.statePruneAttempted = false
    /** Per-root cross-process state leases held by this Service. */
    this.rootLeases = new Map()
    /** Direct OTLP/HTTP trace exporter (disabled unless otelEndpoint is set). */
    this.otel = createOtelEmitter({
      endpoint: this.config.otelEndpoint,
      serviceName: this.config.otelServiceName,
      timeoutMs: this.config.otelTimeoutMs,
      logger: this.ctx?.logger,
    })
  }

  /**
   * Effective ordered reviewer preset pool. `reviewerPresets` (when non-empty)
   * overrides the single `presets.reviewer`; otherwise the legacy single
   * preset is the whole pool.
   * @returns {string[]}
   */
  reviewerPresetPool() {
    const configured = Array.isArray(this.config.reviewerPresets) ? this.config.reviewerPresets : []
    return configured.length > 0 ? [...configured] : [this.config.presets.reviewer]
  }

  /**
   * Effective reviewer model routes, aligned index-for-index with
   * reviewerPresetPool(). Empty when reviewerModels is not configured.
   * @returns {{ provider: string, model: string, key: string }[]}
   */
  reviewerModelPool() {
    const configured = Array.isArray(this.config.reviewerModels) ? this.config.reviewerModels : []
    return configured.map(key => {
      const slash = key.indexOf('/')
      return { provider: key.slice(0, slash).trim(), model: key.slice(slash + 1).trim(), key }
    })
  }

  /** @param {string} presetId @returns {{ provider: string, model: string, key: string } | undefined} */
  reviewerRouteForPreset(presetId) {
    const routes = this.reviewerModelPool()
    if (routes.length === 0) return undefined
    const index = this.reviewerPresetPool().indexOf(presetId)
    return index >= 0 ? routes[index] : undefined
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
    ctx.effect(() => () => {
      this.disposeEvidence()
      void this.otel.flush()
    })
    ctx.tools.guard(exec => this.guardDelegationBypass(exec))
    ctx.tools.guard(exec => this.guardRoleTools(exec))
    ctx.tools.guard(exec => this.guardWorkspaceLease(exec))
    ctx.tools.guard(exec => this.guardMerge(exec))
    for (const definition of [
      this.teamRolesTool(),
      this.teamStatusTool(),
      this.teamExportTool(),
      this.teamCancelTool(),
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
      memberTimeoutMs: this.config.memberTimeoutMs,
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

  /**
   * Clear in-memory evidence on plugin dispose. Durable state under stateDir
   * and persistent shadow repositories are intentionally kept so the next
   * Service instance can recover the same baseline and ledger.
   */
  disposeEvidence() {
    for (const lease of this.rootLeases.values()) {
      try {
        lease.release()
      } catch {
        // Best-effort lease release; dead-PID locks are reclaimed later.
      }
    }
    this.rootLeases.clear()
    this.workspaceEvidence.dispose()
    this.baselines.clear()
    this.hydratedRoots.clear()
  }

  /** @param {string} rootId */
  persistRootState(rootId) {
    const baseline = this.baselines.get(rootId)
    if (baseline === undefined) return undefined
    const state = buildRootState({
      rootId,
      workspaceRoot: baseline.workspaceRoot,
      baseTreeHash: baseline.baseTreeHash,
      capturedAt: baseline.capturedAt,
      ledgerState: this.ledger.stateOf(rootId),
    })
    return writeRootState(this.stateDir, state)
  }

  /** Persist accounting updates without turning a settled member into a tool error. @param {string} rootId */
  persistRootStateBestEffort(rootId) {
    try {
      this.persistRootState(rootId)
    } catch (error) {
      this.ctx.logger?.warn?.(`team orchestrator: durable state update failed: ${messageOf(error)}`)
    }
  }

  /**
   * Apply a validated durable state document to the in-memory ledger. Active
   * reservations are intentionally not restored: after a reload there is no
   * live member holding them, while members and token spend remain counted.
   * @param {string} rootId
   * @param {ReturnType<typeof readRootState>} state
   */
  applyDurableState(rootId, state) {
    if (state === undefined) return
    const ledgerState = this.ledger.stateOf(rootId)
    ledgerState.members = state.ledger.members
    ledgerState.active = 0
    ledgerState.tokensSpent = state.ledger.tokensSpent
    ledgerState.reservations.clear()
    ledgerState.chargedByMember = new Map(state.ledger.chargedByMember)
    ledgerState.tasks = new Map(state.ledger.tasks.map(task => [task.taskId, task]))
    ledgerState.taskOrder = [...state.ledger.taskOrder]
  }

  /**
   * Restore ledger accounting, tasks, and (when the workspace still matches)
   * the baseline from the durable state file. Returns the recovered baseline
   * when one applies, otherwise undefined. Missing state files are not an
   * error here; corrupt state and missing baseline objects fail closed.
   * @param {any} root
   */
  recoverRoot(root) {
    const rootId = root?.id
    if (typeof rootId !== 'string' || rootId.length === 0) return undefined
    const workspaceRoot = this.resolveWorkspaceRoot(root)
    if (this.hydratedRoots.has(rootId)) return this.baselines.get(rootId)
    const state = readRootState(this.stateDir, rootId)
    if (state === undefined) return undefined
    const workspaceMatches = this.sameWorkspace(state.workspaceRoot, workspaceRoot)
    if (workspaceMatches && !this.workspaceEvidence.hasRepository(state.workspaceRoot)) {
      throw new TeamError(
        `Durable team state for this Team Lead exists, but the baseline snapshot repository for workspace "${state.workspaceRoot}" is missing. Refusing to create a new baseline because earlier changes could disappear from the cumulative diff. The state file is "${rootStateFile(this.stateDir, rootId)}". Start a new Team Lead Session to begin a fresh tree-bound change.`,
        'TEAM_BASELINE_RECOVERY_REQUIRED',
        { rootId, workspaceRoot, stateFile: rootStateFile(this.stateDir, rootId) },
      )
    }
    this.applyDurableState(rootId, state)
    this.hydratedRoots.add(rootId)
    if (!workspaceMatches) return undefined
    const baseline = {
      rootId,
      workspaceRoot: state.workspaceRoot,
      baseTreeHash: state.baseTreeHash,
      capturedAt: state.capturedAt,
    }
    this.baselines.set(rootId, baseline)
    return baseline
  }

  /**
   * Load durable ledger/baseline state before a dispatch or review validates
   * dependencies. A missing state file is fine on a fresh Session; a corrupt
   * one fails closed.
   * @param {any} root
   */
  prepareRoot(root, options = {}) {
    if (options.lease !== false) this.ensureRootLease(root.id)
    const workspaceRoot = this.resolveWorkspaceRoot(root)
    if (!this.hydratedRoots.has(root.id)) this.recoverRoot(root)
    return { workspaceRoot, baseline: this.baselines.get(root.id) }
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
  /**
   * Run age-based cache retention once per Service lifetime, lazily on the
   * first real baseline capture (read-only tools never prune). GC failure is
   * logged and never blocks dispatch.
   */
  maybePruneStateCache() {
    if (this.statePruneAttempted) return
    this.statePruneAttempted = true
    try {
      this.lastStatePrune = pruneStateCache(this.stateDir, {
        retentionDays: this.config.stateRetentionDays,
        worktreeRetentionMs: 24 * 60 * 60 * 1000,
        activeWorktrees: [...this.members.values()]
          .map(member => member.workspaceRoot)
          .filter(workspaceRoot => typeof workspaceRoot === 'string'),
      })
      const removed = this.lastStatePrune.stateFilesRemoved.length
        + this.lastStatePrune.worktreesRemoved.length
        + this.lastStatePrune.shadowRepositoriesRemoved.length
        + this.lastStatePrune.tempFilesRemoved.length
        + (this.lastStatePrune.locksRemoved?.length ?? 0)
        + (this.lastStatePrune.artifactsRemoved?.length ?? 0)
        + (this.lastStatePrune.exportsRemoved?.length ?? 0)
      if (removed > 0) {
        this.ctx.logger?.info?.(`team orchestrator: pruned ${removed} expired cache entr${removed === 1 ? 'y' : 'ies'} under ${this.stateDir}`)
      }
    } catch (error) {
      this.ctx.logger?.warn?.(`team orchestrator: state cache pruning failed: ${messageOf(error)}`)
    }
  }

  ensureBaseline(root) {
    this.maybePruneStateCache()
    this.ensureRootLease(root.id)
    const workspaceRoot = this.resolveWorkspaceRoot(root)
    let existing = this.baselines.get(root.id)
    if (existing !== undefined && this.sameWorkspace(existing.workspaceRoot, workspaceRoot)) {
      this.hydratedRoots.add(root.id)
      return existing
    }
    if (!this.hydratedRoots.has(root.id)) {
      this.recoverRoot(root)
      existing = this.baselines.get(root.id)
      if (existing !== undefined && this.sameWorkspace(existing.workspaceRoot, workspaceRoot)) return existing
    }
    // A reloaded Service with no durable state file must not adopt a possibly
    // dirty tree once the Session already has tree-bound evidence. If a state
    // file exists, recoverRoot() loaded it (or the workspace changed and a new
    // baseline may be captured).
    if (!this.hydratedRoots.has(root.id) && this.hasPriorVersion2Evidence(root)) {
      throw new TeamError(
        `The original workspace baseline for this Team Lead is no longer available (the durable state file is missing), and this Session already has tree-bound version ${EVIDENCE_VERSION} evidence. Refusing to adopt the current tree as a new baseline because earlier changes could disappear from the cumulative diff. Start a new Team Lead Session to begin a fresh tree-bound change.`,
        'TEAM_BASELINE_RECOVERY_REQUIRED',
        { workspaceRoot, stateFile: rootStateFile(this.stateDir, root.id) },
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
    this.hydratedRoots.add(root.id)
    try {
      this.persistRootState(root.id)
    } catch (error) {
      this.baselines.delete(root.id)
      this.hydratedRoots.delete(root.id)
      throw error
    }
    return baseline
  }

  /**
   * Require an existing baseline for this root and workspace. Verification and
   * review never create a baseline lazily: evidence must be bound to the tree
   * captured before the dispatched member started editing.
   * @param {any} root
   */
  requireBaseline(root) {
    this.ensureRootLease(root.id)
    const workspaceRoot = this.resolveWorkspaceRoot(root)
    let baseline = this.baselines.get(root.id)
    if ((baseline === undefined || !this.sameWorkspace(baseline.workspaceRoot, workspaceRoot)) && !this.hydratedRoots.has(root.id)) {
      this.recoverRoot(root)
      baseline = this.baselines.get(root.id)
    }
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
  currentTreeStateForAgent(agent, options = {}) {
    try {
      if (options.lease !== false) this.ensureRootLease(agent.id)
      const workspaceRoot = this.resolveWorkspaceRoot(agent)
      let baseline = this.baselines.get(agent?.id)
      if (
        (baseline === undefined || !this.sameWorkspace(baseline.workspaceRoot, workspaceRoot))
        && !this.hydratedRoots.has(agent?.id)
      ) {
        try {
          this.recoverRoot(agent)
        } catch (error) {
          return {
            unavailable: true,
            code: error instanceof TeamError ? error.code : 'MERGE_TREE_UNAVAILABLE',
            reason: `Merge blocked: durable workspace state could not be recovered: ${messageOf(error)}`,
          }
        }
        baseline = this.baselines.get(agent?.id)
      }
      if (baseline === undefined || !this.sameWorkspace(baseline.workspaceRoot, workspaceRoot)) {
        if (!this.hydratedRoots.has(agent?.id) && this.hasPriorVersion2Evidence(agent)) {
          return {
            unavailable: true,
            code: 'TEAM_BASELINE_RECOVERY_REQUIRED',
            reason: `Merge blocked: this Session has tree-bound evidence but no durable baseline state is available; refusing to adopt the current tree. Start a new Team Lead Session or restore the durable state cache.`,
          }
        }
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
      outputHash: typeof meta.outputHash === 'string' ? meta.outputHash : undefined,
      outputChars: Number.isInteger(meta.outputChars) ? meta.outputChars : undefined,
      treeHash: meta.treeHash,
    }
  }

  /**
   * Acquire (or reuse) the cross-process lease for one root before reading or
   * writing its durable state. Concurrent live Services/processes fail closed
   * with TEAM_STATE_LOCKED instead of overwriting each other's ledger.
   * @param {string} rootId
   */
  ensureRootLease(rootId) {
    if (this.rootLeases.has(rootId)) return
    const lease = acquireRootLease(this.stateDir, rootId)
    this.rootLeases.set(rootId, lease)
  }

  /** Best-effort OTLP span emission; never throws into tool/guard paths. @param {string} name @param {Record<string, unknown>} [attributes] */
  emitOtel(name, attributes = {}) {
    try {
      this.otel.emit(name, attributes)
    } catch {
      // Observability must never affect orchestration/evidence.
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
      lease: request.lease,
    })
  }

  /** @param {any} agent */
  analyzeMergeForAgent(agent, { currentCallId, currentTool, currentArgs, lease }) {
    const events = this.eventsFor(agent)
    const isLead = this.isLead(agent)
    let currentTreeState
    if (isLead && isProtectedInvocation(currentTool, currentArgs, this.guardConfig)) {
      currentTreeState = this.currentTreeStateForAgent(agent, { lease })
    }
    const analysis = analyzeMergeGuard({
      events,
      currentCallId,
      currentTool,
      currentArgs,
      isLead,
      config: this.guardConfig,
      currentTreeState,
    })
    const approved = this.applyApprovalCoverage(agent, analysis, { currentTool, currentArgs, currentTreeState })
    return this.applyReviewQuorum(agent, approved, { currentTool, currentArgs, currentTreeState })
  }

  /**
   * Return the latest human-approved merge_change evidence that is bound to the
   * current tree and occurred after the latest passing review. Used when
   * requireMergeApproval is enabled so protected shell git and named merge tools
   * cannot bypass the human gate.
   * @param {any} root
   * @param {{ treeHash: string, baseTreeHash: string, diffHash?: string }} state
   */
  latestApprovedMerge(root, state) {
    if (typeof state?.treeHash !== 'string' || typeof state?.baseTreeHash !== 'string') return undefined
    const { calls, resultsById } = indexToolEvents(this.eventsFor(root))
    let latestReviewSeq = -Infinity
    for (const call of calls) {
      if (call.name !== TOOL_NAMES.review) continue
      const result = resultsById.get(call.callId)
      const meta = result?.meta
      if (
        result === undefined
        || result.isError === true
        || !isPlainObject(meta)
        || meta.kind !== META_KINDS.review
        || meta.version !== EVIDENCE_VERSION
        || meta.verdict !== 'pass'
      ) continue
      latestReviewSeq = Math.max(latestReviewSeq, call.seq, result.seq)
    }
    let latest
    for (const call of calls) {
      if (call.name !== TOOL_NAMES.merge) continue
      const result = resultsById.get(call.callId)
      const meta = result?.meta
      if (
        result === undefined
        || result.isError === true
        || !isPlainObject(meta)
        || meta.kind !== META_KINDS.merge
        || meta.version !== EVIDENCE_VERSION
        || meta.humanApproval?.approved !== true
      ) continue
      if (meta.treeHash !== state.treeHash || meta.baseTreeHash !== state.baseTreeHash) continue
      if (typeof meta.diffHash === 'string' && typeof state.diffHash === 'string' && meta.diffHash !== state.diffHash) continue
      if (result.seq <= latestReviewSeq) continue
      if (latest === undefined || result.seq > latest.seq) {
        latest = {
          seq: result.seq,
          changeId: typeof meta.changeId === 'string' ? meta.changeId : undefined,
          treeHash: meta.treeHash,
          baseTreeHash: meta.baseTreeHash,
          diffHash: typeof meta.diffHash === 'string' ? meta.diffHash : undefined,
        }
      }
    }
    return latest
  }

  /**
   * Extend the evidence gate when human merge approval is required: protected
   * shell git and named commit/merge tools additionally need a human-approved
   * merge_change authorization bound to the current tree. merge_change itself
   * is excluded because its tool body asks for approval after the gate passes.
   * @param {any} agent
   * @param {ReturnType<typeof analyzeMergeGuard>} analysis
   * @param {{ currentTool: string, currentArgs: unknown, currentTreeState?: any }} request
   */
  applyApprovalCoverage(agent, analysis, { currentTool, currentArgs, currentTreeState }) {
    if (analysis?.applicable !== true || analysis.allowed !== true) return analysis
    if (!this.config.requireMergeApproval) return analysis
    if (currentTool === TOOL_NAMES.merge) return analysis
    if (!isProtectedInvocation(currentTool, currentArgs, this.guardConfig)) return analysis
    if (!isPlainObject(currentTreeState) || currentTreeState.unavailable === true || typeof currentTreeState.treeHash !== 'string' || typeof currentTreeState.baseTreeHash !== 'string') {
      const code = isPlainObject(currentTreeState) && typeof currentTreeState.code === 'string' ? currentTreeState.code : 'MERGE_TREE_UNAVAILABLE'
      const reason = isPlainObject(currentTreeState) && typeof currentTreeState.reason === 'string'
        ? currentTreeState.reason
        : 'Merge blocked: current tree state is unavailable, so human approval coverage cannot be verified.'
      return { ...analysis, allowed: false, code, reason, denial: guardDenial(reason, code, 'TeamMergeGuard') }
    }
    const approval = this.latestApprovedMerge(agent, currentTreeState)
    if (approval === undefined) {
      const reason = `Merge blocked: requireMergeApproval is enabled, and no human-approved merge_change authorization exists for the current workspace tree (tree ${currentTreeState.treeHash}, baseline ${currentTreeState.baseTreeHash}). Call merge_change first, approve it as the human owner, then run the protected git operation.`
      return {
        ...analysis,
        allowed: false,
        code: 'MERGE_HUMAN_APPROVAL_REQUIRED',
        reason,
        denial: guardDenial(reason, 'MERGE_HUMAN_APPROVAL_REQUIRED', 'TeamMergeGuard'),
      }
    }
    return {
      ...analysis,
      evidence: {
        ...(isPlainObject(analysis.evidence) ? analysis.evidence : {}),
        humanApproval: { required: true, approved: true, changeId: approval.changeId },
      },
    }
  }

  /**
   * For high-risk changes, require a quorum of distinct independent reviewers
   * whose passing reviews all occurred after the latest verification and the
   * latest code-changing call, and whose tree binding matches the current tree.
   * The base guard still validates the latest review; this adds the quorum on
   * top when requiredReviewPasses > 1.
   * @param {any} agent
   * @param {ReturnType<typeof analyzeMergeGuard>} analysis
   * @param {{ currentTool: string, currentArgs: unknown, currentTreeState?: any }} request
   */
  applyReviewQuorum(agent, analysis, { currentTool, currentArgs, currentTreeState }) {
    if (analysis?.applicable !== true || analysis.allowed !== true) return analysis
    const required = this.config.requiredReviewPasses
    const routePool = this.reviewerModelPool()
    if (!Number.isInteger(required) || required < 1) return analysis
    if (required <= 1 && routePool.length === 0) return analysis
    if (!isProtectedInvocation(currentTool, currentArgs, this.guardConfig)) return analysis
    const { calls, resultsById } = indexToolEvents(this.eventsFor(agent))
    let latestVerifySeq = -Infinity
    for (const call of calls) {
      if (call.name !== TOOL_NAMES.verify) continue
      const result = resultsById.get(call.callId)
      const meta = result?.meta
      if (
        result === undefined
        || result.isError === true
        || !isPlainObject(meta)
        || meta.kind !== META_KINDS.verification
        || meta.version !== EVIDENCE_VERSION
      ) continue
      latestVerifySeq = Math.max(latestVerifySeq, result.seq)
    }
    const lastMutationSeq = Number.isFinite(analysis.evidence?.lastMutationSeq)
      ? analysis.evidence.lastMutationSeq
      : -Infinity
    const latestTaskId = analysis.evidence?.latestTaskId
    const dispatchChildIds = new Set()
    for (const result of resultsById.values()) {
      const meta = result.meta
      if (result.isError !== true && isPlainObject(meta) && meta.version === EVIDENCE_VERSION && meta.kind === META_KINDS.dispatch && typeof meta.childId === 'string') {
        dispatchChildIds.add(meta.childId)
      }
    }
    const presetPool = this.reviewerPresetPool()
    const requiredPresets = Math.min(required, presetPool.length)
    const routeByPreset = new Map()
    for (let index = 0; index < presetPool.length; index += 1) {
      if (routePool[index] !== undefined) routeByPreset.set(presetPool[index], routePool[index])
    }
    /** @type {Map<string, { reviewId: string, seq: number, preset?: string, route?: string }>} */
    const reviewers = new Map()
    for (const call of calls) {
      if (call.name !== TOOL_NAMES.review) continue
      const result = resultsById.get(call.callId)
      const meta = result?.meta
      if (
        result === undefined
        || result.isError === true
        || !isPlainObject(meta)
        || meta.kind !== META_KINDS.review
        || meta.version !== EVIDENCE_VERSION
        || meta.verdict !== 'pass'
        || meta.readOnlyAudit !== true
        || typeof meta.reviewId !== 'string'
        || typeof meta.reviewerChildId !== 'string'
      ) continue
      if (result.seq <= latestVerifySeq || result.seq <= lastMutationSeq) continue
      if (dispatchChildIds.has(meta.reviewerChildId)) continue
      if (presetPool.length > 0 && !presetPool.includes(meta.reviewerPreset)) continue
      if (routePool.length > 0) {
        const expectedRoute = routeByPreset.get(meta.reviewerPreset)
        if (
          expectedRoute === undefined
          || meta.reviewerProvider !== expectedRoute.provider
          || meta.reviewerModel !== expectedRoute.model
        ) continue
      }
      if (typeof latestTaskId === 'string' && (!Array.isArray(meta.reviewedTaskIds) || !meta.reviewedTaskIds.includes(latestTaskId))) continue
      if (Array.isArray(meta.reviewerTools) && !meta.reviewerTools.every(name => typeof name === 'string' && this.guardConfig.reviewerAllowedSet.has(name))) continue
      if (!isPlainObject(currentTreeState) || currentTreeState.unavailable === true) continue
      if (meta.treeHash !== currentTreeState.treeHash || meta.baseTreeHash !== currentTreeState.baseTreeHash) continue
      if (typeof currentTreeState.diffHash === 'string' && meta.diffHash !== currentTreeState.diffHash) continue
      const existing = reviewers.get(meta.reviewerChildId)
      if (existing === undefined || result.seq > existing.seq) {
        reviewers.set(meta.reviewerChildId, {
          reviewId: meta.reviewId,
          seq: result.seq,
          preset: meta.reviewerPreset,
          route: routePool.length > 0 ? routeByPreset.get(meta.reviewerPreset)?.key : undefined,
        })
      }
    }
    const reviewerPresets = [...new Set(
      [...reviewers.values()].map(item => item.preset).filter(preset => typeof preset === 'string' && preset.length > 0),
    )]
    const reviewerRoutes = [...new Set(
      [...reviewers.values()].map(item => item.route).filter(route => typeof route === 'string' && route.length > 0),
    )]
    const requiredRoutes = routePool.length > 0 ? Math.min(required, routePool.length) : 0
    const quorum = {
      required,
      received: reviewers.size,
      reviewerChildIds: [...reviewers.keys()],
      reviewIds: [...reviewers.values()].map(item => item.reviewId),
      requiredPresets,
      receivedPresets: reviewerPresets.length,
      reviewerPresets,
      requiredRoutes,
      receivedRoutes: reviewerRoutes.length,
      reviewerRoutes,
    }
    if (
      reviewers.size >= required
      && reviewerPresets.length >= requiredPresets
      && reviewerRoutes.length >= requiredRoutes
    ) {
      return {
        ...analysis,
        evidence: {
          ...(isPlainObject(analysis.evidence) ? analysis.evidence : {}),
          reviewQuorum: quorum,
        },
      }
    }
    const presetShortfall = reviewerPresets.length < requiredPresets
    const routeShortfall = reviewerRoutes.length < requiredRoutes
    const reason = `Merge blocked: review quorum requires ${required} distinct passing independent reviews${presetShortfall ? ` across at least ${requiredPresets} distinct reviewer presets (${presetPool.join(', ')})` : ''}${routeShortfall ? ` across at least ${requiredRoutes} distinct reviewer model routes (${routePool.map(route => route.key).join(', ')})` : ''} recorded after the latest verification and latest code change for this tree, but only ${reviewers.size} qualifying review(s) from ${reviewerPresets.length} preset(s) and ${reviewerRoutes.length} route(s) were found. Run ${TOOL_NAMES.review} again with a fresh reviewer (and the latest completed task in dependsOn); each review must pass and bind to the current tree.`
    return {
      ...analysis,
      allowed: false,
      code: 'MERGE_REVIEW_QUORUM',
      reason,
      evidence: {
        ...(isPlainObject(analysis.evidence) ? analysis.evidence : {}),
        reviewQuorum: quorum,
      },
      denial: guardDenial(reason, 'MERGE_REVIEW_QUORUM', 'TeamMergeGuard'),
    }
  }

  /**
   * Pick the reviewer preset for the next review. With a single preset this is
   * just that preset. With a multi-preset pool, choose the preset with the
   * fewest fresh passing reviews for the current tree (ties follow pool
   * order), so successive reviews naturally rotate across presets/models.
   * @param {any} root
   * @param {{ treeHash: string, baseTreeHash: string, diffHash: string }} before
   */
  selectReviewerPreset(root, before) {
    const pool = this.reviewerPresetPool()
    if (pool.length <= 1) return pool[0]
    const { calls, resultsById } = indexToolEvents(this.eventsFor(root))
    let latestVerifySeq = -Infinity
    for (const call of calls) {
      if (call.name !== TOOL_NAMES.verify) continue
      const result = resultsById.get(call.callId)
      const meta = result?.meta
      if (
        result === undefined
        || result.isError === true
        || !isPlainObject(meta)
        || meta.kind !== META_KINDS.verification
        || meta.version !== EVIDENCE_VERSION
      ) continue
      latestVerifySeq = Math.max(latestVerifySeq, result.seq)
    }
    const counts = new Map(pool.map(id => [id, 0]))
    for (const call of calls) {
      if (call.name !== TOOL_NAMES.review) continue
      const result = resultsById.get(call.callId)
      const meta = result?.meta
      if (
        result === undefined
        || result.isError === true
        || !isPlainObject(meta)
        || meta.kind !== META_KINDS.review
        || meta.version !== EVIDENCE_VERSION
        || meta.verdict !== 'pass'
      ) continue
      if (result.seq <= latestVerifySeq) continue
      if (meta.treeHash !== before.treeHash || meta.baseTreeHash !== before.baseTreeHash || meta.diffHash !== before.diffHash) continue
      if (counts.has(meta.reviewerPreset)) counts.set(meta.reviewerPreset, counts.get(meta.reviewerPreset) + 1)
    }
    let chosen = pool[0]
    for (const id of pool) {
      if (counts.get(id) < counts.get(chosen)) chosen = id
    }
    return chosen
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
    const roleDecision = roleToolDecision(exec.name, member.role.allowedTools, member.roleId)
    if (roleDecision !== undefined) return roleDecision
    if (member.allowShell === false && this.guardConfig.shellSet.has(exec.name)) {
      return guardDenial(
        `Shell tool "${exec.name}" is disabled for this task (allowShell=false). Use the allowed file tools inside writeScopes; the Team Lead runs tests with run_verification.`,
        'TEAM_SHELL_DISABLED',
        'TeamRoleToolGuard',
      )
    }
    return this.writeScopeToolDecision(exec, member)
  }

  /**
   * While a writer member is active, the Lead must not mutate the workspace or
   * run verification through tools, so the post-task changed-file audit has a
   * single attributable writer. Pure reads, role inspection, review, merge
   * authorization, and dispatch (which reports TEAM_WRITE_SCOPE_CONFLICT) pass.
   * External OS edits cannot be blocked here; the tree audits still fail closed.
   * @param {any} exec
   */
  guardWorkspaceLease(exec) {
    if (!this.isLead(exec.agent)) return undefined
    const active = this.activeWriterFor(exec.agent.id)
    if (active === undefined) return undefined
    if ([TOOL_NAMES.dispatch, TOOL_NAMES.review, TOOL_NAMES.merge, TOOL_NAMES.roles].includes(exec.name)) return undefined
    if (exec.name === TOOL_NAMES.verify) {
      return guardDenial(
        `Workspace write lease is held by active writer task "${active.taskId ?? active.roleId}" (${active.roleId}). Verification is a shell-backed evidence run and must wait until the writer settles; otherwise it could race with the member's edits.`,
        'TEAM_WRITE_LEASE_HELD',
        'TeamWorkspaceLeaseGuard',
      )
    }
    if (this.guardConfig.alwaysNonMutatingSet.has(exec.name) && exec.name !== TOOL_NAMES.verify) return undefined
    if (
      this.guardConfig.readOnlySet.has(exec.name)
      && !this.guardConfig.shellSet.has(exec.name)
      && !this.guardConfig.protectedSet.has(exec.name)
    ) return undefined
    return guardDenial(
      `Workspace write lease is held by active writer task "${active.taskId ?? active.roleId}" (${active.roleId}). Do not edit files, run shell commands, or run verification while a writer member is active; wait for the dispatch to settle. Read-only inspection, review_agent, and dispatch (which will report the writer conflict) remain available.`,
      'TEAM_WRITE_LEASE_HELD',
      'TeamWorkspaceLeaseGuard',
    )
  }

  /** The active write-owning member for a root, if any. Readers/reviewers do not block writers. @param {string} rootId */
  activeWriterFor(rootId) {
    for (const member of this.members.values()) {
      if (member.rootId !== rootId) continue
      if (member.roleId === ROLE_IDS.implementer || member.roleId === ROLE_IDS.tester) return member
    }
    return undefined
  }

  /** All active write-owning members for a root (worktree-isolated tasks may overlap). @param {string} rootId */
  activeWritersFor(rootId) {
    const writers = []
    for (const member of this.members.values()) {
      if (member.rootId !== rootId) continue
      if (member.roleId === ROLE_IDS.implementer || member.roleId === ROLE_IDS.tester) writers.push(member)
    }
    return writers
  }

  /**
   * Enforce a member's file-tool write scopes before execution. Shell tools are
   * not path-scoped here; dispatch_task audits the actual post-task changed
   * files against the same scopes.
   * @param {any} exec
   * @param {any} member
   */
  writeScopeToolDecision(exec, member) {
    if (!Array.isArray(member.writeScopes)) return undefined
    const baseline = this.baselines.get(member.rootId)
    if (baseline === undefined) {
      return guardDenial(
        `Cannot verify the write scope for tool "${exec.name}" because the task workspace baseline is unavailable.`,
        'TEAM_WRITE_SCOPE_UNVERIFIABLE',
        'TeamWriteScopeGuard',
      )
    }
    const violation = writeScopeToolViolation({
      toolName: exec.name,
      args: exec.arguments,
      workspaceRoot: typeof member.workspaceRoot === 'string' ? member.workspaceRoot : baseline.workspaceRoot,
      scopes: member.writeScopes,
    })
    if (violation === undefined) return undefined
    return guardDenial(violation.reason, violation.code, 'TeamWriteScopeGuard')
  }

  /** @param {any} exec */
  guardMerge(exec) {
    const analysis = this.analyzeMergeForAgent(exec.agent, {
      currentCallId: exec.callId,
      currentTool: exec.name,
      currentArgs: exec.arguments,
    })
    if (analysis?.applicable === true && analysis.allowed === true) return undefined
    return analysis?.denial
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
      if (this.config.memberPermissionPreset.length > 0) {
        const presetService = this.memberPermissionPresetService()
        try {
          presetService.set(agent.session, this.config.memberPermissionPreset)
        } catch (error) {
          throw new TeamError(
            `Could not apply memberPermissionPreset "${this.config.memberPermissionPreset}" to child ${agent.id}: ${messageOf(error)}; refusing to let an unsandboxed member run.`,
            'TEAM_PERMISSION_PRESET_UNAVAILABLE',
            { preset: this.config.memberPermissionPreset, childId: agent.id },
          )
        }
        member.permissionPreset = this.config.memberPermissionPreset
      }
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
      agent.ctx.tools.restrict({ deny: RUNTIME_INJECTED_VISIBLE_TOOLS.filter(name => !MEMBER_COMMUNICATION_TOOLS.includes(name)) })
      if (member.allowShell === false) {
        // Restrict only the shell tools this role could actually call. The
        // configured shellTools list may include reserved PTC program entries
        // such as `run_code`, which DSH's restrict() refuses to name.
        const shellDeny = member.role.allowedTools.filter(name => this.guardConfig.shellSet.has(name))
        if (shellDeny.length > 0) agent.ctx.tools.restrict({ deny: shellDeny })
      }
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
      member.steps = (member.steps ?? 0) + 1
      this.enforceMemberSteps(member)
      const tokens = usageTokens(event.data?.usage)
      if (tokens > 0) {
        member.usageTokens += tokens
        member.chargedTokens = (member.chargedTokens ?? 0) + tokens
        this.ledger.chargeTokens(member.rootId, member.childId, tokens)
        this.persistRootStateBestEffort(member.rootId)
        this.enforceMemberBudget(member)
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
    let assistantSteps = 0
    for (const event of events) {
      if (event?.type === 'tool/call' && typeof event.data?.name === 'string' && typeof event.data.callId === 'string') {
        addRecordedToolCall(member, event.data)
      } else if (event?.type === 'tool/result') {
        applyRecordedToolResult(member, event)
      } else if (event?.type === 'assistant/message') {
        assistantSteps += 1
        total += usageTokens(event.data?.usage)
      }
    }
    member.steps = Math.max(member.steps ?? 0, assistantSteps)
    this.enforceMemberSteps(member)
    if (total > (member.chargedTokens ?? 0)) {
      const extra = total - (member.chargedTokens ?? 0)
      member.chargedTokens = total
      member.usageTokens = total
      this.ledger.chargeTokens(member.rootId, member.childId, extra)
      this.persistRootStateBestEffort(member.rootId)
      this.enforceMemberBudget(member)
    }
  }

  /**
   * Token circuit breaker: while a member is active, abort it as soon as its
   * observed usage pushes the root's spent tokens above tokenBudget. The abort
   * reason is surfaced by runMember() as TEAM_TOKEN_BUDGET.
   * @param {any} member
   */
  enforceMemberBudget(member) {
    if (member === undefined || member?.abortController === undefined) return
    if (member.abortController.signal.aborted) return
    const state = this.ledger.stateOf(member.rootId)
    if (state.tokensSpent <= this.config.tokenBudget) return
    const error = new TeamError(
      `Token budget exceeded while member "${member.roleId}:${member.taskId}" was running: ${state.tokensSpent} tokens are spent and tokenBudget is ${this.config.tokenBudget}. The member was aborted and its task was not recorded; start a new Session or raise tokenBudget before continuing.`,
      'TEAM_TOKEN_BUDGET',
      {
        rootId: member.rootId,
        childId: member.childId,
        taskId: member.taskId,
        role: member.roleId,
        tokensSpent: state.tokensSpent,
        tokenBudget: this.config.tokenBudget,
      },
    )
    member.abortReason = error
    member.abortController.abort(error)
  }

  /**
   * Step circuit breaker: abort a member once it has produced more
   * assistant/message steps than maxMemberSteps. The abort reason is surfaced
   * by runMember() as TEAM_MEMBER_STEPS_EXCEEDED; no task is recorded.
   * @param {any} member
   */
  enforceMemberSteps(member) {
    if (member === undefined || member?.abortController === undefined) return
    if (member.abortController.signal.aborted) return
    if ((member.steps ?? 0) <= this.config.maxMemberSteps) return
    const error = new TeamError(
      `Member "${member.roleId}:${member.taskId}" exceeded maxMemberSteps (${this.config.maxMemberSteps}) and was aborted. The task was not recorded; retry with a narrower task or raise maxMemberSteps.`,
      'TEAM_MEMBER_STEPS_EXCEEDED',
      {
        rootId: member.rootId,
        childId: member.childId,
        taskId: member.taskId,
        role: member.roleId,
        steps: member.steps,
        maxMemberSteps: this.config.maxMemberSteps,
      },
    )
    member.abortReason = error
    member.abortController.abort(error)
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
    if (requirements.needsAgentOptions && capabilities.agentOptions !== true) missing.push('agentOptions')
    if (missing.length > 0) {
      throw new TeamError(
        `Subagent provider "${providerName}" lacks required capability: ${missing.join(', ')}`,
        'TEAM_PROVIDER_UNSUPPORTED',
        { provider: providerName, missing },
      )
    }
    return { name: providerName, provider }
  }

  /**
   * Resolve and validate the configured member permission preset (OS sandbox
   * policy) before a child is created. Empty config means inherit the root
   * session's permission preset. Fails closed if a preset is configured but the
   * DSH permissionPresets service or preset is unavailable.
   */
  memberPermissionPresetService() {
    const name = this.config.memberPermissionPreset
    if (typeof name !== 'string' || name.length === 0) return undefined
    const service = this.ctx.get?.('permissionPresets')
    if (service === undefined || typeof service.resolve !== 'function' || typeof service.set !== 'function') {
      throw new TeamError(
        `memberPermissionPreset "${name}" is configured, but the DSH permissionPresets service is unavailable; applying an unenforced member sandbox is refused.`,
        'TEAM_PERMISSION_PRESET_UNAVAILABLE',
        { preset: name },
      )
    }
    try {
      service.resolve(name)
    } catch (error) {
      throw new TeamError(
        `memberPermissionPreset "${name}" is not defined in the profile: ${messageOf(error)}. Define the permission preset or clear memberPermissionPreset.`,
        'TEAM_PERMISSION_PRESET_UNAVAILABLE',
        { preset: name },
      )
    }
    return service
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
  async runMember({ role, taskId, prompt, contextMode, presetId, label, exec, root, writeScopes, allowShell, workspaceRoot, isolation, agentOptions }) {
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
    try {
      // Persist the member count/token hold before any child can start; a
      // reload must not forget a member that was already created.
      this.persistRootState(root.id)
    } catch (error) {
      this.ledger.finishReservation(reservation, { established: false })
      throw error
    }
    const member = {
      childId,
      rootId: root.id,
      taskId,
      roleId: role.id,
      role,
      contextMode,
      writeScopes: Array.isArray(writeScopes) ? [...writeScopes] : undefined,
      allowShell: allowShell !== false,
      workspaceRoot: typeof workspaceRoot === 'string' ? workspaceRoot : undefined,
      isolation: isolation === 'worktree' ? 'worktree' : 'shared',
      agentOptions: isPlainObject(agentOptions) ? { ...agentOptions } : undefined,
      permissionPreset: undefined,
      abortController: new AbortController(),
      abortReason: undefined,
      rootAgent: root,
      agent: undefined,
      boundary: undefined,
      toolCalls: [],
      toolResults: new Map(),
      steps: 0,
      usageTokens: 0,
      chargedTokens: 0,
    }
    this.members.set(childId, member)
    const controller = member.abortController
    const parentSignal = exec.signal
    const onParentAbort = () => {
      if (!controller.signal.aborted) controller.abort()
    }
    if (parentSignal?.aborted) onParentAbort()
    else parentSignal?.addEventListener?.('abort', onParentAbort, { once: true })
    const deadline = Date.now() + this.config.memberTimeoutMs
    /**
     * Race one activation phase against the member deadline and abort signal.
     * A timeout/abort error is attached to the member so token-budget aborts
     * retain their specific TEAM_TOKEN_BUDGET reason.
     * @param {Promise<any>} operation
     * @param {string} stage
     */
    const guarded = (operation, stage) => new Promise((resolve, reject) => {
      let settled = false
      let timer
      const finish = (fn, value) => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        controller.signal.removeEventListener('abort', onAbort)
        fn(value)
      }
      const onAbort = () => {
        const error = member.abortReason ?? new TeamError(
          `Member "${role.id}:${taskId}" was aborted while waiting for ${stage}; the task was not recorded.`,
          'TEAM_MEMBER_ABORTED',
          { taskId, role: role.id, childId, stage },
        )
        finish(reject, error)
      }
      controller.signal.addEventListener('abort', onAbort, { once: true })
      if (controller.signal.aborted) {
        onAbort()
        return
      }
      timer = setTimeout(() => {
        const error = new TeamError(
          `Member "${role.id}:${taskId}" exceeded memberTimeoutMs (${this.config.memberTimeoutMs} ms) while waiting for ${stage} and was aborted. The task was not recorded; inspect partial workspace changes and retry.`,
          'TEAM_MEMBER_TIMEOUT',
          { taskId, role: role.id, childId, stage, memberTimeoutMs: this.config.memberTimeoutMs },
        )
        member.abortReason = error
        controller.abort(error)
        finish(reject, error)
      }, Math.max(0, deadline - Date.now()))
      timer.unref?.()
      operation.then(value => finish(resolve, value), error => finish(reject, error))
    })
    let activation
    let established = false
    try {
      this.memberPermissionPresetService()
      if (presetId !== undefined) await this.requirePresetReady(presetId)
      activation = await guarded(this.ctx.subagents.startActivation({
        provider: contextMode === 'fork' ? this.config.forkProvider : this.config.spawnProvider,
        label,
        childId,
        prompt: [{ type: 'text', text: prompt.text }],
        parent: exec.agent,
        signal: controller.signal,
        outputSchema: role.outputSchema,
        maxDepth: this.config.maxSubagentDepth,
        delivery: 'caller',
        ...(typeof workspaceRoot === 'string' ? { cwd: workspaceRoot } : {}),
        ...(isPlainObject(agentOptions) ? { agentOptions } : {}),
        ...(presetId === undefined ? {} : { agentPreset: presetId }),
      }), 'activation')
      established = true
      if (this.config.memberPermissionPreset.length > 0 && member.permissionPreset !== this.config.memberPermissionPreset) {
        throw new TeamError(
          `memberPermissionPreset "${this.config.memberPermissionPreset}" was not applied to child ${childId} before activation; aborting the member.`,
          'TEAM_PERMISSION_PRESET_UNAVAILABLE',
          { preset: this.config.memberPermissionPreset, childId },
        )
      }
      const result = await guarded(activation.result, 'result')
      this.collectChildEvidence(member)
      if (controller.signal.aborted) {
        throw member.abortReason ?? new TeamError(
          `Member "${role.id}:${taskId}" was aborted before its result could be accepted; the task was not recorded.`,
          'TEAM_MEMBER_ABORTED',
          { taskId, role: role.id, childId },
        )
      }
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
      parentSignal?.removeEventListener?.('abort', onParentAbort)
      this.members.delete(childId)
      this.ledger.finishReservation(reservation, { established })
      this.persistRootStateBestEffort(root.id)
    }
  }

  /**
   * Copy accepted worktree changes into the main workspace. Refuses to
   * overwrite any file the main workspace changed since the worktree was
   * snapshotted (parallel disjoint worktrees may have integrated other files),
   * and rejects unsafe destination links or source symlinks. This is the only
   * place an isolated member can affect the main workspace.
   * @param {{ workspaceRoot: string, worktreeDir: string, taskStartTreeHash: string, changedFiles: string[] }} request
   */
  integrateWorktreeChanges({ workspaceRoot, worktreeDir, taskStartTreeHash, changedFiles }) {
    const files = [...new Set(changedFiles)].sort()
    if (files.length === 0) return { applied: 0, integratedFiles: [], mainChangesBefore: [] }
    const mainNow = this.workspaceEvidence.snapshot(workspaceRoot, {
      baseTreeHash: taskStartTreeHash,
      maxChangedFiles: 5_000,
    })
    if (mainNow.changedFilesTruncated) {
      throw new TeamError(
        'Worktree integration blocked: the main workspace changed in too many files to verify a safe merge. The worktree changes were discarded; inspect the main workspace and retry.',
        'TEAM_WORKTREE_INTEGRATION_CONFLICT',
        { taskStartTreeHash, mainChangedFiles: mainNow.changedFiles.slice(0, 100), changedFilesTruncated: true },
      )
    }
    const changedSet = new Set(files)
    const overlap = mainNow.changedFiles.filter(file => changedSet.has(file))
    if (overlap.length > 0) {
      throw new TeamError(
        `Worktree integration conflict: the main workspace changed concurrently in file(s) also changed by this task: ${overlap.slice(0, 10).join(', ')}. The worktree changes were discarded and the main workspace was not overwritten; inspect the main workspace and retry.`,
        'TEAM_WORKTREE_INTEGRATION_CONFLICT',
        {
          taskStartTreeHash,
          conflictingFiles: overlap.slice(0, 100),
          taskChangedFiles: files.slice(0, 100),
          mainChangedFiles: mainNow.changedFiles.slice(0, 100),
          worktreeDir,
        },
      )
    }
    // Preflight every path before applying any change.
    for (const file of files) {
      try {
        assertWritePathContained(workspaceRoot, file)
      } catch (error) {
        throw new TeamError(
          `Worktree integration rejected unsafe path "${file}": ${messageOf(error)}`,
          'TEAM_WORKTREE_INTEGRATION_UNSAFE',
          { file, code: error?.code, worktreeDir },
        )
      }
      const source = path.join(worktreeDir, file)
      let sourceStat
      try {
        sourceStat = fs.lstatSync(source)
      } catch (error) {
        if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') {
          throw new TeamError(
            `Worktree integration could not inspect "${file}": ${messageOf(error)}`,
            'TEAM_WORKTREE_INTEGRATION_FAILED',
            { file },
          )
        }
      }
      if (sourceStat !== undefined && (sourceStat.isSymbolicLink() || !sourceStat.isFile())) {
        throw new TeamError(
          `Worktree integration does not support non-regular changed file "${file}" (symlink or special file). The worktree changes were discarded; the main workspace was not modified.`,
          'TEAM_WORKTREE_INTEGRATION_UNSAFE',
          { file, worktreeDir },
        )
      }
      const destination = path.join(workspaceRoot, file)
      let destinationStat
      try {
        destinationStat = fs.lstatSync(destination)
      } catch (error) {
        if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') {
          throw new TeamError(
            `Worktree integration could not inspect destination "${file}": ${messageOf(error)}`,
            'TEAM_WORKTREE_INTEGRATION_FAILED',
            { file },
          )
        }
      }
      if (destinationStat !== undefined && (destinationStat.isSymbolicLink() || destinationStat.isDirectory())) {
        throw new TeamError(
          `Worktree integration rejected unsafe destination "${file}" (symlink or directory). The worktree changes were discarded; the main workspace was not modified.`,
          'TEAM_WORKTREE_INTEGRATION_UNSAFE',
          { file, worktreeDir },
        )
      }
    }
    let applied = 0
    for (const file of files) {
      const source = path.join(worktreeDir, file)
      const destination = path.join(workspaceRoot, file)
      let sourceStat
      try {
        sourceStat = fs.lstatSync(source)
      } catch (error) {
        if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') {
          throw new TeamError(
            `Worktree integration failed while reading "${file}": ${messageOf(error)}`,
            'TEAM_WORKTREE_INTEGRATION_FAILED',
            { file, applied },
          )
        }
      }
      try {
        if (sourceStat === undefined) {
          fs.rmSync(destination, { force: true })
        } else {
          fs.mkdirSync(path.dirname(destination), { recursive: true })
          const temporary = path.join(path.dirname(destination), `.dsh-worktree-${randomUUID()}.tmp`)
          try {
            fs.copyFileSync(source, temporary)
            fs.renameSync(temporary, destination)
          } catch (error) {
            try {
              fs.rmSync(temporary, { force: true })
            } catch {
              // Best-effort temp cleanup.
            }
            throw error
          }
          if (process.platform !== 'win32') {
            try {
              fs.chmodSync(destination, sourceStat.mode)
            } catch {
              // Mode preservation is best effort.
            }
          }
        }
      } catch (error) {
        throw new TeamError(
          `Worktree integration failed at "${file}" after applying ${applied} file(s): ${messageOf(error)}. The main workspace may be partially updated; inspect and retry.`,
          'TEAM_WORKTREE_INTEGRATION_FAILED',
          { file, applied, worktreeDir },
        )
      }
      applied += 1
    }
    return { applied, integratedFiles: files, mainChangesBefore: mainNow.changedFiles }
  }

  /**
   * Persist one accepted task's full structured record as a filesystem
   * artifact under `<stateDir>/artifacts/<rootHash>/<taskId>.json`. The
   * compact task record stored in ledger/state carries only the artifact
   * path/sha256/bytes; the artifact holds the full output, boundary, scopes,
   * and isolation metadata for inspection or later tooling.
   * @param {string} rootId
   * @param {string} taskId
   * @param {Record<string, any>} record
   */
  persistTaskArtifact(rootId, taskId, record) {
    const directory = path.join(this.stateDir, 'artifacts', sha256Hex(rootId).slice(0, 24))
    const file = path.join(directory, `${validateTaskId(taskId)}.json`)
    const payload = {
      schemaVersion: 1,
      kind: 'software-team-task-artifact',
      rootId,
      taskId,
      recordedAt: Date.now(),
      record,
    }
    const text = `${JSON.stringify(payload, null, 2)}\n`
    const temporary = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
    try {
      fs.mkdirSync(directory, { recursive: true })
      fs.writeFileSync(temporary, text, 'utf8')
      fs.renameSync(temporary, file)
    } catch (error) {
      try {
        fs.rmSync(temporary, { force: true })
      } catch {
        // Best-effort temp cleanup.
      }
      throw new TeamError(
        `Could not write task artifact "${file}": ${messageOf(error)}`,
        'TEAM_ARTIFACT_PERSIST_FAILED',
        { file, taskId },
      )
    }
    return {
      path: file,
      sha256: sha256Hex(text),
      bytes: Buffer.byteLength(text, 'utf8'),
    }
  }

  /**
   * Export a self-contained, hash-bound snapshot of one root's in-memory and
   * durable state (status, ledger, baseline, evidence metrics) to
   * `<stateDir>/exports/`. Read-only with respect to workspace evidence.
   * @param {Record<string, any>} request
   * @param {{ agent?: any }} exec
   */
  exportRootState(request, exec) {
    const root = this.requireLead(exec.agent, TOOL_NAMES.export)
    assertOnlyKeys(request, EXPORT_ARG_KEYS, TOOL_NAMES.export)
    let status
    try {
      status = this.teamStatusResult(root).status
    } catch (error) {
      throw new TeamError(
        `Could not build the root state export: ${messageOf(error)}`,
        'TEAM_EXPORT_FAILED',
        { cause: error?.code },
      )
    }
    let durableState = null
    let durableError
    try {
      const stateFile = rootStateFile(this.stateDir, root.id)
      if (fs.existsSync(stateFile)) durableState = readRootState(this.stateDir, root.id)
    } catch (error) {
      durableError = { code: error?.code ?? 'TEAM_STATE_INVALID', message: messageOf(error) }
    }
    const exportedAt = Date.now()
    const bundle = {
      schemaVersion: 1,
      kind: 'software-team-root-export',
      exportedAt,
      rootId: root.id,
      status,
      durableState,
      ...(durableError === undefined ? {} : { durableError }),
    }
    const text = `${JSON.stringify(bundle, null, 2)}\n`
    const directory = path.join(this.stateDir, 'exports')
    const file = path.join(directory, `${sha256Hex(root.id).slice(0, 24)}-${exportedAt}.json`)
    const temporary = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
    try {
      fs.mkdirSync(directory, { recursive: true })
      fs.writeFileSync(temporary, text, 'utf8')
      fs.renameSync(temporary, file)
    } catch (error) {
      try {
        fs.rmSync(temporary, { force: true })
      } catch {
        // Best-effort temp cleanup.
      }
      throw new TeamError(
        `Could not write the root state export to "${file}": ${messageOf(error)}`,
        'TEAM_EXPORT_FAILED',
        { file },
      )
    }
    const exported = {
      path: file,
      sha256: sha256Hex(text),
      bytes: Buffer.byteLength(text, 'utf8'),
      exportedAt,
      rootId: root.id,
    }
    this.emitOtel('team.state.exported', {
      'team.root.id': root.id,
      'team.export.sha256': exported.sha256,
      'team.export.bytes': exported.bytes,
    })
    return exported
  }

  /**
   * Cancel one active member from the Team Lead's cancellation inbox. The
   * member's abort signal fires; runMember surfaces TEAM_MEMBER_CANCELLED and
   * the dispatch records no task (worktree changes are discarded).
   * @param {Record<string, any>} request
   * @param {{ agent?: any, signal?: AbortSignal, callId?: string }} exec
   */
  cancelMember(request, exec) {
    const root = this.requireLead(exec.agent, TOOL_NAMES.cancel)
    assertOnlyKeys(request, CANCEL_ARG_KEYS, TOOL_NAMES.cancel)
    const taskId = request.taskId === undefined ? undefined : validateTaskId(request.taskId)
    const childId = request.childId === undefined ? undefined : optionalBoundedString(request.childId, 200, 'childId', true)
    const reason = optionalBoundedString(request.reason, 500, 'reason')
    if (taskId === undefined && childId === undefined) {
      throw new TeamError('team_cancel requires taskId or childId of an active member', 'TEAM_INPUT_INVALID', { field: 'taskId' })
    }
    let member
    for (const candidate of this.members.values()) {
      if (candidate.rootId !== root.id) continue
      if (taskId !== undefined && candidate.taskId !== taskId) continue
      if (childId !== undefined && candidate.childId !== childId) continue
      member = candidate
      break
    }
    if (member === undefined) {
      throw new TeamError(
        `No active member matches taskId "${taskId ?? ''}" / childId "${childId ?? ''}" for this Team Lead; the member may already have settled.`,
        'TEAM_MEMBER_NOT_FOUND',
        { taskId, childId },
      )
    }
    const error = new TeamError(
      `Member "${member.roleId}:${member.taskId}" was cancelled by the Team Lead${reason ? `: ${reason}` : ''}. The task was not recorded; worktree changes (if any) were discarded.`,
      'TEAM_MEMBER_CANCELLED',
      { taskId: member.taskId, childId: member.childId, role: member.roleId, reason },
    )
    if (!member.abortController.signal.aborted) {
      member.abortReason = error
      member.abortController.abort(error)
    }
    this.emitOtel('team.member.cancelled', {
      'team.root.id': root.id,
      'team.task.id': member.taskId,
      'team.role': member.roleId,
      'team.member.child_id': member.childId,
    })
    return {
      cancelled: true,
      taskId: member.taskId,
      childId: member.childId,
      role: member.roleId,
    }
  }

  /**
   * Public orchestration entry point behind dispatch_task.
   * @param {Record<string, any>} request
   * @param {{ agent?: any, signal?: AbortSignal, callId?: string }} exec
   */
  async dispatchTask(request, exec) {
    const root = this.requireLead(exec.agent, TOOL_NAMES.dispatch)
    assertOnlyKeys(request, DISPATCH_ARG_KEYS, TOOL_NAMES.dispatch)
    // Restore durable ledger/baseline state (if any) before checking task ids
    // and dependencies after a reload.
    this.prepareRoot(root)
    const role = this.roles.getDispatchRole(request.role)
    const roleArgs = [
      'role',
      'taskId',
      ...Object.keys(role.inputs),
      'writeScopes',
      'allowShell',
      'isolation',
      'dependsOn',
      'contextMode',
      'needsParentContext',
    ]
    assertOnlyKeys(request, roleArgs, TOOL_NAMES.dispatch)
    const taskId = validateTaskId(request.taskId)
    if (this.ledger.hasTask(root.id, taskId)) {
      throw new TeamError(`Task id "${taskId}" already exists for this Team Lead`, 'TEAM_TASK_DUPLICATE', { taskId })
    }
    const writeScopes = request.writeScopes === undefined
      ? defaultWriteScopesFor(role.id)
      : normalizeWriteScopes(request.writeScopes)
    if (request.allowShell !== undefined && typeof request.allowShell !== 'boolean') {
      throw new TeamError('allowShell must be a boolean', 'TEAM_INPUT_INVALID', { field: 'allowShell' })
    }
    const allowShell = request.allowShell !== false
    if (request.isolation !== undefined && !ISOLATION_MODES.includes(request.isolation)) {
      throw new TeamError(
        `isolation must be one of: ${ISOLATION_MODES.join(', ')}`,
        'TEAM_INPUT_INVALID',
        { field: 'isolation' },
      )
    }
    const isolation = request.isolation ?? this.config.isolationMode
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
    const activeWriters = this.activeWritersFor(root.id)
    const blockingWriter = activeWriters.find(active => (
      isolation !== 'worktree'
      || active.isolation !== 'worktree'
      || !writeScopesCanRunInParallel(active.writeScopes ?? [], writeScopes)
    ))
    if (blockingWriter !== undefined) {
      throw new TeamError(
        `Another write-owning task "${blockingWriter.taskId ?? blockingWriter.roleId}" is still active for this Team Lead, so "${taskId}" cannot start. Shared-workspace writers are serialized; parallel writers are allowed only when both tasks use isolation: "worktree" and their writeScopes are provably disjoint. Wait for the active task to settle, use a worktree with disjoint writeScopes, or switch to read-only review_agent which may overlap.`,
        'TEAM_WRITE_SCOPE_CONFLICT',
        {
          taskId,
          requestedIsolation: isolation,
          requestedWriteScopes: writeScopes,
          activeTaskId: blockingWriter.taskId,
          activeRole: blockingWriter.roleId,
          activeIsolation: blockingWriter.isolation,
          activeWriteScopes: blockingWriter.writeScopes,
          activeWriters: activeWriters.map(active => ({
            taskId: active.taskId,
            roleId: active.roleId,
            isolation: active.isolation,
            writeScopes: active.writeScopes,
          })),
        },
      )
    }
    const prompt = this.roles.buildPrompt({
      role,
      taskId,
      inputs,
      dependencies,
      contextMode: context.contextMode,
      writeScopes,
      allowShell,
      isolation,
    })
    // Capture the workspace baseline before the member starts editing. If git
    // or the workspace is unavailable this fails closed before a child exists.
    const baseline = this.ensureBaseline(root)
    // Per-task starting tree for the changed-file audit; this may differ from
    // the cumulative baseline when earlier accepted tasks already edited files.
    // Unrestricted shared tasks cannot violate a scope, so skip the extra
    // snapshot; worktree tasks always need it for diff, audit, and integration.
    const needsScopeAudit = !scopesAllowEverything(writeScopes)
    const needsReportedFilesCheck = role.id === ROLE_IDS.implementer
    const needsPostTask = isolation === 'worktree' || needsScopeAudit || needsReportedFilesCheck
    const taskStartTreeHash = needsPostTask
      ? this.workspaceEvidence.captureTree(baseline.workspaceRoot).treeHash
      : undefined
    const maxAttempts = isolation === 'worktree' ? 1 + this.config.maxMemberRetries : 1
    let attempt = 0
    while (true) {
    let worktreeDir
    let worktreeEvidence
    let worktreeBaseTreeHash
    try {
    if (isolation === 'worktree') {
      // The worktree is created from the exact non-ignored snapshot tree used
      // for taskStartTreeHash, under the plugin state dir, never in the project.
      worktreeDir = path.join(worktreesDirectory(this.stateDir), randomUUID())
      try {
        this.workspaceEvidence.createWorktreeSnapshot(baseline.workspaceRoot, taskStartTreeHash, worktreeDir)
      } catch (error) {
        throw new TeamError(
          `Could not create an isolated worktree for ${role.id}:"${taskId}": ${messageOf(error)}`,
          'TEAM_WORKTREE_UNAVAILABLE',
          { taskId, role: role.id, worktreeDir, cause: error?.code },
        )
      }
      worktreeEvidence = new WorkspaceEvidenceStore()
      try {
        worktreeBaseTreeHash = worktreeEvidence.captureTree(worktreeDir).treeHash
      } catch (error) {
        throw new TeamError(
          `Could not snapshot the isolated worktree for ${role.id}:"${taskId}": ${messageOf(error)}`,
          'TEAM_WORKTREE_UNAVAILABLE',
          { taskId, role: role.id, worktreeDir, cause: error?.code },
        )
      }
      if (worktreeBaseTreeHash !== taskStartTreeHash) {
        throw new TeamError(
          `Isolated worktree snapshot mismatch for ${role.id}:"${taskId}": worktree tree ${worktreeBaseTreeHash} does not equal task start tree ${taskStartTreeHash}.`,
          'TEAM_WORKTREE_UNAVAILABLE',
          { taskId, role: role.id, worktreeDir, worktreeBaseTreeHash, taskStartTreeHash },
        )
      }
    }
    const execution = await this.runMember({
      role,
      taskId,
      prompt,
      contextMode: context.contextMode,
      presetId,
      writeScopes,
      allowShell,
      workspaceRoot: worktreeDir ?? baseline.workspaceRoot,
      isolation,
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
    const taskWorkspaceRoot = worktreeDir ?? baseline.workspaceRoot
    const taskBaseTreeHash = worktreeBaseTreeHash ?? taskStartTreeHash
    const taskEvidence = worktreeEvidence ?? this.workspaceEvidence
    let postTask
    if (needsPostTask) {
      postTask = taskEvidence.snapshot(taskWorkspaceRoot, {
        baseTreeHash: taskBaseTreeHash,
        maxChangedFiles: 5_000,
      })
    }
    if (needsScopeAudit) {
      const outside = outOfScopeChangedFiles(postTask.changedFiles, writeScopes)
      if (outside.length > 0 || postTask.changedFilesTruncated) {
        throw new TeamError(
          `Task ${role.id}:"${taskId}" changed file(s) outside its writeScopes${outside.length > 0 ? `: ${outside.slice(0, 10).join(', ')}` : ' (changed-file list truncated; cannot verify scope)'}. Allowed scopes: ${writeScopes.length === 0 ? '(none)' : writeScopes.join(', ')}. ${isolation === 'worktree' ? 'The member ran in an isolated worktree; its changes were discarded and the main workspace was not modified. The task is not recorded.' : 'The member already ran; its changes remain in the workspace and the task is not recorded. Inspect/revert the out-of-scope changes, then retry with corrected scopes or a new task.'}`,
          'TEAM_WRITE_SCOPE_VIOLATION',
          {
            taskId,
            role: role.id,
            isolation,
            writeScopes,
            outOfScopeFiles: outside.slice(0, 100),
            changedFiles: postTask.changedFiles.slice(0, 100),
            changedFilesTruncated: postTask.changedFilesTruncated,
            ...(isolation === 'worktree' ? { worktreeDir } : {}),
          },
        )
      }
    }
    if (needsReportedFilesCheck) {
      const actual = [...new Set(postTask.changedFiles)].sort()
      const reported = []
      const invalid = []
      for (const file of output.changed_files ?? []) {
        const normalized = typeof file === 'string' ? normalizeWorkspacePath(taskWorkspaceRoot, file) : undefined
        if (normalized === undefined) invalid.push(String(file))
        else reported.push(normalized)
      }
      const reportedSet = [...new Set(reported)].sort()
      const notReported = actual.filter(file => !reportedSet.includes(file))
      const notChanged = reportedSet.filter(file => !actual.includes(file))
      if (postTask.changedFilesTruncated || invalid.length > 0 || notReported.length > 0 || notChanged.length > 0) {
        throw new TeamError(
          `Task ${role.id}:"${taskId}" changed_files does not match the actual task diff.${notReported.length > 0 ? ` Changed but not reported: ${notReported.slice(0, 10).join(', ')}.` : ''}${notChanged.length > 0 ? ` Reported but not changed: ${notChanged.slice(0, 10).join(', ')}.` : ''}${invalid.length > 0 ? ` Invalid/outside-workspace reported paths: ${invalid.slice(0, 10).join(', ')}.` : ''}${postTask.changedFilesTruncated ? ' The changed-file list was truncated and cannot be verified.' : ''} ${isolation === 'worktree' ? 'The member ran in an isolated worktree; its changes were discarded and the main workspace was not modified. The task is not recorded.' : 'The member already ran; its changes remain in the workspace and the task is not recorded.'}`,
          'TEAM_CHANGED_FILES_MISMATCH',
          {
            taskId,
            role: role.id,
            isolation,
            actualChangedFiles: actual.slice(0, 100),
            reportedChangedFiles: reportedSet.slice(0, 100),
            notReported: notReported.slice(0, 100),
            notChanged: notChanged.slice(0, 100),
            invalidReported: invalid.slice(0, 100),
            changedFilesTruncated: postTask.changedFilesTruncated,
            ...(isolation === 'worktree' ? { worktreeDir } : {}),
          },
        )
      }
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
      writeScopes,
      allowShell,
      isolation,
      boundary: member.boundary,
    }
    let artifact
    try {
      artifact = this.persistTaskArtifact(root.id, taskId, record)
    } catch (error) {
      throw new TeamError(
        `Task ${role.id}:"${taskId}" output could not be persisted as a filesystem artifact: ${messageOf(error)}. The task was not recorded${isolation === 'worktree' ? '; the worktree was discarded and the main workspace was not modified.' : '; inspect the workspace before retrying.'}`,
        'TEAM_ARTIFACT_PERSIST_FAILED',
        { taskId, role: role.id, cause: error?.code },
      )
    }
    record.artifact = artifact
    if (isolation === 'worktree') {
      // Only accepted, scope-audited changes cross from the worktree to the
      // main workspace. Integration is the point of no return for task data.
      try {
        this.integrateWorktreeChanges({
          workspaceRoot: baseline.workspaceRoot,
          worktreeDir,
          taskStartTreeHash,
          changedFiles: postTask.changedFiles,
        })
      } catch (error) {
        try {
          fs.rmSync(artifact.path, { force: true })
        } catch {
          // Best-effort cleanup of the unreferenced artifact.
        }
        throw error
      }
    }
    this.ledger.recordTask(root.id, record)
    try {
      this.persistRootState(root.id)
    } catch (error) {
      this.ledger.removeTask(root.id, taskId)
      throw error
    }
    const accepted = {
      taskId,
      role: role.id,
      outcome,
      taskStatus: 'completed',
      childId: member.childId,
      contextMode: context.contextMode,
      visibleTools: member.boundary.visibleTools,
      allowedTools: member.boundary.allowedTools,
      dependsOn: record.dependsOn,
      writeScopes,
      allowShell,
      isolation,
      artifact,
      output,
    }
    this.emitOtel('team.dispatch.accepted', {
      'team.root.id': root.id,
      'team.task.id': taskId,
      'team.role': role.id,
      'team.outcome': outcome,
      'team.isolation': isolation,
      'team.shell_enabled': allowShell,
      'team.write_scopes': writeScopes,
      'team.artifact.sha256': artifact.sha256,
      'team.artifact.bytes': artifact.bytes,
      'team.artifact.path': artifact.path,
      'team.tree.start_hash': taskStartTreeHash,
    })
    return accepted
    } catch (error) {
      const retryClassification = classifyMemberFailure(error, {
        isolation,
        parentSignalAborted: exec.signal?.aborted === true,
      })
      if (attempt + 1 < maxAttempts && retryClassification.retryable) {
        attempt += 1
        this.emitOtel('team.member.retry', {
          'team.root.id': root.id,
          'team.task.id': taskId,
          'team.role': role.id,
          'team.retry.attempt': attempt,
          'team.retry.max_attempts': maxAttempts,
          'team.retry.category': retryClassification.category,
          'team.retry.error_code': retryClassification.code,
        })
        continue
      }
      if (error instanceof TeamError) {
        error.details = {
          ...(isPlainObject(error.details) ? error.details : {}),
          retryClassification,
        }
      }
      throw error
    } finally {
      try {
        worktreeEvidence?.dispose()
      } catch {
        // Best-effort worktree shadow cleanup.
      }
      if (worktreeDir !== undefined) this.workspaceEvidence.removeWorktree(baseline.workspaceRoot, worktreeDir)
    }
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
    // Restore durable ledger/baseline state before resolving dependencies and
    // the latest completed task after a reload.
    this.prepareRoot(root)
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
    this.requireProvider(context.contextMode, { needsPreset: true })
    // Bind the review to the real workspace tree as it is before the reviewer
    // starts. Runtime evidence is generated from this snapshot and is
    // authoritative data; implementer summaries/notes never enter the prompt.
    const baseline = this.requireBaseline(root)
    const before = this.snapshotWorkspace(baseline)
    const presetId = this.selectReviewerPreset(root, before)
    const reviewerRoute = this.reviewerRouteForPreset(presetId)
    if (reviewerRoute !== undefined) {
      this.requireProvider(context.contextMode, { needsPreset: true, needsAgentOptions: true })
    }
    const verification = this.matchingVerificationEvidence(root, before)
    const prompt = this.roles.buildPrompt({
      role,
      taskId,
      inputs,
      dependencies,
      contextMode: context.contextMode,
      reviewCoverage: this.config.reviewCoverage,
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
      ...(reviewerRoute === undefined ? {} : { agentOptions: { provider: reviewerRoute.provider, model: reviewerRoute.model } }),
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
    const usedTools = [...new Set(member.toolCalls.map(call => call.name))]
      .filter(name => !MEMBER_COMMUNICATION_TOOLS.includes(name))
      .sort()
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
      if (this.config.reviewCoverage === 'all') {
        const uncovered = coverage.existingChangedFiles.filter(file => !coverage.inspectedFiles.includes(file))
        if (uncovered.length > 0) {
          throw new TeamError(
            `Reviewer read ${coverage.inspectedFiles.length} of ${coverage.existingChangedFiles.length} existing changed file(s), but reviewCoverage="all" requires every existing changed file to be read successfully. Unread changed file(s): ${uncovered.slice(0, 10).join(', ')}. The review is not recorded; ask the reviewer to read the remaining files and retry.`,
            'TEAM_REVIEW_AUDIT_FAILED',
            {
              reviewCoverage: 'all',
              usedTools,
              inspectedFiles: coverage.inspectedFiles,
              existingChangedFiles: coverage.existingChangedFiles.slice(0, 100),
              uncoveredFiles: uncovered.slice(0, 100),
              readTargets: coverage.readTargets.slice(0, 100),
            },
          )
        }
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
    const reviewed = {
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
      ...(reviewerRoute === undefined ? {} : { reviewerProvider: reviewerRoute.provider, reviewerModel: reviewerRoute.model }),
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
    this.emitOtel('team.review.completed', {
      'team.root.id': root.id,
      'team.review.id': reviewId,
      'team.review.verdict': output.verdict,
      'team.review.reviewer_child_id': member.childId,
      'team.review.reviewer_preset': presetId,
      'team.review.reviewer_provider': reviewerRoute?.provider,
      'team.review.reviewer_model': reviewerRoute?.model,
      'team.review.inspected_files': inspectedFiles.length,
      'team.review.findings': Array.isArray(output.findings) ? output.findings.length : 0,
      'team.review.diff_truncated': diffTruncated,
      'team.review.latest_task_id': latestTask.taskId,
      'team.tree.hash': before.treeHash,
      'team.tree.base_hash': before.baseTreeHash,
      'team.tree.diff_hash': before.diffHash,
    })
    return reviewed
  }

  /**
   * Public entry point behind run_verification.
   * @param {Record<string, any>} request
   * @param {{ agent?: any, signal: AbortSignal, callId?: string }} exec
   */
  async runVerification(request, exec) {
    const root = this.requireLead(exec.agent, TOOL_NAMES.verify)
    assertOnlyKeys(request, VERIFY_ARG_KEYS, TOOL_NAMES.verify)
    const hasCommand = request.command !== undefined && request.command !== null
    const hasMatrix = request.matrix !== undefined
    if (hasCommand && hasMatrix) {
      throw new TeamError('run_verification accepts either command or matrix, not both', 'TEAM_INPUT_INVALID', { field: 'matrix' })
    }
    if (request.labels !== undefined && !hasMatrix) {
      throw new TeamError('run_verification labels can only be used with matrix', 'TEAM_INPUT_INVALID', { field: 'labels' })
    }
    let command
    let matrixSteps
    if (hasMatrix) {
      if (!Array.isArray(request.matrix) || request.matrix.length === 0 || request.matrix.length > MAX_VERIFICATION_MATRIX_STEPS) {
        throw new TeamError(
          `run_verification matrix must be a non-empty array of at most ${MAX_VERIFICATION_MATRIX_STEPS} commands`,
          'TEAM_INPUT_INVALID',
          { field: 'matrix' },
        )
      }
      if (request.labels !== undefined && (!Array.isArray(request.labels) || request.labels.length !== request.matrix.length)) {
        throw new TeamError(
          'run_verification labels must be an array with exactly one label per matrix command',
          'TEAM_INPUT_INVALID',
          { field: 'labels' },
        )
      }
      const seenLabels = new Set()
      matrixSteps = request.matrix.map((rawCommand, index) => {
        const stepCommand = optionalBoundedString(rawCommand, VERIFICATION_COMMAND_MAX_CHARS, `matrix[${index}]`, true)
        validateVerificationCommand(stepCommand, this.guardConfig.testCommandPatterns)
        const rawLabel = request.labels?.[index]
        const stepLabel = rawLabel === undefined
          ? `step-${index + 1}`
          : optionalBoundedString(rawLabel, VERIFICATION_LABEL_MAX_CHARS, `labels[${index}]`, true)
        if (seenLabels.has(stepLabel)) {
          throw new TeamError(`run_verification matrix labels must be unique; duplicate "${stepLabel}"`, 'TEAM_INPUT_INVALID', { label: stepLabel })
        }
        seenLabels.add(stepLabel)
        return { label: stepLabel, command: stepCommand }
      })
    } else {
      command = optionalBoundedString(request.command, VERIFICATION_COMMAND_MAX_CHARS, 'command', true)
      validateVerificationCommand(command, this.guardConfig.testCommandPatterns)
    }
    const workdir = optionalBoundedString(request.workdir, VERIFICATION_WORKDIR_MAX_CHARS, 'workdir')
    const label = hasMatrix ? undefined : optionalBoundedString(request.label, VERIFICATION_LABEL_MAX_CHARS, 'label')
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
    if (matrixSteps !== undefined) {
      return this.runVerificationMatrix({
        root,
        steps: matrixSteps,
        shellName,
        workdir: verificationWorkdir,
        baseline,
        runId,
        startedAt,
        signal: exec.signal,
      })
    }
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

  /**
   * Run one in-process shell step for a verification matrix without recording
   * any evidence. Each step gets the same shell/workdir/timeout policy as a
   * single run_verification call.
   */
  async executeVerificationStep({ root, shellName, shellArgs, command, label, signal }) {
    const startedAt = Date.now()
    const duration = () => Math.max(0, Date.now() - startedAt)
    const errorStep = output => ({
      label,
      command,
      status: 'error',
      passed: false,
      exitCode: null,
      timedOut: false,
      signal: null,
      output,
      outputHash: sha256Hex(String(output)),
      outputChars: String(output).length,
      durationMs: duration(),
    })
    let shellResult
    try {
      const batch = await this.ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: `team-verify-${randomUUID()}`,
          name: shellName,
          arguments: JSON.stringify(shellArgs),
        }],
        signal,
        agent: root,
      })
      shellResult = batch.results[0]?.result
    } catch (error) {
      if (signal?.aborted) throw error
      return errorStep(`Could not run the command through ${shellName}: ${excerpt(messageOf(error), VERIFICATION_OUTPUT_MAX_CHARS)}`)
    }
    if (shellResult === undefined) return errorStep('The host shell returned no result.')
    if (shellResult.isError === true) {
      return errorStep(excerpt(contentText(shellResult.content) || shellResult.error?.message || 'The host shell reported an error.', VERIFICATION_OUTPUT_MAX_CHARS))
    }
    const value = shellResult.value
    if (!isPlainObject(value)) return errorStep('The host shell returned an unexpected result shape.')
    const kind = value.kind
    const exitCode = kind === 'foreground' && Number.isInteger(value.exitCode) ? value.exitCode : null
    const timedOut = value.timedOut === true || (kind !== undefined && kind !== 'foreground')
    const signalValue = typeof value.signal === 'string' ? value.signal : null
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
      && signalValue === null
      && stopped === undefined
      && !sandboxDenied
    const status = passed ? 'passed' : (kind === 'foreground' ? 'failed' : 'error')
    const parts = []
    if (stdout.length > 0) parts.push(stdout)
    if (stderr.length > 0) parts.push(`[stderr]\n${stderr}`)
    if (sandbox instanceof Object && sandboxDenied) parts.push(`[sandbox denied or failed in mode ${String(sandbox.mode ?? 'unknown')}]`)
    if (timedOut) parts.push('[timed out or not a foreground result]')
    if (signalValue !== null) parts.push(`[killed by signal: ${signalValue}]`)
    if (stopped !== undefined) parts.push(`[stopped: ${stopped}]`)
    if (kind !== undefined && kind !== 'foreground') parts.push(`[shell result kind: ${String(kind)}]`)
    const output = parts.length > 0 ? parts.join('\n') : '(no output)'
    return {
      label,
      command,
      status,
      passed,
      exitCode,
      timedOut,
      signal: signalValue,
      output,
      outputHash: sha256Hex(output),
      outputChars: output.length,
      durationMs: duration(),
    }
  }

  /**
   * Run a verification matrix sequentially. Every step must pass; evidence is
   * captured once after all steps so the whole matrix is bound to one tree.
   */
  async runVerificationMatrix({ root, steps, shellName, workdir, baseline, runId, startedAt, signal }) {
    const checks = []
    for (const step of steps) {
      const shellArgs = {
        command: step.command,
        description: step.label,
        timeoutMs: this.config.verificationTimeoutMs,
        run_in_background: false,
        workdir,
      }
      checks.push(await this.executeVerificationStep({
        root,
        shellName,
        shellArgs,
        command: step.command,
        label: step.label,
        signal,
      }))
    }
    const passed = checks.every(check => check.passed)
    const status = passed ? 'passed' : (checks.some(check => check.status === 'failed') ? 'failed' : 'error')
    const firstFailure = checks.find(check => !check.passed)
    const fullOutput = checks.map(check => `[matrix ${check.label}] ${check.command}\n${check.output}`).join('\n')
    return this.verificationResult({
      runId,
      status,
      exitCode: passed ? 0 : (firstFailure?.exitCode ?? null),
      timedOut: checks.some(check => check.timedOut),
      signal: checks.find(check => check.signal !== null)?.signal ?? null,
      command: `matrix(${checks.map(check => check.label).join(',')})`,
      workdir,
      output: fullOutput,
      shellTool: shellName,
      startedAt,
      baseline,
      checks,
    })
  }

  verificationResult({ runId, status, exitCode, timedOut, signal, command, workdir, label, output, shellTool, startedAt, baseline, checks }) {
    // Capture the post-run workspace state synchronously. A capture failure
    // throws from here, so no unbound verification result is ever recorded.
    const treeState = this.workspaceEvidence.snapshot(baseline.workspaceRoot, { baseTreeHash: baseline.baseTreeHash })
    const fullOutput = String(output)
    const resultChecks = Array.isArray(checks)
      ? checks.map(check => ({ ...check, output: truncateOutput(check.output, VERIFICATION_META_OUTPUT_MAX_CHARS) }))
      : undefined
    const result = {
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
      outputHash: sha256Hex(fullOutput),
      outputChars: fullOutput.length,
      ...(resultChecks === undefined ? {} : { checks: resultChecks }),
      shellTool,
      treeHash: treeState.treeHash,
      baseTreeHash: treeState.baseTreeHash,
      diffHash: treeState.diffHash,
    }
    this.emitOtel('team.verification', {
      'team.run.id': runId,
      'team.verification.status': status,
      'team.verification.passed': status === 'passed',
      'team.verification.exit_code': exitCode,
      'team.verification.command': command,
      'team.verification.shell': shellTool,
      'team.verification.workdir': workdir,
      'team.verification.output_hash': result.outputHash,
      'team.verification.output_chars': result.outputChars,
      'team.verification.matrix_steps': result.checks?.length,
      'team.tree.hash': treeState.treeHash,
      'team.tree.base_hash': treeState.baseTreeHash,
      'team.tree.diff_hash': treeState.diffHash,
    })
    return result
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
    const authorization = {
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
      diffHash: evidence.diffHash,
      note: 'Evidence gate passed for this workspace tree. This tool records merge authorization only and does not run git; any actual merge/commit tool or git command is guarded by the same evidence and current-tree check.',
    }
    this.emitOtel('team.merge.authorized', {
      'team.root.id': root.id,
      'team.merge.change_id': changeId,
      'team.merge.review_id': evidence.reviewId,
      'team.merge.verification_run_id': evidence.verificationRunId,
      'team.merge.latest_task_id': evidence.latestTaskId,
      'team.merge.reviewed_tasks': evidence.reviewedTaskIds,
      'team.tree.hash': evidence.treeHash,
      'team.tree.base_hash': evidence.baseTreeHash,
      'team.tree.diff_hash': evidence.diffHash,
      'team.merge.target_branch': targetBranch,
      'team.merge.human_approved': evidence.humanApproval?.approved === true,
    })
    return authorization
  }

  /**
   * Ask the human owner to approve a merge authorization. This runs only when
   * config.requireMergeApproval is true and only for the model-facing
   * merge_change tool; direct Service callers bypass the prompt. It gates
   * merge_change authorization, not protected shell git commands, which still
   * use the evidence guard directly.
   * @param {Record<string, any>} request
   * @param {Record<string, any>} authorization
   * @param {{ agent?: any, signal: AbortSignal }} exec
   */
  async askMergeApproval(request, authorization, exec) {
    // Use only the injected-service lookup: reading ctx.userQuestions directly
    // throws in Cordis when the optional service is not declared in inject
    // (observed in the real headless E2E).
    const service = this.ctx.get?.('userQuestions')
    if (service === undefined || typeof service.ask !== 'function') {
      throw new TeamError(
        'Merge authorization requires human approval, but the userQuestions service is unavailable. The merge was not authorized.',
        'TEAM_MERGE_APPROVAL_UNAVAILABLE',
        { changeId: authorization.changeId },
      )
    }
    const detail = [
      `changeId: ${authorization.changeId}`,
      `verification: ${authorization.verificationRunId}`,
      `review: ${authorization.reviewId}`,
      `reviewed tasks: ${authorization.reviewedTaskIds.join(', ')}`,
      `tree: ${authorization.treeHash}`,
      `baseline: ${authorization.baseTreeHash}`,
      ...(authorization.targetBranch === undefined ? [] : [`target branch: ${authorization.targetBranch}`]),
      ...(authorization.summary === undefined ? [] : [`summary: ${authorization.summary}`]),
      'This approval authorizes the reviewed workspace tree only; merge_change itself does not run git.',
    ].join('\n')
    let answer
    try {
      answer = await service.ask({
        questions: [{
          id: 'merge-approval',
          header: 'Approve merge authorization',
          question: `Approve merge authorization for change "${authorization.changeId}" on the reviewed workspace tree?`,
          detail,
          options: [
            { label: 'Approve', description: 'Authorize this reviewed tree for merge/commit.' },
            { label: 'Reject', description: 'Do not authorize this merge.' },
          ],
          intent: { kind: 'approval', approve: 'Approve', reject: 'Reject' },
        }],
        agent: exec.agent,
        signal: exec.signal,
      })
    } catch (error) {
      throw new TeamError(
        `Human merge approval could not be obtained: ${messageOf(error)}. The merge was not authorized.`,
        'TEAM_MERGE_APPROVAL_FAILED',
        { changeId: authorization.changeId },
      )
    }
    const approval = Array.isArray(answer?.answers)
      ? answer.answers.find(item => item?.id === 'merge-approval')
      : undefined
    const approved = Array.isArray(approval?.selected) && approval.selected.includes('Approve')
    if (!approved) {
      this.emitOtel('team.merge.human_denied', { 'team.merge.change_id': authorization.changeId })
      throw new TeamError(
        `Merge authorization for change "${authorization.changeId}" was not approved by the user. The merge was not authorized.`,
        'TEAM_MERGE_APPROVAL_DENIED',
        { changeId: authorization.changeId },
      )
    }
    this.emitOtel('team.merge.human_approved', {
      'team.merge.change_id': authorization.changeId,
      'team.merge.question_id': 'merge-approval',
    })
    return { required: true, approved: true, questionId: 'merge-approval' }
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

  teamExportTool() {
    return defineTool({
      name: TOOL_NAMES.export,
      description: 'Export a hash-bound JSON bundle of this Team Lead root state: status snapshot (limits, usage, tasks, baseline, merge readiness, evidence metrics), durable state (ledger/baseline) when present, and any state read error. Writes under <stateDir>/exports/ and returns its path/sha256/bytes. Read-only with respect to workspace evidence; Lead-only; the bundle contains task outputs and paths, so treat it as sensitive user data.',
      parameters: {},
      host: 'independent',
      isConcurrencySafe: () => true,
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            path: { type: 'string', required: true },
            sha256: { type: 'string', required: true },
            bytes: { type: 'number', required: true },
            exportedAt: { type: 'number', required: true },
            rootId: { type: 'string', required: true },
          },
        },
        render: (_args, value) => textBlock([
          `Exported root state for ${value.rootId}.`,
          `path: ${value.path}`,
          `sha256: ${value.sha256}; bytes: ${value.bytes}; exportedAt: ${new Date(value.exportedAt).toISOString()}`,
        ].join('\n')),
      },
      execute: async (args, exec) => {
        try {
          return this.exportRootState(args, exec)
        } catch (error) {
          throw asHarnessError(error)
        }
      },
    })
  }

  teamCancelTool() {
    return defineTool({
      name: TOOL_NAMES.cancel,
      description: 'Cancel one active team member (implementer, tester, or reviewer) in the current Team Lead tree. The member abort signal fires; the in-flight dispatch/review surfaces TEAM_MEMBER_CANCELLED and records no task (worktree changes are discarded, main workspace is not modified). Lead-only; useful with concurrent tool calls or host/user cancellation orchestration. Does not change evidence freshness.',
      parameters: {
        taskId: { type: 'string', description: 'Active task id to cancel (for example "impl-1").' },
        childId: { type: 'string', description: 'Optional active child session id to cancel instead of/with taskId.' },
        reason: { type: 'string', description: 'Optional short cancellation reason recorded in the error details.' },
      },
      host: 'independent',
      isConcurrencySafe: () => true,
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            cancelled: { type: 'boolean', required: true },
            taskId: { type: 'string', required: true },
            childId: { type: 'string', required: true },
            role: { type: 'string', required: true },
          },
        },
        render: (_args, value) => textBlock(`Cancelled ${value.role} task "${value.taskId}" (child ${value.childId}).`),
      },
      execute: async (args, exec) => {
        try {
          return this.cancelMember(args, exec)
        } catch (error) {
          throw asHarnessError(error)
        }
      },
    })
  }

  teamStatusTool() {
    return defineTool({
      name: TOOL_NAMES.status,
      description: 'Read-only status and audit snapshot for the Team Lead: limits, remaining budget/member slots, active writer, durable state/baseline health, task ledger summaries, merge readiness, and evidence/metrics from the Session log. Never records evidence or mutates the workspace. Only the Team Lead may call it.',
      parameters: {},
      host: 'independent',
      isConcurrencySafe: () => true,
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            status: { type: 'json', required: true },
            text: { type: 'string', required: true },
          },
        },
        render: (_args, value) => textBlock(value.text),
      },
      execute: async (_args, exec) => {
        try {
          return this.teamStatusResult(exec.agent)
        } catch (error) {
          throw asHarnessError(error)
        }
      },
    })
  }

  roleContractResult() {
    const limits = this.getLimits()
    const roles = this.roles.listSummaries()
    const lines = [
      `Delegation mode: ${limits.delegationMode}.`,
      `Hard limits: maxMembers=${limits.maxMembers}, maxConcurrent=${limits.maxConcurrent}, tokenBudget=${limits.tokenBudget}, memberTokenOverhead=${limits.memberTokenOverhead}, memberTimeoutMs=${limits.memberTimeoutMs}, maxPayloadChars=${limits.maxPayloadChars}.`,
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
      'Workflow: dispatch_task (implementer) -> optional dispatch_task (tester) -> run_verification -> review_agent (after the final verification) -> merge_change. Direct built-in subagent/workflow tools and built-in team_task_create/team_task_update are denied; merge/commit shell commands and protected tools require fresh test evidence followed by an independent review after the last code change. Evidence is bound to the real workspace tree: dispatch_task captures a baseline before the member edits, run_verification accepts one simple test command or a sequential matrix of up to 8 commands (optional labels) where every step must pass, and binds its result to the post-run tree, the blind reviewer must read an existing changed file when the diff contains one, and any edit after verification or during review invalidates the evidence. Workspace tree evidence requires git and uses a persistent shadow repository under the plugin state directory; the workspace itself is never modified. Task ledger, accounting, and baseline are durable across reloads under stateDir; missing or corrupt state fails closed. dispatch_task accepts optional workspace-relative writeScopes (implementer default **; tester default test patterns; [] allows no file writes), allowShell=false (removes shell tools), isolation="worktree" runs a writer in a detached snapshot worktree, and parallel writers require both tasks to use worktree with provably disjoint writeScopes (shared writers remain serialized); accepted worktree changes are integrated after audits and integration conflicts fail closed; write/edit/apply_patch are enforced before execution (including symlink/junction containment), restricted tasks are audited against actual changed files, an implementer changed_files report must match the actual diff, and the Lead is denied workspace mutations and verification while a writer member runs. requireMergeApproval defaults to true: merge_change asks the human via userQuestions after the evidence gate, and protected shell git/named merge tools require a human-approved merge_change bound to the current tree; rejection, unavailability, or missing approval fails closed. requiredReviewPasses>1 additionally requires that many distinct passing independent reviews recorded after the latest verification and latest code change for the current tree (MERGE_REVIEW_QUORUM otherwise); optional reviewerPresets (up to 8 preset ids, configured in the profile) rotates reviews across presets and requires up to min(requiredReviewPasses, pool size) distinct presets in the quorum. Use team_status for a read-only snapshot of budget, tasks, baseline/state health, merge readiness, and evidence metrics.',
    ]
    return { limits, roles, text: lines.join('\n') }
  }

  /**
   * Read-only status/audit snapshot for the Team Lead. Never records evidence,
   * never mutates the workspace, and reports state/recovery/summary problems as
   * data instead of hiding them.
   * @param {any} agent
   */
  teamStatusResult(agent) {
    this.requireLead(agent, TOOL_NAMES.status)
    const rootId = agent.id
    const limits = this.getLimits()
    let stateError
    try {
      this.prepareRoot(agent, { lease: false })
    } catch (error) {
      stateError = { code: error?.code ?? 'TEAM_STATE_INVALID', message: messageOf(error) }
    }
    const ledgerState = this.ledger.stateOf(rootId)
    const baseline = this.baselines.get(rootId)
    const activeWriter = this.activeWriterFor(rootId)
    const committed = this.ledger.committedTokens(rootId)
    const tasks = this.ledger.listTasks(rootId).map(task => ({
      taskId: task.taskId,
      role: task.role,
      outcome: task.outcome,
      taskStatus: task.taskStatus,
      dependsOn: Array.isArray(task.dependsOn) ? task.dependsOn : [],
      writeScopes: Array.isArray(task.writeScopes) ? task.writeScopes : undefined,
      allowShell: typeof task.allowShell === 'boolean' ? task.allowShell : undefined,
      isolation: typeof task.isolation === 'string' ? task.isolation : undefined,
      artifact: isPlainObject(task.artifact) ? task.artifact : undefined,
      childId: task.childId,
    }))
    let mergeReadiness
    try {
      const analysis = this.inspectMergeEvidence(agent, {
        currentTool: TOOL_NAMES.merge,
        currentArgs: { changeId: tasks.at(-1)?.taskId ?? '__no_task__' },
        lease: false,
      })
      mergeReadiness = {
        applicable: analysis.applicable === true,
        allowed: analysis.allowed === true,
        code: analysis.code,
        reason: analysis.reason,
        ...(isPlainObject(analysis.evidence?.humanApproval) ? { humanApproval: analysis.evidence.humanApproval } : {}),
        ...(isPlainObject(analysis.evidence?.reviewQuorum) ? { reviewQuorum: analysis.evidence.reviewQuorum } : {}),
      }
    } catch (error) {
      mergeReadiness = { applicable: true, allowed: false, code: error?.code ?? 'TEAM_STATUS_MERGE_UNAVAILABLE', reason: messageOf(error) }
    }
    let metrics
    try {
      metrics = summarizeTeamEvents(this.eventsFor(agent))
    } catch (error) {
      metrics = { error: messageOf(error) }
    }
    const stateFile = rootStateFile(this.stateDir, rootId)
    const status = {
      delegationMode: limits.delegationMode,
      limits,
      config: {
        requireMergeApproval: this.config.requireMergeApproval,
        isolationMode: this.config.isolationMode,
        reviewCoverage: this.config.reviewCoverage,
        requiredReviewPasses: this.config.requiredReviewPasses,
        reviewerPresets: this.reviewerPresetPool(),
        reviewerModels: [...this.config.reviewerModels],
        maxMemberSteps: this.config.maxMemberSteps,
        maxMemberRetries: this.config.maxMemberRetries,
        memberPermissionPreset: this.config.memberPermissionPreset,
        otelEnabled: this.otel.enabled,
        otelEndpoint: this.config.otelEndpoint,
        stateRetentionDays: this.config.stateRetentionDays,
        stateDir: this.stateDir,
        evidenceVersion: EVIDENCE_VERSION,
      },
      state: {
        stateDir: this.stateDir,
        stateFile,
        stateFileExists: fs.existsSync(stateFile),
        hydrated: this.hydratedRoots.has(rootId),
        error: stateError,
        gc: this.lastStatePrune ?? null,
        baseline: baseline === undefined
          ? null
          : {
              workspaceRoot: baseline.workspaceRoot,
              baseTreeHash: baseline.baseTreeHash,
              capturedAt: baseline.capturedAt,
            },
      },
      usage: {
        members: ledgerState.members,
        active: ledgerState.active,
        tokensSpent: ledgerState.tokensSpent,
        reservedTokens: Math.max(0, committed - ledgerState.tokensSpent),
        remainingTokens: Math.max(0, limits.tokenBudget - committed),
        remainingMemberSlots: Math.max(0, limits.maxMembers - ledgerState.members),
        activeWriter: activeWriter === undefined
          ? null
          : {
              taskId: activeWriter.taskId,
              roleId: activeWriter.roleId,
              writeScopes: activeWriter.writeScopes,
              allowShell: activeWriter.allowShell,
            },
        activeWriters: this.activeWritersFor(rootId).map(writer => ({
          taskId: writer.taskId,
          roleId: writer.roleId,
          isolation: writer.isolation,
          workspaceRoot: writer.workspaceRoot,
          writeScopes: writer.writeScopes,
          allowShell: writer.allowShell,
        })),
      },
      tasks,
      latestTaskId: tasks.at(-1)?.taskId,
      mergeReadiness,
      metrics,
    }
    const lines = [
      `Delegation mode: ${limits.delegationMode}; requireMergeApproval=${String(this.config.requireMergeApproval)}; isolationMode=${this.config.isolationMode}; reviewerPresets=[${this.reviewerPresetPool().join(', ')}]; reviewerModels=[${this.config.reviewerModels.join(', ')}]; memberPermissionPreset=${this.config.memberPermissionPreset || '(inherit)'}; otelEnabled=${String(this.otel.enabled)}.`,
      `State: ${JSON.stringify({ stateFile, stateFileExists: status.state.stateFileExists, hydrated: status.state.hydrated, error: stateError ?? null })}`,
      `Baseline: ${baseline === undefined ? '(none)' : `${baseline.baseTreeHash} @ ${baseline.workspaceRoot}`}`,
      `Usage: members=${ledgerState.members}/${limits.maxMembers}, active=${ledgerState.active}, tokensSpent=${ledgerState.tokensSpent}/${limits.tokenBudget}, reserved=${status.usage.reservedTokens}, remaining=${status.usage.remainingTokens}.`,
      `Active writer: ${activeWriter === undefined ? '(none)' : `${activeWriter.taskId ?? activeWriter.roleId} (${activeWriter.roleId}) scopes=${JSON.stringify(activeWriter.writeScopes ?? [])} allowShell=${String(activeWriter.allowShell !== false)}`}`,
      `Tasks (${tasks.length}): ${tasks.length === 0 ? '(none)' : tasks.map(task => `${task.taskId}:${task.role}/${task.outcome}`).join(', ')}`,
      `Merge readiness: ${mergeReadiness.allowed ? 'allowed' : `denied (${mergeReadiness.code ?? 'unknown'})`}${mergeReadiness.reason ? ` — ${mergeReadiness.reason}` : ''}`,
      `Evidence: dispatches=${metrics?.tasks?.total ?? '?'}, verifications=${metrics?.verifications?.attempts ?? '?'} (passed ${metrics?.verifications?.passed ?? '?'}), reviews=${metrics?.reviews?.attempts ?? '?'} (pass ${metrics?.reviews?.passed ?? '?'}), merge authorized=${metrics?.merges?.authorized ?? '?'}, human approved=${metrics?.merges?.humanApproved ?? '?'}, toolErrors=${metrics?.toolErrors?.total ?? '?'}.`,
      ...(metrics?.toolErrors?.recent?.length > 0
        ? [`Recent tool errors: ${metrics.toolErrors.recent.map(item => `#${item.seq} ${item.name ?? 'unknown'}: ${item.message ?? ''}`).join(' | ')}`]
        : []),
    ]
    // The Host requires lossless JSON tool output; strip undefined optional
    // properties (for example an absent merge denial code) before returning.
    return { status: JSON.parse(JSON.stringify(status)), text: lines.join('\n') }
  }

  dispatchTaskTool() {
    return defineTool({
      name: TOOL_NAMES.dispatch,
      description:
        'Create one software-team member (implementer or tester) and wait for its structured result. '
        + 'Members get a clean spawn context by default; fork is only for a task that explicitly needs the parent\'s completed turns. '
        + 'Hard limits (maxMembers, maxConcurrent, tokenBudget) are enforced before creation; tester requires a completed implementer dependency. '
        + 'Optional workspace-relative writeScopes restrict write/edit/apply_patch before execution and are verified against actual post-task changed files; implementer defaults to **, tester defaults to test patterns, and [] allows no file writes. Writer tasks are serialized conservatively; shell commands are not path-scoped by the guard. '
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
        writeScopes: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional workspace-relative glob patterns this task may write (for example ["src/helper.js", "test/**"]). Empty [] allows no file writes. Omitted: implementer defaults to ["**"] (whole workspace); tester defaults to test/**, tests/**, **/*.test.*, **/*.spec.*, **/__tests__/**. write/edit/apply_patch are enforced before execution; shell commands are not path-scoped, but changed files are audited after the task and out-of-scope changes reject the task. Writer tasks are serialized: only one implementer/tester may be active per Team Lead.',
        },
        allowShell: {
          type: 'boolean',
          description: 'Optional; default true. Pass false to remove pwsh/bash from this member (runtime tool restriction and guard) and instruct it not to run commands; the Team Lead runs tests with run_verification. Use together with writeScopes for a no-shell least-privilege task.',
        },
        isolation: {
          type: 'string',
          enum: ISOLATION_MODES,
          description: 'Optional; default from config isolationMode ("shared" unless the profile overrides it). "worktree" starts the member in a detached git worktree created from a shadow-repo snapshot of the current workspace; the member edits only that directory, and dispatch_task integrates accepted changed files into the main workspace after scope/report audits. Parallel writers are allowed only when both use "worktree" and their writeScopes are provably disjoint; integration conflicts fail closed and discard the worktree changes.',
        },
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
            writeScopes: { type: 'array', items: { type: 'string' }, required: true },
            allowShell: { type: 'boolean', required: true },
            isolation: { type: 'string', enum: ['shared', 'worktree'], required: true },
            artifact: {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: { type: 'string', required: true },
                sha256: { type: 'string', required: true },
                bytes: { type: 'number', required: true },
              },
            },
            output: { type: 'json', required: true },
          },
        },
        render: (_args, value) => textBlock([
          `Task ${value.taskId} (${value.role}) finished with outcome "${value.outcome}" and taskStatus "${value.taskStatus}".`,
          `child: ${value.childId}; context: ${value.contextMode}; tools: ${value.visibleTools.join(', ') || '(none)'}`,
          `write scopes: ${value.writeScopes.length === 0 ? '(none)' : value.writeScopes.join(', ')}`,
          `shell access: ${value.allowShell ? 'enabled by role/preset' : 'disabled'}`,
          `isolation: ${value.isolation}`,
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
            reviewerProvider: { type: 'string' },
            reviewerModel: { type: 'string' },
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
          ...(typeof value.reviewerProvider === 'string' ? { reviewerProvider: value.reviewerProvider } : {}),
          ...(typeof value.reviewerModel === 'string' ? { reviewerModel: value.reviewerModel } : {}),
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
        + 'Alternatively pass matrix (and optional parallel labels) to run up to 8 simple test commands sequentially; the verification passes only when every step passes, and each step records command, exit code, outputHash/outputChars, duration, and status. '
        + 'The result is bound to the post-run workspace tree state (treeHash, baseline baseTreeHash, cumulative diffHash); if the workspace tree state cannot be captured the tool fails instead of recording unbound evidence. Only the Team Lead may call this tool.',
      parameters: {
        command: { type: 'string', description: 'A single test command to run; must match a configured test command pattern. Required unless matrix is supplied.' },
        matrix: { type: 'array', items: { type: 'string' }, description: 'Optional verification matrix: up to 8 simple test commands run sequentially (for example lint, typecheck, test); every command must pass for the verification to count as passed. Do not combine with command. Each command is still matched against testCommandPatterns and runs through the same host shell/workdir policy.' },
        labels: { type: 'array', items: { type: 'string' }, description: 'Optional step labels parallel to matrix (same length, unique, for example ["lint","typecheck","test"]). Defaults to step-1, step-2, ...' },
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
            outputHash: { type: 'string', required: true },
            outputChars: { type: 'number', required: true },
            checks: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  label: { type: 'string', required: true },
                  command: { type: 'string', required: true },
                  status: { type: 'string', enum: ['passed', 'failed', 'error'], required: true },
                  passed: { type: 'boolean', required: true },
                  exitCode: { oneOf: [{ type: 'integer' }, { type: 'null' }], required: true },
                  timedOut: { type: 'boolean', required: true },
                  signal: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
                  output: { type: 'string', required: true },
                  outputHash: { type: 'string', required: true },
                  outputChars: { type: 'number', required: true },
                  durationMs: { type: 'number', required: true },
                },
              },
            },
            shellTool: { type: 'string', required: true },
            treeHash: { type: 'string', required: true },
            baseTreeHash: { type: 'string', required: true },
            diffHash: { type: 'string', required: true },
          },
        },
        render: (_args, value) => textBlock([
          `Verification ${value.runId}: status "${value.status}", exitCode ${value.exitCode === null ? 'null' : String(value.exitCode)}, timedOut ${String(value.timedOut)}.`,
          `command: ${value.command}`,
          ...(Array.isArray(value.checks)
            ? [`matrix: ${value.checks.map(check => `${check.label}=${check.status}${check.exitCode === null ? '' : `(exit ${check.exitCode})`}`).join(', ')}`]
            : []),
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
          outputHash: value.outputHash,
          outputChars: value.outputChars,
          ...(Array.isArray(value.checks)
            ? { checks: value.checks.map(({ output, ...check }) => check) }
            : {}),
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
        + 'When config.requireMergeApproval is true, a passing evidence gate is followed by a human approval question via userQuestions; rejection, abort, or an unavailable approval service fails closed. '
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
            diffHash: { type: 'string', required: true },
            humanApproval: {
              type: 'object',
              additionalProperties: false,
              properties: {
                required: { type: 'boolean', required: true },
                approved: { type: 'boolean', required: true },
                questionId: { type: 'string', required: true },
              },
            },
            note: { type: 'string', required: true },
          },
        },
        render: (_args, value) => textBlock([
          `Merge authorized for change "${value.changeId}" (latest task ${value.latestTaskId}).`,
          `verification: ${value.verificationRunId}; review: ${value.reviewId}; reviewed tasks: ${value.reviewedTaskIds.join(', ')}`,
          `tree: ${value.treeHash} (baseline ${value.baseTreeHash})`,
          ...(value.humanApproval === undefined ? [] : [`human approval: approved (${value.humanApproval.questionId})`]),
          value.note,
        ].join('\n')),
        presentationMeta: (_args, value) => ({
          kind: META_KINDS.merge,
          version: EVIDENCE_VERSION,
          changeId: value.changeId,
          reviewId: value.reviewId,
          verificationRunId: value.verificationRunId,
          latestTaskId: value.latestTaskId,
          reviewedTaskIds: value.reviewedTaskIds,
          treeHash: value.treeHash,
          baseTreeHash: value.baseTreeHash,
          diffHash: value.diffHash,
          ...(value.humanApproval === undefined ? {} : { humanApproval: value.humanApproval }),
        }),
      },
      execute: async (args, exec) => {
        try {
          const authorization = this.authorizeMerge(args, exec)
          if (!this.config.requireMergeApproval) return authorization
          const humanApproval = await this.askMergeApproval(args, authorization, exec)
          return { ...authorization, humanApproval }
        } catch (error) {
          throw asHarnessError(error)
        }
      },
    })
  }
}

export default TeamOrchestrator
