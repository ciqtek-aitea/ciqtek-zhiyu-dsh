# Item #510 — 校准台「岗位界定与搜索关键词」P0 全链路真生效与唯一口径真源升级方案（Gate 1 + Gate 2 合稿）

> **文档状态**：Stage 1（PRD + 审计结论承接）+ Stage 2（最小无损技术方案 + Eval & 验证矩阵）合稿，待 Owner 评审签核后进入 Stage 3 实施。  
> **审计输入与代码基线（100% 只读）**：
> - 依据 Item #506 只读审计报告（`calibration-audit-report.md`，覆盖 2026-12-18 ~ 12-21 共 `146` 份 DSH 运行会话、`97` 场真实寻聘、`305` 次搜索、`994` 次推荐、`483` 次外发打招呼、`491` 人次评审与本地 SQLite 账本）；
> - 唯一改动仓库：`ciqtek-zhiyu-dsh`（基线分支 `zhupeng0812-pixel/audit-calibration-keywords-bot @ 524164c`）；
> - **本阶段零代码变更**：仅新增本文档，业务源码、测试、预设、线上定时任务、本地 runtime、`recruiting-skills` 与远端主机均为 `0 bytes` 触碰。  
> - **UI 评审范围判定**：Pillar 2 仅在既有 `CalibrationDiffDrawer.tsx` 智联关键词输入框下方增加轻量内联校验提示与一键拆词按钮（100% 复用既有样式 Token，无新页面/新布局），**跳过 Stage 1.5 三模型 UI 比稿**。

---

## 0. 严格红线与全周期零触碰守卫（Gate 2 & Stage 3 强断言）

1. **纯 `ciqtek-zhiyu-dsh` 单仓改动（零上游耦合）**：
   - **严禁改动 `recruiting-skills` 仓库**；
   - **严禁改动 `packages/dsh-plugin-recruiting/vendor/recruiting-skills/`（严格 `0 bytes` diff）**，无需重新打包内嵌 CLI。
2. **工具总数与提成域硬隔离严格守恒**：
   - 原生顶层工具数严格维持 **`59/59`**（`0` 新增顶层工具）；
   - `@xs`（销售提成专员）`tools.deny` 严格维持 **`59/59`**；
   - `@xs` 与外部钉钉用人部门会话 `[DINGTALK_HM_SESSION]` 在新引擎搜前注入（`recruiting:calibration-truth`）中严格 **`0 bytes`** 注入。
3. **全周期 `0 bytes` 零触碰路径清单（Stage 3 实施后必须逐项校验 `git diff --stat` 为空）**：
   1. `packages/dsh-plugin-recruiting/vendor/recruiting-skills/`
   2. `packages/dsh-plugin-recruiting/src/host/guard-policy.ts`
   3. `packages/dsh-plugin-recruiting/src/host/services/commission-isolation.ts`
   4. `packages/dsh-plugin-recruiting/assets/beisen/` 及 `packages/dsh-plugin-recruiting/bin/recruit-beisen-web.mjs`
   5. `skills/beisen-offer/`
   6. `presets/skills/beisen-flow-manual/`
   7. `presets/skills/liepin-cli-manual/`
   8. `presets/skills/51job-cli-manual/`
   9. `presets/commission-bot.json`、`presets/sales-commission/`、`presets/bots-team.json`
   10. `apps/mobile/`
   11. `patches/`
   12. `services/relay-gateway/`
   13. `package.json`、`package-lock.json`
   14. `packages/dsh-plugin-recruiting/package.json`、`packages/dsh-plugin-recruiting/package-lock.json`
   15. `scripts/migrate-recruiting-schedules.mjs`（无需触碰或批量重刷用户定时任务）
4. **线上与运营态零触碰红线（上线灰度阶段强制遵守）**：
   - **各机 `~/.dsh/storages/schedule.json` 严格 `0 bytes` 不动**（含老板本机 BOSS 30 分钟定时 `schedule-e5bb2fdd-50e8-4d22-8867-6d754a47aeae` 保持 30 分钟频次不变）；
   - **传感 Neo（`172.16.196.226`）**：7 条活跃猎聘定时任务、`liepin-ledger.sqlite` 与 `com.ciqtek.ac-keepawake` 严格零触碰；
   - **蔡梦晴·供应链 Neo（`172.16.196.74`）**：4 个专属 Bot 人设与绑定、`boss:slot-2` `rev=3` 搜索畅聊卡策略严格零触碰；
   - **销售提成服务器 `47.111.167.219`**：严格零触碰；
   - **外部引力波节点（`yinlibo-neo` / `yinlibo-air` / `yinlibo-ylb`）**：严格零触碰；
   - **安全与隐私底线**：新增持久化字段（`jobPromptKey` / `jobPromptVersion` / `jobPromptUpdatedAt`）严格 Zero-PII，`job-prompts.json` 保持 `0600` 原子写入，仓库通过 `bash scripts/security-audit.sh`（`0 findings`）。

---

## 1. 业务痛点、Item #506 审计铁证与 P0 目标定义

### 1.1 Item #506 现场量化实证摘要

| 链路环节 | 12/18 ~ 12/21 本机实测数据 | 根因定位 | 业务后果 |
| :--- | :--- | :--- | :--- |
| **搜索前校准台可见性** | 引擎系统提示注入校准台：`0 / 146 (0.0%)`；定时轮主动调 `recruit_job_prompt_get`：`7 / 94 (7.4%)`；`281 / 305 (92.1%)` 次搜索发生在从未读过校准台之前 | `dsh-plugin.ts:12402-12536` 与 `turn/start`（`11934-11967`）零读取 `jobPromptStore`；`tools.ts:4097-4117` 仅在搜完后捎带 `jobPrompt` | Bot 先按旧定时文案盲搜完，拿到结果后才事后看到校准台界定 |
| **关键词真实命中率** | `0 / 305 (0.0%)` 精确命中校准台 `platformKeywords`；`254 / 305 (83.3%)` 实际走 `schedule.json` 旧硬编码词表；`12/18` 列表调用实测 `0` 关键词返回 | `dsh-plugin.ts:730-777, 1354-1391` 剥离 `platformKeywords`；`tools.ts:3569` 列表模式不装配词表；智联 `sanitizeZhilianSearchKeyword` 与校准台存量多词短语结构性冲突；SOP V3 写死“100% 保留定时任务原初筛标准” | HR 在校准台增删改搜索关键词对 Bot 实质断链 |
| **单账号改完静默失效** | 本机 `job-prompts.json` `21` 条中 `19` 条为历史 `platform:jobId` 旧记录 | `calibration-utils.ts:304-338` 归类为 `legacyRecord`；`CalibrationDiffDrawer.tsx:706-732` 保存为新建 `all:title:*`，但 `job-prompt-store.ts:1078-1086` 未退役旧记录，导致 `resolveForJob` Priority 1（`1456-1464`）永远命中旧记录 | UI 显示新版 v2，Bot 与自动推知遇永远读旧版 v1 |
| **多账号副号串读主号** | 供应链 4 专属 Bot 等多槽位场景存在必然踩坑风险 | `dsh-plugin.ts:5267` 调用 `recruit_job_prompt_get` 漏传 `{ sessionId }`；`tools.ts:3561` 仅在显式传 `account` 时解析账号 | `slot-2` 专属 Bot 省略 `account` 时静默退回读取 `default` 主号界定 |
| **版本可审计性** | 本地审阅轮次与账本均 `0` 版本追溯字段 | `reviewRoundFileSchema` / `TalentPoolEvaluationRecord` 未落盘命中的校准台版本号与更新时间 | 事后无法核对每批候选人是依据校准台哪一版口径筛出 |

### 1.2 P0 目标与非目标边界

- **P0 必达目标（本次 Item #510）**：
  1. **修死 3 处代码级静默失效 Bug**（单号旧记录遮蔽、`platformKeywords` 剥离与列表/`all` 0 关键词、`slot-2` 专属 Bot 串读主号）；
  2. **对齐智联单短词校验与历史兼容**（抽屉内联校验 + 一键拆词，存量历史文件读期无损兼容拆词，严守不破坏 BOSS/猎聘/51job 多词词表与未打开的历史文件）；
  3. **把校准台升级为引擎级唯一口径真源**（SOP V3 升级 + `agent/created` & `turn/start` 搜前自动注入 + `recruit_channel_search` 缺顶层 `jobId` 加固与词表偏离轻量提示 + `recruit_round_save_review` 落盘 `jobPromptVersion` 追溯）；
  4. **极简同步 4 份非猎聘通用手册**，零触碰猎聘/51job/北森/提成/定时文件，以纯 `dist/` 热挂覆盖 6/6 国仪 HR 电脑。
- **明确非目标（留待 P1 后续立项，本次不做）**：
  - 不新增结构化搜索筛选器 UI 表单字段（学历/年限/院校/城市映射至 `input.filters`）；
  - 不回写或改造 `vendor/recruiting-skills` 或各平台 `当前配置.json`；
  - 不修改任何现有 `schedule.json` 任务正文或频次。

---

## 2. 五大 P0 核心技术设计（精确到 `file:line`、数据结构与向后兼容）

---

### Pillar 1：彻底修复 3 处「用户改了却静默失效」代码 Bug

#### 1.1 Bug 1（最高危）— 单账号保存主画像被旧 `platform:jobId` 静默遮蔽

##### (1) 精确根因链条复核
1. **前端聚合与保存路径**：
   - `packages/dsh-plugin-recruiting/src/client/lib/calibration-utils.ts:304-338`（`aggregateUnifiedJobs`）：在单账号平台（该平台仅 1 个 `default` 槽位）下，`isScoped === false`。既有 `boss:<jobId>` / `zhilian:<jobId>` 记录被放入 `entry.legacyRecord`（`lines 333-338`），而 `platform === 'all'` 记录放入 `entry.masterRecord`（`lines 318-324`）。
   - `packages/dsh-plugin-recruiting/src/client/components/CalibrationDiffDrawer.tsx:373`：前端展示优先读取 `selectedEntry?.masterRecord ?? selectedEntry?.legacyRecord`。
   - `CalibrationDiffDrawer.tsx:706-732`（`handleSaveMaster`）：单账号下 `isScopedAccountJob === false`，保存目标键固定为 `buildMasterJobKey(title)`（即 `all:title:<slug>-<hash>`，`platform: 'all'`，`jobId: null`）。
