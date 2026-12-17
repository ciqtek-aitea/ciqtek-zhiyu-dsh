# Stage 2 技术方案与评测设计（Tech Spec & Eval Design）：校准台双升级（Item #358）

- **项目主仓**：`ciqtek-zhiyu-dsh`（桌面端插件 `@ciqtek/dsh-plugin-recruiting` + 移动端 Flutter `apps/mobile` `1.2.8+15 → 1.2.9+16`）
- **上游依赖仓审计结论**：`recruiting-skills` **需要 0 字节改动**（详见 §2.1 四平台实码审计矩阵）
- **关联输入文档**：
  - Gate 1 已批准 PRD：`docs/01-calibration-live-jobs-zhiyu-feedback-prd.md`
  - Stage 1.5 定稿 UI/UX 规范（`bot:UI设计师-Gemini`）：`docs/01.5-calibration-live-jobs-zhiyu-feedback-ui-spec.md`
  - Stage 1.5 双端高保真原型：`docs/prototype-calibration-upgrade/index.html`
- **当前阶段**：Stage 2 · Gate 2 Tech Spec & Eval Design（纯文档阶段，等待主人审批后进入 Stage 3 实现）
- **日期**：2026-12-17

---

## 1. 总体架构与零侵入保护核验

### 1.1 双模块端到端数据流架构

```mermaid
flowchart TB
  subgraph EXT_PLAT["四平台只读 CLI（recruiting-skills · 0 字节改动 · RECRUITING_DISALLOW_BOT_JOB_WRITE=1）"]
    CLI_B["BOSS: recruit-boss jobs<br/>返回 normalizedStatus/jobStatus"]
    CLI_L["猎聘: recruit-liepin jobs<br/>返回 status/statusCode/ejobAuditCode"]
    CLI_Z["智联: recruit-zhilian jobs --states RELEASED --page 1..N<br/>宿主多页翻页汇总"]
    CLI_5["51job: recruit-51job jobs<br/>已走 publishedJobs(state=published)"]
  end

  subgraph MOD_A["模块 A · 纯净在招同步 + 过往标准库独立副本复用（Host）"]
    FILTER["extractLivePlatformJobs() 两层 Fail-Closed 状态复核<br/>仅放行已发布上线在招岗 · 按 enabledPlatforms 过滤"]
    RECON["JobPromptStore.reconcileLiveJobs()<br/>严格按 (platform, accountId) 隔离标记 active / offline"]
    STORE_JP[("job-prompts.json (v1 · 0600)<br/>items[] + archivedJobs[]")]
    PART["视图分区投影<br/>① activeJobs（在招/活跃）<br/>② historicalStandardLibrary（offline 且有 prompt）<br/>③ 空壳下架岗/孤儿池岗双隐藏（archivedJobs 留存对账）"]
    MATCH["recommendHistoricalStandards()<br/>纯本地确定性 0-Token 相似度 Top 3 (<5ms)<br/>+ 诚实历史知遇通过率 (无样本则 null)"]
    BIND["POST /api/recruiting/job-prompts/bind-from-history<br/>深拷贝独立副本 · 写 boundFrom · autoPush 强制关<br/>防误覆盖二次确认 + revisions 自动快照回滚"]
  end

  subgraph EXT_ZY["知遇平台（zhiyu.ciqtek.com · 服务端 0 字节改动）"]
    ZY_RO["OneID 个人只读技能白名单<br/>screening_get_batch / screening_batch_feedback"]
  end

  subgraph MOD_B["模块 B · 知遇筛选结果双端回流与 HITL 反修 JD 闭环（Host）"]
    DISC["批次发现：ConfigStore pushTransactions + TalentPoolStore<br/>仅扫描 status==='succeeded' && batchId 非空"]
    SYNC_SVC["ZhiyuFeedbackSyncService<br/>单飞去重 + 5 分钟 TTL 静默刷新 + 上限 25 批并发 3<br/>批次内 4 级精准匹配 + 多面试官聚合 (interview>hold>reject>pending)"]
    CACHE_ZY[("zhiyu-screening-cache.json (v1 · 0600)<br/>批次缓存 + 候选人聚合快照 + 401/403/离线优雅降级")]
    ENRICH["内存只读注入（不污染人才库/批次磁盘文件）<br/>GET /batches · /talent-pool · /talent-pool/:uid<br/>GET /zhiyu/results-summary · POST /zhiyu/sync-results"]
    HITL["JobPromptGenerator.calibrateFromFeedback()<br/>带入 source='zhiyu_business_reject' 业务评语<br/>严守 HITL 行级 Diff 预览确认再写入"]
  end

  subgraph CLIENTS["双端消费层"]
    DESK["桌面端 React 插件<br/>RecruitingReviewTab + ReviewWorkbench<br/>+ CalibrationDiffDrawer + JobPromptsModal"]
    BRIDGE["RecruitingMobileBridge (127.0.0.1:0)<br/>只读附带 zhiyuScreening + 新增 POST /recruiting-mobile/zhiyu/sync-results"]
    RELAY["services/relay-gateway (0 字节改动)<br/>/^\\/__dsh_bots\\/recruiting/ 动态转发"]
    MOB["Flutter 移动端 apps/mobile (v1.2.9+16)<br/>Tab 2 校准台卡片/详情卡 + 同机离线快照缓存 + 24×7 知遇直达"]
  end

  CLI_B & CLI_L & CLI_Z & CLI_5 --> FILTER --> RECON --> STORE_JP --> PART
  PART --> MATCH --> BIND --> STORE_JP
  PART --> DESK
  STORE_JP --> DESK

  ZY_RO --> SYNC_SVC
  DISC --> SYNC_SVC --> CACHE_ZY --> ENRICH
  CACHE_ZY -.->|"诚实历史约面率"| MATCH
  ENRICH --> DESK
  ENRICH --> HITL --> DESK
  ENRICH --> BRIDGE --> RELAY --> MOB
```

### 1.2 受保护目录与红线零侵入核验表

| 保护对象 | 改动预算 | 实码核验依据 |
| :--- | :--- | :--- |
| `patches/` | **0 字节 diff** | 全部变更均位于 `@ciqtek/dsh-plugin-recruiting` 与 `apps/mobile`，不触碰 DSH 主壳补丁。 |
| `services/` | **0 字节 diff** | 已逐行核验 `services/relay-gateway/src/protocol.mjs:18`（`RECRUITING_MOBILE_PATH_RE = /^\/__dsh_bots\/recruiting(?:\/|\?|$)/`）与 `services/relay-gateway/src/agent.mjs:520-523`（将 `/__dsh_bots/recruiting/*` 动态重写为 `/recruiting-mobile/*` 转发至本机 `RecruitingMobileBridge`）。新增 `POST /recruiting-mobile/zhiyu/sync-results` 自动穿透公网中继，无需改 `services/` 任何代码。 |
| `ciqtek-italent-agent`（知遇服务端） | **0 字节 diff** | 100% 复用 `packages/dsh-plugin-recruiting/src/host/services/zhiyu-client.ts:114-129` 已冻结的 `ZHIYU_READONLY_SKILL_TOOLS` 白名单（`screening_get_batch`、`screening_batch_feedback`、`screening_query_results`、`screening_list_batches`），走 HR 本人 OneID `sk_screening_*` Token。 |
| `recruiting-skills`（四平台 CLI 仓） | **0 字节 diff** | 详见 §2.1 四平台源码实审：四平台 CLI 均已具备发布态过滤或完整状态字段输出，无需补丁上游 CLI。 |
| 四平台岗位写禁令 | **0 写操作** | `node-cli-runner.ts:52` 强制注入 `RECRUITING_DISALLOW_BOT_JOB_WRITE=1`，`BOT_JOB_WRITE_SUBCOMMANDS` 拦截全部岗位写命令；本升级所有平台调用仅限只读 `jobs`。 |
| Bot 原生工具集（`@zp` / `@xs`） | **0 新增工具（保持 `@xs 58/58`）** | 核验 `packages/dsh-plugin-recruiting/src/host/tools.ts`（33 个 `recruit_*` 工具）与 `dsh-plugin.ts:319`（共 58 个原生工具配额已满）。`recruit_liepin_jobs` 与 `recruit_channel_jobs` 自动继承升级后的 `extractLivePlatformJobs()` 过滤与智联非 `RELEASED` 对账保护，无需增删工具，确保 `@xs 58/58` 零漂移。 |
| 6/6 HR Mac 存量数据兼容 | **100% 向后兼容** | `job-prompts.json` 保持 `version: 1`，新增 `boundFrom` 为可选字段；`talent-pool` 与 `capture-batches` 磁盘格式零破坏性修改；新增 `zhiyu-screening-cache.json` 为独立可重建缓存文件。 |

---

## 2. 模块 A 详细工程方案（纯净在招同步 + 过往标准库复用）

### 2.1 四平台 CLI 实码审计与两层严筛矩阵（含 `recruiting-skills` 结论）

