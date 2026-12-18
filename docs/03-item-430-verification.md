# Item #430 双仓联合验收与离线内嵌 Parity 验证报告（Stage 3 Track 2 Wave 2）

> **关联文档**：
> - [docs/04-item-430-release-checklist.md](docs/04-item-430-release-checklist.md)
>
> **目标问题**：赋能 Bot 主动发现与解决问题（Owner 已批准 Gate 1+2 `e5165`）：
> 1. **Pillar 1**：BOSS 搜索畅聊卡真实余量透出（保留 `channels[]` / `search-chat`）、零翻页预检拦截（0 卡切推荐池、>0 卡先推后报真余额请示，彻底消除「BOSS 页签预算开关」幻觉）、按账号独立对话式解锁不限单轮上限模式（`user-target-unlimited` + `'unlimited'`，仍严守本轮打招呼目标与真实余量 >0 硬红线，零现金充值）；
> 2. **Pillar 2**：根治智联 `STAFF` 索要附件话术（如「已向对方要附件简历」）误判为候选人 `pending_download` 的假阳性，并对存量脏态执行安全离线自愈（保留所有真实候选人附件与卡片/历史实证）；
> 3. **Pillar 3**：BOSS / 智联跨岗存量积压主动透出（BOSS `reconcile` 省略 `jobId` 全账号扫收件 + `computeCrossJobBacklogNotice` 拆分在招岗与已确认下线老岗 + `local_ledger_summary` `<10ms` 离线提醒）与停招老岗一次性询问+永久归档静音（`archived_muted`）。
>
> **严守红线（Owner 指令「猎聘不用管」）**：双仓全程 **严格 0-byte 触碰猎聘与 51job**，零新增顶层原生工具（维持 `59/59` 及 `@xs tools.deny = 59/59`）。
>
> **验证环境**：Node `v24.14.1` · 线性基于 `main`（`9b0c0255142d2e6c4de68378b1f1f4896daf1b51`）· 零 `git push` / 零远端写入 / 零个人主目录路径 / 零密钥 / 零真实候选人 PII。

---

## 1. 双仓对齐基线与离线 `vendor/recruiting-skills` 打包核验

| 维度 | 实测结果 |
| :--- | :--- |
| **Track 1 (`recruiting-skills`) 基线提交** | `fdc42a03141bb27322140916545fae856c64129e`（线性基于 `main` `444bfe89c645dcc847e9ad8c1def28bd71252b7d`；仅修改 6 文件 `+942/-10`，5/5 门禁全绿；`packages/liepin/`、`packages/51job/`、`packages/zhilian/`、`packages/recruiting-core/`、`package.json`、`package-lock.json` 严格 `0 bytes` diff） |
| **Track 2 (`ciqtek-zhiyu-dsh`) 线性基线** | 线性基于 `main` `9b0c0255142d2e6c4de68378b1f1f4896daf1b51`（零冲突；Wave 1 三大支柱实现、单测与 Golden Eval 提交 `629a4aa6db0b9461770214261bd021e16c3b54b9`，22 文件 `+4546/-106`） |
| **离线 `vendor/recruiting-skills` 清单** | `commitSha=fdc42a03141b`（精确对齐 `fdc42a03141bb27322140916545fae856c64129e`）· `version=0.9.0-alpha.1` · `lockHash=18bbeb4ee132e38abc0260b84b5d124f06b0bfd665bc896ecb3d622fc9142836` |
| **4 平台离线 CLI `--help` 冒烟** | **`4/4 PASS`**（`recruit-boss` / `recruit-zhilian` / `recruit-liepin` / `recruit-51job`，全部返回 `exit 0`，Node `v24.14.1`） |
| **离线内嵌 BOSS 模块零网络运行时断言** | **`9/9 PASS`**（直接 `import` `packages/dsh-plugin-recruiting/vendor/recruiting-skills/packages/boss/scripts/{workspace,operations}.mjs`，`adapterGreetCalls === 0`） |

### 1.1 离线内嵌 BOSS 模块零网络运行时核验明细

| 校验项 | 预期行为 | 实测结果 |
| :--- | :--- | :---: |
| `inspectWorkspace` 接受授权不限单轮上限策略 | `paidSearchCardPolicy: 'user-target-unlimited'` + `paidSearchMaxCardsPerRound: 'unlimited'` + `liveJobsPaidSearchAllowed: true` → `ok: true, ready: true` | **PASS** |
| `inspectWorkspace` 拒绝非法组合 | `paidSearchCardPolicy: 'disabled'` + `paidSearchMaxCardsPerRound: 'unlimited'` → `ok: false, ready: false`（命中 `policy.paidSearchMaxCardsPerRound`） | **PASS** |
| `preparePlan` 接受 `'unlimited'` 预算 | `greet`（`source: 'search'`）携带 `searchChatBudgetRemaining: 'unlimited'` 解析通过 | **PASS** |
| `runPlan` 授权态 + 正余额预检放行 | `user-target-unlimited` + 实时 `search-chat` 余额 `15` → `preflight` 返回 `ok: true` 且保留 `searchChatBudgetRemaining: 'unlimited'` | **PASS** |
| `runPlan` 未授权工作区 Fail-Closed 硬拦截 | `disabled` / `0` / `false` 在 `preflight` 与 `execute` 均返回 `workspace-search-budget-or-role-disabled`（`adapterGreetCalls === 0`） | **PASS** |
| `runPlan` 授权不限上限仍受真实 0 余额硬阻断 | `user-target-unlimited` + 实时 `search-chat` 余额 `0` 在 `preflight` 与 `execute` 均硬拦截返回 `quota-exhausted`（`adapterGreetCalls === 0`） | **PASS** |