2. **后端落盘与解析冲突**：
   - `packages/dsh-plugin-recruiting/src/host/services/job-prompt-store.ts:1078-1086`（`upsert`）：仅移除 `item.jobKey === jobKey`，**保留旧 `boss:<jobId>` / `zhilian:<jobId>` 记录在 `file.items` 中**；且首次升级创建 `all:title:*` 时，旧记录上的 `autoPushConfig`、`revisions`、`boundFrom`、`calibratedAt`、`handedOverAt`、`jobStatus`、`lastSeenOnlineAt` 均未迁移继承。
   - `job-prompt-store.ts:1456-1464`（`resolveForJob` Priority 1）：Bot 侧所有携带 `jobId` 的查询均先命中未删除的旧 `exactPlatformId`（`boss:<jobId>` v1），新版 `all:title:*`（v2）永远被遮蔽；`AutoZhiyuPushService.maybeAutoPushCandidate`（`auto-zhiyu-push-service.ts:129-136`）同样受影响。

##### (2) 双保险修复设计：「写时原子无损迁移退役」+「读时确定性新主优先与 `archivedJobs` 桥接」

> **必须同时守住的 4 条既有不变量**：
> 1. **多账号 Plan A 100% 隔离**（守护 `tests/multi-account.test.ts:710-835`）：凡平台存在 `>= 2` 个配置槽位，或 `items`/`archivedJobs` 中存在任意非 `default` 槽位记录，该平台属于多账号平台，**严禁**被 `all:title:*` 退役或越权覆盖；
> 2. **同标题社招 vs 校招 `jobId` 隔离**（守护 `tests/item-284-dynamic-campus-and-tierc-settle.test.ts:510-557`）：`ZL_SOCIAL_100` 与 `ZL_CAMPUS_200` 同标题不同 `recruitmentType` 的独立 `jobId` 记录不得串读或被误退役；
> 3. **既有精确优先级回归**（守护 `tests/job-prompt-store.test.ts:91-174`）：当单平台具体记录 `liepin:9001` 的写入时间 **晚于或等于** `all:title:hw` 时，具体 `liepin:9001` 依然胜出；
> 4. **零人工重存即愈**：6 台 HR 机上升级前若已并存旧 `boss:<jobId>` 与新 `all:title:*`，升级 `dist/` 后无需重新保存立刻读到新版主画像。

###### A. 共享判定辅助函数（`packages/dsh-plugin-recruiting/src/host/services/job-prompt-store.ts`）
新增两个内部纯判定方法：
1. `private async isMultiAccountPlatform(platform: PlatformId, file: JobPromptFileData): Promise<boolean>`：
   - 调用 `const slots = await this.configStore.listPlatformAccountSlots(platform)`；若 `slots.length > 1` 返回 `true`；
   - 检查 `file.items` 与 `file.archivedJobs` 中属于该 `platform` 的任意记录：若存在 `normalizeJobAccountScope(rec.accountId) !== DEFAULT_ACCOUNT_SLOT_ID` 返回 `true`；
   - 否则返回 `false`（确认为纯单账号平台）。
2. `private hasDistinctRecruitmentTracks(platform: PlatformId, normTitle: string, file: JobPromptFileData): boolean`：
   - 扫描 `file.archivedJobs` 中 `(a.platform === platform && normalizeJobAccountScope(a.accountId) === DEFAULT_ACCOUNT_SLOT_ID && normalizeJobTitleForMatch(a.jobTitle) === normTitle)`；
   - 收集非 `'unknown'` 的 `recruitmentType` 集合（如同时出现 `'social'` 与 `'campus'`，集合大小 `>= 2`）→ 返回 `true`（存在社招/校招同标题双轨，禁止自动合并退役其独立 `jobId` 记录）。

###### B. 写时原子无损迁移与旧记录退役（`job-prompt-store.ts:839-1089`，`JobPromptStore.upsert`）
当 `validated.platform === 'all' && !validated.jobId`（即单账号保存/更新通用主画像 `all:title:*`，覆盖 `CalibrationDiffDrawer`、`recruit_job_prompt_save`、`PUT /api/recruiting/job-prompts/:jobKey` 全部写入口）：
1. **定位待退役的单账号旧遮蔽记录 `shadowedLegacyItems`**：
   筛选 `file.items` 中同时满足以下 6 项条件的记录 `item`：
   - `item.jobKey !== jobKey`
   - `item.platform !== 'all'`（单平台记录）
   - `normalizeJobAccountScope(item.accountId) === DEFAULT_ACCOUNT_SLOT_ID`
   - `normalizeJobTitleForMatch(item.jobTitle) === normTitle`
   - `!(await this.isMultiAccountPlatform(item.platform, file))`（严守多账号不合并红线）
   - `!this.hasDistinctRecruitmentTracks(item.platform, normTitle, file)`（严守同标题社招/校招双轨隔离）
2. **无损继承全部核心元数据（仅补齐当前主记录缺失项，绝不覆盖显式入参）**：
   按 `Date.parse(updatedAt) DESC` 排序 `shadowedLegacyItems`，取最新记录 `latestLegacy`（若有多平台旧记录如 `boss:id1` + `zhilian:id2` 则全量聚合）：
   - **`autoPushConfig`**：若 `params.autoPushConfig === undefined && !existingItem?.autoPushConfig`，从 `shadowedLegacyItems` 中优先选取已开启（`enabled === true`）或最新配置了 `autoPushConfig` 的记录完整深拷贝继承（100% 保留 `enabledAt` 防回溯水位线、`reviewerIds`、`reviewerProfiles`、`recommendedJobTitle`、`recommendedJobKey`）；
   - **`calibratedAt` / `handedOverAt` / `boundFrom`**：当 `existingItem` 缺失且未显式传入时，继承 `latestLegacy` 对应值；
   - **`revisions` 与 `version`**：若 `!existingItem`（首次由旧单平台记录升级为 `all:title:*` 主画像）：
     - 继承 `latestLegacy.revisions`（若无历史数组，则将 `latestLegacy.prompt` 封装为 `v1` 快照 `{ version: Math.max(1, latestLegacy.version ?? 1), prompt: latestLegacy.prompt, platformKeywords: latestLegacy.platformKeywords, summary: '从单平台历史记录无损升级', feedbackCount: 0, createdAt: latestLegacy.updatedAt }`）；
     - 令 `prevVersion = Math.max(1, ...shadowedLegacyItems.map((x) => x.version ?? 1))`，使升级后的新版直接递增为 `v(prevVersion + 1)`（不重置回 `v1`，支持在抽屉历史版本中一键回滚至旧版！）；
   - **`platformKeywords`**：若 `params.platformKeywords === undefined`（例如通过弹窗仅改正文），则将 `shadowedLegacyItems` 的各平台 `platformKeywords` 与 `existingItem?.platformKeywords` 合并保留；若调用方显式传入 `params.platformKeywords`（如 `CalibrationDiffDrawer` 提交四平台当前表单），以调用方为准；
   - **`jobStatus` 与 `lastSeenOnlineAt`**：综合 `existingItem` 与 `shadowedLegacyItems` 取最高活跃态（`active` > `unknown` > `offline`）与最新 `lastSeenOnlineAt`。
3. **保底写入 `file.archivedJobs` 后安全退役旧记录**：
   - 在从 `file.items` 移除 `shadowedLegacyItems` 之前，对每条携带 `jobId` 的 `legacy` 检查 `file.archivedJobs` 中是否已存在同 `(platform, 'default', jobId)` 的 `ArchivedJobSnapshot`；若缺失则补充一条快照（保留 `jobKey`、`platform`、`jobId`、`jobTitle`、`jobStatus`、`lastSeenOnlineAt`、`accountId: 'default'`），确保：
     - 前端 `listAvailableJobs()` + `aggregateUnifiedJobs()` 仍能精确展示各平台 `已同步在招` / `已下架` / `已关联` 徽章；
     - `resolveForJob` 仅凭 `jobId`（不带 `jobTitle`）查询时仍能通过 `archivedJobs` 反查到 `jobTitle`！
   - 从 `nextItems` 移除 `shadowedLegacyItems` 的 `jobKey`，仅保留权威单主记录 `all:title:*` 写入 `job-prompts.json`（`0600` 原子写入）。
4. **同步保护 `CalibrationDiffDrawer.tsx:706-752` 与 `RecruitingReviewTab.tsx:1644-1667`**：
   - `CalibrationDiffDrawer.tsx:706-732` 保持向 `buildMasterJobKey(title)` 保存（单账号下 `platform: 'all', jobId: null`），后端 `upsert` 自动完成无损继承与退役；
   - `RecruitingReviewTab.tsx:1645`（定稿移交保存 `autoPushConfig`）：单账号下无论用户先定稿再改词、还是先改词再定稿，均无损一致（若先定稿写在旧 `boss:<jobId>`，后续改词自动无损迁移 `autoPushConfig` 到 `all:title:*`；若已有 `all:title:*` 则 `finalRecord` 本身就是 `all:title:*`）。
   - `bindFromHistory`（`job-prompt-store.ts:1762-1793`）：当 `validated.targetPlatform === 'all' && !validated.targetJobId` 时复用同一退役逻辑，杜绝从历史标准库绑定后被旧 `platform:jobId` 遮蔽。

###### C. 读时确定性新主优先 + `archivedJobs` `jobId → jobTitle` 桥接（`job-prompt-store.ts:1433-1537`，`JobPromptStore.resolveForJob`）
同时兼容**存量 6 台 HR 机升级前已经并存双记录**以及**退役后仅传 `jobId` 查询**两类场景：
1. **单次读文件**：在 `resolveForJob` 内读取 `const file = await this.readFile()`（复用同一快照访问 `file.items` 与 `file.archivedJobs`，按 `updatedAt DESC` 排序 `items`）。
2. **`archivedJobs` 标题桥接（解决“退役后仅传 `jobId` 无 `jobTitle` 查询”）**：
   - 若 `cleanId` 非空且 `!normTitle`：在 `file.archivedJobs` 中查找匹配 `(platform ? a.platform === platform : true) && normalizeJobAccountScope(a.accountId) === targetAccScope && a.jobId === cleanId` 的快照，若命中则提取 `bridgedNormTitle = normalizeJobTitleForMatch(arch.jobTitle)`。
   - **隔离守护**：`bridgedNormTitle` 仅允许用于 Priority 2 中 **`!i.jobId`（标题级通用主画像）** 匹配，严禁跨匹配另一条带不同 `jobId` 的具体记录（确保社招 `ZL_SOCIAL_100` 与校招 `ZL_CAMPUS_200` 绝对零串读！）。
