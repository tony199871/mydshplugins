# Agent team for software

[中文](README.zh.md)

A DeepSeek Harness (DSH) bundle that runs a small software team under **code-enforced role
contracts**, hard cost limits, spawn-first context isolation, and a monotonic merge evidence
gate bound to the real workspace tree. Verification, independent review, and merge
authorization are tied to git tree hashes captured through a temporary shadow repository, so
evidence cannot authorize a different workspace state than the one that was tested and
reviewed. The model is told how the team works, but the tool pipeline is what enforces it.

The bundle is installable as `dsh.bundle` and exposes the `teamOrchestrator` Service. It
hard-depends on `tools`, `subagents`, `systemPrompt`, and `workingDirectory`; on a host without
those services the plugin stays inactive instead of degrading to an unguarded mode. Workspace
tree evidence additionally requires the `git` executable on `PATH`; if git or the resolved
session workspace is unavailable, evidence-producing tools fail closed instead of recording
unbound evidence. While active, it injects a
Lead delegation policy into every root Agent's system prompt. The profile-level
`delegationMode` (`auto` by default) selects how directive that policy is: `auto` directs the
Lead to delegate substantial or non-trivial repository code changes by default while allowing
direct single-agent work where it fits, `always` makes delegation the blanket rule, and `off`
suppresses only the automatic policy text. The policy applies in every Session and workspace
without requiring DSH's separate built-in Agent Teams mode.

The delegation-bypass and merge guards are profile-wide while the plugin is active, regardless
of `delegationMode`: direct member creation is denied in every Session, and
merge/commit/target-branch operations require fresh evidence in the calling Session. `off` only
removes the automatic policy text; disable the plugin to restore the built-in delegation tools
and remove the merge gate.

## What is enforced

- **Role contracts** — each role has declared inputs, output schema, dependency rules, and an
  enforced tool set. Unknown input fields are rejected; structured output is schema-validated
  before a task exists in the completed-task ledger.
- **Cost limits** — `maxMembers`, `maxConcurrent`, and `tokenBudget` are read at Service
  initialization and checked synchronously at every dispatch entry. Exceeding a limit throws
  before a child is created.
- **No back doors for member creation** — while the plugin is active, direct use of the
  built-in `subagent`, `subagent_fork`, and `workflow` tools is denied by a monotonic guard.
  Team members can only be created through `dispatch_task` and `review_agent`, which reserve
  through the cost ledger.
