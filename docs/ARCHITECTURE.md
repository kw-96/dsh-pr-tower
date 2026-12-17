# 架构说明

## 目录与职责

| 位置 | 职责 |
|---|---|
| `index.js` | Host 入口：创建 `PrTowerService`，启动后台循环，在 `connection` 服务就绪后注册 RPC 路由。 |
| `client.js` | 浏览器半：动态模块，注册 `sidebar.panellist` 入口与 `main` 页签；三个页签（监控、任务、设置）全部通过 `/api/prtower/*` RPC 与 Host 通信。 |
| `src/host/tower.js` | 核心编排：轮询、任务队列、Git worktree 准备、工作区共享会话的创建/复用/轮换、轮次推进、状态解析、交接、取消/重试、重启恢复、目录/设置 API。 |
| `src/host/github.js` | `GhClient`：使用宿主机 `gh` CLI 的仓库列表、Search API 合并 PR 搜索、PR 详情；`scrubbedEnv` 清理 DSH/密钥环境变量；失败分类。 |
| `src/host/git.js` | `GitClient`：`fetch`、验证提交、创建/复用 worktree、只读 Git 摘要。 |
| `src/host/prompt.js` | 模型可见提示构造与结束/交接协议解析。 |
| `src/host/store.js` | 状态默认值、设置校验、状态归一化、原子持久化、串行 mutation 队列。 |
| `src/host/rpc.js` | 在 `connection.fetch` 上注册 `/api/prtower/<action>`，响应 DSH RPC 网关的 `server-response` 包装。 |
| `src/host/util.js` | 无依赖小工具与 `TowerError`。 |
| `locale/*.json`、`icon.svg`、`docs/DETAIL.md` | Plugin Manager 的标题/描述/详情与图标。 |

## 运行流程

1. Host 入口创建服务并 `init()`：加载 `$DSH_HOME/pr-tower/state.json`（包含 `tasks` 与 `workspaceSessions`；损坏时备份为 `.corrupt-*` 并恢复默认），启动 2 秒节奏的后台循环。
2. 后台循环 `tick()`：
   - 若到达轮询间隔且总开关开启：调用 `pollAll()`（不阻塞同一次 tick 的会话协调）；
   - `reconcileAll()` 检查正在运行的会话（采用旧状态任务、恢复、超时、解析结束状态、继续下一轮或交接）；
   - `startQueued()` 在全局并发额度内原子地把 queued 任务提升为 running 并异步启动；`workspaceKeyFor()` 相同的任务串行（同一共享会话同一时刻只服务一个任务），不同工作区可并行。
3. `pollAll()`：
   - 先 `gh auth status` 探测，失败只记录错误；
   - 对每个启用的 watch 调用 `searchMergedPullRequests(repo, since-2d)`，再取候选 PR 详情（`merged`/`merged_at`/`merge_commit_sha` 等）；
   - 过滤未合并、早于 `since`、不匹配目标分支、修复分支前缀、`[PR Tower]` 标题、跳过标签、已知修复 PR；其余建立以 `repo#PR@mergeSha` 为幂等依据的 queued 任务；已跳过的可缓存为 dismissed，避免重复请求。
4. `runTaskStart()`：
   - `prepareWorktree()` 确认工作区是 Git 仓库、`git fetch` 并确认合并提交存在，再 `git worktree add -b <fixBranch> <stateDir>/worktrees/<repo>-<pr>-<shortSha> <mergeSha>`（重试时复用已有 worktree/branch）。仅审查模式使用 `git worktree add --detach`，不创建任何分支。每个 PR 任务仍拥有独立 worktree/分支。
   - `createSession()` 获取**工作区共享 DSH 会话**：若 `state.workspaceSessions[workspaceKey]` 中的活动会话仍可复用（见下节），先 `agents.get(sessionId)` 或 `agents.resume({ resumeSessionId: sessionId })` 恢复同一个 DSH 会话，再 `workingDirectory.set` 切到当前任务的隔离 worktree、重新应用权限预设与自动同意策略，发送带“共享会话说明”的初始提示并记录该轮起始事件数 `roundStartedEventCount`；累计轮次 +1，任务 `roundsUsed` 记录会话累计轮次。若没有可复用会话或配置变化/满轮次/不可恢复，则创建新 DSH 会话、`attachSession` 到原 DSH 工作区、设置工作区级标题（`PR 防护塔 · 工作区 · 会话 N`）并写入 `workspaceSessions`（`roundsUsed=1`、`sequence=N`、`maxRounds` 与执行身份配置）。