3. **Priority 1 存量双记录防遮蔽（单账号 + 严格更新时间戳判胜）**：
   - 当 `platform && platform !== 'all'` 且在 Priority 1 命中 `exactPlatformId`（`matchesPlatformAccount(i) && i.jobId === cleanId`）时：
   - 仅当同时满足：
     - `targetAccScope === DEFAULT_ACCOUNT_SLOT_ID`
     - `!(await this.isMultiAccountPlatform(platform, file))`
     - `!this.hasDistinctRecruitmentTracks(platform, effectiveNormTitle, file)`（其中 `effectiveNormTitle = normTitle || normalizeJobTitleForMatch(exactPlatformId.jobTitle)`）
   - 在 `items` 中查找 `masterByTitle = items.find((i) => i.platform === 'all' && !i.jobId && normalizeJobTitleForMatch(i.jobTitle) === effectiveNormTitle && i.prompt.trim().length > 0)`；
   - 若命中 `masterByTitle` 且 **`Date.parse(masterByTitle.updatedAt) > Date.parse(exactPlatformId.updatedAt)`**（严格大于，确保 `job-prompt-store.test.ts:91-174` 中晚写入的具体 `liepin:9001` 仍按 Priority 1 胜出！）：
     - 选用 `masterByTitle` 作为权威记录；
     - **零丢失 `autoPushConfig` 合并**：若 `masterByTitle.autoPushConfig === undefined && exactPlatformId.autoPushConfig !== undefined`，在返回对象上无损挂接 `autoPushConfig: exactPlatformId.autoPushConfig`（若 `masterByTitle.autoPushConfig` 显式为 `null` 或 `{ enabled: false }` 则尊重用户显式关闭，不回填旧配置！）。
4. **Priority 2 同理防遮蔽**：在单账号 `default` 场景下，若同时存在旧 `exactPlatformTitleOnly` 与严格更新的 `allPlatformTitleOnly`（`Date.parse(all.updatedAt) > Date.parse(exact.updatedAt)`），同样由更新的 `allPlatformTitleOnly` 胜出并保留未显式覆盖的 `autoPushConfig`。

---

#### 1.2 Bug 2 — `recruit_job_prompt_get` 剥离 `platformKeywords` 与列表/`all` 模式 0 关键词 + 通道工具字段补齐

##### (1) 精确改造点清单

| 位置 | 现状缺陷 | 改造设计 |
| :--- | :--- | :--- |
| `packages/dsh-plugin-recruiting/src/host/dsh-plugin.ts:730-777`（`JOB_PROMPT_RECORD_SCHEMA`） | `additionalProperties: false` 且未声明 `platformKeywords`，导致 `platformKeywords` 被严格 Schema 阻断 | 在 `JOB_PROMPT_RECORD_SCHEMA.properties` 中新增可选字段 `platformKeywords`（嵌套对象同样声明 `additionalProperties: false`，含 `liepin` / `boss` / `zhilian` / `'51job'` 四个 `{ type: 'array', items: { type: 'string' } }`，确保 `assertExplicitAdditionalProperties` 100% 通过）与可选 `zhilianSearchKeywords: { type: 'array', items: { type: 'string' } }`（仅当智联历史词库触发读期拆词时透出可直接搜索的单短词表） |
| `packages/dsh-plugin-recruiting/src/host/dsh-plugin.ts:1354-1391`（`formatLosslessJobPromptGetResult`） | `mapRecord` 白名单拷贝完全丢弃 `r.platformKeywords` | 增加可选参数 `requestedPlatform?: JobPromptPlatform`（或从 `res.effectivePlatform` 读取）：<br>- 若单平台查询（`boss`/`zhilian`/`liepin`/`51job`）：保留裁剪后的 `{ [platform]: kws }`（无词时省略或 `{}`）；若为 `zhilian` 且存在历史多词短语，同步附 `zhilianSearchKeywords`；<br>- 若 `platform` 留空或 `'all'`：完整透出该记录全部已配置平台的 `platformKeywords` 映射 |
| `packages/dsh-plugin-recruiting/src/host/tools.ts:3569-3598`（`jobPromptGetTool.execute`） | 列表模式直接返回原始 `allItems`，**从未对列表项调用 `assembleJobPromptForPlatform`**；`platform="all"` 时完全不展示关键词 | ① 对列表中的每条 `configuredItems` 统一调用 `assembleJobPromptForPlatform(item, effectivePlatform)`；<br>② 返回体携带 `effectivePlatform` 供 `formatLosslessJobPromptGetResult` 按平台裁剪或全量透出 `platformKeywords` |
| `packages/dsh-plugin-recruiting/src/host/services/job-prompt-store.ts:107-134`（`assembleJobPromptForPlatform`） | `targetPlatform === 'all'` 或空时短路不拼关键词；智联多词短语原样拼出 | ① 单平台（`boss`/`liepin`/`51job`）：保持现有拼接，保留 `record.platformKeywords`；<br>② 单平台 `zhilian`：调用 Pillar 2 的 `expandZhilianKeywordsForRead(kws)`，若检测到存量多词短语则将展开后的单短词队列拼入 `【智联招聘平台补充检索关键词（单短词队列）】` 块（绝不修改磁盘原数据）；<br>③ `targetPlatform === 'all'` 或空：保持 `masterPrompt` 干净不破坏既有断言，但在 `recruit_job_prompt_get` 的 `output.render`（`dsh-plugin.ts:5222-5259`）与 JSON `platformKeywords` 字段中显式渲染各平台关键词与 `v${version}` / `calibrationStatus`！ |
| `packages/dsh-plugin-recruiting/src/host/tools.ts:1471-1488` & `dsh-plugin.ts:3058-3283`（`recruit_channel_jobs`） | `annotateJobArray` 与 `projectRecruitingJobsOutput` 丢失 `version`、`calibrationStatus` 与结构化 `platformKeywords` | ① `tools.ts:1479-1484` 为每个职位补充 `reviewJobPromptVersion`、`reviewJobPromptCalibrationStatus`、`reviewJobPromptKeywords`（当前平台词表）；<br>② `dsh-plugin.ts:3182-3186`（`projectSingleJobItem`）在 `promptConfigured === true` 时透出 `jobPromptVersion`、`jobPromptCalibrationStatus`、`jobPromptKeywords`；<br>③ `dsh-plugin.ts:3271-3282`（`configuredJobPrompts[]`）补齐 `version`、`calibrationStatus`、`platformKeywords`（裁剪至当前平台或全量） |
| `packages/dsh-plugin-recruiting/src/host/tools.ts:1540-1587`（`attachPromptToPlatformCandidatePayload`） & `dsh-plugin.ts:4371-4386` | `jobPrompt` 载荷缺少 `version`、`calibrationStatus` 与结构化 `platformKeywords` 数组 | ① `jobPromptBlock` 补齐 `version: resolved.matched.version ?? 1`、`calibrationStatus: resolved.matched.calibrationStatus ?? 'calibrating'`、`platformKeywords`（当前平台映射，智联同时附 `searchKeywords` 单短词队列）；<br>② `dsh-plugin.ts:4373-4380` 标题头升级为 `【当前岗位提示词 · ${title} · v${version} · ${statusCn}】`，并在有平台词表时单行高亮 `平台检索词：...` |

---

#### 1.3 Bug 3 — 多账号 `slot-2` 专属 Bot 调 `recruit_job_prompt_get` 串读主号

##### (1) 精确根因复核
- `packages/dsh-plugin-recruiting/src/host/dsh-plugin.ts:5267-5270`：`recruit_job_prompt_get` 执行体调用 `host.toolRegistry.invokeTool('recruit_job_prompt_get', parsed.data)` **未传第 3 参数 `{ sessionId, callerBotHandle, signal }`**，导致 `ambientInvokeToolOptions.getStore()` 在 `tools.ts` 中恒为 `undefined`。
- `packages/dsh-plugin-recruiting/src/host/tools.ts:3560-3568`：仅当 `if (input.account && input.platform && input.platform !== 'all')` 时才调用 `resolveToolAccount`；当 `slot-2` 专属 Bot（如 `@boss-mengqing`）省略 `account` 时，`resolvedAccountId` 恒为 `undefined`，最终在 `job-prompt-store.ts:1441` 经 `normalizeJobAccountScope(undefined)` 静默退回 `'default'` 主号！

##### (2) 零触碰 `guard-policy.ts` 的无损修复方案
1. **`packages/dsh-plugin-recruiting/src/host/dsh-plugin.ts:5261-5272`**：
   参照 `invokeCliTool`（`dsh-plugin.ts:4516-4520`）与 `recruit_round_save_review`（`dsh-plugin.ts:5179-5187`），显式提取并透传调用会话上下文：
   ```ts
   const execSessionId = extractSessionIdFromExec(exec)
   const callerBotHandle = extractCallerBotHandleFromExec(exec)
   const res = (await host.toolRegistry.invokeTool(
     'recruit_job_prompt_get',
     parsed.data as Record<string, unknown>,
     {
       ...(execSessionId ? { sessionId: execSessionId } : {}),
       ...(callerBotHandle ? { callerBotHandle } : {}),
       signal: exec.signal
     }
   )) as JobPromptGetToolResult
   ```
