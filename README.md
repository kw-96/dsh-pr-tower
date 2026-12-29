# PR 防护塔（dsh-pr-tower）

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**PR 防护塔**是 DeepSeek Harness（DSH）插件。它在后台监测你选定的 GitHub 仓库：一旦有新的 PR 合入，就在目标 DSH 工作区的**共享防护塔会话**中发起任务（同一工作区复用一个 DSH 会话处理多个 PR，每个 PR 仍使用独立的隔离 Git worktree 与任务分支），由配置的模型和推理强度驱动，按“代码库 → 静态检查 → 验证证据 → 少量文字规则 → 人工判断”的顺序完成审查、优化、修复与验证；共享会话累计达到 50 轮仍未完成当前任务时，自动新建下一个会话并携带交接摘要继续。

> 当前版本：**0.3.3**，`engines.dsh` 声明范围为 **`>=0.1.7-rc.2 <0.5.0-0`**（基于旧版官方包 API 面核对）。支持 DSH 0.4 的 Workspace 环境 API（`workspaceRegistry.environments.mainDirectory`，兼容旧版 `Workspace.path`）；当前实机验证基线为 **DSH 0.4.0-rc.1 与 0.3.0-rc.2**；0.1.7-rc.2 至 0.2.x 为向后兼容模式，由 API 对照与单元测试覆盖，未逐版本实机验证，部署前请在目标 DSH 版本测试。插件不修改 DSH 核心代码，装进 profile 后即作为一个独立 sidebar 面板工作。

![PR Tower icon](icon.svg)

## 功能

