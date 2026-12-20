import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolGuardDenial } from '@deepseek-ai/dsh-tools'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Software-team orchestration service provided by this bundle. */
    teamOrchestrator: TeamOrchestrator
  }
}

export interface TeamPresetIds {
  implementer: string
  tester: string
  reviewer: string
}

/**
 * Profile-level Lead delegation policy mode.
 * - `auto` (default): conditional; substantial or non-trivial repository code changes default to team use, while small, tightly coupled, unclear-context, or read-only tasks may be handled directly, and an explicit user request to work directly is honored.
 * - `always`: blanket delegation of repository code changes.
 * - `off`: no automatic policy text; tools and guards remain active.
 */
export type DelegationMode = 'auto' | 'always' | 'off'

/** Resolved plugin configuration; every field is present in `cordis.patch.yml` or filled by the schema. */
export interface TeamOrchestratorConfig {
  /** Lead delegation policy mode injected into the root Agent's system prompt. Only the policy text changes; tools and guards stay active. */
  delegationMode: DelegationMode
  /** Maximum total child members (dispatch_task + review_agent) per Team Lead Session. */
  maxMembers: number
  /** Maximum simultaneously active child members per Team Lead Session. */
  maxConcurrent: number
  /** Hard token budget in tokens for the Team Lead's child members. */
  tokenBudget: number
  /** Fixed preflight token overhead added to each member payload estimate. */
  memberTokenOverhead: number
  maxTaskSpecChars: number
  maxInterfacesChars: number
  maxCompletionCriteriaChars: number
  maxFocusChars: number
  maxPayloadChars: number
  /** Maximum cumulative diff characters shown in the blind reviewer prompt (minimum 128); the full diff is still hashed as `diffHash`. Default 12000. */
  maxReviewDiffChars: number
  /**
   * Absolute directory for durable plugin state (task ledger, member/token accounting, and baseline snapshots).
   * Empty resolves to `<DSH_HOME>/cache/agent-team-for-software` (or `~/.dsh/cache/agent-team-for-software`).
   * Relative paths are rejected. The workspace is never used for plugin state.
   */
  stateDir: string
  /**
   * When true (default), the model-facing merge_change tool asks the human owner to approve a passing evidence gate
   * via userQuestions; rejection, abort, or an unavailable approval service fails closed. Protected shell git and
   * named merge/commit tools additionally require a human-approved merge_change bound to the current tree. Direct
   * Service.authorizeMerge callers are not covered. Set false only for automation that does not need a human gate.
   */
  requireMergeApproval: boolean
  maxDependencies: number
  verificationTimeoutMs: number
  /** Wall-clock deadline for one member (creation plus result). On expiry the member is aborted, disposed best-effort, and the dispatch fails with TEAM_MEMBER_TIMEOUT. Default 1800000 (30 min). */
  memberTimeoutMs: number
  /** Maximum assistant/message steps per member before abort (TEAM_MEMBER_STEPS_EXCEEDED). Default 200. */
  maxMemberSteps: number
  /** Automatic retry attempts for retryable pre-acceptance failures of worktree-isolated members. 0..3, default 0. */
  maxMemberRetries: number
  /** Optional DSH permission preset applied to every member child session (for example a workspace-write/no-approval custom preset); empty inherits the root session preset. */
  memberPermissionPreset: string
  /**
   * Default writer isolation: "shared" edits the Team Lead workspace directly (writes serialized);
   * "worktree" starts each writer in a detached git worktree snapshot and integrates accepted changes.
   * dispatch_task's optional isolation overrides this per task. Default "shared".
   */
  isolationMode: 'shared' | 'worktree'
  /** Reviewer coverage requirement: "any" (at least one existing changed file, default) or "all" (every existing changed file). */
  reviewCoverage: 'any' | 'all'
  /** Number of distinct passing independent reviews required after the latest verification and code change. 1..9, default 1. */
  requiredReviewPasses: number
  /** Optional ordered reviewer preset pool (up to 8 unique ids); empty falls back to presets.reviewer. Quorum requires distinct presets up to min(requiredReviewPasses, pool size). */
  reviewerPresets: string[]
  /** Optional reviewer model routes ("provider/model") aligned index-for-index with the reviewer preset pool; empty uses the provider default. Quorum requires distinct routes when configured. */
  reviewerModels: string[]
  /** Optional OTLP/HTTP traces endpoint (for example http://127.0.0.1:4318); empty disables direct export. */
  otelEndpoint: string
  /** OTel service.name resource value. */
  otelServiceName: string
  /** Per-span OTLP POST timeout in milliseconds. */
  otelTimeoutMs: number
  /** Age-based cache retention in days for state files/shadow repos; 0 disables pruning. Default 30. Stale worktrees older than 24h are also pruned. */
  stateRetentionDays: number
  maxSubagentDepth: number
  spawnProvider: string
  forkProvider: string
  protectedTools: string[]
  protectedToolPattern: string
  readOnlyTools: string[]
  shellTools: string[]
  testCommandPatterns: string[]
  blockedDelegationTools: string[]
  presets: TeamPresetIds
}