2. **`packages/dsh-plugin-recruiting/src/host/tools.ts:2639-2647, 3559-3599`**：
   - 抽取轻量内部辅助函数 `resolveAmbientAccountBinding()`（复用 `tools.ts:2639-2646` 现有逻辑，从 `ambientInvokeToolOptions.getStore()` → `domainResolver?.resolveBotForSession(sessionId)` → `accountBotService?.getBindingByBotSync(callerBot)` 获取当前调用方绑定 `activeBinding`）。
   - 在 `jobPromptGetTool.execute(input)` 中执行确定性分支：
     - **分支 A：存在 `activeBinding`（平台专属 Bot，含 `scopeMode: 'strict'` 的 `slot-2` 副号 Bot 与 `scopeMode: 'primary_compat'` 的主号专员）**：
       - `targetPlatform`：若 `input.platform && input.platform !== 'all'` 取 `input.platform`，否则自动锁定为 `activeBinding.platform`；
       - 调用 `resolveToolAccount({ platform: targetPlatform, account: input.account, jobId: input.jobId, jobTitle: input.jobTitle, isWriteAction: false })`（保持 `toolName` 默认 `'recruit_channel_tool'`，从而**直接复用 `guard-policy.ts:752, 787` 的 `evaluateBotAccountScopeGuard`，`0 bytes` 不动 `guard-policy.ts`！**）：
         - `@boss-mengqing`（`boss:slot-2`, `strict`）省略 `account`（甚至省略 `platform`）→ 自动锁定 `effectivePlatform = 'boss'`、`resolvedAccountId = 'slot-2'`，绝不串读 `default`！
         - `@boss-mengqing` 显式传 `account: 'default'` 或 `platform: 'zhilian'` → **0 网络硬拒 `BOT_ACCOUNT_SCOPE_VIOLATION`**！
         - `@boss`（`boss:default`, `primary_compat`）显式传 `account: 'slot-2'`（且 `slot-2` 已有专属 Bot）→ **0 网络硬拒 `BOT_ACCOUNT_SCOPE_VIOLATION`**！
     - **分支 B：无 `activeBinding`（`@zp` 总控、未绑定会话或无 `sessionId` 的单测）**：
       - 仅当 `input.account && input.platform && input.platform !== 'all'` 时走现有 `resolveToolAccount`；
       - 省略 `account` 时保持 `resolvedAccountId = undefined`，保障 `@zp` 仍可全局俯瞰多槽位配置，且 100% 向后兼容全部既有单测。
   - 列表查询改为 `await jobPromptStore.list(effectivePlatform, resolvedAccountId)`（复用 `job-prompt-store.ts:814-826` 既有槽位过滤），确保 `slot-2` 列表模式同样只返回 `slot-2` 记录（及跨平台共享 `all` 记录，绝不含 `default` 主号专属记录！）。

---

### Pillar 2：校准台智联关键词单短词对齐（解决与 `sanitizeZhilianSearchKeyword` 结构性冲突）

#### 2.1 冲突根因与共享校验规则
- 智联搜索底层强制执行 `sanitizeZhilianSearchKeyword`（`node-cli-runner.ts:2961-3035`）：每次搜索仅接受 **1 个独立特殊经验/技术短词**，含空格/顿号/逗号/斜杠的多词短语会被硬拆并仅留第 1 个词（丢弃其余词到 `deferredKeywords`），且 `ZHILIAN_KEYWORD_META_NOISE`（`硕士`/`博士`/`校招`/`27届硕士`/`985`/`211`/`合肥` 等）与 `ZHILIAN_KEYWORD_GENERIC_ROLE_FILLERS`（`工程师`/`研发`/`方向` 等）会被剥离。
- 校准台当前使用 `parseKeywordsInput`（`calibration-utils.ts:1072-1085`），仅按逗号/顿号/分号/换行拆分，对智联词条里的空格、斜杠和元词零提示；本机 12-11 导入的 30 条智联词条全是多词短语（如 `"数控车床技术员 斜轨 编程"`）。

#### 2.2 新建零依赖共享纯模块：`packages/dsh-plugin-recruiting/src/shared/zhilian-keywords.ts`
供 `CalibrationDiffDrawer.tsx`（前端）、`JobPromptStore`（读期兼容）、`tools.ts`（偏离比对）与 `node-cli-runner.ts` 共用同一权威规则，杜绝前后端规则漂移：

```ts
export interface ZhilianKeywordIssue {
  original: string
  reasons: Array<'multi_word_space' | 'multi_word_slash' | 'meta_noise' | 'generic_filler'>
  suggestedTokens: string[]
  strippedMetaTokens: string[]
}

export interface ZhilianKeywordAuditResult {
  hasIssues: boolean
  issues: ZhilianKeywordIssue[]
  /** Deduped, order-preserved single short tokens (<= 30 items, each <= 60 chars) */
  cleanedKeywords: string[]
}

export interface ZhilianReadExpansionResult {
  /** Single-short-token queue ready for Zhilian search (deduped, order-preserved, <= 30) */
  keywords: string[]
  /** True when raw stored keywords contained multi-word phrases expanded at read-time */
  expandedFromLegacyMultiWord: boolean
  originalCount: number
}
```

- **精确拆词与白名单保护规则**：
  1. **保留合法技术斜杠词**：短 ASCII 技术复合词（匹配 `/^[A-Za-z0-9+#.-]{1,6}\/[A-Za-z0-9+#.-]{1,6}$/`，如 `C/C++`、`CP/MAS`、`UI/UX`、`AC/DC`、`I/O`、`TCP/IP`）**绝不拆断**；
  2. **拆多词分隔符**：含空白符（`\s+`）、中文/英文斜杠（非上述 ASCII 技术白名单，如 `立加/五轴/海德汉` 或 `数控车床技术员 斜轨 编程`）、`|`、`\s+\+\s+`、顿号/逗号均识别为多词短语并拆为独立单短词；
  3. **噪声元词清洗**：复用 `node-cli-runner.ts:2895-2944` 同源的 `ZHILIAN_KEYWORD_META_NOISE`（学历/届别/985/城市等）与 `ZHILIAN_KEYWORD_GENERIC_ROLE_FILLERS`（仅在同短语存在具体专长词时剔除纯泛词，如 `"数控车床技术员 斜轨 编程"` → `["数控车床技术员", "斜轨", "编程"]`；`"27届硕士 嵌入式软件 工程师"` → `["嵌入式软件"]`，剔除 `27届硕士`/`工程师`）；
  4. **严格仅作用于 `zhilian`**：`boss` / `liepin` / `51job` 的多词检索词 **100% 原样保留，绝不自动拆词或弹智联警告**！

#### 2.3 前端 `CalibrationDiffDrawer.tsx` 轻量内联提示与一键拆分（`lines 2040-2099`）
- 仅在 `id === 'zhilian'` 的输入框下方实时计算 `zhilianKeywordAudit = useMemo(() => inspectZhilianKeywords(parseKeywordsInput(keywordInputs.zhilian ?? '')), [keywordInputs.zhilian])`；
- 当 `zhilianKeywordAudit.hasIssues === true` 时，展示复用既有抽屉样式 Token 的紧凑内联警示条（`data-testid="zhilian-keywords-warning"`）：
  - **大白话说明**：`智联单次搜索只认 1 个独立经验短词，当前有 ${issues.length} 条含空格/斜杠或学历城市泛词（搜索时会被自动截断）。`
  - **一键清洗按钮**（`data-testid="zhilian-keywords-clean-btn"`）：文案为 `一键拆分为 ${cleanedKeywords.length} 个单短词`；
  - **点击行为**：仅更新当前输入框状态 `setKeywordInputs((prev) => ({ ...prev, zhilian: zhilianKeywordAudit.cleanedKeywords.join('、') }))`（去重、保序、≤30 词），让 HR 肉眼确认后再点「保存主画像」——**绝不绕过用户静默写盘，绝不修改 BOSS/猎聘/51job 输入框**。

#### 2.4 存量 12-11 历史多词词库的非破坏读期兼容策略
- **绝不后台批量改写用户未打开的 `~/.local/share/zhiyu-workbench/.workbench/job-prompts.json`**（防止静默修改用户历史文件或产生意外版本跳变）。
- **读期自动展开（`expandZhilianKeywordsForRead`）**：
  - 当 `JobPromptStore` 为 `zhilian` 装配提示词（`assembleJobPromptForPlatform`）、引擎搜前注入（`recruiting:calibration-truth`）以及 `recruit_channel_search` 做关键词偏离比对时，对 `platformKeywords.zhilian` 走 `expandZhilianKeywordsForRead`：
    - 原本已经是单短词的数组：`expandedFromLegacyMultiWord = false`，零变动原样输出；
    - 含历史 12-11 多词短语的数组：在内存中无损展开为去重保序的独立单短词队列供智联 Bot 逐词搜索，并在文本渲染中加注 1 句轻提示（`已按智联单短词规则自动展开；HR 可在校准台一键清洗保存`），**磁盘原文件 0 字节改动**。

---

### Pillar 3：把「校准台」升级为引擎级唯一口径真源（搜前生效 + 可审计闭环）

#### 3.1 升级引擎动态注入 `RECRUITING_SCHEDULED_ROUND_SOP_V3`（`dsh-plugin.ts:363-370`）

- **现状冲突**：现行 SOP V3（6 行）未提及校准台，且写着「同时 100% 保留任务中 HR 原定的岗位名称、打招呼目标数、初筛标准、面试官路由与账号绑定」，变相让 `schedule.json` 旧文案压过校准台。
- **兼容性强约束**（已核查 `tests/item-441-scheduled-sop-v3.test.ts:59-86`、`eval/item-441-eval-suite.ts:94-115`、`eval/item-501-eval-suite.ts:740-741`）：
  - 总行数严格保持 **`<= 10` 行**（升级后为 **7 行**）；
  - 完整保留既有全部必含 Token：`[SCHEDULE REMINDER BATCH]`、`科技早报`、`销售提成`、`猎聘冻结`、`disabledPlatforms`、`覆盖存量旧版定时任务提示词`、`岗位名称`、`账号绑定`、`recruit_channel_inbox`、`mode: "reconcile"`、`accept_attachment`、`recommendedHistoryChecks`、`communicationConfirmations`、`candidateQuote`、`handoffProfile`、`recruit_channel_quota`、`search-chat`、`BOSS 页签预算开关`、`crossJobBacklogNotice`、`crossJobBacklogNotices`、`归档静音`。