- **本机 GitHub 凭证**：只通过宿主机的 `gh` CLI 访问 GitHub，使用 `gh` 自己保存的 keyring / 配置文件；插件不读取 token，状态文件、配置、会话和浏览器里都不会出现 token。
- **仓库选择**：在面板里搜索 GitHub 仓库，绑定一个已有的 DSH 工作区，或输入任意绝对路径的本地目录（自动注册成 DSH 工作区）。
- **后台监测**：按可配置的间隔（默认 120 秒）轮询所选仓库的新合入 PR；只处理启用监控之后合入的 PR，避免回填历史数据；持久化去重。
- **每 PR 一个隔离 worktree**：基于准确合入提交创建独立 worktree，不碰用户当前 checkout。审查并修复模式创建独立任务分支；仅审查模式使用 **detached HEAD**，不创建任何分支。同一 PR 的接力会话继续使用同一个 worktree（修复模式沿用同一分支）。
- **工作区共享会话与累计轮次**：同一 DSH 工作区复用一个共享 DSH 会话依次处理多个 PR 任务，任务开始时自动切到该 PR 的隔离 worktree 并重新应用权限/审批策略；会话标题形如 `PR 防护塔 · 工作区名 · 会话 1`。共享会话累计轮次持久化记录在 `workspaceSessions`，满 `maxRounds`（默认 50）后新建下一个会话（`会话 2`、`会话 3`…）。同一工作区的任务串行执行，不同工作区可并行处理；模型/提供方/推理强度/Agent 预设/自动同意/轮次上限等执行身份配置变化时，后续任务会使用新会话；审查模式切换会重新应用只读权限。
- **五层防护塔工作法**：内建审查/修复提示约定：根因与架构优先、运行确定性检查、以可复核的验证证据为准、最少文字规则、无法判断时交还人工；修复必须补回归测试并运行相关检查，只开 Draft PR，默认不自动合并。
- **任务列表手动合并修复 PR**：已创建修复 PR 的任务卡片在可合并时显示“合并修复 PR”按钮；点击后在居中确认框确认，Host 会通过本机 `gh` 将 Draft 标记为 Ready，并锁定刚检查的 head 提交执行 `gh pr merge --merge`。合并成功后卡片显示“修复 PR（已合并）”与合并时间、按钮消失；合并前会检查 GitHub 可合并状态，冲突、修复分支落后、被分支保护阻塞、状态未决、仍为 Draft 或合并期间 head 变化时给出明确中文说明并持久化到任务卡片，修复 PR 更新后自动清除旧错误。合入的修复 PR 因分支前缀由自循环防护跳过，不会再触发新任务。
- **自动合并修复 PR（可选开关）**：设置中的 `autoMergeFixPr` 默认关闭。开启后，任务以 DONE 完成并报告修复 PR 时，Host 在后台自动执行与手动按钮相同的合并流程：Draft 先标 Ready 后会重新读取可合并状态，再锁定刚检查的 head 合并，仍尊重分支保护与必需检查。自动路径额外校验 PR 必须来自任务仓库本身（拒绝 fork）、源分支等于任务修复分支、目标分支等于任务目标分支；仅对开启期间完成的审查并修复任务生效，历史已完成任务和仅审查任务不会自动合并。合并冲突（`dirty`）以及 GitHub 判定为不可合并的落后分支（`behind` 且 `mergeable=false`，或 `gh pr merge` 因分支未保持最新被拒绝）不再直接转人工，而是在 `maxConflictRepairs`（默认 2 次）预算内自动启动 Agent 冲突修复轮次：在原隔离 worktree 中 fetch 并把最新目标分支合并进原修复分支、解决冲突、运行验证并以普通 push 更新原修复 PR，修复轮 DONE 后自动重试合并；旧版本遗留的终态冲突任务也会在升级后自动补启动修复。预算耗尽、自动冲突修复关闭（`maxConflictRepairs=0`）或 Agent 报告无法解决时，停止自动重试并在卡片显示“合并受阻”/需人工原因；修复 PR 的 head 被外部更新、可合并状态恢复为 `clean`/`unstable` 或重新开启开关后仍会自动恢复尝试；若 GitHub 仍报告 `mergeable=true`，落后分支会照常尝试合并，由仓库的分支保护规则裁决。被分支保护阻塞（`blocked`）或状态未决（`unknown`）按轮询重试；合并命令期间 head 变化会基于新提交重试；分支/仓库归属不符、PR 不存在等确定性错误停止自动重试，仍可手动处理。后台合并不阻塞轮询、任务推进与排队任务启动。
- **自动解决合并冲突**：自动合并遇到 `dirty` / `behind` 不可合并时，不会新建修复 PR，而是把原任务重新排入队列并在同一工作区共享会话、同一隔离 worktree 与同一修复分支上发送冲突修复提示：要求 `git fetch <remote> <baseBranch>` 后执行 `git merge --no-edit FETCH_HEAD` 整合最新目标分支、逐个解决冲突、运行检查、提交并普通 `git push` 原修复分支；禁止 force push、rebase、修改目标分支、创建新 PR 或合并 PR。若冲突修复中途达到共享会话轮次上限，接力新会话仍保留冲突修复指令、交接摘要与真实 Git 摘要；提示中不使用 force push 或创建新 PR。Agent 输出 DONE 后自动合并 worker 再次检查并合并；若 Agent 输出 CONTINUE 则下一轮继续使用冲突修复提示；`conflictRepairCount` 记录次数与 `maxConflictRepairs` 预算，预算耗尽后维持“合并受阻”并需人工处理。Agent 无法解决时输出 BLOCKED，任务进入“需处理”。修复 PR 未 merged 的任务在列表中显示“待合并”“合并受阻”或“修复 PR 未合并”，不会显示“已完成”；只有修复 PR 已 merged（或任务本就无需修复 PR/仅审查）才归入“已完成”。
- **修复 PR 状态自动同步**：每次轮询会用修复 PR 的真实状态更新任务（open / Draft / closed / merged）。已关闭的 PR 只显示“修复 PR（已关闭）”链接，不再出现“合并修复 PR”按钮；在 GitHub 上被合并的修复 PR 会自动补记合并时间并隐藏按钮。合并接口发现 PR 已关闭时也会立即回写状态，错误提示后按钮自动消失。
- **50 轮接力**：共享会话累计达到 `maxRounds`（默认 50）轮且当前任务仍未完成时，解析交接摘要并为该工作区新建下一个会话继续当前任务；接力次数上限可配置（默认 2 次），超过则任务转入“需人工”。若第 50 轮已完成，则下一个新任务自动使用新会话、轮次从 1 开始。
- **合并后自动清理**：修复 PR 被合并后（手动合并、自动合并或轮询发现外部已合并），插件在后台单飞 worker 中清理该任务对应的隔离 worktree、本地 `pr-tower/fix-…` 分支与远端分支，不阻塞轮询与合并响应；历史遗留的已合并任务也会在后续轮询中自动补清理。只有确认 worktree 没有任何未提交/未跟踪改动（含子模块内的改动）、工作区/本地分支/远端分支的 HEAD 与已合入 PR 的 head 一致、且解析符号链接后的真实路径仍在插件管理目录内时才删除；**被 `.gitignore` 忽略的文件（如 `.env`、本地笔记、`node_modules`、构建产物，含已初始化子模块内的 ignored 文件）默认会保留整个 worktree 并在任务卡片显示原因**，如需同时释放这部分空间可在设置中显式开启 `cleanupIgnoredArtifacts`（默认关闭）。HEAD 不一致、缺少合并证明时保留工作区；网络/读取等瞬时错误会记录为可重试错误并在后续轮询继续尝试。未合并、已关闭、失败或未完成的任务不会自动清理。
- **自循环防护**：自动跳过由 PR Tower 自己创建的修复分支（默认前缀 `pr-tower/fix-`）、标题以 `[PR Tower]` 开头的 PR、带跳过标签的 PR，防止修复 PR 再次触发审查形成无限循环。
- **可观测面板**：侧栏“PR 防护塔”入口；监控、任务、设置三个页签；显示轮询状态、GitHub CLI 就绪状态、每个任务的共享会话累计轮次、接力次数、结果摘要、修复 PR、会话链接；可取消、重试、立即轮询；可在页面里编辑全部配置。
- **任务分组筛选与搜索**：任务页签将列表按实际状态分为“进行中 / 待合并 / 需处理 / 已完成 / 已取消”五个带计数的分组：进行中 = queued/running 或正在自动解决冲突；待合并 = Agent 已产出修复 PR 但尚未 merged（含等待自动合并或等待手动合并）；需处理 = blocked/error、自动合并受阻/预算耗尽，或修复 PR 已关闭未合并；已完成 = 任务真正完成且没有未合并修复 PR（修复 PR 已 merged，或本就无需创建修复 PR / 仅审查无修复 PR）；已取消 = cancelled。同时提供对应计数筛选和关键词搜索；分组标题与卡片数量严格对应，筛选只显示对应分组，无匹配结果时给出空状态与一键清除筛选。时间使用相对显示并在悬停时给出完整时间，长路径省略中间部分并保留完整路径提示。
- **更安全的表单反馈**：删除监控、取消任务、离开未保存的设置统一使用居中确认框（支持 Esc 取消并把初始焦点放在安全按钮）；设置页显示“有未保存的更改 / 已保存”，未修改时不会重复提交，带未保存更改切换页签会先确认。
- **清晰的空状态与状态提示**：没有监控仓库时在空状态直接提供“添加第一个监控仓库”和前置条件说明；启用但无有效监控时顶部状态显示“未监控”，所有监控暂停时给出提示；最近一次轮询失败会显示错误横幅与立即重试按钮。
- **更易懂的配置与添加流程**：预设/权限选项显示中文友好名称与当前权限说明；添加仓库时已监控仓库不可再选并标注“已监控”，显示“已选择”摘要、按钮禁用原因提示与搜索清除按钮；监控卡片提供“查看任务”直达该仓库的筛选结果。
- **重启与资源回收**：运行中的任务在 DSH Host / 插件重载后恢复原共享会话继续（包括在准备 worktree 阶段被中断的任务会重新入队）；旧版本遗留的运行中任务会自动接管到 `workspaceSessions`；任务完成、失败、取消或接力后 Agent 句柄及时释放，共享会话记录保留，下一个任务自动恢复同一 DSH 会话；旧版本遗留的共享会话不可恢复时自动新建并轮换。
- **任务配置快照**：模型/提供方/推理强度、Agent 预设、权限/审批、轮次/接力上限、单轮超时在任务创建时固定，之后修改全局设置不会改变已创建任务（含恢复后的会话）的行为；同一工作区只有执行身份配置（Agent 预设、解析后的模型/推理强度、自动同意、轮次上限）一致时才复用共享会话，否则为后续任务新建会话。