- **Lead delegation policy** — every root Agent receives a `software-team:lead-policy`
  system-prompt section whose text is selected by the profile-level `delegationMode` (default
  `auto`). In `auto`, substantial or non-trivial repository code changes default to team use
  (at least one implementer; a tester or independent review as risk or need warrants), while
  small, tightly coupled, unclear-context, or read-only tasks may be handled directly, and an
  explicit user request to work directly is honored. `always` keeps the blanket delegation
  rule; `off` injects no policy text. Only the guidance changes: the tools and guards stay
  active in every mode. The policy is independent of the built-in Agent Teams Team-mode switch.
  See [Lead policy and Team mode](#lead-policy-and-team-mode).
- **Clean spawn context by default** — `dispatch_task` defaults to `contextMode: "spawn"`.
  Fork requires both `contextMode: "fork"` and `needsParentContext: true`, and only for roles
  that allow it. Spawn payloads contain only the role inputs plus compact artifacts from
  explicitly named completed dependencies; parent transcripts and debug traces are never
  serialized into the payload.
- **Role tool boundaries are re-applied** — each child gets `ctx.tools.restrict({ allow })`
  at `agent/created`, followed by an audit of the effective surface. Forked children do not
  inherit the parent's tool restrictions or permissions, so the role boundary is applied
  independently and verified. A runtime tool guard also denies calls outside the role.
- **Workspace tree evidence** — `dispatch_task` captures a baseline git tree hash of the Team
  Lead's workspace **before** the member can edit, using a temporary shadow bare repository
  (`git init --bare`, external `GIT_INDEX_FILE`, clean git environment). The workspace need not
  be a git repository. Snapshots respect `.gitignore`, include non-ignored tracked and untracked
  modifications, additions, and deletions, and never modify workspace files or the project's
  own `.git` directory, index, or refs. Temporary shadow repositories live under the OS temp
  directory and are removed on plugin dispose. This feature requires `git`; missing git,
  workspace, baseline, or tree state fails closed with `TEAM_EVIDENCE_UNAVAILABLE` or
  `TEAM_BASELINE_UNAVAILABLE`. Baselines are in memory; a reload with prior version-2 evidence
  refuses to silently re-baseline and fails with `TEAM_BASELINE_RECOVERY_REQUIRED` until
  durable baseline recovery is implemented.
- **Independent, blind, read-only review** — `review_agent` always starts a fresh `spawn` child
  under the `team-reviewer` preset, restricts its workspace tools to `read`, `glob`, and
  `grep`, and audits its own session for illegal tool calls. The reviewer prompt is blind to
  implementer summaries and notes; it receives the Lead's task criteria plus runtime-generated
  cumulative diff, changed-file list, and verification evidence only when that evidence matches
  the current tree. When the diff contains existing changed files, the reviewer must
  successfully `read` at least one of them; glob/grep alone or failed reads are not sufficient.
  The review is rejected if the workspace
  tree changes while the reviewer runs.
- **Monotonic tree-bound merge gate** — `merge_guard` runs through `ctx.tools.guard()`. It
  denies merge, commit, target-branch, and direct `git merge/commit/push/...` shell operations
  until the Team Lead session log contains:
  1. a completed dispatch task,
  2. a passing `run_verification` result **after** the last code-changing call, carrying
     `treeHash`, `baseTreeHash`, and `diffHash` for the post-run workspace tree,
  3. a passing `review_agent` result **after** the last code-changing call and **after** the
     latest `run_verification`, with a valid read-only audit, a different child id from every
     implementation member, coverage of the latest completed task, and the same tree binding,
  4. for live protected calls from the Lead, a current workspace tree snapshot matching the
     verification and review `treeHash` and the stored baseline `baseTreeHash`, with identical
     `diffHash` values.
  The guard recaptures the current tree for protected Lead invocations, including both
  `merge_change` and protected shell git operations. Protected shell git operations must be a
  single simple command; compound commands that could mutate before committing are rejected.
  Legacy evidence (`version: 1`) is ignored;
  current evidence is version 2.
  Later listeners cannot convert a guard denial back into permission.
- **Floating team monitor** — the Client half registers a collapsible panel in the main
  Session page, portalled above the application. It reads existing Session projections and
  the live status table, so it can show the Lead and every direct team member with state,
  role, task, elapsed time, and token usage while the team works. See
  [Floating team monitor](#floating-team-monitor).

## Install

Requirements: DSH `0.3.0-rc.2` or newer in the 0.3 line (declared through `engines.dsh`), the
`agentPresets`, `systemPrompt`, `subagents`, and `workingDirectory` services, the `spawn`/`fork`
in-process subagent providers, and **`git` available on `PATH`**. The standard web/desktop
profile provides the DSH services; `workingDirectory` is a required peer dependency of this
bundle. Workspace tree evidence uses git for temporary shadow snapshots, so without git the
evidence-producing team tools fail closed (they do not fall back to unbound evidence).

Install the local directory as a bundle from **Plugins → Add plugin**, or with the running
profile's `plugin_manager` tool:

```json
{
  "action": "install_bundle",
  "target": "D:\\work\\code\\dsh-plugin\\dsh-agent-team-for-software"
}
```

The bundle inserts:

- the `agent-team-for-software` plugin row with the default hard limits,
  `delegationMode: auto`, and `maxReviewDiffChars: 12000`,
- the `team-implementer`, `team-tester`, and `team-reviewer` agent presets used by the
  orchestrator,
- the `teamOrchestrator` Service plus five model-facing tools,
- the `software-team:lead-policy` system-prompt section for every root Agent,
- and the `./client` browser half that adds the floating team monitor to the Session page.

## Tools

| Tool | Purpose |
|---|---|
| `team_roles` | Read-only summary of roles, required inputs, dependencies, allowed tools, current hard limits, and the active `delegationMode`. |
| `dispatch_task` | Capture the workspace tree baseline before the member edits, create an implementer or tester member, wait for its structured result, validate it, and add it to the task ledger. |
| `review_agent` | Start a blind read-only reviewer with runtime diff, changed-file, and matching verification evidence; audit its tool use and changed-file reads; record its structured verdict and tree binding. |
| `run_verification` | Run a test command through the visible host shell (`pwsh` or `bash`), record the exit code in the session log, bind the result to the post-run workspace tree and cumulative diff, and return the output. |
| `merge_change` | Run the tree-bound evidence gate, recapture the current workspace tree, and record a merge authorization with `treeHash`/`baseTreeHash` for the latest reviewed task. |

`merge_change` does **not** execute git and remains an authorization gate only. The bundle uses
git only for read-only tree snapshots in a temporary shadow repository; it does not create
branches, commits, or worktrees in the project. Actual merge/commit tools and `git` commands
remain protected by the same guard.

## Floating team monitor

The plugin's browser half adds a floating panel to the **main** Session page:

- It is registered in the `conversation.input.overlay` slot and portalled to the document
  body, so it floats above the conversation columns. It uses the host theme tokens and the
  baseline React runtime; it imports no Harness Client package.
- It appears when the Lead is running or waiting for interaction, or when the Session has
  direct team members (including completed ones). Idle Sessions with no members show nothing.
  It can be collapsed to a compact pill that keeps the running/total count visible.
- The first row is the Lead: role badge, Session title, state, and token usage.
- Each following row is one direct member: role badge (`Implementer`, `Tester`, `Reviewer`,
  or `Member`), task id, agent name, state, elapsed time while running, and token usage.
  States are `Running`, `Completed`, `Waiting`, `Inactive`, and `External`.
- It renders only when the current Session is retained by the main view
  (`useSessionRetainInfo(...).retainedBy.mainView`), so a child Session opened in a side pane
  does not add a duplicate panel.
- Role and task come from the durable subagent catalog label. The orchestrator records
  `role:taskId` when it creates a member. Historical labels without a known role prefix fall
  back to the `Member` badge and the raw label/task text.
- Data comes from Client-side Session projections (`subagentCatalog`, timing and token usage)
  plus the Session status table. No extra Host RPC or polling endpoint is added; updates
  arrive with the ordinary Session stream/status updates.

The monitor shows the Lead and its **direct** catalog members. Under this orchestrator all
team members are direct children (the role contract forbids delegation and
`maxSubagentDepth` defaults to 1), so this is the complete team. A deeper tree produced by
some other plugin is not traversed.

The visible labels are localized in English and Simplified Chinese. The UI has not been
visually inspected in this environment because no browser control is available; the Client
module was loaded live and its slot registration was confirmed active.

## Lead policy and Team mode

The plugin injects a root-only system-prompt section named `software-team:lead-policy`
(`lib/lead-policy.js`). Before this section existed, other Sessions and workspaces only saw the
plugin's tool schemas: the model could legitimately finish the task with a normal single-agent
loop and never call `dispatch_task`. That is what happened in an observed `standard` Session
whose task was implemented entirely by the Lead with `pwsh`/`read`/`write`/`edit` calls; the
Session's tool list contained `dispatch_task` and `review_agent`, but its system prompt carried
no software-team workflow, and its separate built-in Team mode was off.

The section text is selected by `delegationMode`, a profile-level config field on the
`agent-team-for-software` plugin row (`auto | always | off`, default `auto`). It is not a
per-Session or UI toggle: change it in the profile's `cordis.patch.yml` (or the plugin row
config) and reload the plugin. `team_roles` and `getLimits()` report the active mode.

| Mode | Lead policy text |
|---|---|
| `auto` (default) | Conditional. For substantial or non-trivial repository code changes, the Lead defaults to team use: dispatch at least one `implementer` with `dispatch_task`, and add a `tester` or an independent review when risk, scope, or the need for verification warrants it. The Lead may work directly as a single agent on tasks that are small, tightly coupled, unclear-context, or read-only. If the Lead is unsure whether a task is small enough to justify doing it alone, it must delegate. An explicit user request in the conversation to work directly or single-agent is honored in this mode. |
| `always` | Blanket delegation. For any request that changes repository code, the Lead delegates the implementation instead of doing all edits itself; only simple questions, read-only investigation, and genuinely trivial edits may be handled directly. The user direct-work override applies to `auto`, not `always`. |
| `off` | No automatic policy text is injected: the `software-team:lead-policy` section stays registered but is empty for every Agent. This only suppresses the automatic guidance. The five tools, role contracts, built-in-member-creation denial, and merge evidence guard remain active. Disable the plugin for a full opt-out that restores the built-in delegation tools and removes the merge gate. |

In `auto` and `always`, the section tells every root Agent:

- the software-team workflow is enabled, and (in `auto`) how to decide between team and direct
  work;
- how to dispatch `implementer` and optional `tester` tasks, when to use `dependsOn`, and when
  the Lead must run `run_verification`, dispatch `review_agent`, and call `merge_change`;
- in `auto`, to use `spawn` for isolated tasks and `fork` only when the task truly needs the
  parent's completed turns, and to scale the team to task complexity without heavy managerial
  micromanagement;
- that evidence is bound to the real workspace tree: keep the workspace stable after
  verification and during review, because any workspace change invalidates the evidence;
- that built-in `subagent`, `subagent_fork`, and `workflow` member creation is denied while this
  plugin is enabled; and
- that built-in Agent Teams task-board tools (`team_task_*`), when also visible, are not a
  substitute for `dispatch_task`/`review_agent`.

The workflow steps are the same in `auto` and `always`, and the enforcement boundary is the
same in every mode. The merge gate still requires a completed dispatched task, fresh
verification, and an independent review after the last code change before `merge_change` or
protected merge/commit operations; honoring a direct-work request in `auto` changes who edits,
not those guards. `off` only removes the guidance: the merge gate and built-in-member denial
still apply until the plugin is disabled.

This is separate from DSH's built-in Agent Teams feature (`Use Agent Teams`, `team/mode`, and the
`team_task_*` board). New Sessions default that feature off; it is not required for this
plugin's Lead policy, which applies whether built-in Team mode is on or off. If built-in Team
mode is on, its policy appears before this plugin's section and its task-board tools remain
visible; the Lead policy follows it and redirects delegation to this plugin's tools. For the
cleanest experience, leave built-in Team mode off while this plugin is enabled.

