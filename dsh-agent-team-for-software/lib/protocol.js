/** Shared protocol names and defaults for the software-team orchestrator. */

// Version 2 binds verification and review evidence to workspace tree hashes
// captured with the shadow-git evidence store. Version 1 evidence is ignored.
export const EVIDENCE_VERSION = 2

/**
 * Host plugins can register tools directly in an Agent's own scope, where a
 * role's `allow` restriction cannot hide them. The role guard still denies
 * every call outside `allowedTools`; the visibility audit must not treat these
 * known runtime-injected tools as an unenforced role boundary.
 */
/** Runtime communication tools that are non-workspace and allowed for members. */
export const MEMBER_COMMUNICATION_TOOLS = Object.freeze(['send_message'])
export const RUNTIME_INJECTED_VISIBLE_TOOLS = Object.freeze(['cua_run_code', ...MEMBER_COMMUNICATION_TOOLS])

export const TOOL_NAMES = Object.freeze({
  dispatch: 'dispatch_task',
  review: 'review_agent',
  verify: 'run_verification',
  merge: 'merge_change',
  roles: 'team_roles',
  status: 'team_status',
  cancel: 'team_cancel',
  export: 'team_export',
})

export const META_KINDS = Object.freeze({
  dispatch: 'software-team:dispatch',
  review: 'software-team:review',
  verification: 'software-team:verification',
  merge: 'software-team:merge',
})

export const ROLE_IDS = Object.freeze({
  implementer: 'implementer',
  tester: 'tester',
  reviewer: 'reviewer',
})

export const STRUCTURED_OUTPUT_TOOL = 'structured_output'

/** The reviewer template's complete read-only workspace surface. */
export const REVIEWER_ALLOWED_TOOLS = Object.freeze(['read', 'glob', 'grep'])

/** Tools the reviewer's effective surface may contain, including the runtime capture tool. */
export const REVIEWER_EFFECTIVE_TOOLS = Object.freeze([
  ...REVIEWER_ALLOWED_TOOLS,
  STRUCTURED_OUTPUT_TOOL,
])

/**
 * Baseline tool names whose calls are treated as potentially code-changing evidence
 * boundaries. Any tool not listed as read-only is treated as mutating (fail closed).
 */
export const DEFAULT_READ_ONLY_TOOLS = Object.freeze([
  'read',
  'read_image',
  'glob',
  'grep',
  'list_agents',
  'wait_agent',
  'list_subagent_models',
  'cordis_inspect',
  'skill',
  'get_goal',
  'create_goal',
  'update_goal',
  'todo_write',
  'job_list',
  'job_output',
  'job_kill',
  'web_search',
  'web_fetch',
  'ask_user_question',
  'send_message',
  'present',
  'team_status',
  'team_export',
])

/** Tools that are always evidence probes, never code-changing work. */
export const ALWAYS_NON_MUTATING_TOOLS = Object.freeze([
  TOOL_NAMES.review,
  TOOL_NAMES.verify,
  TOOL_NAMES.roles,
  TOOL_NAMES.merge,
  TOOL_NAMES.status,
  TOOL_NAMES.cancel,
  TOOL_NAMES.export,
])

/** Tools that always represent implementation work, even if a configuration lists them as read-only. */
export const ALWAYS_MUTATING_TOOLS = Object.freeze([TOOL_NAMES.dispatch])

/**
 * Member-creation tools whose direct use would bypass the orchestrator's
 * maxMembers, maxConcurrent, and tokenBudget accounting. They are denied while
 * this plugin is active.
 */
export const DEFAULT_BLOCKED_DELEGATION_TOOLS = Object.freeze([
  'subagent',
  'subagent_fork',
  'workflow',
  'team_task_create',
  'team_task_update',
])

/**
 * Tool-name pattern for merge, commit, and target-branch writers. Any token
 * named merge, commit, rebase, or cherry-pick is treated as protected, so a
 * newly installed third-party merge tool cannot bypass the evidence gate by
 * choosing an unexpected name. Names without those tokens (for example
 * `push_notification` or `commitment`) are not matched.
 */
export const DEFAULT_PROTECTED_TOOL_PATTERN =
  '^(?:[a-z0-9]+[_-])*(?:merge|commit|rebase|cherry[_-]?pick)(?:[_-][a-z0-9]+)*$|^(?:[a-z0-9]+[_-])*(?:push[_-]?(?:branch|changes|commit)|write[_-]?target[_-]?branch|target[_-]?branch[_-]?write)(?:[_-][a-z0-9]+)*$'