---

## 2. 三大支柱跨仓实现与验收摘要

| 支柱 | 覆盖范围（双仓 + 离线内嵌） | 关键防线与实证 |
| :---: | :--- | :--- |
| **Pillar 1**<br>BOSS 搜索畅聊卡余额、零翻页守卫与对话解锁 | **Track 1**：`packages/boss/scripts/{workspace,operations}.mjs` + `cli/{platform,spec}.mjs` + `tests/item-430-boss-paid-search-policy.test.mjs`。<br>**Track 2**：`types.ts`、`schemas.ts`、`channel-coordinator.ts`、`node-cli-runner.ts`、`incident-reporter.ts`、`round-hygiene-supervisor.ts`、`tools.ts`、`dsh-plugin.ts` 及 `@zp`/`@boss` 预设手册。 | - `projectRecruitingQuotaOutput` 保留 `channels[]`（`channel` + `remaining`）与顶层 `bossSearchChatSummary`，`ChannelQuotaSummary` 结构化暴露 `communicationRemaining` 与 `searchChatRemaining`。<br>- `channelSearchTool` 在未授权或已验证余额为 `0` 时 0 搜索页立即拦截，返回非故障良性码 `BOSS_SEARCH_CHAT_CARDS_EMPTY` / `BOSS_PAID_SEARCH_APPROVAL_REQUIRED`（绝不编造余额、明确禁用「BOSS 页签预算开关」误导）。<br>- `recruit_ops_control(action: 'configure_boss_paid_search')` 按槽位独立校验 `lstat` 防符号链接、版本备份、递增 `revision`、`0600` 原子写入 `user-target-unlimited` ↔ `disabled` 并记审计日志；`hydrateBossWriteInput` 移除 `Math.min(10, cap)` 截断；定时回合/子专员/`@xs`/外部钉钉硬拦截。 |
| **Pillar 2**<br>智联 `STAFF` 假阳性根治与安全存储自愈 | **Track 2**：`compact-card-projector.ts`（`parseZhilianLastSentencePreview` & `projectCompactInboxOutputDetailed`）+ `inbox-reconcile-store.ts`（`recordObservedThreads` & `recordHistoryInspection`）。 | - 严格将 `'USER'` 映射为 `'CANDIDATE'`；文本正则附件提示仅限 `lastSenderType !== 'STAFF' && lastSenderType !== 'SYSTEM'` 且排除我方索件话术（如「已向对方要附件简历」），真实候选人附件、177 卡片与 BOSS `pendingResumeAccept` 100% 保留。<br>- `inbox-reconcile-store.ts` 新增零 PII 字段 `lastSenderType`、`attachmentEvidence`、`jobTitle`（`<=60` 字符，仅岗位名零候选人 PII）；对无 `card`/`history` 实证的存量 `STAFF` 假阳性自动自愈归零，并重置粘性 `needs_download`（`E-430-04` 实测 44 混杂样本精确产出 27 真附件、17 脏态自愈归零）。 |
| **Pillar 3**<br>BOSS/智联跨岗积压主动诉说与停招老岗一次性归档 | **Track 2**：`job-prompt-store.ts`、`inbox-reconcile-store.ts`、`inbox-reconciler.ts`、`local-ledger-aggregator.ts`、`index.ts`、`tools.ts`、`dsh-plugin.ts` 及 `@zp`/`@boss`/`@zhilian` 预设手册。 | - BOSS `reconcile` 模式省略 CLI `jobId` 实现全账号跨岗覆盖；`job-prompt-store.ts` 落盘 `slotSyncMeta`（`complete: !skipOfflineReconcile`）供只读离线判定。<br>- `computeCrossJobBacklogNotice`（仅限 `'boss'` / `'zhilian'`，严格不碰 `'liepin'` / `'51job'`）严格拆分 `activeLiveJobsBacklog` 与 `offlineJobsBacklog`；无完整快照绝不误判下线。<br>- `recruit_ops_control(action: 'set_offline_job_archive_state')` 支持一次性 `archived_muted` 永久静音（同时从待办计数与 72h 兜底剔除）；`local-ledger-aggregator.ts` 离线 `<10ms` 透出 `crossJobBacklogNotices`、`neverReconciledSlots` 与收班日报 1 行提醒。 |

---

## 3. 全量门禁汇总（Node `v24.14.1`，离线打包完成后全量复跑）

