# Item #441 Stage 3（引擎动态定时寻聘规范 SOP V3 + 存量定时任务无损升级 V3）实现与 Gate 3 验证报告

> **关联文档**：
> - [docs/04-item-441-release-checklist.md](docs/04-item-441-release-checklist.md)
>
> **交付目标（治本 + 治标协同，严格不动猎聘）**：
> - **Part 1 — 治本（引擎动态注入最新定时寻聘规范 SOP V3）**：以后每次插件代码升级，所有存量与新建招聘定时任务自动继承最新 BOSS / 智联寻聘规范（Item #404 + #430 + #433），无需逐台手工修补 `schedule.json`，同时严格排除非招聘定时任务（如科技早报、销售提成等）、`@xs` 提成域、`[DINGTALK_HM_SESSION]` 外部钉钉会话与冻结的猎聘专员。
> - **Part 2 — 治标（`scripts/migrate-recruiting-schedules.mjs` 幂等无损升级至 SOP V3）**：对现网 8 条存量非猎聘招聘定时任务（供应链 5 条活跃、Owner 本机 2 条活跃 V2、传感 1 条暂停的「智联+BOSS，猎聘不碰」）提供原地无损升级（V2 → V3 零双头叠加、每小时进展汇报专用 V3 提醒、默认跳过全部猎聘专属任务与科技早报/`@xs`/已结束任务、严格保持 `paused` 状态、`0600` 备份 + 防符号链接 + 原子落盘 + 默认 Dry-Run）。
>
> **基线与验证环境**：线性基于 `main`（`5bbf6d29559f88663f884cf0137d27a63cf995f6`）· Node `v24.14.1` · 严格本地验证 · 零 `git push` / 零远端写入 / 零本机 `~/.dsh/storages/schedule.json` 改动 / 零个人主目录路径 / 零密钥 / 零真实候选人 PII。

---

## 1. 架构与核心实现摘要