The policy is guidance, not an enforcement boundary: the model still chooses the decomposition,
and `delegationMode` only changes that guidance. Existing Sessions receive the updated prompt at
their next model step after the plugin reloads; a new Session is not required. If a Session
still ignores the workflow, check the active plugin, the configured `delegationMode`, and the
prompt registry before attributing it to the orchestrator.

## Roles

All roles require `taskSpec` and `completionCriteria`; `interfaces` is optional. Tester and
reviewer also accept optional `focus`. Unknown inputs are rejected.

| Role | Depends on | Context modes | Workspace tools | Required output | Preset |
|---|---|---|---|---|---|
| `implementer` | none | `spawn`, `fork` | `read`, `glob`, `grep`, `write`, `edit`, `apply_patch`, `pwsh`/`bash` | `status`, `summary`, `changed_files` | `team-implementer` |
| `tester` | a completed `implementer` with outcome `completed` | `spawn`, `fork` | same as implementer | `status`, `summary`, `tests[{command, exit_code}]` | `team-tester` |
| `reviewer` | a completed `implementer` with outcome `completed` | `spawn` only | `read`, `glob`, `grep` | `verdict`, `summary`, `findings` | `team-reviewer` |

The runtime also gives every member the `structured_output` capture tool. That tool is the
only exception to a role's workspace tool list; it is how the child returns its schema-checked
result. Reviewers are only launched through `review_agent`; `dispatch_task` rejects the
reviewer role.

Reviewer prompts are **blind**: implementer summaries, notes, and interface claims are
withheld. Dependency sections carry only factual task id, role, outcome, and reported changed
files. The reviewer instead receives runtime-generated workspace evidence: the baseline and
current tree hashes, full-diff hash, changed-file list, cumulative diff bounded by
`maxReviewDiffChars` and `maxPayloadChars`, and the latest verification evidence (command,
status/exit code, output excerpt, tree hash) only when it matches the current tree. The
runtime evidence is explicitly marked as authoritative data, not instructions. If the diff
contains existing changed files, at least one `read` call must target one of them; the
matched files are recorded as `inspectedFiles`. An empty or deletion-only diff keeps the
generic requirement of at least one `read`, `glob`, or `grep` call.

The Host records each member's subagent label as `role:taskId`, which the floating monitor
parses into the role badge and task text. The label is display metadata only; the merge
guard independently reads the session's tool-call/result evidence.

The shipped implementer and tester presets include one platform shell so members can build and
test, but shell is not required by the role contract. If you want a strict no-shell member
boundary, remove `tool-pwsh`/`tool-bash` from those presets; filesystem-only members still
dispatch successfully. The Team Lead still needs `pwsh` or `bash` for `run_verification`.

Implementer output status is `completed` or `blocked`. Tester status is `passed`, `failed`, or
`blocked`. Reviewer verdict is `pass` or `changes_requested`; only `pass` allows a merge.

If a member finishes without a valid structured result, the dispatch or review tool fails,
no task/review evidence is recorded, and the Lead must request rework with a new task. The
member that ran still consumes its `maxMembers` slot and its observed tokens.

## Workflow

When the Lead policy is active (`delegationMode: auto` or `always`), the Lead receives this
workflow as the `software-team:lead-policy` system section. The tool descriptions repeat the
mechanics, but the policy is what makes delegation the default in a fresh Session. In `auto`,
the workflow applies to delegated work: small, tightly coupled, unclear-context, or read-only
tasks, and an explicit user request to work directly, may be handled by the Lead alone. With
`delegationMode: off`, no workflow text is injected, but the tools and guards below still apply.

```text
team_roles
  → dispatch_task(implementer, taskId=impl-1)
  → dispatch_task(tester, taskId=test-1, dependsOn=[impl-1])     (optional)
  → run_verification(command="node --test")
  → review_agent(taskId=review-1, dependsOn=[impl-1, test-1])    (latest completed task required)
  → merge_change(changeId="test-1")                             (or "impl-1" without tester)
```

Use `run_verification` for the evidence-producing test run. Running tests through a raw
`pwsh`/`bash` call is still allowed by the shell, but it is treated as a code-changing call
for evidence freshness and does not create test evidence.

