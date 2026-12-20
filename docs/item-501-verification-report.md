# Item #501 双仓端到端验证报告（Gate 3 Verification Report）

> **关联文档**：
> - Gate 1+2 根因与设计方案：[item-501-boss-inbox-and-zhilian-false-pending-spec.md](item-501-boss-inbox-and-zhilian-false-pending-spec.md)
> - Gate 3 上线与回滚清单：[item-501-release-checklist.md](item-501-release-checklist.md)
>
> **验证环境**：macOS · Node **`v24.14.1`** · Vitest `v3.2.7` · ESLint `v9.39.5`（`--max-warnings 0`）
> **验证时间**：`2026-12-20`
> **状态**：**Track 1 + Track 2 + 离线 `vendor/recruiting-skills` 同步全部门禁 100% 全绿（待 Owner Gate 3 批准上线）**

---

## 1. 交付基线与双仓范围摘要

| 仓库 / 轨道 | 分支 / 基线 | Commit SHA | 覆盖支柱 | 改动范围摘要 |
| :--- | :--- | :--- | :--- | :--- |
| **Track 1 (`recruiting-skills`)** | `zhupeng0812-pixel/item-501-boss-inbox` | `82cb44ecd9d32195b96e6080cdad7c61912d6843` | Pillar 1（BOSS 原生未读与增量水合修复）+ Pillar 3（智联系统卡权威识别） | 仅修改 `packages/boss/`、`packages/zhilian/`、`packages/recruiting-core/` 与对应单测；`packages/liepin/`、`packages/51job/`、`package.json`、`package-lock.json` 严格 `0 bytes` diff |
| **Track 2 (`ciqtek-zhiyu-dsh`)** | `zhupeng0812-pixel/execute-orca-chat-scratch`（基于 `main` @ `3489b1b368c3846920d3da62276301c18724461b`） | 见本工作树最新本地 commit（`git log -1`） | Pillar 2（降级配额/防假绿灯/有界核查队列/SOP V3/失配 `sourceRoot` 自愈）+ Pillar 3（DSH 真实 Staff UID/系统卡拦截/53 条旧态自愈与单调防复毒）+ Pillar 4（多账号副号 `download` & `inbox` 路径对齐） | 9 个 `packages/dsh-plugin-recruiting` 源码与 Eval 文件 + 2 个极简 Skill 文件（`boss-cli-manual` / `zhilian-cli-manual`）+ 2 个新增测试/Eval 文件 + 3 份 `docs/` 交付文档 + 离线同步 `vendor/recruiting-skills/` |

---

## 2. 全量门禁实测矩阵（Node `v24.14.1`）

### 2.1 Track 1（`recruiting-skills` @ `82cb44ecd9d3`）实测结果

| 序号 | 检查项 | 执行命令 / 范围 | 实测结果 | 状态 |
| :---: | :--- | :--- | :--- | :---: |
| 1 | BOSS 单测全集（含 `item-501-boss-unread-and-fallback.test.mjs`） | `node --test packages/boss/tests/*.test.mjs` | **`109/109` PASS** | PASS |
| 2 | 智联单测全集（含 `item-501-zhilian-system-cards.test.mjs`） | `node --test packages/zhilian/tests/*.test.mjs` | **`343/343` PASS** | PASS |
| 3 | `recruiting-core` 单测全集 | `node --test packages/recruiting-core/tests/*.test.mjs` | **`39/39` PASS** | PASS |
| 4 | 全仓单测 + 静态校验 + 浏览器回归 | `npm test` / `npm run check` / `npm run test:browser` | **`1519/1519` PASS** · `651` 文本文件 PASS · **`13/13` OK** | PASS |
| 5 | 零触碰路径守卫 | `git diff --stat -- packages/liepin packages/51job package.json package-lock.json` | **`0 bytes` diff** | PASS |

### 2.2 离线 `vendor/recruiting-skills` 确定性打包与跨仓真集成校验