| 部分 | 精确改动文件 | 关键契约与防线 |
| :--- | :--- | :--- |
| **Part 1 — 治本（引擎动态注入 SOP V3 + 运行态提醒横幅）** | `packages/dsh-plugin-recruiting/src/host/dsh-plugin.ts` | - 导出权威精简常量 `RECRUITING_SCHEDULED_ROUND_SOP_V3`（`6` 行，零膨胀）与辅助构造器 `buildRecruitingScheduledRoundSopV3({ disabledPlatforms })`，浓缩 4 条必行规范：① 首步 `recruit_channel_inbox({ platform, mode: "reconcile" })` 清存量与跨岗附件（BOSS 待接受先 `accept_attachment` 再 `download`，只读 `history` 绝不提前清红点）；② 站内沟通确认简历外事实时 `recruit_round_save_review` 同步落盘 `communicationConfirmations`（必填候选人原话 `candidateQuote`，严禁脑补、严禁写手机/邮箱/微信/身份证）与 `handoffProfile`；③ BOSS 搜索畅聊卡先调 `recruit_channel_quota({ platform: "boss" })` 查真实 `search-chat` 余量（0 张直走免费推荐池，>0 张一次性请示 HR 对话同意解锁不限单轮上限，严禁提不存在的「BOSS 页签预算开关」）；④ 收到 `crossJobBacklogNotice` / `crossJobBacklogNotices` 在汇报末尾 1–2 行主动诉说在招岗积压并一次性询问停招老岗归档静音。<br>- 明确声明仅对**招聘定时任务**（`[SCHEDULE REMINDER BATCH]` / 定时寻聘轮 / 定时进展汇报）生效，**明确排除非招聘定时任务（如科技早报、销售提成等）**，动态覆盖旧版定时提示词中的过时/遗漏步骤，同时 100% 保留任务中 HR 原定的岗位名称、打招呼目标数、初筛标准、面试官路由与账号绑定，严格尊重猎聘冻结与本机 `disabledPlatforms`。<br>- 在 Cordis 分 Agent 提示挂载（`attachScopedPrompt`）中为 `@zp` / `@boss*` / `@zhilian*` 独立注册 `name: 'recruiting:scheduled-sop-v3'`（`order: 110`，紧邻用户提示且与 `recruiting:policy` `order: 100` 零 token 重复）；**100% 严禁注入 `@xs`（仅挂载 `commission:isolation`）、`@liepin*`（猎聘冻结零注入）及 `[DINGTALK_HM_SESSION]`（外部钉钉回合 `turn/start` 即时剥离、`turn/end` 自动恢复）**；`disabledPlatforms` 变更实时热刷新。<br>- 增强 `recruit_channel_inbox` 与 `recruit_local_ledger_summary` 渲染器，存在活跃 `crossJobBacklogNotice(s).proactiveReminderZh` 时在结果顶部显著置顶 1–2 行提醒横幅。 |
| **Part 1 — 非猎聘精简建定时指引** | `presets/bots-team.json`（仅 `@zp`、`@boss`、`@zhilian`）、`presets/zhiyu-recruiting/AGENTS.md` | - 明确说明引擎在招聘定时轮自动动态注入 SOP V3 并覆盖旧版提示词，因此新建招聘定时任务只需写入精简的岗位、账号、频次、打招呼目标、初筛标准与面试官路由，不再堆砌冗长流程规范。<br>- `presets/bots-team.json` 严格零改动 `team`、`commonRules`、`@liepin`、`@job51`、`@beisen`。 |
| **Part 2 — 治标（幂等 SOP V3 定时迁移脚本）** | `scripts/migrate-recruiting-schedules.mjs` | - 新增 `RECRUIT_ROUND_SOP_V3_MARKER = '<!-- RECRUIT_ROUND_SOP_V3:INBOX_FIRST_PROACTIVE_COMM -->'`、`RECRUIT_ROUND_SOP_V3_BLOCK`、`RECRUIT_HOURLY_REPORT_SOP_V3_MARKER = '<!-- RECRUIT_HOURLY_REPORT_SOP_V3 -->'`、`RECRUIT_HOURLY_REPORT_SOP_V3_BLOCK`；保持 `RECRUIT_ROUND_SOP_MARKER` / `RECRUIT_INBOX_FIRST_SOP_BLOCK` / `isRecruitingSourcingTask` 100% 向后兼容导出。<br>- **V2 → V3 原地洁净升级（零双头叠加）**：识别前导 `<!-- RECRUIT_ROUND_SOP_V2:INBOX_FIRST -->` 头块并精准替换为 `RECRUIT_ROUND_SOP_V3_BLOCK`，原 HR 自定义提示词与红线 100% 逐字保留。<br>- **每小时进展汇报专用块**：识别供应链 `每小时向HR反馈推荐简历进展`（或调用 `recruit_local_ledger_summary`）类汇报任务并挂载 `RECRUIT_HOURLY_REPORT_SOP_V3_BLOCK`。<br>- **严格排除守卫**：默认 `skipLiepin = true`（支持 `--skip-liepin` / `--include-liepin`），精准跳过猎聘专属任务（如 `猎聘 1.5 小时`、`猎聘 结构工程师`、`猎聘8岗`），同时准确识别传感 `日间每小时一轮寻聘（智联+BOSS，猎聘不碰）` 并保持 `status: "paused"` 原样升级；100% 跳过 `科技早报生成与存档`、`@xs` / 销售提成 / 引力波等非招聘任务及 `ended` / `completed` / `cancelled` 历史任务。<br>- 保持默认 Dry-Run（`--apply` 才写盘）、`lstat` 防符号链接、`0600` 时间戳备份与 `tmp + fsync + rename` 原子写入。 |
| **Part 1 — BOSS 老岗 `roles[].paidSearchAllowed` 同步小修复（Option 1）** | `packages/dsh-plugin-recruiting/src/host/services/channel-coordinator.ts` | - 修复 `configureBossSlotPaidSearchPolicy` 在解锁/撤销 BOSS 搜索畅聊卡时未同步更新存量 `existing.roles[]` 中启用岗位 `paidSearchAllowed` 的问题：若存在 `Array.isArray(existing.roles)`，仅对 `enabled !== false` 的岗位同步 `paidSearchAllowed: params.enabled`，保留 `enabled === false` 停用岗位及 `bossJobId`/`searchKeywords`/`aliases` 等全部原字段；无 `roles` 数组时不凭空创建。 |
| **单测与 Golden Eval** | `tests/item-441-scheduled-sop-v3.test.ts`、`eval/item-441-eval-suite.ts`、`eval/run-eval.mjs`、更新 `tests/sales-commission-workspace.test.ts` 与 `tests/item-238-ux-and-zp-soul.test.tsx` | - 全覆盖引擎动态 SOP V3、分 Agent `order: 110` 隔离、HM 实时剥离恢复、收件/总账横幅、BOSS 老岗 `roles[].paidSearchAllowed` 解锁与撤销同步（含停用岗保护与无 `roles` 保护）、供应链 5 活跃 / Owner 2 V2→V3 / 传感 1 智联+BOSS 暂停 vs 7 猎聘 0-byte 跳过 / 陈锦宗莹 `科技早报` 跳过 / 二次运行严格幂等与防符号链接。 |

---

## 2. 全量门禁实测矩阵（Node `v24.14.1`）

