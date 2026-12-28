# 技术架构与 AI 评测方案（Stage 2 Tech Spec & Eval）：手机端校准台岗位筛选条件查看、修改与定稿（Item #810）

- **关联任务**：Item #810（补齐手机端校准台岗位筛选条件查看、修改与定稿能力）
- **输入基线**：
  - 已过审 PRD：`docs/mobile-job-prompts-prd.md`（v1.0）
  - 已定稿 UI/UX 规格书：`docs/01.5-mobile-job-prompts-ui-ux-spec.md`
  - 已定稿交互原型：`docs/prototype/mobile-job-prompts/index.html`
  - 工程硬红线：`AGENTS.md`
- **文档版本**：v1.0（Stage 2 Tech Spec · 待 Gate 2 审批后进入 Stage 3 编码）
- **目标版本规划**：桌面插件纯 `dist/` 热更 + 手机端 Android / iOS 双端同步发布 **`v1.2.12+19`**（当前 `apps/mobile/pubspec.yaml` 为 `1.2.11+18`）

---

## 1. 系统架构与端到端数据流

### 1.1 架构零触碰与瘦身原则
1. **严格零改动白名单**：
   - `packages/dsh-plugin-recruiting/bin/desktop-startup.mjs`、`bin/schedule-rebind.mjs`（热更不可变禁区，防触发 `bootstrap-hr-desktop.mjs` 静默回滚）；
   - `packages/dsh-plugin-recruiting/vendor/recruiting-skills/`（不涉及招聘平台 CLI 协议变更）；
   - `services/relay-gateway/`（实查 `gateway.mjs` L572 与 `agent.mjs` L612-L640 已对 `/h/<hostId>/__dsh_bots/recruiting/*` 按原 HTTP Method `GET/POST/PUT/PATCH` 透明转发至 `127.0.0.1:<bridge.port>/recruiting-mobile/*`，0 字节改动即可工作）；
   - `packages/dsh-plugin-recruiting/src/client/`（桌面前端无需修改，通过 `JobPromptStore` 文件存储与 `emitChange` 事件天然与手机端互通）；
   - `recruit_*` 工具注册表保持 **`59/59`**、`@xs tools.deny` 保持 **`59/59`** 零变动；
   - 4 个超巨型上帝文件（`dsh-plugin.ts`、`node-cli-runner.ts`、`tools.ts`、`channel-coordinator.ts`）保持 **0 行改动**。
2. **宿主单一真相下沉（Single Source of Truth）**：
   - 新增独立服务模块 `packages/dsh-plugin-recruiting/src/host/services/mobile-job-prompts-handler.ts`，集中承载手机端岗位列表聚合（Item #611 单账号主画像收敛 + Plan A 多账号独立口径 + 双轨真实 `jobId` 拆分）、Item #803 完整度/重名冲突诊断、Item #573 作用域样本收集与校验、并发乐观锁响应组装、禁用平台过滤与 0-PII 审计。
   - `recruiting-mobile-bridge.ts` 仅做薄路由转发（净增 ~35 行）；Flutter 端仅保留轻量纯 Dart 本地实时自检镜像（完整度预检、智联单短词校验与一键拆分、单列逐行 Diff），所有写入权威门禁 100% 由桌面端宿主执行。

### 1.2 端到端架构与数据流图

```mermaid
flowchart LR
  subgraph Mobile["Flutter 手机端 (apps/mobile · v1.2.12+19)"]
    UI["RecruitingBatchesView 入口条<br/>屏 A 列表 · 屏 B 详情/编辑<br/>弹层 C AI Diff · 弹层 D 版本历史"]
    STATE["JobPromptsNotifier (Riverpod)<br/>(computerId, actorSub, sessionEpoch) 快照<br/>TargetSnapshot 竞态锁 · 本地实时自检/Diff"]
    MAPI["RecruitingApi + BotsApi.put()<br/>能力位探测 · 105s AI 超时 · 结构化错误解析"]
    UI <--> STATE <--> MAPI
  end

  subgraph Relay["公网加密中继 (services/relay-gateway · 零改动)"]
    GW["gateway.mjs + agent.mjs<br/>OneID + Device Token 双重鉴权<br/>/__dsh_bots/recruiting/* → /recruiting-mobile/*"]
  end

  subgraph Desktop["桌面招聘插件 (packages/dsh-plugin-recruiting · 纯 dist/ 热更)"]
    BRIDGE["RecruitingMobileBridge (127.0.0.1:0)<br/>回环 + 256-bit Token · features += job_prompts<br/>batchesMutationEpoch++ · 0600 0-PII 审计"]
    HANDLER["mobile-job-prompts-handler.ts (新增独立模块)<br/>单飞合并 · 作用域校验 · 禁用平台过滤 · 404 非首版路由"]
    STORE["JobPromptStore<br/>runSerialized 原子锁 · expectedVersion 乐观锁<br/>job-prompts.json (0600 原子写)"]
    GEN["JobPromptGenerator<br/>calibrateFromFeedback (纯只读预览)<br/>sanitizePii · 90s 超时 · 路由回退"]
    GATE["calibration-truth-gate.ts & calibration-scope.ts<br/>200字/核心/排除项 · 短覆盖长 · 重名冲突 · 防串岗"]
    CFG["ConfigStore / CaptureBatchStore / ZhiyuFeedbackSyncService<br/>disabledPlatforms · tenant · 纠偏样本只读投影"]

    BRIDGE --> HANDLER
    HANDLER --> STORE
    HANDLER --> GEN
    HANDLER --> GATE
    HANDLER --> CFG
    STORE --> GATE
    GEN --> GATE
  end

  MAPI <-->|HTTPS + WSS 加密隧道| GW
  GW <-->|127.0.0.1 Loopback| BRIDGE
```

---

## 2. 桌面插件 Bridge 接口契约与错误码矩阵

所有路由统一挂载在 `RecruitingMobileBridge` 白名单下，通过 `relay-gateway` 映射为手机端 `/__dsh_bots/recruiting/*`，沿用 `127.0.0.1` 回环检查 + `timingSafeEqual(X-Recruiting-Internal-Token)` + `X-Recruiting-Device-Id` / `X-Ciqtek-Oneid-Sub` 头透传。

