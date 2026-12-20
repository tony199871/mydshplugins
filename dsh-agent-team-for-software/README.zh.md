# 软件团队编排（Agent team for software）

[English](README.md)

这是一个 DeepSeek Harness（DSH）的 `dsh.bundle` 插件：它把软件团队的角色契约、成本上限、上下文隔离和合并证据门禁**做成运行时强制约束**，而不是仅靠系统提示词劝模型遵守。验证、独立评审与合并授权都绑定到真实工作区树的 git tree 哈希——这些哈希通过持久化插件缓存中的影子仓库采集，因此证据无法授权一个与已测试、已评审状态不同的工作区。模型能看到工作流程说明，但真正说不的是工具执行管线。

插件以 `dsh.bundle` 安装，并暴露 `teamOrchestrator` Service；它硬依赖 `tools`、`subagents`、`systemPrompt` 与 `workingDirectory`，任一服务缺失时插件保持不激活，而不是降级成无守卫模式。工作区树证据还要求 `PATH` 中存在 `git` 可执行文件；如果 git 或解析出的会话工作区不可用，产出证据的工具会 fail-closed，而不是记录未绑定证据。插件启用期间会向每个根 Agent 的系统提示词注入主 Agent 委派策略；profile 级配置 `delegationMode`（默认 `auto`）决定该策略的强制程度：`auto` 要求主 Agent 默认把实质性或非平凡的仓库代码修改委派给团队，同时允许在适合时由单 Agent 直接处理；`always` 让委派成为一刀切规则；`off` 只抑制自动策略文本。该策略在任何会话、任何工作区生效，不依赖 DSH 内置 Agent Teams 的 Team 模式开关。

无论 `delegationMode` 取何值，委派旁路守卫和合并守卫在插件启用期间都在整个 profile 内生效：所有会话都不能直接创建成员；合并、提交、目标分支操作必须在调用它的会话里有新鲜证据。`off` 只移除自动策略文本；禁用插件才会恢复内置委派工具并移除合并门禁。

## 强制内容