export const DEFAULT_PROTECTED_TOOLS = Object.freeze([
  'merge_change',
  'commit_changes',
  'create_commit',
  'commit_all',
  'commit_and_push',
  'commit_branch',
  'merge_branch',
  'merge_pull_request',
  'open_merge_request',
  'request_merge',
  'push_changes',
  'push_commit',
  'write_target_branch',
  'git_merge',
  'git_commit',
  'git_push',
  'push_branch',
])

export const DEFAULT_SHELL_TOOLS = Object.freeze(['pwsh', 'bash', 'run_code'])

export const DEFAULT_TEST_COMMAND_PATTERNS = Object.freeze([
  '(?:^|[\\s;&|])(?:npm|pnpm|yarn|bun)\\s+(?:run\\s+)?test\\b',
  '\\b(?:npx\\s+)?(?:vitest|jest|mocha|ava)\\b',
  '\\bpytest\\b',
  '\\bpython(?:3)?\\s+-m\\s+(?:pytest|unittest)\\b',
  '\\bnode\\s+--test\\b',
  '\\bgo\\s+test\\b',
  '\\bcargo\\s+test\\b',
  '\\bdotnet\\s+test\\b',
  '\\b(?:mvn|mvnw)\\s+(?:test|verify)\\b',
  '\\bgradlew?\\s+(?:test|check)\\b',
  '\\bmake\\s+(?:test|check|verify)\\b',
  '\\b(?:pwsh|powershell|bash|sh)\\b[^\\n]*(?:test|tests|check|verify)[\\w.-]*\\.(?:ps1|sh|bat|cmd)\\b',
  '(?:^|[\\s;&|])(?:\\./|\\.[\\\\/])?(?:[\\w.-]+[\\\\/])*(?:test|tests|check|verify)[\\w.-]*\\.(?:ps1|sh|bat|cmd)\\b',
])

export const DEFAULT_PRESET_IDS = Object.freeze({
  implementer: 'team-implementer',
  tester: 'team-tester',
  reviewer: 'team-reviewer',
})

export const DEFAULT_LIMITS = Object.freeze({
  maxMembers: 8,
  maxConcurrent: 4,
  // Real multi-step implementer runs can exceed one million tokens with the
  // full agent prompt and tool context; keep a finite default that still fits
  // a small multi-member team. Deployments can lower it explicitly.
  tokenBudget: 50_000_000,
  memberTokenOverhead: 4_000,
})

export const DEFAULT_INPUT_LIMITS = Object.freeze({
  maxTaskSpecChars: 12_000,
  maxInterfacesChars: 12_000,
  maxCompletionCriteriaChars: 8_000,
  maxFocusChars: 4_000,
  maxPayloadChars: 24_000,
  maxDependencies: 16,
})

export const DEFAULT_REVIEW_LIMITS = Object.freeze({
  maxReviewDiffChars: 12_000,
})

export const VERIFICATION_COMMAND_MAX_CHARS = 4_000
export const VERIFICATION_WORKDIR_MAX_CHARS = 1_000
export const VERIFICATION_LABEL_MAX_CHARS = 200
export const VERIFICATION_OUTPUT_MAX_CHARS = 4_000
/** Max runtime output excerpt stored in verification presentationMeta for the reviewer prompt. */
export const VERIFICATION_META_OUTPUT_MAX_CHARS = 2_000

export const REVIEW_ID_PREFIX = 'review-'
export const VERIFICATION_ID_PREFIX = 'verify-'

/** Tool argument names accepted by each orchestrator tool. */
export const DISPATCH_ARG_KEYS = Object.freeze([
  'role',
  'taskId',
  'taskSpec',
  'interfaces',
  'completionCriteria',
  'focus',
  'writeScopes',
  'allowShell',
  'isolation',
  'dependsOn',
  'contextMode',
  'needsParentContext',
])

export const REVIEW_ARG_KEYS = Object.freeze([
  'taskId',
  'taskSpec',
  'interfaces',
  'completionCriteria',
  'focus',
  'dependsOn',
])

export const VERIFY_ARG_KEYS = Object.freeze(['command', 'matrix', 'labels', 'workdir', 'label'])
export const MAX_VERIFICATION_MATRIX_STEPS = 8
export const MERGE_ARG_KEYS = Object.freeze(['changeId', 'targetBranch', 'summary'])
export const CANCEL_ARG_KEYS = Object.freeze(['taskId', 'childId', 'reason'])
export const EXPORT_ARG_KEYS = Object.freeze([])