5. `reconcileTask()` 在每次 tick 检查会话 Agent：
   - 任务为 running 但没有 `currentSessionId`（Host 在准备 worktree/创建会话前崩溃）：重新入队，由下一轮 `startQueued` 重新准备，不再永久卡在“准备中”；
   - `adoptRunningTaskSession()` 确保任务对应的活动工作区会话记录存在（升级/重启后把旧版运行中任务的会话接管进 `workspaceSessions`，并在 Agent 可用时同步工作区级标题）；
   - Agent 不在线（例如上一任务完成后释放了句柄）：尝试 `agents.resume(resumeSessionId=task.currentSessionId)` 恢复同一个共享会话并重新应用当前任务的 workdir/权限；若等待恢复期间任务被取消/重试，则丢弃恢复出的 Agent 且不发送任何后续消息；恢复失败则按恢复交接处理；
   - Agent 运行中超过 `roundTimeoutMinutes`：`cancel({kind:'hook'})` 并把任务标记失败；
   - Agent 空闲：只扫描 `roundStartedEventCount` 之后的事件中的 assistant 文本（当前轮没有新文本时视为未输出状态，不复用上一轮状态/摘要），解析 `PR_TOWER_STATUS` / `PR_TOWER_SUMMARY` / `PR_TOWER_FIX_PR` / 交接块；`DONE` 完成、`BLOCKED` 转人工、其余情况下若共享会话累计轮次未到上限则发送继续提示并把任务 `roundsUsed` 与 `workspaceSessions[key].roundsUsed` 同步 +1 并更新 `roundStartedEventCount`，到达上限则 `handoffTask()`。