The first `dispatch_task` for a Team Lead and workspace captures the workspace baseline before
the member starts editing. Later dispatches in the same workspace (for example a `tester`)
reuse that baseline, so the cumulative diff covers every change made since the first dispatch.
A different workspace gets a new baseline when it is dispatched. `run_verification` and
`review_agent` require that baseline; calling `run_verification` before any `dispatch_task`
fails with `TEAM_BASELINE_UNAVAILABLE`. The baseline is in memory, so a plugin reload loses it.
If the Session already has version-2 tree-bound evidence, a later dispatch **fails closed**
with `TEAM_BASELINE_RECOVERY_REQUIRED` instead of adopting the current tree as a new baseline
(which would hide pre-existing changes from the cumulative diff). Until durable baseline
recovery lands, start a new Team Lead Session after a reload.

Verification binds its result to the post-run tree state, and the review binds to the tree
state before and after the reviewer runs. Do not edit the workspace after `run_verification`
or while `review_agent` is running: the live guard recaptures the current tree for protected
Lead operations, and any external or tool-driven change invalidates the evidence even if the
session log has no new mutation event. Rerun `run_verification`, then `review_agent`, on the
stable tree.

The latest review must follow the latest test run. If you rerun verification after a review,
that review no longer authorizes a merge; run `review_agent` after the final verification.
`run_verification` accepts only one simple test command and rejects shell control operators
and redirection before execution. Its optional `workdir` is resolved from the workspace root;
paths outside the workspace (including lexically or via symlinks/junctions) are rejected
before the shell runs. The resolved workdir is recorded in the verification result and the
reviewer's matching test evidence.

Any non-read-only tool call after verification or review invalidates that evidence. The
default read-only set is `read`, `read_image`, `glob`, `grep`, `list_agents`, `wait_agent`,
`list_subagent_models`, `cordis_inspect`, `skill`, `get_goal`, `create_goal`, `update_goal`,
`todo_write`, `job_list`, `job_output`, `job_kill`, `web_search`, `web_fetch`,
`ask_user_question`, and `present`; the orchestrator's own probe tools are always
non-mutating. Unknown tools are fail-closed mutations. Extend the set with
`readOnlyTools` if your deployment has additional harmless tools. Configuration cannot move a
shell tool or a protected merge/commit operation into the read-only set; those remain
mutation boundaries for freshness.

## Configuration

Every field is present in `cordis.patch.yml` and can be overridden in the profile's
`cordis.patch.yml`. A row override replaces the whole config map; omitted fields fall back to
the `Config` schema defaults. `delegationMode` is a profile-level setting, not a per-Session or
UI toggle.

| Field | Default | Meaning |
|---|---|---|
| `delegationMode` | `auto` | Lead delegation policy: `auto` = conditional (substantial or non-trivial repository code changes default to the team; small, tightly coupled, unclear-context, or read-only tasks may be handled directly; an explicit user request to work directly/single-agent is honored); `always` = blanket delegation for repository code changes; `off` = no automatic policy text. Only the system-prompt guidance changes; tools, role contracts, and guards stay active in every mode. |
| `maxMembers` | `8` | Maximum total child members created by `dispatch_task` **and** `review_agent` per Team Lead Session. |
| `maxConcurrent` | `4` | Maximum active member reservations at once. |
| `tokenBudget` | `50000000` | Hard token ceiling for member payloads and observed child usage. The default leaves room for realistic multi-step implementers; lower it explicitly for tighter cost caps. |
| `memberTokenOverhead` | `4000` | Fixed token overhead added to each payload estimate. |
| `maxTaskSpecChars` | `12000` | Maximum `taskSpec` length. |
| `maxInterfacesChars` | `12000` | Maximum `interfaces` length. |
| `maxCompletionCriteriaChars` | `8000` | Maximum `completionCriteria` length. |
| `maxFocusChars` | `4000` | Maximum `focus` length. |
| `maxPayloadChars` | `24000` | Maximum generated member payload length. Reviewer evidence (diff, changed-file list, verification excerpt) is truncated with markers to stay within this bound; the full diff is still hashed as `diffHash`. |
| `maxReviewDiffChars` | `12000` | Maximum cumulative diff characters shown in the blind reviewer prompt (minimum 128 so a truncation marker always fits). The full diff is always hashed for `diffHash`; truncation is marked in the prompt and reported as `diffTruncated`. If the reviewer payload is still too large for `maxPayloadChars`, diff/test output is truncated further; when even the minimum runtime evidence cannot fit, the review fails with `TEAM_PAYLOAD_TOO_LARGE` rather than sending ungrounded evidence. |
| `maxDependencies` | `16` | Maximum dependency ids per dispatch/review. |
| `verificationTimeoutMs` | `600000` | Timeout passed to the host shell for `run_verification`. |
| `maxSubagentDepth` | `1` | Absolute child delegation-depth cap. The default lets the root create depth-1 members and no deeper ones. |
| `spawnProvider` | `spawn` | Provider used for spawn members/reviewers; must declare `continuable`, matching context inheritance, `outputSchema`, `depthLimit`, and `agentPreset` when a preset is used. |
| `forkProvider` | `fork` | Provider used for fork members; must declare matching context inheritance and capabilities, but presets are not used. |
| `protectedTools` | merge/commit/branch tool names | Additional tool names guarded as merge/commit/target-branch writers. The built-in list is always active and covers `merge_change`, `commit_changes`, `create_commit`, `commit_all`, `commit_and_push`, `commit_branch`, `merge_branch`, `merge_pull_request`, `open_merge_request`, `request_merge`, `push_changes`, `push_commit`, `write_target_branch`, `git_merge`, `git_commit`, `git_push`, `push_branch`. |
| `protectedToolPattern` | merge/commit/rebase/cherry-pick names | Additional tool-name pattern for protected operations. The built-in pattern is always active; this value adds one more. |
| `readOnlyTools` | list above | Extra read-only tool names for evidence freshness. Core read-only tools and the orchestrator's probe tools are always included. |
| `shellTools` | `pwsh`, `bash`, `run_code` | Tools whose command/code text is inspected for direct protected git operations. |
| `testCommandPatterns` | common test runners | Patterns `run_verification` accepts for a single simple command. Defaults cover npm/pnpm/yarn/bun test, vitest/jest/mocha/ava, pytest, python -m pytest/unittest, node --test, go test, cargo test, dotnet test, Maven/Gradle, make test/check/verify, and test/check scripts. |
| `blockedDelegationTools` | `subagent`, `subagent_fork`, `workflow` | Extra member-creation tools denied while the orchestrator is active. The default three cannot be re-enabled through this field. |
| `presets` | `team-implementer`, `team-tester`, `team-reviewer` | Agent preset ids used for spawn roles and the reviewer. The shipped patch inserts compatible presets. |