- **升级后权威文本（7 行）**：
  - 标题行不变；
  - 触发与边界行：将「初筛标准」改为**校准台优先回退声明**——保留任务中 HR 原定的岗位名称、打招呼目标数、面试官路由与账号绑定，**初筛口径与搜索词一律以校准台最新界定及 `platformKeywords` 为唯一真源（仅当某岗在校准台为空时，才回退任务文案中的初筛标准与旧词表）**；
  - **新增最高优先级条款 `0.`**：
    > `0. **校准台唯一真源（搜前必生效）**：凡在招岗已配置校准台界定与 platformKeywords，自动覆盖 schedule.json 或历史对话中的旧初筛要求与旧搜索词表；开搜与初筛前直接依据引擎自动注入的「校准台在招岗真源快照」（标有 [已精简] 时调 recruit_job_prompt_get 读全文）按最新 version 与平台词表执行（智联每次仅搜 1 个独立单短词），仅当某岗校准台为空时回退任务文案；`
  - 原有条款 `1.` ~ `4.` 完整保留。
- **全车队零触碰收益**：随纯 `dist/` 热挂经 `recruiting:scheduled-sop-v3`（`order: 110`）立即覆盖全部 6/6 HR 电脑，**`0 bytes` 不动任何一台机器的 `schedule.json`**！

#### 3.2 搜前自动注入：`recruiting:calibration-truth`（`order: 115`，`agent/created` + `turn/start` 变更感知）

##### (1) `JobPromptStore` 轻量同步快照与变更订阅（`packages/dsh-plugin-recruiting/src/host/services/job-prompt-store.ts`）
因为 `attachScopedPrompt` / `resolveAgentPromptState`（`dsh-plugin.ts:12402`）为同步函数，参照 `ConfigStore.onConfigChange`（`config-store.ts:207`）与 `commission-isolation.ts:200` 的 `statSync().mtimeMs` 缓存模式，在 `JobPromptStore` 新增 3 个极简能力：
1. `getSnapshotSync(): JobPromptFileData`：
   - 对 `this.getFilePath()` 执行 `fsSync.statSync` 检查 `mtimeMs`（热路径 `< 0.05ms`）；
   - 仅当首次加载或 `mtimeMs !== this.cachedMtimeMs` 时同步 `readFileSync` + `jobPromptFileSchema.safeParse` 刷新内存缓存；文件不存在或读取异常时安全返回空快照（永不抛错影响 Agent 启动）；
2. `onChange(listener: () => void): () => void`：
   - 每次 `writeFile()`（覆盖 `upsert` / `rollback` / `remove` / `reconcileLiveJobs` / `bindFromHistory`）落盘成功后立即同步更新 `cachedFile` / `cachedMtimeMs` 并通知所有订阅者；
3. `listResolvedActivePromptsSync(options)`:
   - 输入 `{ platform?: PlatformId | 'all'; accountId?: string | null; disabledPlatforms?: readonly PlatformId[]; multiAccountPlatforms?: ReadonlySet<PlatformId> }`；
   - 复用 Pillar 1 的单账号去遮蔽规则（单账号下若旧 `platform:jobId` 与更新的 `all:title:*` 并存，仅输出最新 `all:title:*` 主记录，绝不重复输出一新旧两条！）；
   - 严格过滤：仅保留 `prompt.trim().length > 0`、排除 `disabledPlatforms`、排除明确已下架（`jobStatus === 'offline'` 且无在招关联）的历史标准库岗位；
   - 排序：`calibrated` > `calibrating` > `draft`，同级按 `updatedAt DESC`。

##### (2) 严格隔离与挂载生命周期（`packages/dsh-plugin-recruiting/src/host/dsh-plugin.ts:11958, 12371-12536`）
- 新增导出常量与纯构造器：
  - `RECRUITING_CALIBRATION_TRUTH_SECTION_NAME = 'recruiting:calibration-truth' as const`
  - `RECRUITING_CALIBRATION_TRUTH_SECTION_ORDER = 115 as const`
  - `CALIBRATION_TRUTH_MAX_CHARS = 3_600 as const`（硬预算上限）
  - `buildCalibrationTruthSection(params): string | null`（纯函数，可直接单测与 Golden Eval 验证）
- **严格受众硬隔离矩阵（硬代码门禁）**：
  - `@xs` / `commission`：`dsh-plugin.ts:12387` 在函数顶部早退，**`0 bytes` 注入**；
  - `[DINGTALK_HM_SESSION]`（含 `activeDingTalkHmSessions.has(sessionId) || hasDingTalkHmSessionMarker(agent)`）：强制返回 `null`，**`0 bytes` 注入**（回合中动态检出 HM 标记时 `scopedPromptRefreshers.get(sessionId)?.()` 实时 dispose 剥离，结束时恢复）；
  - `@beisen`（`botHandle === 'beisen'`）：非寻聘专员，返回 `null`，**`0 bytes` 注入**；
  - `@zp`（`isDispatcher === true`）：注入全部已启用平台（排除 `disabledPlatforms`）的在招岗精简真源摘要 + 各平台关键词；多账号平台标注账号备注/槽位 ID；
  - 平台专员（`@boss*` / `@zhilian*` / `@liepin*` / `@job51*`，按 `binding?.platform` 或 `botHandle` 前缀识别）：
    - 若目标平台在 `disabledPlatforms` 中 → 返回 `null`（`0 bytes`）；
    - 严格锁定 `platform = targetPlatform`、`accountId = binding?.accountId ?? 'default'`（与 Pillar 1 Bug 3 一致，副号 Bot 只看到本槽位独立口径 + 共享主画像，**0 串读主号**）；
    - 若当前作用域下 `0` 条有效在招校准台记录 → 返回 `null`（不注册空 Section，保证既有测试与未配置机器 0 额外 Token 消耗！）。
- **双重变更感知刷新**：
  1. `agent/created`（`dsh-plugin.ts:12512`）：挂载 `recruiting:calibration-truth`（order `115`），并订阅 `host.jobPromptStore.onChange(() => refreshSection())`（在 `perAgentDisposers` 释放时自动退订）；
  2. `turn/start`（`dsh-plugin.ts:11958`，已在非 `@xs` 分支之后）：调用 `scopedPromptRefreshers.get(sessionId)?.()` —— 即使 `job-prompts.json` 由其他窗口/移动端/HTTP API 修改，`getSnapshotSync()` 通过 `mtimeMs` 毫秒级感知变更，并仅在 `nextState.calibrationTruthText !== currentCalibrationTruthText` 时才重建 Section（**内容未变时零重建，保护 LLM Prompt Prefix Cache**！）。

##### (3) 严格 Token / 字符预算控制策略（`buildCalibrationTruthSection`）
- **硬上限**：总文本严格 **`<= 3,600` 字符**（约 ~1,200–1,800 Tokens），最多内联 **`12` 个**在招岗位（超出显示「另有 N 个在招岗请调 `recruit_job_prompt_get` 查询」）。
- **关键词最高优先级防截断**：
  1. 先保留固定头部声明（~170 字：宣告校准台真源覆盖定时旧文案 + 智联单短词约束 + 读全文提示）；
  2. 为所有入选岗位优先分配**元信息行**（岗位名、`jobId`、定稿态、`vN`、更新日期、多号槽位标签）与 **结构化关键词行**（单平台最多展示前 `15` 词 + `共M词`；智联经 `expandZhilianKeywordsForRead` 展开为单短词队列；`@zp` 每平台展示前 `8` 词），**关键词行永不被冗长正文挤掉**；
  3. 剩余字符预算均分给各岗位**主画像精简摘要**：
     - 若单岗主画像经压空行后 `<= perJobSummaryBudget`（上限 `420` 字）→ 直接完整内联；
     - 若超限（如本机 1,600–3,200 字六段式 CNC 画像）→ 截断至 `perJobSummaryBudget`（`>= 120` 字时保留首段硬门槛，若极多岗位预算 `< 100` 字则仅展示元信息 + 关键词清单）并显式标注 **`[已精简，评分前请调 recruit_job_prompt_get({ jobTitle: "..." }) 读全文]`**。
  4. **最终硬截断守卫**：若极端情况下仍超 `3,600` 字符，按岗位倒序降级为关键词清单直至严格 `<= 3,600` 字符（单测 `T-510-05` 强断言）。

#### 3.3 加固 `recruit_channel_search`（缺顶层 `jobId` 仍附校准台 + 关键词偏离轻量确定性提示）

1. **缺顶层 `jobId` 仍正确匹配校准台（`packages/dsh-plugin-recruiting/src/host/tools.ts:1540-1587, 4109-4176`）**：
   - 将 `attachPromptToPlatformCandidatePayload` 的 `jobId` 参数放宽为 `string | null | undefined`（当 `jobId` 为空时由 `resolveForJob` 无缝按 `titleHint` 回退匹配）；
   - 在 `channelSearchTool.execute`（`tools.ts:4109`）放宽判定：
     ```ts
     const effectiveSearchJobId =
       input.jobId?.trim() ||
       readFirstNonEmptyString(input.input, ['jobId', 'jobNumber', 'encryptJobId', 'positionId']) ||
       readFirstNonEmptyString(asPlainObject(result.data), ['jobId', 'jobNumber', 'encryptJobId']) ||
       ''
     const effectiveSearchTitle =
       extractJobTitleHint(input.input) ?? extractJobTitleHint(result.data) ?? null
     ```
     将原 `if (result.ok && result.data && !input.schemaOnly && input.jobId)` 升级为：
     `if (result.ok && result.data && !input.schemaOnly && (effectiveSearchJobId || effectiveSearchTitle))`，确保即使顶层 `input.jobId` 省略（仅嵌套在 `input.input` 或仅有 `jobTitle`），仍能挂载校准台 `jobPrompt`（含 `version` / `calibrationStatus` / `platformKeywords`）并进入紧凑投影！