通过对 `recruiting-skills/packages/{boss,liepin,zhilian,51job}` 与 `packages/dsh-plugin-recruiting/src/host/services/node-cli-runner.ts:7480,7762`、`http-api.ts:2072-2137`、`job-prompt-store.ts:381-456` 的逐行审计，发现**当前脏岗位混入的真实根因**在于：
1. `extractLivePlatformJobs()`（`job-prompt-store.ts:381-456`）完全没有检查岗位状态字段，直接放行了 BOSS 返回的所有 `CLOSED` / `UNPUBLISHED` / `REJECTED` 岗位与猎聘返回的 `paused` / `ended` / `draft` / `waiting` / `rejected` 岗位；
2. 智联 `recruit-zhilian jobs` 单次调用固定返回单页 `pageSize: 20`（`complete: false`），而 `http-api.ts:2102` 未显式传 `--states RELEASED` 且只拉了第 1 页——若账号在招岗 >20 个，第 2 页以后的岗位会被 `reconcileLiveJobs()` 误标为 `offline`；
3. `http-api.ts:2066,2150` 的 `ALL_SYNC_PLATFORMS` 未按 `configStore.getEnabledPlatformsSync()` 过滤，Group B 设备（`disabledPlatforms: ['liepin', '51job']`）的同步摘要仍会暴露被隐藏平台名。

#### 跨仓审计结论：`recruiting-skills` 需 **0 字节改动**

| 平台 | 上游 CLI 真实入口与 HTTP 端点 | CLI 返回的状态/分页字段（实码核验） | 宿主第 1 层：CLI 调用参数策略（`node-cli-runner.ts` / `http-api.ts`） | 宿主第 2 层：`extractLivePlatformJobs()` Fail-Closed 判定规则 |
| :--- | :--- | :--- | :--- | :--- |
| **BOSS 直聘** | `packages/boss/scripts/operations.mjs:490` → `adapter.mjs:402` → `api/job-lifecycle.mjs:160` (`GET /wapi/zpjob/job/data/list`, `type=0,5,6,7,8` 全状态全翻页) | 每条已映射为 `{ jobId, title, status, nativeStatusCode, nativeStatusLabel, normalizedStatus }`，其中 `normalizedStatus ∈ { ONLINE, CLOSED, UNPUBLISHED, REJECTED, OFFLINE, REVIEWING, PAUSED, EXPIRED, DELETED, DRAFT, UNKNOWN }`，`jobStatus: 0=ONLINE, 1=CLOSED, 3=UNPUBLISHED` | 保持调用 `channelJobs('boss', { workspaceDir })`（CLI 已自动全翻页并附带权威 `normalizedStatus`） | **允许**：`normalizedStatus === 'ONLINE'`，或（无 `normalizedStatus` 时）`jobStatus === 0` / `status === 0` / `status === '0'` / `nativeStatusCode === '0'` 且审核态非驳回（`jobAuditStatus` 不在 `[2,5,6,7,8,9]`）<br/>**硬排除**：`normalizedStatus` 存在且 `!== 'ONLINE'`；或 `jobStatus ∈ {1,3,4}`；或 `status`/`nativeStatusLabel` 命中 `closed`/`unpublished`/`paused`/`offline`/`draft`/`rejected`/`reviewing`/`expired`/`deleted`/`已关闭`/`待开放`/`审核未通过`/`已下线`/`暂停`/`草稿` |
| **猎聘** | `packages/liepin/scripts/runtime.mjs:308` → `protocol/index.mjs:633` (`POST /api/com.liepin.recruitbff.lpt.jobmanage.list`, `jobListType: '0'`, 自动全翻页) + `protocol/job-status.mjs:19-31` | 每条返回 `{ id, jobId, title, status, active, statusCode, statusVerified }`；其中 `normalizeLiepinJobStatus` 按 `ejobAuditCode===12 → 'rejected'`、`ejobStatusCode: 10=draft, 11=published, 12=paused, 13=ended, 14=waiting` 映射。**注意**：CLI 将 `waiting(14)` 也标为 `active: true`，但 PRD §3.1 明确要求排除 `waiting(14)`！ | 保持调用 `cliRunner.jobs()`（或 `channelJobs('liepin')`），CLI 已自动全翻页 | **允许**：`status === 'published'` 或 `statusCode === '11'` / `ejobStatusCode === '11'`（且 `ejobAuditCode !== '12' && ejobAuditCode !== 12`）<br/>**硬排除**：`ejobAuditCode === '12' / 12`；或 `status ∈ {'draft','paused','ended','waiting','rejected','offline','closed'}`；或 `statusCode`/`ejobStatusCode ∈ {'10','12','13','14'}`；或 `active === false` |
| **智联招聘** | `packages/zhilian/cli/dispatch.mjs:303-351` → `scripts/zhilian.mjs:950-957` (`POST job/list`, `pageSize: 20, pageNo: page, states: ['RELEASED']`) | 默认 `states=['RELEASED']`，但单次仅拉 1 页（`pageSize: 20`, `complete: false`）；列表项位于 `response.data[]`（可能含 `state`/`jobState`/`status`/`publishStatus` 字段如 `RELEASED`、`UNRELEASED`、`WITHDRAWN`、`REVIEWING`、`REJECTED`） | **宿主新增多页翻页**：`node-cli-runner.ts` 新增 `channelJobsAllOnline('zhilian', { workspaceDir, maxPages: 10 })`，循环传 `{ states: 'RELEASED', page: 1..maxPages }`，当某页返回 `< 20` 条或 0 新增 `jobId` 时终止合并。若第 `maxPages` 页仍满 20 条，标记 `truncated: true` 并**禁止对未完整列表触发误下架**（仅标记已见为 active，保护第 201+ 岗不被误标 offline）！ | **允许**：显式状态字段为 `RELEASED` / `PUBLISHED` / `ONLINE` / `在招` / `发布中`；或响应来自 `request.states = ['RELEASED']` 且条目无明确非在招状态字段<br/>**硬排除**：任何字段命中 `UNRELEASED`、`WITHDRAWN`、`REVIEWING`、`REJECTED`、`PAUSED`、`OFFLINE`、`CLOSED`、`DRAFT`、`已下线`、`已暂停`、`未发布`、`已撤回`、`审核中`、`审核未通过` |
| **前程无忧（51job）** | `packages/51job/scripts/runtime.mjs:121-136,202` → `protocol/job-lifecycle.mjs:81-96` (`client.jobList({ state: 'published', all: true, page: 1 })` 仅调 `get_published_list`) | 已全翻页且硬校验 `sourceCollection === 'published'`，每条带 `{ id, jobId, title, sourceCollection: 'published', status: 'published', active: true, rawCodes: { audit } }` | 保持调用 `channelJobs('51job', { workspaceDir })`（CLI 内部 `publishedJobs()` 已全翻页且只查 `published`） | **允许**：`sourceCollection === 'published'` 或 `status === 'published'`（且 `active !== false` 且 `rawCodes?.audit !== 2 && rawCodes?.audit !== '2'`）<br/>**硬排除**：`sourceCollection` 存在且 `!== 'published'`（如 `unpublished`、`offline`）；或 `status` 命中 `unpublished`/`offline`/`closed`/`ended`/`paused`/`draft`/`rejected`；或 `active === false` |

#### Legacy Fixture 安全兜底与 Bot 工具对账保护
1. **向后兼容老单测 Fixture（Fail-Closed 对明确非在招态，宽容对纯精简 Fixture）**：
   - 在 `extractLivePlatformJobs(platform, payload)` 内部抽取纯函数 `isLiveOnlinePlatformJob(platform, obj): boolean`。
   - 收集 `obj`（及其嵌套 `job` / `position` / `jobInfo` / `raw`）中的所有显式状态字段：`normalizedStatus`、`sourceCollection`、`status`、`state`、`jobState`、`jobStatus`、`statusCode`、`ejobStatusCode`、`ejobAuditCode`、`nativeStatusCode`、`nativeStatusLabel`、`active`、`rawCodes.audit`。
   - **只要存在任意一个明确状态字段**：必须严格满足上表该平台的「允许」条件，否则硬排除（Fail-Closed，绝不漏放任何非在招态）。
   - **仅当条目完全不含任何状态字段**（例如历史单测 `{ ejobId: '1', ejobTitle: '光学工程师' }` 或 Zhilian `RELEASED` 过滤后的精简行）：按在招处理放行，同时检查 payload 顶层 `request.states`——若顶层明确请求了非 `RELEASED` 状态（如 `request.states: ['WITHDRAWN']`），则整批硬排除返回 `[]`！
2. **`tools.ts` 中 `recruit_channel_jobs` 对账安全阀**：
   - 当 Bot 调用 `recruit_channel_jobs({ platform: 'zhilian', states: 'WITHDRAWN' })`（非纯 `RELEASED`）或 `page > 1` 时，**跳过 `jobPromptStore.reconcileLiveJobs()`**，防止单页或非在招查询误标其他在招岗为 `offline`。
3. **Group B `disabledPlatforms` 合规**：
   - `http-api.ts` 中 `runLiveJobsSync('all')` 将 `targetPlatforms` 从硬编码 `['liepin', 'boss', 'zhilian', '51job']` 改为 `configStore.getEnabledPlatformsSync()`，彻底避免被隐藏平台出现在 `syncResults` 或 `liveSyncSummary` 中。

---

### 2.2 TypeScript 与 Zod Schema 扩展（100% 向后兼容 `job-prompts.json` v1）

所有新增字段均声明为可选（`.optional()` / `.nullable().optional()`），确保 6/6 HR Mac 存量 `job-prompts.json` 零迁移、零解析失败。

#### 新增共享类型（`packages/dsh-plugin-recruiting/src/shared/types.ts`）