### 2.1 `GET /recruiting-mobile/health`（向下兼容扩展）
- **变更内容**（纯增量可选字段，旧版 App 完全忽略新增键，100% 向下兼容）：
  ```json
  {
    "ok": true,
    "bridgeVersion": 1,
    "features": [
      "calibration",
      "zhiyu_push",
      "pdf_stream",
      "beisen_phone_readback",
      "zhiyu_feedback",
      "job_prompts",
      "guarded_start"
    ],
    "disabledPlatforms": ["liepin", "51job"],
    "enabledPlatforms": ["boss", "zhilian"],
    "tenant": {
      "isExternalTenant": false,
      "brandName": "知遇 AI 招聘",
      "enableBeisen": true
    }
  }
  ```
- **能力位探测约定**：
  - 新版手机端进入岗位筛选条件前检测 `features.includes('job_prompts')`；
  - 若桌面插件尚未热更（不含 `'job_prompts'`，或直接访问 `/job-prompts` 收到 `404 ROUTE_NOT_FOUND` / `501 RECRUITING_MOBILE_BRIDGE_UNAVAILABLE`），直接进入友好升级引导卡片，不抛未捕获异常，不影响既有看简历与 24×7 知遇工作台。

### 2.2 `GET /recruiting-mobile/job-prompts`
- **用途**：一次性拉取面向手机端已投影的岗位筛选条件列表、Item #803 完整度与重名冲突诊断、各岗位严格作用域内待反哺纠偏样本（<= 20 条）及汇总计数。
- **Query 参数**：`platform?`（`liepin|boss|zhilian|51job|all`）、`accountId?`（单账号过滤，可选）。
- **核心性能保障（对齐 6MB `perf-scale-gate.test.ts`）**：
  1. `jobPromptStore.listAvailableJobs({ includeUnconfiguredOffline: false, disabledPlatforms })`（**严禁传 `talentPoolStore` 做全量 2,000 人扫描**，避免 6MB `index.json` 读放大）；
  2. 复用 `captureBatchStore.listCaptureBatches()`（stat-keyed 缓存热读 0 磁盘重解析）与 `zhiyuFeedbackSyncService.buildJobConversionSummaries({})`（本地缓存只读、0 外网调用）；
  3. 在 `mobile-job-prompts-handler.ts` 内对同一 `(batchesMutationEpoch, canonicalQueryKey)` 做 **in-flight 单飞合并（Single-Flight Coalescing）**，防并发请求重复投影。
- **响应结构（`200 OK`）**：
  ```ts
  {
    ok: true,
    data: {
      syncedAt: string,
      disabledPlatforms: PlatformId[],
      enabledPlatforms: PlatformId[],
      tenant: { isExternalTenant: boolean; brandName: string; enableBeisen: boolean },
      configuredAccounts: ConfiguredAccountsByPlatform,
      summary: {
        totalCount: number,
        activeCount: number,
        needsAttentionCount: number, // 在招岗中缺标准 + 残缺 + 重名冲突去重计数
        missingCount: number,
        incompleteCount: number,
        conflictCount: number
      },
      entries: Array<{
        entryKey: string,             // Plan A 多账号/双轨独立键 或 Item #611 单账号 normTitle
        jobKey: string,               // 规范写回键（all:title:... 或 platform[@accountId]:...）
        jobTitle: string,
        platform: JobPromptPlatform,  // 单账号收敛为 'all'，独立口径为具体开放平台
        isScopedAccount: boolean,
        accountId: string | null,
        accountLabel: string | null,
        accountName: string | null,
        accountDisplayName: string | null,
        jobId: string | null,         // 真实平台职位 ID（若有）
        platforms: PlatformId[],      // 仅含 enabledPlatforms
        platformStatus: Partial<Record<PlatformId, 'active' | 'offline' | 'linked'>>,
        jobStatus: 'active' | 'offline' | 'unknown',
        hasPrompt: boolean,
        calibrationStatus: 'draft' | 'calibrating' | 'calibrated',
        version: number,              // 未建标为 0
        updatedAt: string | null,
        prompt: string,               // 主筛选标准正文（未拼接平台词）
        platformKeywords: Partial<Record<PlatformId, string[]>>, // 已剔除 disabledPlatforms
        excludedCompanies: string[],
        revisions: Array<{
          version: number,
          prompt: string,
          platformKeywords?: Partial<Record<PlatformId, string[]>>, // 已剔除 disabledPlatforms
          summary: string,
          feedbackCount: number,
          createdAt: string
        }>,                           // 最多 15 条，按 version 倒序
        autoPushReadOnly: {
          enabled: boolean,
          reviewerCount: number,
          recommendedJobTitle: string | null
        } | null,                     // 仅只读摘要，绝不透出敏感配置修改口或多余人员信息
        quality: JobPromptQualityAssessment,
        duplicateConflict: {
          hasDuplicates: boolean,
          hasBlockingConflict: boolean,
          warningMessage: string | null
        },
        feedbackSummary: {
          totalCount: number,
          selectedCount: number,
          truncated: boolean,
          breakdown: { zhiyuReject: number; falsePositive: number; falseNegative: number; aligned: number },
          fullBreakdown: { zhiyuReject: number; falsePositive: number; falseNegative: number; aligned: number },
          excludedUnattributedCount: number,
          ambiguousMultiAccountBlocked: boolean,
          items: CalibrationFeedbackItem[] // 严格按 (platform, accountId, realJobId) 隔离，<= 20 条
        }
      }>
    }
  }
  ```

### 2.3 `PUT /recruiting-mobile/job-prompts/:jobKey`（保存草稿 / 一键定稿）
- **入参 Schema（`mobileUpsertJobPromptInputSchema`，严格白名单解析，物理丢弃 `autoPushConfig`）**：
  ```ts
  {
    platform: 'liepin' | 'boss' | 'zhilian' | '51job' | 'all',
    accountId?: string | null,
    accountLabel?: string | null,
    accountName?: string | null,
    jobId?: string | null,
    jobTitle: string,                        // 1..200 chars
    prompt: string,                          // 1..20,000 chars（保存非空正文）
    platformKeywords?: Partial<Record<PlatformId, string[]>>, // 每平台 <= 30 词，单测词 <= 60 字
    excludedCompanies?: string[],            // <= 50 项，单条 2..60 字
    calibrationStatus?: 'draft' | 'calibrating' | 'calibrated',
    revisionSummary?: string,                // <= 500 chars
    feedbackCount?: number,                  // >= 0
    expectedVersion?: number,                // >= 0；并发乐观锁期望版本号（新建传 0，强制覆盖时省略）
    confirmShrink?: boolean                  // 默认 false；仅 HR 显式二次确认精简重写时传 true
  }
  ```