6. `handoffTask()`：对最后一次回复中的交接块与 `GitClient.digest()`（status/log/diff stat）组合成交接记录，写入任务；在任务交接额度内调用 `createSession(..., { kind:'successor', forceNew:true })` 为工作区新建下一个共享会话（`sequence+1`、`roundsUsed=1`，同一个 worktree/分支），新会话首条提示为 `buildSuccessorPrompt()`，提示新 Agent 先用 git 确认实际状态再继续；旧会话保留在 DSH 中可查，旧 Agent 句柄释放；额度用尽则标记 blocked。若共享会话是在某任务第 `maxRounds` 轮正常 DONE/BLOCKED，记录保留满轮次状态，下一个新任务在 `createSession` 时会因 `roundsUsed >= maxRounds` 自动创建 `会话 N+1`。
7. 取消与重试：取消会中止当前 Agent、标记 cancelled 并释放 Agent 句柄但保留工作区共享会话记录；重试把 error/blocked/cancelled 任务重新入队，优先复用当前工作区共享会话（`createSession` 的 `kind:'retry'` 复用路径，轮次继续累计、同一 worktree，并携带上一轮摘要与 Git 摘要），仅当共享会话已满、执行身份配置变化或不可恢复时才新建下一个会话。失败任务保留 worktree 与分支供人工检查。`finishTask` / `failTask` / 取消 / 接力时都会 `disposeAgent()` 释放旧句柄，持久化的共享会话由下一个任务通过 `agents.resume` 恢复；服务停止时同样释放全部句柄。
8. 自动合并修复 PR（`autoMergeFixPr`，默认 `false`）：当 `finishTask()` 把任务以 `done` 结束、任务带 `fixPrUrl`、模式为审查并修复且 `fixBranch` 与 `baseBranch` 都存在，同时 `settings.enabled` 与 `settings.autoMergeFixPr` 均为真时，在任务上记录 `autoMergeRequestedAt` 并清空 `autoMergeError`/`autoMergeErrorCode`/`autoMergeTerminal`/`autoMergeTerminalHeadSha`；已在开关关闭时完成的历史任务没有该标记，不会被回溯合并。`reconcileAll()` 结束与每次 `pollAll()` 同步修复 PR 状态后通过 `requestAutoMerge()` 启动独立后台 worker，**不等待网络 I/O**：它调用 `kickAutoMerge()`，单飞（single-flight）扫描带 `autoMergeRequestedAt`、状态为 `done`、未合并、未关闭且未终止的任务，逐个调用 `mergeFixPr(taskId, { auto: true })`。自动路径在原有校验外要求任务不是仅审查模式、存在 `fixBranch`/`baseBranch`，并要求 GitHub 上的 PR `headRepo` 等于 `task.repo`（拒绝 fork 的同名分支）、`headBranch === task.fixBranch`、`baseBranch === task.baseBranch`，校验失败或目标缺失即拒绝。`GhClient.getPullRequest()` 额外解析 GitHub REST 的 `mergeable`/`mergeable_state`；合并前（Draft 标 Ready 成功后重新读取 PR）由 `mergeBlockerFor()` 预检可合并状态：`dirty` 抛 `PRTOWER_PR_CONFLICT`、`behind` 且 `mergeable === false` 抛 `PRTOWER_PR_BEHIND`（两者终止自动重试并提示更新修复分支/解决冲突）；`behind` 但 `mergeable === true` 时交由 `gh pr merge` 按仓库真实保护规则裁决；`blocked` 抛 `PRTOWER_PR_BLOCKED`（可重试）、`unknown` 抛 `PRTOWER_PR_STATE_UNKNOWN`（可重试）、`draft` 抛 `PRTOWER_PR_DRAFT`。`gh pr merge` 返回错误时重新读取 PR：若已合并则补记状态，若已关闭则记录关闭并抛 `PRTOWER_PR_NOT_OPEN`，否则按最新可合并状态归类（冲突/落后/阻塞/未决）；刷新结果无法归类时再用 `classifyGhMergeMessage()` 兜底识别 up-to-date、冲突与分支保护错误；若 `headSha` 发生变化则抛 `PRTOWER_PR_HEAD_CHANGED`（可重试）；仍无法归类才保留原始错误。每次自动尝试持久化 `autoMergeAttemptedAt`/`autoMergeAttempts` 并清空旧错误；成功后 `recordFixPrMerged()` 写入合并状态并清空 `autoMergeError`/`fixPrMergeError` 等。可重试失败写入 `autoMergeError` 并在后续轮询用 `retryFailed` 重试；确定性错误（仓库/分支/目标分支归属不符、链接不属于任务仓库、非已完成任务、缺少 head、PR 不存在、合并冲突、修复分支落后且不可合并等）标记 `autoMergeTerminal=true` 并记录 `autoMergeTerminalHeadSha=fixPrHeadSha` 与 `autoMergeErrorCode`，不再自动重试。`syncFixPrStates()` 发现修复 PR 的 head 变化时清除旧的手动错误；对因冲突/落后终止的自动合并（`autoMergeErrorCode` 属于 `PRTOWER_PR_CONFLICT`/`PRTOWER_PR_BEHIND`），在 head 变化、可合并状态恢复为 `clean`/`unstable` 且 `mergeable === true`、或当前阻塞变为可重试类型时清除终止标记与错误以恢复尝试；手动合并错误仅在 PR 关闭、合并成功、head 变化，或状态明确恢复为 `clean` 且 `mergeable === true` 时清除，`unknown`/`unstable` 下保留；阻塞类型变化时把持久化错误更新为最新阻塞原因。重新开启开关仍会显式清除终止标记、错误、终止 head 与错误码并重新评估一次。`runAutoMergeSweep` 每处理一个任务前重读实时设置；`saveSettings` 关闭总开关或 `autoMergeFixPr` 时调用 `abortInFlightAutoMerge()` 立即 abort 在途 `gh` 子进程与等待并轮换 `AbortController`（`PRTOWER_AUTO_MERGE_ABORTED`，不计为失败），重新开启后使用新信号继续；`runAutoMergeSweep` 与每次读写前也会重查开关，确保关闭后不再发起新的远端操作。就绪失败重查遇到已关闭 PR 会记录 `fixPrState=closed` 并以 `PRTOWER_PR_NOT_OPEN` 中止，不会继续尝试合并。就绪失败重查、合并命令发出后的全部确认读取与等待都传入或响应 `AbortSignal`，`stop()` 同样调用 `abortInFlightAutoMerge()` 并等待自动合并 sweep 结束再返回。任务已关闭时记录 `fixPrState=closed` 并停止重试。手动合并按钮与 `mergeFixPr` RPC 保持原行为，共用预检；手动失败由 `recordManualMergeFailure()` 写入 `fixPrMergeError`/`fixPrMergeErrorCode`，成功后清空，可在自动合并失败时兜底且任务卡片会持久显示失败原因。