```ts
export interface JobPromptBoundFrom {
  jobKey: string
  jobTitle: string
  platform: JobPromptPlatform
  accountId?: string | null
  version: number
  boundAt: string
}

export interface HistoricalStandardZhiyuStats {
  pushedCount: number
  interviewCount: number
  rejectCount: number
  holdCount: number
  pendingCount: number
  /** Integer 0..100 computed as Math.round(interviewCount / pushedCount * 100); null only if pushedCount === 0 */
  interviewRate: number
}

export interface HistoricalStandardEntry {
  jobKey: string
  platform: JobPromptPlatform
  jobId: string | null
  jobTitle: string
  prompt: string
  platformKeywords?: PlatformKeywordsMap
  calibrationStatus: JobCalibrationStatus
  version: number
  updatedAt: string
  lastSeenOnlineAt: string | null
  accountId?: string | null
  accountLabel?: string | null
  accountName?: string | null
  /** Strictly null when no real Zhiyu pushed records exist for this historical job — NEVER fabricated! */
  zhiyuStats: HistoricalStandardZhiyuStats | null
}

export interface HistoricalStandardRecommendation {
  entry: HistoricalStandardEntry
  /** Deterministic 0..100 integer similarity score (0 Token, local algorithm) */
  similarity: number
  matchedTokens: string[]
  reason: string
}

export interface BindFromHistoryInput {
  sourceJobKey: string
  /** Optional explicit target jobKey; if omitted, server computes deterministic scoped key from target fields */
  targetJobKey?: string | null
  targetPlatform: JobPromptPlatform
  targetJobId?: string | null
  targetJobTitle: string
  targetAccountId?: string | null
  targetAccountLabel?: string | null
  targetAccountName?: string | null
  /** Must be true when target already has non-empty prompt; otherwise server returns 409 preview */
  confirmOverwrite?: boolean
}

export interface BindFromHistoryOverwritePreview {
  requiresOverwriteConfirm: true
  targetJobKey: string
  existingVersion: number
  existingUpdatedAt: string
  existingPromptPreview: string
  sourceJobKey: string
  sourceJobTitle: string
  sourcePlatform: JobPromptPlatform
  sourceVersion: number
}

export interface BindFromHistoryResult {
  item: JobPromptRecord
  overwroteExisting: boolean
  previousRevisionVersion: number | null
  boundFrom: JobPromptBoundFrom
}
```

#### 既有类型增量字段
- `JobPromptRecord` 新增：`boundFrom?: JobPromptBoundFrom | null`
- `AvailableJobOption` 新增：`boundFrom?: JobPromptBoundFrom | null`
- `JobPromptListResponse` 新增：
  - `historicalStandards?: HistoricalStandardEntry[]`（已过滤为 `jobStatus === 'offline' && prompt.trim().length > 0` 并按 `disabledPlatforms` 过滤、按 `updatedAt` 倒序）
  - `activeJobCount?: number`
  - `historicalStandardCount?: number`

#### Zod Schemas（`packages/dsh-plugin-recruiting/src/shared/schemas.ts`）
- `jobPromptBoundFromSchema`：`z.object({ jobKey, jobTitle, platform: jobPromptPlatformSchema, accountId: z.string().max(40).nullable().optional(), version: z.number().int().min(1), boundAt: z.string().min(1) })`
- `jobPromptRecordSchema` 增加 `boundFrom: jobPromptBoundFromSchema.nullable().optional()`
- `bindFromHistoryInputSchema`：严格校验 `sourceJobKey`（防路径穿越）、`targetPlatform`、`targetJobTitle`（1..200 字）、`confirmOverwrite: z.boolean().optional().default(false)`。

---

### 2.3 「在招岗位」vs「过往标准库」严格分区契约

| 数据来源与状态 | 是否进入「在招岗位」分区 | 是否进入「过往标准库」分区 | 底层 `job-prompts.json` 留存 |
| :--- | :---: | :---: | :--- |
| 实时同步在线的岗位（`jobStatus === 'active'`），无论是否已配置 `prompt` | **是**（有标准显 `vN`，未配置显 `待配置` + Top 3 推荐） | 否 | `archivedJobs[]`（`active`）+ 若已保存则在 `items[]` |
| 本地手动新建且未归属具体平台的通用主画像（`platform === 'all'` 且 `prompt.trim().length > 0` 且 `jobStatus !== 'offline'`） | **是**（兼容既有单账号通用主画像与手动建岗流程） | 否 | `items[]` |
| 尚未执行首次同步的存量已保存单平台岗位（`source === 'saved'` 且 `jobStatus === 'unknown'` 且 `prompt.trim().length > 0`） | **是**（首次升级尚未点同步前平滑可见，同步后立即按真实在线态自动分流至「在招」或「过往标准库」） | 否 | `items[]` |
| 已下架且配置过有效条件的岗位（`jobStatus === 'offline'` 且 `prompt.trim().length > 0`） | **否**（自动移出在招视野） | **是**（永久沉淀，保留主 JD、四平台检索词、版本历史与诚实历史知遇通过率） | `items[]`（`jobStatus: 'offline'`）+ `archivedJobs[]` |
| 从未配置过条件的已下架空壳岗（`jobStatus === 'offline'` 且 `!hasPrompt`） | **否**（静默隐藏） | **否**（静默隐藏） | 仅保留在 `archivedJobs[]`（供主界面下架岗候选人折叠归类与对账使用） |
| 仅来自历史人才库的无主孤儿岗（`source === 'talent_pool'` 且 `!hasPrompt` 且未在实时在招清单中） | **否**（彻底净化视野） | **否** | 候选人仍 100% 保留于 `talent-pool` / `capture-batches`，在主界面收进「已下架岗位历史」折叠区 |

> **关键实现点**：
> - `JobPromptStore.listAvailableJobs()` 新增可选参数 `includeUnconfiguredOffline?: boolean`（默认 `false` 用于校准台抽屉净化，传 `true` 时保留给内部对账或老调用方兼容），并新增独立方法 `listHistoricalStandards(options?: { platform?, accountId?, disabledPlatforms?, zhiyuStatsByJob? }): Promise<HistoricalStandardEntry[]>`。
> - `calibration-utils.ts` 的 `aggregateUnifiedJobs()` 同步保留 `jobStatus` 分区判定，输出 `activeUnifiedJobs` 与 `historicalStandards` 两组清晰数据，同时确保 `disabledPlatforms` 在**在招岗位筛选条、过往标准库列表、Top 3 推荐来源、主界面下拉与筛选条**全链路严格过滤。

---

### 2.4 纯本地确定性岗位名称相似度推荐算法（0 Token，`<5ms`）

新建共享纯函数模块 `packages/dsh-plugin-recruiting/src/shared/historical-standard-match.ts`（Host 与 Desktop Client 共享，零外部依赖、零 LLM Token）：

1. **标题规范化 `normalizeRoleCore(rawTitle: string)`**：
   - Unicode NFKC 规范化 + `toLowerCase()`；
   - 去除成对括号附加说明：`（...）`、`(...)`、`【...】`、`[...]`（例如 `（合肥/急聘）`、`【2026校招】`）；
   - 去除薪资段：`\d+(?:\.\d+)?\s*[-~至]\s*\d+(?:\.\d+)?\s*[kKwW万千]?(?:\s*[·*xX]\s*\d+薪?)?`；
   - 去除招聘类型/渠道噪词：`急聘|急招|高薪|社招|校招|校园招聘|应届生?|实习生?|全职|兼职|202\d届|双休|五险一金`；
   - 去除高频城市前缀/后缀词：`合肥|上海|北京|深圳|杭州|南京|苏州|成都|武汉|西安|广州|无锡|宁波|青岛|重庆|天津|高新区|经开区`；
   - 提取并剥离职级修饰词（保存为独立 `seniorityTier`）：`资深|高级|中级|初级|专家|首席|总监|主管|经理|负责人|senior|sr\.?|junior|jr\.?|lead|principal|staff|p[5-9]|t[5-9]|l[3-8]|(?:i{1,3})$`；
   - 剥离尾部泛化后缀（保留副本用于完整词比对，同时生成去尾干词）：`工程师|研发工程师|开发工程师|专员|岗位|岗|engineer|developer`。
2. **多粒度切词 `tokenizeRoleCore(core: string)`**：
   - 提取全部连续英文/数字技术词（含 `c++`、`c#`、`.net`、`fpga`、`stm32`、`linux`、`sem`、`epr`、`rf`、`pcb`、`qt`、`ros` 等，正则 `/[a-z0-9]+(?:[+#.][a-z0-9]*)*/g`）；
   - 对每段连续中文子串生成 **字符二元组（Bigram）**（长度为 1 时保留单字），例如 `嵌入式软件` → `['嵌入', '入式', '式软', '软件']`。