2. **关键词偏离轻量确定性提示 `calibrationKeywordNotice`（不硬拦截发散探索）**：
   - 仅当 `result.ok && !input.schemaOnly`、已命中校准台记录 `matched`、且该岗位在当前 `input.platform` 配置了非空 `platformKeywords` 时执行 0 耗时纯内存比对：
     - 取当次实际搜索词 `usedKeyword = input.keyword?.trim() || readFirstNonEmptyString(input.input, ['keyword', 'keywords', 'query', 'q']) || ''`；
     - 取校准台有效词表 `configuredKeywords`：`zhilian` 经 `expandZhilianKeywordsForRead(rawKws).keywords` 展开为单短词表，其余平台直接取 `rawKws`；
     - 命中判定（大小写不敏感）：
       - `zhilian`：对 `usedKeyword` 取 `sanitizeZhilianSearchKeyword(usedKeyword).keyword`，检查是否在 `configuredKeywords` 集合内；
       - `boss` / `liepin` / `51job`：`usedKeyword` 精确匹配任一配置词，或 `usedKeyword` 拆词后完全命中某条配置短语；
     - 若未命中（含 `usedKeyword === ''`）：在返回体附轻量结构化字段（**不报错、不拦截、不影响返回候选人**）：
       ```ts
       export interface CalibrationKeywordNotice {
         matched: false
         usedKeyword: string | null
         jobKey: string
         jobTitle: string
         jobPromptVersion: number
         configuredKeywords: string[] // 最多前 15 词
         totalConfiguredCount: number
         messageZh: string
       }
       ```
     - **透传与渲染链路（严防投影丢失）**：
       - `packages/dsh-plugin-recruiting/src/host/services/compact-card-projector.ts:1271`（`projectCompactSourcingOutput`）：透传 `calibrationKeywordNotice`；
       - `packages/dsh-plugin-recruiting/src/host/dsh-plugin.ts:4109-4120`（`projectRecruitingCandidateListOutput`）：白名单复制 `projectedData.calibrationKeywordNotice`；
       - `packages/dsh-plugin-recruiting/src/host/dsh-plugin.ts:4366-4370`（`renderSourcingCompact`）：当 `dataObj.calibrationKeywordNotice?.messageZh` 存在时，渲染 `【校准台词表提示】${messageZh}`，明确给出校准台推荐词队列并注明「如属有意发散拓展可忽略」。

#### 3.4 可审计闭环（`recruit_round_save_review` 落盘 `jobPromptVersion` 追溯）

1. **纯向后兼容 Schema 与类型扩展（旧轮次 JSON 100% 合法，前端零破坏）**：
   - `packages/dsh-plugin-recruiting/src/shared/schemas.ts:379-384`（`jobContextSchema`）：新增 4 个可选字段：
     ```ts
     jobPromptKey: z.string().min(1).max(200).optional(),
     jobPromptVersion: z.number().int().min(1).optional(),
     jobPromptUpdatedAt: z.string().min(1).optional(),
     jobPromptCalibrationStatus: jobCalibrationStatusSchema.optional()
     ```
   - `packages/dsh-plugin-recruiting/src/shared/types.ts:858-863`（`JobContext`）与 `types.ts:1145-1164`（`TalentPoolEvaluationRecord`）：同步新增上述 4 个可选字段；
   - `packages/dsh-plugin-recruiting/src/host/services/talent-pool-store.ts:4692-4715`（`recordRoundEvaluationsUnlocked`）：若 `round.jobContext` 包含上述字段，自动一并写入候选人 `TalentPoolEvaluationRecord`，实现轮次级与候选人级双层版本溯源。
2. **宿主机权威自动解析回填（`packages/dsh-plugin-recruiting/src/host/tools.ts:3390-3455`，`saveReviewTool.execute`）**：
   - 解析调用方有效 `accountId`：优先使用 `input.account`（若显式传入则解析槽位）→ 其次 `resolveAmbientAccountBinding()` 若匹配 `input.platform` 取 `activeBinding.accountId` → 否则回退 `'default'`（绝不因解析失败阻塞保存）；
   - 调用 `jobPromptStore.resolveForJob({ platform: input.platform, accountId: effectiveAccountId, jobId: input.jobContext.key, jobTitle: input.jobContext.title })`（`.catch(() => ({ hasPrompt: false, matched: null }))`）：
     - 若命中 `resolved.hasPrompt && resolved.matched`：由宿主机权威写入 `jobPromptKey: matched.jobKey`、`jobPromptVersion: matched.version ?? 1`、`jobPromptUpdatedAt: matched.updatedAt`、`jobPromptCalibrationStatus: matched.calibrationStatus` 至 `roundFile.jobContext`（覆写任何模型手填幻觉值，保证审计真源唯一可信）；
     - 若本次未命中且 `mergeMode === 'merge'`：保留 `existingRound?.jobContext` 中已有的 `jobPrompt*` 字段不丢失；
   - `SAVE_REVIEW_OUTPUT_SCHEMA`（`dsh-plugin.ts:683-727`）中 `round` 已声明为 `{ type: 'json', required: true }`，无需破坏任何既有字段契约；前端审阅台/校准台照常读取，向后 100% 兼容。

---

### Pillar 4：同步更新必要手册（仅 4 份非猎聘/通用极简段落，严守红线）

> **严守红线**：`presets/skills/liepin-cli-manual/SKILL.md`、`presets/skills/51job-cli-manual/SKILL.md`、`presets/skills/beisen-flow-manual/SKILL.md`、`presets/bots-team.json`、`presets/commission-bot.json` 严格 **`0 bytes` 不触碰**（全平台行为由引擎动态注入 SOP V3 + `recruiting:calibration-truth` 自动兜底覆盖）。

| 允许微调文件（仅 4 份） | 精确位置 | 极简变更内容（每处仅 1~2 句，严禁文案膨胀） |
| :--- | :--- | :--- |
| `presets/zhiyu-recruiting/AGENTS.md` | 第 `37` 行、第 `58` 行 | ① 第 `37` 行补充：校准台最新界定与 `platformKeywords` 为唯一口径真源，自动覆盖定时任务与历史对话旧口径/旧词表（仅校准台为空时回退任务文案）；开搜前优先核对引擎自动注入的校准台真源快照与词表；<br>② 第 `58` 行 SOP V3 简述补入「校准台唯一真源优先覆盖旧定时口径与词表」。 |
| `presets/skills/zp-dispatch-playbook/SKILL.md` | 第 `31` 行、第 `68-69` 行 | 补充 1 句：派单与定时寻聘统一以校准台最新界定与 `platformKeywords` 为唯一真源（自动覆盖旧定时文案与旧词表），智联按单短词逐词推进，不再在定时任务里维护两套词表。 |
| `presets/skills/boss-cli-manual/SKILL.md` | 第 `19` 行 | 补充 1 句：以校准台最新主画像与 BOSS 补充检索词为唯一真源，自动覆盖定时任务或历史对话中的旧初筛要求与旧词表（仅校准台为空时回退任务文案）。 |
| `presets/skills/zhilian-cli-manual/SKILL.md` | 第 `19` 行 | **修正审计发现的原文冲突**：将「与本轮派单补充要求合并作为唯一评审口径」改为「以校准台最新主画像与智联单短词表为唯一口径真源（自动覆盖定时任务或历史对话中的旧初筛要求与旧词表，仅校准台为空时回退任务文案；本轮人工临时补充要求仅作增量叠合）」。 |

---

### Pillar 5：评测、验证矩阵与纯 `dist/` 热挂灰度计划

#### 5.1 单元测试清单（Vitest — 新增 `packages/dsh-plugin-recruiting/tests/item-510-calibration-truth.test.ts` + 前端抽屉校验测试）