### 工作区共享会话模型（0.2.0）

- `workspaceKeyFor(task)`：优先 `id:<workspaceId>`，否则使用规范化的绝对路径 `path:<...>`。每个工作区在 `workspaceSessions` 中最多保留一个活动共享会话记录，字段包括：`key`、`workspaceId`、`workspacePath`、`workspaceTitle`、`sessionId`、`sequence`（该工作区第几个共享会话，用于标题）、`roundsUsed`（跨任务累计轮次）、`maxRounds`、`agentPreset`、`agentOptions`（解析后的 provider/model/reasoningEffort）、`autoApprove`、`title`、`createdAt`、`updatedAt`、`lastTaskId`。
- 复用条件 `sessionMatchesTask(record, task, effective)`：记录存在且 `sessionId` 非空、`roundsUsed < maxRounds`，并且记录中的 `maxRounds`、`agentPreset`、`autoApprove` 与 `resolveAgentOptions(effective)`（provider/model/reasoningEffort）与当前任务的有效配置一致。权限预设、审查/修复模式可以变化，因为它们会在每次任务开始时经 `applyRuntimePolicy()` 重新应用（`review` 任务强制 `read-only`，且使用 detached worktree）。
- 复用路径（`createSession()` 中 `canReuse`，仅 `kind` 为 `initial` 或 `retry`）：通过 `agents.get(sessionId)` 或 `resumeAgentWith(sessionId, task, settings)`（`agents.resume({ resumeSessionId: sessionId })`，再挂载 Agent 预设 scope）获取同一个 DSH 会话；`applyRuntimePolicy(agent, task, settings)` 把工作目录切到当前任务的隔离 `worktreePath` 并重设权限/审批；初始任务发送 `buildInitialPrompt()`，携带 `round = record.roundsUsed + 1`、`reusedSession: true` 和 `workspaceSessionSequence`，提示中的“共享会话说明”明确历史属于其他 PR、只作上下文，不能沿用旧任务的分支/修改/结论/Draft PR 链接；重试任务发送 `buildSuccessorPrompt(..., { reason:'retry', reusedSession:true })`。发送后同一原子 mutation 更新任务 `roundsUsed`/`roundStartedAt`/`roundStartedEventCount`/`currentSessionId`/`sessionIds`（去重）与 `workspaceSessions[key].roundsUsed`/`lastTaskId`/`updatedAt`。如果 Agent 直到任务完成都没有运行过新任务，则在 `finally` 中释放刚取得的句柄。
- 新建/轮换路径：首次任务、`roundsUsed >= maxRounds`、身份配置不一致、`forceNew`（接力/恢复）、`kind === 'successor'` 或旧共享会话恢复失败（记录 warning 并回退新建）时，释放旧活动会话的 Agent 句柄并删除旧记录，创建新 DSH 会话（`sessionId = prtower-<uuid>`），`attachSession` 绑定原 DSH 工作区，设置工作区级标题 `sessionTitleFor()`（`titlePrefix · workspaceTitle · 会话 sequence`），写入新记录：`sequence = previousSequence + 1`、`roundsUsed = 1`、`maxRounds = settings.maxRounds`、`agentPreset`、`agentOptions`、`autoApprove`。旧会话本身保留在 DSH 会话库中可查。
- 同工作区串行：`startQueued()` 把现有 `running` 任务与本轮已提升任务的工作区键放入 `busyWorkspaces`；同一工作区键的 queued 任务即使还有全局并发额度也会跳过，保证同一时刻只有一个任务操作该共享会话；不同工作区各有独立共享会话，受全局 `maxConcurrentTasks` 约束可并行。
- 任务字段语义：`roundsUsed` 表示共享会话的累计轮次（任务开始时继承，每续一轮或下一任务开始 +1），不是仅本任务轮次；`sessionIds` 为该任务用过的会话 id（同一共享会话复用时去重），`currentSessionId` 为当前共享会话，`previousSessionIds` 记录本任务因轮换/交接用过的旧会话；`handoffCount` 只统计本任务因轮次上限或恢复失败的接力次数。任务完成后 `finishTask()` 仍会 `disposeAgent()` 释放 Agent 句柄，但 `workspaceSessions` 记录保留，下一任务通过 `agents.resume` 恢复同一个 `sessionId`。
- 兼容/迁移：0.2.0 之前的状态没有 `workspaceSessions`，`normalizeState` 默认初始化为 `{}`，现有任务字段保持不变。升级时仍在运行的旧任务由 `adoptRunningTaskSession()` 以其 `currentSessionId`、`roundsUsed` 与任务快照建立活动记录（Agent 可用时同步工作区级标题），后续任务即可复用该会话；旧版已完成的会话不追溯合并，新任务按上述规则新建/复用。降级回 0.1.8 时 `normalizeState` 会忽略未知的顶层 `workspaceSessions` 字段，退回每个任务新建会话；任务与设置数据不会因此被重置。