3. **确定性打分公式（0..100 整数）**：
   - 设目标岗位去噪主干为 $C_t$、词集为 $T_t$；过往标准去噪主干为 $C_h$、词集为 $T_h$：
   - **Dice 词集相似度**：$S_{\text{dice}} = \frac{2 |T_t \cap T_h|}{|T_t| + |T_h|}$（空集为 0）；
   - **主干包含度**：若 $C_t === C_h$（非空）则 $S_{\text{core}} = 1.0$；若一方完整包含另一方（长度 $\ge 2$）则 $S_{\text{core}} = \frac{\min(|C_t|, |C_h|)}{\max(|C_t|, |C_h|)}$；否则 $0$；
   - **检索词命中加分**（跨平台标题表述略有差异时极有效，如「电镜应用」vs「扫描电镜技术支持」）：检查过往标准 `platformKeywords` 扁平词集合中命中目标原始标题的词数 $k$，$B_{\text{kw}} = \min(0.10, k \times 0.05)$；
   - **综合分**：
     $$\text{score} = \text{clamp}_{0..100}\left(\text{round}\left((0.65 \cdot S_{\text{dice}} + 0.30 \cdot S_{\text{core}} + B_{\text{kw}}) \times 100\right)\right)$$
     当 $C_t === C_h$ 且职级一致时直接保证 $\ge 92$；$C_t === C_h$ 仅职级不同（如「高级嵌入式软件工程师」vs「嵌入式软件工程师」）落在 `86~92`；核心专业词高度重叠（如「光学系统研发工程师」vs「光学工程师」）落在 `72~88`。
   - **门槛与 Top 3 排序**：仅推荐 `similarity >= 35` 的条目（按 `disabledPlatforms` 预先过滤），按以下严格确定性优先级取 Top 3：
     1. `similarity` 降序；
     2. `calibrationStatus === 'calibrated'` 优先于 `calibrating` / `draft`；
     3. 若均存在真实知遇数据（`zhiyuStats !== null && zhiyuStats.pushedCount > 0`），按 `zhiyuStats.interviewRate` 降序（无数据时不虚构、视为平级，仅次于有真实正向样本者）；
     4. `updatedAt` 时间降序；
     5. `jobKey` 字典序升序。

---

### 2.5 `POST /api/recruiting/job-prompts/bind-from-history` 服务端契约

- **路由**：`POST /api/recruiting/job-prompts/bind-from-history`（位于 `packages/dsh-plugin-recruiting/src/host/http-api.ts`，由 `JobPromptStore.bindFromHistory()` 在串行 `writeQueue` 内原子执行）。
- **核心不变量（全部在服务端硬强制，不信任前端）**：
  1. **源条目校验**：按 `sourceJobKey` 查找源 `JobPromptRecord`，必须存在且 `prompt.trim().length > 0`；否则返回 `404 HISTORICAL_STANDARD_NOT_FOUND`。源条目在本次调用后**0 字节被修改**。
  2. **目标键与多账号隔离**：优先使用合法 `targetJobKey`，否则调用 `buildJobPromptKey(targetPlatform, targetJobId, targetJobTitle, targetAccountId)`。严格隔离 `(targetPlatform, targetAccountId)`，绝不触碰同平台其他账号槽位。
  3. **防误覆盖双确认**：若目标记录已存在且 `existing.prompt.trim().length > 0` 且 `confirmOverwrite !== true`，**不落盘**，返回 HTTP `409`：
     ```json
     {
       "ok": false,
       "error": {
         "code": "TARGET_PROMPT_EXISTS_CONFIRM_REQUIRED",
         "message": "目标在招岗位已有筛选条件（v2），确认覆盖前请核对预览；覆盖时将自动保存当前版本至历史快照。",
         "details": { "requiresOverwriteConfirm": true, "existingVersion": 2, "..." : "..." }
       }
     }
     ```
  4. **深拷贝独立副本 + 跨平台兼容**：
     - `copiedPrompt = source.prompt`（纯值拷贝）；
     - `copiedKeywords = source.platformKeywords ? structuredClone(source.platformKeywords) : undefined`（经 `normalizePlatformKeywords` 清洗，BOSS 过往标准中的 4 平台检索词完整复制到智联/猎聘/51job 新岗，修改新岗检索词与主 JD 均不影响原件）。
  5. **防误覆盖前必留 `revisions` 快照**：
     - 若目标已有旧内容且 `existing.revisions` 中尚未收录当前生效版本，先将旧版压入 `revisions`；随后将新绑定内容以 `nextVersion = prevVersion + 1`、`summary = "从过往标准库复用：《" + source.jobTitle + "》(v" + (source.version ?? 1) + ")"` 压入 `revisions` 顶部，保证 HR 随时可调用既有 `POST /api/recruiting/job-prompts/:jobKey/rollback` 一键回滚至覆盖前版本。
  6. **自动推送硬安全阀**：
     - 绑定后目标岗位 `calibrationStatus` 强制置为 `'calibrating'`（绝不直接继承 `'calibrated'`）；
     - 若目标原本无 `autoPushConfig`，置为 `null`（**绝不复制源标准的 `autoPushConfig`**）；
     - 若目标原本有 `autoPushConfig`，强制覆盖为 `{ ...existing.autoPushConfig, enabled: false, enabledAt: null, updatedAt: nowIso }`（保留原已选面试官名单供 HR 后续再开，但严禁自动开启推知遇）。
  7. **溯源字段**：写入 `boundFrom: { jobKey: source.jobKey, jobTitle: source.jobTitle, platform: source.platform, accountId: source.accountId ?? null, version: source.version ?? 1, boundAt: nowIso }`。

---

### 2.6 桌面端主工作台：在招聚焦 + 下架岗历史折叠 + 全文搜索穿透

- **岗位在线态映射**：`RecruitingReviewTab` 将 `jobPromptItems` + `availableJobs`（以及来自 `GET /api/recruiting/job-prompts` 的 `archivedJobs` 离线态摘要）计算为 `jobLifecycleMap`（支持按 `jobKey` 精确命中，降级按 `${platform}:${normTitle}` 或 `normTitle` 命中）：
  - 若某岗位在任意启用平台仍为 `active` → 归入 **在招岗位**；
  - 若某岗位所有对应平台均已标记 `offline`（且不在当前任何启用平台在招列表中）→ 归入 **已下架岗位历史**；
  - 若尚未执行过平台同步（均为 `unknown`）→ 默认视作活跃显示，防止新装/未同步机器列表变空。
- **顶栏岗位筛选下拉（`ReviewWorkbench.tsx`）**：
  - 默认选项：`全部在招岗位（聚焦）`；
  - 分组 1：`<optgroup label="当前在招岗位 (N)">`（附候选人数）；
  - 分组 2：`<optgroup label="已下架岗位历史 (M)">`（条目带 `[已下架]` 前缀与候选人数）。
- **左侧候选人列表底部折叠分组**：
  - 默认（`includeArchivedJobs === false` 且 `searchQuery.trim() === ''` 且未主动在下拉框选中某个已下架岗位）：主列表仅展示在招岗位候选人；若存在已下架岗位的历史候选人，在列表底部渲染折叠条 **`已下架岗位历史（X 岗 · Y 人）▸`**（点击原地展开，且顶栏提供轻开关 `含已下架`）。
  - **全文搜索自动穿透**：当 `searchQuery.trim().length > 0` 时，自动穿透检索在招 + 已下架全部候选人（含既有 `fullTextMatchedUids` 原文深搜）；命中下架岗候选人时在行内渲染轻量灰标 `已下架岗位`，点击即可正常阅览完整简历、原件 PDF 与知遇推送/筛选记录，**零数据丢失**。

---

## 3. 模块 B 详细工程方案（知遇筛选结果双端回流与反修 JD 闭环）

### 3.1 `ZhiyuFeedbackSyncService` 持久化缓存与同步引擎

新建宿主服务 `packages/dsh-plugin-recruiting/src/host/services/zhiyu-feedback-sync-service.ts`，并在 `packages/dsh-plugin-recruiting/src/host/index.ts` 装配后同时注入 `createRecruitingHttpRouter` 与 `RecruitingMobileBridge`。

#### 3.1.1 持久化文件与数据结构（`<workbenchDir>/zhiyu-screening-cache.json`，`chmod 0o600`）

```ts
export type ZhiyuScreeningStatus = 'interview' | 'hold' | 'reject' | 'pending'

export interface ZhiyuReviewerFeedbackItem {
  reviewId?: string | null
  reviewerId?: string | null
  reviewerName: string
  status: ZhiyuScreeningStatus
  role?: string | null
  /** PII-sanitized (phone/email redacted), clipped to 500 chars */
  note: string | null
  updatedAt: string | null
}

export interface CandidateZhiyuScreeningSnapshot {
  batchId: string
  batchTitle?: string | null
  batchUrl: string | null
  aggregatedStatus: ZhiyuScreeningStatus
  reviewerCount: number
  primaryReviewerName: string | null
  primaryNote: string | null
  latestUpdatedAt: string | null
  reviewers: ZhiyuReviewerFeedbackItem[]
  syncedAt: string
  matchMethod: 'uid_exact' | 'material_id' | 'batch_unique_name' | 'singleton_batch'
}

export interface ZhiyuSyncDegradedError {
  code: 'ZHIYU_AUTH_REQUIRED' | 'ZHIYU_PERMISSION_DENIED' | 'ZHIYU_NETWORK_ERROR' | 'ZHIYU_SYNC_FAILED'
  status: number | null
  message: string
  remediation: string
  at: string
}

export interface JobZhiyuConversionSummary {
  jobTitle: string
  normJobTitle: string
  pushedCount: number
  interviewCount: number
  rejectCount: number
  holdCount: number
  pendingCount: number
  /** Integer 0..100 when pushedCount > 0, else null */
  interviewRate: number | null
  topRejectReasons: Array<{ reason: string; count: number }>
  rejectFeedbackSamples: Array<{
    uid: string
    platform: PlatformId
    name: string
    currentTitle?: string
    company?: string
    experienceYears?: string
    aiDecision: CandidateDecision
    reviewerName: string
    note: string
    batchId: string
    updatedAt: string | null
    summarySnippet?: string
  }>
}
```

- 落盘策略：严格使用与 `job-prompt-store.ts:515-537` 相同的 `ensureDir0700` + `atomicWriteJson0600`（`open(tmp, 'wx', 0o600) → writeFile → sync → close → rename → chmod 0o600`），且写入经 `writeQueue` 串行化。
- 文件内绝不保存 OneID Token、Cookie、手机号明文或邮箱明文（所有 `note` 落盘前必过 `sanitizePii()`）。