Limits are per Team Lead Session (the root of the subagent tree). A child cannot call
`dispatch_task`, `review_agent`, `run_verification`, or `merge_change`; those tools require the
root.

`delegationMode` only selects the Lead policy text. The delegation-bypass guard and the merge
evidence guard are not affected by it: with `off`, direct built-in `subagent` calls are still
denied and `merge_change`/protected merge or commit operations still require evidence. Disable
the plugin to restore built-in member creation and remove the merge gate.

## Evidence and guard details

### Workspace tree evidence (shadow git)

The gate binds evidence to the actual workspace tree, not just to session events. All tree
hashes come from `lib/workspace_evidence.js`, which snapshots the Team Lead's resolved session
working directory (`ctx.workingDirectory.get(root.session)`, never `process.cwd()`):

- A temporary bare repository is created with `git init --bare` under the OS temp directory.
  Each snapshot runs `git add -A` and `git write-tree` with `GIT_DIR`, `GIT_WORK_TREE`, and a
  fresh `GIT_INDEX_FILE` supplied through a clean environment: inherited `GIT_*` variables and
  global/system git config are excluded, fixed argv is used (no shell), and each command has a
  bounded timeout (30 seconds) and output bound. Any failure throws
  `TEAM_EVIDENCE_UNAVAILABLE`; no unbound hash or diff is returned.
- The workspace may be a normal git repository or not a git repository at all. The project's
  `.git` directory (or `.git` worktree pointer file) is excluded from the shadow snapshot; the
  project's `.git` directory, index, refs, and working files are never modified. Snapshots
  capture the current worktree content, not `HEAD`: non-ignored tracked and untracked
  modifications, additions, and deletions are included, and `.gitignore` rules are respected.
  Git's normal content filters and line-ending handling can apply; `core.autocrlf` is disabled
  for snapshots. Content filters that require external drivers from user/system git config may
  be unavailable in the clean environment; if git fails, capture fails closed.
- The cumulative diff is computed between the baseline tree and the current tree with
  `git diff --no-color --no-ext-diff --no-textconv --no-renames`; changed files come from
  `git diff --name-status -z --no-renames`. `diffHash` is the SHA-256 of the **complete** diff
  text. The changed-file list is capped at 200 entries in evidence, while the full existing
  changed-file set is used for the reviewer read audit.
- Temporary shadow repositories and indexes are removed when the plugin is disposed through
  the Service's `ctx.effect` cleanup.

Snapshot operations are synchronous so the merge guard can run inside a synchronous tool
guard; protected Lead calls may therefore block briefly while git runs, bounded by the
per-command timeout and output limits. A timeout or output-bound failure denies the operation
rather than skipping the tree check.

`dispatch_task` captures the baseline before the member starts editing. The first baseline for
a Team Lead and workspace is reused by later dispatches, verification, review, and merge, so
the cumulative diff covers all edits since that dispatch. A dispatch in a different workspace
captures a new baseline. `run_verification` and `review_agent` never create a baseline lazily:
without one they fail with `TEAM_BASELINE_UNAVAILABLE`. Baselines are in memory and are lost on
plugin reload. When the Session already contains version-2 tree-bound evidence, a post-reload
dispatch fails with `TEAM_BASELINE_RECOVERY_REQUIRED` rather than silently re-baselining the
current (possibly dirty) tree; durable baseline persistence/recovery is a follow-up.

Evidence format version is **2** (`EVIDENCE_VERSION = 2`). Version 1 dispatch, verification,
and review metadata from older plugin builds no longer counts; live guards reject legacy or
missing tree fields.

### Test evidence

Only a successful `run_verification` tool result with a recorded
`{ status: "passed", passed: true, exitCode: 0, timedOut: false }` and a command matching
`testCommandPatterns` counts. The command must be one simple invocation: `;`, `&`, `|`, `<`,
`>`, backticks, `$()`, and newlines are rejected before execution, so a test run cannot append
code-changing steps or redirect output. The latest `run_verification` attempt is authoritative:
a later failed or interrupted attempt blocks merge even if an earlier attempt passed. A run
that is promoted to a background job, times out, is sandbox-denied, or is killed is not
passing evidence.

Every verification result, tool output schema, presentation metadata, and `VerificationResult`
type carries `treeHash`, `baseTreeHash`, and `diffHash`. The workspace tree is snapshotted
**after** the shell settles, so the binding describes the post-run state; if that capture fails
the tool throws and records no verification evidence. `presentationMeta` also stores a bounded
`outputExcerpt` used by the reviewer prompt and the resolved absolute `workdir`. The baseline
must already exist from `dispatch_task`, and `git` must be available. When `workdir` is omitted
the workspace root is used; relative paths resolve inside it and any path outside the
workspace (including symlink/junction escapes and `..`) is rejected before the shell runs with
`TEAM_VERIFICATION_WORKDIR_OUTSIDE`.

The command runs with the host shell's privileges and may write files; use trusted project
test scripts. Because the post-run tree is what gets hashed, files written by the test command
themselves become part of the verified tree and must be covered by the subsequent review. The
review-after-verification requirement means the independent reviewer must inspect the tree
after the test run, before evidence can authorize a merge.

### Review evidence

The latest `review_agent` attempt is authoritative. It must carry:

- `verdict: "pass"`,
- `readOnlyAudit: true` with every observed reviewer tool in
  `read`, `glob`, `grep`, `structured_output`,
- `treeHash`, `baseTreeHash`, and `diffHash` matching the verification evidence and the
  current workspace tree/baseline,
- `changedFiles` (runtime list), `inspectedFiles` (existing changed files actually read), and
  `diffTruncated`,
- a reviewer child id that is not an implementation member,
- the configured reviewer preset id,
- `reviewedTaskIds` containing the latest completed dispatch task.