export interface TeamLimits {
  /** Active Lead delegation policy mode. `off` suppresses only the automatic policy text. */
  delegationMode: DelegationMode
  maxMembers: number
  maxConcurrent: number
  tokenBudget: number
  memberTokenOverhead: number
  maxSubagentDepth: number
  memberTimeoutMs: number
  maxPayloadChars: number
}

export interface TeamRoleSummary {
  id: 'implementer' | 'tester' | 'reviewer'
  title: string
  description: string
  dispatchable: boolean
  requiredInputs: string[]
  optionalInputs: string[]
  inputLimits: Record<string, number>
  dependencies: { role: string; acceptedOutcomes: string[] }[]
  allowedContextModes: ('spawn' | 'fork')[]
  allowedTools: string[]
  requiredTools: string[]
  requiredAnyOf: string[][]
  preset: string
  outcomeField: string
  acceptedOutcomes: string[]
  outputRequiredFields: string[]
}

export interface TeamToolExecutionContext {
  agent?: Agent
  signal: AbortSignal
  callId?: string
}

export interface DispatchTaskRequest {
  role: 'implementer' | 'tester'
  taskId: string
  taskSpec: string
  interfaces?: string
  completionCriteria: string
  focus?: string
  /**
   * Optional workspace-relative glob patterns this task may write. Empty `[]` allows no file writes.
   * Omitted defaults: implementer `["**"]`; tester `["test/**", "tests/**", "**/*.test.*", "**/*.spec.*", "**/__tests__/**"]`.
   * write/edit/apply_patch are enforced before execution; shell commands are not path-scoped, but actual changed files are audited after the task.
   */
  writeScopes?: string[]
  /**
   * Optional; default true. Pass false to disable pwsh/bash for this member (runtime restriction + guard)
   * and tell it not to run commands; the Lead runs tests with run_verification.
   */
  allowShell?: boolean
  /**
   * Optional; defaults to config.isolationMode. "worktree" runs the member in an isolated snapshot worktree.
   * Parallel writers require both tasks to use "worktree" and provably disjoint writeScopes.
   */
  isolation?: 'shared' | 'worktree'
  dependsOn?: string[]
  contextMode?: 'spawn' | 'fork'
  needsParentContext?: boolean
}

export interface DispatchTaskResult {
  taskId: string
  role: 'implementer' | 'tester'
  outcome: string
  taskStatus: 'completed'
  childId: string
  contextMode: 'spawn' | 'fork'
  visibleTools: string[]
  allowedTools: string[]
  dependsOn: string[]
  /** Effective write scopes (explicit or role default) for this task. */
  writeScopes: string[]
  /** Whether shell access was enabled for this task. */
  allowShell: boolean
  /** Whether the member ran in the shared workspace or an isolated worktree snapshot. */
  isolation: 'shared' | 'worktree'
  /** Content-addressed task artifact written under <stateDir>/artifacts/<rootHash>/<taskId>.json. */
  artifact: { path: string; sha256: string; bytes: number }
  output: Record<string, unknown>
}