#### 3.1.2 已推批次发现与有界刷新策略

1. **双源批次发现（零遗漏）**：
   - **源 1**：`configStore.listPushTransactions()` 中所有 `status === 'succeeded' && batchId?.trim()` 的事务（提供精准 `candidateUids[]`、`materialIds: Record<uid, materialId>`、`platform`、`sourceJobTitle`、`recommendedJobTitle`、`updatedAt`）。
   - **源 2**：`talentPoolStore.listTalentPool({ foregroundOnly: false })` 中 `latestPushState?.status === 'succeeded' && latestPushState.batchId?.trim()` 的条目（兜底历史或手工对账导入的批次）。
   - 按 `batchId` 聚合成 `DiscoveredPushedBatch[]`（每个批次关联本地候选人集合 + 最新推送时间 + 关联岗位名）。
2. **有界拉取优先级与保护上限**：
   - 默认单次全局刷新上限 `MAX_BATCHES_PER_SYNC = 25`（参数可配 `1..50`），并发数 `MAX_CONCURRENCY = 3`：
     - **P0 优先**：调用方显式传入的 `batchIds[]`（支持对任意超过 30 天的历史旧批次按需点刷）；
     - **P1 优先**：匹配当前聚焦 `jobTitle` 的全部已推批次；
     - **P2 优先**：最近 30 天内推送或上次同步仍含 `pending`/`hold` 未终结态的批次（按 `updatedAt` 倒序补齐至上限）。
   - 已被历史同步确认「批次内全部面试官均已有终态（`interview`/`reject`）且超过 14 天未变」的陈旧批次在非强制刷新时可降低优先级，手动 `force: true` 或指定 `batchIds` 时全量重拉。
3. **单飞并发锁 + 5 分钟 TTL 节流**：
   - 维护 `inFlightSync: Promise<ZhiyuSyncResult> | null`：同一时间桌面自动刷新、手动点击、移动端刷新若同时到达，复用同一次在途请求（`force: true` 若遇到非 force 在途请求可排队紧接执行）。
   - `DEFAULT_SYNC_TTL_MS = 5 * 60_000`（5 分钟）：当 `force !== true` 且 `batchIds` 为空且 `now() - lastSyncSuccessAt < 5min` 时，直接返回 `skippedByTtl: true` 与最新缓存摘要（**0 网络请求**）。

#### 3.1.3 批次内 4 级精准候选人匹配与多面试官聚合算法

核验 `zhiyu-client.ts:1201-1209` 与 `zhiyu-query-service.ts:347-379`：
- 推送时客户端发送 `{ uid, name, materialId, context: { key, title } }`；
- `screening_get_batch({ batchId })` 返回 `{ batch, candidates: [{ id, uid?, externalUid?, sourceUid?, materialId?, material?: { id }, name, reviews: [{ id, reviewerId?, reviewerName, status, note, context?: { key, title }, updatedAt }] }] }`；
- `screening_batch_feedback({ batchId })` 返回 `{ hasFeedback, feedback, guidance }`（辅助补充批次级反馈，失败 `.catch()` 降级不影响主明细）。

**严格批次内匹配（绝不跨批次按姓名盲配，严防同名误挂）**：
仅在当前 `batchId` 关联的本地候选人集合 `localBatchCandidates` 与远端 `remoteCandidates` 之间执行 4 级匹配（已匹配者立即从双方候选池移除）：
1. **Tier 1 — 精确 UID / Alias 匹配 (`uid_exact`)**：远端 `uid` / `externalUid` / `sourceUid` / `candidateUid` 命中本地候选人的 `aliasSet`（`uid`, `candidateRef`, `candidateId`, `resumeId`, `encodeUsercId`, 以及去掉 `${platform}:` 前缀的 `bareUid`）。
2. **Tier 2 — 精确原件 `materialId` 匹配 (`material_id`)**：远端 `materialId` / `material?.id` 命中该批次 `PushTransaction.materialIds[localUid]`。
3. **Tier 3 — 批次内唯一规范化姓名 + 岗位上下文匹配 (`batch_unique_name`)**：
   - 规范化姓名（去空白、小写）；若仅命中 1 个本地候选人且远端仅 1 人同名 → 直接匹配；
   - 若同批次存在 2 位同名候选人，进一步比对远端 `reviews[].context.title` 与本地 `recommendedJobTitle ?? jobTitle`；若仍无法唯一消歧，**宁缺毋滥，拒绝误挂**并记录结构化告警计数 `ambiguousSkippedCount`。
4. **Tier 4 — 单人批次兜底 (`singleton_batch`)**：若本批次本地仅推送 1 人且远端仅 1 人，且双方姓名前 1 字一致（覆盖极少数姓名脱敏如「张先生」vs「张三」），予以匹配。

**多面试官聚合规则（1:1 对齐 PRD §3.4 & Gemini UI Spec §2.1）**：
- 状态规范化映射：`interview | pass | approved | 约面 → 'interview'`；`hold | maybe | 待定 → 'hold'`；`reject | rejected | eliminated | 不合适 → 'reject'`；其余 / 空值 → `'pending'`。
- 优先级权重：`interview = 4 > hold = 3 > reject = 2 > pending = 1`。
- 同一候选人同一面试官（按 `reviewerId || reviewerName` 去重）仅保留 `updatedAt` 最新一条。
- `reviewers[]` 按 `(priority DESC, updatedAt DESC, reviewerName ASC)` 排序。
- `aggregatedStatus = reviewers[0]?.status ?? 'pending'`；`primaryReviewerName = reviewers[0]?.reviewerName ?? null`；`primaryNote` 取首个同最高优先级且非空 `note`（若最高优先级无评语，则取列表中首个非空 `note`，仍无则为 `null`）。

#### 3.1.4 优雅降级与错误隔离
- **401（`ZHIYU_AUTH_REQUIRED` / Token 过期）**：立即中止本轮剩余批次请求，**保留现有磁盘与内存缓存零清空**，写入 `degradedError = { code: 'ZHIYU_AUTH_REQUIRED', status: 401, message: '知遇登录态已过期或尚未授权', remediation: '请前往左侧「知遇」页完成一次扫码授权后，再点击刷新最新筛选结果。' }`，HTTP 接口仍返回 `200 { ok: true, data: { synced: false, degraded: true, degradedError, ...cachedSummary } }`。
- **403（单批次无权限）**：单批次捕获后计入 `forbiddenBatchIds[]`，**继续拉取其余有权限批次**；仅当所有尝试批次均 403 时置顶 `degradedError.code = 'ZHIYU_PERMISSION_DENIED'`，照常展示已有缓存。
- **断网 / 超时 / 5xx**：保留完整缓存并记录 `ZHIYU_NETWORK_ERROR`，前端与移动端零崩溃、零阻塞校准动作。

---

### 3.2 新增与增强 HTTP 路由契约（`packages/dsh-plugin-recruiting/src/host/http-api.ts`）

| 路由 | 方法 | 请求参数 | 响应结构 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| `/api/recruiting/job-prompts` | `GET` | 既有 `platform`, `accountId`, `jobId`, `jobTitle`, `syncLive` + 新增可选 `includeUnconfiguredOffline` | 既有 `JobPromptListResponse` + 新增 `historicalStandards[]`, `activeJobCount`, `historicalStandardCount` | 向后兼容老前端；`historicalStandards` 自动挂载来自 `ZhiyuFeedbackSyncService` 的诚实 `zhiyuStats`（无数据时为 `null`） |
| `/api/recruiting/job-prompts/sync-jobs` | `POST` | `{ platform?, accountId? }` | 同上 | 执行两层严筛在招同步 + 智联多页 `RELEASED` 汇总 + 严格 `(platform, accountId)` 隔离对账 + 返回最新 `historicalStandards` |
| `/api/recruiting/job-prompts/bind-from-history` | `POST` | `BindFromHistoryInput` | `200 BindFromHistoryResult` 或 `409 TARGET_PROMPT_EXISTS_CONFIRM_REQUIRED` | 深拷贝独立副本 + `boundFrom` 溯源 + `autoPushConfig.enabled = false` + 覆盖前强制 `revisions` 快照 |
| `/api/recruiting/zhiyu/sync-results` | `POST` | `{ force?: boolean, jobTitle?: string, batchIds?: string[], maxBatches?: number }` | `{ synced, skippedByTtl, degraded, degradedError, lastSyncAt, fetchedBatches, updatedCandidates, totalTrackedBatches, summariesByJob }` | `force: false` 走 5 分钟 TTL 静默节流；401/403/断网返回缓存 + `degradedError` 绝不崩 |
| `/api/recruiting/zhiyu/results-summary` | `GET` | `?jobTitle=&platform=&accountId=` | `{ lastSyncAt, degradedError, totals: { pushed, interview, reject, hold, pending, interviewRate }, jobs: JobZhiyuConversionSummary[] }` | 纯读本地缓存（0 网络耗时 `<5ms`） |
| `/api/recruiting/batches` & `/api/recruiting/talent-pool` & `/api/recruiting/talent-pool/:uid` | `GET` | 新增可选筛选 `?zhiyuStatus=all\|interview\|reject\|hold\|pending` | 每位候选人附带只读 `zhiyuScreening?: CandidateZhiyuScreeningSnapshot \| null` | 内存态注入，零改写磁盘上的批次/人才库文件 |

---

### 3.3 业务拒因提取与 HITL 反修 JD 闭环