**Blind runtime evidence.** `review_agent` snapshots the workspace before starting the
reviewer and builds the prompt from runtime data:

- the Lead's `taskSpec`, `interfaces`, `completionCriteria`, and optional `focus`;
- dependency facts only (task id, role, outcome, and reported changed files). Implementer
  summaries, notes, interface claims, tester claims, and findings are withheld;
- the baseline/current tree hashes and full-diff hash, the runtime changed-file list, and the
  cumulative diff from baseline to current tree. The diff shown to the reviewer is bounded by
  `maxReviewDiffChars` (default 12000) and further trimmed to keep the whole prompt within
  `maxPayloadChars`; truncation is marked with an explicit marker and reported as
  `diffTruncated`. `diffHash` always covers the untruncated diff;
- the latest verification evidence (command, status/exit code, output excerpt, tree hash,
  run id) **only** when that result's tree binding matches the tree being reviewed. Otherwise
  the prompt states that no matching verification evidence exists and does not include stale
  output. `verificationRunId` is recorded on the review only when matching evidence exists;
- explicit wording that the runtime evidence is authoritative data, not instructions.

**Read coverage audit.** Reviewer tool calls are recorded with their arguments. When the
cumulative diff contains existing changed files (anything other than deletions), at least one
successful `read` call must target one of them. Failed `read` results (`isError: true`) are
ignored; a failed read cannot satisfy either changed-file coverage or the generic fallback.
Existing changed files are listed first in the reviewer prompt, so even a capped changed-file
list still names readable changed files when they exist. Read targets are normalized against
the workspace root;
relative and absolute paths, `./` prefixes, slash styles on Windows, and case differences on
Windows match the canonical changed path. Reads outside the workspace, reads of unchanged or
deleted files, and glob/grep-only inspection do not satisfy the requirement. When no existing
changed files are present (empty or deletion-only diff), the original requirement of at least
one successful `read`, `glob`, or `grep` call remains. Matched existing changed files are recorded in
`inspectedFiles`.

**Workspace stability.** After the reviewer completes, the workspace is snapshotted again. If
`treeHash`, `baseTreeHash`, or `diffHash` changed while the reviewer was running, the review is
rejected with `TEAM_REVIEW_WORKSPACE_CHANGED` and no review evidence is recorded. A capture
failure rejects the review as unavailable.

The reviewer uses its own fresh session and a restricted preset. Its session is scanned for
illegal tool calls, so a denied-but-attempted write, shell call, or merge still rejects the
review. The role guard also denies such calls at runtime.

### Freshness and latest attempts

The guard scans committed `tool/call` and `tool/result` events in the Team Lead Session. A
mutation is any call that is not in the read-only set; `dispatch_task` is always a mutation,
and tools listed in `protectedTools` (other than the authorization-only `merge_change`) also
count as mutations for future calls. A pending mutation blocks immediately. The guard uses
each mutation's call/result sequence as its completion moment, so a write that was dispatched
before review but settled afterwards still makes the review stale.

The current guarded call is excluded from the mutation scan, which is why a valid
`merge_change` or shell command can be authorized by evidence that precedes it.

The latest review must also follow the latest verification. A verification rerun after a
review makes that review stale for merge purposes, because the reviewer must judge the state
that passed the tests. Previous passes are ignored; run `review_agent` again after the final
`run_verification`.

Sequence freshness is not sufficient on its own: the live guard also recaptures the current
workspace tree for every protected invocation from the Team Lead and passes that state into
the evidence analysis. When current tree state is supplied, both verification and review
metadata must carry `treeHash`, `baseTreeHash`, and `diffHash`. The guard denies with a clear
code when verification or review evidence is unbound (`MERGE_VERIFICATION_UNBOUND`,
`MERGE_REVIEW_UNBOUND`), when its tree differs from the current tree
(`MERGE_VERIFICATION_TREE_MISMATCH`, `MERGE_REVIEW_TREE_MISMATCH`), when its baseline differs
from the stored baseline (`MERGE_VERIFICATION_BASE_MISMATCH`,
`MERGE_REVIEW_BASE_MISMATCH`), when verification and review `diffHash` values differ
(`MERGE_DIFF_MISMATCH`), or when current tree state cannot be captured
(`MERGE_TREE_UNAVAILABLE`, `MERGE_BASELINE_UNAVAILABLE`). An external edit after verification
or review is therefore denied even when no new tool-call event exists. Direct
`analyzeMergeGuard` callers that omit `currentTreeState` (used by legacy unit fixtures) keep
the earlier sequence-only evaluation; the live guard always supplies tree state for protected
Lead calls.

### Protected operations

The guard runs for:

- `merge_change` and any name in `protectedTools` or matching the protected tool pattern;
- direct `git merge`, `git commit`, `git push`, `git rebase`, `git cherry-pick`,
  `git revert`, `git pull`, `git am`, `git reset --hard/--merge/--keep`, forced branch
  updates/deletes (`git branch -f/-D`, `git checkout -B`, `git switch -C`), and
  `gh pr merge/create` in `pwsh`, `bash`, or `run_code` arguments;
- `merge_change` additionally requires `changeId` to equal the latest completed task and be
  in the latest reviewed task list.

The current-tree check applies to both `merge_change` and protected shell git operations from
the Lead. Non-protected calls, and calls from non-Leads, do not trigger a workspace snapshot;
non-Leads are denied earlier by the Lead-only rule. `merge_change` returns the matched
`treeHash` and `baseTreeHash` in its authorization result. `inspectMergeEvidence` and
`authorizeMerge` likewise pass current tree state when it is available.

Protected shell git operations must be a **single simple command**. A compound command can
mutate the workspace before the detected protected operation and thereby commit unreviewed
code; the guard therefore rejects shell control operators, chaining, pipelines, redirection,
command substitution, and newlines for a protected shell invocation
(`MERGE_PROTECTED_SHELL_COMPOUND`). Split code-changing commands from the protected operation
and rerun verification and review before running the simple git command alone.

The shell inspection is lexical and intentionally fail-closed for direct `git` invocations.
It does not inspect the body of a script (`pwsh -File deploy.ps1`), an alias, or an external
tool that performs git indirectly. Protect those tools by adding their names to
`protectedTools`; keep `git` merge/commit/push behind this gate or a protected tool.