## 安装

### 方式一：直接安装本地目录（推荐，适合自用与测试）

将整个目录放在 DSH 宿主机可读的位置，然后在 **Plugins → Add plugin** 里填入该目录的绝对路径，或使用 DSH CLI 把目录加入目标 profile。

> 本插件没有 npm 依赖，无需运行 `npm install`。Host 端只需要 Node 内置模块与系统里的 `gh`、`git`。

手动安装到某个 profile 时，插件包本身的名字是 `dsh-pr-tower`，在 `cordis.patch.yml` 里插入一行即可（包内含）：
```yaml
- id: dsh-pr-tower
  name: 'dsh-pr-tower'
```

### 方式二：从 DSH 插件市场或 GitHub 安装

- **DSH 插件市场（dshmarket）**：安装 `dshmarket` 后，在市场的“发现”中搜索 **PR 防护塔** 或 `dsh-pr-tower`，按卡片提示安装。
- **npm 包**：在 **Plugins → Add plugin** 中填入 `dsh-pr-tower@0.3.3`（或 `dsh-pr-tower` 获取最新版），或执行 `dsh plugin --profile <profile> add dsh-pr-tower@0.3.3`。npm 新包初发时同步可能有几分钟延迟；如遇镜像未同步可先用下面的预构建包。
- **预构建包**：从 [GitHub Release v0.3.3](https://github.com/kw-96/dsh-pr-tower/releases/download/v0.3.3/dsh-pr-tower-0.3.3.tgz) 下载 `dsh-pr-tower-0.3.3.tgz`，在 **Plugins → Add plugin** 中填入该 `.tgz` 地址或本地路径，或执行 `dsh plugin --profile <profile> add <tgz 地址或路径>`。
- **GitHub 源码**：仓库地址为 `https://github.com/kw-96/dsh-pr-tower`，可用 `dsh plugin --profile <profile> add github:kw-96/dsh-pr-tower` 安装（本插件零 npm 依赖、无需构建）。

> **重要：请只在用于测试/运行的目标 DSH 实例上安装，不要在正在使用的其他桌面端 profile 上随意安装未经验证的插件。**

## 前置条件

1. **DSH `>=0.1.7-rc.2 <0.5.0-0`**（`engines.dsh` 声明范围；包含 0.1.7-rc.2 起的 0.1.x、全部 0.2.x、0.3.x、0.4.0-alpha/rc 与后续 0.4.x，不包含 0.5.0 及更早于 0.1.7-rc.2 的版本）。0.1.7-rc.2 起才具备本插件依赖的 `agents`、`workspaceRegistry`、`agentPresets`、`permissionPresets`、`sessionTitle`、`connection.fetch` 等 Host/Client 接口，因此没有照抄 `>=0.0.1-rc.1`。该范围按官方包 API 面核定；当前实机验证基线为 0.4.0-rc.1 与 0.3.0-rc.2，旧版兼容路径未逐版本实机验证。
   - **DSH 0.2.1-alpha.2 及以上**：保持共享会话路径，包括同工作区共享会话、切换 worktree、跨任务累计轮次与接力（0.3.0-rc.2 实机验证）。DSH 0.4 移除了 `Workspace.path`，插件改从 `workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId)` 读取工作区目录，并兼容旧版 `Workspace.path`（0.4.0-rc.1 实机验证；0.2.x 未逐版本实机验证）。
   - **DSH 0.1.7-rc.2 至 0.2.1-alpha.1（旧版兼容模式，单元测试覆盖）**：这些版本还没有 `workingDirectory` 服务，Session 的 `header.cwd` 固定。插件会为每个任务新建独立 Session 并把 `cwd` 直接设为该任务的隔离 worktree，任务结束/重试仍可正常运行；因旧版 workspace 注册表只接受位于 workspace 根目录的 Session，旧版不会把该 Session 挂入 workspace 会话列表（`attachSession`），也不会跨任务复用共享会话或累计轮次。从更早插件版本遗留的运行中任务如仍指向 workspace 根目录 Session，协调时会取消旧 Agent 并迁移到隔离 worktree 的新 Session（该安全迁移不受 `maxHandoffs` 接力额度限制，仍计入 `handoffCount`；普通轮次接力仍遵守预算）。模型目录 `modelController` / `agentDefaultModel` 为可选增强，缺失时沿用 DSH 默认模型。
   - 本包未声明 DSH peerDependencies；不同历史 DSH 版本的插件管理器对 `engines.dsh` / peerDependencies 的检查与拒绝行为不同，未在全部历史版本实机验证，安装时如遇兼容性判定请以目标版本实测为准。
2. **宿主机已安装并登录 GitHub CLI**：
   ```sh
   gh auth login
   gh auth status
   ```
   推荐使用 keyring 凭据存储；插件不会转发 `GH_TOKEN`、`GITHUB_TOKEN` 等环境变量给 `gh`，所以请确保 `gh auth status` 本身已通过。访问私有仓库与 push 修复分支需要 `repo` scope；创建修复 PR 还需要目标仓库的写权限。
3. **本地已安装 Git**，绑定的工作区目录是一个 Git 仓库根目录（或其中的目录），且有可用的 `origin` 远端和对应 GitHub 仓库。
4. **模型可用**：DSH 中已登录/配置可路由的模型；在设置页可选择明确 provider/model/reasoning effort，或跟随 DSH 默认模型。

## 快速开始

1. 在目标的 DSH 实例安装并启用 `dsh-pr-tower`。
2. 打开左侧栏的 **PR 防护塔**。
3. 在“监控仓库”页签点击“添加监控仓库”。首次打开会自动通过 `gh repo list` 拉取当前账号可访问的仓库。
4. 选择一个仓库，并在“对应的 DSH 工作区”里选择已有工作区（或输入一个绝对目录路径并让它成为工作区），需要时填写目标分支过滤（如 `main`），点击“添加”。
5. 之后在该仓库合入新 PR，插件会在一个轮询周期内发现它，自动创建任务并在目标工作区的共享会话中启动审查（同一工作区多个 PR 依次复用同一会话，每个任务仍切到自己的隔离 worktree）。任务页签可以查看共享会话累计轮次、会话链接、结果摘要与修复 PR。
6. 在“设置”页签配置模型、推理强度、执行模式（仅审查 / 审查并修复）、轮询间隔、轮次上限与接力上限等。

## 配置说明

设置保存在 `$DSH_HOME/pr-tower/state.json`（可用插件行 `config.stateDir` 覆盖目录），面板保存时原子写入。所有字段都会做范围校验。

| 字段 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关。关闭后不轮询、不启动排队任务；运行中的会话仍被跟踪。 |
| `mode` | `review-fix` | 新任务默认模式：`review-fix`（审查并修复）或 `review`（仅审查，强制只读预设）。任务创建时固定该模式。 |
| `pollIntervalSeconds` | `120` | 轮询间隔，10–3600 秒。 |
| `provider` / `model` | `''` / `''` | 显式模型选择；两者同时为空时跟随 DSH 默认模型。 |
| `reasoningEffort` | `''` | 推理强度 id（来自 `modelController.catalog()`）；空串表示跟随模型默认。 |
| `agentPreset` | `standard` | DSH Agent 预设 id。 |
| `permissionPreset` | `danger-full-access` | 审查并修复模式的权限预设。无人值守要执行测试、git push、gh，通常需要完整权限；只在可信仓库使用。 |
| `reviewPermissionPreset` | `read-only` | 固定为 `read-only`，其他值会被设置校验拒绝；仅审查模式不可放宽写权限。 |
| `autoApprove` | `true` | 自动把会话内工具审批设为 `never`，避免后台会话卡在询问上。 |
| `autoMergeFixPr` | `false` | 自动合并修复 PR 的开关。开启后，任务完成并报告修复 PR 时自动把 Draft 标为 Ready、重新检查可合并状态并合并刚检查的 head；仅对开启后完成、且修复 PR 属于本任务仓库/分支/目标分支的任务生效，仍尊重分支保护与必需检查。冲突、GitHub 判定不可合并的落后分支在 `maxConflictRepairs` 预算内自动启动 Agent 冲突修复并重试合并，预算耗尽或关闭自动解决时停止自动重试并提示处理（后续 head 更新、可合并状态恢复或重新开启开关后恢复尝试）；归属不符、PR 不存在等确定性失败停止自动重试并提示处理；`mergeable=true` 的落后分支仍交由 GitHub 裁决；被分支保护阻塞或状态未决时按轮询重试。 |
| `cleanupIgnoredArtifacts` | `false` | 合并后自动清理 worktree 时是否同时删除被 `.gitignore` 忽略的文件/目录（如 `node_modules`、构建产物，也可能包含 `.env`、本地笔记等）。默认 `false`：检测到任何 ignored 文件就保留整个 worktree 并显示原因；显式开启后才会连同 worktree 一并删除这些 ignored 文件，并重新尝试清理此前因 ignored 文件而保留的已合并任务。 |
| `maxRounds` | `50` | 工作区共享会话的累计轮次上限；同一工作区的多个 PR 任务共用该计数，达到上限时新建下一个共享会话。若第 50 轮当前任务未完成则交接继续；若已完成则下一个任务使用新会话。修改后因与现有会话预算不一致，后续任务会新建会话。 |
| `maxHandoffs` | `2` | 每个任务因共享会话到达轮次上限而创建的接力会话数上限（默认最多 2 次交接、共 3 个会话）；超过则任务转入“需人工”。旧版 cwd 安全迁移不受此额度阻塞，但仍计入交接次数。 |
| `maxConflictRepairs` | `2` | 自动合并遇到合并冲突或 `behind` 且不可合并时，最多自动启动多少次 Agent 冲突修复轮次；每次会在原有隔离 worktree/修复分支上整合目标分支、解决冲突、验证并普通 push 更新原修复 PR，随后自动重试合并。默认 2 次；设为 0 关闭自动冲突修复并沿用人工处理。耗尽后任务转为“需处理/合并受阻”并显示原因。 |
| `maxConcurrentTasks` | `1` | 全局最大并发运行任务数（1–5）；同一工作区的任务始终串行复用同一个共享会话，不同工作区可并行。 |
| `roundTimeoutMinutes` | `30` | 单轮超时；超时会被取消并标记失败，允许重试。 |
| `ghCommand` | `gh` | gh 可执行文件名或绝对路径（例如 `/home/user/.local/bin/gh`）。 |
| `gitCommand` | `git` | git 可执行文件名或绝对路径。 |
| `remote` | `origin` | 本地仓库远端名。 |
| `fixBranchPrefix` | `pr-tower/fix-` | 修复分支前缀；带此前缀的 PR 不会触发新任务（自循环防护）。 |
| `skipLabel` | `pr-tower:skip` | 带此标签的 PR 不触发任务。 |
| `titlePrefix` | `PR 防护塔` | 自动创建的工作区共享会话标题前缀（标题形如 `PR 防护塔 · 工作区名 · 会话 1`）。 |

**每个监控项的字段**：`repo`（`owner/name`）、`workspaceId` / `workspacePath`、`branch`（空 = 所有目标分支）、`since`（开始时间；首次扫描只处理该时间之后合入的 PR）、`enabled`。

插件行配置（`cordis.patch.yml` 的 `config`，可选）：
```yaml
- id: dsh-pr-tower
  name: 'dsh-pr-tower'
  config:
    stateDir: /path/to/pr-tower-state   # 默认 $DSH_HOME/pr-tower
    repoLimit: 300                       # gh repo list 上限
```

## 工作方式

### 五层防护塔如何落到插件里

1. **代码与架构**：在隔离 worktree 中工作；Agent 被要求先读合入提交的 diff 和相关上下文，优先根因与架构/API 约束，避免无效风格改动。
2. **静态分析**：要求运行仓库已有的 lint / 类型检查 / 测试；修复必须补回归测试或可执行约束。
3. **验证证据**：所有结论必须来自实际工具结果（命令输出、测试、截图等）。
4. **少量文字规则**：插件只给一份精简的审查/修复与交接协议；不鼓励堆叠 `AGENTS.md`。
5. **人工判断**：无法确定、缺凭据/依赖或需要产品决策时，Agent 输出 `BLOCKED`，任务变为“需人工”；修复 PR 默认是 Draft，插件默认不自动合并；只有用户明确点击任务卡片的“合并修复 PR”按钮并确认，或提前开启“自动合并修复 PR”开关后，插件才会按安全合并流程合并该任务的修复 PR。默认的 `review-fix` 模式需要完整权限，**对不可信仓库请先用 `review` 模式**。

### 轮次与接力协议

每轮 Agent 回复末尾必须输出：
```text
PR_TOWER_STATUS: CONTINUE | DONE | BLOCKED
PR_TOWER_SUMMARY: 一句话摘要
PR_TOWER_FIX_PR: https://github.com/owner/repo/pull/123   # 创建修复 PR 时可选
```
- 初始提示计入共享会话的累计轮次；同一 DSH 工作区的多个 PR 任务依次复用同一个共享会话，每个任务的第一条提示会按会话累计轮次编号（例如 `3/50`），并提示会话历史中的其他 PR 仅作上下文，不得沿用到当前任务；每次切换任务都会把共享会话的 `working directory` 切到该任务自己的隔离 worktree 并重新应用权限/审批。每轮结束（Agent 空闲）后，插件解析最后一个 assistant 消息：
  - `DONE` → 任务完成；`BLOCKED` → 任务转“需人工”；
  - `CONTINUE`/缺失/其他 → 同一个共享会话自动发送下一条继续提示，共享会话累计轮次 +1；
  - 达到 `maxRounds` 时：如果还不是 `DONE`/`BLOCKED`，插件解析最后一轮里的 `PR_TOWER_HANDOFF_BEGIN … PR_TOWER_HANDOFF_END` 交接块，结合 `git status`、`git log`、`git diff --stat` 的真实输出，为该工作区新建下一个共享会话（`会话 2` 等）继续同一个 worktree / 分支；旧会话保留可查，当前任务接力计数 +1。如果第 `maxRounds` 轮已经 `DONE`/`BLOCKED`，下一个新任务自动使用新会话、累计轮次从 1 开始。
  - 交接次数超过 `maxHandoffs` → 任务转“需人工”，不再无限续命。
- 重试任务优先复用该工作区当前的共享会话（会重新注入任务摘要/工作区 Git 状态）；若共享会话已满、执行身份配置变化或不可恢复，则自动新建下一个会话。同一工作区同时最多运行一个任务；不同工作区使用各自的共享会话。
- 仅审查模式的任务固定为只读权限，提示中禁止一切写文件、提交、推送和 GitHub 写操作；它的输出是审查报告与修复建议。
- 审查并修复模式允许 Agent 在当前任务分支修改、补测试、运行检查；完成后可以 `git push -u origin <任务分支>` 并用 `gh pr create --draft ...` 创建 Draft PR。插件明确禁止 Agent push 目标分支、force push、合并 PR、开启自动合并。

### 判定与去重

- 使用 `gh api search/issues` 按仓库查询 `is:pr is:merged merged:>=YYYY-MM-DD` 的 PR，再对每个候选调用 `gh api repos/<owner>/<repo>/pulls/<n>` 读取权威的 `merged`、`merged_at`、`merge_commit_sha`、分支和标签字段。
- 只处理合入时间不早于监控项 `since` 的 PR；搜索日期会向前多取 2 天以避免时区/索引延迟，然后用 `merged_at` 精确过滤。
- 幂等键：`repo#PR编号@mergeCommitSha`；同一仓库同一 PR 不会重复创建任务。
- 以下 PR 自动忽略并记为 dismissed（不重复拉取）：非 merged、早于 `since`、目标分支不匹配、修复分支前缀、`[PR Tower]` 标题、跳过标签、已知的修复 PR URL。
- GitHub Search API 有速率限制；单个仓库轮询失败只记录错误，不会让其他仓库停止。

## 安全与边界

- **凭证**：只调用宿主机 `gh`；子进程环境会移除 `DSH_*` 以及名字含 `KEY/PASSWORD/SECRET/TOKEN` 的变量，确保 `gh` 使用自己的 keyring/config 凭据，不从环境变量偷取或泄露 token。插件**不读取** `gh auth token`，不把 token 写入状态文件或发给 Client。
- **Git 执行加固**：插件调用 Git 时同样清除 `DSH_*`、含 `KEY/PASSWORD/SECRET/TOKEN` 的环境变量以及外部 `GIT_CONFIG_*`/`GIT_DIR` 等覆盖；所有命令关闭 hooks 与 fsmonitor，worktree 检出时逐项禁用已配置的 clean/smudge/process filter，避免仓库配置借插件执行任意程序或读取宿主机环境。
- **文件系统**：状态只在 `$DSH_HOME/pr-tower/` 下；隔离 worktree 在 `$DSH_HOME/pr-tower/worktrees/<repo>-<pr>-<sha>/`；修复模式分支名为 `pr-tower/fix-<pr>-<sha>`，仅审查模式为 detached HEAD（不建分支）。
- **只读模式**：`review` 任务强制使用 `read-only` 权限预设（不可通过设置放宽），使用无分支的 detached HEAD worktree，并在提示中禁止文件、Git、GitHub 写操作。
- **提示注入**：PR 标题、正文、代码和仓库文档被明确当作不可信数据；代码审查 Agent 仍可能被仓库内容诱导。高风险仓库请使用 `review` 模式或更严格的沙箱预设，不要给不可信仓库 `danger-full-access`。
- **共享会话上下文边界**：同一工作区的多个 PR 共用一个 DSH 会话，历史消息中会保留之前 PR 的审查/修复内容，敏感信息可能在同一会话上下文内可见；请勿把需要严格隔离的项目绑定到同一工作区。每个新任务的初始提示都会明确声明历史属于其他 PR、只作上下文，不沿用旧任务的分支、修改、结论或 Draft PR 链接；任务开始时还会重新切换 worktree 并重设权限、审批策略与只读模式。
- **自动修复权限**：默认的 `danger-full-access` + 自动同意等于把宿主机用户权限交给 Agent。可按需将 `permissionPreset` 改为 `workspace-write`，但在很多环境下 `push`、`gh`、`git worktree` 的元数据写入会受沙箱限制，需自行验证。提示词禁止 Agent 合并 PR、开启 GitHub 自动合并，但在默认完全访问权限下这只是提示层约束，不是强制权限边界；不可信仓库请使用仅审查模式、更严格沙箱或独立低权限 GitHub 身份。
- **合并边界（默认为用户显式触发，可选自动）**：默认情况下插件不会自行合并任何 PR；用户在任务卡片点击“合并修复 PR”并确认后，才通过 `gh pr ready`（仅 Draft 时）与 `gh pr merge --merge --match-head-commit <已检查的 head>` 合并**该任务自己的修复 PR**。开启 `autoMergeFixPr` 后，插件只对**开关开启期间完成**的审查并修复任务自动发起同一合并流程，并额外要求 PR 源仓库就是任务仓库（拒绝 fork 的同名分支）、源分支等于任务修复分支、目标分支等于任务目标分支；仅审查任务永不自动合并，历史已完成任务不会回溯合并。关闭开关（或总开关）会立即中止在途自动合并命令与等待，不再发起新的自动合并；重新开启后使用新的信号恢复待处理任务。Host 停止时同样中止并等待在途自动合并。两条路径都不删除远端分支、不强制绕过分支保护、必需审核或必需检查；手动合并路径遇到冲突或落后且不可合并时仍只返回并持久化错误提示，不会自动修改分支；自动合并路径在 `maxConflictRepairs` 预算内会启动自动冲突修复轮次（在同一 worktree/修复分支整合目标分支、解决冲突、验证并推送）；合并前读取 GitHub 的 `mergeable`/`mergeable_state`：冲突（`dirty`）与 GitHub 判定不可合并的落后（`behind` 且 `mergeable=false`，或 `gh pr merge` 报分支未保持最新）在自动合并路径会进入自动冲突修复并在 `maxConflictRepairs` 预算内重试合并，预算耗尽或 `maxConflictRepairs=0` 时作为确定性失败停止自动重试并给出清晰中文提示，被分支保护阻塞（`blocked`）或状态未决（`unknown`）按轮询重试，仍为 Draft（`draft`）会在重新读取后拒绝，合并命令期间 head 变化会基于新提交重试；`behind` 但 `mergeable=true` 时仍调用 `gh pr merge`，由仓库实际保护规则决定是否允许。手动合并失败会持久化在任务卡片，只有在 PR head 更新、明确恢复为 `clean` 且 `mergeable=true`、PR 关闭或合并成功后才会清除，不会因 `unknown`/`unstable` 提前清除；修复 PR 的 head 更新、可合并状态恢复或重新开启开关后，因冲突/落后终止的自动合并会恢复尝试，其他确定性终止错误需手动处理或重新开启开关，也可手动点击合并兜底。PR 链接必须属于任务所在仓库，同一任务的并发合并请求会被拒绝。
- **自动合并的前提与限制**：自动合并只在 DSH Host 进程存活且总开关与 `autoMergeFixPr` 均开启时在后台运行，不阻塞主调度；合并仍受 GitHub 分支保护、必需审核和必需检查约束，PR 已关闭、存在冲突、修复分支落后且不可合并或条件未满足时不会合并成功。PR 的源仓库、源分支和目标分支都必须与本任务记录一致，避免误合并同仓库的其他 PR 或来自 fork 的同名分支 PR。自动合并路径会在 `maxConflictRepairs` 预算内自动启动 Agent 冲突修复以更新修复分支；预算耗尽、关闭自动解决或 Agent 无法安全解决时不再自动修改，需人工或后续外部提交/状态恢复后重试。`behind` 但 `mergeable=true` 时会尝试合并，若被仓库保护拒绝则按落后失败处理。
- **24×7 运行前提**：插件随 DSH Host 运行。DSH 进程退出、机器休眠/重启期间不会监测 GitHub；需要真正的 7×24 请用系统服务/任务计划让 DSH 进程常驻。重启后已入队的 queued 任务会继续启动，运行中的任务会恢复原共享会话，准备阶段被中断的任务会重新入队。

## 已知限制

- 只在 DSH Host 进程存活期间轮询；没有内置操作系统服务或常驻守护进程。
- 依赖宿主机 `gh` 和 `git`；Windows / Linux / macOS 路径与命令名需在设置里确认；`gh` 必须由 DSH 进程能通过 PATH/`ghCommand` 访问。
- 不处理 PR 合入前审查；触发点是合入后的 Search API，可能有数分钟索引延迟。
- 自动合并修复 PR 仅适用于开启开关后完成的审查并修复任务，不会回溯开启前已完成的任务，也不会自动合并仅审查任务；PR 已关闭、存在合并冲突、修复分支落后且不可合并、必需审核或必需检查未满足时保持未合并并在任务卡片显示原因。自动合并路径在 `maxConflictRepairs` 预算内会自动启动 Agent 冲突修复并在 DONE 后重试合并，预算耗尽或 `maxConflictRepairs=0` 时冲突/不可合并落后分支停止自动重试并转“需处理/合并受阻”；修复 PR head 外部更新、可合并状态恢复或重新开启开关后可恢复尝试；被分支保护阻塞或状态未决时按轮询重试。`behind` 且 `mergeable=true` 的 PR 仍会尝试合并，由 GitHub 保护规则裁决。未合并修复 PR 的任务不会显示“已完成”。
- **共享会话的隔离限制**：每个 PR 仍有独立 worktree、分支与权限策略，但同一工作区共享同一个 DSH 会话的对话历史；一次共享会话最多累计 `maxRounds` 轮（跨多个 PR 任务累计）。同一工作区的任务必须串行（即使 `maxConcurrentTasks` 大于 1），不同工作区的任务可并行。修改 Agent 预设、模型/推理强度、自动同意或轮次上限后，后续任务会使用新会话；权限模式变化会在同一会话中重新应用。
- 0.1.7 新增持久化设置 `settings.autoMergeFixPr`；0.1.6 不认识该键，若在 0.1.7 保存过设置后回退到 0.1.6，旧版会把整个 `settings` 重置为默认值。降级前请备份 `state.json` 并手动移除该键，或恢复旧版备份。0.1.7 起 `normalizeState` 会忽略未来版本的未知设置键，避免单个新字段导致整组设置丢失。
- GitHub Search API 单次查询最多 5 页（500 条命中）；对每周合入数百 PR 的超大仓库，需缩短轮询间隔或按分支拆分监控。
- 使用独立 git worktree；如果目标仓库已经在同一路径/分支存在同名 worktree，会复用已有目录（重试场景）。已合并修复 PR 的 worktree 与本地/远端 `pr-tower/fix-…` 分支会在安全校验通过后由后台 worker 自动清理；默认只要发现任何被 `.gitignore` 忽略的文件就保留整个 worktree（可显式开启 `cleanupIgnoredArtifacts` 同时删除，开启前请确认 ignored 文件中没有需要保留的 `.env`、本地笔记或未提交内容）。失败、阻塞、取消、已关闭或未完成任务留下的 worktree/分支会保留供检查。清理不处理用户自己的工作区、其他分支或目标分支。
- `engines.dsh` 声明范围为 `>=0.1.7-rc.2 <0.5.0-0`（`0.5.0-alpha.*`/`0.5.0` 被排除）；下限按官方包中实际存在的 Host/Client API 核定，当前实机验证基线为 DSH 0.4.0-rc.1 与 0.3.0-rc.2。DSH 0.4 的工作区目录通过 `workspaceRegistry.environments.mainDirectory(...)` 解析并保留旧版 `Workspace.path` 回退。0.1.7-rc.2 至 0.2.x 的旧版兼容路径（含缺少 `workingDirectory` 时的独立 Session/worktree cwd 回退、遗留运行中任务迁移）仅由单元测试覆盖，未逐版本实机验证；升级 DSH 或使用旧版前请先在有代表性的测试实例验证再使用。
- 没有在多个 GitHub 账号/Enterprise host 间切换的专门 UI；`gh` 当前 active 账号即插件使用的账号。

## 开发与测试

```sh
node scripts/check.mjs     # 语法、清单、locale 元数据、Client 模块启动检查
node --test                # 零依赖单元测试（node:test）
```

测试只使用本地假对象/假命令运行器，不会访问 GitHub、不会创建会话、不会修改 DSH 配置。真实安装与集成测试请在专用测试 DSH 实例（例如 32197 的 web 实例）进行，**不要在正在使用的桌面端 profile 中反复安装测试**。

## 许可证

MIT
