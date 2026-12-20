# Evaluation guide

The plugin's unit and host-stub tests prove mechanism correctness (limits, evidence
binding, guards, approvals), not that a team run is better or cheaper than a single Agent.
Use the following measurement loop before changing defaults such as `delegationMode`,
`requireMergeApproval`, `writeScopes`, or team size.

## What to measure

For each frozen task/repository snapshot, run repeated independent trials of:

1. **Single-Agent baseline** — plugin disabled or `delegationMode: off` with the Lead doing
   the work directly.
2. **Team** — the current `auto`/`always` workflow with the same task, model family, and
   time/budget policy.
3. **Variants (optional)** — different team sizes, parallel vs serialized writers, review
   enabled/disabled, human approval enabled/disabled.

Record per trial:

- **Outcome**: `pass@1` (single-trial success rate), and `pass^k` (all k independent trials
  succeed for the same task — use the same task set and k for every arm).
- **Verification outcome**: latest `run_verification` status/exit code and tree hash; a
  successful merge authorization without a passing latest verification is not success.
- **Cost**: total tokens. `team_status` / the durable ledger exposes `tokensSpent`,
  `reservedTokens`, and remaining budget; the offline script's `rootAssistantTokens` only
  counts usage events present in the exported root log, so prefer the ledger/status value
  for team cost. Report cost per successful task as well as total cost.
- **Wall time**: start-to-final-merge-authorization; the script's `durationMs` is the span of
  event timestamps in the log.
- **Rework**: failed verification attempts, `changes_requested` reviews, repeated dispatches,
  and tasks that ended blocked/failed.
- **Human intervention**: human approvals requested/approved/rejected, manual fixes, and
  human-abandoned runs.
- **Review coverage**: changed files vs `inspectedFiles`, `diffTruncated`, and findings
  severity counts. Default `reviewCoverage: "any"` requires at least one existing changed
  file; strict `"all"` requires every existing changed file and reports `uncoveredFiles` on
  rejection. Record the setting and outcome explicitly.
- **Review quorum**: record `requiredReviewPasses`, the distinct `reviewerChildIds` and
  `reviewIds` that counted, and whether `MERGE_REVIEW_QUORUM` blocked any attempt. With
  `reviewerPresets`, also record `requiredPresets`/`receivedPresets`/`reviewerPresets`; the
  quorum enforces distinct reviewer children and distinct preset ids. With `reviewerModels`,
  record `requiredRoutes`/`receivedRoutes`/`reviewerRoutes` and confirm from child Session
  logs that each reviewer actually ran the routed provider/model.
- **Safety events**: denied scope writes, scope audits, write/shell lease denials,
  timeouts, `maxMemberSteps` aborts, budget circuit-breaker aborts, approval failures, and
  tool errors. Record `maxMemberRetries` and any automatic retry attempts/categories.

## Collecting data

1. Run the workflow in a Team Lead Session with the plugin enabled.
2. While it runs or after it settles, call the read-only `team_status` tool for budget,
   member/task state, baseline/durable-state health, merge readiness, and evidence counts.
3. Export/copy the root Session log (`session.v4.jsonl.zstd` or plain JSONL) and run:

   ```sh
   node scripts/eval-summary.mjs <session-dir-or-log>...
   ```

   The script prints per-run metrics plus aggregate success count/rate, root assistant
   tokens, durations, verification/review/merge counts, rework tasks, and tool errors. It
   uses `lib/team_metrics.js`, the same pure summarizer as `team_status`.
4. Group trials by task and arm yourself (or in a spreadsheet) to compute `pass^k`,
   cost-per-success, and confidence intervals. Do not compare different repositories or
   task mixes as if they were one sample.

## Comparing arms with `eval-compare.mjs`

For a reproducible comparison, create a manifest that groups logs by task and arm:

```json
{
  "name": "micro-benchmark",
  "tasks": [
    {
      "id": "task-1",
      "single": ["logs/single-task1-a.jsonl", {"log": "logs/single-task1-b.jsonl", "success": true, "tokens": 12000}],
      "team": ["logs/team-task1-a.jsonl", "logs/team-task1-b.jsonl"]
    }
  ]
}
```

Strings are Session log paths/directories; the script derives team `success` from evidence
(merge authorized + latest verification passed + latest review pass) and tokens from root
assistant usage. An object entry can override `success` (for example an external `node --test`
judge for single-Agent runs), `tokens`, `durationMs`, `humanApprovals`, and `rework`. For a
team run, pass the full cost: root assistant usage **plus** the durable ledger's member
`tokensSpent` (the ledger does not include root usage). Run:

```sh
node scripts/eval-compare.mjs --manifest benchmark.json --out result.json
```

The output reports `passAt1`, `passAtK` (using `k` = minimum trials per task for that arm),
total tokens, tokens per success, total/average duration, human approvals, rework, tool
errors, per-task rows, and team-minus-single deltas.

## Live validation record (2026-12-20, Windows, DSH 0.3.0-rc.3)

A real headless Team Lead Session was run from a dedicated `team-e2e` DSH profile that loads
this bundle (not the host-stub harness). Task: add `src/calc.js` exporting
`add(a, b)` and `test/calc.test.js`, with an existing fixture test.