- **服务端强门禁执行顺序**：
  1. **禁用平台拦截**：若 `platform !== 'all'` 且在 `disabledPlatforms` 内 → `403 PLATFORM_DISABLED_ON_DEVICE`；
  2. **作用域自洽校验**：调用 `resolveTargetCalibrationScope({ jobKey, jobTitle, platform, accountId, jobId })` 拦截伪造或错位 `jobKey` → `400 FEEDBACK_JOB_MISMATCH`；
  3. **隐藏平台检索词保护**：从入参 `platformKeywords` 中剥离 `disabledPlatforms` 键；若盘面原记录存有被禁用平台的遗留关键词，在更新时无损保留其原值而不被手机端误清空（但响应仍仅返回开放平台键）；
  4. **原子串行写（`jobPromptStore.upsert` → `runSerialized` 内执行）**：
     - **乐观锁比对**：传入 `expectedVersion` 时与盘面当前 `version` 严格比对，不一致则抛 `409 JOB_PROMPT_VERSION_CONFLICT`（附 `details: { expectedVersion, currentVersion, currentUpdatedAt, currentCalibrationStatus }`）；
     - **Item #803 防短覆盖长**：执行 `checkShortOverwriteOfCompletePrompt`，拦截抛 `409 JOB_PROMPT_SHORT_OVERWRITE_BLOCKED`（附 `details: { existingEffectiveChars, incomingEffectiveChars, minCompleteChars: 200 }`）；
     - **Item #803 定稿完整度强门禁**：当 `calibrationStatus === 'calibrated'` 时强制传 `enforceCalibratedCompleteness: true`，不达标抛 `422 CALIBRATED_PROMPT_INCOMPLETE`（附 `details: { missingReasons, effectiveCharCount, hasCoreRequirements, hasExclusionCriteria }`）；
     - **桌面 `autoPushConfig` 无损保留**：调用 `upsert` 绝不传 `autoPushConfig` 字段（`undefined`）；当原已定稿记录被改回 `calibrating`/`draft` 时，沿用 `job-prompt-store.ts` 现行机制自动安全关闭 `autoPushConfig.enabled` 并保留原绑定面试官；
  5. **副作用与审计**：成功后 `RecruitingMobileBridge` 递增 `batchesMutationEpoch`，追加 0-PII 审计记录（`action: 'job_prompt_finalize'` 或 `'job_prompt_save'`），返回更新后的完整投影单条 `entry` + 最新 `quality`。

### 2.4 `POST /recruiting-mobile/job-prompts/calibrate`（AI 纠偏优化 · 纯预览零落盘）
- **入参 Schema**：严格复用 `calibrateJobPromptInputSchema`（`jobKey?`、`jobTitle`、`platform?`、`accountId?`、`currentPrompt`、`currentPlatformKeywords?`、`feedbackItems` <= 20 条、`extraHint?` <= 1,000 字）。
- **服务端执行约束**：
  1. **零落盘硬红线**：本路由仅调用 `jobPromptGenerator.calibrateFromFeedback(...)`，绝不调用 `jobPromptStore.upsert` / `writeFile`；
  2. **禁用平台拦截**：若 `platform !== 'all'` 且命中 `disabledPlatforms` → `403 PLATFORM_DISABLED_ON_DEVICE`；
  3. **复用 `http-api.ts` L3014-L3140 同款 Fail-Closed 存储归属校验**（将存储查重与 `(jobTitle, platform, accountId)` 交叉核验提取为纯共享校验函数，由 `http-api.ts` 与 `mobile-job-prompts-handler.ts` 共同调用，避免逻辑分叉）；
  4. **单样本与多账号歧义校验**：`JobPromptGenerator` 内置执行 `resolveTargetCalibrationScope`、`validateCalibrationSampleAgainstScope`、`checkAccountlessSinglePlatformAmbiguity` 与 `sanitizePii`；
  5. **结果投影**：从 `suggestedPlatformKeywords` 中剔除 `disabledPlatforms` 对应键；对 `revisedPrompt` 运行 `assessJobPromptQuality` 附加 `revisedQuality`，便于手机端即时判断是否可直接「采纳并定稿」；
  6. **0-PII 审计**：写入 `action: 'job_prompt_calibrate'`（仅记 `jobKey / resultCode`，绝不记正文或样本明细）。

### 2.5 `POST /recruiting-mobile/job-prompts/:jobKey/rollback`（无损版本回滚）
- **入参 Schema**：`{ version: number (>= 1), expectedVersion?: number (>= 1) }`（扩展 `rollbackJobPromptInputSchema` 可选 `expectedVersion`）。
- **执行流程**：
  1. 校验 `jobKey` 归属平台非禁用平台；
  2. 在 `jobPromptStore.rollback(jobKey, version, { expectedVersion })` 的 `runSerialized` 原子锁内检查 `expectedVersion` 冲突（`409 JOB_PROMPT_VERSION_CONFLICT`）与目标版本存在性（`404 JOB_PROMPT_REVISION_NOT_FOUND`）；
  3. 无损恢复目标版本 `prompt` 与 `platformKeywords` 并生成新版本 `v(N+1)`（摘要：`回滚至 vX`）；
  4. 递增 `batchesMutationEpoch`，追加 0-PII 审计（`action: 'job_prompt_rollback'`），返回最新投影 `entry`。

### 2.6 物理拒绝的非首版路由（Strict Whitelist · 404）
以下桌面端路由在 `RecruitingMobileBridge` 上**物理不注册，统一返回 `404 ROUTE_NOT_FOUND`**：
- `DELETE /recruiting-mobile/job-prompts/:jobKey`（禁止手机端删除岗位标准）
- `POST /recruiting-mobile/job-prompts/sync-jobs`（不做手机端手动同步在招岗）
- `POST /recruiting-mobile/job-prompts/bind-from-history`（不做历史标准库复用）
- `POST /recruiting-mobile/job-prompts/generate`（不做从零 AI 空白生成 JD）

### 2.7 统一错误码矩阵