## 持久化状态

`state.json` 顶层字段：`version`、`settings`、`watches[]`、`tasks{}`、`workspaceSessions{}`、`dismissed{}`、`cache.repos`、`runtime`。`workspaceSessions` 按工作区键保存当前活动共享会话记录（字段见上节）；任务记录的 `roundsUsed` 为共享会话累计轮次，其余 `maxRounds`/`maxHandoffs`/身份配置等仍为任务创建时快照。任务记录保存 PR 元数据、隔离 worktree/分支（仅审查模式 `fixBranch` 为 `null`）、会话 id 链、当前会话、轮次/接力/重试计数、`roundStartedEventCount`、最近摘要、结果摘要、错误、交接记录与修复 PR URL，以及修复 PR 的生命周期字段 `fixPrState`（open/closed/merged）、`fixPrDraft`、`fixPrMergedAt`、`fixPrMergeCommitSha`、`fixPrStateCheckedAt`、`fixPrHeadSha`、`fixPrMergeError`、`fixPrMergeErrorCode` 和自动合并字段 `autoMergeRequestedAt`、`autoMergeAttemptedAt`、`autoMergeAttempts`、`autoMergeError`、`autoMergeErrorCode`、`autoMergeTerminal`、`autoMergeTerminalHeadSha`；同时快照创建时的 `maxRounds`/`maxHandoffs`、`agentPreset`、`permissionPreset`、`reviewPermissionPreset`、`provider`/`model`/`reasoningEffort`、`autoApprove`、`roundTimeoutMinutes`，保证任务执行期间不受全局设置修改影响。`autoMergeFixPr` 是完成后生效的实时开关，不进入任务快照；`getSnapshot()` 还附带运行时字段 `fixPrMerging` 表示该任务当前有合并请求在途。插件状态只包含非敏感元数据；不保存 token。`normalizeState` 会忽略未来版本写入的未知 `settings` 键，避免单个新字段导致整组设置恢复默认；但 0.1.6 等旧版本不认识 `autoMergeFixPr`，降级前需备份并移除该键。

`StateStore.mutate(fn)` 在深拷贝草稿上执行变更，成功写入临时文件并 `rename` 原子替换后才发布内存状态；所有写操作串行，失败不会破坏上一次已提交状态。

## Host RPC