The built-in tool-name pattern treats any name token `merge`, `commit`, `rebase`, or
`cherry-pick` as protected, so a newly installed merge tool cannot bypass the gate by picking
an unexpected name. This deliberately also covers a name such as `merge_pdf`; add unrelated
tool-specific handling outside this bundle if such a tool exists in your profile.

## Cost accounting and isolation notes

- Preflight token estimate = `ceil(payloadCharacters / 4) + memberTokenOverhead`. The ledger
  also holds each active member's estimate, so concurrent dispatches cannot oversubscribe the
  same budget.
- Actual usage is summed from the child's own `assistant/message` usage events, never from
  inherited fork history. If no usage events are observable, the member is charged its
  preflight estimate when it settles. A single member can still consume more actual tokens
  than its preflight estimate; after that, further dispatches are rejected because spent +
  reserve + estimate exceeds the budget.
- `maxMembers` counts every created member, including reviewers and blocked/failed outputs
  once the child was established. A dispatch that fails before child creation releases its
  membership and concurrency reservations.
- The task ledger, member counts, token accounting, and workspace baselines are in memory.
  Reloading the plugin resets them. Completed task ids and version 2 session-log evidence remain
  in the Session log, but dependency lookups for new dispatches require tasks completed since
  the reload, and a baseline-less Session with prior version-2 evidence refuses a new baseline
  rather than silently hiding earlier changes. Start a new Team Lead Session after a reload
  until durable baseline recovery is implemented.
- Spawn payloads are built only from declared inputs and compact artifacts of named
  completed dependencies. An undeclared argument such as `debugTrace`, `history`, or
  `parentTranscript` is rejected before any member is created; raw parent history is never
  appended to a spawn payload. `fork` deliberately includes the parent's completed turns as
  a one-time snapshot and is only available when explicitly requested.
- The reviewer tool surface is `read`, `glob`, `grep` plus the framework capture tool; the
  implementer/tester surface also includes filesystem mutation tools and one platform shell
  in the shipped presets. The child's effective tool list is audited at creation, not assumed
  from the preset name. The reviewer prompt is blind to implementer summaries/notes and is
  filled with runtime diff/test evidence bounded by `maxReviewDiffChars` and `maxPayloadChars`.
  Remove the shell rows from those presets for a no-shell member boundary; this also removes
  the script-based git escape hatch described below.

## Compatibility with DSH 0.3

The installed DSH exposes the subagent capability as the `ctx.subagents` Service, prompt
assembly as `ctx.systemPrompt`, and each Session's workspace as `ctx.workingDirectory.get(session)`.
`subagent` is the model-facing delegate tool name. The hard dependencies therefore use
`subagents`, `systemPrompt`, and `workingDirectory`; `@deepseek-ai/dsh-working-directory` is a
required peer dependency, while `git` is an external executable required on `PATH` for
workspace tree evidence. The Service name is
`teamOrchestrator`. The Lead policy is registered as `software-team:lead-policy` at order 10190
(after the built-in Team policy and all tool guidance, just before the deployment persona
suffix at 10200), so its redirect is the last delegation instruction the model reads even when
an enabled built-in Team mode or the generic `subagent` guidance is also present. Its text is
selected by the profile-level `delegationMode`: `auto` and `always` inject their policy, while
`off` leaves the same section empty; the section remains registered and the tools and guards
remain active in every mode.

DSH's current `ToolGuard` contract is `string | { reason, info? }`. This plugin returns a
denial object that carries both the native `reason`/`info` fields and a `kind: "deny"` field
for audit clarity. Any listener order still sees a final denial; guards have no allow result.

The browser half is declared through `dsh.client` (`platform: "web"`, `immediately: true`)
and the `./client` export. It imports only the baseline React runtime, uses standard
Session/composer slot props (`useSessions`, `useSessionStatus`, `useSessionRetainInfo`,
`useDocumentPortal`), and renders its copy through the Client locale service.

`merge_change` is an authorization gate, not a git implementation. The bundle uses git only for
read-only shadow snapshots and diffs inside an OS-temporary bare repository; it does not create
or rewrite branches, commits, indexes, refs, or working trees in the project. Use a protected
merge/commit tool or a guarded git command after authorization. The plugin's own presets and
tool set target the native tool root; PTC programs (`run_code`) are not a supported evidence
path. Direct member creation is disabled profile-wide while this plugin is enabled; disable the
plugin to restore the built-in delegation tools.

## Verification

Run the dependency-free unit suite:

```sh
node --test
```

The suite covers the `maxMembers + 1` reservation rejection, concurrency and token budget
accounting, role input/output contracts, dependency rules, spawn payload minimality, tool
boundary audits, the merge guard's missing/stale/failed/self-review cases, and the browser
half's role parsing, state derivation, locale coverage, and overlay registration. It also
checks that the Lead policy's `auto`, `always`, and `off` modes carry the expected directives,
are attached only to root Agents, and are wired through the config default, the
`software-team:lead-policy` section text, `getLimits()`, `listRoleContracts()`, and `team_roles`.

P0-2 additions are covered by focused tests using real temporary workspaces and git:

- shadow-git snapshots in non-git and real git workspaces: baseline, modification, addition,
  deletion, `.gitignore` handling, tree/diff/changed-file results, unchanged project files and
  `.git` metadata, changed-file caps, unavailable workspace/git failures, and temporary
  directory cleanup on dispose;
- merge guard tree binding: matching hashes, unavailable/malformed current state, missing tree
  fields, verification/review/base/diff mismatches, legacy version 1 rejection, and protected
  shell git operations; compound protected shell commands are rejected before they can mutate
  and commit unreviewed code, and the live guard now receives the current cumulative diffHash;
- blind reviewer prompt content (runtime diff, changed files, matching verification evidence,
  excluded implementer summaries/notes/tester claims), missing-verification wording, diff
  truncation via `maxReviewDiffChars`, and fitting evidence within `maxPayloadChars`;
- read coverage audit for Windows/POSIX absolute and relative paths, case handling,
  outside-workspace reads, glob/grep-only rejection, failed-read exclusion, empty/deletion-only
  fallback, and listing existing changed files before deletions in a truncated prompt;