| HTTP | Error Code | 触发条件 | 手机端 `RecruitingErrorKind` & 交互处理 |
| :--- | :--- | :--- | :--- |
| `400` | `VALIDATION_ERROR` / `INVALID_JOB_KEY` | 入参格式/长度超限或非法 `jobKey` | `validation`：字段级/SnackBar 提示 |
| `400` | `FEEDBACK_JOB_MISMATCH` | 跨岗/跨平台/跨账号样本混入或存储归属冲突 | `feedbackScopeMismatch`：阻断提交并引导刷新列表重选 |
| `401` | `ONEID_SESSION_REQUIRED` / `DEVICE_UNAUTHORIZED` | OneID 过期或设备令牌被吊销 | 沿用既有自动刷新 / 清空缓存与快照 / 跳转重登或重配 |
| `403` | `PLATFORM_DISABLED_ON_DEVICE` | 请求写入/校准已禁用平台 | `platformDisabled`：**绝不触发设备吊销或清缓存**，提示平台未开放并刷新列表 |
| `404` | `ROUTE_NOT_FOUND` | 旧版桌面插件未热更（缺 `job_prompts` 路由）或误调非首版路由 | `jobPromptsUnsupported`（针对 `job-prompts` 路由）：展示升级引导卡片 |
| `404` | `JOB_PROMPT_NOT_FOUND` / `JOB_PROMPT_REVISION_NOT_FOUND` | 岗位记录或回滚版本号不存在 | `notFound`：提示数据已变更并自动刷新 |
| `409` | `JOB_PROMPT_VERSION_CONFLICT` | `expectedVersion` 与盘面最新版不一致 | `promptVersionConflict`：拉起 22px 并发冲突弹窗（加载最新版 / 强制覆盖） |
| `409` | `JOB_PROMPT_SHORT_OVERWRITE_BLOCKED` | 短/残缺文本试图覆盖 `>=200` 字完整版且未传 `confirmShrink` | `promptShortOverwriteBlocked`：拉起 22px 防短覆盖弹窗（继续补齐 / 二次确认精简） |
| `413` | `PAYLOAD_TOO_LARGE` | 请求体超过 `1MB` | `validation`：提示正文过长 |
| `422` | `CALIBRATED_PROMPT_INCOMPLETE` | 定稿请求未通过 Item #803 完整度三项门禁 | `promptIncomplete`：拉起 22px 缺项阻断弹窗并定位补齐 |
| `501` | `RECRUITING_MOBILE_BRIDGE_UNAVAILABLE` | 极旧桌面无移动桥接 | `bridgeUnavailable`：沿用既有升级提示卡片 |
| `502` | `LLM_EMPTY_RESPONSE` / `LLM_OUTPUT_INVALID` / `LLM_REQUEST_FAILED` | 模型返回空/非 JSON/上游错误 | `llmFailed`：提示原标准未受影响，保留 `extraHint` 可重试 |
| `503` | `LLM_UNAVAILABLE` | 桌面未挂载可用 LLM provider | `llmUnavailable`：提示未配置模型，保留手动编辑通道 |
| `504` | `LLM_TIMEOUT` | AI 校准超时（服务端 `90s`） | `llmTimeout`：提示生成超时、原标准未受影响，一键重试 |

---

## 3. 代码模块拆分与精确文件改动清单

### 3.1 桌面插件侧（`packages/dsh-plugin-recruiting/`）

| 文件路径 | 改动类型 | 职责与精确改动范围 |
| :--- | :--- | :--- |
| `src/host/services/mobile-job-prompts-handler.ts` | **新增（~420 行）** | 独立承载手机端 4 个白名单 `job-prompts` 路由：单飞合并 `GET` 投影（复用 `shared/calibration-scope.ts`、`shared/account-display.ts`、`calibration-truth-gate.ts`、`ZhiyuFeedbackSyncService` 实现 Item #611 / Plan A / Item #573 / Item #803 零漂移投影）、`PUT` 门禁与隐藏平台关键词无损保留、`POST /calibrate` 存储归属 Fail-Closed 校验与预览过滤、`POST /rollback` 原子回滚、0-PII 审计。 |
| `src/host/services/job-prompt-store.ts` | **小改（~45 行）** | ① `UpsertJobPromptParams` 增加 `expectedVersion?: number`，`rollback()` 增加 `options?: { expectedVersion?: number }`；② 在 `runSerialized` 原子锁内执行版本比对，冲突抛 `JOB_PROMPT_VERSION_CONFLICT`（附 `details`）；③ `JOB_PROMPT_SHORT_OVERWRITE_BLOCKED` 与 `CALIBRATED_PROMPT_INCOMPLETE` 附加结构化 `err.details` 供前后端消费。 |
| `src/shared/schemas.ts` | **小改（~20 行）** | ① `upsertJobPromptInputSchema` / `rollbackJobPromptInputSchema` 增加可选 `expectedVersion`；② 导出 `mobileUpsertJobPromptInputSchema`（物理排除 `autoPushConfig`，强制非空 `prompt`）。 |
| `src/host/http-api.ts` | **小改（~30 行）** | ① `mapErrorToResponse` 显式映射 `JOB_PROMPT_VERSION_CONFLICT`（409）、`JOB_PROMPT_SHORT_OVERWRITE_BLOCKED`（409）、`CALIBRATED_PROMPT_INCOMPLETE`（422）并透出 `details`；② 复用 `mobile-job-prompts-handler.ts` 导出的共享存储归属校验函数，消除与 `L3014-L3140` 重复实现。 |
| `src/host/services/recruiting-mobile-bridge.ts` | **极薄接线（~35 行）** | ① `BRIDGE_FEATURES` 加入 `'job_prompts'`；② `RecruitingMobileBridgeOptions` 增加 `jobPromptGenerator?: JobPromptGenerator`；③ `GET /health` 增量附加 `tenant` 块；④ `batchesMutationEpoch` 递增条件覆盖 `PUT`；⑤ `MobileCalibrationAuditEntry` 扩展 4 种岗位审计 action 与 `jobKey / version`（严格零正文 PII）；⑥ `handleRequest` 对 `/recruiting-mobile/job-prompts*` 1 行委托至 `this.jobPromptsHandler.handle(...)`。 |
| `src/host/index.ts` | **1 行接线** | 创建 `new RecruitingMobileBridge({...})` 时传入已有的 `jobPromptGenerator`。 |
| `tests/mobile-job-prompts-bridge.test.ts` | **新增测试** | 完整覆盖 Golden Eval 后端全部 10+ 契约用例（隔离 `os.tmpdir()`、宿主机哨兵 0 变动）。 |
| `tests/perf-scale-gate.test.ts` | **小增断言** | 追加 6MB 真实规模下热读 `GET /recruiting-mobile/job-prompts`（`< 350ms`、0 额外 `index.json` 重解析）验证，确保既有 Gate A~D 零退化。 |