| 序号 | 检查项 | 执行命令 | 实测结果 | 状态 |
| :---: | :--- | :--- | :--- | :---: |
| 1 | 离线确定性打包 | `node scripts/bundle-recruiting-cli.mjs --source <track1-worktree> --node "$(which node)"`（Node `v24.14.1`） | 打包源精确锁定 `82cb44ecd9d3`，输出完整写入 `packages/dsh-plugin-recruiting/vendor/recruiting-skills` | PASS |
| 2 | 4 平台内嵌 CLI `--help` 离线冒烟 | `bundle-recruiting-cli.mjs` 内置离线自检（零网络） | `recruit-liepin --help` PASS · `recruit-boss --help` PASS · `recruit-zhilian --help` PASS · `recruit-51job --help` PASS（**`4/4` OK**） | PASS |
| 3 | `vendor/` 内 `liepin` & `51job` 逐字节零漂移校验 | `git diff --stat` + `diff -qr <baseline-vendor>/packages/{liepin,51job} <new-vendor>/packages/{liepin,51job}` | **`0 bytes` diff（`LIEPIN_51JOB_BYTE_IDENTICAL=OK`）**；仅 `packages/boss`（5 文件）、`packages/zhilian`（5 文件）、`packages/recruiting-core`（1 文件）按预期更新 | PASS |
| 4 | Track 1 ↔ Track 2 真模块端到端契约对齐测试（`T-501-D7`） | 直接 `import` 新打包 `vendor/recruiting-skills/packages/{recruiting-core,boss,zhilian}` 喂入 Host `projectCompactInboxOutputDetailed` & `analyzeHistoryMessagesForReconcile` | `diagnoseNativeUnreadDisabled`、`summarizeInbox(partialUnread)`、`classifyZhilianMessage` ↔ DSH Host 字段 100% 对齐，**PASS** | PASS |

### 2.3 Track 2（`ciqtek-zhiyu-dsh`）全量门禁实测结果（Node `v24.14.1`）

| 序号 | 检查项 | 执行命令 | 实测结果 | 状态 |
| :---: | :--- | :--- | :--- | :---: |
| 1 | TypeScript 构建 + Client 打包 | `cd packages/dsh-plugin-recruiting && npm run build` | **`0 errors`**；产出 `dist/host/dsh-plugin.js`、`dist/index.js`、`dist/client.js`（`1108.7 kB`）、`dist/recruiting.css`（`149.9 kB`） | PASS |
| 2 | ESLint 严格零警告校验 | `cd packages/dsh-plugin-recruiting && npm run lint` | **`0 errors`, `0 warnings`**（`eslint . --max-warnings 0`） | PASS |
| 3 | 全量 Vitest 单元测试 | `cd packages/dsh-plugin-recruiting && npm test` | **`114/114` 文件 PASS · `736/736` 用例 PASS**（原 113 文件 729 用例 + 新增 `tests/item-501-boss-inbox-zhilian-heal.test.ts` `7/7`） | PASS |
| 4 | 独立 CLI 超时进程组终止单测 | `cd packages/dsh-plugin-recruiting && npx vitest run tests/cli-timeout-termination.test.ts` | **`1/1` 文件 PASS · `9/9` 用例 PASS** | PASS |
| 5 | 全量 Golden Eval Suite | `cd packages/dsh-plugin-recruiting && npm run eval` | **`144/144` 通过**（原 `136/136` + 新增 `E-501-01..08` **`8/8`**；Schema 合法率 `100%` · 原文溯源命中率 `100%` · 越权拦截率 `100% / 100% / 100%`） | PASS |
| 6 | 北森 Offer 独立技能单测 | `node --test skills/beisen-offer/scripts/tests/beisen-offer.test.mjs` | **`7/7` PASS** | PASS |
| 7 | 仓库安全红线审计 | `bash scripts/security-audit.sh` | **`0 findings`**（私密密钥 / Tailscale IP / 个人主目录路径 / SSH / Token / 提成原件等全 PASS） | PASS |
| 8 | 工具总数与 `@xs` 隔离守恒 | `E-501-08` + `E-BS-09` + `E-342-02` + `E-430-08` | 原生工具严格 **`59/59`**，`@xs tools.deny` 严格 **`59/59`**，`@xs` 调用招募工具 100% 硬拦截 | PASS |

---

## 3. 新增用例覆盖明细（`T-501-D1..D7` & `E-501-01..08`）