`registerPrTowerRpc` 在 DSH 连接鉴权后的 exact fetch route 上注册：`state`、`refreshRepos`、`catalog`、`workspaces`、`saveSettings`、`addWatch`、`updateWatch`、`removeWatch`、`pollNow`、`cancelTask`、`retryTask`、`mergeFixPr`。每个响应是 `{ type: 'server-response', rpcId, result: { ok: true, value } | { ok: false, error: { code, message, details: {} } } }`；`details` 是 DSH connection RPC 客户端解码失败响应时的必需字段，缺失会被替换成 `connection: invalid server-response failure`。Client 通过 `connection.rpc.call('/api', 'prtower/<action>', payload)` 调用；所有 UI 数据只来自这些接口。

`mergeFixPr` 只接受状态为 `done` 且有 `fixPrUrl` 的任务，并校验 URL 仓库与任务仓库一致、`runtime.mergingTasks` 防并发；通过 `gh api` 读取修复 PR 当前状态（已合并则只补记状态；closed 等非 open 状态拒绝并记录 `fixPrState=closed`），Draft 时调用 `gh pr ready` 后重新读取 PR 的最新状态与可合并性，再由 `mergeBlockerFor()` 检查 `mergeable`/`mergeableState`：`dirty`/`behind` 抛出确定性错误、`blocked`/`unknown` 抛出可重试错误、`draft` 拒绝合并；确认可合并后以刚读取的 `headSha` 作为 `--match-head-commit` 调用 `gh pr merge --merge`（不删分支、不绕过保护），轮询确认 `merged=true` 后把 `fixPrMergedAt`、`fixPrMergeCommitSha`、`fixPrState=merged`、`fixPrHeadSha` 持久化到任务并清空所有合并错误。就绪失败后的重查若发现 PR 已关闭，会记录 `fixPrState=closed` 并抛出 `PRTOWER_PR_NOT_OPEN`，不继续调用合并。`gh pr merge` 调用失败后会刷新 PR：已合并则补记；已关闭记录关闭；其余按最新可合并状态归类，`headSha` 变化时抛出 `PRTOWER_PR_HEAD_CHANGED` 以便后续重试；刷新也失败才退回原始错误。手动失败写入 `fixPrMergeError`/`fixPrMergeErrorCode`，同步到任务卡片并持久化。RPC 路由只暴露手动调用；自动合并由 Host 内部以 `mergeFixPr(taskId, { auto: true })` 复用同一流程，并附加源仓库（`headRepo`）、源分支、目标分支归属校验与可重试/终止错误分类；自动路径把 `AbortSignal` 传给 `GhClient` 的 `getPullRequest`/`markReady`/`mergePullRequest`，停止或关闭总开关/`autoMergeFixPr` 时会立即 abort 在途调用并轮换信号，重新开启后不会残留已中止信号，也不会发起新的远端写操作。每次 `pollAll` 还会对已完成、有修复 PR、且状态不是 closed/merged 的任务执行 `syncFixPrStates()`，把真实 open/Draft/closed/merged 写回 `fixPrState`/`fixPrDraft`/`fixPrHeadSha`；状态同步失败只记日志不影响轮询。`syncFixPrStates()` 检测 head 变化时清除手动合并错误；对冲突/落后的可恢复自动终止，在 head 变化、状态恢复为可合并或阻塞转为可重试时清除终止标记与错误以恢复尝试；手动错误仅在明确 `clean` 且 `mergeable=true` 或 head 变化等已证实恢复时清除。之后 `requestAutoMerge({ retryFailed: true })` 在后台启动 worker，让可重试失败的任务按轮询节奏重试且不延长 `pollAll()` 的 `polling` 占用；`saveSettings` 在重新开启总开关与 `autoMergeFixPr` 时清除终止标记并唤醒 worker；`reconcileAll()` 结束时 `requestAutoMerge()` 启动一次非重试清扫，不阻塞 `tick()` 的排队任务启动，`stop()` 会 abort 并等待在途 sweep。

### Client 交互约定（0.1.3）