> **红线自检**：`dsh-plugin.ts` / `tools.ts` / `node-cli-runner.ts` / `channel-coordinator.ts` 净增 **0 行**；`bin/*` / `vendor/*` / `services/relay-gateway/*` / `src/client/*` 净增 **0 行**；工具注册与 `@xs` 隔离维持 **59/59**。

### 3.2 手机端 Flutter 侧（`apps/mobile/`）

| 文件路径 | 改动类型 | 职责与精确改动范围 |
| :--- | :--- | :--- |
| `lib/core/api.dart` | **小改（~20 行）** | 抽象类 `BotsApi` 增加带默认 `405` 实现的 `put(...)`（确保 `DemoApi` 零改动编译通过）；`HttpBotsApi` 实现 `_client.put(...)`。 |
| `lib/core/job_prompt_models.dart` | **新增（~340 行）** | 岗位标准全套不可变数据模型（避免膨胀已达 2,207 行的 `recruiting_models.dart`）：`RecruitingTenantInfo`、`RecruitingHealthCapabilities`、`JobPromptQualityAssessment`、`MobileJobPromptEntry`、`MobileJobPromptsResponse`、`MobileJobPromptSaveRequest`、`MobileJobPromptCalibrateResponse`、`MobileJobPromptTargetSnapshot` 等。 |
| `lib/core/job_prompt_quality.dart` | **新增（~110 行）** | 1:1 复刻 `calibration-truth-gate.ts` 正则与公式（`countEffectivePromptChars`、`MIN_COMPLETE_JOB_PROMPT_CHARS=200`、`SHORT_OVERWRITE_MAX_RATIO=0.35`、`assessJobPromptQuality`、`checkShortOverwriteOfCompletePrompt`），用于编辑页 0ms 实时完整度自检条。 |
| `lib/core/zhilian_keywords.dart` | **新增（~180 行）** | 1:1 复刻 `src/shared/zhilian-keywords.ts`（含 `ZHILIAN_KEYWORD_META_NOISE`、`ZHILIAN_KEYWORD_GENERIC_ROLE_FILLERS`、复合斜杠白名单 `^[A-Za-z0-9+#.-]{1,6}/[A-Za-z0-9+#.-]{1,6}$` 保护 `C/C++` / `UI/UX` / `AC/DC` / `I/O` / `TCP/IP`、以及 `inspectZhilianKeywords` 一键拆分与通用 `parseKeywordsInput`）。 |
| `lib/core/line_diff.dart` | **新增（~90 行）** | 1:1 复刻 `computeLineDiff` + `summarizeDiffStats`（LCS 逐行 Diff），支撑弹层 C 移动端单列高亮 Diff。 |
| `lib/core/job_prompt_handoff.dart` | **新增（~45 行）** | 租户中性、尊重 `enabledPlatforms` 的 `@zp` 定稿移交预填口令生成器（严禁出现内部专名/北森/提成词汇，不写死「四平台」）。 |
| `lib/core/recruiting_api.dart` | **小改（~130 行）** | ① 扩展 `RecruitingErrorKind` 与 `RecruitingApiException.details`；② **关键防回归修复**：`_handleApiException` 在处理 HTTP 403 时优先识别 `PLATFORM_DISABLED_ON_DEVICE`，**绝不误触发 `cacheManager.purgeAll()` 与 `onDeviceUnauthorized`**；③ 新增 `getHealthCapabilities()`、`listJobPrompts()`、`saveJobPrompt()`、`calibrateJobPrompt()`（**timeout = 105s**，覆盖服务端 90s LLM 超时）、`rollbackJobPrompt()`。 |
| `lib/state/job_prompts_state.dart` | **新增（~280 行）** | `JobPromptsNotifier`（Riverpod）：① 严格绑定 `(computerId, actorSub, sessionEpoch)` 内存只读快照（切换电脑 / 退登 / 401-403 立即清零）；② 按 `(computerId, connectionGen)` 缓存 `health` 能力位与 `disabledPlatforms`/`tenant`；③ 请求代际号 `_generation` + `MobileJobPromptTargetSnapshot` 校验，彻底防异步切岗/退页串写；④ 提供 `needsAttentionCount`、按 `jobTitle` 快速定位与本地筛选状态。 |
| `lib/state/recruiting_state.dart` & `lib/ui/home.dart` | **极小改（~15 行）** | `PendingChatNavigation` 增加可选 `String? missingBotMessage`，使定稿移交 `@zp` 在极少数缺少 `@zp` 场景下展示 100% 中性化提示，不暴露 `@beisen`。 |
| `lib/ui/recruiting_batches_view.dart` | **小改（~35 行）** | ① `_FilterHeader` 搜索+岗位下拉下方挂载 `JobPromptsEntryBar`（40px 轻条，不触碰 40px 顶部三段胶囊）；② 平台筛选芯片同步消费 `enabledPlatforms`（当桌面配置 `disabledPlatforms` 时自动隐藏禁用平台芯片）。 |
| `lib/ui/job_prompts_entry_bar.dart` | **新增（~110 行）** | 1:1 落实 UI 规格 §3.1：40px `kRadius=14` 入口条（含需补齐琥珀点数、已选岗位直达态、全部达标绿点态）。 |
| `lib/ui/job_prompts_list_page.dart` | **新增（~380 行）** | 1:1 落实 UI 规格 §3.2 屏 A：48px AppBar、离线只读横幅、搜索、360px 零溢出横滑状态/开放平台/多账号芯片、`Group` 3 行卡片、旧版插件降级卡、空态。 |
| `lib/ui/job_prompt_detail_page.dart` | **新增（~580 行）** | 1:1 落实 UI 规格 §3.3 & §3.6 屏 B：`PopScope` 未保存防丢弹窗、多账号归属与只读自动推知遇横幅、置顶 Item #803 实时自检卡、20,000 字编辑框与软键盘收起/避让、开放平台检索词折叠卡 + 智联一键拆分、排除公司标签折叠卡、44px 三按钮吸底 Dock、6 个 `22px` 护栏弹窗。 |
| `lib/ui/job_prompt_calibrate_sheet.dart` | **新增（~440 行）** | 1:1 落实 UI 规格 §3.4 弹层 C：`22px` 近全高 BottomSheet、显性 `AI 建议` 微标、作用域样本摘要与可展开卡片、`extraHint`、无样本/超时/失败降级态、修订摘要 + 开放平台建议词 Switch + `逐行 Diff 对比 / 微调终稿正文` 切换 + 44px 三选一 HITL Dock。 |
| `lib/ui/job_prompt_history_sheet.dart` | **新增（~240 行）** | 1:1 落实 UI 规格 §3.5 弹层 D：`22px` BottomSheet、最近 15 版倒序列表、点击展开正文与开放平台检索词、离线禁写、`22px` 二次确认无损回滚 Dialog。 |
| `lib/l10n/app_en.arb` & `app_zh.arb` (+ 生成文件) | **增量文案** | 补全全部中/英双语中性化文案（360px 紧凑英文按钮如 `AI Refine` / `Save` / `Finalize`，通过 `flutter gen-l10n` 生成）。 |
| `pubspec.yaml` | **发版前改 1 行** | 升级版本号 `1.2.11+18` → `1.2.12+19`（与 Android/iOS 发版同步）。 |
| `test/job_prompts_logic_test.dart` & `test/job_prompts_ui_test.dart` | **新增测试** | 覆盖质量门禁/智联拆分/LineDiff/状态机单测 + 360×780 & 390×844 亮暗双主题、HITL、降级、离线、冲突弹窗 Widget 测试。 |