1. **高频业务拒因本地提炼（0 Token）**：
   - 在 `ZhiyuFeedbackSyncService.buildJobConversionSummary()` 中收集该岗位所有 `aggregatedStatus === 'reject'` 候选人的非空业务评语；
   - 按中英文句号/分号/逗号/换行切分短语（过滤 `<3` 字无意义词如「不合适」「pass」），规范化去重并统计出现频次，输出 Top 3 `topRejectReasons`（如 `缺量产驱动经验 ×2`）展示于桌面岗位级准度条。
2. **1-Click「将业务不合适反馈带入优化画像」→ HITL Diff 闭环**：
   - 扩展 `CalibrationFeedbackItem`（`shared/types.ts` & `shared/schemas.ts`）：
     ```ts
     source?: 'hr_calibration' | 'zhiyu_business_reject'
     reviewerName?: string
     zhiyuBatchId?: string
     ```
   - 桌面点击「将业务不合适反馈带入优化画像 (K)」后：
     - 收集当前岗位所有 `zhiyuScreening?.aggregatedStatus === 'reject'` 的候选人，构造 `CalibrationFeedbackItem[]`（`humanVerdict: 'false_positive'`, `source: 'zhiyu_business_reject'`, `reviewerName`, `zhiyuBatchId`, `calibrationNote: primaryNote || '知遇业务筛选标记不合适'`），与既有 HR 人工纠偏样本合并去重（业务拒因优先排序在前，总上限 20 条）；
     - 直接打开 `CalibrationDiffDrawer(initialTab="diff", initialFeedbackOverride=mergedFeedback)`，在 AI Diff Tab 清晰展示每条样本来源微标 `[知遇业务筛选·<面试官姓名>]` + 评语原话；
     - 仅当 HR 主动点击「生成修订 Diff」时才调用 `POST /api/recruiting/job-prompts/calibrate`（`JobPromptGenerator.calibrateFromFeedback()` 显式标识业务面试官拒因权重）；
     - 生成行级 `+ / -` Diff 后，**必须由 HR 审阅并手动点击「确认应用」才调用 `PUT /api/recruiting/job-prompts/:jobKey` 保存新版本**，旧版自动留在 `revisions` 可随时一键回滚。

---

### 3.4 桌面端 UI 组件改动清单（100% 对齐 Gemini Stage 1.5 Spec）

| 文件 | 精准改动范围 | 约束对齐 |
| :--- | :--- | :--- |
| `src/client/types.ts` | 扩充 `RecruitingApiClient`：`bindJobPromptFromHistory()`, `syncZhiyuResults()`, `getZhiyuResultsSummary()`，并在 `createFetchRecruitingApiClient()` 实现 | 全部可选方法签名向后兼容单测 mock |
| `src/client/lib/calibration-utils.ts` | ① `aggregateUnifiedJobs()` 区分在招/过往标准库 + 透传 `boundFrom`；② 新增 `extractZhiyuRejectFeedbackItems()` 与 `computeJobZhiyuMetrics()`；③ 接入共享 `recommendHistoricalStandards()` | 纯函数，100% 单测覆盖 |
| `src/client/styles/tokens.css` & `src/client/styles/recruiting.css` | 新增 4 态知遇语义 CSS 变量（`--zy-int-*`, `--zy-rej-*`, `--zy-hold-*`, `--zy-pend-*`）与过往库溯源标签、紧凑准度条（~38px）、紧凑对照卡（~82px）样式 | 严格适配 `dark-warm` / `dark-tinted` / `light` 三主题，1:1 对齐 Gemini Spec §2.1 色值 |
| `src/client/components/ZhiyuCompareCard.tsx`（新建） | 简历纸页正上方紧凑「AI 初筛 vs 知遇业务筛选」双栏对照卡（~82px，左 38% AI 初筛 + 右 62% 知遇主结论/面试官/时间/评语 + `知遇批次 ↗` + 多面试官 `N 位面试官 · 展开明细 ▾`） | 仅在 `pushState.status === 'succeeded'` 时渲染，保障 `>=80%` 简历主体阅读空间 |
| `src/client/components/ZhiyuAccuracyStrip.tsx`（新建） | 紧凑 ~38px 岗位级知遇转化条：已推 / 约面及约面率 / 不合适 / 待定 / 待筛 + 高频拒因微胶囊 + 同步时间 + 手动 `同步知遇结果` + 401/403/离线琥珀降级横幅 + `将业务不合适反馈带入优化画像 (K)` | 零推知遇且无降级错时自动收敛隐藏，绝不堆叠冗余空白 |
| `src/client/components/CalibrationDiffDrawer.tsx` | ① 左侧 280px 顶栏新增双段胶囊 `在招岗位 [N] \| 过往标准库 [M]`（保留既有 4 平台条 + `disabledPlatforms` 隐藏 + 多账号二次筛选条）；② 选中未配置在招岗时，右侧编辑器上方自动展开克制的 Top 3 过往标准推荐卡（含相似度%、原平台、版本号、诚实知遇约面率或「知遇暂无数据」、`一键绑定`）；③ 已有条件在招岗提供低调 `从过往库替换绑定` + 二次确认覆盖弹窗（对比当前版本 vs 源标准，提示自动存快照）+ `↳ 复用自《xxx》` 溯源微标；④ 过往标准库只读预览支持「绑定至在招岗」与「二次确认删除旧标准」；⑤ AI Diff Tab 支持渲染 `[知遇业务筛选·面试官]` 纠偏样本 | 严守独立副本、关闭 `autoPushConfig.enabled`、HITL Diff 确认 |
| `src/client/components/JobPromptsModal.tsx` | 同步补齐左侧 `在招岗位 \| 过往标准库` 分区与 `一键绑定过往标准` 入口，与 `CalibrationDiffDrawer` 共享同一后端契约与推荐引擎 | 保持 `disabledPlatforms` 一致过滤 |
| `src/client/components/RecruitingReviewTab.tsx` | ① 进入/切回校准台（`isActive` 转 true）时自动触发一次 5 分钟 TTL 静默 `syncZhiyuResults({ force: false })`；② 维护 `zhiyuSummary`、`zhiyuSyncing`、`zhiyuDegradedError`、`historicalStandards` 状态；③ 透传 `onBindFromHistory`、`onSyncZhiyuResults`、`onOpenBusinessFeedbackDiff`；④ `mapTalentEntryToUnifiedCandidate()` 透传 `zhiyuScreening` | 切页 5 分钟内 0 重复请求 |
| `src/client/components/ReviewWorkbench.tsx` | ① 顶栏岗位下拉升级为 `当前在招岗位` + `已下架岗位历史` 双 `<optgroup>` + `含已下架` 轻开关；② 左侧筛选区新增单行「知遇」结论快筛（`全部 \| 约面 \| 不合适 \| 待定 \| 待筛`）；③ 候选人行内升级为语义化知遇结论胶囊；④ 底部渲染可展开 `已下架岗位历史（X 岗 · Y 人）` 折叠组，搜索框非空时自动穿透并标 `已下架岗位`；⑤ 顶条挂载 `ZhiyuAccuracyStrip`，简历上方挂载 `ZhiyuCompareCard` | 完整保留既有键盘快捷键、三主题切换与 PDF/在线简历阅读区 |

---

## 4. 移动端（`apps/mobile` v1.2.9+16）Bridge 与 Flutter 详细方案

### 4.1 Desktop `RecruitingMobileBridge` 扩展（`services/` 0 字节改动）

改动文件：`packages/dsh-plugin-recruiting/src/host/services/recruiting-mobile-bridge.ts`（及 `src/host/index.ts` 构造注入 `zhiyuFeedbackSyncService`）。

1. **能力声明**：`BRIDGE_FEATURES` 增加 `'zhiyu_feedback'`，版本仍兼容 `BRIDGE_VERSION = 1`。
2. **只读快照注入（3 条既有 GET 路由）**：
   - `GET /recruiting-mobile/batches`：在 `filterAndProjectCaptureBatches()` 投影后为每位候选人附带只读脱敏的 `zhiyuScreening`（零 Token/Cookie/手机号），同时在响应 `data` 顶层附带 `zhiyuLastSyncAt`、`zhiyuDegradedError`（若有），并支持 `?zhiyuStatus=` 查询参数。
   - `GET /recruiting-mobile/talent-pool` 与 `GET /recruiting-mobile/talent-pool/:uid`：附带同结构只读 `zhiyuScreening`（并在 `detail.profile` / 顶层同步透出，方便详情页直接读取）。
3. **新增白名单刷新路由（第 11 条白名单路由）**：
   - `POST /recruiting-mobile/zhiyu/sync-results`（移动端访问路径：`POST /__dsh_bots/recruiting/zhiyu/sync-results`，由 `services/relay-gateway/src/agent.mjs:520-523` 自动转发，**0 字节改动 `services/`**）。
   - 请求体：`{ force?: boolean, jobTitle?: string, batchIds?: string[] }`（经 Zod 严格校验）。
   - 行为：调用 `zhiyuFeedbackSyncService.syncResults(...)`，将同步摘要与最新候选人映射返回（仅含非 PII 结论、面试官姓名、脱敏评语、时间戳）；写入 PII-free 审计日志 `mobile-calibration-audit.jsonl`（`action: 'zhiyu_feedback_sync'`, `deviceId`, `actorSub`, `resultCode`）。
   - 若知遇未授权（401），返回 `200 { ok: true, data: { synced: false, degraded: true, degradedError: { code: 'ZHIYU_AUTH_REQUIRED', ... } } }`（绝不返回 HTTP 401 以免触发手机端误以为配对令牌失效而吊销本地缓存！）。