| 用例编号 | 测试场景 | 核心强断言 |
| :---: | :--- | :--- |
| **T-510-01** | 单账号保存 `all:title:*` 主画像后不再被旧 `boss:<jobId>` / `zhilian:<jobId>` 遮蔽，且元数据无损继承 | ① 预置旧 `boss:job-101`（v1，含 `autoPushConfig.enabled=true`、`enabledAt`、`reviewerIds`、`calibratedAt`、`boundFrom`、`revisions`）→ 调用 `upsert` 保存 `all:title:*`（v2 新口径与新关键词）→ 旧 `boss:job-101` 从 `items` 退役且 `archivedJobs` 保留在招记录；<br>② `resolveForJob({ platform: 'boss', jobId: 'job-101' })`（含省略 `jobTitle`！）精确命中新 `all:title:*` v2 且原 `autoPushConfig`（含原 `enabledAt` 水位线）100% 保留；<br>③ 模拟 6 机存量双记录并存（直接落盘旧 `zhilian:Z1` `2026-12-11` + 新 `all:title:*` `2026-12-21` 未经新 `upsert`）→ 读期 `resolveForJob({ platform: 'zhilian', jobId: 'Z1' })` 立即返回 `2026-12-21` 新版主画像并继承旧 `autoPushConfig`；<br>④ 回归验证既有 `job-prompt-store.test.ts:91-174`（晚写入的具体 `liepin:9001` 仍胜出）与社招/校招同标题不同 `jobId` 隔离不被破坏 |
| **T-510-02** | 多账号 `boss:default` vs `boss:slot-2` 各自独立校准台记录零串号 | 双槽位下保存 `all:title:*` 绝不退役或覆盖 `boss:default` / `boss@slot-2:*` 专属记录；`resolveForJob` 对 `boss:default` 与 `boss:slot-2` 严格返回各自独立界定与 `platformKeywords`，0 串读 |
| **T-510-03** | `recruit_job_prompt_get` 单查、列表模式、`platform="all"` 与 `recruit_channel_jobs` / `recommend` / `search` 均透出结构化 `platformKeywords` / `version` / `calibrationStatus` | ① `JOB_PROMPT_GET_OUTPUT_SCHEMA` 通过 `assertExplicitAdditionalProperties` 严格校验；<br>② 单查（`platform="boss"`）、列表模式（省略 `jobId`/`jobTitle`）、全平台模式（`platform="all"` / 省略）均在 JSON `platformKeywords` 与渲染文本中完整可见关键词，0 剥离；<br>③ `recruit_channel_jobs` 与 `attachPromptToPlatformCandidatePayload` 均暴露 `version`、`calibrationStatus` 与结构化 `platformKeywords` |
| **T-510-04** | `slot-2` 专属 Bot 调用 `recruit_job_prompt_get` 省略 `account` 时自动锁定 `slot-2` 绝不串读 `default` | ① 通过 DSH 工具包装层传入 `sessionId`（绑定 `@boss-mengqing` → `boss:slot-2`, `strict`），省略 `account`（分别测传 `platform: 'boss'` 与省略 `platform`）→ 精确命中 `boss@slot-2` 界定与关键词，列表中 0 条 `boss:default` 记录；<br>② `@boss-mengqing` 显式传 `account: 'default'` 或 `platform: 'zhilian'` → 抛出 `BOT_ACCOUNT_SCOPE_VIOLATION`（且 `guard-policy.ts` 0 字节未改）；<br>③ `@zp` 无绑定省略 `account` 仍可跨槽位查看全部记录 |
| **T-510-05** | 引擎搜前自动注入（`agent/created` / `turn/start`）+ Token 预算硬控 + `@xs` / `[DINGTALK_HM_SESSION]` 硬隔离 + `@xs tools.deny 59/59` | ① `@zp`/`@boss`/`@boss-mengqing`/`@zhilian` 在 `agent/created` 挂载 `recruiting:calibration-truth`（`order: 115`），含在招岗 `version`、`calibrationStatus` 与平台关键词（`slot-2` 仅见 `slot-2`）；<br>② 外部修改 `job-prompts.json` 后触发 `turn/start` 立刻感知更新至 `v2`，未变更时不重复重建 Section；<br>③ 注入 15 岗 × 3,000 字长画像时，输出总长严格 `<= 3,600` 字符、所有入选岗关键词完整不被截断、含 `[已精简]` 调 `recruit_job_prompt_get` 提示；<br>④ **`@xs` 与 `[DINGTALK_HM_SESSION]` 严格 `0 bytes` 注入**（含回合中动态检出 HM 实时剥离、结束后恢复），`@beisen` `0 bytes` 注入；`ALL_RECRUITING_TOOL_NAMES.length === 59` 且 `@xs tools.deny` 维持 `59/59`；<br>⑤ `RECRUITING_SCHEDULED_ROUND_SOP_V3` 行数 `<= 10`（`7` 行），含校准台唯一真源覆盖条款且 100% 兼容 Item #441 / #501 全部既有 Token 断言 |
| **T-510-06** | `recruit_channel_search` 缺顶层 `jobId` 仍附校准台 + 词表偏离返回 `calibrationKeywordNotice` + 智联单短词校验/一键拆分与非破坏读期展开 | ① 缺顶层 `jobId`（仅 `input.jobId` 或 `input.jobTitle`）搜索仍成功附加 `jobPrompt`（含 `version`/`calibrationStatus`/`platformKeywords`）；<br>② 搜索词未命中配置词表时返回非阻塞 `calibrationKeywordNotice` 并在紧凑渲染出现 `【校准台词表提示】`，命中词表时不产生多余提示；<br>③ 智联 `inspectZhilianKeywords` 检出空格/斜杠/元词（保留 `C/C++`、`CP/MAS` 不拆），前端 `CalibrationDiffDrawer` 仅对 `zhilian` 展示内联提示与一键拆词按钮（不动 BOSS/猎聘/51job）；存量 12-11 多词文件读期展开为单短词且磁盘原文件 SHA-256 `0 bytes` 变化 |
| **T-510-07** | `recruit_round_save_review` 落盘 `jobPromptVersion` / `jobPromptKey` / `jobPromptUpdatedAt` 且旧轮次向后兼容 | ① `recruit_round_save_review` 自动解析命中的校准台记录并写入 `round.jobContext.{jobPromptKey, jobPromptVersion, jobPromptUpdatedAt, jobPromptCalibrationStatus}` 及 `TalentPoolEvaluationRecord`；<br>② 读取不含上述新字段的旧版 `review-candidates.json` 经 `reviewRoundFileSchema.parse` 100% 通过零报错；<br>③ `slot-2` 专属 Bot 落盘记录精确写入 `slot-2` 对应的 `jobPromptVersion` |

#### 5.2 Golden Eval 新增矩阵（新建 `packages/dsh-plugin-recruiting/eval/item-510-eval-suite.ts` 接入 `eval/run-eval.mjs`，`144/144` → **`150/150`**）

| Eval ID | 端到端验证场景 | 强断言验收标准 |
| :---: | :--- | :--- |
| **E-510-01** | 单账号旧 `boss:jobId` / `zhilian:jobId` 升级主画像防遮蔽 + 存量双记录开箱即愈 + `autoPushConfig` 零丢失 | 写时退役 + 读期兼容双路径均命中最新 v2、`autoPushConfig.enabledAt` 原样保留、仅传 `jobId` 经 `archivedJobs` 桥接命中、社招/校招同标题隔离不破 |
| **E-510-02** | `recruit_job_prompt_get` 全模式无损透出 `platformKeywords` + `slot-2` 专属 Bot 自动锁槽与 `BOT_ACCOUNT_SCOPE_VIOLATION` | 单查/列表/`all` 模式 100% 通过 `JOB_PROMPT_GET_OUTPUT_SCHEMA` 且含 `platformKeywords`；`slot-2` 省略 `account` 零串读 `default`，跨号/跨平台硬拒 |
| **E-510-03** | 引擎 SOP V3 唯一真源覆盖 + `recruiting:calibration-truth`（order 115）搜前注入、预算硬控与硬隔离 | SOP V3 `<= 10` 行含唯一真源条款；招聘专员 `agent/created` + `turn/start` 实时拿到最新 `vN` 与关键词且总长 `<= 3,600` 字；`@xs` 与 `[DINGTALK_HM_SESSION]` 严格 `0 bytes` 注入 |
| **E-510-04** | 智联单短词校验/一键拆分 + 历史 12-11 多词非破坏读期展开 + `recruit_channel_search` 加固与 `calibrationKeywordNotice` | 智联历史多词读期展开且磁盘 0 改动（`C/C++` 保留、BOSS 多词不拆）；缺顶层 `jobId` 仍附 `jobPrompt`；偏离词表产出非阻塞 `calibrationKeywordNotice` |
| **E-510-05** | `recruit_round_save_review` 校准台版本审计闭环与旧轮次兼容性 | 评审落盘自动记录 `jobPromptKey`/`jobPromptVersion`/`jobPromptUpdatedAt` 到轮次文件与人才库评估记录；旧版无字段轮次 Schema 100% 兼容 |
| **E-510-06** | 全红线与零漂移守卫 | 原生工具严格 `59/59`、`@xs tools.deny === 59/59`、`vendor/recruiting-skills/` 与全部 15 处零触碰路径 `0 bytes` diff、零 PII / 零硬编码路径 |

#### 5.3 Stage 3 全量回归门禁（Node `v24.14.1`）

| 序号 | 门禁项 | 执行命令 / 校验方式 | 必须通过标准 |
| :---: | :--- | :--- | :--- |
| 1 | 编译 + 类型检查 + Lint | `cd packages/dsh-plugin-recruiting && npm run build && npm run lint` | `0 errors`、`0 warnings` |
| 2 | 全量 Vitest + 独立超时单测 | `cd packages/dsh-plugin-recruiting && npm test && npx vitest run tests/cli-timeout-termination.test.ts` | 100% 全绿（原全量套件 + `T-510-01..07` + 超时单测） |
| 3 | 全量 Golden Eval | `cd packages/dsh-plugin-recruiting && npm run eval` | **`150/150`（100%）**（`combined.total >= 150`，Schema/Grounding/Interception 均为 `100%`） |
| 4 | 北森 Offer 回归 + 仓库安全审计 | `node --test skills/beisen-offer/scripts/tests/beisen-offer.test.mjs && bash scripts/security-audit.sh` | `7/7` PASS；`0 findings` |
| 5 | 15 路径零触碰 diff + 工具数守恒 | `git diff --stat <base> -- packages/dsh-plugin-recruiting/vendor/recruiting-skills packages/dsh-plugin-recruiting/src/host/guard-policy.ts packages/dsh-plugin-recruiting/src/host/services/commission-isolation.ts packages/dsh-plugin-recruiting/assets/beisen packages/dsh-plugin-recruiting/bin/recruit-beisen-web.mjs skills/beisen-offer presets/skills/beisen-flow-manual presets/skills/liepin-cli-manual presets/skills/51job-cli-manual presets/commission-bot.json presets/sales-commission presets/bots-team.json apps/mobile patches services/relay-gateway package.json package-lock.json packages/dsh-plugin-recruiting/package.json packages/dsh-plugin-recruiting/package-lock.json scripts/migrate-recruiting-schedules.mjs` | 输出必须**完全为空（`0 bytes`）**；`ALL_RECRUITING_TOOL_NAMES.length === 59`、`@xs tools.deny === 59/59` |

---

## 3. 预计改动文件清单（严格收口，仅 `ciqtek-zhiyu-dsh` 单仓）

- **新增共享与测试/Eval 文件（3 个）**：
  1. `packages/dsh-plugin-recruiting/src/shared/zhilian-keywords.ts`（智联单短词校验、一键拆词、读期兼容展开纯函数）
  2. `packages/dsh-plugin-recruiting/tests/item-510-calibration-truth.test.ts`（`T-510-01` .. `T-510-07` 全覆盖）
  3. `packages/dsh-plugin-recruiting/eval/item-510-eval-suite.ts`（`E-510-01` .. `E-510-06`，接入 `eval/run-eval.mjs`）