| 门禁项 | 命令 / 范围 | 结果 | 关键实测指标 |
| :--- | :--- | :---: | :--- |
| **TypeScript 编译 + Client 打包** | `npm run build` | **PASS** | `0 errors`；产出 `dist/client.js`（`1108.7 kB`）+ `dist/recruiting.css`（`149.9 kB`） |
| **ESLint 静态检查** | `npm run lint` | **PASS** | `0 warnings`、`0 errors`（`--max-warnings 0`） |
| **全量 Vitest 单元测试** | `npm test`（`vitest run`） | **PASS** | **`113/113` 测试文件、`729/729` 用例全绿**（含新增 `tests/item-441-scheduled-sop-v3.test.ts` `7/7`） |
| **独立进程超时终止测试** | `npx vitest run tests/cli-timeout-termination.test.ts` | **PASS** | **`1/1` 文件、`9/9` 用例全绿** |
| **全量 Golden Eval** | `npm run eval` | **PASS** | **`136/136`（100%）** — 含 **`E-441-01..06` `6/6` PASS**、`E-433-01..06` `6/6`、`E-430-01..08` `8/8`、`E-404` `10/10`、`E-387` `8/8`；Schema 合法率 `100%`、原文溯源 `100%`、越权拦截 `100% / 100% / 100%` |
| **北森个人 Web Offer 测试** | `node --test skills/beisen-offer/scripts/tests/beisen-offer.test.mjs` | **PASS** | **`7/7` 用例全绿** |
| **仓库安全审计** | `bash scripts/security-audit.sh` | **PASS** | **`0 findings`**（私钥/Tailscale IP/个人主目录路径/`root@IP`/令牌/提成原件零检出） |
| **工具数 & `@xs` 隔离守恒** | `ALL_RECRUITING_TOOL_NAMES` + `E-441-06` / `E-433-06` | **PASS** | **严格 `59/59` 原生工具 & `@xs tools.deny = 59/59`**（`0` 新增顶层工具） |
| **路径、密钥与 PII 卫生检查** | 全量新增/修改代码、单测、Eval 与文档 | **PASS** | 零个人主目录路径、零密钥/凭据、零真实候选人 PII |

### 2.1 Item #441 Golden Eval (`E-441-01..06`) 逐项实测明细

| Eval ID | 验证场景 | 实测结果 | 耗时 | 实测摘要 |
| :---: | :--- | :---: | :---: | :--- |
| **E-441-01** | 引擎动态 SOP V3 完整性与禁用平台边界 | **PASS** | `0ms` | SOP V3 `6` 行四要素齐备，`@xs` / HM 零注入，Group B `disabledPlatforms` 精准收敛至 BOSS/智联 |
| **E-441-02** | Cordis 分 Agent `order: 110` 隔离与 HM 实时剥离恢复 | **PASS** | `7ms` | `@zp`/`@boss`/`@zhilian` 独立挂载 `recruiting:scheduled-sop-v3`（`order: 110`），`@xs`/`@liepin` 零注入，HM 回合实时剥离并自动恢复 |
| **E-441-03** | 存量 V2 任务原地升 V3（零双头叠加） | **PASS** | `10ms` | `<!-- RECRUIT_ROUND_SOP_V2:INBOX_FIRST -->` 头原地洁净替换为 V3，零双头残留，原 HR 提示词逐字无损 |
| **E-441-04** | 供应链 5 条活跃任务全量升级 | **PASS** | `10ms` | 4 条 BOSS/智联寻聘任务升 SOP V3，每小时进展汇报任务精准升 `RECRUIT_HOURLY_REPORT_SOP_V3` |
| **E-441-05** | 传感区分与非招聘排除 + 二次幂等 | **PASS** | `10ms` | 传感「智联+BOSS，猎聘不碰」保持 `paused` 升级，猎聘专属任务与 `科技早报生成与存档` 0-byte 跳过，二次运行零变更 |
| **E-441-06** | 红线与零漂移守卫 | **PASS** | `2ms` | `59/59` 工具 & `@xs 59/59` 守恒，`@liepin`/`@job51`/`@beisen` 零触碰，非猎聘预设对齐 |

---

## 3. 严格 0-Byte 零触碰核验实证（`git diff 5bbf6d29559f`）

经自动化校验脚本对 `git diff 5bbf6d29559f88663f884cf0137d27a63cf995f6 -- <path>` 逐项实证，以下 `15` 处禁止触碰路径全部严格 **`0 bytes` diff**：
- `packages/dsh-plugin-recruiting/src/host/guard-policy.ts`
- `packages/dsh-plugin-recruiting/src/host/services/commission-isolation.ts`
- `presets/skills/liepin-cli-manual/`、`presets/skills/51job-cli-manual/`、`presets/skills/beisen-flow-manual/`
- `presets/commission-bot.json`、`presets/sales-commission/`
- `packages/dsh-plugin-recruiting/vendor/`（本次零 CLI 协议改动，无需刷新离线 `vendor/`）
- `patches/`、`services/relay-gateway/`、`apps/mobile/`
- `package.json`、`package-lock.json`、`packages/dsh-plugin-recruiting/package.json`、`packages/dsh-plugin-recruiting/package-lock.json`

`presets/bots-team.json` JSON 结构比对实证：
- `teamUnchanged = true`
- `commonUnchanged = true`
- `changedHandles = ["zp", "zhilian", "boss"]`
- `unchangedHandles = ["liepin", "job51", "beisen"]`

---

## 4. 结论

Item #441 Stage 3（治本：引擎动态定时寻聘规范 SOP V3 注入 + Option 1 BOSS 老岗 `roles[].paidSearchAllowed` 同步小修复 + 治标：幂等无损 V3 定时任务迁移脚本）已完成全部核心实现、单测（`113/113` 文件 / `729/729` 用例 + 独立超时 `9/9`）、全量 Golden Eval（`136/136`）及零触碰安全核验，所有门禁在 Node `v24.14.1` 下 100% 通过。