> **安全关键细节**：`RecruitingApi._handleApiException`（`apps/mobile/lib/core/recruiting_api.dart:140-169`）对非 `ZHIYU_AUTH_REQUIRED` 的 HTTP 401 会清空设备缓存；将知遇业务层 401/403 降级封装在 `200 { ok: true, data: { degraded: true, degradedError } }` 中，既能展示清晰温和指引，又 100% 避免误杀手机端 OneID 或设备配对会话！

### 4.2 Flutter 移动端精确改动清单（`apps/mobile`）

| 文件 | 精准改动内容 |
| :--- | :--- |
| `apps/mobile/pubspec.yaml` | 版本号 `1.2.8+15` → `1.2.9+16` |
| `apps/mobile/lib/core/recruiting_models.dart` | ① 新增 `ZhiyuReviewerFeedback`（`reviewerName`, `status`, `role`, `note`, `updatedAt`）与 `CandidateZhiyuScreening`（`batchId`, `aggregatedStatus`, `reviewerCount`, `primaryReviewerName`, `primaryNote`, `latestUpdatedAt`, `reviewers`, `syncedAt`），全部防御性解析，遇到老版 Desktop DSH 返回无该字段时干净返回 `null`；② `RecruitingCandidateCard` 新增可选字段 `final CandidateZhiyuScreening? zhiyuScreening;` 及 `copyWith` 支持；③ `RecruitingBatchesResponse` 新增 `zhiyuLastSyncAt`, `zhiyuDegradedCode`, `zhiyuDegradedMessage`。 |
| `apps/mobile/lib/core/recruiting_api.dart` | 新增 `Future<ZhiyuSyncResultsResponse> syncZhiyuResults({bool force = true, String? jobTitle, List<String>? batchIds})`，调用 `POST $_prefix/zhiyu/sync-results`（30s 超时）；遇到旧版电脑返回 `404` 时优雅返回 `unsupported: true` 不报错崩页。 |
| `apps/mobile/lib/state/recruiting_state.dart` | ① `RecruitingQuickFilter` 扩展 `zhiyuInterview`、`zhiyuReject`（在 `RecruitingFilter.matches()` 中按 `c.zhiyuScreening?.aggregatedStatus` 过滤）；② `RecruitingBatchesNotifier` 参照同文件 `BeisenAiPhoneNotifier`（L666-L713）实现**同电脑、同 OneID 会话周期的内存快照保留**（切换电脑或 OneID `sessionEpoch` 变化时立即清零，杜绝跨账号串数据；仅当前绑定电脑暂时离线时保留最近一次同步快照含 `zhiyuScreening` 与 `lastSyncedAt`）；③ 新增 `syncZhiyuResults({bool force = true})` 方法，刷新完成后拉取最新批次并原地更新状态，同时保留 `zhiyuSyncing` 与 `zhiyuDegradedMessage`。 |
| `apps/mobile/lib/ui/recruiting_batches_view.dart` | ① `_FilterHeader` 单行横向芯片条接入 `知遇·约面`、`知遇·不合适`（零折行、横向滚动）；② `_CandidateListRow` 与 `RecruitingStatusBadge` 升级：已推知遇且有 `zhiyuScreening` 时渲染语义化 4 态胶囊（`知遇·约面` 绿 / `知遇·不合适` 红 / `知遇·待定` 琥珀 / `知遇·待筛` 灰；无筛选数据时保持原 `已推知遇`/`已自动推知遇` 兼容），严格 `maxLines: 1` + `Flexible` + `FontFeature.tabularFigures()` 确保 `360×800` `1.0x`/`1.15x` 零溢出；③ 电脑离线边缘态（Edge State 2）：主按钮保持 `去「知遇」看已推简历（24×7 可用）`，若存在同电脑最近同步快照，下方提供可展开的只读离线快照列表（含缓存的知遇结论与评语，点击可进只读详情），不触碰 `RecruitingHubTab` 与 `ConnectedTab` 隔离结构。 |
| `apps/mobile/lib/ui/candidate_resume_page.dart` | ① `_effectiveCandidate()` 合并同步 `zhiyuScreening`；② 在 `_AiConclusionCard` 与 `_OnlineResumeCard` 之间新增紧凑 `_ZhiyuScreeningResultCard`（`Card` + `kRadius = 14`，仅在 `cand.pushState.isSucceeded \|\| cand.zhiyuScreening != null` 时渲染）：标题行 `知遇业务筛选` + 主聚合胶囊 + 右侧 44px 触控热区轻量刷新图标按钮（调 `syncZhiyuResults(force: true, batchIds: [batchId])`），正文整洁分行展示每位面试官姓名、结论胶囊、评语原话（空时显 `暂未填写评语`）、时间，以及底部轻按钮 `在「知遇」查看原批次 ↗`。**严禁放入 JD 编辑器**。 |
| `apps/mobile/lib/l10n/app_zh.arb` & `app_en.arb` | 补齐双语 key：`recruitingZhiyuInterview`, `recruitingZhiyuReject`, `recruitingZhiyuHold`, `recruitingZhiyuPending`, `recruitingZhiyuCardTitle`, `recruitingZhiyuNoNote`, `recruitingZhiyuRefreshTooltip`, `recruitingZhiyuSyncing`, `recruitingZhiyuDegradedAuth`, `recruitingZhiyuOpenBatch`, `recruitingOfflineCachedSnapshotToggle` 等，运行 `flutter gen-l10n` 重新生成。 |

### 4.3 移动端双平台同步发版计划（v1.2.9+16）

严格遵循主仓既定原子发版规范（严禁仅发单端导致版本错位）：
1. 同步更新 `apps/mobile/pubspec.yaml` 为 `version: 1.2.9+16`；
2. 完整运行 `flutter analyze`、`flutter test`（含新增 360×800 `1.0x`/`1.15x` widget 溢出回归测试）；
3. 同版本同 Build 同步打包 Android Release APK（`--build-name=1.2.9 --build-number=16`）与 iOS Release IPA（`--build-name=1.2.9 --build-number=16`），计算双包 SHA-256；
4. 上传双包至公网发布目录后，**最后一步原子更新 `version.json`**（同时包含 Android 与 iOS 的 `1.2.9+16` 校验与下载地址）。

---

## 5. 安全性、成本与延迟预算

### 5.1 安全红线核验清单
- **零凭据 / 零明文 PII 泄露**：`zhiyu-screening-cache.json` 与移动端 Bridge 响应严格白名单序列化（仅含业务筛选结论、面试官姓名、经 `sanitizePii` 脱敏手机号/邮箱后的评语、时间戳、批次 ID），严禁出现 `sk_screening_*` Token、Cookie、设备密钥、候选人手机号/邮箱明文。
- **文件权限最小化**：`job-prompts.json`、`zhiyu-screening-cache.json`、`mobile-calibration-audit.jsonl` 均以 `0o600` 原子写入，父目录 `0o700`。
- **零平台写操作**：四平台岗位同步全程运行于 `RECRUITING_DISALLOW_BOT_JOB_WRITE=1` 只读通道。
- **严格隔离**：
  - 桌面端多账号槽位严格按 `(platform, accountId)` 隔离 `reconcileLiveJobs` 与 `bindFromHistory`；
  - Group B `disabledPlatforms` 全链路一致隐藏（同步、在招/过往标准库、推荐来源、主界面下拉与筛选条）；
  - 移动端内存离线快照严格绑定 `(computerId, oneIdSessionEpoch)`，切机或登出/换号立即清零。

### 5.2 延迟与 LLM Token 预算

| 操作场景 | 额外 LLM Token | 预期端到端延迟 | 性能护栏 |
| :--- | :---: | :---: | :--- |
| 四平台纯净在招同步 | **0 Token** | 沿用现有 CLI 节奏（智联多页每页 ~1s，≤20 岗仅 1 页） | 智联上限 `maxPages=10`；满页截断时不误标下架 |
| 过往标准库分区 + Top 3 相似度推荐 | **0 Token** | **`< 5 ms`**（纯内存确定性算法） | 零网络、零 LLM 调用 |
| 一键绑定过往标准（独立副本） | **0 Token** | `< 20 ms`（单次原子 JSON 写） | 写队列串行化 + `revisions` 快照 |
| 知遇结果 5 分钟 TTL 静默刷新（命中 TTL） | **0 Token** | **`< 5 ms`**（零远端请求） | Single-flight 防并发风暴 |
| 知遇结果强制拉取（N ≤ 25 批） | **0 Token** | 1~3 秒（3 并发只读技能调用） | 活跃/聚焦岗位优先 + 25 批上限 + 单批按需点刷 |
| 岗位转化统计 + 高频业务拒因提取 | **0 Token** | `< 5 ms` | 纯本地缓存聚合 |
| 点击「生成修订 Diff」（带入业务拒因） | 沿用既有单次 Calibrate 调用（~1.5k~3k Token） | 5~15 秒 | **仅在 HR 显式点击按钮时触发**，且必须经 HR 审阅 Diff 确认才保存 |

---

## 6. Golden Eval 与三层验证计划

### 6.1 专项 Golden Eval 套件（`E-358-01` ~ `E-358-08`）

新建确定性评测测试 `packages/dsh-plugin-recruiting/tests/item-358-calibration-upgrade-eval.test.ts`，零外部网络依赖、100% 可复现：