---

## 4. 安全护栏、模型路由与单次成本预估

### 4.1 权限、身份与隐私安全护栏
1. **0 新增凭证与环境变量**：完全沿用现有手机端「OneID `X-OneID-Access`（公网网关先行校验） + 配对 `Bearer` Token（本机 `relay-agent` 校验） + `127.0.0.1` 256-bit 随机 `X-Recruiting-Internal-Token`」三层链路，不引入新密钥、新公网端口或新服务端持久化存储（公网零落盘）。
2. **严格白名单与防越权**：
   - `RecruitingMobileBridge` 仅暴露 `GET`、`PUT`、`POST /calibrate`、`POST /rollback` 4 类岗位路径，物理拒绝 `DELETE` / `sync-jobs` / `bind-from-history` / `generate`；
   - `PUT` 物理剥离 `autoPushConfig`，杜绝通过伪造 JSON 在手机端偷开自动推知遇；
   - 跨岗 / 跨平台 / 跨账号 / 禁用平台全部在服务端 Fail-Closed 拦截。
3. **0-PII 审计日志契约（`0600 mobile-calibration-audit.jsonl`）**：
   - 新增 4 类 action：`job_prompt_save`、`job_prompt_finalize`、`job_prompt_calibrate`、`job_prompt_rollback`；
   - 严禁记录 `prompt` 正文、`excludedCompanies`、`platformKeywords`、`extraHint`、候选人姓名/简历/纠偏明文；仅记录白名单字段 `{ ts, action, deviceId, actorSub, uid: null, roundId: null, jobKey, version, resultCode, batchId: null }`。
4. **外部租户与多电脑零串漏**：
   - `GET /health` 与 `GET /job-prompts` 统一按 `ConfigStore` 透出 `tenant.isExternalTenant` / `brandName` / `enableBeisen` 与 `disabledPlatforms`；
   - 手机端内存快照严格绑定 `(computerId, actorSub, sessionEpoch)`，切电脑、登出或收到 `401 / 403`（非 `PLATFORM_DISABLED_ON_DEVICE`）瞬间清空。

### 4.2 `calibrate` 模型路由、超时与单次成本预估
1. **模型路由复用（0 额外模型配置）**：
   - 100% 复用桌面端 `JobPromptGenerator.resolveCandidateLlmRoutes`：优先当前活跃 DSH Agent 选定模型 → 已配置 Settings 路由（优先中转/DeepSeek Flash 或主对话模型，按 `pickLightestReasoningEffort` 选最低推理开销档位降低首字与总耗时）→ 其他已注册 Provider 自动降级回退（仅对鉴权/渠道缺失类可回退错误切换，超时不重试）。
2. **输入输出规模与单次成本预估**：
   - **输入 Token**：System Prompt ~450 tokens + 当前主画像（典型 400~1,500 字 ≈ 500~1,800 tokens）+ 至多 20 条脱敏纠偏样本（每条裁剪至 `note<=200` / `aiReason<=160` / `snippet<=180` ≈ 150~250 tokens/条，典型 3~10 条 ≈ 600~2,500 tokens）+ `extraHint`（<= 300 tokens）→ **单次输入约 1.8k ~ 5.5k tokens**（满载 20 条上限约 7k tokens）；
   - **输出 Token**：完整修订正文 + `changeSummary` + `suggestedPlatformKeywords`（受 `DEFAULT_MAX_TOKENS = 8,192` 上限约束），**单次输出约 0.8k ~ 2.0k tokens**；
   - **单次耗时与成本**：常规模型端到端约 **6s ~ 22s**；按主流通用大模型中档定价估算，单次点击约 **¥0.01 ~ ¥0.06**（约 `$0.002 ~ $0.009`）；完全由 HR 手动触发、无后台自动轮询调用，日均每 HR 仅 1~5 次，成本可忽略。
3. **超时与熔断契约**：
   - 桌面端 `JobPromptGenerator` 保持 `DEFAULT_TIMEOUT_MS = 90_000`（90s，`AbortController` 中断并抛出 `504 LLM_TIMEOUT`）；
   - 手机端 `RecruitingApi.calibrateJobPrompt` 超时设为 **`105s`**（略大于服务端 90s，确保优先收到服务端结构化 `504 LLM_TIMEOUT` 提示而非客户端通用网络断开）；用户关闭弹层或切换岗位时立即丢弃过期响应，绝不串写。

---

## 5. Golden Eval 与自动化回归评测集（15 条用例）