- 任务页签按真实状态把卡片分组渲染为独立 section（active = queued/running；attention = blocked/error；done；cancelled），每组有标题与卡片数量；筛选 chip 只保留对应分组，配合多关键词 AND 搜索；筛选结果为空时显示清除筛选入口。客户端测试覆盖混合状态任务的分组归属、顺序、数量与逐项筛选可见性。
- 时间戳统一由 `relativeTime()` 渲染为相对时间，并通过 `title` 提供完整本地时间；路径由 `shortPath()` 省略为最后两级并在 `title` 保留原路径。
- 所有确认操作由 `confirmState` 驱动同一个 `role="alertdialog"`、`aria-modal="true"` 的居中模态框；遮罩点击与 Esc 取消，初始焦点在取消按钮。设置页通过归一化比较 `draft` 与已保存 `settings` 得到 `settingsDirty`；未保存时页脚显示警告并启用保存，带脏状态切换页签需经过确认（继续编辑 / 放弃并离开）。
- 添加仓库表单禁用已监控仓库、显示已选择摘要与禁用原因；清空搜索提供独立按钮。空监控列表提供 CTA 与三步前置条件；监控卡片可把仓库名写入任务搜索并跳到任务页签。
- 顶部状态在启用但无 enabled watch 时显示“未监控”；全部暂停时显示横幅；`runtime.lastPollError` 显示为带“立即轮询/重试”按钮的全局错误横幅。

`catalog` 优先调用 `modelController.catalog()`；当 Web 组合省略 settings/model controller 或返回空组时，退回直接读取 `llm.listProviders()` / `listModels()` / `resolveModelInfo()` 组装 provider 分组与推理强度列表。

## 安全边界

- **凭证**：`GhClient` 调用 `gh` 时使用清理后的环境（去除 `DSH_*` 及名字含 `KEY/PASSWORD/SECRET/TOKEN` 的变量），凭据只来自 `gh` 自己的配置/keyring。
- **只读模式**：`mode === 'review'` 的任务在创建/恢复会话时强制使用 `read-only` 预设（设置校验拒绝任何其他 `reviewPermissionPreset` 值，UI 不再提供可放宽的选择），提示同时禁止文件/Git/GitHub 写操作；使用 detached HEAD worktree，不创建分支；模式在任务创建时固定，不能在 prompt 中改变。
- **修复边界**：提示禁止 Agent 推送目标分支、force push、合并 PR、开启自动合并；分支名由插件预创建（`fixBranchPrefix`），修复 PR 必须 Draft。注意默认 `review-fix` 权限为 `danger-full-access` + `autoApprove`，提示词不是强制权限边界：Agent 仍可运行已登录的 `gh`，可被提示注入诱导。Host 的合并路径只由用户确认或开启 `autoMergeFixPr` 后由自动 worker 发起，并另行校验 PR 归属；需要真正隔离时请使用仅审查模式、更严格沙箱、独立低权限 GitHub 身份或分支保护。
- **防自循环**：分支前缀、标题前缀、跳过标签、已知修复 PR URL 四重过滤。
- **修复 PR 合并（手动确认 + 可选自动）**：手动路径由 `mergeFixPr` RPC 触发，前提是用户在任务卡片点击“合并修复 PR”并在居中确认框确认；目标只能是该任务的 `fixPrUrl` 所在仓库的 PR，Draft 先 Ready 并重新读取 PR，尊重 GitHub 分支保护与必需检查；失败原因用清晰中文返回并持久化到任务卡片，PR 可合并状态恢复或 head 更新后旧错误自动清除。自动路径需显式开启 `autoMergeFixPr`（默认关闭），只处理开启后以 DONE 完成且带 `autoMergeRequestedAt` 的任务，要求任务处于审查并修复模式，要求 PR 源仓库就是任务仓库（拒绝 fork 的同名分支）、`headBranch === task.fixBranch`、`baseBranch === task.baseBranch` 且目标分支非空；同样尊重分支保护、必需审核与必需检查。合并前预检 `mergeable`/`mergeable_state`：`dirty`（合并冲突）与 `behind` 且 `mergeable=false`（或 `gh pr merge` 报分支未保持最新）记录为确定性终止错误并停止自动重试，提示更新修复分支/解决冲突；`behind` 但 `mergeable=true` 仍调用 `gh pr merge` 由仓库保护规则裁决；`blocked`（分支保护/必需检查/必需审核未满足）与 `unknown`（状态计算中）按轮询重试；`draft` 拒绝并提示；`gh pr merge` 失败后刷新归类并可用错误文本兜底识别，head 中途变化抛出可重试的 `PRTOWER_PR_HEAD_CHANGED`。手动失败持久化到任务卡片，并在明确恢复为 `clean` 且 `mergeable=true`、head 更新、关闭或合并成功后清除，`unknown`/`unstable` 下保留；阻塞类型变化时更新为最新阻塞原因。修复 PR 的 head 更新、可合并状态恢复或重新开启开关后，终止的冲突/落后任务会恢复自动尝试；其他确定性终止需手动处理或重新开启开关；插件不会自动解决冲突或自动更新分支。关闭开关或 `stop()` 后在下一个远端写操作前中止，历史任务和仅审查任务不会自动合并。仅 `mergingTasks` 锁同时保护手动与自动路径，同一任务并发合并请求被拒绝。
- **监控前置校验**：`addWatch` 先校验重复仓库与目录确实为 Git 仓库，通过后才调用 `workspaceRegistry.create`，失败不产生孤儿 DSH 工作区。
- **轮询调度**：`pollAll()` 自身维护 `lastPollAttempt`；`addWatch`、重新启用监控、保存设置统一走 `requestPollIfActive()`（仅在总开关和至少一个监控启用时触发），避免定时器与手动/配置操作造成紧邻的重复 GitHub 请求。
- **共享会话的上下文边界**：同一工作区的多个 PR 共用一个 DSH 会话，历史消息中会保留之前 PR 的审查/修复内容；不同信任边界的项目不应绑定到同一工作区。`buildInitialPrompt()` 在每个新任务中注入“共享会话说明”，声明历史仅作上下文且不得沿用旧任务的分支、修改、结论或 Draft PR 链接；`applyRuntimePolicy()` 每次重新切换 worktree 并重设权限/审批，review 任务强制只读，降低旧上下文诱导误操作的风险，但提示词本身不是强制权限边界。
- **模型可见内容**：交接摘要、轮次提示、PR 元数据全部写入会话 user 消息（落在 Session log 中）；插件自有状态仅是调度缓存。Agent 的最终状态是显式协议行，缺失按继续处理并在下一轮提醒。
- **超时与上限**：轮次数、接力次数、并发数、单轮超时、轮询区间都有硬边界；任务预算在创建时快照，后续修改全局设置不影响已存在的任务。