- **最小改动业务源码文件（9 个）**：
  1. `packages/dsh-plugin-recruiting/src/shared/schemas.ts`（`jobContextSchema` 新增 4 个可选 `jobPrompt*` 审计字段）
  2. `packages/dsh-plugin-recruiting/src/shared/types.ts`（`JobContext`、`TalentPoolEvaluationRecord`、`JobPromptGetToolResult`、`CalibrationKeywordNotice` 可选类型扩展）
  3. `packages/dsh-plugin-recruiting/src/host/services/job-prompt-store.ts`（Bug 1 写时无损迁移退役 + 读时新主优先 + `archivedJobs` 标题桥接；Pillar 2 智联读期展开；Pillar 3 `getSnapshotSync()` / `onChange()` / `listResolvedActivePromptsSync()`）
  4. `packages/dsh-plugin-recruiting/src/host/services/compact-card-projector.ts`（`projectCompactSourcingOutput` 透传 `calibrationKeywordNotice`）
  5. `packages/dsh-plugin-recruiting/src/host/services/talent-pool-store.ts`（`recordRoundEvaluationsUnlocked` 落盘可选 `jobPrompt*` 审计字段）
  6. `packages/dsh-plugin-recruiting/src/host/tools.ts`（Bug 2 列表装配 + `jobs`/`recommend`/`search` 补全字段；Bug 3 `resolveAmbientAccountBinding` 自动锁槽 + 复用 `resolveToolAccount` 防跨号；Pillar 3 `recruit_channel_search` 缺顶层 `jobId` 加固 + `calibrationKeywordNotice`；`recruit_round_save_review` 权威写入 `jobPromptVersion`）
  7. `packages/dsh-plugin-recruiting/src/host/dsh-plugin.ts`（Bug 2 `JOB_PROMPT_RECORD_SCHEMA` / `formatLosslessJobPromptGetResult` / `recruit_job_prompt_get` render / `projectRecruitingJobsOutput` / `projectRecruitingCandidateListOutput` / `renderSourcingCompact`；Bug 3 `5267` 透传 `{ sessionId, callerBotHandle, signal }`；Pillar 3 SOP V3 升级至 7 行 + `recruiting:calibration-truth` `order: 115` 在 `agent/created` & `turn/start` 变更感知挂载与硬隔离）
  8. `packages/dsh-plugin-recruiting/src/host/services/node-cli-runner.ts`（可选 2 行引用 `shared/zhilian-keywords.ts` 共用常量，保持 `sanitizeZhilianSearchKeyword` 行为 100% 不变）
  9. `packages/dsh-plugin-recruiting/src/client/components/CalibrationDiffDrawer.tsx`（智联关键词输入框下方轻量内联校验提示 + 一键拆分为单短词按钮）
- **极简非猎聘/通用手册微调（4 个）**：
  1. `presets/zhiyu-recruiting/AGENTS.md`
  2. `presets/skills/zp-dispatch-playbook/SKILL.md`
  3. `presets/skills/boss-cli-manual/SKILL.md`
  4. `presets/skills/zhilian-cli-manual/SKILL.md`
- **绝对不改**：`vendor/recruiting-skills/`（`0 bytes`）、`guard-policy.ts`、`commission-isolation.ts`、`bots-team.json`、猎聘/51job/北森/移动端/定时脚本等全部 15 处零触碰红线路径。

---

## 4. 上线灰度计划与秒级回滚预案（6/6 国仪 HR 电脑纯 `dist/` 热挂）

### 4.1 严格串行灰度顺序与跨机零触碰检查表

本次升级为**纯 `dist/` + 4 份非猎聘极简手册热挂**——**`0 bytes` 触碰 `vendor/recruiting-skills/`、各机 `schedule.json`、猎聘策略、北森配置、提成服 `47.111.167.219` 及引力波节点**。

| 批次 | 目标设备（直连局域网，严禁经外网/引力波） | 平台分组 / 特殊守护项 | 放行验收探针（本机全绿方可推进下一台） |
| :---: | :--- | :--- | :--- |
| **Wave 0（金丝雀）** | **1. Owner Local Mac**（`hr-zhupeng-mac`） | Group A（`[]`）；**严禁改动 BOSS 30 分钟定时** `schedule-e5bb2fdd` 与 `schedule.json` | ① DSH 干净重启后 `127.0.0.1:7878` 探针 `401`；<br>② 实测 1 个定时或手动智联/BOSS 回合：首步搜索前上下文已注入 `recruiting:calibration-truth` 且智联历史多词已展开为单短词；<br>③ 在校准台打开 1 个旧 `boss:jobId` 岗位修改并保存主画像 → 立即调 `recruit_job_prompt_get` 命中新版 `v2` 且含 `platformKeywords`；<br>④ 校验 `recruit_round_save_review` 新落盘轮次带 `jobPromptVersion`；<br>⑤ `@xs` 会话 0 注入校验通过 |
| **Wave 1** | **2. 陈锦 Neo**（`172.16.198.214`） | Group B（`["liepin","51job"]`）；`schedule.json` 0 字节不动 | 探针 `401` + `recruiting:calibration-truth` 仅含 BOSS/智联（0 猎聘/51job）+ 1 轮正常推进无报错 |
| **Wave 2** | **3. 宗莹 Neo**（`172.16.197.111`） | Group B（`["liepin","51job"]`）；`schedule.json` 0 字节不动 | 探针 `401` + 校准台抽屉智联词校验正常 + 1 轮正常推进 |
| **Wave 3** | **4. 韦笑兰 Neo-2**（`172.16.197.208`） | Group B（`["liepin","51job"]`）；`schedule.json` 0 字节不动 | 探针 `401` + 校准台抽屉与首轮搜索正常 |
| **Wave 4** | **5. 传感 Neo**（`172.16.196.226`） | Group A（`[]`）；**强守卫：7 条活跃猎聘定时 + `liepin-ledger.sqlite` + `com.ciqtek.ac-keepawake` 严格 0 触碰** | 重启前确认无活跃 `recruit-liepin.mjs` 进程 → 热挂纯 `dist/` → 验证 7 条猎聘定时与 `com.ciqtek.ac-keepawake` 状态 100% 不变 |
| **Wave 5** | **6. 蔡梦晴·供应链 Neo**（`172.16.196.74`） | Group B + **4 专属 Bot 多槽位**（`@boss` / `@boss-mengqing` / `@zhilian` / `@zhilian-mengqing`）；**强守卫：4 专属 Bot 绑定 + `boss:slot-2` `rev=3` 畅聊卡策略 0 触碰** | 验证 `@boss-mengqing`（`slot-2`）调 `recruit_job_prompt_get` 省略 `account` 精准返回 `slot-2` 口径（0 串读 `default`）且 `boss:slot-2` `rev=3` 畅聊卡状态原样保留 |
| **明确排除** | **引力波 3 节点** & **提成服 `47.111.167.219`** | **严格 ZERO 触碰** | 灰度脚本与手工清单均排除，待国仪 6 机稳定运行后再独立评估 |

### 4.2 单机切换步骤与 `< 15` 秒无损回滚预案

1. **安全切换规程（每机一致）**：
   - 检查活跃 CLI：`pgrep -af 'recruit-(boss|zhilian|liepin|51job)\.mjs'`，等待所有在途 CLI 自然退出后再停止 DSH（绝不强杀写锁进程）；
   - 在 `$HOME/.dsh/backups/pre-item510-<yyyymmdd-hhmm>`（`chmod 700`）全量备份现有 `dist/` 与 4 份手册文件；
   - 原子 `mv` 替换 `dist/` 与 4 份非猎聘手册（**绝不覆盖 `vendor/recruiting-skills/`、`schedule.json`、`bots.json` 或 `job-prompts.json`**）；
   - 保留 `DARWIN_USER_TEMP_DIR` 干净重启 DSH 并验证本地健康探针。
2. **秒级回滚（`< 15` 秒）**：
   - 等待活跃 CLI 退出 → 退出 DSH → 从 `$HOME/.dsh/backups/pre-item510-<yyyymmdd-hhmm>` 原子 `mv` 恢复 `dist/` 与 4 份手册 → 重启 DSH；
   - **数据结构零回滚成本**：
     - `review-candidates.json` 新增的 `jobPromptKey` / `jobPromptVersion` / `jobPromptUpdatedAt` / `jobPromptCalibrationStatus` 均为可选字段，旧版 Zod `strip` 安全忽略；
     - `job-prompts.json` 中由 Bug 1 迁移生成的 `all:title:*` 完整保留 `prompt`、`platformKeywords`、`revisions` 与 `autoPushConfig`，且对应 `archivedJobs` 完整留存，旧版代码可读无损；
     - 仓库级回滚：`git revert <commit>` 后重新 `npm run build` 即可。

---

## 5. 风险矩阵与缓解措施

| 风险项 | 概率 | 影响 | 缓解措施 |
| :--- | :---: | :---: | :--- |
| **Bug 1 退役单账号旧记录后，仅传 `jobId`（无 `jobTitle`）查询失配** | 中 | 高 | 退役前强制保底写入 `file.archivedJobs`，并在 `resolveForJob` 增加 `archivedJobs` `jobId → jobTitle` 桥接（且仅限匹配 `!i.jobId` 通用主画像，严守社招/校招隔离）；由 `T-510-01` & `E-510-01` 强断言 |
| **搜前注入 `recruiting:calibration-truth` 膨胀长会话上下文或破坏 KV Cache** | 中 | 中 | ① 严格 `<= 3,600` 字符硬上限 + 仅含在招/活跃岗（排除 `offline` 历史库）；② 优先保障关键词不截断、长画像自动切 `[已精简]` 引导按需调 `recruit_job_prompt_get`；③ `turn/start` 仅在指纹变化时重建 Section，未修改时 0 破坏 Prefix Cache |
| **多账号平台误触发单账号旧记录退役或串读** | 低 | 高 | 写时与读时双处调用 `isMultiAccountPlatform`（同时检查 `configStore.listPlatformAccountSlots(platform).length > 1` 与文件内非 `default` 槽位记录），多账号平台 100% 跳过单号迁移；由 `T-510-02` / `T-510-04` / `multi-account.test.ts` 三重守护 |
| **智联一键拆词误拆 `C/C++` 等复合技术词或波及 BOSS 多词搜索** | 低 | 中 | 共享 `zhilian-keywords.ts` 内置 ASCII 复合技术词斜杠白名单，仅对 `zhilian` 启用校验与读期展开，BOSS/猎聘/51job 零触碰；且一键拆词仅回填输入框待 HR 人工点保存，绝不静默写盘 |
| **SOP V3 修改破坏 Item #441 / #501 既有行数或关键字断言** | 低 | 低 | 严格控制 `RECRUITING_SCHEDULED_ROUND_SOP_V3` 为 `7` 行（`<= 10`），逐词核对保留全部 21 个既有测试 Token，全量 `npm test` + `npm run eval (150/150)` 强门禁拦截 |

---

> **Gate 1+2 签核请求**：请 Owner 审阅上述 5 大 P0 技术方案、15 处零触碰红线与 6 机纯 `dist/` 热挂灰度计划。确认无异议后即可进入 **Stage 3（`ciqtek-zhiyu-dsh` 单仓实施 + Vitest + Golden Eval `150/150` 验证）**。
