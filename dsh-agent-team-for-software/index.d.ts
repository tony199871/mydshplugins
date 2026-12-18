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
  maxDependencies: number
  verificationTimeoutMs: number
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
  command: string
  /** Optional working directory; relative paths resolve inside the workspace and paths escaping it are rejected. */
  workdir?: string
  label?: string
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

  constructor(ctx: Context, config?: Partial<TeamOrchestratorConfig>)

  getLimits(): TeamLimits
  listRoleContracts(): TeamRoleContractResult
  inspectMergeEvidence(
    agent: Agent,
    request?: { currentCallId?: string; currentTool?: string; currentArgs?: unknown },
  ): MergeGuardAnalysis
  dispatchTask(request: DispatchTaskRequest, context: TeamToolExecutionContext): Promise<DispatchTaskResult>
  reviewChange(request: ReviewAgentRequest, context: TeamToolExecutionContext): Promise<ReviewAgentResult>
  runVerification(request: RunVerificationRequest, context: TeamToolExecutionContext): Promise<VerificationResult>
  authorizeMerge(request: MergeChangeRequest, context: TeamToolExecutionContext): MergeAuthorization
  /** Remove temporary shadow-git evidence directories and in-memory baselines. */
  disposeEvidence(): void
}

export declare const Config: unknown
export default TeamOrchestrator