export interface ReviewAgentRequest {
  taskId: string
  taskSpec: string
  interfaces?: string
  completionCriteria: string
  focus?: string
  dependsOn: string[]
}

export interface ReviewAgentResult {
  reviewId: string
  taskId: string
  verdict: 'pass' | 'changes_requested'
  summary: string
  findings: unknown[]
  reviewerChildId: string
  reviewerTools: string[]
  readOnlyAudit: true
  reviewedTaskIds: string[]
  latestTaskId: string
  reviewerPreset: string
  /** Routed provider/model used to start the reviewer when reviewerModels is configured. */
  reviewerProvider?: string
  reviewerModel?: string
  visibleTools: string[]
  /** Git tree hash of the workspace when the review started (must equal the post-review tree). */
  treeHash: string
  /** Git tree hash of the baseline captured at dispatch_task start. */
  baseTreeHash: string
  /** sha256 of the full cumulative diff between the baseline and current tree. */
  diffHash: string
  /** Runtime changed files between baseline and current tree, capped to a bounded list. */
  changedFiles: string[]
  /** Existing changed files the reviewer actually read (normalized workspace-relative paths). */
  inspectedFiles: string[]
  /** True when the diff shown to the reviewer was truncated (by maxReviewDiffChars or maxPayloadChars). */
  diffTruncated: boolean
  /** Latest verification run id, present only when its tree binding matched the reviewed tree. */
  verificationRunId?: string
  output: Record<string, unknown>
}

export interface RunVerificationRequest {
  /** One simple test command; required unless matrix is supplied. */
  command?: string
  /** Sequential verification matrix (up to 8 simple commands, all must pass). Do not combine with command. */
  matrix?: string[]
  /** Optional unique labels parallel to matrix; defaults to step-1... */
  labels?: string[]
  /** Optional working directory; relative paths resolve inside the workspace and paths escaping it are rejected. */
  workdir?: string
  label?: string
}

export interface VerificationCheck {
  label: string
  command: string
  status: 'passed' | 'failed' | 'error'
  passed: boolean
  exitCode: number | null
  timedOut: boolean
  signal: string | null
  output: string
  outputHash: string
  outputChars: number
  durationMs: number
}

export interface VerificationResult {
  runId: string
  status: 'passed' | 'failed' | 'error'
  passed: boolean
  exitCode: number | null
  timedOut: boolean
  signal: string | null
  command: string
  /** Resolved absolute working directory inside the workspace; defaults to the workspace root when omitted. */
  workdir?: string
  label?: string
  durationMs: number
  output: string
  /** sha256 of the complete untruncated output (stdout + stderr markers), bound into verification evidence metadata. */
  outputHash: string
  /** Character length of the complete output before display truncation. */
  outputChars: number
  /** Present for matrix runs: each step's command, status, exit code, output hash, and bounded output. */
  checks?: VerificationCheck[]
  shellTool: string
  /** Git tree hash of the workspace captured after the test run. */
  treeHash: string
  /** Git tree hash of the baseline captured at dispatch_task start. */
  baseTreeHash: string
  /** sha256 of the full cumulative diff between the baseline and post-run tree. */
  diffHash: string
}

export interface MergeChangeRequest {
  changeId: string
  targetBranch?: string
  summary?: string
}

export interface MergeAuthorization {
  status: 'merge-authorized'
  changeId: string
  targetBranch?: string
  summary?: string
  reviewId: string
  verificationRunId: string
  latestTaskId: string
  reviewedTaskIds: string[]
  /** Current workspace tree hash that verification and review evidence matched. */
  treeHash: string
  /** Baseline tree hash that verification and review evidence matched. */
  baseTreeHash: string
  /** Full-diff sha256 shared by verification and review evidence. */
  diffHash: string
  /** Present only when config.requireMergeApproval was true and the human approved this authorization. */
  humanApproval?: { required: true; approved: true; questionId: string }
  note: string
}

