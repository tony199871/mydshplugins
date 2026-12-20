# Security and isolation boundaries

This plugin enforces orchestration invariants inside the DSH Host process. It is not an
operating-system sandbox, network firewall, or secret manager. The table below states exactly
what is enforced by the plugin, what was observed in the live headless validation, and what
still belongs to DSH profile/OS administration.

| Boundary | Enforced by this plugin | Verified in live headless run? | Remaining host responsibility |
|---|---|---|---|
| Workspace writes | `writeScopes` on write/edit/apply_patch (lexical + realpath/symlink/junction containment), post-task scope audit, changed_files audit, worktree isolation for configured writers | Yes — worktree implementer was restricted to `src/calc.js` and `test/calc.test.js`; only those files were integrated | OS-level file permissions outside the workspace |
| Member filesystem OS sandbox | `memberPermissionPreset` applied to every member child session through `permissionPresets.set`; fail-closed if the service or preset is unavailable. Shipped profile override uses `workspace-write` | Yes — child logs show `permission/preset: workspace-write` and `sandbox/mode: workspace-write` after activation | Choosing a stricter/custom preset, OS ACLs, additional writable roots |
| Shell execution | `allowShell: false` removes role shell tools; no-shell `team-tester-readonly` preset; operator gate can deny; protected shell git guard | Yes — implementer ran with shell disabled; real DSH rejected naming reserved PTC `run_code` in `restrict()` and this was fixed by denying only the role's own shell tools | Command allowlists, process sandbox backend behavior, host shell policy |
| Network egress | **Not enforced.** The plugin does not intercept or allowlist network calls. | No | OS firewall, network namespace/ACL policy, proxy, DSH/profile restrictions. Use `allowShell: false` / no-shell presets where network must be avoided. |
| Credentials / secrets | **Not isolated.** Members inherit the Host/profile environment and credentials available to DSH. The plugin does not mint short-lived task credentials or redact environment variables. | No | Dedicated OS account, DSH credential store scopes, environment allowlist, secret manager, short-lived credentials outside the plugin |
| Reviewer independence | Read-only tools, realpath/workdir guards, blind prompt, read-only audit, distinct reviewer children/presets/models in quorum | Yes — two reviewers ran under `team-reviewer`/`deepseek-v4-flash` and `team-reviewer-alt`/`deepseek-v4-pro` | Profile must actually route presets/routes to the intended models; preset ids alone are not proof of a different model |
| Human approval | `merge_change` approval via `userQuestions`; protected shell git/named tools require a human-approved merge authorization; default `requireMergeApproval: true`; optional service is resolved with `ctx.get('userQuestions')` | **Fail-closed path only**: headless has no interactive answerer, so the successful live run used `requireMergeApproval: false`; a second live run with `true` passed all evidence then failed closed with "no user-questions answerer accepted the request" (`TEAM_MERGE_APPROVAL_UNAVAILABLE`). Approval/denial success paths are host-stub tested | Interactive desktop/web Session where a human can answer the approval question. Do not use `requireMergeApproval: false` for unattended production. |
| Cache/artifacts | Root leases (`TEAM_STATE_LOCKED`), age-based retention, artifacts/exports under `stateDir` | Yes — root lease held/released, no leftover worktrees or locks after E2E; artifacts written and hashed | Filesystem permissions on `stateDir`; cache contains task outputs/artifacts/exports; treat it as user data |

## Recommended hardening profile

1. **Keep `requireMergeApproval: true`** for any real production workspace. The headless test
   profile explicitly set it to false only because there was no human answerer.
2. **Set `memberPermissionPreset`** to a workspace-write or stricter DSH permission preset.
   A dedicated custom preset (for example `sandbox: workspace-write`, `approval: never`) avoids
   approval prompts for in-workspace writes while still bounding the filesystem. Do not leave
   it empty on a danger-full-access root when member isolation is expected.
3. **Use `allowShell: false` or the no-shell `team-tester-readonly`** for tasks that do not
   need shell execution. On Windows, the live `workspace-write` shell sandbox failed with an
   ACL grant error (`SetNamedSecurityInfoW failed`) while spawning a shell from a worktree;
   file tools continued to work. No-shell implementers/tester + Lead `run_verification` is the
   verified working configuration.
4. **Reviewer model diversity**: set `reviewerPresets` and aligned `reviewerModels` in the
   profile (for example `team-reviewer`/`deepseek-official/deepseek-v4-flash` and
   `team-reviewer-alt`/`deepseek-official/deepseek-v4-pro`). Use `requiredReviewPasses` > 1 so
   the quorum requires distinct presets/routes. Confirm the provider routes are allowed by the
   subagent model selection setting.
5. **Network and credentials** must be configured outside this plugin: OS firewall / egress
   policy, no-shell presets, dedicated accounts, and scoped/short-lived credentials. The plugin
   records and exports metadata only (no task output into OTel spans; task output is in local
   artifacts), but OTel attributes include task IDs, tree hashes, and artifact paths.
6. **Keep the cache private** (`stateDir` default under `DSH_HOME/cache/...`). It contains
   task outputs, full artifacts, exports, and shadow repositories. Root leases prevent two
   live plugin instances from writing the same root; they are not a backup or encryption
   mechanism.
7. **Treat repository content and member output as untrusted data.** The reviewer prompt is
   blind to implementer summaries/notes, but prompt injection through files/code is still
   possible; keep human approval and external branch protection enabled.

## What the live headless run actually covered

- A real headless Team Lead Session (`--profile team-e2e`, DSH `0.3.0-rc.3`) dispatched an
  implementer in a shadow-repo worktree with `allowShell: false`; the worktree changes were
  integrated and artifact-hashed.
- `run_verification` ran a two-step matrix (`node --test` and `node --test test/calc.test.js`);
  both steps passed and the evidence gate accepted them.
- Two independent reviewers ran in order: `team-reviewer`/`deepseek-official/deepseek-v4-flash`
  and `team-reviewer-alt`/`deepseek-official/deepseek-v4-pro`. Both returned `pass`; the
  reviewer children's own logs show the corresponding models.
- `merge_change` succeeded only with both reviews present under `requiredReviewPasses: 2`,
  configured preset pool and model routes; it ran with `requireMergeApproval: false` because
  the headless profile has no human answerer.
- A second headless run with `requireMergeApproval: true` reached `merge_change` with complete
  evidence and failed closed with `Human merge approval could not be obtained: no user-questions
  answerer accepted the request. The merge was not authorized.`; this exposed and fixed a
  Cordis optional-service property-access error (`ctx.get('userQuestions')` is now used).
- The member child session logs show permission/sandbox events switching to `workspace-write`
  after activation (the plugin's `memberPermissionPreset`), whereas the root used
  `danger-full-access` for the Lead's verification.

The complete run result, token comparison, and limitations are recorded in
[EVALUATION.md](EVALUATION.md) and the package CHANGELOG.