| 用例 ID | 评测维度 | 测试层级 | 输入 / 触发条件 | 断言标准（必须 100% Pass） |
| :--- | :--- | :--- | :--- | :--- |
| **GE-01** | Item #803 完整度三项门禁（定稿拦截 + 达标放行） | 后端 Vitest + Dart 单测 | 提交 `calibrationStatus='calibrated'`：① 150 字缺字数；② 260 字缺排除项；③ 260 字 + 排除公司 1 条（>=2字） | ①② 均返回 `422 CALIBRATED_PROMPT_INCOMPLETE` 且 `details.missingReasons` 精确命中，盘面零变动；③ 落盘 `calibrated` 且 Dart 本地预检与服务端判定 100% 一致 |
| **GE-02** | Item #803 防短文本误覆盖长完整版 | 后端 Vitest + Flutter Widget | 盘面已有 450 字完整标准；提交 120 字短稿（先 `confirmShrink: false`，后二次确认 `confirmShrink: true`） | 首次返回 `409 JOB_PROMPT_SHORT_OVERWRITE_BLOCKED` 含原/新字数，原标准不变；手机弹窗展示对比，显式确认后携带 `confirmShrink: true` 成功写入并保留原版于 `revisions` |
| **GE-03** | 双端并发乐观锁冲突（409） | 后端 Vitest + Flutter Widget | 手机加载 `v2`；桌面同时将同岗位存为 `v3`；手机携 `expectedVersion: 2` 提交保存与回滚 | 服务端在 `runSerialized` 内原子拦截返回 `409 JOB_PROMPT_VERSION_CONFLICT`（附 `currentVersion: 3`）；手机弹出冲突框，选加载最新则刷新为 `v3`，选强制覆盖则生成 `v4` 且 `v3` 留存历史 |
| **GE-04** | Item #573 多账号独立口径防串岗与防串样本 | 后端 Vitest | BOSS 配置 2 个账号（主号/副号）同名岗位 A/B，各含不同纠偏样本；拉取 `GET /job-prompts` 与调用 `POST /calibrate`（含恶意跨账号样本注入） | 列表输出 2 条独立 `entryKey`，各自 `feedbackSummary.items` 零交叉；注入跨账号样本调用 `calibrate` 遭 `400 FEEDBACK_JOB_MISMATCH` 拦截且不调用 LLM |
| **GE-05** | Item #611 单账号跨平台主画像无损收敛 | 后端 Vitest | 单账号模式下 BOSS 与智联同名在招岗存在旧单平台记录；手机读取并保存 | 列表聚合为单条 `all:title:...` 主画像并合并开放平台状态；保存后无损升级、继承关键词与最高版本号、归档旧单平台快照；已下架旧岗不拆裂在招主画像 |
| **GE-06** | AI 纠偏优化 HITL 零静默落盘 + 异步切岗防串写 | 后端 Vitest + Flutter Widget | 对岗位 A 发起 `calibrate`（自定义 stub 返回修订稿），返回前切到岗位 B / 或返回后点「放弃」/「采纳存草稿」/「采纳定稿」 | `calibrate` 完成后磁盘 `job-prompts.json` 字节完全不变；切岗后过期回包被 `TargetSnapshot` 静默丢弃；点放弃零变更；点采纳按选定态写入并记 `feedbackCount` 与 `revisionSummary` |
| **GE-07** | AI 优化异常降级矩阵（无样本 / 503 / 504 / 502） | 后端 Vitest + Flutter Widget | ① 0 样本且空 `extraHint`；② 无 LLM 返回 `503`；③ 模拟超时 `504`；④ 模型输出非 JSON `502` | ① 前端阻断不发空请求；②③④ 均返回对应结构化错误码，盘面零变动，手机保留草稿与 `extraHint` 并支持一键重试或手动编辑 |
| **GE-08** | 版本历史预览与二次确认无损回滚 | 后端 Vitest + Flutter Widget | 连续保存 `v1→v2→v3`，手机打开历史弹层预览 `v1`，二次确认回滚至 `v1` | 生成新版本 `v4`（正文与开放平台关键词恢复自 `v1`，摘要 `回滚至 v1`），`v3` 仍存在于 `revisions`；`batchesMutationEpoch` 递增；审计记 `job_prompt_rollback` 且零正文 PII |
| **GE-09** | 禁用平台彻底隐藏（Group B）+ `403` 不误吊销配对 | 后端 Vitest + Flutter Widget | 桌面配置 `disabledPlatforms=['liepin','51job']`，盘面含遗留猎聘词条；手机拉取、编辑并模拟 `403 PLATFORM_DISABLED_ON_DEVICE` | 响应与 UI 仅显示 BOSS/智联（列表芯片、编辑词卡、AI 建议词、历史预览 0 出现猎聘/51job）；保存不误删盘面隐藏平台遗留词；收到 `403 PLATFORM_DISABLED_ON_DEVICE` **不清空 PDF 缓存、不触发设备重配** |
| **GE-10** | 桌面 `autoPushConfig` 物理保护 & 非首版 404 门禁 | 后端 Vitest | ① 岗位已配 `autoPushConfig(enabled=true, 2位面试官)`，手机保存/定稿（并尝试在请求体夹带 `autoPushConfig: null`）；② 请求 `DELETE` / `sync-jobs` / `bind-from-history` / `generate` | ① `autoPushConfig` 与 `enabledAt` 水位线字节不变，手机仅显示只读开启徽章；② 4 个非首版路由全部返回 `404 ROUTE_NOT_FOUND` |
| **GE-11** | 智联单短词校验 Dart/TS 双端 100% 一致性 | Dart 单测 | 构造含空格多词、斜杠多词、白名单复合词（`C/C++`, `UI/UX`, `AC/DC`, `I/O`, `TCP/IP`）、学历/届别/城市噪音词（`硕士`, `27届`, `985`, `合肥`, `工程师`）测试向量 | Dart `inspectZhilianKeywords` 输出的 `hasIssues`、`issues`、`cleanedKeywords` 与 `src/shared/zhilian-keywords.ts` 100% 逐项一致 |
| **GE-12** | 外部租户中性化与审计/代码安全零泄漏 | 后端 Vitest + `security-audit.sh` + Dart 单测 | 设外部租户 `zhiyuOrigin`；核查 `health.tenant`、手机全量 ARB 文案、定稿 `@zp` 预填口令、审计日志 `mobile-calibration-audit.jsonl` | `scripts/security-audit.sh` 0 发现；`@zp` 预填口令与缺失 Bot 兜底零内部专名/北森/提成词汇且绝不自动发送；审计日志含 0 字符正文/手机号/候选人姓名 |
| **GE-13** | 旧版桌面插件降级 + 离线只读快照与 401 清零 | Flutter Widget + 状态单测 | ① `health.features` 不含 `'job_prompts'` 或返回 404/501；② 加载后电脑离线；③ 切电脑或收到 `401` | ① 展示升级引导卡，看简历与知遇无影响；② 展示离线只读快照且所有写按钮置灰禁用；③ 切电脑/退登/401 后内存快照立即归空 |
| **GE-14** | 6MB 生产规模性能门禁 & 宿主机零污染哨兵 | `perf-scale-gate.test.ts` + `vitest-global-setup.ts` | 2,000 候选人（~6.1MB `index.json`）+ 150 轮次下执行冷/热 `GET /batches` 与 `GET /job-prompts` 及 5 路并发 | 既有 Gate A（`<50ms`）/ Gate B（`<500ms`）/ Gate C（`<800ms`）/ Gate D（0 额外 `index.json` 解析）全绿；`GET /job-prompts` 热读 `<350ms` 且 0 额外 6MB 解析；宿主机真实 `session.json` 与 `talent-pool/index.json` 100% 字节不变 |
| **GE-15** | Flutter 静态检查 + 双视口（360px/390px）亮暗双语 UI 零溢出 | `flutter analyze` + `flutter test` | 在 `360×780` 与 `390×844` 视口分别渲染亮/暗主题与中/英双语的入口条、屏 A、屏 B（含软键盘弹起 `viewInsets.bottom=300`）、弹层 C、弹层 D | `flutter analyze` 0 error / 0 warning；全部 Widget 测试 0 `RenderFlex overflow`；主/Dock 按钮实测高度 `>= 44px` |