export interface MergeEvidence {
  latestTaskId: string
  latestTaskRole: string
  reviewId: string
  reviewerChildId: string
  reviewedTaskIds: string[]
  verificationRunId: string
  verificationCommand: string
  verificationExitCode: number
  verificationSeq: number
  reviewSeq: number
  lastMutationSeq: number | null
  /** Current workspace tree hash matched by verification and review; null only for legacy analyses without current tree state. */
  treeHash: string | null
  /** Baseline tree hash matched by verification and review; null only for legacy analyses without current tree state. */
  baseTreeHash: string | null
  /** Full-diff sha256 shared by verification and review; null only for legacy analyses without current tree state. */
  diffHash: string | null
  /** Present when requireMergeApproval coverage was verified against a human-approved merge_change for this tree. */
  humanApproval?: { required: true; approved: true; changeId?: string }
  /** Present when requiredReviewPasses > 1 or reviewerModels routes are configured and the quorum was satisfied. */
  reviewQuorum?: {
    required: number
    received: number
    reviewerChildIds: string[]
    reviewIds: string[]
    requiredPresets: number
    receivedPresets: number
    reviewerPresets: string[]
    requiredRoutes: number
    receivedRoutes: number
    reviewerRoutes: string[]
  }
}

export interface MergeGuardAnalysis {
  applicable: boolean
  allowed: boolean
  reason?: string
  code?: string
  denial?: ToolGuardDenial & { kind?: 'deny' }
  evidence?: MergeEvidence
}

export interface TeamRoleContractResult {
  limits: TeamLimits
  roles: TeamRoleSummary[]
}

/**
 * `teamOrchestrator` Service. It hard-depends on `tools`, `subagents`,
 * `systemPrompt`, and `workingDirectory` (DSH 0.3 names the subagent service
 * `subagents`; the model-facing delegate tool is named `subagent`). Workspace
 * tree evidence additionally requires the `git` executable on PATH.
 */
export declare class TeamOrchestrator extends Service {
  static inject: readonly ['tools', 'subagents', 'systemPrompt', 'workingDirectory']
  static Config: unknown
  readonly config: TeamOrchestratorConfig
  /** Resolved durable state/cache directory. */
  readonly stateDir: string

  constructor(ctx: Context, config?: Partial<TeamOrchestratorConfig>)

  getLimits(): TeamLimits
  listRoleContracts(): TeamRoleContractResult
  /** Read-only status/audit snapshot used by team_status. */
  teamStatusResult(agent: Agent): { status: Record<string, unknown>; text: string }
  inspectMergeEvidence(
    agent: Agent,
    request?: { currentCallId?: string; currentTool?: string; currentArgs?: unknown },
  ): MergeGuardAnalysis
  dispatchTask(request: DispatchTaskRequest, context: TeamToolExecutionContext): Promise<DispatchTaskResult>
  reviewChange(request: ReviewAgentRequest, context: TeamToolExecutionContext): Promise<ReviewAgentResult>
  runVerification(request: RunVerificationRequest, context: TeamToolExecutionContext): Promise<VerificationResult>
  cancelMember(request: { taskId?: string; childId?: string; reason?: string }, context: TeamToolExecutionContext): { cancelled: true; taskId: string; childId: string; role: string }
  exportRootState(request: Record<string, never>, context: TeamToolExecutionContext): { path: string; sha256: string; bytes: number; exportedAt: number; rootId: string }
  authorizeMerge(request: MergeChangeRequest, context: TeamToolExecutionContext): MergeAuthorization
  /** Clear in-memory evidence; durable state and persistent shadow repositories remain for reload recovery. */
  disposeEvidence(): void
}

export declare const Config: unknown
export default TeamOrchestrator
