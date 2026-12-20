/** Evidence-based, monotonic merge/commit/target-branch guard. */

import { TeamError } from './errors.js'
import {
  ALWAYS_MUTATING_TOOLS,
  ALWAYS_NON_MUTATING_TOOLS,
  DEFAULT_PROTECTED_TOOL_PATTERN,
  DEFAULT_PROTECTED_TOOLS,
  DEFAULT_READ_ONLY_TOOLS,
  DEFAULT_SHELL_TOOLS,
  DEFAULT_TEST_COMMAND_PATTERNS,
  EVIDENCE_VERSION,
  META_KINDS,
  REVIEWER_ALLOWED_TOOLS,
  STRUCTURED_OUTPUT_TOOL,
  TOOL_NAMES,
} from './protocol.js'
import { isPlainObject } from './schema.js'
import { guardDenial } from './tool-policy.js'

const PROTECTED_GIT_SUBCOMMANDS = new Set([
  'merge',
  'commit',
  'push',
  'rebase',
  'cherry-pick',
  'revert',
  'pull',
  'am',
])

const GIT_VALUE_OPTIONS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--exec-path',
  '--config-env',
  '--super-prefix',
])

const GIT_BRANCH_WRITE_FLAGS = new Set(['-f', '-D', '-d', '--force', '--delete'])
const GIT_RESET_WRITE_FLAGS = new Set(['--hard', '--merge', '--keep'])
const SHELL_CONTROL_PATTERN = /[;&|<>`\r\n]|\$\(/

/**
 * Validate one evidence-producing test invocation. Only a single simple
 * command is accepted: shell control operators and redirection could append
 * code-changing steps to a "test" run, so they are rejected outright.
 * @param {string} command
 * @param {readonly RegExp[]} patterns
 */
export function validateVerificationCommand(command, patterns) {
  if (SHELL_CONTROL_PATTERN.test(command)) {
    throw new TeamError(
      'run_verification accepts one simple test command only; shell control operators (;, &, |, <, >, backticks, $(), newlines) are not allowed. Put multi-step test workflows in a test script or package.json script.',
      'TEAM_VERIFICATION_COMMAND_REJECTED',
      { command },
    )
  }
  if (!patterns.some(pattern => pattern.test(command))) {
    throw new TeamError(
      'run_verification only accepts commands matching the configured testCommandPatterns; configure a pattern for a custom test runner, or use a standard test command',
      'TEAM_VERIFICATION_COMMAND_REJECTED',
      { command },
    )
  }
  return command
}

/**
 * @param {readonly string[]} patterns
 * @param {string} label
 * @returns {RegExp[]}
 */
export function compileRegexList(patterns, label) {
  const compiled = []
  for (const pattern of patterns) {
    if (typeof pattern !== 'string' || pattern.length === 0) {
      throw new TeamError(`${label} entries must be non-empty strings`, 'TEAM_CONFIG_INVALID', { label })
    }
    try {
      compiled.push(new RegExp(pattern, 'i'))
    } catch (error) {
      throw new TeamError(
        `Invalid regular expression in ${label}: ${pattern} (${error instanceof Error ? error.message : String(error)})`,
        'TEAM_CONFIG_INVALID',
        { label, pattern },
      )
    }
  }
  return compiled
}

/**
 * Normalize and compile all guard settings once at Service init.
 * @param {object} [input]
 */
export function normalizeGuardConfig(input = {}) {
  const protectedTools = [
    ...new Set([
      ...DEFAULT_PROTECTED_TOOLS,
      TOOL_NAMES.merge,
      ...(input.protectedTools ?? []),
    ]),
  ]
  const patternStrings = [DEFAULT_PROTECTED_TOOL_PATTERN, ...(input.protectedToolPatterns ?? [])]
  if (typeof input.protectedToolPattern === 'string' && input.protectedToolPattern.length > 0) {
    patternStrings.push(input.protectedToolPattern)
  }
  const protectedToolRegexes = [...new Set(patternStrings)].map((pattern) => {
    try {
      return new RegExp(pattern, 'i')
    } catch (error) {
      throw new TeamError(
        `Invalid protectedToolPattern: ${pattern} (${error instanceof Error ? error.message : String(error)})`,
        'TEAM_CONFIG_INVALID',
        { pattern },
      )
    }
  })
  const readOnlyTools = [
    ...new Set([
      ...DEFAULT_READ_ONLY_TOOLS,
      ...ALWAYS_NON_MUTATING_TOOLS,
      ...(input.readOnlyTools ?? []),
    ]),
  ]
  const shellTools = [...new Set([...DEFAULT_SHELL_TOOLS, ...(input.shellTools ?? [])])]
  const testCommandPatterns = compileRegexList(
    input.testCommandPatterns ?? DEFAULT_TEST_COMMAND_PATTERNS,
    'testCommandPatterns',
  )
  if (testCommandPatterns.length === 0) {
    throw new TeamError(
      'testCommandPatterns must contain at least one pattern; merge evidence requires a test command',
      'TEAM_CONFIG_INVALID',
      { field: 'testCommandPatterns' },
    )
  }
  const reviewerAllowedTools = [...new Set([...(input.reviewerAllowedTools ?? REVIEWER_ALLOWED_TOOLS)])]
  const reviewerPresets = [...new Set(
    (Array.isArray(input.reviewerPresets) ? input.reviewerPresets : [input.reviewerPreset])
      .filter(id => typeof id === 'string' && id.length > 0),
  )]
  return {
    normalized: true,
    protectedTools,
    protectedSet: new Set(protectedTools),
    protectedToolRegexes,
    readOnlyTools,
    readOnlySet: new Set(readOnlyTools),
    alwaysMutatingSet: new Set(ALWAYS_MUTATING_TOOLS),
    alwaysNonMutatingSet: new Set(ALWAYS_NON_MUTATING_TOOLS),
    shellTools,
    shellSet: new Set(shellTools),
    testCommandPatterns,
    reviewerAllowedTools,
    reviewerAllowedSet: new Set([...reviewerAllowedTools, STRUCTURED_OUTPUT_TOOL]),
    reviewerPreset: reviewerPresets[0] ?? '',
    reviewerPresets,
    reviewerPresetSet: new Set(reviewerPresets),
  }
}

/** @param {unknown} value @returns {any} */
function parseJsonMaybe(value) {
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}

/**
 * @param {string} command
 * @returns {string[]}
 */
function splitCommandSegments(command) {
  return command
    .split(/\r?\n|;|&&|\|\||\||&/)
    .map(segment => segment.trim())
    .filter(segment => segment.length > 0)
}

/**
 * Tokenize one shell segment while removing simple quote pairs.
 * @param {string} segment
 * @returns {string[]}
 */
function tokenizeSegment(segment) {
  /** @type {string[]} */
  const tokens = []
  let current = ''
  let quote = null
  const push = () => {
    if (current.length > 0) tokens.push(current)
    current = ''
  }
  for (const char of segment) {
    if (quote !== null) {
      if (char === quote) quote = null
      else current += char
      continue
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char
      continue
    }
    if (/\s/.test(char)) {
      push()
      continue
    }
    current += char
  }
  push()
  return tokens
}

/** @param {string} token */
function gitTokenKind(token) {
  const normalized = token.toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '')
  return normalized === 'git' ? 'git' : normalized === 'gh' ? 'gh' : undefined
}

/**
 * Detect a direct protected git/gh operation in a shell command without
 * matching unrelated occurrences such as `git log --grep merge`.
 * @param {string} command
 */
export function shellWritesProtectedBranch(command) {
  if (typeof command !== 'string' || command.length === 0) return false
  for (const segment of splitCommandSegments(command)) {
    const tokens = tokenizeSegment(segment)
    for (let index = 0; index < tokens.length; index += 1) {
      const kind = gitTokenKind(tokens[index])
      if (kind === 'git') {
        let cursor = index + 1
        while (cursor < tokens.length && tokens[cursor].startsWith('-')) {
          const option = tokens[cursor]
          cursor += GIT_VALUE_OPTIONS.has(option) ? 2 : 1
        }
        const subcommand = tokens[cursor]?.toLowerCase()
        if (subcommand === undefined) continue
        if (PROTECTED_GIT_SUBCOMMANDS.has(subcommand)) return true
        if (subcommand === 'reset') {
          const rest = tokens.slice(cursor + 1).map(token => token.toLowerCase())
          if (rest.some(token => GIT_RESET_WRITE_FLAGS.has(token))) return true
        }
        if (subcommand === 'branch') {
          const rest = tokens.slice(cursor + 1).map(token => token.toLowerCase())
          if (rest.some(token => GIT_BRANCH_WRITE_FLAGS.has(token))) return true
        }
        if (subcommand === 'checkout') {
          const rest = tokens.slice(cursor + 1)
          if (rest.includes('-B')) return true
        }
        if (subcommand === 'switch') {
          const rest = tokens.slice(cursor + 1)
          if (rest.includes('-C')) return true
        }
      }
      if (kind === 'gh') {
        const rest = tokens.slice(index + 1).map(token => token.toLowerCase())
        if (rest[0] === 'pr' && (rest[1] === 'merge' || rest[1] === 'create')) return true
      }
    }
  }
  return false
}

function collectStrings(value, depth = 0, seen = new Set()) {
  if (depth > 5 || value === null || value === undefined) return []
  if (typeof value === 'string') return [value]
  if (typeof value !== 'object' || seen.has(value)) return []
  seen.add(value)
  return Object.values(value).flatMap(item => collectStrings(item, depth + 1, seen))
}

/** @param {unknown} args */
function shellCommandText(args) {
  if (typeof args === 'string') return args
  if (isPlainObject(args) && typeof args.command === 'string') return args.command
  return collectStrings(args).join('\n')
}

/**
 * @param {string} toolName
 * @param {unknown} args
 * @param {ReturnType<typeof normalizeGuardConfig>} config
 */
export function isProtectedShellCommand(toolName, args, config) {
  if (!config.shellSet.has(toolName)) return false
  const text = shellCommandText(args)
  if (shellWritesProtectedBranch(text)) return true
  // PTC programs embed shell commands inside code/JSON strings. Inspect the
  // raw text for a git invocation when the outer tool is not a direct shell.
  if (toolName !== 'pwsh' && toolName !== 'bash' && /\bgit(?:\.exe)?\b[\s\S]{0,200}?\b(?:merge|commit|push|rebase|cherry-pick|revert|pull|am)\b/i.test(text)) {
    return true
  }
  return false
}

/**
 * @param {string} toolName
 * @param {ReturnType<typeof normalizeGuardConfig>} config
 */
export function isProtectedToolName(toolName, config) {
  if (toolName === TOOL_NAMES.merge || config.protectedTools.includes(toolName)) return true
  return config.protectedToolRegexes.some(regex => regex.test(toolName))
}

/**
 * @param {string} toolName
 * @param {unknown} args
 * @param {ReturnType<typeof normalizeGuardConfig>} config
 */
export function isProtectedInvocation(toolName, args, config) {
  return isProtectedToolName(toolName, config) || isProtectedShellCommand(toolName, args, config)
}

/**
 * A protected shell git operation must be one simple command. A compound
 * command can mutate the workspace before a detected protected operation, so
 * checking evidence against the pre-execution tree would authorize unreviewed
 * changes. Reject shell control operators/redirection for protected commands
 * and require the caller to run the protected operation as its own call.
 * @param {string} toolName
 * @param {unknown} args
 * @param {ReturnType<typeof normalizeGuardConfig>} config
 */
export function protectedShellNeedsSimpleCommand(toolName, args, config) {
  if (!isProtectedShellCommand(toolName, args, config)) return false
  return SHELL_CONTROL_PATTERN.test(shellCommandText(args))
}

/**
 * @param {readonly any[]} events
 */
export function indexToolEvents(events) {
  /** @type {Map<string, any>} */
  const callsById = new Map()
  /** @type {any[]} */
  const calls = []
  /** @type {Map<string, any>} */
  const resultsById = new Map()
  /** @type {any[]} */
  const results = []
  for (const event of events) {
    if (event?.type === 'tool/call' && isPlainObject(event.data) && typeof event.data.callId === 'string') {
      const call = {
        seq: Number(event.seq),
        callId: event.data.callId,
        name: String(event.data.name ?? ''),
        rawArguments: event.data.arguments,
        args: parseJsonMaybe(event.data.arguments),
      }
      calls.push(call)
      callsById.set(call.callId, call)
    } else if (event?.type === 'tool/result' && isPlainObject(event.data)) {
      const message = isPlainObject(event.data.message) ? event.data.message : {}
      const callId = typeof message.toolCallId === 'string' ? message.toolCallId : undefined
      if (callId === undefined) continue
      const result = {
        seq: Number(event.seq),
        callId,
        isError: message.isError === true,
        meta: isPlainObject(event.data.meta) ? event.data.meta : undefined,
        error: event.data.error,
      }
      results.push(result)
      resultsById.set(callId, result)
    }
  }
  return { calls, callsById, results, resultsById }
}

/** @param {ReturnType<typeof normalizeGuardConfig>} config @param {string} name */
function isNonMutating(config, name) {
  if (config.alwaysMutatingSet.has(name)) return false
  if (config.alwaysNonMutatingSet.has(name)) return true
  // Configured read-only tools cannot weaken shell or protected-operation
  // freshness boundaries.
  if (config.shellSet.has(name)) return false
  if (config.protectedSet.has(name) || config.protectedToolRegexes.some(regex => regex.test(name))) return false
  return config.readOnlySet.has(name)
}

/** @param {any[]} calls @param {Map<string, any>} resultsById @param {string} name @param {string | undefined} currentCallId */
function latestAttempt(calls, resultsById, name, currentCallId) {
  let latest
  for (const call of calls) {
    if (call.name !== name || call.callId === currentCallId) continue
    if (latest === undefined || call.seq > latest.seq) latest = call
  }
  if (latest === undefined) return undefined
  return { call: latest, result: resultsById.get(latest.callId) }
}

function denial(reason, code) {
  return { allowed: false, denial: guardDenial(reason, code, 'TeamMergeGuard'), reason, code }
}

/** @param {unknown} value */
function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0
}

/**
 * Evidence bound to the real workspace tree must carry all three hashes.
 * @param {unknown} meta
 */
function hasTreeBinding(meta) {
  return isPlainObject(meta)
    && isNonEmptyString(meta.treeHash)
    && isNonEmptyString(meta.baseTreeHash)
    && isNonEmptyString(meta.diffHash)
}

/**
 * Evaluate merge/commit evidence for the current protected call. The current
 * call is excluded from the mutation scan because DSH logs `tool/call` before
 * running pre-execute policy and guards.
 *
 * When `currentTreeState` is supplied (the live guard always supplies it for
 * protected lead calls), verification and review evidence must both carry
 * `treeHash`, `baseTreeHash`, and `diffHash`, and those hashes must match the
 * current workspace tree and its baseline. Omitting `currentTreeState` keeps
 * the pre-tree-binding behavior for direct callers and old unit fixtures.
 * @param {object} request
 * @param {readonly any[]} request.events
 * @param {string | undefined} request.currentCallId
 * @param {string} request.currentTool
 * @param {unknown} request.currentArgs
 * @param {boolean} request.isLead
 * @param {ReturnType<typeof normalizeGuardConfig>} request.config
 * @param {{ treeHash: string, baseTreeHash: string, diffHash?: string } | { unavailable: true, code?: string, reason?: string }} [request.currentTreeState]
 */
export function analyzeMergeGuard({ events, currentCallId, currentTool, currentArgs, isLead, config, currentTreeState }) {
  const normalized = config?.normalized === true ? config : normalizeGuardConfig(config ?? {})
  if (!isProtectedInvocation(currentTool, currentArgs, normalized)) {
    return { applicable: false, allowed: true }
  }
  if (!isLead) {
    return {
      applicable: true,
      ...denial(
        `Only the Team Lead may invoke protected merge/commit/branch operation "${currentTool}". Team members cannot review, approve, or merge their own work.`,
        'MERGE_LEAD_REQUIRED',
      ),
    }
  }
  if (protectedShellNeedsSimpleCommand(currentTool, currentArgs, normalized)) {
    return {
      applicable: true,
      ...denial(
        `Merge blocked: protected shell git operation "${currentTool}" must be a single simple command. Shell chaining, pipelines, redirection, command substitution, and newlines are not allowed because they can mutate the workspace before the protected operation runs. Split code changes and the protected operation into separate calls, rerun ${TOOL_NAMES.verify} and ${TOOL_NAMES.review} on the resulting tree, then run the simple git command alone.`,
        'MERGE_PROTECTED_SHELL_COMPOUND',
      ),
    }
  }
  /** @type {{ treeHash: string, baseTreeHash: string, diffHash?: string } | undefined} */
  let treeState
  if (currentTreeState !== undefined) {
    if (
      !isPlainObject(currentTreeState)
      || currentTreeState.unavailable === true
      || !isNonEmptyString(currentTreeState.treeHash)
      || !isNonEmptyString(currentTreeState.baseTreeHash)
    ) {
      const code = isPlainObject(currentTreeState) && isNonEmptyString(currentTreeState.code)
        ? currentTreeState.code
        : 'MERGE_TREE_UNAVAILABLE'
      const reason = isPlainObject(currentTreeState) && isNonEmptyString(currentTreeState.reason)
        ? currentTreeState.reason
        : 'Merge blocked: the current workspace tree state is unavailable, so test and review evidence cannot be bound to the workspace.'
      return { applicable: true, ...denial(reason, code) }
    }
    treeState = /** @type {{ treeHash: string, baseTreeHash: string, diffHash?: string }} */ (currentTreeState)
  }
  const treeEnforced = treeState !== undefined
  if (!Array.isArray(events) || events.length === 0) {
    return {
      applicable: true,
      ...denial('Merge blocked: the Team Lead session log is unavailable, so required test and review evidence cannot be verified.', 'MERGE_EVIDENCE_UNAVAILABLE'),
    }
  }
  const { calls, resultsById } = indexToolEvents(events)
  // 1. Last code-changing moment: every non-read-only call counts. Unknown
  // tools are fail-closed mutations. Evidence itself is in ALWAYS_NON_MUTATING.
  let lastMutationMoment = -Infinity
  let pendingMutation
  for (const call of calls) {
    if (call.callId === currentCallId) continue
    if (isNonMutating(normalized, call.name)) continue
    const result = resultsById.get(call.callId)
    if (result === undefined) {
      pendingMutation = call
      break
    }
    lastMutationMoment = Math.max(lastMutationMoment, call.seq, result.seq)
  }
  if (pendingMutation !== undefined) {
    return {
      applicable: true,
      ...denial(
        `Merge blocked: code-changing tool "${pendingMutation.name}" has not settled. Wait for it to finish, then rerun tests and review.`,
        'MERGE_MUTATION_PENDING',
      ),
    }
  }
  // 2. Latest completed dispatch task; this is the change review must cover.
  const completedDispatches = []
  for (const result of [...resultsById.values()].sort((left, right) => left.seq - right.seq)) {
    const call = calls.find(item => item.callId === result.callId)
    if (call === undefined || call.name !== TOOL_NAMES.dispatch) continue
    const meta = result.meta
    if (!isPlainObject(meta) || meta.kind !== META_KINDS.dispatch || meta.version !== EVIDENCE_VERSION) continue
    if (result.isError === true || meta.taskStatus !== 'completed') continue
    if (typeof meta.taskId !== 'string' || typeof meta.role !== 'string' || typeof meta.childId !== 'string') continue
    completedDispatches.push({ result, call, meta })
  }
  const latestDispatch = completedDispatches.at(-1)
  if (latestDispatch === undefined) {
    return {
      applicable: true,
      ...denial(
        'Merge blocked: no completed team implementation task was found in the Team Lead session log. Dispatch an implementer task and complete it before review and merge.',
        'MERGE_IMPLEMENTATION_MISSING',
      ),
    }
  }
  const latestTaskId = latestDispatch.meta.taskId
  const dispatchChildIds = new Set(completedDispatches.map(item => item.meta.childId))
  // 3. Latest verification attempt must pass and be fresh.
  const verificationAttempt = latestAttempt(calls, resultsById, TOOL_NAMES.verify, currentCallId)
  if (verificationAttempt === undefined) {
    return {
      applicable: true,
      ...denial(
        `Merge blocked: no test evidence. Call ${TOOL_NAMES.verify} after the last code change so the exit code is recorded in the session log.`,
        'MERGE_VERIFICATION_MISSING',
      ),
    }
  }
  if (verificationAttempt.result === undefined) {
    return {
      applicable: true,
      ...denial(`Merge blocked: the latest ${TOOL_NAMES.verify} call has not settled.`, 'MERGE_VERIFICATION_IN_PROGRESS'),
    }
  }
  const verifyResult = verificationAttempt.result
  const verifyMeta = verifyResult.meta
  if (
    verifyResult.isError === true
    || !isPlainObject(verifyMeta)
    || verifyMeta.kind !== META_KINDS.verification
    || verifyMeta.version !== EVIDENCE_VERSION
    || typeof verifyMeta.runId !== 'string'
    || typeof verifyMeta.command !== 'string'
  ) {
    return {
      applicable: true,
      ...denial(
        `Merge blocked: the latest ${TOOL_NAMES.verify} call did not produce valid structured test evidence. Rerun the verification and inspect its failure.`,
        'MERGE_VERIFICATION_INVALID',
      ),
    }
  }
  if (treeEnforced && !hasTreeBinding(verifyMeta)) {
    return {
      applicable: true,
      ...denial(
        `Merge blocked: the latest ${TOOL_NAMES.verify} evidence is not bound to a workspace tree (missing treeHash, baseTreeHash, or diffHash). Rerun ${TOOL_NAMES.verify} on this workspace.`,
        'MERGE_VERIFICATION_UNBOUND',
      ),
    }
  }
  if (
    verifyMeta.status !== 'passed'
    || verifyMeta.passed !== true
    || verifyMeta.exitCode !== 0
    || verifyMeta.timedOut === true
  ) {
    return {
      applicable: true,
      ...denial(
        `Merge blocked: the latest test run did not pass (status: ${String(verifyMeta.status)}, exitCode: ${String(verifyMeta.exitCode)}, timedOut: ${String(verifyMeta.timedOut)}). Fix the failures and rerun ${TOOL_NAMES.verify}.`,
        'MERGE_VERIFICATION_FAILED',
      ),
    }
  }
  const matrixChecks = Array.isArray(verifyMeta.checks) && verifyMeta.checks.length > 0 ? verifyMeta.checks : undefined
  if (matrixChecks !== undefined) {
    const allStepsPassed = matrixChecks.every(check => (
      isPlainObject(check)
      && typeof check.command === 'string'
      && check.passed === true
      && check.status === 'passed'
      && check.exitCode === 0
      && check.timedOut !== true
    ))
    if (!allStepsPassed) {
      return {
        applicable: true,
        ...denial(
          `Merge blocked: the latest matrix verification has a step that did not pass. Every matrix step must pass on the current tree; fix the failures and rerun ${TOOL_NAMES.verify}.`,
          'MERGE_VERIFICATION_FAILED',
        ),
      }
    }
  }
  const verificationCommands = matrixChecks === undefined
    ? [verifyMeta.command]
    : matrixChecks.map(check => check.command)
  if (
    normalized.testCommandPatterns.length > 0
    && !verificationCommands.every(command => normalized.testCommandPatterns.some(pattern => pattern.test(command)))
  ) {
    return {
      applicable: true,
      ...denial(
        'Merge blocked: the recorded verification command does not match the configured test command patterns.',
        'MERGE_VERIFICATION_COMMAND_INVALID',
      ),
    }
  }
  if (treeEnforced) {
    if (verifyMeta.treeHash !== treeState.treeHash) {
      return {
        applicable: true,
        ...denial(
          `Merge blocked: verification evidence was captured for workspace tree ${verifyMeta.treeHash}, but the current workspace tree is ${treeState.treeHash}. The workspace changed after verification; rerun ${TOOL_NAMES.verify}, then ${TOOL_NAMES.review}.`,
          'MERGE_VERIFICATION_TREE_MISMATCH',
        ),
      }
    }
    if (verifyMeta.baseTreeHash !== treeState.baseTreeHash) {
      return {
        applicable: true,
        ...denial(
          `Merge blocked: verification evidence was captured against baseline ${verifyMeta.baseTreeHash}, but the current baseline is ${treeState.baseTreeHash}. Rerun ${TOOL_NAMES.verify}, then ${TOOL_NAMES.review}.`,
          'MERGE_VERIFICATION_BASE_MISMATCH',
        ),
      }
    }
    if (isNonEmptyString(treeState.diffHash) && verifyMeta.diffHash !== treeState.diffHash) {
      return {
        applicable: true,
        ...denial(
          `Merge blocked: verification diffHash ${verifyMeta.diffHash} does not match the current workspace diffHash ${treeState.diffHash}. Rerun ${TOOL_NAMES.verify}, then ${TOOL_NAMES.review}.`,
          'MERGE_DIFF_MISMATCH',
        ),
      }
    }
  }
  if (verifyResult.seq <= lastMutationMoment) {
    return {
      applicable: true,
      ...denial(
        `Merge blocked: the latest test evidence (seq ${verifyResult.seq}) predates the most recent code-changing call (seq ${lastMutationMoment}). Rerun ${TOOL_NAMES.verify}, then ${TOOL_NAMES.review}.`,
        'MERGE_VERIFICATION_STALE',
      ),
    }
  }
  // 4. Latest review attempt must pass, be read-only, independent, and cover
  // the latest completed task.
  const reviewAttempt = latestAttempt(calls, resultsById, TOOL_NAMES.review, currentCallId)
  if (reviewAttempt === undefined) {
    return {
      applicable: true,
      ...denial(
        `Merge blocked: no independent review evidence. Call ${TOOL_NAMES.review} with the latest completed task in dependsOn; the reviewer is read-only and cannot be an implementation member.`,
        'MERGE_REVIEW_MISSING',
      ),
    }
  }
  if (reviewAttempt.result === undefined) {
    return {
      applicable: true,
      ...denial(`Merge blocked: the latest ${TOOL_NAMES.review} call has not settled.`, 'MERGE_REVIEW_IN_PROGRESS'),
    }
  }
  const reviewResult = reviewAttempt.result
  const reviewMeta = reviewResult.meta
  if (
    reviewResult.isError === true
    || !isPlainObject(reviewMeta)
    || reviewMeta.kind !== META_KINDS.review
    || reviewMeta.version !== EVIDENCE_VERSION
    || typeof reviewMeta.reviewId !== 'string'
    || typeof reviewMeta.reviewerChildId !== 'string'
    || !Array.isArray(reviewMeta.reviewedTaskIds)
    || !Array.isArray(reviewMeta.reviewerTools)
    || typeof reviewMeta.verdict !== 'string'
  ) {
    return {
      applicable: true,
      ...denial(
        `Merge blocked: the latest ${TOOL_NAMES.review} call did not produce valid review evidence. Rerun the review and inspect its failure.`,
        'MERGE_REVIEW_INVALID',
      ),
    }
  }
  if (treeEnforced && !hasTreeBinding(reviewMeta)) {
    return {
      applicable: true,
      ...denial(
        `Merge blocked: the latest ${TOOL_NAMES.review} evidence is not bound to a workspace tree (missing treeHash, baseTreeHash, or diffHash). Rerun ${TOOL_NAMES.review} on this workspace.`,
        'MERGE_REVIEW_UNBOUND',
      ),
    }
  }
  if (reviewMeta.verdict !== 'pass') {
    return {
      applicable: true,
      ...denial(
        `Merge blocked: the latest review verdict is "${reviewMeta.verdict}", not "pass". Address the findings and obtain a passing review.`,
        'MERGE_REVIEW_NOT_PASSED',
      ),
    }
  }
  if (reviewMeta.readOnlyAudit !== true || !reviewMeta.reviewerTools.every(name => typeof name === 'string' && normalized.reviewerAllowedSet.has(name))) {
    return {
      applicable: true,
      ...denial(
        'Merge blocked: the reviewer read-only audit is missing or reports a tool outside read/glob/grep. The review is not independent evidence.',
        'MERGE_REVIEW_AUDIT_INVALID',
      ),
    }
  }
  if (normalized.reviewerPresetSet.size > 0 && !normalized.reviewerPresetSet.has(reviewMeta.reviewerPreset)) {
    return {
      applicable: true,
      ...denial(
        `Merge blocked: the review did not run under an allowed read-only preset (${normalized.reviewerPresets.join(', ')}).`,
        'MERGE_REVIEW_PRESET_MISMATCH',
      ),
    }
  }
  if (dispatchChildIds.has(reviewMeta.reviewerChildId)) {
    return {
      applicable: true,
      ...denial(
        'Merge blocked: the reviewer child is an implementation member. An implementer cannot review or approve its own work.',
        'MERGE_SELF_REVIEW',
      ),
    }
  }
  if (!reviewMeta.reviewedTaskIds.includes(latestTaskId)) {
    return {
      applicable: true,
      ...denial(
        `Merge blocked: the latest review did not cover the latest completed task "${latestTaskId}" (reviewed: ${reviewMeta.reviewedTaskIds.join(', ') || 'none'}). Rerun ${TOOL_NAMES.review} with that task in dependsOn.`,
        'MERGE_REVIEW_TASK_MISMATCH',
      ),
    }
  }
  if (treeEnforced) {
    if (reviewMeta.treeHash !== treeState.treeHash) {
      return {
        applicable: true,
        ...denial(
          `Merge blocked: review evidence was captured for workspace tree ${reviewMeta.treeHash}, but the current workspace tree is ${treeState.treeHash}. The workspace changed after review; rerun ${TOOL_NAMES.verify}, then ${TOOL_NAMES.review}.`,
          'MERGE_REVIEW_TREE_MISMATCH',
        ),
      }
    }
    if (reviewMeta.baseTreeHash !== treeState.baseTreeHash) {
      return {
        applicable: true,
        ...denial(
          `Merge blocked: review evidence was captured against baseline ${reviewMeta.baseTreeHash}, but the current baseline is ${treeState.baseTreeHash}. Rerun ${TOOL_NAMES.verify}, then ${TOOL_NAMES.review}.`,
          'MERGE_REVIEW_BASE_MISMATCH',
        ),
      }
    }
    if (reviewMeta.diffHash !== verifyMeta.diffHash) {
      return {
        applicable: true,
        ...denial(
          `Merge blocked: verification diffHash ${verifyMeta.diffHash} does not match review diffHash ${reviewMeta.diffHash}. Rerun ${TOOL_NAMES.verify}, then ${TOOL_NAMES.review} on the same workspace tree.`,
          'MERGE_DIFF_MISMATCH',
        ),
      }
    }
    if (isNonEmptyString(treeState.diffHash) && reviewMeta.diffHash !== treeState.diffHash) {
      return {
        applicable: true,
        ...denial(
          `Merge blocked: review diffHash ${reviewMeta.diffHash} does not match the current workspace diffHash ${treeState.diffHash}. Rerun ${TOOL_NAMES.verify}, then ${TOOL_NAMES.review}.`,
          'MERGE_DIFF_MISMATCH',
        ),
      }
    }
  }
  if (reviewResult.seq <= lastMutationMoment) {
    return {
      applicable: true,
      ...denial(
        `Merge blocked: the latest review (seq ${reviewResult.seq}) predates the most recent code-changing call (seq ${lastMutationMoment}). Rerun ${TOOL_NAMES.verify}, then ${TOOL_NAMES.review}.`,
        'MERGE_REVIEW_STALE',
      ),
    }
  }
  if (reviewResult.seq < verifyResult.seq) {
    return {
      applicable: true,
      ...denial(
        `Merge blocked: the latest review (seq ${reviewResult.seq}) predates the latest test run (seq ${verifyResult.seq}). Run ${TOOL_NAMES.verify} first, then ${TOOL_NAMES.review}, so the reviewer judges the state that passed the tests.`,
        'MERGE_REVIEW_BEFORE_VERIFICATION',
      ),
    }
  }
  // 5. The guarded merge request must name the exact latest reviewed change.
  if (currentTool === TOOL_NAMES.merge) {
    const changeId = isPlainObject(currentArgs) ? currentArgs.changeId : undefined
    if (typeof changeId !== 'string' || changeId.trim().length === 0) {
      return {
        applicable: true,
        ...denial(
          `Merge blocked: ${TOOL_NAMES.merge} requires changeId set to the latest completed task id "${latestTaskId}".`,
          'MERGE_CHANGE_ID_REQUIRED',
        ),
      }
    }
    if (changeId !== latestTaskId || !reviewMeta.reviewedTaskIds.includes(changeId)) {
      return {
        applicable: true,
        ...denial(
          `Merge blocked: changeId "${changeId}" does not match the latest reviewed task "${latestTaskId}".`,
          'MERGE_CHANGE_ID_MISMATCH',
        ),
      }
    }
  }
  return {
    applicable: true,
    allowed: true,
    evidence: {
      latestTaskId,
      latestTaskRole: latestDispatch.meta.role,
      reviewId: reviewMeta.reviewId,
      reviewerChildId: reviewMeta.reviewerChildId,
      reviewedTaskIds: [...reviewMeta.reviewedTaskIds],
      verificationRunId: verifyMeta.runId,
      verificationCommand: verifyMeta.command,
      verificationExitCode: verifyMeta.exitCode,
      verificationSeq: verifyResult.seq,
      reviewSeq: reviewResult.seq,
      lastMutationSeq: Number.isFinite(lastMutationMoment) ? lastMutationMoment : null,
      treeHash: treeState === undefined ? null : treeState.treeHash,
      baseTreeHash: treeState === undefined ? null : treeState.baseTreeHash,
      diffHash: treeState === undefined ? null : verifyMeta.diffHash,
    },
  }
}

/**
 * DSH guard wrapper.
 * @param {Parameters<typeof analyzeMergeGuard>[0]} request
 */
export function mergeGuardDecision(request) {
  const analysis = analyzeMergeGuard(request)
  if (!analysis.applicable || analysis.allowed) return undefined
  return analysis.denial
}