---

## 6. 里程碑拆分与验证 / 发布计划

### 6.1 研发里程碑（Stage 3 编码执行路径）

| 里程碑 | 核心交付物 | 退出验收标准 |
| :--- | :--- | :--- |
| **M1：桌面插件 Bridge 独立模块与单测** | `mobile-job-prompts-handler.ts`、`job-prompt-store.ts`（`expectedVersion` + 错误 `details`）、`schemas.ts`、`http-api.ts` 错误映射、`recruiting-mobile-bridge.ts` 薄接线、`src/host/index.ts` 1 行注入、`mobile-job-prompts-bridge.test.ts`、`perf-scale-gate.test.ts` 扩展 | `node scripts/pre-release-gate.mjs --mode hotfix-dist --fast` 100% 通过；GE-01~GE-10、GE-12、GE-14 全绿；4 上帝文件净增 0 行、`bin/` 0 改动、`59/59` 工具不变 |
| **M2：手机端网络 / 模型 / 校验工具 / 状态层** | `api.dart`（`put`）、`job_prompt_models.dart`、`job_prompt_quality.dart`、`zhilian_keywords.dart`、`line_diff.dart`、`job_prompt_handoff.dart`、`recruiting_api.dart`（含 403 防误吊销修复 & 105s AI 超时）、`job_prompts_state.dart`、`PendingChatNavigation` 中性兜底、`job_prompts_logic_test.dart` | `flutter analyze` 0 问题；`flutter test test/job_prompts_logic_test.dart` 全绿（含 GE-11、GE-12、GE-13 逻辑断言） |
| **M3：手机端 1:1 UI 与双语落地** | `job_prompts_entry_bar.dart`、`job_prompts_list_page.dart`、`job_prompt_detail_page.dart`、`job_prompt_calibrate_sheet.dart`、`job_prompt_history_sheet.dart`、`recruiting_batches_view.dart` 入口挂载、`app_en.arb` / `app_zh.arb` + `gen-l10n`、`job_prompts_ui_test.dart` | `flutter test` 全套（含既有 `recruiting_calibration_test.dart` 与新增 `job_prompts_ui_test.dart` 360px/390px 亮暗双语测试）全绿，0 溢出 |
| **M4：全量门禁与 Stage 4 Visual QA** | ① 桌面全量门禁：`node scripts/pre-release-gate.mjs --mode hotfix-dist --full` + `npm --prefix packages/dsh-plugin-recruiting run eval`；② 手机全量测试与真机/模拟器多场景截图（亮/暗 × 360/390 × 屏 A/B/弹层 C/D/降级/离线/冲突）；③ 移交 `UI设计师-Gemini` 完成 Stage 4 Visual QA 签收 | 零阻断项，全套测试与安全审计 0 发现，Visual QA 签收通过 |
| **M5：Gate 3 审批后双端联动发布与回滚预案** | 见 §6.2 灰度发布与秒级回滚执行清单 | 现网 100% 健康校验通过，双端版本号一致 |

### 6.2 Gate 3 上线顺序与秒级回滚预案

#### 上线顺序（严格先后端插件热更，后双端发 App）
1. **Step 1 · 桌面插件纯 `dist/` 热更（先上后端能力位）**：
   - 仅同步 `packages/dsh-plugin-recruiting/dist/`（**严禁同步 `bin/`**）至全部受控生产桌面节点（当前 7/7 节点），按红线经 `bash scripts/launch-dsh-clean.sh` 干净重启；
   - 逐台验收 `GET /recruiting-mobile/health` 返回 `features` 包含 `'job_prompts'`、且原 `batches` / `zhiyu` / `beisen` 接口健康无报错；
   - *此时老版手机 App（`1.2.11+18`）100% 无感兼容，零中断*。
2. **Step 2 · 手机端 Android + iOS 同版本号同步发布（`v1.2.12+19`）**：
   - 更新 `apps/mobile/pubspec.yaml` 至 `1.2.12+19`；
   - 构建签名 Android APK（`flutter build apk --release`）与 iOS IPA / 上传 App Store Connect TestFlight（同版本号 `1.2.12` / build `19`）；
   - 通过 `scripts/publish-mobile-release.sh --version 1.2.12 --build 19 --android-apk <apk> --ios-mode testflight --testflight-url <url>` 校验哈希并原子发布至公网 `version.json`（先 `--dry-run` 演练再实发）；
   - 冒烟验证：已热更桌面机正常读写/AI Diff/回滚/定稿移交 `@zp`；未热更旧桌面机触发友好升级降级卡且看简历/知遇不受影响。

#### 秒级回滚方案
- **桌面插件热更回滚（< 30s）**：将受控节点 `dist/` 切回热更前备份快照并执行 `bash scripts/launch-dsh-clean.sh` 重启；重启后 `health.features` 不再包含 `'job_prompts'`，已升级至 `v1.2.12+19` 的手机 App 自动优雅降级为「电脑端插件需升级」卡片，**不影响手机端看简历、校准打标、推知遇与 24×7 知遇工作台**；
- **手机端发布回滚（< 60s）**：将公网发布目录 `version.json` 恢复至 `1.2.11+18` 备份指针（不强制拉低已安装用户），TestFlight 停止 `1.2.12 (19)` 外部测试分发即可。