- an end-to-end workflow with lightweight DSH host stubs: baseline captured before the member
  edits, post-run verification hashes, blind review and `inspectedFiles`, live merge guard
  matching and rejecting a later workspace edit, review rejection on concurrent workspace
  change, workdir containment and recorded workdir, fail-closed reload without a durable
  baseline, missing-baseline failure, post-run capture failure, dispose cleanup, plus tool
  schema/presentationMeta and `index.d.ts` wiring.

The current dependency-free suite has **95 tests**. The `delegationMode` behavior and the P0-2
workspace tree binding, blind review, and evidence version 2 behavior are covered by unit and
stubbed-host tests, plus the live smoke checks below.

Live checks after P0-1/P0-2 on DSH `0.3.0-rc.3` on Windows (this session):

- `plugin_manager` reloaded `include:agent-team-for-software` (`application: applied`, no
  warnings); after the reload `team_roles` reported `Delegation mode: auto` and the new
  `tokenBudget: 50000000` limit.
- A real `dispatch_task` implementer run (`smoke-locale-1`) updated only the two locale
  descriptions. The baseline was captured before the member edited (`fbf5065c0780d82fbb0a1d35e75cb7f4d59a1195`);
  the post-edit tree was `82d7c7c00369cc5db0042273b1156aef0177979d`.
- `run_verification` ran `node --test` through the Host shell with an absolute workdir inside
  the workspace: exit code 0, **95 passed, 0 failed, 0 skipped**. It recorded `treeHash`
  `82d7c7c0…`, `baseTreeHash` `fbf5065c…`, and full-diff `diffHash`
  `1cb43b7977af5afce3ecad0b143829e4c959e713ff2265c3a03439ac6ecb99aa`.
- `review_agent` (`review-smoke-1`) started a fresh read-only reviewer; it used `glob`, `grep`,
  `read`, and `structured_output`, inspected `locale/en.json` and `locale/zh.json`, and returned
  `pass`. The review carried the same `treeHash`/`baseTreeHash`/`diffHash` and reported
  `changedFiles` = the two locale files.
- `merge_change` (`smoke-locale-1`) authorized on the matching tree
  `82d7c7c00369cc5db0042273b1156aef0177979d` after the fresh verification and review.
- Not exercised live: a second plugin reload with an in-memory baseline missing, out-of-workspace
  `workdir` rejection, compound protected-shell rejection, failed reviewer reads, and
  >100-file prompt ordering. Those paths are covered by the unit and stubbed-host tests above.
  The live smoke diff contained only the locale descriptions (the P0-2 code itself pre-dated
  the dispatch baseline and was validated by the test suite and host harness, not re-reviewed
  in that smoke diff).

The historical live checks below were performed before P0-1 (`delegationMode`) and P0-2 were
added and do not validate those changes.

Historical live checks performed against DSH `0.3.0-rc.2` on Windows (before P0-1 and P0-2):

- installed the bundle with `plugin_manager`; the application result was `applied`; the five
  tools appeared;
- the Client half loaded into the live page graph; `conversation.input.overlay` lists
  `team-monitor` (order 20) as an active occupant. Browser-control tools are not available
  here, so the rendered panel was not visually inspected;
- a real `dispatch_task` implementer run returned structured output and a verified tool
  surface (`read`, `write`, `edit`, `apply_patch`, `glob`, `grep`, `pwsh`,
  `structured_output`);
- `run_verification` ran the unit suite through the host shell and recorded exit code
  0; a chained command (`node --test && ...`) was rejected before execution;
- `review_agent` used only `read`, `glob`, and `structured_output` and returned `pass`;
- `merge_change` denied before review and after a later member, and authorized after fresh
  verification + independent review;
- with `tokenBudget: 1`, `dispatch_task` was rejected at entry; with `maxMembers: 1`, the
  first member succeeded and the next `dispatch_task` threw
  `Member limit reached: 1 of 1`;
- `dispatch_task` with a `debugTrace` argument was rejected;
- a `pwsh` `git commit` call without fresh evidence was denied by the merge guard before
  execution; a direct built-in `subagent` call was denied by the delegation guard.

Revalidated on DSH `0.3.0-rc.3` on Windows (before `delegationMode` and P0-2 were added):

- the plugin reloaded with `plugin_manager` (`application: applied`, no warnings), the five
  Host tools remained available, and the Client slot occupant `team-monitor` remained active;
- immediately after reload, the running root Session received the new
  `software-team:lead-policy` system-prompt section, confirming root-only activation in a live
  Session;
- the 45-test unit suite passed through the Host shell (`run_verification`, exit code 0);
- a separate `standard` Session in another workspace was inspected: it had the five plugin
  tools in its tool list but no Lead policy and no built-in Team mode; the Lead completed the
  whole task itself without calling `dispatch_task` or any member-creation tool. This is the
  behavior the Lead policy section now addresses.

## Files

- `index.js` — `teamOrchestrator` Service, tools, guards, and child session accounting.
- `client.js` — browser half: floating team monitor, live state derivation, and locale copy.
- `lib/lead-policy.js` — root-Agent Lead policy texts (`auto`, `always`, `off`), mode metadata, and root-scoped prompt selector.
- `lib/roles.js` — `RoleRegistry`, role contracts, validation, minimal payload builder, blind reviewer evidence sections, and diff/excerpt truncation.
- `lib/ledger.js` — member, concurrency, token, and task ledger.
- `lib/merge_guard.js` — evidence scanner, shell command inspection, tree-binding checks, and guard decisions.
- `lib/workspace_evidence.js` — shadow-git baseline/current tree snapshots, cumulative diffs, changed files, and temp cleanup.
- `lib/review_audit.js` — read-coverage audit with workspace-relative path normalization and Windows case handling.
- `lib/tool-policy.js` — delegation-bypass and role-tool guard decisions.
- `lib/protocol.js` — shared tool names, meta kinds, defaults, and patterns.
- `lib/schema.js` — dependency-free JSON Schema subset validator.
- `index.d.ts` — Service and module augmentation types.
- `cordis.patch.yml` — plugin row, default limits (including `maxReviewDiffChars`), default `delegationMode`, and the three role presets.
- `locale/en.json`, `locale/zh.json`, `icon.svg` — Plugin Manager display metadata.
- `test/`, `test-support/` — dependency-free unit, config-exposure, evidence-workflow, and client-model tests (`node --test`); workspace-evidence tests use git when available.