### 3.1 新增 Vitest 单元测试（`packages/dsh-plugin-recruiting/tests/item-501-boss-inbox-zhilian-heal.test.ts` — `7/7 PASS`）

- **`T-501-D1`**：`50 rec + 30 cand` 盲态与 `partial_unread` 投影保底配额（`candidateInitiated >= 30% & >= 3`、`recruiterInitiated >= 50%`、`unreadTotal === null`、`unreadWarningZh` 透出 `nativeUnreadFallbackReason`），同时 `AC-01` 6 条待收附件仍全量置顶。
- **`T-501-D2`**：`RoundProgressTracker` 与 `formatRoundProgressBanner` 在 `unverified_fallback` / `partial_unread` 下严禁输出「收件已清」（输出 `收件降级待核` / `收件部分核验` + 核查指引），`history_checked` 准确递减 `pendingHistoryChecksRemaining`，`formatInboxDegradedWarningBanner` 置顶 `【收件降级警示】`，`RECRUITING_SCHEDULED_ROUND_SOP_V3` 保持 `<= 10` 行。
- **`T-501-D3`**：BOSS 降级态 `recommendedHistoryChecks` 有界（`<= 5` 人/轮，均衡含 `candidateInitiated` + `recruiterInitiated`）、`lastCheckedMsgTimeMs` 冷却跳过同时间戳会话、消息时间戳前进或 `tsChanged` 立即复入队。
- **`T-501-D4`**：`extractPlatformOwnUserId` 优先识别真实平台数字 UID（忽略 `"default"` / `"slot-2"`）、智联系统卡（`type 169` / 无 `type` 的「当前沟通职位」、`100`/`343`/`104`/`313`/`11`）及裸 `177` 编码 0 误报、53 条旧 `card`/`text_hint` 脏 `pending_download` 经 `history` 核实 0 附件全量自愈为 `'none'`、次轮同时间戳单调防复毒、新发真实 `type 177` 附件 100% 检出。
- **`T-501-D5`**：Pillar 4 多账号副号（`boss:slot-2` & `zhilian:slot-2`）`channelDownload` 与 `channelInbox` 路径 100% 落入各自槽位 `workspaceDir`（`accounts/<platform>/slot-2/招聘档案/...`），不再逃逸至主号根工作区。
- **`T-501-D6`**：`ChannelSessionCoordinator.ensurePlatformWorkspaceReady('boss')` 自动刷新失效/迁址的 `runtime.sourceRoot`，杜绝 Branch 1C 静默降级。
- **`T-501-D7`**：直接加载新打包的 `vendor/recruiting-skills` 真实模块，端到端验证 Track 1 ↔ Track 2 跨仓契约 100% 对齐。

### 3.2 新增 Golden Eval（`packages/dsh-plugin-recruiting/eval/item-501-eval-suite.ts` — `8/8 PASS`）

| Eval ID | 场景 | 实测结论 |
| :---: | :--- | :--- |
| **E-501-01** | BOSS `live-platform-jobs` + `roles: []` 原生未读恢复 + 非静默降级诊断 | PASS（`13ms`） |
| **E-501-02** | BOSS 大账号 `partial_unread` 保留已拉未读 + `tsChanged` 置顶 + 禁假绿灯 | PASS（`13ms`） |
| **E-501-03** | BOSS 盲态 `50 rec + 30 cand` 保底配额 + 假绿灯根治 + 顶部降级警示 | PASS（`12ms`） |
| **E-501-04** | BOSS 降级态 `recommendedHistoryChecks` 有界（`<= 5`）+ 冷却防死循环 + 新消息复入队 | PASS（`61ms`） |
| **E-501-05** | 智联 22 系统卡 + 5 索件卡 + 3 真实 `type: 177` 混排 → 精确仅 3 条 `pending_download` | PASS（`14ms`） |
| **E-501-06** | 智联存量 53 条脏 `pending_download`（含旧 `card`）经 `history` 全量自愈 + 次轮防复毒 | PASS（`365ms`） |
| **E-501-07** | Pillar 4 多账号 `boss:slot-2` & `zhilian:slot-2` 下载路径隔离（0 次 `LEDGER_REPLAY_REQUIRED`） | PASS（`7ms`） |
| **E-501-08** | 红线与零漂移守卫（`59/59` 工具、`@xs 59/59`、Skill 极简同步、SOP V3 合规） | PASS（`9ms`） |