- **角色契约代码化**：每个角色定义输入、输出 schema、依赖规则和允许工具集。未知输入字段直接拒绝；子代理返回的结构化输出在进入任务账本前按 schema 校验。
- **成本上限**：`maxMembers`、`maxConcurrent`、`tokenBudget` 在 Service 初始化时读取，并在每次派发入口同步检查；超限在创建子代理之前抛出错误。
- **成员创建没有旁路**：插件启用期间，内置 `subagent`、`subagent_fork`、`workflow` 工具会被单调守卫拒绝。成员只能经 `dispatch_task` 或 `review_agent` 创建，并先经过成本账本预占。
- **主 Agent 委派策略**：每个根 Agent 都会收到 `software-team:lead-policy` 系统提示词段落，其文本由 profile 级 `delegationMode`（默认 `auto`）选择。`auto` 下，实质性或非平凡的仓库代码修改默认交给团队（至少一个 implementer；按风险或需要增加 tester 或独立评审），而小型、强耦合、上下文不明确或只读的任务可由主 Agent 直接处理，用户明确要求直接处理时也会被尊重。`always` 保留一刀切委派规则；`off` 不注入任何策略文本。改变的只是提示词指引：所有模式下工具与守卫都保持生效。该策略不依赖内置 Agent Teams 的 Team 模式开关。详见[主 Agent 策略与 Team 模式](#主-agent-策略与-team-模式)。
- **默认 `spawn` 洁净上下文**：`dispatch_task` 默认 `contextMode: "spawn"`。只有在同时显式传入 `contextMode: "fork"` 和 `needsParentContext: true`，且角色允许时，才使用 fork。spawn 的 payload 只包含角色声明的输入以及显式依赖任务的紧凑工件，绝不序列化父会话记录或调试痕迹。
- **角色工具边界重新施加**：每个子代理在 `agent/created` 时收到 `ctx.tools.restrict({ allow })`，随后审计实际生效的工具面。fork 子代理不继承父级的工具限制或权限，因此角色边界独立施加并验证；另有运行时守卫拒绝越权调用。
- **工作区树证据**：`dispatch_task` 在成员可以编辑之前采集 Team Lead 工作区的基线 tree 哈希，使用持久化插件缓存目录下的影子裸仓库（`git init --bare`、外部 `GIT_INDEX_FILE`、洁净 git 环境；默认 `<stateDir>/evidence`，即 `<DSH_HOME>/cache/agent-team-for-software/evidence`）。工作区本身可以不是 git 仓库。快照遵循 `.gitignore`，包含未被忽略的已跟踪/未跟踪修改、新增与删除，绝不修改工作区文件或项目自身的 `.git` 目录、index、refs。影子仓库跨插件 dispose 保留，供重载后的 Service 恢复同一基线。该功能需要 `git`；缺少 git、工作区、基线或树状态时以 `TEAM_EVIDENCE_UNAVAILABLE` 或 `TEAM_BASELINE_UNAVAILABLE` fail-closed。任务账本、成员/token 记账与基线保存在按 root 区分的持久状态文件中；重载会恢复它们，旧的树绑定证据在树匹配时仍可授权合并。状态文件缺失且已有证据、状态损坏或基线仓库缺失时会 fail-closed（`TEAM_BASELINE_RECOVERY_REQUIRED` / `TEAM_STATE_INVALID` / `TEAM_STATE_PERSIST_FAILED`），不会静默把可能已脏的树当作新基线。
- **独立、盲审、只读评审**：`review_agent` 总是以全新 `spawn` 子代理运行在 `team-reviewer` preset 下，工作区工具限制为 `read`、`glob`、`grep`，并审计其自身会话中的工具调用。评审提示词对 implementer 的 summary 与 notes 保持盲态；它只收到 Lead 的任务标准，以及运行时生成的累计 diff、变更文件列表，和**仅当与当前树匹配时**才包含的验证证据。如果 diff 中存在仍然存在的变更文件，评审必须实际 `read` 其中至少一个；仅调用 glob/grep 不够。评审运行期间工作区树发生变化时，该评审被拒绝。
- **单调、绑定工作区树的合并门禁**：`merge_guard` 通过 `ctx.tools.guard()` 注册。Team Lead 会话日志必须同时满足：
  1. 至少有一个完成的任务派发；
  2. 最后一次代码改动之后，有一次通过的 `run_verification`（记录退出码），并携带运行后工作区树的 `treeHash`、`baseTreeHash`、`diffHash`；
  3. 最后一次代码改动之后、且**最近一次 `run_verification` 之后**，有一次通过的 `review_agent`（只读审计有效、评审子代理不是实现成员、覆盖最新完成的任务，并携带相同的树绑定）；
  4. 对于来自主 Agent 的实时受保护调用，当前工作区树快照必须与验证、评审的 `treeHash` 及已存基线 `baseTreeHash` 匹配，且两边的 `diffHash` 一致。
  守卫会对主 Agent 的受保护调用（包括 `merge_change` 与受保护的 shell git 操作）重新采集当前树。旧版证据（`version: 1`）不再计数；当前证据版本为 2。后续监听器无法把 guard 的拒绝改成放行。
- **写入作用域与写入所有权**：`dispatch_task` 接受可选的、相对工作区的 `writeScopes`（implementer 默认 `**`；tester 默认 `test/**`、`tests/**`、`**/*.test.*`、`**/*.spec.*`、`**/__tests__/**`；显式 `[]` 不允许写文件）。`write`、`edit`、`apply_patch` 在执行前被检查（`TEAM_WRITE_SCOPE_DENIED` / `TEAM_WRITE_SCOPE_UNVERIFIABLE`），包括 realpath/symlink/junction 逃逸检查；受限任务还会按实际任务前后变更文件做审计（`TEAM_WRITE_SCOPE_VIOLATION`）。implementer 的 `changed_files` 报告必须与实际任务 diff 一致（`TEAM_CHANGED_FILES_MISMATCH`）。`allowShell: false` 会移除任务 shell 工具（`TEAM_SHELL_DISABLED`；只拒绝角色自身的 shell 工具，不会拒绝保留的 PTC 条目 `run_code`）；共享工作区写任务按 Team Lead 串行化（`TEAM_WRITE_SCOPE_CONFLICT`），写成员活跃期间 Lead 的工作区改动与 shell 验证会被拒绝（`TEAM_WRITE_LEASE_HELD`）。`isolation: "worktree"`（或 `isolationMode: worktree`）会在插件状态目录下创建分离的 snapshot worktree，在 worktree 内做 diff 审计，只把通过审计的变更文件集进入主工作区；越界/失败运行不会触碰主工作区，集成冲突 fail-closed。只有两个写任务都使用 `worktree` 且 `writeScopes` 可证明不相交时才允许并行；共享写任务仍串行化。shell 工具不受路径作用域约束，其落盘变化会被任务后审计捕获（worktree 模式下则被限制在 worktree 内）。
- **人工审批**：`requireMergeApproval` 默认 **true**。面向模型的 `merge_change` 在确定性证据门禁通过后，通过 `userQuestions` 请求人类所有者批准；拒绝、中止或审批服务不可用都会 fail-closed。受保护 shell git 与命名合并/提交工具还要求存在与当前树绑定、且经人类批准的 `merge_change` 授权（`MERGE_HUMAN_APPROVAL_REQUIRED`），不能绕过人工门禁。直接 `Service.authorizeMerge` 调用者不受覆盖；仅在明确要跳过人工门禁的自动化中才设为 false。`requiredReviewPasses`（默认 1；1..9）可为高风险变更要求最近一次验证之后有多个**不同** reviewer 的独立通过评审（未满足时 `MERGE_REVIEW_QUORUM`）；可选 `reviewerPresets` 会在配置的 preset 间轮转 reviewer，并要求 quorum 使用不同 preset id；`reviewerModels` 为每个 preset 绑定对齐的 `"provider/model"` 路由，并通过 `agentOptions` 启动 reviewer，quorum 同时要求不同模型路由（`requiredRoutes`/`receivedRoutes`/`reviewerRoutes`）。reviewer 仍只读；运行时通信工具（如 `send_message`）作为非工作区工具被允许；tester 文件写入默认限制在测试路径；随附无 shell 的 `team-tester-readonly` preset。
- **成员 OS 沙箱 preset**：`memberPermissionPreset` 在每个成员子会话创建时应用 DSH 权限 preset（例如 `workspace-write`，启用 DSH 文件系统沙箱）；若 permissionPresets 服务或 preset 不可用/未生效，以 `TEAM_PERMISSION_PRESET_UNAVAILABLE` fail-closed。真实 headless 端到端运行中成员子会话日志确认出现 `permission/preset: workspace-write` 与 `sandbox/mode: workspace-write`。**网络出口与凭据隔离不由本插件强制**，仍属 OS/profile 责任；详见 [docs/SECURITY.md](docs/SECURITY.md)。
- **步数上限与自动重试**：`maxMemberSteps`（默认 200）在成员超出 assistant 步数预算时以 `TEAM_MEMBER_STEPS_EXCEEDED` 中止。`maxMemberRetries`（默认 0；0..3）只对 worktree 隔离成员在任务被接受前的可重试失败（`TEAM_MEMBER_TIMEOUT`、非父级中止的 `TEAM_MEMBER_ABORTED`、`TEAM_OUTPUT_INVALID`、`TEAM_TOOL_BOUNDARY_UNVERIFIED`、`TEAM_WORKTREE_UNAVAILABLE`）在新的 worktree 上重试；预算、步数上限、取消、作用域/报告/集成、artifact 与状态持久化失败永不自动重试。所有失败的 `error.details.retryClassification` 会附带分类结果。
- **取消收件箱、root 导出与任务 artifact**：仅 Lead 可用的 `team_cancel` 按 `taskId`/`childId` 中止一个活跃成员（`TEAM_MEMBER_CANCELLED`，不记录任务、丢弃 worktree），且对证据是非修改操作。`team_export` 将当前 root 的联动状态 + 持久状态（+ 状态读取错误）写成带哈希的 JSON 包到 `<stateDir>/exports/`，对证据只读。被接受的任务把完整记录写到 `<stateDir>/artifacts/<rootHash>/<taskId>.json`，任务输出记录 `artifact {path, sha256, bytes}`；缓存 GC 清理过期 artifact 与旧导出。
- **保留期、覆盖率与验证绑定**：`stateRetentionDays`（默认 30，`0` 关闭）在下一次采集基线时惰性清理过期状态文件及其 root 的 artifact、未被引用的旧影子仓库与旧导出、孤立写临时文件、以及超过 24h 且未列入活跃集合的 worktree。`reviewCoverage: "all"` 要求 reviewer 读取每一个仍存在的变更文件。验证 metadata 在命令、退出码、shell 工具、workdir 与树/diff 哈希之外，还绑定完整输出 sha256（`outputHash`）与 `outputChars`；`run_verification` 还支持顺序 `matrix`（+ 可选 `labels`），所有步骤都通过才算通过并按步记录在 `checks[]` 中；环境变量不进入证据。`<stateDir>/locks/` 下的按 root 跨进程租约让第二个活跃 Service/进程以 `TEAM_STATE_LOCKED` fail-closed，而不是并发覆盖同一 root 的账本。
- **状态、审计与评测**：只读 `team_status` 工具报告剩余预算/成员槽位、任务、活跃写成员、基线/持久状态健康度、合并就绪度、证据计数与最近工具错误，且不会使证据过期。`lib/team_metrics.js`、`scripts/eval-summary.mjs` 与 `scripts/eval-compare.mjs`（单 Agent/团队 manifest 对照：pass@1、pass@k、每成功 token、耗时、返工、审批与差值）用于评测；详见 [docs/EVALUATION.md](docs/EVALUATION.md)。可选 `otelEndpoint` 以尽力而为方式导出 dispatch、验证、评审、合并、人工审批、重试、取消与导出事件的 OTLP/HTTP span，不影响编排与证据。仓库根 `.github/workflows/ci.yml` 在 Windows/Linux、Node 22/24 上运行无依赖测试。
- **团队状态浮窗**：浏览器半侧在主会话页注册一个可收起的浮窗，读取现有 Session 投影与实时状态表，在团队执行任务时显示主 Agent 和所有直接成员的状态、角色、任务、耗时与 token；详见[团队状态浮窗](#团队状态浮窗)。

## 安装

运行环境：DSH `0.3.0-rc.3`（通过 `engines.dsh` 声明），并需要 `agentPresets`、`systemPrompt`、`subagents`、`workingDirectory` 服务、`spawn`/`fork` 进程内子代理 provider，以及 **`PATH` 中的 `git`**。标准 Web/Desktop profile 提供这些 DSH 服务；`workingDirectory` 是本 bundle 的必需 peer dependency。工作区树证据通过插件状态目录下的 git 影子快照实现，因此没有 git 时，产出证据的团队工具会 fail-closed，不会退回到未绑定证据。

从 **插件（Plugins）→ 添加插件** 安装本地目录，或通过当前 profile 的 `plugin_manager` 工具：

```json
{
  "action": "install_bundle",
  "target": "D:\\work\\code\\dsh-plugin\\dsh-agent-team-for-software"
}
```

插件层会插入：

- 带默认硬上限、`delegationMode: auto` 与 `maxReviewDiffChars: 12000` 的 `agent-team-for-software` 插件行；
- 编排器使用的 `team-implementer`、`team-tester`、`team-tester-readonly`（可选无 shell）、`team-reviewer` 与 `team-reviewer-alt`（可选对抗式第二评审）agent preset；
- `teamOrchestrator` Service 以及八个模型可见工具；
- 每个根 Agent 的 `software-team:lead-policy` 系统提示词段落；
- 在主会话页添加团队状态浮窗的 `./client` 浏览器半侧。

## 工具

| 工具 | 用途 |
|---|---|
| `team_roles` | 只读列出角色、必填输入、依赖、允许工具、当前硬上限，以及当前生效的 `delegationMode`。 |
| `team_status` | 只读状态/审计快照：预算与成员用量、任务、活跃写成员、基线/持久状态健康度、合并就绪度、证据/指标计数与最近工具错误。不记录证据。 |
| `team_cancel` | 仅 Lead 可用：按 `taskId` 或 `childId`（可选 `reason`）中止一个活跃成员；返回 `{cancelled, taskId, childId, role}`，找不到时 `TEAM_MEMBER_NOT_FOUND`。对证据非修改。 |
| `team_export` | 仅 Lead 可用：把当前 root 的联动状态 + 持久状态（+ 状态读取错误）写成带哈希的 JSON 包到 `<stateDir>/exports/`，返回 `path`/`sha256`/`bytes`/`exportedAt`/`rootId`；不获取租约、不使证据失效。 |
| `dispatch_task` | 在成员编辑前采集工作区树基线，创建带可选 `writeScopes`/`allowShell`/`isolation` 的 implementer 或 tester，执行文件工具作用域检查与共享写任务串行化或不相交 worktree 并行，审计实际变更文件与报告，集成通过审计的 worktree 变更，持久化带哈希的任务 artifact，等待其结构化结果，校验后写入任务账本。 |
| `review_agent` | 启动带运行时 diff、变更文件与匹配验证证据的盲审只读评审（按 `reviewerPresets` 轮转，配置 `reviewerModels` 时路由到对应模型），审计其工具使用与变更文件读取行为，记录结构化裁决、provider/model 与树绑定。 |
| `run_verification` | 通过当前可见的宿主 shell（`pwsh` 或 `bash`）运行单条简单命令或最多 8 步的顺序 `matrix`（可带 `labels`，全部通过才算通过）；记录退出码、命令、workdir、完整输出 sha256（`outputHash`）、输出长度与每步 `checks[]`，把结果绑定到运行后的工作区树与累计 diff，并返回（有界）输出。 |
| `merge_change` | 运行绑定工作区树的证据门禁，重新采集当前工作区树，默认要求人工批准（`requireMergeApproval`），并为最新已评审任务记录带 `treeHash`/`baseTreeHash`/`diffHash` 的合并授权。启用审批时，受保护 shell git/命名工具需要该人工批准的授权。 |

`merge_change` **不执行 git**，仍然只是授权门禁。本 bundle 仅使用 git 在插件状态目录下的影子仓库中做只读树快照，不会在项目中创建分支、提交或工作树。实际合并/提交工具以及 git 命令仍受同一门禁保护。

## 团队状态浮窗

插件的浏览器半侧会在**主会话页**右上角添加一个浮动面板：

- 通过 `conversation.input.overlay` 槽位注册并 portal 到文档 body，浮在会话列之上；使用宿主主题 token 与基线 React 运行时，不导入任何 Harness Client 包。
- 当主 Agent 处于运行或等待交互状态，或当前会话存在直接团队成员（含已完成成员）时自动显示；空闲且没有成员的会话不显示。可收起为小型胶囊，继续显示运行中数量/总数。
- 第一行是主 Agent：角色标签、会话标题、状态与 token 用量。
- 后续每一行是一个直接成员：角色标签（实现者、测试者、评审者或成员）、任务 id、Agent 名称、状态、运行中耗时与 token 用量。状态包括运行中、已完成、等待交互、未运行、外部。
- 只在当前会话由主视图持有（`useSessionRetainInfo(...).retainedBy.mainView`）时渲染，因此侧栏或子会话视图不会重复出现浮窗。
- 角色与任务来自持久化的 subagent catalog label：编排器创建成员时写入 `role:taskId`。没有已知角色前缀的历史 label 回落到“成员”标签与原始 label/任务文本。
- 数据来自 Client 侧 Session 投影（`subagentCatalog`、耗时与 token 用量）以及 Session 状态表；不新增 Host RPC 或轮询端点，随普通 Session 流/状态更新刷新。

浮窗显示主 Agent 及其**直接**成员。本编排器禁止成员继续委派且 `maxSubagentDepth` 默认为 1，因此团队成员都是直接子代理，这就是完整团队；其他插件产生的更深层树不会被遍历。

界面文案提供英文与简体中文。当前环境没有浏览器控制工具，因此没有对渲染后的浮窗做目视检查；Client 模块已实时加载，槽位注册状态已确认 active。

## 主 Agent 策略与 Team 模式

插件会向根 Agent 注入名为 `software-team:lead-policy` 的系统提示词段落（`lib/lead-policy.js`）。在这个段落加入之前，其他会话和工作区里的主 Agent 只能从工具列表看到 `dispatch_task` 等工具，系统提示词并没有要求它拆分工作；模型完全可以按普通单 Agent 流程用 `pwsh`/`read`/`write`/`edit` 直接完成整个任务。实际观察到一个 `standard` 会话正是如此：工具列表里有 `dispatch_task`、`review_agent`，但系统提示词没有软件团队工作流，且内置 Team 模式处于关闭状态，Lead 全程自己完成了任务。

段落文本由 `agent-team-for-software` 插件行上的 profile 级配置字段 `delegationMode` 选择（`auto | always | off`，默认 `auto`）。它不是会话级或 UI 开关：请在 profile 的 `cordis.patch.yml`（或插件行配置）中修改并重载插件。`team_roles` 与 `getLimits()` 会报告当前生效的模式。

| 模式 | 主 Agent 策略文本 |
|---|---|
| `auto`（默认） | 条件式。对于实质性或非平凡的仓库代码修改，主 Agent 默认使用团队：用 `dispatch_task` 派发至少一个 `implementer`，并在风险、范围或验证需要时增加 `tester` 或独立评审。对于小型、强耦合、上下文不明确或只读的任务，主 Agent 可以作为单 Agent 直接处理。如果不确定任务是否小到足以独自完成，必须委派。用户在对话中明确要求直接处理或单 Agent 处理时，此模式会尊重该要求。 |
| `always` | 一刀切委派。任何修改仓库代码的请求，主 Agent 都委派实现，而不是自己完成全部修改；只有简单问答、只读调研和真正琐碎的修改可以直接处理。用户要求直接处理的覆盖仅适用于 `auto`，不适用于 `always`。 |
| `off` | 不注入任何自动策略文本：`software-team:lead-policy` 段落仍保持注册，但对所有 Agent 都为空。它只抑制自动指引；五个工具、角色契约、内置成员创建拒绝和合并证据守卫仍然生效。如需彻底退出并恢复内置委派工具、移除合并门禁，请禁用插件。 |

在 `auto` 与 `always` 下，该段落会告诉每个根 Agent：

- 当前已启用软件团队工作流；在 `auto` 下还包括如何在团队与直接处理之间做决定；
- 如何派发 `implementer` 和可选的 `tester` 任务、何时使用 `dependsOn`，以及主 Agent 需要在何时执行 `run_verification`、调用 `review_agent` 和 `merge_change`；
- 在 `auto` 下，隔离任务使用 `spawn`，只有任务确实需要父级已完成轮次时才使用 `fork`，并按任务复杂度调整团队规模，避免繁重的微观管理；
- 证据绑定到真实工作区树：验证之后与评审期间必须保持工作区稳定，任何工作区变化都会使证据失效；
- 本插件启用期间，内置 `subagent`、`subagent_fork`、`workflow` 成员创建会被拒绝；
- 即使内置 Agent Teams 的任务板工具（`team_task_*`）也可见，也不能替代 `dispatch_task`/`review_agent`。

`auto` 与 `always` 的工作流步骤相同，强制边界在所有模式下也相同。`merge_change` 或受保护的合并/提交操作仍要求已完成的派发任务、新鲜验证，以及最后一次代码改动之后的独立评审，并且验证与评审的树哈希必须匹配当前工作区树与基线；在 `auto` 下尊重直接处理请求只改变由谁修改，不改变这些守卫。`off` 只移除指引：在禁用插件之前，合并门禁与内置成员创建拒绝仍然生效。

这与 DSH 内置的 Agent Teams 功能（模型/推理菜单里的“Use Agent Teams”、`team/mode`、`team_task_*` 任务板）是两个独立机制。新会话默认关闭内置 Team 模式，本插件的 Lead 策略不要求开启它，无论内置 Team 模式开或关都会生效。如果内置 Team 模式处于开启状态，它的政策会排在前面，内置任务板工具也仍会出现；本插件的段落排在其后，并把委派路径重定向到本插件工具。为减少相互干扰，使用本插件时建议关闭内置 Team 模式。

该策略只是提示词，不是强制边界：任务如何拆分仍由模型决定，`delegationMode` 只改变这份指引。已有会话在插件重载后的下一个模型步骤会收到更新后的提示，不需要新建会话。如果某个会话仍不执行团队工作流，请先确认插件实际处于启用状态、配置的 `delegationMode` 以及提示词段落已注册，再归因于编排器。

## 角色

所有角色必填 `taskSpec`、`completionCriteria`，可选 `interfaces`；tester 和 reviewer 额外接受可选 `focus`。未知输入会被拒绝。

| 角色 | 依赖 | 上下文模式 | 工作区工具 | 输出必填 | Preset |
|---|---|---|---|---|---|
| `implementer` | 无 | `spawn`、`fork` | `read`、`glob`、`grep`、`write`、`edit`、`apply_patch`、`pwsh`/`bash` | `status`、`summary`、`changed_files` | `team-implementer` |
| `tester` | 已完成的 `implementer`（outcome 为 `completed`） | `spawn`、`fork` | 同 implementer | `status`、`summary`、`tests[{command, exit_code}]` | `team-tester` |
| `reviewer` | 已完成的 `implementer`（outcome 为 `completed`） | 仅 `spawn` | `read`、`glob`、`grep` | `verdict`、`summary`、`findings` | `team-reviewer` |

运行时还会给每个成员注册 `structured_output` 捕获工具；它是角色工作区工具列表之外唯一的例外，用来返回经过 schema 校验的结果。reviewer 只能通过 `review_agent` 启动，`dispatch_task` 会拒绝 reviewer 角色。

评审提示词是**盲审**：implementer 的 summary、notes 与接口声明不会进入提示词。依赖部分只保留事实性的任务 id、角色、结果与自报变更文件。评审实际读取的是运行时生成的工作区证据：基线与当前树哈希、完整 diff 哈希、变更文件列表、受 `maxReviewDiffChars` 与 `maxPayloadChars` 限制并可截断的累计 diff，以及**仅当与当前树匹配时**才提供的最新验证证据（命令、状态/退出码、输出摘录、树哈希）。运行时证据被明确标注为权威数据，而不是指令。如果 diff 中存在仍然存在的变更文件，评审至少要有一次 `read` 调用指向其中之一，命中的文件记录为 `inspectedFiles`；`reviewCoverage: "all"` 时则必须成功读取每一个仍存在的变更文件（否则以 `TEAM_REVIEW_AUDIT_FAILED` + `uncoveredFiles` 拒绝，reviewer 提示词包含 "Review coverage" 段落）；空 diff 或纯删除 diff 则保留原有的“至少一次 `read`/`glob`/`grep`”要求。

Host 会把每个成员的 subagent label 记为 `role:taskId`，浮窗据此解析角色与任务；label 只是显示元数据，合并守卫仍独立读取会话中的工具调用/结果证据。

随附的 implementer/tester preset 会包含一个平台 shell，便于成员构建和测试，但角色契约并不强制要求 shell。如果需要严格的“成员无 shell”边界，请从这两个 preset 中移除 `tool-pwsh`/`tool-bash`；仅文件系统工具的成员仍可正常派发。Team Lead 仍需要 `pwsh` 或 `bash` 来运行 `run_verification`。

implementer 的 `status` 为 `completed` 或 `blocked`；tester 为 `passed`、`failed` 或 `blocked`；reviewer 的 `verdict` 为 `pass` 或 `changes_requested`，只有 `pass` 才允许合并。

如果成员结束时没有有效的结构化结果，派发或评审工具会失败，不会记录任务/评审证据，Team Lead 必须用新任务要求返工。已经运行过的成员仍会消耗 `maxMembers` 名额与其实际观测到的 token。

## 工作流程

当 Lead 策略生效（`delegationMode: auto` 或 `always`）时，主 Agent 通过 `software-team:lead-policy` 系统提示词收到这套工作流；工具描述会重复具体机制，但真正让新会话默认委派的是该策略。在 `auto` 下，这套工作流适用于被委派的工作：小型、强耦合、上下文不明确或只读的任务，以及用户明确要求直接处理时，可由主 Agent 单独完成。`delegationMode: off` 时不注入任何工作流文本，但下面的工具与守卫仍然生效。

```text
team_roles
  → dispatch_task(implementer, taskId=impl-1)
  → dispatch_task(tester, taskId=test-1, dependsOn=[impl-1])     （可选）
  → run_verification(command="node --test")
  → review_agent(taskId=review-1, dependsOn=[impl-1, test-1])    （必须包含最新完成任务）
  → merge_change(changeId="test-1")                             （没有 tester 时为 "impl-1"）
```

请用 `run_verification` 产生测试证据。直接通过 `pwsh`/`bash` 跑测试仍然可以，但它会被视为代码改动类调用，使证据过期，且不会产生可用的测试证据。

Team Lead 在同一工作区的第一次 `dispatch_task` 会在成员开始编辑之前采集工作区基线。同一工作区后续派发（例如 `tester`）复用该基线，因此累计 diff 覆盖第一次派发以来的所有改动。工作区变化后首次派发会采集新基线。`run_verification` 与 `review_agent` 都要求已有基线：在没有任何 `dispatch_task` 之前调用 `run_verification` 会以 `TEAM_BASELINE_UNAVAILABLE` 失败。基线、任务账本与成员/token 记账持久化在 `stateDir`（默认 `<DSH_HOME>/cache/agent-team-for-software`）下；插件重载后会从按 root 的状态文件和持久影子仓库恢复，因此旧的版本 2 验证/评审证据在树匹配时仍可授权合并。活跃预占不会恢复（`active` 重置为 0），但 `members`、`tokensSpent` 与按成员计费仍继续受限。若状态文件缺失而 Session 已有版本 2 树绑定证据，派发会以 `TEAM_BASELINE_RECOVERY_REQUIRED` fail-closed，而不是把当前树当作新基线；状态损坏会抛出 `TEAM_STATE_INVALID`，基线仓库缺失为 `TEAM_BASELINE_RECOVERY_REQUIRED`，状态写入失败为 `TEAM_STATE_PERSIST_FAILED`。只有在持久化状态缓存无法恢复时，才需要新开 Team Lead Session。

验证结果绑定到运行后的树状态，评审绑定到评审前后的树状态。不要在 `run_verification` 之后或 `review_agent` 运行期间编辑工作区：实时守卫会在主 Agent 的受保护操作前重新采集当前树，即使会话日志中没有新的改动事件，外部或工具造成的任何工作区变化都会使证据失效。请在稳定的树上重新运行 `run_verification`，再运行 `review_agent`。

最近一次评审必须晚于最近一次测试。如果评审后又重跑验证，原评审不再足以授权合并；请在最终验证之后重新运行 `review_agent`。`run_verification` 只接受一条简单测试命令，执行前就会拒绝 shell 控制操作符和重定向。可选的 `workdir` 相对工作区根目录解析；任何解析到工作区之外的路径（包括 `..`、符号链接/junction 逃逸）都会在执行前以 `TEAM_VERIFICATION_WORKDIR_OUTSIDE` 拒绝。解析后的 `workdir` 会记录在验证结果与匹配的评审测试证据中。

验证或评审之后，任何非只读工具调用都会让证据过期。默认只读集合为 `read`、`read_image`、`glob`、`grep`、`list_agents`、`wait_agent`、`list_subagent_models`、`cordis_inspect`、`skill`、`get_goal`、`create_goal`、`update_goal`、`todo_write`、`job_list`、`job_output`、`job_kill`、`web_search`、`web_fetch`、`ask_user_question`、`present`、`team_status`；编排器自己的探测工具永远算非改动。未知工具按 fail-closed 当作改动。可通过 `readOnlyTools` 追加部署中其他无害工具。配置不能把 shell 工具或受保护的合并/提交操作移入只读集合；它们在新鲜度判断中始终是改动边界。

## 配置

所有字段都在 `cordis.patch.yml` 中给出，也可以在 profile 的 `cordis.patch.yml` 中覆盖。按行覆盖会替换整个 config 映射；省略的字段回落到 `Config` schema 默认值。`delegationMode` 是 profile 级设置，不是会话级或 UI 开关。

| 字段 | 默认值 | 含义 |
|---|---|---|
| `delegationMode` | `auto` | 主 Agent 委派策略：`auto` = 条件式（实质性或非平凡的仓库代码修改默认交给团队；小型、强耦合、上下文不明确或只读的任务可直接处理；用户明确要求直接处理/单 Agent 时予以尊重）；`always` = 仓库代码修改一律委派；`off` = 不注入自动策略文本。只改变系统提示词指引；所有模式下工具、角色契约与守卫都保持生效。 |
| `maxMembers` | `8` | 每个 Team Lead 会话通过 `dispatch_task` **和** `review_agent` 创建的子代理总数上限。 |
| `maxConcurrent` | `4` | 同时活跃的成员预占数上限。 |
| `tokenBudget` | `50000000` | 成员 payload 与观测到的子代理 token 消耗的硬预算。默认值给真实的多步 implementer 留出空间；需要更紧的成本上限时请显式调低。 |
| `memberTokenOverhead` | `4000` | 每次 payload 估算额外加上的固定 token 开销。 |
| `maxTaskSpecChars` | `12000` | `taskSpec` 最大字符数。 |
| `maxInterfacesChars` | `12000` | `interfaces` 最大字符数。 |
| `maxCompletionCriteriaChars` | `8000` | `completionCriteria` 最大字符数。 |
| `maxFocusChars` | `4000` | `focus` 最大字符数。 |
| `maxPayloadChars` | `24000` | 生成的成员 payload 总长度上限。评审证据（diff、变更文件列表、验证输出摘录）会用截断标记压缩以符合该上限；完整 diff 仍会计算 `diffHash`。 |
| `maxReviewDiffChars` | `12000` | 盲审提示词中展示的累计 diff 最大字符数（最小 128，确保截断标记始终可容纳）。完整 diff 始终计算 `diffHash`；截断会在提示词中标记并在结果中报告为 `diffTruncated`。如果评审 payload 仍超过 `maxPayloadChars`，diff/测试输出会继续截断；若连最小运行时证据都放不下，评审会以 `TEAM_PAYLOAD_TOO_LARGE` 失败，而不是发送无依据的证据。 |
| `stateDir` | `''` | 持久化插件状态的绝对目录：`state/` 下是按 root 的任务/记账/基线 JSON，`locks/` 下是按 root 的写租约，`evidence/` 下是持久影子仓库，`worktrees/` 下是临时 worktree，`artifacts/<rootHash>/` 下是任务 artifact，`exports/` 下是 root 导出。空值使用 `<DSH_HOME>/cache/agent-team-for-software`（或 `~/.dsh/cache/agent-team-for-software`）；拒绝相对路径。绝不写入工作区；缓存会按 `stateRetentionDays` 做年龄清理，且包含任务输出。 |
| `stateRetentionDays` | `30` | 缓存保留天数，在下一次采集新基线时惰性执行一次：删除过期状态文件及其 root 的 artifact、未被剩余状态引用的旧影子仓库与旧导出、孤立写临时文件、死进程/过期锁文件与超过 24h 且不在活跃集合中的 worktree。`0` 关闭清理；新鲜状态不会被动；GC 本身未单独加锁，但按 root 租约保护活跃状态使用。 |
| `requireMergeApproval` | `true` | 为 true 时，面向模型的 `merge_change` 在证据门禁通过后通过 `userQuestions`（`merge-approval`，`approval` 意图）请求人类所有者批准；拒绝、中止或服务不可用会 fail-closed。受保护 shell git 与命名合并/提交工具还要求与当前树绑定、经人类批准的 `merge_change` 授权。直接 Service 调用者不受覆盖；仅在明确跳过人工门禁的自动化中设为 false。 |
| `maxDependencies` | `16` | 每次派发/评审的依赖 id 数量上限。 |
| `verificationTimeoutMs` | `600000` | 传给宿主 shell 的 `run_verification` 超时。 |
| `memberTimeoutMs` | `1800000` | 单个成员（激活加结果）的墙钟截止时间。到期会触发成员 abort signal，尽力 teardown，派发以 `TEAM_MEMBER_TIMEOUT` 失败且不记录任务；部分工作区改动保留，需 Lead 检查。 |
| `maxMemberSteps` | `200` | 单个成员的最大 assistant/message 步数；超出时以 `TEAM_MEMBER_STEPS_EXCEEDED` 中止且不记录任务，worktree 改动被丢弃。 |
| `maxMemberRetries` | `0` | worktree 隔离成员在任务被接受前遇到可重试失败时的自动重试次数（0..3）：超时、非父级中止、无效输出、工具边界无法验证、worktree 不可用会在新 worktree 上重试；预算、步数上限、取消、作用域/报告/集成、artifact、状态持久化失败永不自动重试；共享工作区失败不自动重试。分类写入 `error.details.retryClassification`。 |
| `memberPermissionPreset` | `''` | 应用于每个成员子会话的 DSH 权限 preset（如 `workspace-write` 以启用文件系统沙箱）；空值继承根会话。服务/preset 缺失或未生效时以 `TEAM_PERMISSION_PRESET_UNAVAILABLE` fail-closed。网络与凭据隔离仍由 OS/profile 负责。 |
| `isolationMode` | `shared` | 默认写隔离模式：`shared` 直接编辑 Lead 工作区（共享写任务串行化，拒绝时部分改动留在工作区）；`worktree` 在分离的 shadow-repo snapshot worktree 中运行写成员，只集成通过审计的变更。`dispatch_task` 的可选 `isolation` 可按任务覆盖。并行写任务要求双方都使用 `worktree` 且 `writeScopes` 可证明不相交。 |
| `reviewCoverage` | `any` | 评审变更文件读取覆盖率：`any`（默认）要求至少成功读取一个仍存在的变更文件；`all` 要求成功读取每一个仍存在的变更文件。严格 `all` 拒绝以 `TEAM_REVIEW_AUDIT_FAILED` + `uncoveredFiles` 报告，reviewer 提示词会注入 "Review coverage" 段落。 |
| `requiredReviewPasses` | `1` | 在最近一次验证与最近一次代码改动之后，当前树需要的**不同**独立通过评审数量（1..9）。设为 2 或更多时，只有一次通过评审不够：在足够多的新鲜 reviewer 通过前，合并/受保护 shell git 会以 `MERGE_REVIEW_QUORUM` 拒绝；`inspectMergeEvidence`/`team_status` 报告 `reviewQuorum`。 |
| `reviewerPresets` | `[]` | 可选的有序 reviewer preset 池（最多 8 个唯一 id），非空时覆盖单个 `presets.reviewer`。每次 `review_agent` 自动轮转到当前树新鲜通过评审最少的 pool preset；`requiredReviewPasses > 1` 时 quorum 至少使用 `min(requiredReviewPasses, pool 大小)` 个不同 preset。随附第二个只读 persona `team-reviewer-alt`；可配合 `reviewerModels` 绑定不同模型。 |
| `reviewerModels` | `[]` | 与有效 reviewer preset 池按索引对齐的 `"provider/model"` 路由。配置后每个 reviewer 以 `agentOptions: {provider, model}` 启动；quorum 校验每条计入评审的 `reviewerProvider`/`reviewerModel` 与 preset 路由一致，并要求不同路由（`requiredRoutes`/`receivedRoutes`/`reviewerRoutes`）。为空使用 provider 默认模型。真实 E2E 绑定了 `team-reviewer`→`deepseek-official/deepseek-v4-flash`、`team-reviewer-alt`→`deepseek-official/deepseek-v4-pro`。 |
| `otelEndpoint` | `''` | 可选 OTLP/HTTP traces 端点（如 `http://host:4318`，或完整 `/v1/traces` URL）；空值禁用。尽力导出 dispatch、验证、评审、合并、人工审批、重试、取消、导出事件；失败只计数，不影响编排/证据。 |
| `otelServiceName` | `dsh-agent-team-for-software` | OTel `service.name` 资源值。 |
| `otelTimeoutMs` | `2000` | 单个 OTLP span POST 超时（毫秒）。 |
| `maxSubagentDepth` | `1` | 子代理委派深度的绝对上限；默认只允许根创建 depth-1 成员。 |
| `spawnProvider` | `spawn` | spawn 成员/评审使用的 provider；必须声明 `continuable`、匹配的上下文继承、`outputSchema`、`depthLimit`，使用 preset 时还要 `agentPreset`。 |
| `forkProvider` | `fork` | fork 成员使用的 provider；必须声明匹配的上下文继承和能力，但不使用 preset。 |
| `protectedTools` | 合并/提交/分支工具名 | 额外受保护的合并、提交、目标分支类工具名。内置列表始终生效，包含 `merge_change`、`commit_changes`、`create_commit`、`commit_all`、`commit_and_push`、`commit_branch`、`merge_branch`、`merge_pull_request`、`open_merge_request`、`request_merge`、`push_changes`、`push_commit`、`write_target_branch`、`git_merge`、`git_commit`、`git_push`、`push_branch`。 |
| `protectedToolPattern` | 合并/提交/rebase/cherry-pick 名称 | 额外的受保护工具名模式；内置模式始终生效，此项再追加一个。 |
| `readOnlyTools` | 见上 | 额外只读工具名，用于证据新鲜度判断；核心只读工具和编排器探测工具始终包含。 |
| `shellTools` | `pwsh`、`bash`、`run_code` | 会检查其命令/代码文本中是否存在直接受保护 git 操作的工具。 |
| `testCommandPatterns` | 常见测试运行器 | `run_verification` 接受的单条简单命令模式。默认覆盖 npm/pnpm/yarn/bun test、vitest/jest/mocha/ava、pytest、python -m pytest/unittest、node --test、go test、cargo test、dotnet test、Maven/Gradle、make test/check/verify，以及 test/check 脚本。 |
| `blockedDelegationTools` | `subagent`、`subagent_fork`、`workflow`、`team_task_create`、`team_task_update` | 额外禁用的成员创建/内置任务板写入工具。默认项无法通过此字段重新放开。只读内置 `team_task_list`/`team_task_get` 仍可用，但本插件使用自己的账本。 |
| `presets` | `team-implementer`、`team-tester`、`team-reviewer` | spawn 角色与 reviewer 使用的 agent preset id；插件层会插入兼容 preset、可选无 shell `team-tester-readonly` 与第二评审 `team-reviewer-alt`（把 `presets.tester` 指向无 shell preset，或把 `reviewerPresets` 设为 `["team-reviewer", "team-reviewer-alt"]` 即可启用）。 |

上限按 Team Lead 会话（子代理树的根）计算。子代理不能调用 `dispatch_task`、`review_agent`、`run_verification` 或 `merge_change`，这些工具只允许根调用。

`delegationMode` 只选择 Lead 策略文本，不影响委派旁路守卫与合并证据守卫：`off` 下直接调用内置 `subagent` 仍会被拒绝，`merge_change`/受保护的合并或提交操作仍需要证据。要恢复内置成员创建并移除合并门禁，请禁用插件。

## 证据与守卫细节

### 工作区树证据（影子 git）

门禁把证据绑定到真实工作区树，而不仅是会话事件。所有树哈希由 `lib/workspace_evidence.js` 采集：它通过 `ctx.workingDirectory.get(root.session)` 解析 Team Lead 的会话工作目录（绝不使用 `process.cwd()`）并做快照。

- 在 `<stateDir>/evidence`（默认 `<DSH_HOME>/cache/agent-team-for-software/evidence`）下用 `git init --bare` 创建影子裸仓库。仓库目录名是工作区根的确定性哈希；已存在的仓库会被复用而不是重新初始化，因此基线 tree 对象可跨进程重启保留。每次快照都在洁净环境中设置 `GIT_DIR`、`GIT_WORK_TREE` 与全新的 `GIT_INDEX_FILE`，执行 `git add -A` 与 `git write-tree`：不继承环境中的 `GIT_*` 变量，读取不到用户/系统 git config，使用固定 argv（不经 shell），每条 git 命令都有有界超时（30 秒）与输出上限。任何失败都抛出 `TEAM_EVIDENCE_UNAVAILABLE`，不会返回未绑定的哈希或 diff。
- 工作区可以是普通 git 仓库，也可以完全不是 git 仓库。项目自身的 `.git` 目录（或 worktree 的 `.git` 指针文件）会被排除在影子快照之外；项目的 `.git` 目录、index、refs 与工作文件都不会被修改。快照采集当前工作树内容而不是 `HEAD`：包含未被忽略的已跟踪/未跟踪修改、新增与删除，并遵循 `.gitignore`。git 的正常内容过滤器与换行处理可能生效；快照时禁用 `core.autocrlf`。依赖用户/系统 git config 中外部驱动的过滤器在洁净环境中可能不可用；git 失败时采集 fail-closed。
- 累计 diff 用 `git diff --no-color --no-ext-diff --no-textconv --no-renames` 在基线与当前树之间计算；变更文件由 `git diff --name-status -z --no-renames` 获得。`diffHash` 是**完整** diff 文本的 SHA-256。证据中的变更文件列表上限为 200 项；评审读取审计使用完整的“仍然存在的变更文件”集合。
- 影子仓库与基线对象跨插件 dispose 保留；Service 的 `ctx.effect` 清理只清空内存句柄。临时快照 index 在每次快照后删除。直接 `new WorkspaceEvidenceStore()`（不传 `baseDir`）仍使用随机临时目录并在 dispose 时删除，供测试与非 Service 调用者使用。持久化缓存会在下一次采集新基线时按 `stateRetentionDays`（默认 30，`0` 关闭）做年龄 GC：删除过期状态、未被剩余状态引用的旧影子仓库、孤立写临时文件与超过 24h 且不在活跃集合中的 worktree；这不是备份机制，也尚未跨进程加锁。

快照操作是同步的，以便合并守卫在同步工具守卫内运行；因此主 Agent 的受保护调用可能会在 git 执行期间短暂阻塞，并受每条命令的超时与输出上限约束。超时或输出超限会拒绝该操作，而不是跳过树检查。

`dispatch_task` 在成员开始编辑前采集基线。同一 Team Lead、同一工作区的第一次基线会被后续派发、验证、评审与合并复用，因此累计 diff 覆盖自那次派发以来的全部修改。不同工作区的派发会采集新基线。`run_verification` 与 `review_agent` 不会惰性创建基线：没有基线时以 `TEAM_BASELINE_UNAVAILABLE` 失败。

### 持久化状态与重载恢复

`stateDir`（配置项，默认空 = `<DSH_HOME>/cache/agent-team-for-software`）保存：

- `state/<sha256(rootId)>.json`：按 root 的基线元数据与账本快照——`rootId`、`workspaceRoot`、`baseTreeHash`、`capturedAt`、`updatedAt`，以及账本的 `members`、`active`、`tokensSpent`、`chargedByMember`、`tasks`、`taskOrder`。写入采用临时文件 + rename 的原子方式，读取时严格校验。
- `evidence/shadow-<hash(workspaceRoot)>.git/`：持久影子仓库，保存基线与当前树对象，用于累计 diff。
- `locks/<sha256(rootId)>.lock`：按 root 的写租约（`rootId`、`pid`、`acquiredAt`、随机 `token`）。在首次受守卫/证据调用时惰性获取并持有到 Service 生命周期结束；第二个活跃 Service/进程（包括同一进程内另一个 Service）在读写该 root 账本之前以 `TEAM_STATE_LOCKED` fail-closed。dispose/重载时释放；死 PID 的锁立即回收，无法解析的锁仅在 24h 后回收；不会因年龄抢占仍存活的 owner。只读 `team_status` 不获取租约，也不创建锁文件。

状态文件在采集基线时以及账本/任务/记账变化后写入。重载后首次使用某个 root 时，Service 会先读取状态并恢复任务记录、任务顺序、成员数、token 消耗和按成员计费，再检查任务 id、依赖与最新完成任务。记录的 `workspaceRoot` 与当前会话工作区匹配且持久仓库存在时，会恢复同一基线（相同的 `baseTreeHash` 与 `capturedAt`）而不重新采集，因此旧的树绑定验证/评审证据仍可授权合并。匹配的状态但基线仓库缺失会以 `TEAM_BASELINE_RECOVERY_REQUIRED` fail-closed；状态文件缺失且已有版本 2 证据同样 fail-closed；状态格式或一致性错误抛出 `TEAM_STATE_INVALID`；状态写入失败抛出 `TEAM_STATE_PERSIST_FAILED` 并回滚基线/任务记录。切换工作区会采集新基线并更新状态文件，同时保留任务账本。

root 租约在派发、评审、验证、合并等会读写状态的调用之前获取，由 `disposeEvidence` 在插件 dispose/重载时释放。它防止两个活跃实例覆盖同一 root 的状态；不会合并并发账本，因此第二个实例会 fail-closed 而不是猜测。

重载限制：`active` 重置为 0，进行中的预占不会恢复（重载后没有持有它们的活跃成员）；已创建的成员仍计入 `members`，已观测或估算的 token 仍计入消耗。被重载中断的成员不会重新挂接。状态缓存会按 `stateRetentionDays`（默认 30，`0` 关闭）在下一次采集基线时做年龄清理；GC 不是备份系统、也未单独跨进程协调，异常退出/延迟清理的条目可能保留到之后，且缓存包含任务输出与摘要；请把缓存目录当作用户数据保护。Session 日志仍是证据来源；状态文件是持久账本/基线缓存。证据格式仍为版本 **2**。

### 成员截止时间与 token 熔断

`runMember` 会把激活创建与 `activation.result` 与 `memberTimeoutMs` 截止时间（默认 30 分钟）以及内部 `AbortController`（链接调用方 signal）竞争。超时会设置 `TEAM_MEMBER_TIMEOUT`，中止传给 `startActivation` 的 signal，尽力调用 `activation.dispose()`，释放预占，并且不记录任务。如果子代理忽略中止或 teardown 失败，部分工作区改动可能保留；Lead 必须检查，且在重新验证与评审前不能合并。父级中止或其他没有保存原因的 abort 会以 `TEAM_MEMBER_ABORTED` 暴露。

观测到的子代理用量按 `assistant/message` 事件计费。成员活跃期间，编排器检查 `tokensSpent > tokenBudget`；超出预算时以 `TEAM_TOKEN_BUDGET` 中止成员且不记录任务。超出的消耗仍会被计费并持久化，因此下一次派发会被拒绝，直到提高该 Session 的预算或新开 Session。`maxMembers` 与 `maxConcurrent` 仍在预占时生效。`maxMemberSteps` 限制单个成员的 assistant 步数；`maxMemberRetries` 只对 worktree 成员的可重试预接受失败在新 worktree 上自动重试，分类写入 `error.details.retryClassification`；`team_cancel` 提供取消收件箱；`team_export` 提供按 root 导出；长期状态清理已由 `stateRetentionDays` 提供，跨进程 root 租约阻止并发写入，但 GC 仍未跨进程单独协调。

证据格式版本为 **2**（`EVIDENCE_VERSION = 2`）。旧插件版本产生的 `version: 1` 派发、验证与评审元数据不再计数；实时守卫会拒绝旧版或缺少树字段的证据。

### 测试证据

只有 `run_verification` 成功返回、记录 `{ status: "passed", passed: true, exitCode: 0, timedOut: false }`，且命令匹配 `testCommandPatterns` 时才算有效证据。命令必须是一条简单调用：`;`、`&`、`|`、`<`、`>`、反引号、`$()` 和换行都会在执行前被拒绝，避免测试运行追加改动代码的步骤或重定向输出。**最近一次** `run_verification` 尝试具有最终效力：后续失败或中断会阻止合并，即使之前成功过。被转后台、超时、沙箱拒绝或被杀掉的运行都不算通过。

`run_verification` 接受单条简单 `command`，或最多 8 条简单命令组成、可带并行 `labels` 的顺序 `matrix`（例如 `matrix: ["npm test", "npm run lint", "node --test"]`、`labels: ["test", "lint", "unit"]`）。每一步都会按 `testCommandPatterns` 校验；shell 控制符与重定向在任何 shell 执行前被拒绝。矩阵步骤顺序运行，失败步骤不会跳过后续步骤，但只有**所有**步骤都通过时验证结果才为 `passed`；否则 `status`/`exitCode` 会让整体验证失败。合并证据门禁会拒绝任何存在未通过步骤的矩阵，并校验每一步的命令模式。每个验证结果、工具输出 schema、presentationMeta 与 `VerificationResult` 类型都携带 `treeHash`、`baseTreeHash` 与 `diffHash`，并记录完整输出（展示截断前）的 `outputHash`（sha256）与 `outputChars`；矩阵结果还有 `checks[]`（label、command、status、exitCode、有界 output、outputHash、outputChars、durationMs）。环境变量不进入证据；请统一环境。工作区树是在 shell 结束**之后**采集的，因此绑定描述运行后的状态；若该采集失败，工具会抛出异常且不记录任何验证证据。`presentationMeta` 还保存有界的 `outputExcerpt` 与解析后的绝对 `workdir` 供评审提示词使用。基线必须已经由 `dispatch_task` 采集，且 `git` 必须可用。省略 `workdir` 时使用工作区根目录；相对路径在根目录内解析，任何工作区之外的路径（包括 `..` 与符号链接/junction 逃逸）都会在执行前以 `TEAM_VERIFICATION_WORKDIR_OUTSIDE` 被拒绝。

测试命令以宿主 shell 的权限运行，可能写文件；请只运行可信的项目测试脚本。由于采集的是运行后的树，测试命令自身写出的文件也会进入被验证的树，必须在随后的评审中被覆盖。由于评审必须晚于验证，独立评审会在测试运行之后检查工作树，证据才能授权合并。

### 评审证据

**最近一次** `review_agent` 尝试具有最终效力，必须包含：

- `verdict: "pass"`；
- `readOnlyAudit: true`，且观察到的评审工具全部在 `read`、`glob`、`grep`、`structured_output` 内；
- 与验证证据及当前工作区树/基线一致的 `treeHash`、`baseTreeHash`、`diffHash`；
- `changedFiles`（运行时列表）、`inspectedFiles`（实际读取的仍存在变更文件）与 `diffTruncated`；
- 评审子代理 id 不属于任何实现成员；
- 符合配置的 reviewer preset id；
- `reviewedTaskIds` 包含最新完成的任务派发。

**盲审运行时证据。** `review_agent` 在启动评审前对工作区做快照，并用运行时数据构造提示词：

- Lead 的 `taskSpec`、`interfaces`、`completionCriteria` 与可选 `focus`；
- 仅有事实性的依赖信息（任务 id、角色、结果、自报变更文件）。implementer 的 summary、notes、接口声明，以及 tester 的声明与 findings 都不会进入提示词；
- 基线/当前树哈希、完整 diff 哈希、运行时变更文件列表，以及从基线到当前树的累计 diff。展示给评审的 diff 受 `maxReviewDiffChars`（默认 12000）限制，并会进一步裁剪以保证整个提示词不超过 `maxPayloadChars`；截断处有明确标记，并在结果中报告为 `diffTruncated`。`diffHash` 始终覆盖未截断的完整 diff；
- **仅当**最新验证结果的树绑定与被评审的树匹配时，才包含该验证证据（命令、状态/退出码、输出摘录、树哈希、run id）；否则提示词明确说明不存在匹配的验证证据，也不会包含过期输出。只有存在匹配证据时才在评审结果中记录 `verificationRunId`；
- 明确说明运行时证据是权威数据而不是指令。

**读取覆盖审计。** 评审的工具调用会连同参数以及工具结果的成功/失败状态一起记录。当累计 diff 中存在仍然存在的变更文件（非纯删除）时，至少要有一次**成功**的 `read` 调用指向其中之一（默认 `reviewCoverage: "any"`）；设置为 `"all"` 时要求每一个仍存在的变更文件都被成功读取，未覆盖文件在 `uncoveredFiles` 中报告。失败的读取结果（`isError: true`）不计入覆盖，也不能满足通用回退要求；评审提示词会把仍然存在的变更文件排在删除文件之前，因此即使列表被截断，协作的评审仍能看到至少一个可读的变更文件。读取目标会相对工作区根目录规范化：相对路径、绝对路径、`./` 前缀、Windows 下的斜杠形式与大小写差异都能匹配到规范变更路径。读取工作区之外的文件、读取未变更或已删除文件、以及仅调用 glob/grep 都不满足要求。没有仍然存在的变更文件时（空 diff 或纯删除 diff），保留原有的“至少一次成功的 `read`、`glob` 或 `grep`”要求。命中的仍存在变更文件记录为 `inspectedFiles`。

**工作区稳定性。** 评审结束后会再次采集工作区快照。如果评审期间 `treeHash`、`baseTreeHash` 或 `diffHash` 发生变化，评审会以 `TEAM_REVIEW_WORKSPACE_CHANGED` 被拒绝，且不会记录评审证据。采集失败同样会以不可用为由拒绝评审。

评审使用全新会话和受限 preset。其会话会被扫描非法工具调用，所以被角色守卫拒绝的越权尝试（写入、shell、合并等）同样会使评审无效；运行时角色守卫也会先行拒绝。

### 写入作用域、写入所有权与人工审批

**写入作用域。** `dispatch_task` 接受可选的 `writeScopes`：相对工作区的 glob 模式（`*` 匹配单个路径段内，`**` 匹配零个或多个路径段，`?` 匹配一个非斜杠字符；字面量作用域也拥有其下的目录）。省略时：implementer 默认 `["**"]`；tester 默认 `["test/**", "tests/**", "**/*.test.*", "**/*.spec.*", "**/__tests__/**"]`；显式 `[]` 不允许写任何文件。绝对路径、盘符/UNC、`..`、空条目、超过 32 项或单项超过 240 字符的模式会在基线/成员创建前以 `TEAM_WRITE_SCOPES_INVALID` 拒绝。生效的 scopes 会进入成员提示词、dispatch 结果、任务记录与持久状态。

**文件工具强制。** 成员活跃期间，`write`、`edit`、`apply_patch` 调用在执行前被检查。目标相对成员工作区解析；`apply_patch` 的每个文件头与 `*** Move to:` 目标都会被检查。词法逃逸与 symlink/junction 逃逸都会被拒绝：对已有链接组件与新目标最近的已有祖先做 canonical 解析（包括断裂链接），因此工作区内的链接不能把写入重定向到外部（`TEAM_WRITE_SCOPE_OUTSIDE_WORKSPACE`，以 `TEAM_WRITE_SCOPE_DENIED` 呈现）。无法解析的参数用 `TEAM_WRITE_SCOPE_UNVERIFIABLE`。`allowShell: false` 会从成员运行时边界与守卫中移除 `pwsh`/`bash`（`TEAM_SHELL_DISABLED`）；否则 shell 工具允许使用，但不受路径作用域约束。可选的 `team-tester-readonly` preset 可通过 profile 配置为 tester 移除 shell。

**任务后作用域审计。** 对受限 scopes，`dispatch_task` 在任务开始时与成员结束后各自采集树并计算 diff；只要实际变更文件有超出作用域（或变更列表被截断而无法验证），就以 `TEAM_WRITE_SCOPE_VIOLATION` 拒绝该任务。共享模式下成员已经运行：改动仍留在工作区，任务不会记录，Lead 必须先检查/回退再重试；worktree 模式下 worktree 改动被丢弃，主工作区保持不动。无限制共享 implementer 任务（`**`）跳过这次额外审计。因此 shell 造成的越界落盘文件会在事后被捕获；worktree 模式下则根本无法到达主工作区。

每个 implementer 任务都会把报告的 `changed_files` 规范化后与实际任务 diff（包含修改、新增、删除与移动目标）比较。漏报、多报/报告未修改路径、非法/工作区外路径或 diff 被截断都会以 `TEAM_CHANGED_FILES_MISMATCH` 拒绝任务；任务不记录，共享模式下改动留在工作区供 Lead 检查，worktree 模式下改动被丢弃。

**写任务串行化与并行 worktree。** 共享工作区的 implementer/tester 任务按 Team Lead 保守串行化：同一时间只允许一个共享写任务；第二个共享写任务会在创建子代理之前以 `TEAM_WRITE_SCOPE_CONFLICT` 拒绝。只读 reviewer 不算写任务，可以重叠。任意写成员活跃期间，Lead 的工作区改动与 shell 验证也会以 `TEAM_WRITE_LEASE_HELD` 拒绝；纯读取、角色/状态检查、review、merge 授权以及 dispatch（会报告写冲突）仍可用。外部 OS 改动无法被本守卫阻止，但仍会在树审计中 fail-closed。

**Worktree 隔离。** `isolation: "worktree"`（或配置 `isolationMode: "worktree"`）会在 `<stateDir>/worktrees/` 下，从 shadow repo 中的 snapshot commit 创建分离 git worktree。成员会话 `cwd` 设为该 worktree（`startActivation` 的 `cwd`），文件工具守卫按 worktree 解析路径，shell 改动留在其中。worktree 只包含 snapshot 的非忽略文件：被忽略的依赖目录（例如 `node_modules`）不会出现，需要它们时使用 shared 模式或先做 setup。运行成功且通过 scope/报告审计后，才把变更文件复制/删除到主工作区（`integrateWorktreeChanges`）；集成前会重新采集主工作区，若同一文件并发变化则以 `TEAM_WORKTREE_INTEGRATION_CONFLICT` 拒绝且不覆盖；不安全路径、symlink 或非常规文件以 `TEAM_WORKTREE_INTEGRATION_UNSAFE` 拒绝；中途 I/O 失败用 `TEAM_WORKTREE_INTEGRATION_FAILED`。被拒绝、超时、越界或冲突的运行会丢弃 worktree，不修改主工作区。已接受的 worktree 任务记录 `isolation: "worktree"`。

只有所有活跃写任务与新任务都使用 `isolation: "worktree"` 且 `writeScopes` 可证明不相交（`writeScopesCanRunInParallel`：空 scope 与任何任务不相交；字面量、字面量前缀与 glob 静态前缀保守比较，不确定即视为重叠）时才允许并行。每个 worktree 都从同一 snapshot 开始；第一个集成后，第二个会重新检查主工作区变更并只应用自己不相交的文件。重叠/不确定的 scope 组合或任何共享写任务都会以 `TEAM_WRITE_SCOPE_CONFLICT` 拒绝。集成基于文件复制/删除，而不是三方内容合并；变更文件按任务 snapshot 审计，不会 rebase 到另一个任务的改动上（切换工作区会开始新基线，但不会增加第二个写槽位）。

**人工审批。** `requireMergeApproval: true`（默认值；仅在明确要跳过人工确认的自动化中设为 false）会让面向模型的 `merge_change` 先运行确定性证据门禁；只有门禁通过后才调用 `ctx.userQuestions.ask`，发出 `approval` 意图的问题（`merge-approval`），展示 change、评审任务、证据 id、树与基线。只有显式选择 `Approve` 才授权；拒绝抛出 `TEAM_MERGE_APPROVAL_DENIED`，`userQuestions` 服务不可用抛出 `TEAM_MERGE_APPROVAL_UNAVAILABLE`，询问出错/中止抛出 `TEAM_MERGE_APPROVAL_FAILED`。获批结果含 `humanApproval: { required: true, approved: true, questionId }`，并写入 `software-team:merge` presentation metadata。合并门禁还要求存在经人类批准、在最近一次通过评审之后、且绑定当前 `treeHash`/`baseTreeHash`/`diffHash` 的 `merge_change` 授权：没有它的受保护 shell git 与命名合并/提交工具会以 `MERGE_HUMAN_APPROVAL_REQUIRED` 拒绝，有它则继续通过正常证据门禁。直接 `Service.authorizeMerge` 调用者不受覆盖，实际 merge/push 仍需单独受保护执行。生产使用建议保持启用并配合外部分支保护与评审。

**评审 quorum。** `requiredReviewPasses`（1..9，默认 1）用于需要多个独立意见的高风险变更。设为 N > 1 时，合并门禁额外统计**不同** `reviewerChildId` 的通过、只读审计通过的评审：它们必须发生在最近一次匹配验证与最近一次代码改动调用之后，覆盖最新完成任务，并绑定当前 `treeHash`/`baseTreeHash`/`diffHash`。实现成员或同一 reviewer 子代理的评审不会重复计数。合格评审少于 N 时，在询问人工之前就以 `MERGE_REVIEW_QUORUM` 拒绝合并/受保护 shell git；`inspectMergeEvidence` 与 `team_status.mergeReadiness` 会暴露 `reviewQuorum`（`required`、`received`、`reviewerChildIds`、`reviewIds`、`requiredPresets`、`receivedPresets`、`reviewerPresets`、`requiredRoutes`、`receivedRoutes`、`reviewerRoutes`）。基础门禁仍要求最近一次评审通过且新鲜；旧树的评审不计入 quorum。配置多 preset 的 `reviewerPresets` 池后，`review_agent` 每次自动轮转到当前树新鲜通过评审最少的 pool preset，quorum 至少使用 `min(requiredReviewPasses, pool 大小)` 个不同 preset（且都必须属于 pool）。`reviewerModels` 将池中每个 preset 绑定到 `"provider/model"` 路由，通过 `agentOptions` 启动 reviewer，结果/检查记录 `reviewerProvider`/`reviewerModel`，quorum 同时要求不同模型路由；profile 必须允许这些子代理路由并定义 preset。

**最小权限限制。** reviewer 为只读（`read`、`glob`、`grep` 加捕获工具）；tester 文件工具默认只写测试路径（仍可显式请求更宽 scope 或使用 shell，除非任务设置 `allowShell: false` 或 profile 把 `presets.tester` 指向 `team-tester-readonly`）；implementer/tester 的 shell、网络、凭据与宿主权限仍由 profile 的 DSH sandbox/permission preset 控制，而非本插件。插件不提供每成员 OS 沙箱、短期凭据或外联阻断；请在 Host/profile 层配置，必要时使用无 shell tester preset，并把高影响工具加入 `protectedTools`。

**状态与评测。** `team_status` 是只读 Lead 工具（属于只读证据集合，调用它不会使验证/评审证据过期），报告上限、预算/成员用量、任务账本摘要、活跃写成员、基线与持久状态健康度、合并就绪度、证据计数与最近工具错误。`lib/team_metrics.js` 汇总 Session 事件；`scripts/eval-summary.mjs` 读取导出的 Session 日志（JSONL 或 zstd）并输出单次/聚合指标；`scripts/eval-compare.mjs` 按 manifest 对比单 Agent 与团队（pass@1、pass@k、每成功 token、耗时、返工、人工审批与差值）。可选 `otelEndpoint` 导出尽力而为的 OTLP/HTTP span（dispatch、验证、评审、合并、审批、重试、取消、导出）。测量方法、真实 headless 端到端结果与单任务微基准（k=1，不具统计意义）见 [docs/EVALUATION.md](docs/EVALUATION.md)；安全边界见 [docs/SECURITY.md](docs/SECURITY.md)。

### 新鲜度与最后尝试

守卫扫描 Team Lead 会话日志中的 `tool/call` 与 `tool/result`。非只读集合之外的调用都视为改动；`dispatch_task` 永远是改动；`protectedTools` 中的工具（除了仅作授权的 `merge_change`）在成功调用后也会作为后续证据的改动边界。存在未结束的改动调用时立即拒绝。守卫以改动调用的 call/result 序列作为完成时刻，因此“评审前发起、评审后才结束”的写入仍会让评审过期。

当前被守卫的调用本身不计入改动扫描，这就是有效的 `merge_change` 或 shell 命令可以被之前证据授权的原理。

最近一次评审还必须晚于最近一次验证。评审后重跑验证会让该评审对合并不再有效，因为评审必须审查通过测试时的代码状态。之前通过的评审会被忽略；请在最终 `run_verification` 之后重新运行 `review_agent`。

仅有调用顺序的新鲜度还不够：实时守卫会在主 Agent 的每次受保护调用前重新采集当前工作区树，并把该状态传入证据分析。提供当前树状态时，验证与评审元数据都必须携带 `treeHash`、`baseTreeHash` 与 `diffHash`。以下情况都会以明确错误码拒绝：验证或评审缺少树绑定（`MERGE_VERIFICATION_UNBOUND`、`MERGE_REVIEW_UNBOUND`）；证据树与当前树不一致（`MERGE_VERIFICATION_TREE_MISMATCH`、`MERGE_REVIEW_TREE_MISMATCH`）；基线与已存基线不一致（`MERGE_VERIFICATION_BASE_MISMATCH`、`MERGE_REVIEW_BASE_MISMATCH`）；验证与评审的 `diffHash` 不一致（`MERGE_DIFF_MISMATCH`）；或无法采集当前树状态（`MERGE_TREE_UNAVAILABLE`、`MERGE_BASELINE_UNAVAILABLE`）。因此，即使没有新的工具调用事件，验证或评审之后的外部编辑也会被拒绝。直接调用 `analyzeMergeGuard` 并省略 `currentTreeState`（供旧单元测试夹具使用）时保留原先仅按顺序判断的行为；实时守卫对主 Agent 的受保护调用始终传入树状态。

### 受保护操作

守卫作用于：

- `merge_change`，以及 `protectedTools` 或受保护名称模式匹配的任何工具名；
- `pwsh`、`bash`、`run_code` 参数中的直接 `git merge`、`git commit`、`git push`、`git rebase`、`git cherry-pick`、`git revert`、`git pull`、`git am`、`git reset --hard/--merge/--keep`、强制分支更新/删除（`git branch -f/-D`、`git checkout -B`、`git switch -C`）以及 `gh pr merge/create`；
- `merge_change` 还要求 `changeId` 等于最新完成任务，并且该任务在最近评审的 `reviewedTaskIds` 内；缺少或不匹配都会拒绝。

当前树检查同时作用于主 Agent 的 `merge_change` 与受保护 shell git 操作。非受保护调用与非主 Agent 调用不会触发工作区快照；非主 Agent 会更早被“仅限主 Agent”规则拒绝。`merge_change` 的授权结果返回匹配的 `treeHash` 与 `baseTreeHash`；`inspectMergeEvidence` 与 `authorizeMerge` 也会在可用时传入当前树状态。

受保护的 shell git 操作必须是**单条简单命令**。复合命令可能在检测到的受保护操作之前先修改工作区，从而把未经评审的代码提交进去；因此守卫会对受保护的 shell 调用拒绝 shell 控制操作符、串联、管道、重定向、命令替换与换行（`MERGE_PROTECTED_SHELL_COMPOUND`）。请把改动命令与受保护操作拆成独立调用，在改动后重新运行验证与评审，再单独执行简单的 git 命令。

shell 检查是词法级、对直接 `git` 调用 fail-closed 的。它不会检查脚本内部（如 `pwsh -File deploy.ps1`）、别名或通过外部工具间接执行的 git。请把这些工具加入 `protectedTools`，并让 git 合并/提交/推送继续受本门禁或受保护工具约束。

内置工具名模式会把任何包含 `merge`、`commit`、`rebase` 或 `cherry-pick` 名称片段的工具都视为受保护，防止新安装的合并工具用一个意外名称绕过门禁。这会刻意覆盖诸如 `merge_pdf` 这样的名称；如果 profile 中确实存在这种无关工具，请在 bundle 之外单独处理。

## 成本与隔离说明

- 预检 token 估算 = `ceil(payload 字符数 / 4) + memberTokenOverhead`。账本同时持有每个活跃成员的预占，避免并发派发超额使用同一预算。
- 实际用量来自子代理自身 `assistant/message` 的 usage 事件，绝不重复计算 fork 继承的父级历史。观察不到 usage 时，成员结算按预检估算扣费。单个成员实际用量可能超过其预检估算；发生这种情况后，后续派发会因“已花费 + 预占 + 新估算 > 预算”而拒绝。
- `maxMembers` 统计所有已创建成员，包括 reviewer 以及子代理建立后输出 blocked/failed 的成员；创建子代理前失败的派发会释放成员与并发预占。
- 任务账本、成员计数、token 记账与工作区基线持久化在 `stateDir`（默认 `<DSH_HOME>/cache/agent-team-for-software`）下。重载插件后会从按 root 的状态文件与持久影子仓库恢复，因此已完成任务仍可用于依赖/评审，旧的版本 2 证据在树匹配时仍然有效。重载会把活跃预占重置为 0；`members` 与 token 消耗保留。状态文件缺失且已有证据、状态损坏、基线仓库缺失或状态写入失败都会 fail-closed，不会重置用量或采用已脏的树。缓存按 `stateRetentionDays`（默认 30，`0` 关闭）在下一次采集基线时做年龄清理，且包含任务输出，详见“持久化状态与重载恢复”。
- spawn payload 只由声明输入和显式命名依赖的紧凑工件构造。`debugTrace`、`history`、`parentTranscript` 等未声明参数会在创建成员之前被拒绝；父级原始历史绝不会追加到 spawn payload。`fork` 会有意带入父级已完成轮次作为一次性快照，且必须显式请求。
- reviewer 的工作区工具面是 `read`、`glob`、`grep` 加框架捕获工具；implementer/tester 还包含文件系统修改工具和一个平台 shell（随附 preset）。子代理的有效工具列表是在创建时审计的，不是按 preset 名称想当然。评审提示词对 implementer 的 summary/notes 保持盲态，并填入受 `maxReviewDiffChars` 与 `maxPayloadChars` 限制的运行时 diff/测试证据。若需要成员无 shell 的边界，请从这两个 preset 中移除 shell 行；这也会消除下文提到的“脚本绕过 git 检查”的路径。

## 与 DSH 0.3 的适配

当前安装的 DSH 将子代理能力暴露为 `ctx.subagents` Service，把系统提示词组装暴露为 `ctx.systemPrompt`，把会话工作区暴露为 `ctx.workingDirectory.get(session)`；`subagent` 是模型可见的委派工具名。因此硬依赖使用 `subagents`、`systemPrompt` 与 `workingDirectory`；`@deepseek-ai/dsh-working-directory` 是必需 peer dependency，而 `git` 是工作区树证据所需的外部可执行文件，必须在 `PATH` 中。Service 名为 `teamOrchestrator`。Lead 策略注册为 `software-team:lead-policy`，顺序 10190（位于内置 Team 政策与全部工具指引之后、部署 persona 后缀 10200 之前），这样即便内置 Team 模式开启或存在通用的 `subagent` 指引，其委派重定向仍是模型最后读到的委派指令。其文本由 profile 级 `delegationMode` 选择：`auto` 与 `always` 注入各自的策略，`off` 则让同一段落为空；段落仍保持注册，所有模式下工具与守卫都保持生效。

DSH 当前 `ToolGuard` 契约为 `string | { reason, info? }`。本插件返回的拒绝对象同时包含原生 `reason`/`info` 字段和用于审计的 `kind: "deny"` 字段；无论监听器顺序如何，守卫只能拒绝或弃权，不能放行。

`merge_change` 只是证据门禁的授权出口，不是 git 实现；本 bundle 仅使用 git 在插件状态目录的裸仓库中做只读影子快照与 diff，不会在项目中创建或改写分支、提交、index、refs 或工作树。授权后请使用受保护的合并/提交工具或受守卫的 git 命令。插件自带 preset 与工具集面向 native 工具根；PTC 程序（`run_code`）不是受支持的证据路径。插件启用期间，直接成员创建在整个 profile 内被禁用；禁用插件即可恢复内置委派工具。

浏览器半侧通过 `dsh.client`（`platform: "web"`、`immediately: true`）与 `./client` 导出声明；只使用基线 React 运行时、标准 Session/composer 槽位属性（`useSessions`、`useSessionStatus`、`useSessionRetainInfo`、`useDocumentPortal`），并通过 Client locale 服务渲染文案。

## 验证

运行无外部依赖的单元测试：

```sh
node --test
```

测试覆盖 `maxMembers + 1` 预占拒绝、并发与 token 预算记账、角色输入/输出契约、依赖规则、spawn payload 最小化、工具边界审计、合并守卫的缺失/过期/失败/自审等情形，以及浏览器半侧的角色解析、状态推导、双语字典与槽位注册；同时检查 Lead 策略的 `auto`、`always`、`off` 模式包含预期指令、只挂到根 Agent，并验证配置默认值、`software-team:lead-policy` 段落文本、`getLimits()`、`listRoleContracts()` 与 `team_roles` 的模式接线。

P0-2 新增内容由使用真实临时工作区与 git 的聚焦测试覆盖：

- 非 git 与真实 git 工作区中的影子快照：基线、修改、新增、删除、`.gitignore` 行为、树/ diff /变更文件结果、项目文件与 `.git` 元数据不变、变更文件列表上限、工作区/git 不可用失败、dispose 时临时目录清理（默认 ephemeral），以及持久仓库跨 dispose 保留并由新 store 复用基线对象；
- 合并守卫树绑定：哈希匹配、当前状态不可用/格式错误、缺少树字段、验证/评审/基线/diff 不匹配、旧版 version 1 拒绝，以及受保护 shell git 操作；复合受保护 shell 命令会在改动并提交未评审代码之前被拒绝，实时守卫现在也会拿到当前累计 `diffHash`；
- 盲审提示词内容（运行时 diff、变更文件、匹配的验证证据，排除 implementer summary/notes 与 tester 声明）、无匹配验证证据的表述、`maxReviewDiffChars` 截断，以及在 `maxPayloadChars` 内裁剪证据；
- 读取覆盖审计：Windows/POSIX 绝对与相对路径、大小写处理、工作区外读取、仅 glob/grep 拒绝、失败读取排除，以及空/纯删除 diff 的回退规则；截断的评审提示词会把仍然存在的变更文件排在删除文件之前；
- 使用轻量 DSH 宿主桩的端到端工作流：成员编辑前采集基线、运行后验证哈希、盲审与 `inspectedFiles`、实时合并守卫匹配与在后续工作区编辑后拒绝、评审期间工作区变化被拒绝、`workdir` 约束与记录、无持久化基线时的重载 fail-closed、缺少基线失败、运行后采集失败、dispose 清理，以及工具 schema/presentationMeta 与 `index.d.ts` 接线；
- P0-3 持久化状态（真实临时工作区、状态目录与 git）：重载恢复同一基线与账本、旧验证/评审证据在重载后仍授权合并、重载后新验证/评审绑定恢复的基线并授权合并、review 与 tester 派发使用恢复的依赖、成员/token 上限恢复、`stateDir` 绝对路径/默认值校验、工作区切换保留账本并采集新基线、缺状态文件且已有证据（`TEAM_BASELINE_RECOVERY_REQUIRED`）、缺基线仓库、损坏 JSON 与不支持 schema（`TEAM_STATE_INVALID`）、状态写入失败回滚基线（`TEAM_STATE_PERSIST_FAILED`），以及活跃预占重置为 0；
- P0-4 写入作用域：glob 规范化与非法模式拒绝（绝对路径、盘符、`..`、空条目、大小/数量上限）、glob 与字面目录匹配、tester 默认作用域、write/edit/apply_patch 路径提取（含 `*** Move to:` 与逃逸/不可验证情形）、文件工具执行前拒绝、已接受任务的 scopes 记录、shell 式越界变更拒绝任务（`TEAM_WRITE_SCOPE_VIOLATION`）且不记录、并发写任务串行化（`TEAM_WRITE_SCOPE_CONFLICT`）；
- P0-5 人工审批：默认 true、布尔配置校验、仅在证据门禁通过后询问、显式批准写入 `humanApproval`、拒绝（`TEAM_MERGE_APPROVAL_DENIED`）、`userQuestions` 不可用（`TEAM_MERGE_APPROVAL_UNAVAILABLE`），确定性门禁已拒绝时不会询问人工，以及受保护 shell git 在人工批准的 `merge_change` 之前被拒绝（`MERGE_HUMAN_APPROVAL_REQUIRED`）、之后允许；
- P0-3 故障控制：`memberTimeoutMs` 默认值/校验、挂起成员以 `TEAM_MEMBER_TIMEOUT` 中止且不记录任务，以及观测用量超出 `tokenBudget` 时以 `TEAM_TOKEN_BUDGET` 中止成员且超额消耗仍持久化。
- 强化测试：write/edit/apply_patch 的 symlink/junction 逃逸拒绝、implementer `changed_files` 与实际 diff 不一致拒绝、`allowShell=false` 的运行时限制/守卫/提示词、写成员活跃期间 Lead 写入与验证租约拒绝、`team_status` 只读报告（用量/任务/基线/合并就绪度/指标）且不使证据过期、`team_metrics` 汇总，以及 `eval-summary` CLI 读取 Session 日志。
- worktree 隔离测试（真实临时工作区/git）：shadow repo 创建 worktree、内容哈希与 snapshot 树一致、worktree diff 与清理；worktree 成员使用隔离 `cwd`，编辑/删除在验收前不进入主工作区，验收后集成；越界 worktree 改动被丢弃且主工作区不变；主工作区并发改动触发 `TEAM_WORKTREE_INTEGRATION_CONFLICT` 且不覆盖；两个可证明不相交的 worktree 写任务并行并都集成；重叠或共享/worktree 混用写任务在创建子代理前拒绝；`writeScopesCanRunInParallel` 的保守判定用例；配置 `isolationMode` 默认生效与非法 `isolation` 在基线/子代理创建前拒绝。
- 已注册工具 schema 的健全性测试会强制 DSH 的 `additionalProperties` 规则覆盖每个对象 schema（真实重载时正是这条规则拦截了嵌套审批 schema）。
- 运维强化测试：按年龄清理缓存（`pruneStateCache`）删除过期状态、孤立写临时文件、过期且未在活跃集合中的 worktree 与未被引用的旧影子仓库，同时保留新鲜/活跃/被引用数据，`0` 关闭清理；`reviewCoverage: "all"` 拒绝部分读取并接受读取全部变更文件；验证 `outputHash`/`outputChars` 绑定完整输出且与 metadata 一致。
- 验证矩阵测试：全部步骤顺序运行并通过，记录 labels/checks/output hashes；失败步骤让整体验证失败但仍记录后续步骤，并以 `MERGE_VERIFICATION_FAILED` 阻止合并；非法组合（command+matrix、labels 不匹配、空/9 步/重复 label 矩阵）在任何 shell 执行前以 `TEAM_INPUT_INVALID` 拒绝。
- 评审 quorum 测试：`requiredReviewPasses` 默认值/范围校验；设为 2 时，一次通过评审以 `MERGE_REVIEW_QUORUM` 在询问人工前拒绝合并，第二个不同 reviewer 通过后允许合并，检查结果包含两个 reviewer child id 与 review id。
- reviewer preset 池测试：配置默认值/非法池校验；两个 preset + quorum 2 时，第一次评审使用第一个 preset，下一次自动轮转到未使用 preset；`MERGE_REVIEW_QUORUM` 报告不同 preset 数量不足；两个 preset 都通过后，检查结果包含 `requiredPresets/receivedPresets/reviewerPresets`。
- root 租约测试：活跃并发 owner（包括同一进程第二个 Service）以 `TEAM_STATE_LOCKED` 拒绝；释放后可重新获取；死 PID 的锁立即回收；无法解析的新鲜锁不被抢占、过期后可回收；token 不匹配的 release 不会删除他人锁；第二个活跃 Service 被阻止直到第一个 dispose，之后恢复状态并成功派发；只读 `team_status` 不获取租约，在没有任何 writer 前不创建锁目录。
- reviewer 模型路由测试：`reviewerModels` 默认值/对齐/重复/非法路由校验；带路由的 review 子代理收到 `agentOptions {provider, model}`，结果/检查携带 `reviewerProvider`/`reviewerModel`；即使 `requiredReviewPasses: 1`，配置了路由也会校验单条评审；quorum 2 + 两个 preset + 两条路由要求不同路由（缺路由/同路由以 `MERGE_REVIEW_QUORUM` 拒绝），并报告 `requiredRoutes`/`receivedRoutes`/`reviewerRoutes`。
- 步数、重试、取消、导出与 artifact 测试：`maxMemberSteps` 以 `TEAM_MEMBER_STEPS_EXCEEDED` 中止且不记录任务、已观测用量仍计费；`maxMemberRetries` 对新 worktree 上超时的成员重试后成功，步数上限等不可重试失败只运行一次并附带 `details.retryClassification`；`team_cancel` 中止活跃 worktree 成员（`TEAM_MEMBER_CANCELLED`）、主工作区不变、不记录任务、清理 worktree，未知任务返回 `TEAM_MEMBER_NOT_FOUND`；`team_export` 写出哈希/大小绑定的 root 状态包且不使证据失效；接受的任务写出被哈希的 artifact，返回在任务输出并记录在账本/状态中。
- 成员权限 preset 测试：implementer/reviewer 子会话均收到 `permissionPresets.set(childSession, configuredPreset)`；缺少 permissionPresets 服务时在创建任何子代理前以 `TEAM_PERMISSION_PRESET_UNAVAILABLE` fail-closed 且不记录任务；配置校验 `memberPermissionPreset` 为字符串。
- 直接 OTLP 测试：`otlpTraceUrl` 规范化；每个事件一个 span，含 service resource、属性、时间、状态与每 Service 的 trace id；禁用时不调用 fetch；端点失败只计数不抛出；真实工作流发送 dispatch/验证/评审/合并/人工批准 span（含 reviewer 模型属性）并成功。
- 评测 CLI 测试：`eval-compare` 从合成 manifest 计算 `passAt1`、`passAtK`、k、每成功 token、返工、人工审批、按任务行与 team−single 差值。

当前无依赖测试套件共 **179 个测试**。

### 真实 Team Lead Session 端到端（headless，DSH 0.3.0-rc.3，Windows）

使用加载本 bundle 的独立 `team-e2e` headless profile 新开 Team Lead Session，完整工作流通过：

- `dispatch_task` implementer `e2e-impl` 在 worktree 中运行，`allowShell: false`，作用域 `src/calc.js`/`test/calc.test.js`；变更经审计并集成、artifact 已写入并哈希、worktree 已清理。
- `run_verification` 运行两步矩阵 `node --test` 与 `node --test test/calc.test.js`，两步均通过（退出码 0），并记录树/diff/输出哈希。
- 评审 A：`team-reviewer`，实际模型 `deepseek-official/deepseek-v4-flash`，`pass`；评审 B：`team-reviewer-alt`，实际模型 `deepseek-official/deepseek-v4-pro`，`pass`。两个 reviewer 子会话日志确认了实际模型与只读工具；在 `requiredReviewPasses: 2` 与对齐的 `reviewerModels` 下，`merge_change` 在两次评审都通过后授权。
- 成员子会话日志显示激活后 `permission/preset: workspace-write` 与 `sandbox/mode: workspace-write`，确认 `memberPermissionPreset` 生效。
- headless profile 没有人工应答者，因此该次运行设置 `requireMergeApproval: false`；**人工审批未在真实交互会话中实测**（桌面 CUA 授权请求超时，未重试）。
- 第二次 headless 运行设置 `requireMergeApproval: true`，在派发、矩阵与两次评审都通过后，`merge_change` 以 `TEAM_MERGE_APPROVAL_UNAVAILABLE`（"no user-questions answerer accepted the request"）正确 fail-closed；该探测还暴露并修复了可选服务属性访问问题（现仅用 `ctx.get('userQuestions')`，并带抛出型 getter 回归测试）。
- 独立 profile（无本插件）的真实单 Agent 基线也通过了同一任务；单任务、每臂 1 次的微基准：单 Agent 37,639 tokens / 6.3s，团队 122,462 tokens / 33.2s（k=1，不具统计意义）。详见 [docs/EVALUATION.md](docs/EVALUATION.md) 与 [docs/SECURITY.md](docs/SECURITY.md)。

此前的 worktree/并行写行为由真实 git 的宿主桩测试覆盖。用于开发的旧桌面会话早于持久化状态，仍对团队派发正确 fail-closed（`TEAM_BASELINE_RECOVERY_REQUIRED`），未被绕过；最终重载后 DSH schema 加载与只读 `team_status`/`team_roles` 探测成功，且没有为旧会话创建状态文件。

在 Windows 上的 DSH `0.3.0-rc.3` 上加入 P0-1/P0-2 后的实测（本次会话；早于 P0-3）：

- 使用 `plugin_manager` 重载 `include:agent-team-for-software`（`application: applied`，无警告）；重载后 `team_roles` 报告 `Delegation mode: auto` 与新的 `tokenBudget: 50000000` 上限。
- 真实执行 `dispatch_task` implementer 任务（`smoke-locale-1`），仅更新两份 locale 描述。基线在成员编辑前采集（`fbf5065c0780d82fbb0a1d35e75cb7f4d59a1195`）；编辑后的树为 `82d7c7c00369cc5db0042273b1156aef0177979d`。
- `run_verification` 通过宿主 shell 运行 `node --test`（绝对 `workdir` 位于工作区内）：退出码 0，**95 通过、0 失败、0 跳过**；记录 `treeHash` `82d7c7c0…`、`baseTreeHash` `fbf5065c…`，以及完整 diff 的 `diffHash` `1cb43b7977af5afce3ecad0b143829e4c959e713ff2265c3a03439ac6ecb99aa`。
- `review_agent`（`review-smoke-1`）启动全新的只读评审：使用 `glob`、`grep`、`read` 与 `structured_output`，实际读取了 `locale/en.json` 与 `locale/zh.json`，返回 `pass`；评审结果携带相同的 `treeHash`/`baseTreeHash`/`diffHash`，`changedFiles` 为两份 locale 文件。
- `merge_change`（`smoke-locale-1`）在新鲜验证与评审之后、针对匹配的树 `82d7c7c00369cc5db0042273b1156aef0177979d` 授权合并。
- 未在真实 DSH 中实测：第二次重载后内存基线缺失的拒绝、工作区外 `workdir` 拒绝、复合受保护 shell 命令拒绝、失败的评审 `read` 结果，以及超过 100 个文件时的提示词排序；这些路径由上面的单元与桩宿主测试覆盖。本次真实冒烟 diff 仅包含 locale 描述（P0-2 代码本身早于派发基线，由测试套件与宿主桩验证，未在该冒烟 diff 中被重新评审）。

下列历史实测均早于 P0-1（`delegationMode`）与 P0-2 加入，不能用于验证这些改动。

在 Windows 上的 DSH `0.3.0-rc.2` 历史实测（早于 P0-1 与 P0-2）：

- 使用 `plugin_manager` 安装，结果为 `applied`，五个工具出现；
- Client 半侧已加载进实时页面图；`conversation.input.overlay` 的 active occupant 中出现 `team-monitor`（order 20）。当前环境没有浏览器控制工具，未对渲染后的浮窗做目视检查；
- 真实执行 `dispatch_task` 的 implementer 任务，返回结构化结果，工具边界为 `read`、`write`、`edit`、`apply_patch`、`glob`、`grep`、`pwsh`、`structured_output`；
- `run_verification` 通过宿主 shell 运行单元测试，记录退出码 0；串联命令（`node --test && ...`）在执行前被拒绝；
- `review_agent` 只使用了 `read`、`glob`、`structured_output`，返回 `pass`；
- `merge_change` 在评审前被拒绝、在后续成员产生改动后被拒绝、在新鲜测试与独立评审通过后授权；
- `tokenBudget: 1` 时 `dispatch_task` 在入口被拒绝；`maxMembers: 1` 时第一个成员成功，第二次 `dispatch_task` 抛出 `Member limit reached: 1 of 1`；
- 带 `debugTrace` 参数的 `dispatch_task` 被拒绝；
- 没有新鲜证据时 `pwsh` 的 `git commit` 被合并守卫在执行前拒绝；直接调用内置 `subagent` 被委派守卫拒绝。

在 Windows 上的 DSH `0.3.0-rc.3` 历史复验（在加入 `delegationMode` 与 P0-2 之前）：

- 使用 `plugin_manager` 重载插件（`application: applied`，无警告），五个 Host 工具保持可用，Client 槽位 occupant `team-monitor` 仍为 active；
- 重载后立即在当前运行的根会话中收到了新的 `software-team:lead-policy` 系统提示词段落，确认根 Agent 激活路径生效；
- 45 个单元测试通过宿主 shell（`run_verification`，退出码 0）；
- 检查了另一个工作区的 `standard` 会话：工具列表里有本插件五个工具，但当时没有 Lead 策略、也没有内置 Team 模式，主 Agent 全程自己完成工作，没有调用 `dispatch_task` 或任何成员创建工具。Lead 策略段落正是针对这一行为补上的。

## 文件

- `index.js`：`teamOrchestrator` Service、工具、守卫与子代理会话记账。
- `client.js`：浏览器半侧：团队状态浮窗、实时状态推导与本地化文案。
- `lib/lead-policy.js`：根 Agent 的 Lead 策略文本（`auto`、`always`、`off`）、模式元数据与根作用域选择逻辑。
- `lib/roles.js`：`RoleRegistry`、角色契约、校验、最小 payload 构造、盲审运行时证据段落以及 diff/摘录截断。
- `lib/ledger.js`：成员、并发、token 与任务账本。
- `lib/merge_guard.js`：证据扫描、shell 命令检查、树绑定校验与守卫决策。
- `lib/workspace_evidence.js`：影子 git 基线/当前树快照、累计 diff、变更文件、持久仓库、shadow-repo 分离 worktree 创建/清理与临时目录生命周期。
- `lib/durable_state.js`：`stateDir` 解析、按 root 的账本/基线状态文件校验与原子读写。
- `lib/write_scopes.js`：相对工作区的写入作用域匹配、并行不相交保守判定、realpath containment、write/edit/apply_patch 路径提取，以及越界审计辅助。
- `lib/team_metrics.js`：从 Session 事件汇总任务、验证/评审/合并证据、审批、token、时长与工具错误的纯函数。
- `lib/review_audit.js`：读取覆盖审计，含工作区相对路径规范化与 Windows 大小写处理。
- `lib/tool-policy.js`：委派旁路与角色工具守卫决策。
- `lib/protocol.js`：共享工具名、meta 类型、默认值与模式。
- `lib/schema.js`：无依赖的 JSON Schema 子集校验器。
- `index.d.ts`：Service 与模块增强类型。
- `cordis.patch.yml`：插件行、默认上限（含 `maxReviewDiffChars`、`memberTimeoutMs`、`stateDir`、`requireMergeApproval`）、默认 `delegationMode`、被屏蔽的内置团队任务写入工具与角色 preset，加上可选的无 shell `team-tester-readonly` 与 `team-reviewer-alt`。
- `scripts/eval-summary.mjs`、`scripts/eval-compare.mjs`、`docs/EVALUATION.md`：离线 Session 日志指标、单 Agent/团队 manifest 对照、评测方法、真实 headless E2E 与微基准记录。
- `lib/otel.js`：无依赖、尽力而为的 OTLP/HTTP JSON span 导出器。
- `lib/retry_policy.js`：成员失败的可重试/不可重试纯分类器。
- `docs/SECURITY.md`：插件强制边界与 OS/host 责任（文件系统沙箱、网络、凭据、人工审批）。
- `.github/workflows/ci.yml`（仓库根）：Windows/Linux、Node 22/24 的无依赖 CI。
- `CHANGELOG.md`：版本摘要与明确未实现的范围。
- `locale/en.json`、`locale/zh.json`、`icon.svg`：Plugin Manager 展示元数据。
- `test/`、`test-support/`：无依赖单元测试、配置暴露测试、证据工作流测试与 Client 模型测试（`node --test`）；工作区证据测试在 git 可用时使用真实 git。

包版本为 `1.1.0`，DSH peer/engine 声明面向 `0.3.0-rc.3`。