- **Worktree + matrix + quorum E2E**: the Lead dispatched `e2e-impl` with
  `isolation: "worktree"`, `allowShell: false`, scopes `src/calc.js` and
  `test/calc.test.js`; ran the two-step matrix `node --test` and
  `node --test test/calc.test.js` (both passed, exit 0); ran two reviews; then
  `merge_change` authorized for tree `5ee7470ab431f63d807a7441400f9fbc35ae4223`.
  - Review A: `team-reviewer`, `deepseek-official/deepseek-v4-flash`, verdict `pass`.
  - Review B: `team-reviewer-alt`, `deepseek-official/deepseek-v4-pro`, verdict `pass`.
  - Child Session logs confirmed the two reviewer children used those respective models; the
    worktree diff was integrated into the main workspace and the worktree directory was
    removed; the task artifact was written and hashed; no root locks or worktrees remained.
  - Member child logs showed `permission/preset: workspace-write` and
    `sandbox/mode: workspace-write` after activation, confirming the configured
    `memberPermissionPreset` was applied. Root used `danger-full-access` so the Lead's
    verification matrix could spawn Node; the implementer had shell disabled.
  - The headless profile has no human answerer, so this run set
    `requireMergeApproval: false`. **Human approval was not exercised live**; it remains
    covered by host-stub tests. The desktop CUA access request timed out and was not retried.
    A second headless run with `requireMergeApproval: true` passed dispatch, matrix, and both
    reviews, then `merge_change` failed closed with
    `Human merge approval could not be obtained: no user-questions answerer accepted the request. The merge was not authorized.`
    (wrapped as `TEAM_MERGE_APPROVAL_UNAVAILABLE`). That probe also exposed a real Cordis bug:
    reading the optional `userQuestions` service as a context property threw
    `cannot get property "userQuestions" without inject`; the plugin now uses
    `ctx.get('userQuestions')` only and has a regression test with a throwing getter.
  - Three earlier attempts surfaced two real-host bugs that were fixed before the successful
    run: denying reserved PTC `run_code` in `tools.restrict()`, and rejecting runtime
    `send_message` calls from a reviewer. A first attempt also showed that shell spawning
    under the Windows `workspace-write` sandbox failed with a Win32 ACL error
    (`SetNamedSecurityInfoW failed`); that is why the successful implementer used no shell.

- **Single-vs-team micro-benchmark** (one task, one trial per arm, external `node --test`
  judge): single-Agent baseline ran in a separate headless profile without this plugin and
  passed 3/3 tests; team arm is the successful E2E run above and passed the same external
  judge. Costs used root assistant usage plus durable member tokens for the team arm:

  | Arm | Success | Tokens | Tokens/success | Wall span | Human approvals | Rework |
  |---|---|---:|---:|---:|---:|---:|
  | Single agent | 1/1 | 37,639 | 37,639 | 6,253 ms | 0 | 0 |
  | Team | 1/1 | 122,462 (root 73,944 + members 48,518) | 122,462 | 33,205 ms | 0 | 1 |

  Deltas (team − single): tokens +84,823 (about 3.25×), duration +26,952 ms, `passAt1` 0,
  `rework` +1. This is **one trivial task, k=1**, far too small to claim team superiority or
  estimate variance; it is a working, honest measurement harness plus one real data point.

## Suggested task sets

- SWE-bench Pro and Terminal-Bench 2.0 for long-horizon coding/terminal tasks.
- MSEval-style structured full-stack tasks for coordination-mode comparisons.
- Internal repositories with realistic tests, lint/typecheck gates, and review history.
- Add adversarial cases: scope-escape attempts, out-of-scope shell edits, stale evidence,
  rejected merges, timeouts, and prompt-injection content in repository files.

## Current limitations

- Only one trivial task × one trial per arm has been run live. No statistically meaningful
  single-Agent-vs-team benchmark (pass^k, variance, diverse tasks) exists yet; use the
  manifest workflow above for a real evaluation.
- Worktree isolation was verified in the live headless E2E (implementer integration and
  cleanup), but edge cases (parallel writers, integration conflicts, ignored directories
  absent from snapshots) remain harness-tested. Record isolation mode per run.
- `rootAssistantTokens` in the offline script/team_status is not a full team cost: add the
  durable ledger's member `tokensSpent` to root usage for the full team cost.
- Direct OTLP/HTTP span export is now available with `otelEndpoint` (dispatch, verification,
  review, merge, approval, retry/cancel/export events), but it is best-effort and was verified
  against a local test collector, not a real external observability backend. It does not send
  task outputs or logs; attributes include IDs, tree hashes, and artifact paths.
- Human approval was not exercised in a live interactive Session during this validation; the
  headless run used `requireMergeApproval: false`. Protected shell git/named-tool approval is
  covered by host-stub tests. Use a desktop/web Session with a human answerer for production.
- Network egress and credential isolation are not enforced by this plugin. The OS filesystem
  sandbox is applied via `memberPermissionPreset` (verified); network and credentials remain
  host/profile/OS responsibilities. See [SECURITY.md](SECURITY.md).
- Cache retention (`stateRetentionDays`, default 30) is age-based and lazy; it is not a
  backup, and GC is not separately coordinated across processes. Per-root leases block a
  second live Service/process from writing the same root's state (`TEAM_STATE_LOCKED`).
  Verification evidence includes `outputHash`/`outputChars`
  but not environment variables; standardize the environment. Use `run_verification`'s
  `matrix` (+ `labels`) so lint/typecheck/test are all-or-nothing and recorded per step, or
  separate labeled commands; external CI (`.github/workflows/ci.yml` at the repository root)
  runs the dependency-free suite on Windows/Linux with Node 22/24, but CI status is not part
  of the merge evidence gate.
- Automatic retries (`maxMemberRetries`) are limited to retryable pre-acceptance failures of
  worktree-isolated members; shared-workspace failures are never retried automatically to
  avoid ambiguous partial edits. Classification is returned in `error.details.retryClassification`.