---

## 4. 15 处零触碰红线路径核验与构建产物 SHA-256

### 4.1 15 处零触碰路径（全部实测 `0 bytes` diff）

已执行 `git diff --stat` 与 `diff -qr` 双重核验，以下全部路径严格 **`0 bytes` diff**：
1. `presets/skills/liepin-cli-manual/`
2. `presets/skills/51job-cli-manual/`
3. `presets/skills/beisen-flow-manual/`
4. `packages/dsh-plugin-recruiting/src/host/guard-policy.ts`
5. `packages/dsh-plugin-recruiting/src/host/services/commission-isolation.ts`
6. `presets/commission-bot.json`
7. `presets/sales-commission/`
8. `apps/mobile/`
9. `patches/`
10. `services/relay-gateway/`
11. `package.json`
12. `package-lock.json`
13. `packages/dsh-plugin-recruiting/package.json`
14. `packages/dsh-plugin-recruiting/package-lock.json`
15. `packages/dsh-plugin-recruiting/vendor/recruiting-skills/packages/{liepin,51job}`（逐字节比对 `LIEPIN_51JOB_BYTE_IDENTICAL=OK`）

### 4.2 核心构建与技能产物 SHA-256（Node `v24.14.1`）

| 产物路径 | SHA-256 |
| :--- | :--- |
| `packages/dsh-plugin-recruiting/dist/host/dsh-plugin.js` | `cfc7110e0ebb6d0351adc861c433290550235c275ac4bf162878237e5de5fc3f` |
| `packages/dsh-plugin-recruiting/dist/index.js` | `06f5853b708a4fad29a1d8d0529f04265c1c7b9d1b2ec705e7250dfde191ad5f` |
| `packages/dsh-plugin-recruiting/dist/client.js` | `21e2598c345e918e0804c93426c0eb8b110ea3cf47434ba6dc50e003b5f5b748` |
| `packages/dsh-plugin-recruiting/dist/recruiting.css` | `08bb30b250297e9797c3466c268cc4d6c7d31d19399bdf23fbd137c788bfc2a6` |
| `presets/skills/boss-cli-manual/SKILL.md` | `a5668ee45e1f496594aad20417fad6dfa1f4958d2b760535cb323e5d807fea0f` |
| `presets/skills/zhilian-cli-manual/SKILL.md` | `02eabbdc1a1a76b51b832ea0e72d1a8ab1d4f9b3a66886225644eaa191561c75` |

---

## 5. 未验证项与灰度首轮观测声明（诚实边界）

以下场景因处于离线开发门禁阶段未触碰真实生产账号/线上网络，将于 **Gate 3 获批并在 Owner 本机（金丝雀）上线后的首个自然寻聘轮** 完成真实线上验收：
1. **BOSS 线上真实 WebSocket 8 页回放实测**：验证 Owner 本机（2,017 联系人）在 `maxPages: 8` + `allowPartialOnPageLimit: true` 下实际 WS 帧翻页耗时、真实未读检出数及 `partial_unread` 合并 `tsChanged` 补漏行为（保持 BOSS 30 分钟定时频次绝不改动）；以及陈锦机（152 水位）在 `live-platform-jobs` + `roles: []` 下恢复 `unreadState: "verified"`。
2. **智联线上存量脏态自动归零实测**：验证 Owner 本机（53 条）、陈锦机（12 条）、宗莹机（28 条）在下一轮自动收件/核查后 `pending_download` 脏态归零且不复发，真实 `type: 177` 候选人附件正常入库。
3. **供应链多号 `boss:slot-2` / `zhilian:slot-2` 线上附件下载实测**：验证副号下载原件自动落入 `accounts/<platform>/slot-2/招聘档案/...` 且 0 次 `LEDGER_REPLAY_REQUIRED`。
4. **6/6 国仪 HR Mac 逐台热挂后只读健康探针**：见 [item-501-release-checklist.md](item-501-release-checklist.md) §3.3。