| Eval ID | 对应 AC | 核心测试场景与硬断言 |
| :--- | :--- | :--- |
| **E-358-01** | AC-1 | **四平台混合状态纯净过滤 + 智联多页 `RELEASED`**：构造 BOSS（`ONLINE`/`CLOSED`/`UNPUBLISHED`/`REJECTED`）、猎聘（`published`/`paused`/`ended`/`draft`/`waiting(14)`/`rejected(audit=12)`）、智联（2 页共 25 个 `RELEASED` 岗 + 混入 `WITHDRAWN`/`REVIEWING`）、51job（`published`/`unpublished`/`offline`）混合载荷。断言 `extractLivePlatformJobs()` 仅输出已发布上线在招岗（0 脏岗混入），且智联第 2 页在招岗全部标记 `active`（0 误下架）；同步校验 legacy 无状态 fixture 兼容。 |
| **E-358-02** | AC-2 | **下架自动沉淀过往标准库 & 空壳静默隐藏**：准备 3 个在招岗（A 有 JD+检索词+2 版历史、B 无 JD 空壳、C 仍在招），执行新一次同步仅返回 C。断言 A 自动迁入 `historicalStandards` 且 `prompt`/`platformKeywords`/`revisions` 100% 完整保留；B 从在招与过往库双双隐藏但仍保留在 `archivedJobs` 中；C 保持 `active`。 |
| **E-358-03** | AC-3 | **0-Token 相似度 Top 3 推荐 + 跨平台独立副本绑定**：准备 BOSS 过往标准《高级嵌入式软件工程师》（v3，带 4 平台检索词，无知遇数据）与另一条《高级嵌入式驱动工程师》（有真实知遇 64% 约面率）、《销售经理》。对智联新上架未配置岗《嵌入式软件工程师（合肥急聘）》调用 `recommendHistoricalStandards()`，断言耗时 `<5ms`、Top 2 精准排序且无知遇数据条目 `zhiyuStats === null`。调用 `bindFromHistory` 绑定后，断言目标获得深拷贝 `prompt` + `platformKeywords`、`boundFrom` 溯源准确、`calibrationStatus === 'calibrating'`、`autoPushConfig` 未启用；随后修改目标岗位 `prompt` 与检索词，断言过往库原件 0 字节变化。 |
| **E-358-04** | AC-4 | **已有标准防误覆盖二次确认 + 一键回滚**：对已有 v2 标准的在招岗调用 `bindFromHistory({ confirmOverwrite: false })`，断言返回 `409 TARGET_PROMPT_EXISTS_CONFIRM_REQUIRED` 且磁盘未改；传入 `confirmOverwrite: true` 后绑定成功且 `revisions` 中保留原 v2 快照；随后调用 `rollback(jobKey, 2)` 断言 100% 还原覆盖前的 `prompt` 与 `platformKeywords`。 |
| **E-358-05** | AC-5 | **多账号 `(platform, accountId)` 隔离 + `disabledPlatforms` 合规**：同平台 BOSS 存在 `default` 与 `slot-2` 两个账号各 1 个同名在招岗；同步 `default` 返回空列表时断言 `slot-2` 保持 `active` 零误伤；开启 `disabledPlatforms: ['liepin', '51job']` 时断言 `runLiveJobsSync('all')`、`historicalStandards` 与 Top 3 推荐均 0 条包含 `liepin`/`51job`。 |
| **E-358-06** | AC-7 / AC-10 | **知遇筛选结果 4 级精准匹配 + 多面试官聚合 + 5 分钟 TTL + 401/403/断网优雅降级**：构造含同名双人批次、多面试官评价（A 标 `reject` 带评语、B 标 `interview` 带评语）与含手机号的模拟评语。断言精确匹配零错挂、主角标聚合为 `interview`、明细按 `interview > hold > reject > pending` 完整列出、评语内手机号已脱敏、5 分钟内二次 `force: false` 跳过网络调用（0 次调用）、401/403/断网时返回 `degraded: true` 且持久化缓存完整保留零清空。 |
| **E-358-07** | AC-6 / AC-8 / AC-9 | **桌面端三层对比 + 下架岗折叠穿透搜索 + 业务拒因 HITL Diff 闭环**：前端 Vitest/RTL 测试验证：① 下架岗候选人默认折进「已下架岗位历史」且全文搜索直接命中并标「已下架岗位」；② 候选人列表语义化知遇胶囊 + 知遇状态快筛；③ 详情页渲染紧凑对照卡（支持多面试官展开）；④ 岗位级准度条准确计算约面率与高频拒因；⑤ 点击「将业务不合适反馈带入优化画像」预填 `source: 'zhiyu_business_reject'` 进入 `CalibrationDiffDrawer` Diff 视图，未点「确认应用」前 `PUT /job-prompts/:jobKey` 调用次数严格为 `0`。 |
| **E-358-08** | AC-11 | **移动端 Bridge 契约 + Flutter 360×800 `1.0x`/`1.15x` 零溢出 + 离线快照隔离**：① Host 单测验证 `RecruitingMobileBridge` 透出只读脱敏 `zhiyuScreening` + `POST /recruiting-mobile/zhiyu/sync-results`（且 401 降级封装于 200 不触发设备登出、audit log 0 PII）；② Flutter widget 测试在 `360×800`、`textScaler` `1.0x` 与 `1.15x` 下渲染 `RecruitingBatchesView`（4 态胶囊 + 知遇筛选芯片 + 离线可展开快照）与 `CandidateResumePage`（知遇业务筛选卡 + 多面试官明细 + 刷新按钮），断言 **0 `RenderFlex overflow`**、切机/换 OneID epoch 时离线快照立即清空。 |

### 6.2 完整验证矩阵与 Visual QA 交接
1. **自动化测试与构建门禁**：
   - `packages/dsh-plugin-recruiting`: `npm run typecheck` + `npm run build` + `npm run lint`（0 warning）+ 全量 `vitest run`（含 `item-358-*` 新增测试，100% 通过）；
   - `apps/mobile`: `flutter analyze`（0 issue）+ `flutter test`（100% 通过，含 `360×800` `1.0x`/`1.15x` 溢出断言）；
   - `git diff --stat patches/ services/` 严格输出为空（0 字节改动）。
2. **Orca 嵌入式浏览器实机桌面 E2E 验证**：
   - 本地启动插件测试页 / DSH 渲染环境，使用 `orca browser` 逐项验证：三主题（`dark-warm` / `dark-tinted` / `light`）下主工作台在招聚焦、下架岗折叠与搜索穿透、知遇 4 态角标与快筛、紧凑对照卡（单/多面试官展开）、岗位级准度条与 401 降级提示、点击「将业务不合适反馈带入优化画像」进 HITL Diff、抽屉双分区切换与 Top 3 推荐绑定及覆盖二次确认。
3. **Stage 4 Visual QA 交接 `bot:UI设计师-Gemini`**：
   - 采集桌面三主题与抽屉/对照卡截图 + Flutter 移动端 `360×800`（`1.0x`/`1.15x`、名单页 + 详情知遇卡 + 离线快照态）截图，交由 `bot:UI设计师-Gemini` 对照 `docs/01.5-calibration-live-jobs-zhiyu-feedback-ui-spec.md` 与 `docs/prototype-calibration-upgrade/index.html` 验收，确认 0 项 P0 缺陷。

---

## 7. 分阶段实施里程碑（等待 Gate 2 批准后启动）

| 里程碑 | 范围与产出 | 退出标准 |
| :--- | :--- | :--- |
| **M1 · Host 核心与契约测试** | `shared/types.ts`、`shared/schemas.ts`、`shared/historical-standard-match.ts`、`node-cli-runner.ts`（智联多页 `RELEASED`）、`job-prompt-store.ts`（两层过滤 + `listHistoricalStandards` + `bindFromHistory`）、`zhiyu-feedback-sync-service.ts`、`job-prompt-generator.ts`（业务拒因标注）、`http-api.ts`、`tools.ts`（非 `RELEASED` 对账保护）、`host/index.ts` | `E-358-01` ~ `E-358-06` 全绿；既有全部 Host 单测无回归；`patches/`、`services/`、`recruiting-skills` 0 字节改动 |
| **M2 · Desktop UI 实现与联调** | `client/types.ts`、`calibration-utils.ts`、`styles/tokens.css` & `recruiting.css`、`ZhiyuCompareCard.tsx`、`ZhiyuAccuracyStrip.tsx`、`CalibrationDiffDrawer.tsx`、`JobPromptsModal.tsx`、`RecruitingReviewTab.tsx`、`ReviewWorkbench.tsx` | `E-358-07` 全绿；三主题 + Group B `disabledPlatforms` 实测无异常；简历主体空间 `>=80%` |
| **M3 · Mobile Bridge & Flutter `v1.2.9+16`** | `recruiting-mobile-bridge.ts` + `apps/mobile`（`pubspec.yaml` `1.2.9+16`、`recruiting_models.dart`、`recruiting_api.dart`、`recruiting_state.dart`、`recruiting_batches_view.dart`、`candidate_resume_page.dart`、`app_zh.arb`/`app_en.arb`） | `E-358-08` 全绿；`flutter analyze` & `flutter test` 0 错误；`services/` 0 字节改动 |
| **M4 · 三层验收 + E2E + Gemini Visual QA** | 全量构建/Lint/安全审计 + Orca 浏览器桌面实机 E2E + 双端截图移交 `bot:UI设计师-Gemini` Visual QA + 审批后同步打包 Android APK & iOS IPA `1.2.9+16` 原子更新 | AC-1 ~ AC-12 100% 达标，Visual QA 0 项 P0 缺陷 |
