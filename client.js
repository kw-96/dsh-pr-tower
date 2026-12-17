/**
 * dsh-pr-tower — browser half (hand-authored, single-file dynamic module).
 * Registers a left-sidebar entry and a root main panel backed by /api/prtower/* RPC.
 */
window.__ModuleLoader__.load({
  id: 'dsh-pr-tower',
  factory(require) {
    'use strict'
    const React = require('react')
    if (!React || typeof React.createElement !== 'function') {
      throw new Error('dsh-pr-tower: the browser module table did not provide react')
    }
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    const NS = 'prtower'
    const zh = {
      'panel.title': 'PR 防护塔',
      'panel.label': 'PR 防护塔',
      'panel.subtitle': '监测合入 PR · 新建隔离会话 · 审查、优化、修复与接力',
      'tab.monitor': '监控仓库',
      'tab.tasks': '任务',
      'tab.settings': '设置',
      'common.refresh': '刷新',
      'common.loading': '加载中…',
      'common.save': '保存设置',
      'common.saving': '保存中…',
      'common.cancel': '取消',
      'common.close': '关闭',
      'common.remove': '移除',
      'common.add': '添加',
      'common.retry': '重试',
      'common.openSession': '打开会话',
      'common.never': '从未',
      'common.failed': '操作失败',
      'common.noData': '暂无数据',
      'status.running': '运行中',
      'status.idle': '待命',
      'status.disabled': '已停用',
      'status.noWatches': '未监控',
      'status.queued': '排队中',
      'status.preparing': '准备中',
      'status.done': '已完成',
      'status.blocked': '需人工',
      'status.error': '失败',
      'status.cancelled': '已取消',
      'status.pendingMerge': '待合并',
      'status.mergeBlocked': '合并受阻',
      'status.fixPrClosed': '修复 PR 未合并',
      'header.pollNow': '立即轮询',
      'header.polling': '轮询中…',
      'header.lastPoll': '最近轮询：{time}',
      'header.githubReady': 'GitHub CLI 就绪',
      'header.githubMissing': 'GitHub CLI 未就绪',
      'header.queued': '排队 {n}',
      'header.pollError': '最近轮询失败：{message}',
      'header.allPausedHint': '所有监控均已暂停，不会轮询新 PR。在“监控仓库”页恢复或添加监控后才会继续。',
      'monitor.addWatch': '添加监控仓库',
      'monitor.repo': 'GitHub 仓库',
      'monitor.repoSearch': '搜索仓库…',
      'monitor.repoEmpty': '没有匹配的仓库',
      'monitor.repoCache': '仓库列表来自本机已登录的 gh CLI（不会读取或显示 token）',
      'monitor.refreshRepos': '刷新 GitHub 仓库',
      'monitor.reposLoading': '正在读取 GitHub 仓库列表…',
      'monitor.workspace': '对应的 DSH 工作区',
      'monitor.workspacePlaceholder': '选择工作区…',
      'monitor.directoryMode': '其他目录（输入绝对路径）',
      'monitor.directoryPlaceholder': '例如 /home/user/repo 或 E:\\KV\\repo',
      'monitor.branch': '仅监控合入到的目标分支（留空 = 所有分支）',
      'monitor.branchPlaceholder': '例如 main',
      'monitor.adding': '添加中…',
      'monitor.noWatches': '还没有监控任何仓库',
      'monitor.noWatchesHint': '添加一个 GitHub 仓库，并把它绑定到本地 DSH 工作区或目录。之后每个合入该仓库的新 PR 都会触发一轮自动审查。',
      'monitor.watchEnabled': '监控中',
      'monitor.watchDisabled': '已暂停',
      'monitor.pauseWatch': '暂停监控',
      'monitor.enableWatch': '恢复监控',
      'monitor.lastPolled': '最近扫描：{time}',
      'monitor.watchError': '最近错误：{message}',
      'monitor.since': '起始时间：{time}',
      'monitor.removeWatch': '移除监控',
      'monitor.removeConfirm': '确认移除对 {repo} 的监控？已有任务与会话不会被删除。',
      'monitor.watchAdded': '监控已添加；首次扫描会跳过此前合入的历史 PR。',
      'monitor.watchRemoved': '监控已移除',
      'monitor.selectedRepo': '已选择：{repo}',
      'monitor.alreadyWatched': '已监控',
      'monitor.addDisabledHint': '请选择仓库和工作区后再添加。',
      'monitor.addDisabledDirHint': '请输入本地目录的绝对路径后再添加。',
      'monitor.clearFilter': '清除仓库搜索',
      'monitor.viewTasks': '查看任务',
      'monitor.emptyCta': '添加第一个监控仓库',
      'monitor.emptyStep1': '宿主机已登录 gh CLI，并能访问目标 GitHub 仓库；',
      'monitor.emptyStep2': '本地目录是一个带 origin 远端的 Git 仓库；',
      'monitor.emptyStep3': 'PR 合入后自动在目标工作区的共享会话中开始审查（每个 PR 仍使用独立隔离 worktree）。',
      'monitor.branchFilter': '目标分支：{branch}',
      'monitor.allBranches': '所有目标分支',
      'monitor.ghMissingHint': 'GitHub CLI 未就绪：{message}。请先在 DSH 宿主机上执行 gh auth login（或配置 ghCommand 绝对路径）。',
      'monitor.noWorkspaces': '没有已注册的 DSH 工作区；可以在下方选择“其他目录”。',
      'tasks.empty': '还没有任务',
      'tasks.emptyHint': '当监控仓库有新 PR 合入后，插件会在这里创建任务，并在目标工作区的共享会话中执行；同一工作区的多个 PR 复用同一会话直到 50 轮。',
      'tasks.rounds': '会话轮次 {used}/{max}',
      'tasks.handoffs': '接力 {used}/{max}',
      'tasks.session': '会话 {n}',
      'tasks.currentSession': '当前会话',
      'tasks.cancel': '取消任务',
      'tasks.cancelConfirm': '确认取消这个任务？正在运行的一轮会被中止，已有工作区保留。',
      'tasks.cancelDone': '任务已取消',
      'tasks.keepTask': '保留任务',
      'tasks.retryDone': '任务已重新排队',
      'tasks.fixPr': '修复 PR',
      'tasks.fixPrMerged': '修复 PR（已合并）',
      'tasks.fixPrClosed': '修复 PR（已关闭）',
      'tasks.fixPrDraft': '修复 PR（Draft）',
      'tasks.mergeFixPr': '合并修复 PR',
      'tasks.mergeConfirmTitle': '合并修复 PR',
      'tasks.mergeConfirmText': '确认合并修复 PR？\n{url}\n如果它是 Draft，会先自动标记为 Ready，再合并当前 head 提交；分支保护和必需检查仍会生效。',
      'tasks.merging': '合并中…',
      'tasks.mergeDone': '修复 PR 已合并',
      'tasks.mergeAlreadyDone': '修复 PR 已在 GitHub 合并，已同步任务状态',
      'tasks.mergedAt': '合并于 {time}',
      'tasks.autoMergePending': '即将自动合并修复 PR…',
      'tasks.autoMerging': '正在自动合并修复 PR…',
      'tasks.autoMergeError': '自动合并失败：{message}；可手动合并，开启自动合并时会在后续轮询中重试。',
      'tasks.autoMergeTerminalError': '自动合并已中止：{message}；不会自动重试，请手动处理或重新开启开关。',
      'tasks.autoMergeTerminalRetryableError': '自动合并已中止：{message}；开启自动合并时，修复 PR 的 head 更新或状态恢复后会再次尝试，也可手动合并。',
      'tasks.mergeError': '合并修复 PR 失败：{message}',
      'tasks.summary': '结果摘要',
      'tasks.lastRound': '最近一轮',
      'tasks.error': '错误',
      'tasks.noSummary': '会话尚未给出摘要。',
      'tasks.mode.review': '仅审查（只读）',
      'tasks.mode.review-fix': '审查并修复',
      'tasks.meta': 'PR #{number} · {repo} · 合入 {sha}',
      'tasks.mergeShort': '合入',
      'tasks.mode': '模式：{mode}',
      'tasks.workspace': '工作区：{path}',
      'tasks.updatedAt': '更新于 {time}',
      'tasks.worktreeLabel': '隔离工作区',
      'tasks.worktreeCleaned': '隔离工作区与本地/远端修复分支已清理',
      'tasks.worktreeCleanupKept': '隔离工作区已保留：{reason}',
      'tasks.conflictResolving': '正在自动解决修复 PR 冲突（第 {attempt}/{max} 次）…',
      'tasks.searchPlaceholder': '搜索 PR 编号、标题、仓库或摘要…',
      'tasks.clearSearch': '清除搜索',
      'tasks.filter.all': '全部',
      'tasks.filter.active': '进行中',
      'tasks.filter.pending': '待合并',
      'tasks.filter.attention': '需处理',
      'tasks.filter.done': '已完成',
      'tasks.filter.cancelled': '已取消',
      'tasks.noMatch': '没有符合条件的任务',
      'tasks.noMatchHint': '尝试更换状态筛选或清除搜索关键词。',
      'tasks.clearFilters': '清除筛选',
      'settings.title': '运行设置',
      'settings.enabled': '启用 PR 防护塔后台监测',
      'settings.enabledHint': '关闭后不再轮询新 PR，也不会启动排队任务；已在运行的会话仍会被跟踪。',
      'settings.mode': '默认执行模式',
      'settings.modeHint': '仅审查模式强制使用只读权限，不修改文件或 GitHub。',
      'settings.pollInterval': '轮询间隔（秒）',
      'settings.pollHint': '默认 120 秒；范围 10–3600。GitHub Search API 有速率限制，不建议低于 30 秒。',
      'settings.maxConcurrent': '最大并发任务数',
      'settings.maxRounds': '共享会话轮次上限',
      'settings.maxRoundsHint': '同一工作区多个 PR 任务的累计轮次上限；达到后仍未完成则新建接力会话，若已完成则下一任务使用新会话；默认 50 轮。',
      'settings.maxHandoffs': '最大接力次数',
      'settings.maxHandoffsHint': '当前任务达到上限仍未完成时最多新建的接力会话数；超过后标记为“需人工”，默认 2 次。',
      'settings.maxConflictRepairs': '最大自动冲突修复次数',
      'settings.maxConflictRepairsHint': '修复 PR 合并冲突或分支落后无法合并时，最多自动启动多少次 Agent 冲突修复；每次修复会更新原修复分支并重试合并。默认 2 次；0 表示关闭自动解决，超过后转人工。',
      'settings.roundTimeout': '单轮超时（分钟）',
      'settings.roundTimeoutHint': '一轮运行超过该时间会被取消并标记失败，可手动重试。',
      'settings.autoApprove': '自动同意会话内审批（无人值守）',
      'settings.autoApproveHint': '关闭时可能因权限询问而停在等待状态；开启后会话不会等待人工审批，请配合最小权限预设在可信仓库使用。',
      'settings.autoMergeFixPr': '自动合并修复 PR（无人值守）',
      'settings.autoMergeFixPrHint': '开启后，任务完成并报告修复 PR 时会自动把 Draft 标为 Ready 并合并刚检查的 head；仍遵守分支保护与必需检查，失败会在任务卡片提示并按轮询重试。仅对开启后完成的任务生效，历史任务仍需手动合并；建议只在可信仓库使用。',
      'settings.cleanupIgnoredArtifacts': '合并后清理时同时删除 ignored 文件',
      'settings.cleanupIgnoredArtifactsHint': '默认关闭：已合并任务的隔离 worktree 中只要有被 .gitignore 忽略的文件或目录（如本地配置、.env、笔记、node_modules、构建产物）就会保留并显示原因。开启后删除 worktree 时会一并删除这些 ignored 文件以释放空间；请确认不依赖其中的未提交本地内容。',
      'settings.modelSection': '模型与推理强度',
      'settings.followDefault': '跟随 DSH 默认模型',
      'settings.provider': '模型提供方',
      'settings.model': '模型',
      'settings.reasoning': '推理强度',
      'settings.reasoningDefault': '跟随模型默认',
      'settings.defaultModel': '当前 DSH 默认：{model}',
      'settings.noModels': '当前没有可路由的模型；仍可保存并跟随 DSH 默认。',
      'settings.catalogError': '模型目录读取失败：{message}',
      'settings.agentSection': 'Agent、权限与分支',
      'settings.agentPreset': 'Agent 预设',
      'settings.permissionPreset': '执行权限预设（审查并修复）',
      'settings.permissionHint': 'danger-full-access + 自动同意可以让无人值守的修复、测试、push 与 gh 命令顺利运行，但等于把宿主机交给 Agent；不信任的仓库请用仅审查模式。',
      'settings.reviewPermissionPreset': '审查模式权限预设（只读）',
      'settings.reviewPermissionLocked': '仅审查模式强制使用 read-only 预设，不可放宽。',
      'settings.unsaved': '有未保存的更改',
      'settings.unsavedHint': '保存后才会生效。',
      'settings.unsavedConfirm': '有未保存的设置更改，离开此页签后这些修改会丢失。',
      'settings.discardAndLeave': '放弃更改并离开',
      'settings.keepEditing': '继续编辑',
      'settings.maxConcurrentHint': '同时运行的任务数量（1–5）；同一工作区的任务始终串行，不同工作区可并行',
      'permission.read-only.name': '只读（read-only）',
      'permission.read-only.desc': '只能读取与分析，不修改文件、分支或 GitHub。',
      'permission.workspace-write.name': '工作区可写（workspace-write）',
      'permission.workspace-write.desc': '可在受限工作区沙箱内改文件；push、gh 或 worktree Git 元数据写入可能失败。',
      'permission.danger-full-access.name': '完全访问（danger-full-access）',
      'permission.danger-full-access.desc': '可运行测试、git push 与 gh，但拥有宿主机完整权限；仅用于可信仓库。',
      'preset.standard': '标准（standard）',
      'preset.chat': '对话（chat）',
      'preset.ptc': 'PTC 工具编程（ptc）',
      'preset.minimal': '极简（minimal）',
      'preset.cordis': 'Cordis 开发（cordis）',
      'settings.titlePrefix': '共享会话标题前缀',
      'settings.fixBranchPrefix': '修复分支前缀',
      'settings.skipLabel': '跳过标签（带此标签的 PR 不触发）',
      'settings.ghCommand': 'gh 命令路径',
      'settings.remote': 'Git 远端名',
      'settings.securityNote': '插件只使用 gh CLI 自身的本地凭据存储；不会把 token 写入状态、配置或会话。修复 PR 默认 Draft；默认不自动合并，仅在开启“自动合并修复 PR”或由你点击确认后才会合并。',
      'settings.saved': '设置已保存',
      'settings.saveFailed': '保存设置失败：{message}',
      'settings.reload': '重置为已保存值',
      'misc.loadFailed': '加载 PR 防护塔状态失败：{message}',
      'misc.sessionOpenFailed': '无法打开该会话（uiWorkspace.openSession 不可用）',
      'misc.reposRefreshed': 'GitHub 仓库列表已刷新',
      'misc.pollDone': '轮询完成：新增 {created} 个任务，检查 {watches} 个仓库',
      'misc.pollFailed': '轮询结束，但有 {count} 个错误',
      'misc.pollAlreadyRunning': '已有轮询正在进行，请稍后查看结果',
      'misc.confirm': '确认操作',
      'misc.yes': '确认',
      'misc.no': '取消',
      'misc.danger': '危险操作',
      'misc.serviceMissing': '当前 DSH 组合缺少服务：{services}',
      'time.justNow': '刚刚',
      'time.minutesAgo': '{n} 分钟前',
      'time.hoursAgo': '{n} 小时前',
      'time.daysAgo': '{n} 天前',
    }
    const en = {
      'panel.title': 'PR Tower',
      'panel.label': 'PR Tower',
      'panel.subtitle': 'Watch merged PRs · create an isolated Session · review, improve, fix, and hand off',
      'tab.monitor': 'Watched repos',
      'tab.tasks': 'Tasks',
      'tab.settings': 'Settings',
      'common.refresh': 'Refresh',
      'common.loading': 'Loading…',
      'common.save': 'Save settings',
      'common.saving': 'Saving…',
      'common.cancel': 'Cancel',
      'common.close': 'Close',
      'common.remove': 'Remove',
      'common.add': 'Add',
      'common.retry': 'Retry',
      'common.openSession': 'Open session',
      'common.never': 'Never',
      'common.failed': 'Action failed',
      'common.noData': 'No data',
      'status.running': 'Running',
      'status.idle': 'Idle',
      'status.disabled': 'Disabled',
      'status.noWatches': 'Not watching',
      'status.queued': 'Queued',
      'status.preparing': 'Preparing',
      'status.done': 'Done',
      'status.blocked': 'Needs attention',
      'status.error': 'Failed',
      'status.cancelled': 'Cancelled',
      'status.pendingMerge': 'Awaiting merge',
      'status.mergeBlocked': 'Merge blocked',
      'status.fixPrClosed': 'Fix PR unmerged',
      'header.pollNow': 'Poll now',
      'header.polling': 'Polling…',
      'header.lastPoll': 'Last poll: {time}',
      'header.githubReady': 'GitHub CLI ready',
      'header.githubMissing': 'GitHub CLI not ready',
      'header.queued': 'Queued {n}',
      'header.pollError': 'Last poll failed: {message}',
      'header.allPausedHint': 'All watches are paused, so no new PRs are polled. Resume or add a watch on the “Watched repos” tab.',
      'monitor.addWatch': 'Add a repository',
      'monitor.repo': 'GitHub repository',
      'monitor.repoSearch': 'Filter repositories…',
      'monitor.repoEmpty': 'No matching repositories',
      'monitor.repoCache': 'Repositories come from the locally signed-in gh CLI; tokens are never read or displayed.',
      'monitor.refreshRepos': 'Refresh GitHub repositories',
      'monitor.reposLoading': 'Loading GitHub repositories…',
      'monitor.workspace': 'Local DSH workspace',
      'monitor.workspacePlaceholder': 'Choose a workspace…',
      'monitor.directoryMode': 'Other directory (absolute path)',
      'monitor.directoryPlaceholder': 'e.g. /home/user/repo or E:\\KV\\repo',
      'monitor.branch': 'Only PRs merged into this base branch (empty = all)',
      'monitor.branchPlaceholder': 'e.g. main',
      'monitor.adding': 'Adding…',
      'monitor.noWatches': 'No repositories watched yet',
      'monitor.noWatchesHint': 'Add a GitHub repository and bind it to a local DSH workspace or directory. Every merged PR triggers an automatic review Session.',
      'monitor.watchEnabled': 'Watching',
      'monitor.watchDisabled': 'Paused',
      'monitor.pauseWatch': 'Pause watching',
      'monitor.enableWatch': 'Resume watching',
      'monitor.lastPolled': 'Last scan: {time}',
      'monitor.watchError': 'Last error: {message}',
      'monitor.since': 'Watching since {time}',
      'monitor.removeWatch': 'Remove watch',
      'monitor.removeConfirm': 'Remove the watch for {repo}? Existing tasks and Sessions are kept.',
      'monitor.watchAdded': 'Watch added; the first scan skips PRs merged before now.',
      'monitor.watchRemoved': 'Watch removed',
      'monitor.selectedRepo': 'Selected: {repo}',
      'monitor.alreadyWatched': 'Watched',
      'monitor.addDisabledHint': 'Choose a repository and a workspace to add it.',
      'monitor.addDisabledDirHint': 'Enter an absolute local directory path to add it.',
      'monitor.clearFilter': 'Clear repository search',
      'monitor.viewTasks': 'View tasks',
      'monitor.emptyCta': 'Add your first repository',
      'monitor.emptyStep1': 'The host is signed in to gh CLI and can access the target GitHub repository;',
      'monitor.emptyStep2': 'The local directory is a Git repository with an origin remote;',
      'monitor.emptyStep3': 'Merged PRs automatically start in the workspace shared Session (each PR still uses an isolated worktree).',
      'monitor.branchFilter': 'Base branch: {branch}',
      'monitor.allBranches': 'All base branches',
      'monitor.ghMissingHint': 'GitHub CLI is not ready: {message}. Run gh auth login on the DSH host (or set an absolute ghCommand path).',
      'monitor.noWorkspaces': 'No DSH workspaces registered yet; choose “Other directory” below.',
      'tasks.empty': 'No tasks yet',
      'tasks.emptyHint': 'When a watched repository gets a newly merged PR, a task appears here and runs in the workspace shared Session; PRs in one workspace reuse it until 50 rounds.',
      'tasks.rounds': 'Session rounds {used}/{max}',
      'tasks.handoffs': 'Handoffs {used}/{max}',
      'tasks.session': 'Session {n}',
      'tasks.currentSession': 'Current session',
      'tasks.cancel': 'Cancel task',
      'tasks.cancelConfirm': 'Cancel this task? The current round is aborted; the worktree is kept.',
      'tasks.cancelDone': 'Task cancelled',
      'tasks.keepTask': 'Keep task',
      'tasks.retryDone': 'Task queued again',
      'tasks.fixPr': 'Fix PR',
      'tasks.fixPrMerged': 'Fix PR (merged)',
      'tasks.fixPrClosed': 'Fix PR (closed)',
      'tasks.fixPrDraft': 'Fix PR (Draft)',
      'tasks.mergeFixPr': 'Merge fix PR',
      'tasks.mergeConfirmTitle': 'Merge fix PR',
      'tasks.mergeConfirmText': 'Merge this fix PR?\n{url}\nIf it is a Draft it will be marked ready first, then the current head commit is merged; branch protections and required checks still apply.',
      'tasks.merging': 'Merging…',
      'tasks.mergeDone': 'Fix PR merged',
      'tasks.mergeAlreadyDone': 'Fix PR was already merged on GitHub; task state updated',
      'tasks.mergedAt': 'Merged {time}',
      'tasks.autoMergePending': 'Fix PR will be merged automatically…',
      'tasks.autoMerging': 'Auto-merging fix PR…',
      'tasks.autoMergeError': 'Auto-merge failed: {message}. You can merge manually; it retries on later polls while auto-merge is on.',
      'tasks.autoMergeTerminalError': 'Auto-merge stopped: {message}. It will not retry automatically; handle it manually or re-enable auto-merge.',
      'tasks.autoMergeTerminalRetryableError': 'Auto-merge stopped: {message}. While auto-merge is on, it retries after the fix PR head changes or mergeability recovers; you can also merge manually.',
      'tasks.mergeError': 'Merging the fix PR failed: {message}',
      'tasks.summary': 'Result summary',
      'tasks.lastRound': 'Last round',
      'tasks.error': 'Error',
      'tasks.noSummary': 'The Session has not reported a summary yet.',
      'tasks.mode.review': 'Review only (read-only)',
      'tasks.mode.review-fix': 'Review and fix',
      'tasks.meta': 'PR #{number} · {repo} · merge {sha}',
      'tasks.mergeShort': 'merge',
      'tasks.mode': 'Mode: {mode}',
      'tasks.workspace': 'Workspace: {path}',
      'tasks.updatedAt': 'Updated {time}',
      'tasks.worktreeLabel': 'Isolated worktree',
      'tasks.worktreeCleaned': 'Isolated worktree and local/remote fix branches cleaned',
      'tasks.worktreeCleanupKept': 'Isolated worktree kept: {reason}',
      'tasks.conflictResolving': 'Automatically resolving fix PR conflicts (attempt {attempt}/{max})…',
      'tasks.searchPlaceholder': 'Search PR number, title, repo, or summary…',
      'tasks.clearSearch': 'Clear search',
      'tasks.filter.all': 'All',
      'tasks.filter.active': 'Active',
      'tasks.filter.pending': 'Awaiting merge',
      'tasks.filter.attention': 'Attention',
      'tasks.filter.done': 'Done',
      'tasks.filter.cancelled': 'Cancelled',
      'tasks.noMatch': 'No tasks match the current filters',
      'tasks.noMatchHint': 'Try a different status filter or clear the search query.',
      'tasks.clearFilters': 'Clear filters',
      'settings.title': 'Runtime settings',
      'settings.enabled': 'Enable the PR Tower background watcher',
      'settings.enabledHint': 'When off, no new PRs are polled and no queued tasks start; running Sessions are still tracked.',
      'settings.mode': 'Default execution mode',
      'settings.modeHint': 'Review-only mode enforces the read-only preset and never edits files or GitHub.',
      'settings.pollInterval': 'Poll interval (seconds)',
      'settings.pollHint': 'Default 120 s; range 10–3600. GitHub Search API is rate-limited; below 30 s is not recommended.',
      'settings.maxConcurrent': 'Maximum concurrent tasks',
      'settings.maxRounds': 'Shared Session round limit',
      'settings.maxRoundsHint': 'Cumulative rounds across PR tasks in one workspace; when reached unfinished a successor Session is created, while a task finished at the limit hands the next task a new Session; default 50.',
      'settings.maxHandoffs': 'Maximum handoffs',
      'settings.maxHandoffsHint': 'Maximum successor Sessions for an unfinished task that reached the round limit; beyond it the task becomes “Needs attention”; default 2.',
      'settings.maxConflictRepairs': 'Maximum automatic conflict repairs',
      'settings.maxConflictRepairsHint': 'When a fix PR has merge conflicts or is behind and unmergeable, at most this many automatic agent repair rounds run; each updates the same fix branch and retries merging. Default 2; 0 disables automatic resolution and hands off to a human.',
      'settings.roundTimeout': 'Round timeout (minutes)',
      'settings.roundTimeoutHint': 'A round exceeding this is cancelled and marked failed; retry manually.',
      'settings.autoApprove': 'Auto-approve Session prompts (unattended)',
      'settings.autoApproveHint': 'When off, a tool approval prompt can stall a background task. Pair this with the least privilege preset you can use.',
      'settings.autoMergeFixPr': 'Auto-merge fix PRs (unattended)',
      'settings.autoMergeFixPrHint': 'When on, a task that finishes DONE with a fix PR automatically marks its Draft ready and merges the inspected head. Branch protections and required checks still apply; failures appear on the task card and retry on later polls. Applies only to tasks completed while enabled; earlier tasks stay manual. Use trusted repositories only.',
      'settings.cleanupIgnoredArtifacts': 'Also delete ignored files when cleaning merged worktrees',
      'settings.cleanupIgnoredArtifactsHint': 'Off by default: a merged task worktree containing any .gitignore-ignored files or directories (local config, .env, notes, node_modules, build output) is kept and the reason is shown. Turn on to delete those ignored files together with the worktree to free space; make sure you do not rely on uncommitted local content inside ignored files.',
      'settings.modelSection': 'Model and reasoning effort',
      'settings.followDefault': 'Follow the DSH default model',
      'settings.provider': 'Provider',
      'settings.model': 'Model',
      'settings.reasoning': 'Reasoning effort',
      'settings.reasoningDefault': 'Model default',
      'settings.defaultModel': 'Current DSH default: {model}',
      'settings.noModels': 'No routable models are available; you can still save and follow the DSH default.',
      'settings.catalogError': 'Could not read the model catalog: {message}',
      'settings.agentSection': 'Agent, permissions, and branches',
      'settings.agentPreset': 'Agent preset',
      'settings.permissionPreset': 'Permission preset (review and fix)',
      'settings.permissionHint': 'danger-full-access plus auto-approve lets unattended fixes, tests, push, and gh run, but gives the Agent full host access. Use review-only for untrusted repositories.',
      'settings.reviewPermissionPreset': 'Review permission preset (read-only)',
      'settings.reviewPermissionLocked': 'Review-only mode is locked to the read-only preset.',
      'settings.unsaved': 'Unsaved changes',
      'settings.unsavedHint': 'Save to apply these changes.',
      'settings.unsavedConfirm': 'You have unsaved settings changes. Leaving this tab will discard them.',
      'settings.discardAndLeave': 'Discard and leave',
      'settings.keepEditing': 'Keep editing',
      'settings.maxConcurrentHint': 'Number of tasks running at once (1–5); tasks in one workspace are always serialized while different workspaces may run in parallel',
      'permission.read-only.name': 'Read only (read-only)',
      'permission.read-only.desc': 'Inspect and analyze only; no files, branches, or GitHub changes.',
      'permission.workspace-write.name': 'Workspace write (workspace-write)',
      'permission.workspace-write.desc': 'Can edit files inside a restricted workspace sandbox; push, gh, or worktree Git metadata writes may fail.',
      'permission.danger-full-access.name': 'Full access (danger-full-access)',
      'permission.danger-full-access.desc': 'Can run tests, git push, and gh with full host access; trusted repositories only.',
      'preset.standard': 'Standard (standard)',
      'preset.chat': 'Chat (chat)',
      'preset.ptc': 'PTC tool programming (ptc)',
      'preset.minimal': 'Minimal (minimal)',
      'preset.cordis': 'Cordis development (cordis)',
      'settings.titlePrefix': 'Shared Session title prefix',
      'settings.fixBranchPrefix': 'Fix branch prefix',
      'settings.skipLabel': 'Skip label (PRs with this label are ignored)',
      'settings.ghCommand': 'gh command path',
      'settings.remote': 'Git remote name',
      'settings.securityNote': 'PR Tower uses the gh CLI local credential store only; tokens never enter state, config, or Sessions. Fix PRs are Drafts and are not merged automatically unless you enable “Auto-merge fix PRs” or confirm a manual merge.',
      'settings.saved': 'Settings saved',
      'settings.saveFailed': 'Could not save settings: {message}',
      'settings.reload': 'Reset to saved values',
      'misc.loadFailed': 'Could not load PR Tower state: {message}',
      'misc.sessionOpenFailed': 'Could not open the Session (uiWorkspace.openSession unavailable)',
      'misc.reposRefreshed': 'GitHub repositories refreshed',
      'misc.pollDone': 'Poll finished: {created} new tasks, {watches} repositories checked',
      'misc.pollFailed': 'Poll finished with {count} error(s)',
      'misc.pollAlreadyRunning': 'A poll is already running; check again shortly',
      'misc.confirm': 'Confirm',
      'misc.yes': 'Confirm',
      'misc.no': 'Cancel',
      'misc.danger': 'Dangerous action',
      'misc.serviceMissing': 'This DSH composition is missing services: {services}',
      'time.justNow': 'just now',
      'time.minutesAgo': '{n}m ago',
      'time.hoursAgo': '{n}h ago',
      'time.daysAgo': '{n}d ago',
    }

    const CSS = `
.prt-root{height:100%;overflow:auto;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);font-size:14px;line-height:1.5}
.prt-wrap{max-width:1120px;margin:0 auto;padding:28px 32px 64px;box-sizing:border-box}
.prt-head{display:flex;align-items:flex-start;justify-content:space-between;gap:20px;margin-bottom:22px;flex-wrap:wrap}
.prt-titleRow{display:flex;align-items:center;gap:12px}
.prt-mark{width:38px;height:38px;border-radius:11px;display:flex;align-items:center;justify-content:center;background:color-mix(in srgb,var(--dsw-alias-brand-primary) 14%,transparent);color:var(--dsw-alias-brand-primary);flex:none}
.prt-title{margin:0;font-size:22px;line-height:1.25;font-weight:650;letter-spacing:-0.01em}
.prt-sub{margin:5px 0 0;font-size:13px;color:var(--dsw-alias-label-secondary)}
.prt-headActions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.prt-pill{display:inline-flex;align-items:center;gap:6px;height:26px;padding:0 10px;border-radius:999px;font-size:12px;font-weight:600;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);white-space:nowrap}
.prt-pill--ok{color:var(--dsw-alias-state-success-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 35%,transparent)}
.prt-pill--warn{color:var(--dsw-alias-state-warn-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 35%,transparent)}
.prt-pill--err{color:var(--dsw-alias-state-error-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 35%,transparent)}
.prt-pill--brand{color:var(--dsw-alias-brand-primary);border-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 35%,transparent)}
.prt-pill--dim{color:var(--dsw-alias-label-secondary)}
.prt-dot{width:7px;height:7px;border-radius:50%;background:currentColor;flex:none}
.prt-tabs{display:flex;gap:4px;border-bottom:1px solid var(--dsw-alias-border-l1);margin-bottom:20px}
.prt-tab{appearance:none;border:0;border-bottom:2px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-weight:600;padding:10px 14px;margin-bottom:-1px;cursor:pointer;border-radius:6px 6px 0 0;display:inline-flex;align-items:center;gap:7px}
.prt-tab:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1)}
.prt-tab[aria-selected="true"]{color:var(--dsw-alias-label-primary);border-bottom-color:var(--dsw-alias-brand-primary)}
.prt-count{font-size:11px;min-width:18px;height:18px;padding:0 5px;border-radius:999px;display:inline-flex;align-items:center;justify-content:center;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-weight:600}
.prt-banner{padding:10px 12px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;margin-bottom:14px;display:flex;align-items:flex-start;justify-content:space-between;gap:12px;background:var(--dsw-alias-bg-layer-1);font-size:13px}
.prt-banner--err{color:var(--dsw-alias-state-error-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 35%,transparent)}
.prt-banner--ok{color:var(--dsw-alias-state-success-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 35%,transparent)}
.prt-banner--warn{color:var(--dsw-alias-state-warn-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 35%,transparent)}
.prt-x{appearance:none;border:0;background:transparent;color:inherit;cursor:pointer;font:inherit;font-size:16px;line-height:1;padding:2px 4px;opacity:.75}
.prt-x:hover{opacity:1}
.prt-btn{appearance:none;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;font-weight:600;height:32px;padding:0 12px;border-radius:7px;cursor:pointer;display:inline-flex;align-items:center;gap:6px;white-space:nowrap}
.prt-btn:hover:not(:disabled){border-color:var(--dsw-alias-brand-primary)}
.prt-btn:disabled{opacity:.5;cursor:not-allowed}
.prt-btn--primary{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base)}
.prt-btn--ghost{border-color:transparent;background:transparent;color:var(--dsw-alias-label-secondary);padding:0 8px}
.prt-btn--ghost:hover:not(:disabled){color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-2)}
.prt-btn--danger{color:var(--dsw-alias-state-error-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 32%,transparent)}
.prt-btn--sm{height:28px;font-size:12px;padding:0 9px}
.prt-card{background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:12px;padding:18px 20px;margin-bottom:12px}
.prt-cardHead{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;flex-wrap:wrap}
.prt-repo{font-weight:650;font-size:15px;overflow-wrap:anywhere}
.prt-path{font-size:12px;color:var(--dsw-alias-label-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:2px;min-width:0}
.prt-meta{font-size:12px;color:var(--dsw-alias-label-secondary);display:flex;gap:12px;flex-wrap:wrap;margin-top:6px}
.prt-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.prt-row--between{justify-content:space-between}
.prt-link{color:var(--dsw-alias-brand-primary);text-decoration:none;font-weight:600}
.prt-link:hover{text-decoration:underline}
.prt-errText{color:var(--dsw-alias-state-error-primary);font-size:12px;margin-top:8px;overflow-wrap:anywhere;white-space:pre-wrap}
.prt-warnText{color:var(--dsw-alias-state-warn-primary);font-size:12px;margin-top:8px;overflow-wrap:anywhere;white-space:pre-wrap}
.prt-muted{color:var(--dsw-alias-label-secondary)}
.prt-small{font-size:12px}
.prt-formGrid{display:grid;grid-template-columns:1fr 1fr;gap:14px 18px;margin-top:14px}
.prt-field{display:flex;flex-direction:column;gap:6px;min-width:0}
.prt-field--full{grid-column:1/-1}
.prt-label{font-size:12px;font-weight:650;color:var(--dsw-alias-label-secondary)}
.prt-hint{font-size:12px;color:var(--dsw-alias-label-secondary);line-height:1.45}
.prt-input,.prt-select{width:100%;box-sizing:border-box;height:34px;padding:0 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:7px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;outline:none;min-width:0}
.prt-input:focus,.prt-select:focus{border-color:var(--dsw-alias-brand-primary)}
.prt-input::placeholder{color:var(--dsw-alias-state-idle-primary)}
.prt-repoList{max-height:210px;overflow:auto;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-base);margin-top:6px;padding:4px}
.prt-repoOpt{display:flex;align-items:center;justify-content:space-between;gap:10px;width:100%;box-sizing:border-box;border:0;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;text-align:left;padding:7px 9px;border-radius:6px;cursor:pointer}
.prt-repoOpt:hover{background:var(--dsw-alias-bg-layer-2)}
.prt-repoOpt[aria-pressed="true"]{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 14%,transparent);color:var(--dsw-alias-brand-primary)}
.prt-repoOpt:disabled{opacity:.55;cursor:not-allowed}
.prt-repoOpt:disabled:hover{background:transparent}
.prt-searchWrap{display:flex;gap:6px;align-items:center;margin-top:6px}
.prt-searchWrap .prt-input{flex:1;min-width:0}
.prt-selected{margin-top:6px;font-size:12px;font-weight:600;color:var(--dsw-alias-brand-primary);overflow-wrap:anywhere}
.prt-emptySteps{text-align:left;display:inline-block;margin:16px auto 0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.9}
.prt-emptyActions{margin-top:16px}
.prt-taskTools{display:flex;flex-wrap:wrap;gap:10px;justify-content:space-between;align-items:center;margin-bottom:14px}
.prt-filterRow{display:flex;gap:6px;flex-wrap:wrap}
.prt-chip{appearance:none;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);height:30px;padding:0 10px;border-radius:999px;font:inherit;font-size:12px;font-weight:600;display:inline-flex;align-items:center;gap:6px;cursor:pointer;white-space:nowrap}
.prt-chip:hover{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-primary)}
.prt-chip--active{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 14%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 38%,transparent);color:var(--dsw-alias-brand-primary)}
.prt-chip .prt-count{background:var(--dsw-alias-bg-layer-2)}
.prt-taskGroups{display:flex;flex-direction:column;gap:18px}
.prt-taskGroup{display:flex;flex-direction:column;gap:10px}
.prt-taskGroupHead{display:flex;align-items:center;gap:8px;padding:0 2px}
.prt-taskGroupTitle{font-size:12px;font-weight:700;color:var(--dsw-alias-label-secondary);letter-spacing:.02em}
.prt-taskGroupList .prt-card:last-child{margin-bottom:0}
.prt-taskSearch{display:flex;gap:6px;align-items:center;flex:1 1 280px;max-width:460px;min-width:220px}
.prt-taskSearch .prt-input{flex:1;min-width:0}
.prt-repoOptDesc{font-size:11px;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.prt-empty{text-align:center;padding:44px 20px;border:1px dashed var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-1)}
.prt-emptyTitle{font-size:15px;font-weight:650;margin-bottom:6px}
.prt-emptyText{font-size:13px;color:var(--dsw-alias-label-secondary);max-width:560px;margin:0 auto}
.prt-taskHead{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}
.prt-taskTitle{font-weight:650;font-size:15px;overflow-wrap:anywhere}
.prt-taskTitle a{color:inherit;text-decoration:none}
.prt-taskTitle a:hover{color:var(--dsw-alias-brand-primary);text-decoration:underline}
.prt-summary{margin-top:10px;padding:10px 12px;border-radius:8px;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l1);font-size:13px;white-space:pre-wrap;overflow-wrap:anywhere;max-height:220px;overflow:auto}
.prt-sessions{display:flex;gap:6px;flex-wrap:wrap;margin-top:6px}
.prt-sectionTitle{font-size:13px;font-weight:650;margin:22px 0 10px;display:flex;align-items:center;gap:8px}
.prt-hr{height:1px;background:var(--dsw-alias-border-l1);border:0;margin:18px 0}
.prt-settingRow{display:flex;align-items:flex-start;justify-content:space-between;gap:18px;padding:12px 0;border-bottom:1px solid var(--dsw-alias-border-l1)}
.prt-settingRow:last-child{border-bottom:0}
.prt-settingText{min-width:0;flex:1}
.prt-settingTitle{font-size:13px;font-weight:650}
.prt-settingControl{flex:none;width:min(360px,46%)}
.prt-settingControl .prt-input,.prt-settingControl .prt-select{width:100%}
.prt-switch{appearance:none;width:38px;height:22px;border-radius:999px;border:0;background:var(--dsw-alias-border-l2);position:relative;cursor:pointer;flex:none;padding:0;margin-top:2px}
.prt-switch::after{content:"";position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:var(--dsw-alias-bg-base);transition:left .15s ease}
.prt-switch[aria-checked="true"]{background:var(--dsw-alias-brand-primary)}
.prt-switch[aria-checked="true"]::after{left:19px}
.prt-switch:disabled{opacity:.5;cursor:not-allowed}
.prt-footerBar{position:sticky;bottom:0;display:flex;justify-content:flex-end;gap:8px;align-items:center;padding:12px 0;margin-top:16px;background:var(--dsw-alias-bg-base);border-top:1px solid var(--dsw-alias-border-l1)}
.prt-footerBar .prt-pill{margin-right:auto}
.prt-modalBackdrop{position:fixed;inset:0;z-index:1000;background:color-mix(in srgb,var(--dsw-alias-bg-base) 72%,transparent);display:flex;align-items:center;justify-content:center;padding:24px;backdrop-filter:blur(2px)}
.prt-modal{width:min(480px,100%);box-sizing:border-box;background:var(--dsw-alias-bg-overlay);border:1px solid var(--dsw-alias-border-l2);border-radius:14px;padding:20px;box-shadow:0 18px 48px color-mix(in srgb,var(--dsw-alias-bg-base) 55%,transparent)}
.prt-modalTitle{font-size:16px;font-weight:650;margin-bottom:8px}
.prt-modalText{font-size:13px;color:var(--dsw-alias-label-secondary);line-height:1.6;white-space:pre-wrap;overflow-wrap:anywhere}
.prt-modalActions{display:flex;justify-content:flex-end;gap:8px;margin-top:18px;flex-wrap:wrap}
.prt-spinner{width:12px;height:12px;border-radius:50%;border:2px solid currentColor;border-right-color:transparent;display:inline-block;animation:prt-spin .8s linear infinite}
@keyframes prt-spin{to{transform:rotate(360deg)}}
.prt-svg{display:block;flex:none}
@media (max-width:760px){.prt-wrap{padding:18px 16px 48px}.prt-formGrid{grid-template-columns:1fr}.prt-settingRow{flex-direction:column;gap:8px}.prt-settingControl{width:100%}.prt-head{gap:12px}}
`

    function formatTime(value, t, neverText) {
      if (!value) return neverText || t('common.never')
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return String(value)
      return date.toLocaleString()
    }

    function shortSha(value) {
      return typeof value === 'string' ? value.slice(0, 7) : ''
    }

    function formatText(template, vars) {
      return String(template).replace(/\{(\w+)\}/g, (_, key) => vars && vars[key] !== undefined ? String(vars[key]) : '')
    }

    function tpl(t, key, vars) {
      const value = t(key)
      return formatText(value === undefined || value === null ? key : value, vars)
    }

    const PERMISSION_NAME_KEYS = {
      'read-only': 'permission.read-only.name',
      'workspace-write': 'permission.workspace-write.name',
      'danger-full-access': 'permission.danger-full-access.name',
    }
    const PERMISSION_DESC_KEYS = {
      'read-only': 'permission.read-only.desc',
      'workspace-write': 'permission.workspace-write.desc',
      'danger-full-access': 'permission.danger-full-access.desc',
    }
    const AGENT_PRESET_KEYS = {
      standard: 'preset.standard',
      chat: 'preset.chat',
      ptc: 'preset.ptc',
      minimal: 'preset.minimal',
      cordis: 'preset.cordis',
    }

    function friendlyPermission(value, fallback, t) {
      const key = PERMISSION_NAME_KEYS[value]
      return key ? t(key) : (fallback || value)
    }

    function permissionDescription(value, fallback, t) {
      const key = PERMISSION_DESC_KEYS[value]
      return key ? t(key) : fallback
    }

    function friendlyAgentPreset(id, fallback, t) {
      const key = AGENT_PRESET_KEYS[id]
      return key ? t(key) : (fallback || id)
    }

    function fullTime(value) {
      if (!value) return ''
      const date = new Date(value)
      return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString()
    }

    function relativeTime(value, t) {
      if (!value) return t('common.never')
      const time = Date.parse(value)
      if (!Number.isFinite(time)) return String(value)
      const diff = Math.max(0, Date.now() - time)
      if (diff < 45 * 1000) return t('time.justNow')
      const minutes = Math.floor(diff / 60000)
      if (minutes < 60) return tpl(t, 'time.minutesAgo', { n: Math.max(1, minutes) })
      const hours = Math.floor(minutes / 60)
      if (hours < 24) return tpl(t, 'time.hoursAgo', { n: hours })
      return tpl(t, 'time.daysAgo', { n: Math.floor(hours / 24) })
    }

    function shortPath(value) {
      const text = String(value || '')
      if (!text) return ''
      const parts = text.replace(/\\/g, '/').replace(/\/+$/, '').split('/').filter(Boolean)
      if (parts.length <= 2) return text
      return '…/' + parts.slice(-2).join('/')
    }

    function Mark() {
      return h('svg', { className: 'prt-svg', width: 24, height: 24, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: 'M12 3l7.5 3v5.4c0 4.6-3 8.1-7.5 10.1-4.5-2-7.5-5.5-7.5-10.1V6L12 3z' }),
        h('path', { d: 'M8.5 8.3h7M8.2 10.8h7.6M9 13.3h6M10 15.8h4' }))
    }

    function SidebarIcon(props) {
      const size = props && Number.isFinite(props.size) ? props.size : 18
      return h('svg', { className: 'prt-svg', width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: 'M12 3l7.2 2.9v5.2c0 4.5-2.9 7.9-7.2 9.9-4.3-2-7.2-5.4-7.2-9.9V5.9L12 3z' }),
        h('path', { d: 'M8.6 8.3h6.8M8.2 10.8h7.6M9 13.3h6M10 15.8h4' }))
    }

    function Pill(props) {
      return h('span', { className: 'prt-pill ' + (props.tone ? 'prt-pill--' + props.tone : '') },
        props.dot ? h('span', { className: 'prt-dot', 'aria-hidden': true }) : null,
        props.children)
    }

    function Switch(props) {
      return h('button', {
        type: 'button', role: 'switch', className: 'prt-switch', 'aria-checked': props.checked ? 'true' : 'false',
        'aria-label': props.label, disabled: props.disabled === true, onClick: () => props.onChange && props.onChange(!props.checked),
      })
    }

    function Spinner() {
      return h('span', { className: 'prt-spinner', 'aria-hidden': true })
    }

    function statusTone(status) {
      if (status === 'done') return 'ok'
      if (status === 'running') return 'brand'
      if (status === 'error') return 'err'
      if (status === 'blocked') return 'warn'
      if (status === 'queued' || status === 'preparing') return 'brand'
      return 'dim'
    }

    function taskDisplayState(task, autoMergeActive) {
      const merged = Boolean(task.fixPrMergedAt) || task.fixPrState === 'merged'
      if (task.status === 'done' && task.fixPrUrl && !merged) {
        if (task.fixPrState === 'closed') return { status: 'fixPrClosed', toneStatus: 'blocked', bucket: 'attention' }
        if (task.autoMergeTerminal === true || (Boolean(task.fixPrMergeErrorCode) && (!autoMergeActive || !task.autoMergeRequestedAt))) {
          return { status: 'mergeBlocked', toneStatus: 'blocked', bucket: 'attention' }
        }
        return { status: 'pendingMerge', toneStatus: 'running', bucket: 'pending' }
      }
      const status = task.phase === 'preparing' ? 'preparing' : task.status
      const bucket = task.status === 'done' ? 'done'
        : task.status === 'cancelled' ? 'cancelled'
          : (task.status === 'blocked' || task.status === 'error') ? 'attention' : 'active'
      return { status, toneStatus: task.status, bucket }
    }

    function selectField(label, value, onChange, options, hint, key, disabled) {
      return h('label', { className: 'prt-field', key: key || label },
        h('span', { className: 'prt-label' }, label),
        h('select', { className: 'prt-select', value: value === undefined || value === null ? '' : value, disabled: disabled === true, onChange: event => onChange(event.target.value) },
          options.map(option => h('option', { key: option.value, value: option.value }, option.label))),
        hint ? h('span', { className: 'prt-hint' }, hint) : null)
    }

    function inputField(label, value, onChange, options, hint, key) {
      const opts = options || {}
      return h('label', { className: 'prt-field' + (opts.full ? ' prt-field--full' : ''), key: key || label },
        h('span', { className: 'prt-label' }, label),
        h('input', {
          className: 'prt-input', type: opts.type || 'text', value: value === undefined || value === null ? '' : value,
          placeholder: opts.placeholder || '', min: opts.min, max: opts.max, disabled: opts.disabled === true,
          onChange: event => onChange(event.target.value),
        }),
        hint ? h('span', { className: 'prt-hint' }, hint) : null)
    }

    function TowerPage(props) {
      const t = typeof props.t === 'function' ? props.t : key => zh[key] || key
      const apiRef = useRef(props.api || {})
      const api = apiRef.current
      const [snap, setSnap] = useState(null)
      const [workspaces, setWorkspaces] = useState([])
      const [catalog, setCatalog] = useState(null)
      const [tab, setTab] = useState('monitor')
      const [banner, setBanner] = useState(null)
      const [busy, setBusy] = useState('')
      const [showAdd, setShowAdd] = useState(false)
      const [repoFilter, setRepoFilter] = useState('')
      const [repoChoice, setRepoChoice] = useState('')
      const [workspaceChoice, setWorkspaceChoice] = useState('')
      const [dirValue, setDirValue] = useState('')
      const [branchValue, setBranchValue] = useState('')
      const [draft, setDraft] = useState(null)
      const [confirmState, setConfirmState] = useState(null)
      const [loadError, setLoadError] = useState(null)
      const [bootKey, setBootKey] = useState(0)
      const [taskFilter, setTaskFilter] = useState('all')
      const [taskQuery, setTaskQuery] = useState('')
      const [mergingTaskId, setMergingTaskId] = useState(null)
      const aliveRef = useRef(true)
      const snapRef = useRef(null)
      snapRef.current = snap

      const notify = useCallback((tone, text) => {
        setBanner({ tone, text })
      }, [])

      const refreshState = useCallback(async () => {
        const res = await api.call('state')
        if (!aliveRef.current) return res
        if (res.ok) setSnap(res.value)
        return res
      }, [api])

      const refreshWorkspaces = useCallback(async () => {
        const res = await api.call('workspaces')
        if (aliveRef.current && res.ok && Array.isArray(res.value)) setWorkspaces(res.value)
        return res
      }, [api])

      const refreshCatalog = useCallback(async () => {
        const res = await api.call('catalog')
        if (aliveRef.current && res.ok) setCatalog(res.value)
        return res
      }, [api])

      useEffect(() => {
        aliveRef.current = true
        let active = true
        setLoadError(null)
        ;(async () => {
          const [stateRes] = await Promise.all([api.call('state'), refreshWorkspaces(), refreshCatalog()])
          if (!active) return
          if (stateRes.ok) {
            setLoadError(null)
            setSnap(stateRes.value)
            const settings = stateRes.value.settings
            setDraft({ ...settings })
            const repoSet = stateRes.value.repos && Array.isArray(stateRes.value.repos.items) && stateRes.value.repos.items.length > 0
            if (!repoSet) void api.call('refreshRepos').then(refreshState)
          } else {
            const message = tpl(t, 'misc.loadFailed', { message: stateRes.message || stateRes.code || 'unknown' })
            setLoadError(message)
            notify('err', message)
          }
        })().catch(error => {
          if (!active) return
          const message = tpl(t, 'misc.loadFailed', { message: error && error.message ? error.message : String(error) })
          setLoadError(message)
          notify('err', message)
        })
        const timer = setInterval(() => { void refreshState() }, 5000)
        return () => { active = false; aliveRef.current = false; clearInterval(timer) }
      }, [api, refreshState, refreshWorkspaces, refreshCatalog, notify, t, bootKey])

      const run = useCallback(async (name, fn) => {
        if (busy) return
        setBusy(name)
        try {
          const result = await fn()
          return result
        } catch (error) {
          notify('err', (error && error.message) || t('common.failed'))
          return undefined
        } finally {
          if (aliveRef.current) setBusy('')
        }
      }, [busy, notify, t])

      const onPollNow = useCallback(() => run('poll', async () => {
        const res = await api.call('pollNow')
        if (!res.ok) { notify('err', res.message || t('common.failed')); return }
        if (res.value && res.value.skipped) { notify('warn', t('misc.pollAlreadyRunning')); await refreshState(); return }
        await refreshState()
        const v = res.value || {}
        if (Array.isArray(v.errors) && v.errors.length > 0) notify('warn', tpl(t, 'misc.pollFailed', { count: v.errors.length }))
        else notify('ok', tpl(t, 'misc.pollDone', { created: v.newTasks || 0, watches: v.watches || 0 }))
      }), [api, busy, refreshState, notify, t])

      const onRefreshRepos = useCallback(() => run('repos', async () => {
        const res = await api.call('refreshRepos')
        if (!res.ok) { notify('err', res.message || t('common.failed')); return }
        await refreshState()
        if (res.value && res.value.error) notify('warn', res.value.error)
        else notify('ok', t('misc.reposRefreshed'))
      }), [api, busy, refreshState, notify, t])

      const onConfirm = useCallback(async () => {
        const current = confirmState
        if (!current) return
        setConfirmState(null)
        await current.onConfirm()
      }, [confirmState])

      useEffect(() => {
        if (!confirmState || typeof window === 'undefined') return undefined
        const onKeyDown = event => {
          if (event.key === 'Escape') setConfirmState(null)
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
      }, [confirmState])

      // ---- Monitor tab ----
      const repos = useMemo(() => (snap && snap.repos && Array.isArray(snap.repos.items)) ? snap.repos.items : [], [snap])
      const filteredRepos = useMemo(() => {
        const q = repoFilter.trim().toLowerCase()
        return (q ? repos.filter(r => (r.fullName + ' ' + (r.description || '')).toLowerCase().includes(q)) : repos).slice(0, 80)
      }, [repos, repoFilter])
      const watchedRepos = useMemo(() => new Set((snap && snap.watches ? snap.watches : []).map(w => String(w.repo).toLowerCase())), [snap])
      const settingsDirty = useMemo(() => {
        if (!snap || !draft) return false
        const coerce = value => value ? ({
          ...value,
          pollIntervalSeconds: Number(value.pollIntervalSeconds),
          maxRounds: Number(value.maxRounds),
          maxHandoffs: Number(value.maxHandoffs),
          maxConflictRepairs: Number(value.maxConflictRepairs),
          maxConcurrentTasks: Number(value.maxConcurrentTasks),
          roundTimeoutMinutes: Number(value.roundTimeoutMinutes),
        }) : null
        return JSON.stringify(coerce(draft)) !== JSON.stringify(coerce(snap.settings))
      }, [snap, draft])

      const openAdd = useCallback(() => {
        setShowAdd(true)
        setBanner(null)
        if (!snapRef.current || !snapRef.current.repos || !snapRef.current.repos.fetchedAt || !Array.isArray(snapRef.current.repos.items) || snapRef.current.repos.items.length === 0) void onRefreshRepos()
        void refreshWorkspaces()
      }, [onRefreshRepos, refreshWorkspaces])

      const addWatch = useCallback(() => run('addWatch', async () => {
        if (!repoChoice) { notify('err', t('monitor.repo')); return }
        const usingDir = workspaceChoice === '__dir__'
        if (!workspaceChoice) { notify('err', t('monitor.workspace')); return }
        const res = await api.call('addWatch', {
          repo: repoChoice,
          workspaceId: usingDir ? '' : workspaceChoice,
          workspacePath: usingDir ? dirValue.trim() : '',
          branch: branchValue.trim(),
        })
        if (!res.ok) { notify('err', res.message || t('common.failed')); return }
        setShowAdd(false)
        setRepoChoice('')
        setWorkspaceChoice('')
        setDirValue('')
        setBranchValue('')
        setRepoFilter('')
        await refreshState()
        notify('ok', t('monitor.watchAdded'))
      }), [api, busy, repoChoice, workspaceChoice, dirValue, branchValue, refreshState, notify, t])

      const toggleWatch = useCallback(async (watch) => {
        const res = await api.call('updateWatch', { id: watch.id, patch: { enabled: !watch.enabled } })
        if (!res.ok) notify('err', res.message || t('common.failed'))
        await refreshState()
      }, [api, refreshState, notify, t])

      const removeWatch = useCallback((watch) => {
        setConfirmState({
          title: t('monitor.removeWatch'),
          text: tpl(t, 'monitor.removeConfirm', { repo: watch.repo }),
          yesLabel: t('common.remove'),
          noLabel: t('common.cancel'),
          onConfirm: async () => {
            const res = await api.call('removeWatch', { id: watch.id })
            if (!res.ok) { notify('err', res.message || t('common.failed')); return }
            await refreshState()
            notify('ok', t('monitor.watchRemoved'))
          },
        })
      }, [api, refreshState, notify, t])

      // ---- Settings helpers ----
      const groups = (catalog && Array.isArray(catalog.groups)) ? catalog.groups : []
      const providerValue = draft ? (draft.provider || '__default__') : '__default__'
      const currentGroup = groups.find(g => g.id === draft?.provider) || null
      const currentModels = currentGroup && Array.isArray(currentGroup.models) ? currentGroup.models : []
      const currentModel = currentModels.find(m => m.id === draft?.model) || null
      const reasoningEfforts = currentModel && currentModel.reasoning && Array.isArray(currentModel.reasoning.efforts) ? currentModel.reasoning.efforts : []
      const permissionOptions = (catalog && Array.isArray(catalog.permissionPresets) && catalog.permissionPresets.length > 0)
        ? catalog.permissionPresets.map(p => ({ value: p.value, label: friendlyPermission(p.value, p.name || p.value, t) }))
        : [{ value: 'danger-full-access', label: 'danger-full-access' }, { value: 'workspace-write', label: 'workspace-write' }, { value: 'read-only', label: 'read-only' }]
          .map(p => ({ value: p.value, label: friendlyPermission(p.value, p.label, t) }))
      const agentPresetOptions = (catalog && Array.isArray(catalog.agentPresets) && catalog.agentPresets.length > 0)
        ? catalog.agentPresets.map(p => ({ value: p.id, label: friendlyAgentPreset(p.id, p.name || p.id, t) }))
        : [{ value: 'standard', label: friendlyAgentPreset('standard', 'standard', t) }]

      const patchDraft = useCallback((patch) => setDraft(prev => prev ? { ...prev, ...patch } : prev), [])

      const onProviderChange = useCallback((value) => {
        if (value === '__default__') { patchDraft({ provider: '', model: '', reasoningEffort: '' }); return }
        const group = groups.find(g => g.id === value)
        const first = group && Array.isArray(group.models) && group.models.length > 0 ? group.models[0] : null
        patchDraft({ provider: value, model: first ? first.id : '', reasoningEffort: '' })
      }, [groups, patchDraft])

      const saveSettings = useCallback(() => run('save', async () => {
        if (!draft) return
        const patch = {
          ...draft,
          pollIntervalSeconds: Number(draft.pollIntervalSeconds),
          maxRounds: Number(draft.maxRounds),
          maxHandoffs: Number(draft.maxHandoffs),
          maxConflictRepairs: Number(draft.maxConflictRepairs),
          maxConcurrentTasks: Number(draft.maxConcurrentTasks),
          roundTimeoutMinutes: Number(draft.roundTimeoutMinutes),
        }
        const res = await api.call('saveSettings', { patch })
        if (!res.ok) { notify('err', tpl(t, 'settings.saveFailed', { message: res.message || res.code || 'unknown' })); return }
        setDraft({ ...res.value })
        await refreshState()
        notify('ok', t('settings.saved'))
      }), [api, busy, draft, refreshState, notify, t])

      const openSession = useCallback((sessionId) => {
        let ok = false
        try { ok = typeof api.openSession === 'function' ? api.openSession(sessionId) === true : false } catch { ok = false }
        if (!ok) notify('warn', t('misc.sessionOpenFailed'))
      }, [api, notify, t])

      const cancelTask = useCallback((task) => {
        setConfirmState({
          title: t('tasks.cancel'),
          text: t('tasks.cancelConfirm'),
          yesLabel: t('tasks.cancel'),
          noLabel: t('tasks.keepTask'),
          onConfirm: async () => {
            const res = await api.call('cancelTask', { id: task.id })
            if (!res.ok) { notify('err', res.message || t('common.failed')); return }
            await refreshState()
            notify('ok', t('tasks.cancelDone'))
          },
        })
      }, [api, refreshState, notify, t])

      const retryTask = useCallback(async (task) => {
        const res = await api.call('retryTask', { id: task.id })
        if (!res.ok) { notify('err', res.message || t('common.failed')); return }
        await refreshState()
        notify('ok', t('tasks.retryDone'))
      }, [api, refreshState, notify, t])

      const mergeFixPr = useCallback((task) => {
        setConfirmState({
          title: t('tasks.mergeConfirmTitle'),
          text: tpl(t, 'tasks.mergeConfirmText', { url: task.fixPrUrl }),
          yesLabel: t('tasks.mergeFixPr'),
          noLabel: t('common.cancel'),
          onConfirm: async () => {
            setMergingTaskId(task.id)
            try {
              const res = await api.call('mergeFixPr', { id: task.id })
              if (!res.ok) { await refreshState(); notify('err', res.message || t('common.failed')); return }
              await refreshState()
              notify('ok', res.value && res.value.alreadyMerged ? t('tasks.mergeAlreadyDone') : t('tasks.mergeDone'))
            } catch (error) {
              notify('err', (error && error.message) || t('common.failed'))
            } finally {
              setMergingTaskId(null)
            }
          },
        })
      }, [api, refreshState, notify, t])

      if (!snap) {
        return h('div', { className: 'prt-root' }, h('div', { className: 'prt-wrap' },
          loadError
            ? h('div', { className: 'prt-empty' },
              h('div', { className: 'prt-emptyTitle' }, t('common.failed')),
              h('p', { className: 'prt-emptyText' }, loadError),
              h('div', { className: 'prt-row', style: { justifyContent: 'center', marginTop: '14px' } },
                h('button', { type: 'button', className: 'prt-btn prt-btn--primary', onClick: () => setBootKey(key => key + 1) }, t('common.retry'))))
            : h('div', { className: 'prt-empty' }, h('div', { className: 'prt-row', style: { justifyContent: 'center' } }, h(Spinner), h('span', null, t('common.loading'))))))
      }

      const settings = snap.settings
      const runtime = snap.runtime || {}
      const tasks = Array.isArray(snap.tasks) ? snap.tasks : []
      const watches = Array.isArray(snap.watches) ? snap.watches : []
      const enabled = settings.enabled !== false
      const autoMergeActive = enabled && settings.autoMergeFixPr === true
      const ghReady = runtime.githubAuth && runtime.githubAuth.ready === true
      const ghKnown = runtime.githubAuth !== null && runtime.githubAuth !== undefined
      const runningCount = tasks.filter(task => task.status === 'running').length
      const queuedCount = tasks.filter(task => task.status === 'queued').length
      const maxRounds = Number(settings.maxRounds) || 50
      const maxHandoffs = Number(settings.maxHandoffs) || 0
      const enabledWatches = watches.filter(watch => watch.enabled).length
      const noActiveWatch = enabled && enabledWatches === 0
      const allPaused = enabled && watches.length > 0 && enabledWatches === 0
      const headerTone = !enabled ? 'dim' : noActiveWatch ? 'warn' : (runtime.polling || runningCount > 0) ? 'brand' : 'ok'
      const headerLabel = !enabled ? t('status.disabled') : noActiveWatch ? t('status.noWatches') : (runtime.polling || runningCount > 0) ? t('status.running') : t('status.idle')
      const missingServices = []
      if (runtime.services) {
        for (const [key, present] of Object.entries(runtime.services)) if (present === false) missingServices.push(key)
      }

      const renderBanner = () => {
        if (!banner) return null
        return h('div', { className: 'prt-banner prt-banner--' + (banner.tone === 'err' ? 'err' : banner.tone === 'ok' ? 'ok' : 'warn'), role: banner.tone === 'err' ? 'alert' : 'status' },
          h('span', null, banner.text),
          h('button', { type: 'button', className: 'prt-x', 'aria-label': t('common.close'), onClick: () => setBanner(null) }, '×'))
      }

      const addBlocked = busy === 'addWatch' || !repoChoice || !workspaceChoice || (workspaceChoice === '__dir__' && !dirValue.trim())
      const addHint = !repoChoice || !workspaceChoice
        ? t('monitor.addDisabledHint')
        : (workspaceChoice === '__dir__' && !dirValue.trim() ? t('monitor.addDisabledDirHint') : '')

      const renderMonitor = () => h('div', null,
        runtime.githubAuth && runtime.githubAuth.ready === false
          ? h('div', { className: 'prt-banner prt-banner--warn' }, tpl(t, 'monitor.ghMissingHint', { message: runtime.githubAuth.message || runtime.githubAuth.code || 'unavailable' }))
          : null,
        h('div', { className: 'prt-cardHead', style: { marginBottom: '14px' } },
          h('div', null,
            h('div', { style: { fontWeight: 650 } }, t('tab.monitor')),
            h('div', { className: 'prt-small prt-muted', style: { marginTop: '3px' } }, t('monitor.repoCache'))),
          h('div', { className: 'prt-row' },
            h('button', { type: 'button', className: 'prt-btn prt-btn--sm', disabled: busy === 'repos', onClick: onRefreshRepos }, busy === 'repos' ? h(Spinner) : null, t('monitor.refreshRepos')),
            h('button', { type: 'button', className: 'prt-btn prt-btn--primary prt-btn--sm', onClick: () => showAdd ? setShowAdd(false) : openAdd() }, showAdd ? t('common.close') : '+ ' + t('monitor.addWatch')))),
        showAdd ? h('div', { className: 'prt-card', role: 'form', 'aria-label': t('monitor.addWatch') },
          h('div', { className: 'prt-formGrid' },
            h('div', { className: 'prt-field prt-field--full' },
              h('span', { className: 'prt-label' }, t('monitor.repo')),
              h('div', { className: 'prt-searchWrap' },
                h('input', { className: 'prt-input', value: repoFilter, placeholder: t('monitor.repoSearch'), onChange: event => setRepoFilter(event.target.value), 'aria-label': t('monitor.repoSearch') }),
                repoFilter ? h('button', { type: 'button', className: 'prt-btn prt-btn--sm prt-btn--ghost', onClick: () => setRepoFilter(''), 'aria-label': t('monitor.clearFilter') }, '×') : null),
              h('div', { className: 'prt-repoList' },
                (snap.repos && snap.repos.fetchedAt === null)
                  ? h('div', { className: 'prt-muted prt-small', style: { padding: '10px' } }, t('monitor.reposLoading'))
                  : filteredRepos.length === 0
                    ? h('div', { className: 'prt-muted prt-small', style: { padding: '10px' } }, t('monitor.repoEmpty'))
                    : filteredRepos.map(repo => {
                      const watched = watchedRepos.has(String(repo.fullName).toLowerCase())
                      return h('button', {
                        key: repo.fullName, type: 'button', className: 'prt-repoOpt', 'aria-pressed': repoChoice === repo.fullName ? 'true' : 'false',
                        disabled: watched, onClick: () => { if (!watched) setRepoChoice(repo.fullName) },
                      }, h('span', { style: { minWidth: 0 } },
                        h('span', { style: { display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, repo.fullName),
                        repo.description ? h('span', { className: 'prt-repoOptDesc', style: { display: 'block' } }, repo.description) : null),
                      watched ? h('span', { className: 'prt-pill prt-pill--dim' }, t('monitor.alreadyWatched')) : null)
                    })),
              repoChoice ? h('div', { className: 'prt-selected' }, tpl(t, 'monitor.selectedRepo', { repo: repoChoice })) : null,
              snap.repos && snap.repos.error ? h('span', { className: 'prt-errText' }, snap.repos.error) : null),
            selectField(t('monitor.workspace'), workspaceChoice, setWorkspaceChoice, [
              { value: '', label: t('monitor.workspacePlaceholder') },
              ...workspaces.map(w => ({ value: w.id, label: w.title + ' — ' + w.path })),
              { value: '__dir__', label: t('monitor.directoryMode') },
            ], workspaces.length === 0 ? t('monitor.noWorkspaces') : null),
            workspaceChoice === '__dir__'
              ? inputField(t('monitor.directoryMode'), dirValue, setDirValue, { placeholder: t('monitor.directoryPlaceholder') })
              : h('div', null),
            h('div', { className: 'prt-field prt-field--full' },
              h('span', { className: 'prt-label' }, t('monitor.branch')),
              h('input', { className: 'prt-input', value: branchValue, placeholder: t('monitor.branchPlaceholder'), onChange: event => setBranchValue(event.target.value) })),
            h('div', { className: 'prt-row prt-field--full', style: { justifyContent: 'flex-end' } },
              addHint ? h('span', { className: 'prt-hint', style: { marginRight: 'auto' } }, addHint) : null,
              h('button', { type: 'button', className: 'prt-btn', onClick: () => setShowAdd(false) }, t('common.close')),
              h('button', { type: 'button', className: 'prt-btn prt-btn--primary', disabled: addBlocked, onClick: addWatch },
                busy === 'addWatch' ? h(Spinner) : null, busy === 'addWatch' ? t('monitor.adding') : t('common.add'))))) : null,
        watches.length === 0
          ? h('div', { className: 'prt-empty', style: { marginTop: '14px' } },
            h('div', { className: 'prt-emptyTitle' }, t('monitor.noWatches')),
            h('p', { className: 'prt-emptyText' }, t('monitor.noWatchesHint')),
            h('div', { className: 'prt-emptySteps' },
              h('div', null, t('monitor.emptyStep1')),
              h('div', null, t('monitor.emptyStep2')),
              h('div', null, t('monitor.emptyStep3'))),
            h('div', { className: 'prt-emptyActions' },
              h('button', { type: 'button', className: 'prt-btn prt-btn--primary', onClick: openAdd }, '+ ' + t('monitor.emptyCta'))))
          : watches.map(watch => h('div', { key: watch.id, className: 'prt-card' },
            h('div', { className: 'prt-cardHead' },
              h('div', { style: { minWidth: 0, flex: '1 1 320px' } },
                h('div', { className: 'prt-row' },
                  h('span', { className: 'prt-repo' }, watch.repo),
                  h('span', { className: 'prt-pill ' + (watch.enabled ? 'prt-pill--ok' : 'prt-pill--dim') }, h('span', { className: 'prt-dot', 'aria-hidden': true }), watch.enabled ? t('monitor.watchEnabled') : t('monitor.watchDisabled'))),
                h('div', { className: 'prt-path', title: watch.workspacePath }, watch.workspaceTitle ? watch.workspaceTitle + ' · ' + shortPath(watch.workspacePath) : shortPath(watch.workspacePath)),
                h('div', { className: 'prt-meta' },
                  h('span', null, watch.branch ? tpl(t, 'monitor.branchFilter', { branch: watch.branch }) : t('monitor.allBranches')),
                  h('span', { title: fullTime(watch.lastPolledAt) }, tpl(t, 'monitor.lastPolled', { time: relativeTime(watch.lastPolledAt, t) })),
                  h('span', { title: fullTime(watch.since) }, tpl(t, 'monitor.since', { time: relativeTime(watch.since, t) }))),
                watch.lastError ? h('div', { className: 'prt-errText' }, tpl(t, 'monitor.watchError', { message: watch.lastError })) : null),
              h('div', { className: 'prt-row' },
                h('button', { type: 'button', className: 'prt-btn prt-btn--sm', onClick: () => { setTaskFilter('all'); setTaskQuery(watch.repo); setTab('tasks') } }, t('monitor.viewTasks')),
                h('button', { type: 'button', className: 'prt-btn prt-btn--sm', 'aria-pressed': watch.enabled ? 'true' : 'false', onClick: () => toggleWatch(watch) }, watch.enabled ? t('monitor.pauseWatch') : t('monitor.enableWatch')),
                h('button', { type: 'button', className: 'prt-btn prt-btn--sm prt-btn--ghost prt-btn--danger', onClick: () => removeWatch(watch) }, t('monitor.removeWatch')))))))

      const publicTaskCard = task => {
        const display = taskDisplayState(task, autoMergeActive)
        const conflictActive = (task.status === 'running' && task.phase === 'resolving-conflicts')
          || (task.status === 'queued' && task.pendingKind === 'conflict')
        const isFinished = task.status === 'done' || task.status === 'blocked' || task.status === 'error' || task.status === 'cancelled'
        const sessions = Array.isArray(task.sessionIds) ? task.sessionIds : []
        const shownSummary = task.summary || task.lastSummary || ''
        const fullPath = task.worktreePath || task.workspacePath || ''
        const fixPrLabel = (task.fixPrMergedAt || task.fixPrState === 'merged') ? t('tasks.fixPrMerged')
          : task.fixPrState === 'closed' ? t('tasks.fixPrClosed')
            : task.fixPrDraft === true ? t('tasks.fixPrDraft') : t('tasks.fixPr')
        const canMergeFixPr = Boolean(task.fixPrUrl) && task.status === 'done' && !task.fixPrMergedAt && task.fixPrState !== 'closed' && task.fixPrState !== 'merged'
        const autoRequested = Boolean(task.autoMergeRequestedAt) && !task.fixPrMergedAt && task.fixPrState !== 'closed' && task.fixPrState !== 'merged'
        const autoPending = task.status === 'done' && autoRequested && autoMergeActive
        const fixPrMerging = mergingTaskId === task.id || task.fixPrMerging === true
        const manualMergeError = !task.fixPrMergedAt && task.fixPrState !== 'closed' && task.fixPrState !== 'merged' ? (task.fixPrMergeError || null) : null
        const recoverableTerminal = task.autoMergeErrorCode === 'PRTOWER_PR_CONFLICT' || task.autoMergeErrorCode === 'PRTOWER_PR_BEHIND'
        return h('div', { key: task.id, className: 'prt-card' },
          h('div', { className: 'prt-taskHead' },
            h('div', { style: { minWidth: 0, flex: '1 1 340px' } },
              h('div', { className: 'prt-taskTitle' }, h('a', { href: task.url, target: '_blank', rel: 'noreferrer noopener' }, '#' + task.number + ' ' + task.title)),
              h('div', { className: 'prt-meta' },
                h('span', null, task.repo),
                h('span', null, t('tasks.mergeShort') + ' ' + shortSha(task.mergeCommitSha)),
                h('span', null, tpl(t, 'tasks.mode', { mode: task.mode === 'review' ? t('tasks.mode.review') : t('tasks.mode.review-fix') })),
                h('span', null, tpl(t, 'tasks.rounds', { used: task.roundsUsed || 0, max: task.maxRounds || maxRounds })),
                h('span', null, tpl(t, 'tasks.handoffs', { used: task.handoffCount || 0, max: task.maxHandoffs !== null && task.maxHandoffs !== undefined ? task.maxHandoffs : maxHandoffs })),
                h('span', { title: fullTime(task.updatedAt) }, tpl(t, 'tasks.updatedAt', { time: relativeTime(task.updatedAt, t) })),
                task.fixPrMergedAt ? h('span', { title: fullTime(task.fixPrMergedAt) }, tpl(t, 'tasks.mergedAt', { time: relativeTime(task.fixPrMergedAt, t) })) : null),
              h('div', { className: 'prt-path', title: fullPath }, tpl(t, 'tasks.workspace', { path: shortPath(fullPath) })),
              task.cleanupState === 'done'
                ? h('div', { className: 'prt-hint', style: { marginTop: '4px' }, title: fullTime(task.cleanupAt) }, t('tasks.worktreeCleaned'))
                : task.cleanupReason
                  ? h('div', { className: 'prt-warnText', style: { marginTop: '4px' } }, tpl(t, 'tasks.worktreeCleanupKept', { reason: task.cleanupReason }))
                  : null,
              conflictActive
                ? h('div', { className: 'prt-hint', style: { marginTop: '4px' } }, tpl(t, 'tasks.conflictResolving', {
                    attempt: task.conflictRepairCount || 1,
                    max: task.maxConflictRepairs !== null && task.maxConflictRepairs !== undefined ? task.maxConflictRepairs : (settings.maxConflictRepairs ?? 2),
                  }))
                : null),
            h('div', { className: 'prt-row' },
              h(Pill, { tone: statusTone(display.toneStatus), dot: true }, t('status.' + display.status)),
              task.fixPrUrl ? h('a', { className: 'prt-link prt-small', href: task.fixPrUrl, target: '_blank', rel: 'noreferrer noopener' }, fixPrLabel + ' ↗') : null,
              canMergeFixPr
                ? h('button', { type: 'button', className: 'prt-btn prt-btn--sm prt-btn--primary', disabled: mergingTaskId !== null || task.fixPrMerging === true, onClick: () => mergeFixPr(task) }, fixPrMerging ? h(Spinner) : null, fixPrMerging ? t('tasks.merging') : t('tasks.mergeFixPr'))
                : null,
              !isFinished
                ? h('button', { type: 'button', className: 'prt-btn prt-btn--sm prt-btn--danger', onClick: () => cancelTask(task) }, t('tasks.cancel'))
                : (task.status !== 'done' ? h('button', { type: 'button', className: 'prt-btn prt-btn--sm', onClick: () => retryTask(task) }, t('common.retry')) : null))),
          sessions.length > 0 ? h('div', { className: 'prt-sessions' },
            sessions.map((id, index) => h('button', {
              key: id, type: 'button', className: 'prt-btn prt-btn--sm prt-btn--ghost', onClick: () => openSession(id),
            }, (id === task.currentSessionId ? t('tasks.currentSession') : tpl(t, 'tasks.session', { n: index + 1 })) + ' ↗'))) : null,
          autoRequested && task.autoMergeError
            ? h('div', { className: 'prt-warnText', role: 'alert', style: { marginTop: '8px' } }, tpl(t, task.autoMergeTerminal ? (recoverableTerminal ? 'tasks.autoMergeTerminalRetryableError' : 'tasks.autoMergeTerminalError') : 'tasks.autoMergeError', { message: task.autoMergeError }))
            : null,
          manualMergeError
            ? h('div', { className: 'prt-warnText', role: 'alert', style: { marginTop: '8px' } }, tpl(t, 'tasks.mergeError', { message: manualMergeError }))
            : null,
          autoPending && !(autoRequested && task.autoMergeError) && !manualMergeError
            ? h('div', { className: 'prt-hint', role: 'status', style: { marginTop: '8px' } }, task.fixPrMerging ? t('tasks.autoMerging') : t('tasks.autoMergePending'))
            : null,
          task.error ? h('div', { className: 'prt-errText' }, h('strong', null, t('tasks.error') + '：'), task.error) : null,
          task.status === 'blocked' && shownSummary ? h('div', { className: 'prt-warnText' }, shownSummary) : null,
          task.status !== 'blocked' && shownSummary ? h('div', { className: 'prt-summary' }, h('div', { className: 'prt-label', style: { marginBottom: '4px' } }, t('tasks.summary')), shownSummary) : null,
          task.status === 'running' && !shownSummary ? h('div', { className: 'prt-hint', style: { marginTop: '10px' } }, t('tasks.noSummary')) : null)
      }

      const renderTasks = () => {
        if (tasks.length === 0) {
          return h('div', { className: 'prt-empty' },
            h('div', { className: 'prt-emptyTitle' }, t('tasks.empty')),
            h('p', { className: 'prt-emptyText' }, t('tasks.emptyHint')))
        }
        const filters = ['all', 'active', 'pending', 'attention', 'done', 'cancelled']
        const displayOf = task => taskDisplayState(task, autoMergeActive)
        const counts = { all: tasks.length, active: 0, pending: 0, attention: 0, done: 0, cancelled: 0 }
        for (const task of tasks) counts[displayOf(task).bucket] += 1
        const terms = taskQuery.trim().toLowerCase().split(/\s+/).filter(Boolean)
        const filtered = tasks.filter(task => {
          if (taskFilter !== 'all' && displayOf(task).bucket !== taskFilter) return false
          if (terms.length === 0) return true
          const haystack = [
            '#' + task.number, String(task.number), task.title, task.repo, task.summary || '', task.lastSummary || '',
            task.error || '', task.fixBranch || '', task.worktreePath || '',
          ].join(' ').toLowerCase()
          return terms.every(term => haystack.includes(term))
        })
        const groups = ['active', 'pending', 'attention', 'done', 'cancelled']
          .map(bucket => ({ bucket, items: filtered.filter(task => displayOf(task).bucket === bucket) }))
          .filter(group => group.items.length > 0)
        return h('div', null,
          h('div', { className: 'prt-taskTools' },
            h('div', { className: 'prt-filterRow', role: 'group', 'aria-label': t('tab.tasks') },
              filters.map(filter => h('button', {
                key: filter, type: 'button', className: 'prt-chip' + (taskFilter === filter ? ' prt-chip--active' : ''),
                'aria-pressed': taskFilter === filter ? 'true' : 'false', onClick: () => setTaskFilter(filter),
              }, t('tasks.filter.' + filter), h('span', { className: 'prt-count' }, String(counts[filter]))))),
            h('div', { className: 'prt-taskSearch' },
              h('input', {
                className: 'prt-input', type: 'search', value: taskQuery, placeholder: t('tasks.searchPlaceholder'),
                'aria-label': t('tasks.searchPlaceholder'), onChange: event => setTaskQuery(event.target.value),
              }),
              taskQuery ? h('button', { type: 'button', className: 'prt-btn prt-btn--sm prt-btn--ghost', onClick: () => setTaskQuery('') }, t('tasks.clearSearch')) : null)),
          filtered.length === 0
            ? h('div', { className: 'prt-empty' },
              h('div', { className: 'prt-emptyTitle' }, t('tasks.noMatch')),
              h('p', { className: 'prt-emptyText' }, t('tasks.noMatchHint')),
              h('div', { className: 'prt-row', style: { justifyContent: 'center', marginTop: '14px' } },
                h('button', { type: 'button', className: 'prt-btn', onClick: () => { setTaskFilter('all'); setTaskQuery('') } }, t('tasks.clearFilters'))))
            : h('div', { className: 'prt-taskGroups' },
              groups.map(group => h('div', { key: group.bucket, className: 'prt-taskGroup', 'data-status-group': group.bucket },
                h('div', { className: 'prt-taskGroupHead' },
                  h('div', { className: 'prt-taskGroupTitle', role: 'heading', 'aria-level': '2' }, t('tasks.filter.' + group.bucket)),
                  h('span', { className: 'prt-count' }, String(group.items.length))),
                h('div', { className: 'prt-taskGroupList' }, group.items.map(publicTaskCard))))))
      }

      const renderSettings = () => {
        if (!draft) return null
        const providerOptions = [{ value: '__default__', label: t('settings.followDefault') }, ...groups.map(g => ({ value: g.id, label: g.name || g.id }))]
        const followsDefault = providerValue === '__default__'
        const defaultModel = catalog && catalog.defaultModel
        const defaultLabel = defaultModel ? defaultModel.provider + ' / ' + defaultModel.model + (defaultModel.reasoningEffort ? ' · ' + defaultModel.reasoningEffort : '') : null
        const modelOptions = followsDefault
          ? [{ value: '', label: defaultLabel || t('settings.followDefault') }]
          : currentModels.length > 0
            ? currentModels.map(m => ({ value: m.id, label: m.name || m.id }))
            : [{ value: draft.model || '', label: draft.model || t('common.noData') }]
        const effortOptions = [{ value: '', label: t('settings.reasoningDefault') }, ...reasoningEfforts.map(e => ({ value: e.id, label: e.name || e.id }))]
        return h('div', null,
          h('div', { className: 'prt-sectionTitle' }, t('settings.title')),
          h('div', { className: 'prt-card' },
            h('div', { className: 'prt-settingRow' },
              h('div', { className: 'prt-settingText' },
                h('div', { className: 'prt-settingTitle' }, t('settings.enabled')),
                h('div', { className: 'prt-hint' }, t('settings.enabledHint'))),
              h(Switch, { checked: draft.enabled !== false, onChange: value => patchDraft({ enabled: value }), label: t('settings.enabled') })),
            h('div', { className: 'prt-settingRow' },
              h('div', { className: 'prt-settingText' },
                h('div', { className: 'prt-settingTitle' }, t('settings.mode')),
                h('div', { className: 'prt-hint' }, t('settings.modeHint'))),
              h('div', { className: 'prt-settingControl' },
                h('select', { className: 'prt-select', value: draft.mode, onChange: event => patchDraft({ mode: event.target.value }), 'aria-label': t('settings.mode') },
                  h('option', { value: 'review-fix' }, t('tasks.mode.review-fix')),
                  h('option', { value: 'review' }, t('tasks.mode.review'))))),
            h('div', { className: 'prt-settingRow' },
              h('div', { className: 'prt-settingText' },
                h('div', { className: 'prt-settingTitle' }, t('settings.pollInterval')),
                h('div', { className: 'prt-hint' }, t('settings.pollHint'))),
              h('div', { className: 'prt-settingControl' },
                h('input', { className: 'prt-input', type: 'number', min: 10, max: 3600, value: draft.pollIntervalSeconds, onChange: event => patchDraft({ pollIntervalSeconds: event.target.value }), 'aria-label': t('settings.pollInterval') }))),
            h('div', { className: 'prt-settingRow' },
              h('div', { className: 'prt-settingText' },
                h('div', { className: 'prt-settingTitle' }, t('settings.maxRounds')),
                h('div', { className: 'prt-hint' }, t('settings.maxRoundsHint'))),
              h('div', { className: 'prt-settingControl' },
                h('input', { className: 'prt-input', type: 'number', min: 1, max: 200, value: draft.maxRounds, onChange: event => patchDraft({ maxRounds: event.target.value }), 'aria-label': t('settings.maxRounds') }))),
            h('div', { className: 'prt-settingRow' },
              h('div', { className: 'prt-settingText' },
                h('div', { className: 'prt-settingTitle' }, t('settings.maxHandoffs')),
                h('div', { className: 'prt-hint' }, t('settings.maxHandoffsHint'))),
              h('div', { className: 'prt-settingControl' },
                h('input', { className: 'prt-input', type: 'number', min: 0, max: 10, value: draft.maxHandoffs, onChange: event => patchDraft({ maxHandoffs: event.target.value }), 'aria-label': t('settings.maxHandoffs') }))),
            h('div', { className: 'prt-settingRow' },
              h('div', { className: 'prt-settingText' },
                h('div', { className: 'prt-settingTitle' }, t('settings.maxConflictRepairs')),
                h('div', { className: 'prt-hint' }, t('settings.maxConflictRepairsHint'))),
              h('div', { className: 'prt-settingControl' },
                h('input', { className: 'prt-input', type: 'number', min: 0, max: 10, value: draft.maxConflictRepairs, onChange: event => patchDraft({ maxConflictRepairs: event.target.value }), 'aria-label': t('settings.maxConflictRepairs') }))),
            h('div', { className: 'prt-settingRow' },
              h('div', { className: 'prt-settingText' },
                h('div', { className: 'prt-settingTitle' }, t('settings.maxConcurrent')),
                h('div', { className: 'prt-hint' }, t('settings.maxConcurrentHint'))),
              h('div', { className: 'prt-settingControl' },
                h('input', { className: 'prt-input', type: 'number', min: 1, max: 5, value: draft.maxConcurrentTasks, onChange: event => patchDraft({ maxConcurrentTasks: event.target.value }), 'aria-label': t('settings.maxConcurrent') }))),
            h('div', { className: 'prt-settingRow' },
              h('div', { className: 'prt-settingText' },
                h('div', { className: 'prt-settingTitle' }, t('settings.roundTimeout')),
                h('div', { className: 'prt-hint' }, t('settings.roundTimeoutHint'))),
              h('div', { className: 'prt-settingControl' },
                h('input', { className: 'prt-input', type: 'number', min: 1, max: 240, value: draft.roundTimeoutMinutes, onChange: event => patchDraft({ roundTimeoutMinutes: event.target.value }), 'aria-label': t('settings.roundTimeout') }))),
            h('div', { className: 'prt-settingRow' },
              h('div', { className: 'prt-settingText' },
                h('div', { className: 'prt-settingTitle' }, t('settings.autoApprove')),
                h('div', { className: 'prt-hint' }, t('settings.autoApproveHint'))),
              h(Switch, { checked: draft.autoApprove !== false, onChange: value => patchDraft({ autoApprove: value }), label: t('settings.autoApprove') })),
            h('div', { className: 'prt-settingRow' },
              h('div', { className: 'prt-settingText' },
                h('div', { className: 'prt-settingTitle' }, t('settings.autoMergeFixPr')),
                h('div', { className: 'prt-hint' }, t('settings.autoMergeFixPrHint'))),
              h(Switch, { checked: draft.autoMergeFixPr === true, onChange: value => patchDraft({ autoMergeFixPr: value }), label: t('settings.autoMergeFixPr') })),
            h('div', { className: 'prt-settingRow' },
              h('div', { className: 'prt-settingText' },
                h('div', { className: 'prt-settingTitle' }, t('settings.cleanupIgnoredArtifacts')),
                h('div', { className: 'prt-hint' }, t('settings.cleanupIgnoredArtifactsHint'))),
              h(Switch, { checked: draft.cleanupIgnoredArtifacts === true, onChange: value => patchDraft({ cleanupIgnoredArtifacts: value }), label: t('settings.cleanupIgnoredArtifacts') }))),

          h('div', { className: 'prt-sectionTitle' }, t('settings.modelSection')),
          h('div', { className: 'prt-card' },
            defaultLabel ? h('div', { className: 'prt-hint', style: { marginBottom: '12px' } }, tpl(t, 'settings.defaultModel', { model: defaultLabel })) : null,
            catalog && catalog.errors && catalog.errors.models ? h('div', { className: 'prt-warnText' }, tpl(t, 'settings.catalogError', { message: catalog.errors.models })) : null,
            groups.length === 0 ? h('div', { className: 'prt-hint', style: { marginBottom: '12px' } }, t('settings.noModels')) : null,
            h('div', { className: 'prt-formGrid' },
              selectField(t('settings.provider'), providerValue, onProviderChange, providerOptions),
              selectField(t('settings.model'), followsDefault ? '' : draft.model || '', value => patchDraft({ model: value, reasoningEffort: '' }), modelOptions, null, null, followsDefault),
              selectField(t('settings.reasoning'), followsDefault ? '' : draft.reasoningEffort || '', value => patchDraft({ reasoningEffort: value }), effortOptions, null, null, followsDefault || !currentModel || reasoningEfforts.length === 0))),

          h('div', { className: 'prt-sectionTitle' }, t('settings.agentSection')),
          h('div', { className: 'prt-card' },
            h('div', { className: 'prt-formGrid' },
              selectField(t('settings.agentPreset'), draft.agentPreset, value => patchDraft({ agentPreset: value }), agentPresetOptions),
              selectField(t('settings.permissionPreset'), draft.permissionPreset, value => patchDraft({ permissionPreset: value }), permissionOptions, permissionDescription(draft.permissionPreset, t('settings.permissionHint'), t)),
              h('div', { className: 'prt-field' },
                h('span', { className: 'prt-label' }, t('settings.reviewPermissionPreset')),
                h('div', { className: 'prt-hint' }, t('settings.reviewPermissionLocked'))),
              inputField(t('settings.titlePrefix'), draft.titlePrefix, value => patchDraft({ titlePrefix: value })),
              inputField(t('settings.fixBranchPrefix'), draft.fixBranchPrefix, value => patchDraft({ fixBranchPrefix: value })),
              inputField(t('settings.skipLabel'), draft.skipLabel, value => patchDraft({ skipLabel: value })),
              inputField(t('settings.ghCommand'), draft.ghCommand, value => patchDraft({ ghCommand: value })),
              inputField(t('settings.remote'), draft.remote, value => patchDraft({ remote: value }))),
            h('hr', { className: 'prt-hr' }),
            h('div', { className: 'prt-hint' }, t('settings.securityNote')),
            h('div', { className: 'prt-hint', style: { marginTop: '6px' } }, t('settings.permissionHint'))),
          h('div', { className: 'prt-footerBar' },
            h('span', { className: 'prt-pill ' + (settingsDirty ? 'prt-pill--warn' : 'prt-pill--dim'), title: settingsDirty ? t('settings.unsavedHint') : '' }, settingsDirty ? t('settings.unsaved') : t('settings.saved')),
            h('button', { type: 'button', className: 'prt-btn prt-btn--ghost', disabled: !settingsDirty || busy === 'save', onClick: () => setDraft({ ...settings }) }, t('settings.reload')),
            h('button', { type: 'button', className: 'prt-btn prt-btn--primary', disabled: busy === 'save' || !settingsDirty, onClick: saveSettings }, busy === 'save' ? h(Spinner) : null, busy === 'save' ? t('common.saving') : t('common.save'))))
      }

      const switchTab = next => {
        if (next === tab) return
        if (tab === 'settings' && settingsDirty) {
          setConfirmState({
            title: t('settings.unsaved'),
            text: t('settings.unsavedConfirm'),
            yesLabel: t('settings.discardAndLeave'),
            noLabel: t('settings.keepEditing'),
            onConfirm: () => { setDraft({ ...settings }); setTab(next) },
          })
          return
        }
        setTab(next)
      }

      const tabButton = (id, label, count) => h('button', {
        type: 'button', role: 'tab', className: 'prt-tab', 'aria-selected': tab === id ? 'true' : 'false', onClick: () => switchTab(id),
      }, label, count !== undefined && count > 0 ? h('span', { className: 'prt-count' }, String(count)) : null)

      return h('div', { className: 'prt-root' },
        h('div', { className: 'prt-wrap' },
          h('div', { className: 'prt-head' },
            h('div', null,
              h('div', { className: 'prt-titleRow' },
                h('div', { className: 'prt-mark' }, h(Mark)),
                h('div', null,
                  h('h1', { className: 'prt-title' }, t('panel.title')),
                  h('p', { className: 'prt-sub' }, t('panel.subtitle')))),
              h('div', { className: 'prt-row', style: { marginTop: '12px' } },
                h(Pill, { tone: headerTone, dot: true }, headerLabel),
                ghKnown ? h(Pill, { tone: ghReady ? 'ok' : 'warn' }, ghReady ? t('header.githubReady') : t('header.githubMissing')) : null,
                queuedCount > 0 ? h(Pill, { tone: 'dim' }, tpl(t, 'header.queued', { n: queuedCount })) : null)),
            h('div', { className: 'prt-headActions' },
              h('span', { className: 'prt-small prt-muted', style: { marginRight: '4px' }, title: fullTime(runtime.lastPollAt) }, tpl(t, 'header.lastPoll', { time: relativeTime(runtime.lastPollAt, t) })),
              h('button', { type: 'button', className: 'prt-btn', disabled: busy === 'poll' || runtime.polling, onClick: onPollNow }, busy === 'poll' || runtime.polling ? h(Spinner) : null, busy === 'poll' || runtime.polling ? t('header.polling') : t('header.pollNow')))),
          missingServices.length > 0 ? h('div', { className: 'prt-banner prt-banner--warn' }, tpl(t, 'misc.serviceMissing', { services: missingServices.join(', ') })) : null,
          renderBanner(),
          allPaused ? h('div', { className: 'prt-banner prt-banner--warn', role: 'status' }, t('header.allPausedHint')) : null,
          enabled && runtime.lastPollError ? h('div', { className: 'prt-banner prt-banner--warn', role: 'alert' },
            h('span', null, tpl(t, 'header.pollError', { message: runtime.lastPollError })),
            h('button', { type: 'button', className: 'prt-btn prt-btn--sm', disabled: busy === 'poll' || runtime.polling, onClick: onPollNow }, busy === 'poll' || runtime.polling ? t('header.polling') : t('header.pollNow'))) : null,
          h('div', { className: 'prt-tabs', role: 'tablist' },
            tabButton('monitor', t('tab.monitor'), watches.length),
            tabButton('tasks', t('tab.tasks'), tasks.length),
            tabButton('settings', t('tab.settings'))),
          tab === 'monitor' ? renderMonitor() : tab === 'tasks' ? renderTasks() : renderSettings()),
        confirmState ? h('div', { className: 'prt-modalBackdrop', onClick: event => { if (event.target === event.currentTarget) setConfirmState(null) } },
          h('div', { className: 'prt-modal', role: 'alertdialog', 'aria-modal': 'true', 'aria-label': confirmState.title || t('misc.confirm') },
            h('div', { className: 'prt-modalTitle' }, confirmState.title || t('misc.confirm')),
            h('div', { className: 'prt-modalText' }, confirmState.text),
            h('div', { className: 'prt-modalActions' },
              h('button', { type: 'button', className: 'prt-btn', autoFocus: true, onClick: () => setConfirmState(null) }, confirmState.noLabel || t('common.cancel')),
              h('button', { type: 'button', className: 'prt-btn prt-btn--primary', onClick: onConfirm }, confirmState.yesLabel || t('misc.yes'))))) : null)
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        // Locale dictionaries are owned by the Client locale service.
        let disposeLocale = () => {}
        try {
          const maybeDispose = ctx.locale.register(NS, { zh, en })
          if (typeof maybeDispose === 'function') disposeLocale = maybeDispose
        } catch (error) {
          // Keep the panel usable with the embedded fallback dictionary if registration fails.
        }

        const t = ctx.locale.bind(NS)

        const call = async (action, payload) => {
          const connection = (() => {
            try { if (typeof ctx.get === 'function') { const value = ctx.get('connection'); if (value !== undefined) return value } } catch { /* optional */ }
            try { return ctx.connection } catch { return undefined }
          })()
          const rpc = connection && connection.rpc ? connection.rpc : (() => { try { return typeof ctx.get === 'function' ? ctx.get('rpc') : undefined } catch { return undefined } })()
          if (!rpc || typeof rpc.call !== 'function') return { ok: false, code: 'unavailable', message: 'connection.rpc is unavailable' }
          try {
            const result = await rpc.call('/api', 'prtower/' + action, payload === undefined ? {} : payload)
            if (result && result.ok === true) return { ok: true, value: result.value }
            const error = result && result.error ? result.error : {}
            return { ok: false, code: errCode(error), message: error.message || '' }
          } catch (error) {
            return { ok: false, code: error && error.code ? String(error.code) : 'transport', message: error && error.message ? error.message : String(error) }
          }
        }
        const errCode = error => error && error.code ? String(error.code) : 'error'

        const openSession = sessionId => {
          try {
            const ui = (() => { try { if (typeof ctx.get === 'function') { const value = ctx.get('uiWorkspace'); if (value !== undefined) return value } } catch { /* optional */ } return ctx.uiWorkspace })()
            if (!ui || typeof ui.openSession !== 'function') return false
            ui.openSession(sessionId)
            try {
              const layout = (() => { try { if (typeof ctx.get === 'function') { const value = ctx.get('layout'); if (value !== undefined) return value } } catch { /* optional */ } return ctx.layout })()
              if (layout && typeof layout.selectPanel === 'function') layout.selectPanel('conversation')
            } catch { /* conversation panel selection is best effort */ }
            return true
          } catch {
            return false
          }
        }
        const api = { call, openSession }
        const label = () => { try { return t('panel.label') } catch { return zh['panel.label'] } }

        // Own style element; removed when the Client module unloads.
        ctx.effect(() => {
          if (typeof document === 'undefined') return () => {}
          const previous = document.getElementById('dsh-pr-tower-style')
          if (previous) previous.remove()
          const style = document.createElement('style')
          style.id = 'dsh-pr-tower-style'
          style.textContent = CSS
          document.head.appendChild(style)
          return () => { style.remove() }
        }, 'dsh-pr-tower: styles')

        ctx.effect(() => () => { try { disposeLocale() } catch { /* ignore */ } }, 'dsh-pr-tower: locale')

        ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: 'dsh-pr-tower',
          locale: NS,
          inject: () => ({ api }),
        }, TowerPage)), 'dsh-pr-tower: main panel')

        ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: 'dsh-pr-tower',
          order: 20,
          locale: NS,
          label,
        }, SidebarIcon)), 'dsh-pr-tower: sidebar entry')
      },
    }
  },
})