| 门禁项 | 命令 / 范围 | 结果 | 关键指标 |
| :--- | :--- | :---: | :--- |
| **TypeScript 编译 + Client 打包** | `npm run build` | **PASS** | `0 errors`；产出 `dist/client.js`（`1099.1 kB`）+ `dist/recruiting.css`（`147.7 kB`） |
| **ESLint 静态检查** | `npm run lint` | **PASS** | `0 warnings`、`0 errors`（`--max-warnings 0`） |
| **全量 Vitest 单元测试** | `npm test`（`vitest run`） | **PASS** | **`111/111` 测试文件、`715/715` 用例全绿**（含 `tests/item-430-proactive-boss-search-and-backlog.test.ts` `9/9`） |
| **独立进程超时终止测试** | `npx vitest run tests/cli-timeout-termination.test.ts` | **PASS** | **`1/1` 文件、`9/9` 用例全绿** |
| **全量 Golden Eval** | `npm run eval` | **PASS** | **`124/124`（100%）** — 含 **`E-430-01..08` `8/8` PASS**、**`E-387` `8/8` PASS**（`E-387-03` `0.5ms`）、**`E-404` `10/10` PASS**；Schema 合法率 `100%`、原文溯源 `100%`、越权拦截 `100% / 100% / 100%` |
| **北森个人 Web Offer 测试** | `node --test skills/beisen-offer/scripts/tests/beisen-offer.test.mjs` | **PASS** | **`7/7` 用例全绿** |
| **仓库安全审计** | `bash scripts/security-audit.sh` | **PASS** | **`0 findings`**（私钥/Tailscale IP/个人主目录路径/`root@IP`/令牌/提成原件零检出） |
| **工具数 & `@xs` 隔离守恒** | `ALL_RECRUITING_TOOL_NAMES` + `E-BS-09` / `E-347-07` / `E-387-08` / `E-404-10` / `E-430-08` | **PASS** | **严格 `59` 原生工具 & `@xs tools.deny = 59/59`**（`0` 新增顶层工具） |
| **路径、密钥与 PII 卫生检查** | 全量新增/修改代码、单测、Eval 与文档 | **PASS** | 零个人主目录路径、零密钥/凭据、零真实候选人 PII |

---

## 4. 严格零触碰与「猎聘零改动」双仓实证

### 4.1 Track 1（`recruiting-skills` `main..fdc42a03141b`）
- 仅改动 6 个文件：`docs/item-430-proactive-bot-boss-search-and-backlog-spec.md`、`packages/boss/cli/platform.mjs`、`packages/boss/cli/spec.mjs`、`packages/boss/scripts/operations.mjs`、`packages/boss/scripts/workspace.mjs`、`packages/boss/tests/item-430-boss-paid-search-policy.test.mjs`。
- 严格 **`0 bytes` diff**：`packages/liepin/`、`packages/51job/`、`packages/zhilian/`、`packages/recruiting-core/`、`package.json`、`package-lock.json`。

### 4.2 Track 2（`ciqtek-zhiyu-dsh` `main..HEAD`）
- 严格 **`0 bytes` diff**（`git diff --stat 9b0c0255142d2e6c4de68378b1f1f4896daf1b51..HEAD` 验证通过）：
  - **猎聘全路径**：`presets/skills/liepin-cli-manual/`、`presets/bots-team.json` 中 `@liepin` 节点、任何猎聘业务逻辑（离线 `vendor/recruiting-skills` 同步本身的 `packages/liepin/` 亦严格 0-byte diff）；
  - **51job 全路径**：`presets/skills/51job-cli-manual/`、`presets/bots-team.json` 中 `@job51` 节点；
  - **其余硬边界**：`presets/bots-team.json` 中 `@beisen` / `team` / `commonRules`、`packages/dsh-plugin-recruiting/src/host/guard-policy.ts`、`packages/dsh-plugin-recruiting/src/host/services/commission-isolation.ts`、`patches/`、`services/relay-gateway/`、`apps/mobile/`、`package.json`、`package-lock.json`、`packages/dsh-plugin-recruiting/package.json`、`packages/dsh-plugin-recruiting/package-lock.json`。
- `presets/bots-team.json` JSON 结构比对实证：仅 `changedHandles = ["zp", "zhilian", "boss"]`，`unchangedHandles = ["liepin", "job51", "beisen"]`，`commonRulesUnchanged = true`，`teamMetaUnchanged = true`。

---

## 5. 结论

Item #430 双仓实现（Track 1 `fdc42a03141bb27322140916545fae856c64129e` + Track 2 Wave 1 `629a4aa6db0b9461770214261bd021e16c3b54b9` 及 Wave 2 离线 `vendor/recruiting-skills` 重建与文档）已在 Node `v24.14.1` 下 100% 通过全部构建、Lint、全量 Vitest（`111/111` / `715/715` + 独立 `cli-timeout-termination` `9/9`）、Golden Eval（`124/124`）、`beisen-offer`（`7/7`）、离线内嵌 BOSS 零网络运行时校验（`9/9`）、安全审计（`0 findings`）及严格「猎聘零触碰」边界校验，具备提交 **Gate 3 发布审批** 的全部条件。