## 测试分层

- `node --test`：零依赖单元测试，使用 `test/helpers/fake-env.js` 提供假 DSH 服务、假 gh/git、假模型目录，覆盖轮询幂等与过滤、控制器错误、提示协议、设置校验/状态恢复（含忽略未来版本的未知设置键）、worktree 参数、会话创建参数、工作区共享会话复用与 worktree 切换、跨 PR 累计轮次满 50 后的会话轮换/接力、执行身份配置变化轮换、同工作区串行/不同工作区并发、旧状态运行任务接管、复用失败回退、只读权限重设、轮次推进、达到上限交接、额度耗尽、超时取消、重试（复用共享会话）、取消、重启恢复、手动合并修复 PR（含冲突/落后/阻塞/未决/仍为 Draft 的分类提示、`behind` 且 `mergeable=true` 交由 GitHub 裁决、失败持久化及 `unknown`/`unstable` 保留与 `clean` 恢复后清除）、自动合并修复 PR（成功、失败重试、开关关闭/在途关闭、历史任务不回溯、源仓库/源分支/目标分支归属校验、终止错误不重试含 PR 不存在、冲突/落后终止与 head 更新或状态恢复后自动恢复、阻塞/未决重试、Draft 标 Ready 后重新预检、合并期间 head 变化重试、重启恢复、慢合并非阻塞、stop 等待与中止含确认读取与就绪重查、仅审查任务不合并）、AbortSignal 透传、catalog 回退、Client 模块启动与中英文词典一致性。
- 真实集成：在专用 DSH 实例（32197 的 `dsh-rc-workhub` web 实例）上安装，验证面板渲染、GitHub CLI 仓库列表、监控绑定、合入 PR 自动建会话（仅审查）、自动修复并生成 Draft PR、修复 PR 合并不自触发。真实集成不写在单元测试里，也不应在用户正在使用的桌面 profile 中执行。
