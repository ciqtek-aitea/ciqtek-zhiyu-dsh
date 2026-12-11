# Item #193（模块 A）需求与技术方案设计：校准台双端 3 项联动升级

- **文档阶段**：Stage 1（PRD 需求规格）+ Stage 2（Tech Spec 技术方案）合并评审稿（供 Gate 1/2 审批）
- **状态**：待主人审批（本轮仅输出设计文档，严禁改动业务代码、严禁 `git commit`）
- **覆盖范围**：DSH 桌面端校准台（`@ciqtek/dsh-plugin-recruiting` Client）+ 插件后端（Host / Mobile Bridge）+ 手机端 Flutter App（`apps/mobile`，目标发版 `v1.2.6+13`）
- **日期**：2026-12-11
- **关联基线**：
  - 既有桌面校准台架构：`packages/dsh-plugin-recruiting/src/client/components/{ReviewWorkbench,RecruitingReviewTab,Modals}.tsx`
  - 既有推送与直推/同日补推基线：`commit e406cd5`（`zhiyu-client.ts` / `zhiyu-push-service.ts` / `http-api.ts` / `recruiting-mobile-bridge.ts`）
  - 既有手机端校准台：`docs/01-mobile-calibration-prd.md`、`docs/02-mobile-calibration-tech-spec.md`、`apps/mobile/lib/ui/{recruiting_batches_view,candidate_resume_page,resume_attachment_viewer_page,zhiyu_push_sheet}.dart`

---

## 1. 背景、目标与范围总览

### 1.1 业务痛点与 3 项联动升级目标

当前桌面端与手机端校准台已完成「审阅 → 校准 → 核验原件 → 推送知遇」主闭环，但在 HR 日常高频作业中暴露出 3 个明显断层：

| 编号 | 升级模块 | 现有痛点 | 目标态（Done 定义） |
| :--- | :--- | :--- | :--- |
| **A1** | **推送知遇支持「编辑推荐岗位」（跨岗推荐）** | 候选人在 A 岗位被筛出，HR 判断其更匹配 B 岗位时，改批次标题也无法改写发往知遇的 `context.title`/`context.key`，且同轮推送可能被自动 `appendTo` 塞进 A 岗旧批或触发 409 冲突。 | 桌面端与手机端推送弹窗均支持编辑「推荐岗位」（默认回填原岗位，支持自由输入 + 已配置/在招岗位下拉联想，未手改标题时自动联动标题）；后端显式接收 `recommendedJobTitle`，仅改写发往知遇的 `batch.context` 与 `candidates[].context`、自动派生跨岗独立 `sourceRunId` 建新批（禁止 `appendTo` 混批）、自动附原平台原岗位溯源备注，**严禁篡改本地 `round.jobContext`**。 |
| **A2** | **双端拉齐「多面试官发起筛选」体验** | 桌面端 `Modals.tsx` 仅存 `Set<string>`，搜索第二位面试官时前一位从列表消失、看不见已选人与部门/工号且无法一键移除；手机端 `zhiyu_push_sheet.dart` 同样缺少顶部已选胶囊栏；且空关键词查面试官返回空列表导致体验割裂。 | 双端统一维护有序 `Map<userId, ZhiyuReviewer>`，顶部固定「已选面试官 (N)」胶囊栏（姓名/部门/工号 + 一键 `×` 移除），支持连续多次检索累加选中不丢失，并提供明确多选提示与空输入最近常用/默认推荐（已授权态）。 |
| **A3** | **手机端点击候选人直达附件简历原件（对齐桌面端）** | 手机端点击列表候选人先落在线文本页，需二次点击才能进全屏 PDF 页，且进入后丢失顶部 `N/M` 切人栏与底部 `同意/淘汰/捞回/推知遇` 操作栏；快速切人时现有无界 `_pageFutures` 强引用 PNG 字节存在 OOM 与句柄泄漏风险。 | 点击具备已核验 PDF/图片原件的候选人直接默认呈「附件原件」阅读态（0 二次点击），同屏常驻顶部 `返回 + N/M + 上一位/下一位` 与底部校准/推知遇操作栏，提供轻量切换标签（`附件原件 \| 文本与AI摘要`）；采用单活控制器 + 5 页滑窗 LRU + `MemoryImage.evict()` + 原生句柄严格释放防 OOM；无原件或 Word 原件自动优雅回退文本与安全提示。 |

### 1.2 架构红线与不变量（Non-Negotiable Invariants）

1. **策略 2（严格原件模式）不松动**：所有推知遇路径仍强制执行本人附件原件存在性、1B~30MB 体积、实时 SHA-256 一致性校验、`visualReviewed: true`、禁止 `chatContacts`、`confirmedByUser: true` 及退出码 4 未知态永久锁死。
2. **本地轮次数据零污染**：跨岗推荐绝不修改磁盘 `rounds/<roundId>.json` 的 `round.jobContext` 或同轮其他候选人的 `jobTitle`/`jobKey`。
3. **手机端零泄密红线不降级**：嵌入式附件原件阅读器 100% 延续零分享/保存/导出、对角员工姓名+日期水印、前后台切换立即覆盖纯色隐私遮罩、30 MiB 硬上限、ETag/304 沙盒缓存与后台 >5 分钟自动清盘。
4. **公网网关与 `relay-agent` 零破坏兼容**：本轮 **无需改动公网 `relay-gateway` 容器与 `relay-agent` 路由重写逻辑**（既有 `/__dsh_bots/recruiting/*` → `/recruiting-mobile/*` 透传已覆盖），新增响应字段全部向后兼容。

---

## 2. 用户旅程与核心交互流

### 2.1 A1 + A2 桌面端/手机端跨岗 + 多面试官推送旅程

```mermaid
flowchart LR
  S1["HR 在校准台审阅候选人\n(原筛出岗位: 光学工程师)"] --> S2["点击「推知遇」打开确认弹窗"]
  S2 --> S3["推荐岗位默认回填「光学工程师」\n不跨岗直接跳过（零打扰）"]
  S2 --> S4["跨岗场景：输入或下拉选择\n「精密机械工程师」"]
  S4 --> S5{"用户是否手改过\n批次标题？"}
  S5 -- "否" --> S6["自动联动更新批次标题\n并展示跨岗溯源提示条"]
  S5 -- "是" --> S7["保留用户手改标题\n提示未覆盖自定义标题"]
  S6 & S7 & S3 --> S8["面试官区：查看/点选常用或搜索第 1 位\n顶部固定胶囊栏实时出现「已选 (1)」"]
  S8 --> S9["清空/换词搜第 2 位累加勾选\n胶囊栏显示「已选 (2)」，随时点 × 移除"]
  S9 --> S10["点击「确认推送至知遇」"]
  S10 --> S11{"是否跨岗？"}
  S11 -- "否" --> S12["走既有逻辑：\n真实轮次同日 auto-append / 跨日拆批"]
  S11 -- "是" --> S13["强制派生独立 xjob sourceRunId\n改写知遇 context.title & key\n自动附原渠道原岗位溯源备注\n本地 round.jobContext 零修改"]
```

### 2.2 A3 手机端「原件直达 + 连续高效审阅」旅程

```mermaid
flowchart TD
  L["校准台候选人列表"] -->|点击候选人| C{"是否具备已核验\nPDF / 图片原件？"}
  C -- "是（PDF / Image）" --> V1["默认进入「附件原件」阅读态\n(0 二次点击)"]
  C -- "否（无原件 / Word）" --> V2["自动优雅回退「文本与AI摘要」态\n展示缺原件或 Word 反泄密提示条"]
  V1 <-->|"轻点顶部标签\n附件原件 | 文本与AI摘要"| V2
  V1 & V2 -->|"顶部「上一位 / 下一位」"| SW["切人状态机：\n1. 中止在途下载\n2. evict 旧文档页位图\n3. close 原生 PDF 句柄\n4. 按新候选人自动判定默认视图"]
  V1 & V2 -->|"底部常驻操作栏"| ACT["同意 / 淘汰 / 捞回 / 推知遇\n（无需退出阅读页）"]
```

---

## 3. 后端架构收口与精确 API / Schema 契约

### 3.1 架构收口：统一桌面 HTTP、手机 Bridge 与 Bot 工具单一真源

**代码深度审查发现**：
- 目前桌面端 `POST /api/recruiting/zhiyu/push`（`packages/dsh-plugin-recruiting/src/host/http-api.ts:1455`）调用 `zhiyuPushService.executePushForHttp(parsed)`；
- 而手机端 `POST /recruiting-mobile/zhiyu/push`（`packages/dsh-plugin-recruiting/src/host/services/recruiting-mobile-bridge.ts:660`）仍调用旧的独立函数 `executeZhiyuPush(...)`（`http-api.ts:736`），存在两处缺陷：
  1. 缺失 `ZhiyuPushService` 的猎聘别名归一化（`lp_* ↔ user:*`）、跨事务 canonical `pushState` 合并与多账号动态 `resolveChannelAccount`；
  2. 手机端在 `candidate.roundId == null` 时曾拼装 `'mobile-direct-<uid>'` 绕过 `isDirectPushRoundId('direct-push-...')` 判定。

**收口方案**：
1. 在 `RecruitingMobileBridgeOptions` 中新增可选依赖 `zhiyuPushService?: ZhiyuPushService` 与 `jobPromptStore?: JobPromptStore`（在 `src/host/index.ts:304` 实例化时传入；未传入时内部按现有 `configStore/talentPoolStore/captureBatchStore/zhiyuClient` 自动构造默认 `ZhiyuPushService`，保证既有单测 100% 兼容）；
2. `POST /recruiting-mobile/zhiyu/push` 统一改走 `this.zhiyuPushService.executePushForHttp(parsed)`；
3. `isDirectPushRoundId(roundId)` 同步兼容 `direct-push-` 与历史 `mobile-direct-` 前缀；手机端新代码当 `candidate.roundId == null` 时直接传 `roundId: null`，由后端统一生成 `direct-push-<platform>-<hash>`；
4. 保留 `http-api.ts` 导出的 `executeZhiyuPush` 作为薄包装委托给 `ZhiyuPushService`（或标记 `@deprecated` 并透传新字段），避免破坏外部单测导入。

### 3.2 A1 跨岗推送请求与事务 Schema 变更

#### 3.2.1 统一请求字段（全链路一致）

影响文件：
- `packages/dsh-plugin-recruiting/src/host/http-api.ts`（`pushBatchBodySchema`）
- `packages/dsh-plugin-recruiting/src/host/services/zhiyu-push-service.ts`（`HttpPushBatchInput` / `BotPushBatchInput`）
- `packages/dsh-plugin-recruiting/src/host/services/zhiyu-client.ts`（`PushBatchParams`）
- `packages/dsh-plugin-recruiting/src/host/tools.ts` & `src/host/dsh-plugin.ts`（`zhiyuPushInputSchema` & `recruit_zhiyu_push` 参数描述）
- `packages/dsh-plugin-recruiting/src/client/types.ts`（`PushBatchRequest`）
- `apps/mobile/lib/core/recruiting_models.dart`（`ZhiyuPushRequest`）

新增可选字段定义：

```ts
// Zod Schema 增量（pushBatchBodySchema & zhiyuPushInputSchema）
recommendedJobTitle: z.string().trim().min(1).max(200).optional(),
recommendedJobKey: z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine((v) => !v.includes('\0') && !v.includes('..') && !v.includes('/') && !v.includes('\\'), {
    message: 'recommendedJobKey 包含非法路径字符'
  })
  .optional(),
// A2 同步携带所选面试官名片快照，供后端沉淀「最近常用面试官」（可选，不影响鉴权与校验）
reviewerProfiles: z
  .array(
    z.object({
      userId: z.string().trim().min(1),
      name: z.string().trim().min(1),
      department: z.string().default(''),
      title: z.string().default(''),
      employeeNo: z.string().default('')
    })
  )
  .max(20)
  .optional()
```

> **字段职责边界说明**：
> - `jobTitle`（既有字段）：仅表示来源岗位 / 无轮次直推时创建本地 `direct-push-*` 轮次的基准岗位名，语义不变；
> - `recommendedJobTitle`（新增显式字段）：表示 HR 在推送确认框中指定的「发往知遇的推荐目标岗位」。当为空或归一化后与原岗位一致时，系统按**非跨岗**处理，行为与旧版 100% 一致。

#### 3.2.2 跨岗判定、`effectiveContext` 与防 409 算法（`zhiyu-client.ts`）

```ts
export function normalizeJobTitleForComparison(title: string | null | undefined): string {
  return (title ?? '').trim().replace(/\s+/g, ' ').toLowerCase()
}

export function buildCrossJobContextKey(platform: PlatformId, recommendedJobTitle: string): string {
  const norm = normalizeJobTitleForComparison(recommendedJobTitle)
  const hash12 = createHash('sha256').update(norm || recommendedJobTitle.trim()).digest('hex').slice(0, 12)
  return `xjob-${platform}-${hash12}`
}

export function buildCrossJobDerivedSourceRunId(
  roundId: string,
  effectiveContextKey: string,
  requestId: string,
  now: Date = new Date()
): string {
  const jobHash8 = createHash('sha256').update(effectiveContextKey).digest('hex').slice(0, 8)
  const beijingYYYYMMDD = formatBeijingCompactDate(now)
  const requestIdTail8 = extractSafeRequestIdTail8(requestId)
  return `${roundId}-xjob-${jobHash8}-${beijingYYYYMMDD}-${requestIdTail8}`
}
```

**核心分支与不变量（`ZhiyuClient.pushBatch`）**：

1. **来源岗位解析（只读，绝不回写 `round.jobContext`）**：
   - `sourceJobTitle = round.jobContext.title.trim()`；
   - `sourceJobKey = round.jobContext.key.trim()`；
   - 若单人跨岗且 `round` 是合成直推轮次、候选人自身带 `candidate.jobTitle`，溯源优先展示 `candidate.jobTitle || sourceJobTitle`。
2. **跨岗判定**：
   - `cleanRecommendedTitle = params.recommendedJobTitle?.trim() || ''`；
   - `isCrossJob = Boolean(cleanRecommendedTitle && normalizeJobTitleForComparison(cleanRecommendedTitle) !== normalizeJobTitleForComparison(sourceJobTitle))`；
   - 当 `isCrossJob === true`：
     * `effectiveJobContext.title = cleanRecommendedTitle`；
     * `effectiveJobContext.key = params.recommendedJobKey?.trim() || buildCrossJobContextKey(params.platform, cleanRecommendedTitle)`；
     * `effectiveJobContext.recruitmentType = round.jobContext.recruitmentType`（透传，若存在）。
   - 当 `isCrossJob === false`：
     * `effectiveJobContext = { key: round.jobContext.key, title: round.jobContext.title, ...(recruitmentType) }`。
3. **显式冲突拦截（严禁跨岗 `appendTo`）**：
   - 若 `isCrossJob && explicitAppendTo`（调用方显式同时传了跨岗目标岗位与原岗 `appendTo`），立即在任何网络调用前抛出：
     `ZhiyuClientError('CROSS_JOB_APPEND_FORBIDDEN', '跨岗推荐禁止追加至原岗位批次，请以独立新批推送。', { status: 400 })`。
4. **`sourceRunId` / `sourceBatchId` / `appendTo` 决策顺序**：
   - **分支 1（精确 `requestId` 幂等重试，`existingTx` 存在）**：
     原样恢复 `existingTx.sourceRunId`、`existingTx.sourceBatchId`、`existingTx.title`、`existingTx.appendTo`、`existingTx.effectiveJobContextKey`、`existingTx.recommendedJobTitle`；
   - **分支 2（`isCrossJob === true`，新建独立跨岗批）**：
     * `resolvedAppendTo = null`（**绝对禁止**触发同日 `auto-append`）；
     * `sourceRunId = buildCrossJobDerivedSourceRunId(round.roundId, effectiveJobContext.key, requestId, nowDate)`；
     * `sourceBatchId = ${params.platform}-${sourceRunId}`；
     * `title = params.title?.trim() || '${platformLabel(params.platform)}-${effectiveJobContext.title}-${round.roundId}'`；
   - **分支 3（`explicitAppendTo` 存在且非跨岗）**：沿用既有逻辑；
   - **分支 4（`isDirectPushRoundId(round.roundId)` 且非跨岗）**：沿用 `buildDatedDerivedSourceRunId`；
   - **分支 5（真实轮次且非跨岗，北京时间同日 `auto-append`）**：
     **关键加固**：过滤 `matchingSucceeded` 时必须排除历史跨岗事务，即增加条件：
     ```ts
     !item.isCrossJob &&
     (!item.recommendedJobTitle ||
       normalizeJobTitleForComparison(item.recommendedJobTitle) ===
         normalizeJobTitleForComparison(round.jobContext.title))
     ```
     防止同日先跨岗推了 B 岗、再正常推 A 岗时误把 A 岗人选追加进 B 岗批次！
5. **发往知遇 `screening_upload_batch` 载荷改写**：
   - `batch.context = effectiveJobContext`；
   - `batch.candidates[i].context = effectiveJobContext`；
   - **本地文件校验**：`configStore.writeRound` 在整个推送流程中**只更新候选人 `pushState`**，绝不触碰 `round.jobContext` 及其他候选人记录。
6. **跨岗溯源备注自动附加（防重复拼接 + 长度保护）**：
   - 当 `isCrossJob === true` 时：
     * **`reportMarkdown`**：
       - 若未传自定义 `reportMarkdown`，`buildDefaultReportMarkdown(round, selectedCandidates, effectiveJobContext, { isCrossJob, sourceJobTitle })` 生成：
         ```markdown
         # LIEPIN 寻聘初筛批次（<roundId>）

         - 推荐目标岗位：<recommendedJobTitle>（<effectiveContext.key>）
         - 跨岗来源溯源：原渠道「猎聘」筛出岗位为「<sourceJobTitle>」，经 HR 评估跨岗推荐至「<recommendedJobTitle>」
         - 拟推送人数：<N>
         - 附件策略：严格本人原件模式（已核 SHA-256）
         ```
       - 若传入了自定义 `reportMarkdown`（例如手机端推荐理由输入框），且正文不包含 `【跨岗推荐溯源】`，自动在末尾附加：
         `\n\n> 【跨岗推荐溯源】原平台：${platformLabel}｜原筛出岗位：${sourceJobTitle} → 推荐目标岗位：${recommendedJobTitle}`。
     * **`candidates[i].reason`**：
       - 取候选人原理由 `baseReason = (candidate.draftReason || candidate.summary || '符合岗位要求').trim()`；
       - 拼接溯源后缀 `const crossJobSuffix = ' 【跨岗来源：原' + platformLabel + '「' + candSourceJob + '」岗位筛出，跨岗推荐至「' + effectiveJobContext.title + '」】'`（仅当 `baseReason` 不包含 `【跨岗来源：` 时附加）；
       - 安全截断到 10,000 字符上限时，**保留 `crossJobSuffix` 完整不被截断**：`baseReason.slice(0, Math.max(0, 10000 - crossJobSuffix.length)) + crossJobSuffix`。

#### 3.2.3 `PushTransaction` 持久化 Schema 增量（完全向后兼容）

在 `packages/dsh-plugin-recruiting/src/shared/types.ts` 与 `src/shared/schemas.ts`（`pushTransactionSchema`）新增 4 个可选字段：

```ts
isCrossJob?: boolean
sourceJobTitle?: string | null
recommendedJobTitle?: string | null
effectiveJobContextKey?: string | null
```

`MobileCalibrationAuditEntry`（`0600 mobile-calibration-audit.jsonl`）仍严守 **0 PII** 红线：仅可新增布尔字段 `isCrossJob?: boolean`（不写候选人姓名、简历、推荐理由或自定义文本）。

### 3.3 A1 岗位联想列表接口契约（桌面 + 手机零新增网关路由）

| 端 | 接口 | 数据来源与结构 |
| :--- | :--- | :--- |
| **桌面端** | 既有 `GET /api/recruiting/job-prompts` | 直接复用 `RecruitingReviewTab` 已拉取的 `effectiveAvailablePromptJobs: AvailableJobOption[]`（已聚合 `saved` 已配置主画像 + `live_*` 在招岗 + `archived` 历史同步岗 + `talent_pool` 本地留痕岗），按 `jobStatus: active > unknown > offline`、`hasPrompt` 优先排序去重后传给 `PushPreviewModal`。打开推送弹窗时若尚未拉取则静默触发一次 `refreshJobPrompts(false)`（0 外网 CLI 调用，毫秒级本地读盘）。 |
| **手机端** | 既有 `GET /__dsh_bots/recruiting/batches` → `GET /recruiting-mobile/batches` | 在响应 `data` 中保留既有 `jobs: string[]`（不污染列表筛选下拉），**新增可选字段** `recommendedJobOptions?: RecommendedJobOption[]`：由 `RecruitingMobileBridge` 调用 `jobPromptStore.listAvailableJobs({ talentPoolStore })` 合并 `jobs` 去重（按规范化岗位名去重，保留 `active` 与 `hasPrompt` 状态，上限 100 条）。旧版桌面端无此字段时，Flutter 端优雅回退使用 `state.jobs`。 |

`RecommendedJobOption` JSON 契约：

```json
{
  "jobTitle": "精密机械工程师",
  "jobKey": "liepin:68492011",
  "jobStatus": "active",
  "hasPrompt": true,
  "source": "saved"
}
```

### 3.4 A2 面试官检索与空输入常用推荐契约

#### 3.4.1 后端 `GET /api/recruiting/zhiyu/reviewers` 与 `GET /recruiting-mobile/zhiyu/reviewers`

- **鉴权不变**：无论 `q` 是否为空，必须先检查 `zhiyuClient.getAuthStatus(false)`；未授权一律返回 `401 ZHIYU_AUTH_REQUIRED`（确保双端授权引导卡正常触发）。
- **当 `q.trim().length > 0`**：调用既有 `zhiyuClient.searchReviewers(q, page)`，返回 `{ ok: true, data: { reviewers, source: 'search' } }`（完全兼容旧版只读 `data.reviewers` 的客户端）。
- **当 `q.trim().length === 0`（空输入默认/常用推荐）**：
  - 不再无意义返回空并让前端误判“未找到匹配面试官”；
  - 从 `ConfigStore` 读取 `<workbenchDir>/recent-reviewers.json`（`0600` 权限，schema 见下），按 `useCount` 与 `lastUsedAt` 综合排序返回最多 12 位最近常用面试官：`{ ok: true, data: { reviewers: recentList, source: 'recent' } }`；
  - 若本地尚无历史记录，返回 `{ ok: true, data: { reviewers: [], source: 'recent' } }`，前端据此展示温和的搜索引导而非“无匹配结果”错误态。
- **最近常用面试官沉淀时机**：
  - 每次 `POST /api/recruiting/zhiyu/push` 或 `POST /recruiting-mobile/zhiyu/push` 推送成功（`status === 'succeeded'`）后，后端依据本次请求传入的 `reviewerProfiles`（按 `reviewerIds` 白名单过滤）原子更新 `<workbenchDir>/recent-reviewers.json`（上限保留 30 人，单条仅含 OneID 组织名片 `userId / name / department / title / employeeNo / lastUsedAt / useCount`，无候选人 PII）。
  - 电脑端与手机端天然共享同一份常用面试官列表！

---

## 4. 桌面端与移动端 UI 交互结构设计

### 4.1 桌面端 `PushPreviewModal`（`packages/dsh-plugin-recruiting/src/client/components/Modals.tsx`）

#### Props 升级

```ts
export interface PushPreviewModalProps {
  // ...既有 props 保持不变
  availableJobOptions?: AvailableJobOption[]
  onConfirmPush: (payload: {
    reviewerIds: string[]
    reviewerProfiles: ZhiyuReviewer[]
    title: string
    recommendedJobTitle?: string
    recommendedJobKey?: string
  }) => Promise<void>
}
```

#### 弹窗自上而下结构（宽 680px，max-h 86vh，内部滚区 + 固定底栏）

1. **头部**：`推送至知遇平台 · 人工预览确认` + 演练模式徽标（如有）+ 关闭按钮。
2. **区段 0：推荐岗位与批次标题（2 列网格，A1 核心升级）**：
   - **推荐目标岗位（Combobox：可自由输入 + 下拉联想）**：
     * 单轮次推送：默认回填原 `jobTitle`；
     * 跨多轮次推送（`isMultiRound`）：默认留空，placeholder 为 `保持各原岗位分批推送，或输入统一目标岗位跨岗推荐…`；
     * 聚焦或键入时弹出受控联想列表（最多展示 8 条，键盘 `↑/↓/Enter/Esc` 支持）：优先展示在招（`在招` 绿点）与已配主画像（`已配画像` 标签）岗位，支持按中文/拼音关键字包含过滤；点击选项立即回填 `recommendedJobTitle` + 关联 `recommendedJobKey`；
     * 跨岗状态反馈：当 `isCrossJob === true` 时，下方展示一行暖色/强调色溯源条：
       `跨岗推荐：原「光学工程师」→「精密机械工程师」· 将自动新建独立知遇批次并附原岗位溯源备注` + 右侧 `[恢复原岗位]` 按钮；
   - **知遇筛选批次标题**：
     * 维护 `titleManuallyEdited` 布尔状态：
       - 用户直接编辑标题框 → 置 `true`；
       - 修改推荐岗位且 `!titleManuallyEdited` → 自动同步为 `${platformDisplayLabel(platform)}-${effectiveJobTitle}-${roundId}`（多轮且指定统一跨岗时为 `${platformDisplayLabel(platform)}-${effectiveJobTitle}-跨岗推荐`）；
       - 若 `titleManuallyEdited === true`，修改岗位不覆盖标题，下方显示 11px 提示 `已保留手动修改的批次标题`。
   - **来源岗位与轮次（只读元信息条）**：展示 `原轮次 roundId`（多轮展示自动分批明细），确保 HR 清楚本地来源轮次不会被改写。
3. **区段 1：待推送候选人清单（保留既有 SHA-256 核验表格）**：
   - 跨岗时在表格标题旁附加微型标签 `目标岗：精密机械工程师`，推荐理由预览列展示将自动附加的跨岗来源提示（悬停可看全文）。
4. **区段 2：多面试官检索与已选胶囊栏（A2 核心升级）**：
   - **标题行**：`2. 检索并指定知遇业务面试官（支持多选联合筛选 · 同名强区分）` + 右侧提示 `可连续搜索添加多位（最多 20 位）`。
   - **固定「已选面试官 (N)」胶囊栏**（位于搜索框上方，独立于下方结果滚动区）：
     * `selectedReviewers: Map<string, ZhiyuReviewer>`；
     * `N === 0`：浅灰虚线容器显示 `尚未选择面试官 — 支持点选下方常用推荐，或连续输入多位姓名累加勾选`；
     * `N >= 1`：展示 `已选面试官 (N)` + 右侧 `清空全部`（`N >= 2` 时可见）+ 自动换行胶囊列表：
       - 每个胶囊：`[姓名] [部门·工号] [×]`（如 `王磊 · 量子计算研发部 · CQ0182 ×`），hover title 展示 `职位 · OneID: <short>`；点击 `×` 立即从 Map 移除。
   - **检索框**：`placeholder="输入姓名 / 部门 / 工号连续检索多位 OneID 面试官…"` + 右侧一键清空 `×` 按钮（便于搜完第一位一键清词搜第二位）。
   - **结果列表区（`max-h-[168px]`）**：
     * 空输入 + 已授权：展示 `最近常用面试官` 分组标题 + 列表（无历史记录时显示温和引导，不报“未找到”）；
     * 有关键词：展示 `搜索结果（可多选，已选不随切词丢失）`；
     * 每一行勾选状态绑定 `selectedReviewers.has(r.userId)`，点击行或复选框均写入/移除完整 `ZhiyuReviewer` 对象；
     * 递增 `searchSeqRef` 丢弃过期异步返回，防止快输入慢响应错乱。
5. **底栏 CTA**：
   - `确认推送至知遇（${candidates.length} 人 · ${selectedReviewers.size} 位面试官）`（无候选人或已选 0 人或提交中时禁用）。

### 4.2 手机端 `ZhiyuPushSheet`（`apps/mobile/lib/ui/zhiyu_push_sheet.dart`）

保持 22px 圆角 BottomSheet（`maxHeight = screenHeight * 0.78`），自上而下结构：

1. **Header**：标题 + 副标题 + 关闭按钮。
2. **SHA-256 已核验原件证明卡**（保留既有绿色卡片）。
3. **未授权拦截卡**（`ZHIYU_AUTH_REQUIRED` 保留既有逻辑，未授权时隐藏表单）。
4. **表单区（已授权）**：
   - **① 推荐目标岗位（A1 新增，置于批次标题上方）**：
     * 标签：`推荐目标岗位` + 右侧状态（同原岗时显示 `同原岗`；跨岗时显示强调胶囊 `跨岗推荐` + `恢复原岗` 轻链）；
     * `TextField`（`_recommendedJobCtrl`，默认回填 `candidate.jobTitle ?? ''`，右侧带清空/下拉展开图标）；
     * 聚焦或输入时下方内联展开紧凑联想选项（最多展示 6 条，可点击直接回填并收起，数据来自 `recruitingBatchesProvider.recommendedJobOptions`，兼容回退 `state.jobs`；每项显示岗位名 + `在招` 小标签）；
     * 跨岗时展示一行紧凑溯源提示：`原「A岗」→「B岗」，将自动建独立知遇批并附来源备注`。
   - **② 知遇批次标题（联动更新）**：
     * 维护 `_titleManuallyEdited` 标志：修改推荐岗位且未手改时，自动联动更新为 `'$effectiveJob · $mm-$dd 手机推荐'`；
     * 用户手改 `_titleCtrl` 时置 `_titleManuallyEdited = true`，绝不反向覆盖。
   - **③ 选择面试官 + 固定已选胶囊栏（A2 升级）**：
     * 状态升级为 `final Map<String, ZhiyuReviewer> _selectedReviewers = {};`；
     * **固定「已选面试官 (N)」胶囊区**（紧贴搜索框上方，`Wrap` 紧凑排布）：
       - 展示每个已选人：`姓名 · 部门/工号` + `×` 删除图标；
       - 未选时展示 1 行轻提示：`支持连续搜索累加多位面试官共同筛选`；
     * 搜索框右侧补齐一键清空 `×` 按钮；
     * 空关键词时：若后端返回 `source == 'recent'` 且非空，展示小标题 `最近常用面试官`；若为空，展示温和引导 `输入姓名、部门或工号搜索（可连续多选）` 而非“未找到匹配的 OneID 面试官”；
     * 递增 `_searchSeq` 过滤过期搜索响应。
   - **④ 推荐理由预览（保留既有 `_noteCtrl`）**：
     * 跨岗时在文本框下方以只读小字提示：`提交时将自动在末尾附加原平台与原岗位溯源备注`。
5. **Footer CTA**：
   - 文案升级：`确认推送至知遇`（已选 ≥ 2 位时显示 `确认推送至知遇（${_selectedReviewers.length} 位面试官）`）；
   - 请求体：`ZhiyuPushRequest` 传递 `roundId: cand.roundId`（为空传 `null` 不再硬造 `mobile-direct-*`）、`recommendedJobTitle`（跨岗时传）、`recommendedJobKey`（若从联想选中）、`reviewerProfiles`（用于沉淀常用面试官）。

### 4.3 手机端 `CandidateResumePage` 原件直达重构（A3 核心设计）

#### 4.3.1 组件拆分与复用架构

为避免 `CandidateResumePage` 与独立 `ResumeAttachmentViewerPage` 维护两套 PDF 渲染与安全代码，抽离共享核心：

- **新增 `apps/mobile/lib/ui/attachment_reader_controller.dart`**（或与组件同目录）：
  负责单活下载流、generation 防竞态、原生 PDF 句柄开关、5 页滑窗 LRU + `MemoryImage.evict()`、缩放/双指/双击状态、当前页码计算；
- **新增 `apps/mobile/lib/ui/embedded_attachment_reader.dart`**：
  纯阅读器表面组件（流式进度条+取消、错误重试、30MB 超限提示、图片/PDF 渲染、对角防泄密水印、底部紧凑浮动缩放/页码胶囊，**0 分享/保存/导出按钮**）；
- **既有 `ResumeAttachmentViewerPage`**：重构为薄壳页面（深色顶栏 + 安全条 + `EmbeddedAttachmentReader`），保持所有既有 `resume_attachment_viewer_test.dart` 用例与路由 100% 兼容！

#### 4.3.2 `CandidateResumePage` 三段式页面结构（360px 窄屏安全验证）

```text
┌────────────────────────────────────────────────────────┐
│ ‹ 校准台   3/18                    [ 上一位 ] [ 下一位 ] │  ← 48px 顶部常驻导航栏（保留）
├────────────────────────────────────────────────────────┤
│ 陆冰冰  86 推荐        [ 附件原件 | 文本与AI摘要 ]       │  ← 42px 紧凑身份 + 分段切换条
├────────────────────────────────────────────────────────┤
│  🔒 仅限企业内部加密查阅 · 禁止截屏外传 · 304 缓存       │  ← 24px 细安全提示条（仅原件态）
│                                                        │
│             ┌──────────────────────────┐               │
│             │   PDF / 图片 原件画布     │               │  ← Expanded 主阅读区
│             │   (含对角员工+日期水印)    │               │    (默认进入，0 二次点击)
│             │   支持双指缩放 / 双击 2x  │               │
│             └──────────────────────────┘               │
│                  [ 1/3 · − 100% + ]                    │  ← 原件区右下/底部半透明浮胶囊
├────────────────────────────────────────────────────────┤
│  [ ✓ 同意 ]        [ ✕ 淘汰 / ↺ 捞回 ]     [ 推知遇 ]   │  ← 64px 底部常驻操作栏（保留）
└────────────────────────────────────────────────────────┘
```

#### 4.3.3 状态切换与边界交互细则

1. **初始默认模式判定函数 `resolveDefaultMobileDetailMode(CandidateAttachmentInfo att)`**：
   - `att.hasVerifiedOriginal && (att.displayKind == AttachmentDisplayKind.pdf || att.displayKind == AttachmentDisplayKind.image)` → `CandidateDetailMode.attachment`；
   - 其他情况（`none` 无原件 或 `word` 需防泄密提示）→ `CandidateDetailMode.textAndAi`。
2. **无附件原件 / Word 原件优雅回退**：
   - `displayKind == none`：顶部不显示可点的 `附件原件` 分段（改为紧凑灰标 `仅在线简历`），默认渲染完整在线简历 + AI 摘要 + 既有 `_AttachmentEntryCard` 缺原件提示条；
   - `displayKind == word`：默认进入 `textAndAi`，顶部保留分段标签 `原件说明 | 文本与AI摘要`（或通过 `_AttachmentEntryCard` 查看 Word 反泄密说明），明确告知禁止唤起第三方 App 打开 Word 以防 PII 外泄。
3. **并行预热详情数据**：
   - 打开候选人详情时，即使默认处于 `attachment` 态，后台仍同时发起 `getCandidateDetail(uid)`（轻量 JSON），这样 HR 轻点 `文本与AI摘要` 时 **0 等待秒切**，且不关闭当前已下载的沙盒 PDF 文件；
   - 切回 `attachment` 态时，若当前 `_cachedFile` 仍在沙盒中直接秒复显；若从 `textAndAi` 点击 `[1]` AI 证据引用，仍平滑滚动高亮对应在线简历段落。
4. **360px 窄屏零溢出约束**：
   - 顶部第二行采用 `Row`: 左侧 `Expanded` 放 `姓名`（`maxLines: 1, overflow: TextOverflow.ellipsis`）+ 可选微型分值徽标；右侧 `Flexible(flex: 0)` 放紧凑分段胶囊（`原件` / `文本与AI`，字号 `11.5px`，水平内边距 `10px`，总宽 ≤ 144px），在 360px 屏宽下给姓名留足 ≥ 180px，严格杜绝 `RenderFlex overflowed`。
5. **整页隐私遮罩（App Switcher 防截屏）**：
   - `CandidateResumePage` 持有 `AppLifecycleListener`：当 `inactive / hidden / paused` 且当前处于 `attachment` 态时，立即以 `Positioned.fill` 覆盖全屏纯色隐私遮罩 `Key('resume_privacy_curtain')`；
   - `onResume` 时触发 `resumeCacheManager.onAppResumed()`，若超时（>5 分钟）已清盘，立即关闭当前 PDF 句柄、清空页缓存并重新流式拉取（若当前在原件态）。

---

## 5. PDF 内存治理、并发防竞态与原生插件加固（A3 深度边界）

### 5.1 逐项风险与工程对策矩阵

| 风险场景 | 现有代码隐患位置 | 本轮精确对策 |
| :--- | :--- | :--- |
| **多页长 PDF 内存暴涨（OOM）** | `resume_attachment_viewer_page.dart:52` 无界 `Map<int, Future<Uint8List>> _pageFutures` 强引用全部 PNG 字节；`scale: 2.5` 下每页解码位图 ~12MB。 | 引入 **5 页滑窗 LRU 缓存**（`maxCachedPages = 5`，以 `_currentPage` 为中心保留 `±2` 页）：超出容量淘汰最远页时同步执行 `MemoryImage(bytes).evict()` 驱逐 Flutter `ImageCache`；默认渲染倍率 `2.0`（宽屏或用户放大 >150% 时按需升级至 `2.5`，原生层已有 `3200px` 长边硬上限），单文档常驻位图峰值控制在 **≤ 48MB**。 |
| **连点「下一位」产生下载/打开竞态与 FD 泄漏** | 切人后旧 `downloadAttachment` 或 `pdfRenderer.open` 迟到返回，仍写入旧状态并打开旧 PDF 句柄无人关闭。 | 控制器维护单调递增 `_generation` + 单一 `_activeAbortCompleter` + `_openPdfPath`：每次 `switchCandidate` 第一时间 `_generation++` → `_activeAbortCompleter?.complete()`（流式下载立即中断并由 `ResumeCacheManager` 删除 `.part`）→ 释放旧页缓存 + `close(oldPath)`；任何异步 `await` 恢复后若 `gen != _generation` 或 `!mounted`，若已拿到新打开的句柄必须**立即补偿调用 `pdfRenderer.close(leakedPath)`** 再直接返回！ |
| **原生层 `close()` 后迟到 `renderPage()` 偷偷重开句柄** | `PdfRendererPlugin.kt:138-141` 与 `PdfRendererPlugin.swift:73-75` 在 `docs[path] == null` 时会自动重新 `open(path)`，若旧页面卸载瞬间触发 `renderPage` 会造成永久 FD/内存泄漏。 | 1. Dart 侧在 `renderPage` 调用前双重校验 `gen == _generation && _openPdfPath == path`；<br>2. **原生层同步加固**：`renderPage` 不再静默重开已关闭文档（未打开时直接返回 `NOT_OPEN` 错误码，由 Dart 侧按当前 generation 静默忽略或重新 `open`），彻底消除“关闭后复活”的句柄泄漏。 |
| **快速滑动时同时排队 10+ 页 `renderPage` 阻塞原生单线程队列** | `ListView.builder` 快速 fling 时会瞬间对中途掠过的第 2~12 页全部发 MethodChannel 调用。 | 在 `AttachmentReaderController` 增加 **并发限流 + 延迟调度（50ms 防抖或并发数 = 2）**：只对当前视口附近且仍存活的页发起 `renderPage`，被滚出窗口尚未调度的任务直接取消，大幅降低 iOS/Android 渲染排队延迟与 CPU 发热。 |
| **Android/iOS `InteractiveViewer` 缩放后切人残留位移** | 切人未重置 `TransformationController` 与滚动条会导致下一位简历停在 200% 放大或第 3 页底部。 | `switchCandidate` 原子重置 `_zoomAnimCtrl.stop()`、`_transformCtrl.value = Matrix4.identity()`、`_zoomPercent = 100`、`_currentPage = 1`、`_scrollCtrl.jumpTo(0)`。 |
| **下载取消与 304 复用** | 原全屏页取消下载会 `Navigator.pop()` 退出详情页。 | 嵌入态下点击「取消加载」仅中止当前原件下载并自动切至「文本与AI摘要」态（绝不把用户踢回列表页！）；再次查看同一候选人通过 `If-None-Match` 命中 `304 Not Modified` 毫秒秒开。 |

### 5.2 切人资源释放生命周期时序图

```mermaid
sequenceDiagram
  participant UI as CandidateResumePage
  participant Ctrl as AttachmentReaderController
  participant Cache as ResumeCacheManager
  participant Native as PdfRendererPlugin (Kt/Swift)

  Note over UI,Native: 当前展示候选人 A (gen=1, pathA)
  UI->>Ctrl: switchCandidate(B)
  Ctrl->>Ctrl: gen = 2; abortA.complete()
  Ctrl->>Ctrl: evict all MemoryImage(A) & clear LRU
  Ctrl->>Native: close(pathA)
  Note over Native: 释放 ParcelFileDescriptor / PDFDocument
  Ctrl->>Ctrl: reset zoom=100%, page=1, scroll=0
  par 并行拉取 B 的在线详情（供秒切文本态）
    UI->>UI: getCandidateDetail(B)
  and 若 B 有 PDF/图片原件
    Ctrl->>Cache: downloadAttachment(B, abort=abortB)
    Cache-->>Ctrl: CachedResumeFile(pathB, 200 or 304)
    alt gen == 2（未被再次切走）
      Ctrl->>Native: open(pathB)
      Native-->>Ctrl: PdfDocumentInfo(pageCount, pages)
      Ctrl->>Native: renderPage(pathB, page=0, scale=2.0)
      Native-->>Ctrl: PNG bytes (存入 5 页 LRU)
    else gen != 2（用户已快速切到 C）
      Ctrl->>Ctrl: 丢弃结果，绝不 open(pathB)
    end
  end
```

---

## 6. 影响文件清单（精准落点）

### 6.1 后端与共享类型（`packages/dsh-plugin-recruiting`）

| 文件 | 变更要点 |
| :--- | :--- |
| `src/shared/types.ts` | `PushTransaction` 新增可选 `isCrossJob`、`sourceJobTitle`、`recommendedJobTitle`、`effectiveJobContextKey`；新增 `RecommendedJobOption`、`RecentReviewerRecord`；`CaptureBatchListResponse` 新增可选 `recommendedJobOptions`。 |
| `src/shared/schemas.ts` | `pushTransactionSchema` 同步上述可选字段；新增 `recentReviewersFileSchema`。 |
| `src/host/services/config-store.ts` | 新增 `readRecentReviewers()` / `recordRecentReviewers(reviewers)`（`0600 <workbenchDir>/recent-reviewers.json`，上限 30 条，按频次+最近时间排序）。 |
| `src/host/services/zhiyu-client.ts` | `PushBatchParams` 新增 `recommendedJobTitle?`、`recommendedJobKey?`；新增 `buildCrossJobContextKey`、`buildCrossJobDerivedSourceRunId`、`isDirectPushRoundId` 兼容 `mobile-direct-`；跨岗改写 `batch.context` 与 `candidates[].context`、禁止 `appendTo`（显式传抛 `400 CROSS_JOB_APPEND_FORBIDDEN`，自动补推强制跳过）、加固同日补推过滤排除跨岗事务、自动附加报告与理由溯源备注；**绝不修改本地 `round.jobContext`**。 |
| `src/host/services/zhiyu-push-service.ts` | `HttpPushBatchInput` / `BotPushBatchInput` 透传 `recommendedJobTitle`、`recommendedJobKey`、`reviewerProfiles`；推送成功后记录 `recentReviewers`；`searchReviewersForHttp` 空 `q` 时返回 `recentReviewers`（附 `source: 'recent'`）。 |
| `src/host/http-api.ts` | `pushBatchBodySchema` 增加 `recommendedJobTitle`、`recommendedJobKey`、`reviewerProfiles`；`GET /api/recruiting/zhiyu/reviewers` 支持空 `q` 返回常用推荐及 `source` 字段；`executeZhiyuPush` 收口委托至 `ZhiyuPushService`。 |
| `src/host/services/recruiting-mobile-bridge.ts` | 注入 `zhiyuPushService` 与 `jobPromptStore`；`GET /recruiting-mobile/batches` 合并输出 `recommendedJobOptions`；`GET /recruiting-mobile/zhiyu/reviewers` 支持空 `q` 返回常用推荐；`POST /recruiting-mobile/zhiyu/push` 统一走 `zhiyuPushService.executePushForHttp`；审计日志新增无 PII 字段 `isCrossJob`。 |
| `src/host/index.ts` | 创建 `RecruitingMobileBridge` 时注入 `zhiyuPushService` 与 `jobPromptStore`。 |
| `src/host/tools.ts` & `src/host/dsh-plugin.ts` | `zhiyuPushInputSchema` 与 `recruit_zhiyu_push` 参数规范同步新增 `recommendedJobTitle`、`recommendedJobKey`。 |

### 6.2 桌面端前端（`packages/dsh-plugin-recruiting/src/client`）

| 文件 | 变更要点 |
| :--- | :--- |
| `src/client/types.ts` | `PushBatchRequest` 新增 `recommendedJobTitle?`、`recommendedJobKey?`、`reviewerProfiles?`；`searchZhiyuReviewers` 兼容空查询与可选元信息。 |
| `src/client/components/Modals.tsx` | **A1**：新增「推荐目标岗位」Combobox（默认回填原岗、自由输入 + 已配置/在招岗下拉联想 + `titleManuallyEdited` 标题自动联动 + 跨岗溯源提示与一键恢复）；**A2**：`selectedReviewers` 升级为 `Map<string, ZhiyuReviewer>`、新增顶部固定「已选面试官 (N)」胶囊栏（姓名/部门/工号 + 一键 `×` + 清空全部）、支持连续搜索累加、空输入展示最近常用推荐、竞态 seq 保护。 |
| `src/client/components/RecruitingReviewTab.tsx` | 透传 `effectiveAvailablePromptJobs` 给 `PushPreviewModal`；打开推送弹窗时静默确保岗位列表已加载；`handleConfirmPush` 透传 `recommendedJobTitle`、`recommendedJobKey`、`reviewerProfiles`（兼容演练模式与多轮分批）。 |

### 6.3 手机端 Flutter App（`apps/mobile`）

| 文件 | 变更要点 |
| :--- | :--- |
| `pubspec.yaml` | 发版时版本号升至 `version: 1.2.6+13`（Stage 3/5 执行）。 |
| `lib/core/recruiting_models.dart` | 新增 `RecommendedJobOption`；`RecruitingBatchesResponse` 解析 `recommendedJobOptions`；`ZhiyuPushRequest` 新增 `recommendedJobTitle`、`recommendedJobKey`、`reviewerProfiles`，`roundId` 改为可空 `String?`。 |
| `lib/core/recruiting_api.dart` | `searchZhiyuReviewers` 返回结构化结果（或保留 `List<ZhiyuReviewer>` + `source`）以区分 `recent` 与 `search`；`pushToZhiyu` 透传新字段。 |
| `lib/state/recruiting_state.dart` | `RecruitingBatchesState` 缓存 `recommendedJobOptions`（供 `ZhiyuPushSheet` 读取，缺省回退 `jobs`）。 |
| `lib/ui/zhiyu_push_sheet.dart` | **A1**：新增「推荐目标岗位」输入 + 联想下拉 + 跨岗溯源提示 + `titleManuallyEdited` 标题自动联动；**A2**：新增 `Map<String, ZhiyuReviewer> _selectedReviewers` + 顶部固定「已选面试官 (N)」胶囊栏 + 空输入常用推荐 + 搜索清空按钮与 `_searchSeq` 防竞态。 |
| `lib/ui/attachment_reader_controller.dart`（新增） | 单活 PDF/图片原件下载与渲染控制器：generation 防竞态、中止在途下载、5 页滑窗 LRU + `MemoryImage.evict()`、并发渲染限流、切人原子重置与 `close()` 释放。 |
| `lib/ui/embedded_attachment_reader.dart`（新增） | 可嵌入的零泄密附件原件阅读画布（进度条、30MB 超限提示、水印、双击/双指缩放、底部悬浮页码缩放胶囊，0 分享/导出）。 |
| `lib/ui/candidate_resume_page.dart` | **A3**：有已核验 PDF/图片原件默认直达 `CandidateDetailMode.attachment`（0 二次点击）；新增紧凑分段切换条 `附件原件 \| 文本与AI摘要`；保留顶部 `返回 + N/M + 上一位/下一位` 与底部常驻操作栏；托管整页隐私遮罩与 `onAppResumed` 5 分钟清盘重载；无原件/Word 自动优雅回退文本。 |
| `lib/ui/resume_attachment_viewer_page.dart` | 复用 `AttachmentReaderController` 与 `EmbeddedAttachmentReader`，保持独立路由与测试 100% 兼容。 |
| `android/.../PdfRendererPlugin.kt` & `ios/Runner/PdfRendererPlugin.swift` | 加固 `renderPage`：文档已关闭时不静默 `re-open`，返回 `NOT_OPEN`，根除切人竞态导致的原生句柄复活泄漏。 |
| `lib/l10n/app_zh.arb` & `app_en.arb` | 补齐 A1/A2/A3 新增中英文文案并执行 `flutter gen-l10n`。 |

---

## 7. 测试矩阵与验收标准（Stage 4 Gate 校验基准）

### 7.1 后端 & 桌面插件单测（Vitest：`packages/dsh-plugin-recruiting`）

| 测试文件 | 必测用例（Acceptance Tests） |
| :--- | :--- |
| `tests/zhiyu-client.test.ts` | 1. **A1 跨岗改写与隔离**：传 `recommendedJobTitle: "精密机械工程师"` 时，`screening_upload_batch` 载荷中 `batch.context.title === "精密机械工程师"`、`candidates[].context.title === "精密机械工程师"`、生成 `xjob-<platform>-<hash>` 的 `context.key`，且磁盘 `round.jobContext` 及同轮其他候选人 `jobTitle` **零变动**；<br>2. **A1 跨岗独立建批防 409**：同日原轮次已推过 A 岗（有 `sameDaySucceeded` 批次）后，再跨岗推 B 岗，**不传 `appendTo`** 且派生独立 `sourceRunId`（`-xjob-`）；之后再同日正常推 A 岗第 2 人时，仅追加至 A 岗原批，**绝不误追加至 B 岗跨岗批**；<br>3. **A1 跨岗显式 `appendTo` 拦截**：同时传 `appendTo` 与跨岗 `recommendedJobTitle` 返回 `400 CROSS_JOB_APPEND_FORBIDDEN`；<br>4. **A1 溯源备注防重复**：默认报告、自定义 `reportMarkdown`、`candidates[].reason` 均自动附加原平台原岗位溯源备注；若正文已含溯源标记不重复追加；超长理由截断时优先保全溯源后缀；<br>5. **A1 精确 `requestId` 幂等重试**：跨岗推失败或 exit-code-4 锁死后，同 `requestId` 重试/对账严格保留原 `sourceRunId` / `recommendedJobTitle`。 |
| `tests/http-api.test.ts` & `tests/recruiting-mobile-bridge.test.ts` | 1. 桌面 `POST /api/recruiting/zhiyu/push` 与手机 `POST /recruiting-mobile/zhiyu/push` 均支持跨岗推荐并共用 `ZhiyuPushService`（验证 `lp_* ↔ user:*` 别名 + 动态账号 + 跨岗新批 + `isCrossJob` 无 PII 审计）；<br>2. `GET /recruiting-mobile/batches` 返回去重排序后的 `recommendedJobOptions`（且既有 `jobs` 字段不受影响）；<br>3. `GET /api/recruiting/zhiyu/reviewers?q=` 与 `GET /recruiting-mobile/zhiyu/reviewers?q=` 在已授权时返回 `recent-reviewers.json`（`source: 'recent'`），未授权仍严格返回 `401 ZHIYU_AUTH_REQUIRED`；推送成功后自动沉淀 `recentReviewers`。 |
| 新增 `tests/push-preview-modal.test.tsx`（或并入 `tests/calibration-studio.test.ts`） | 1. **A1 UI 联动**：默认回填原岗位；切换/输入新岗位时未手改标题则自动更新标题；手改标题后再改岗位不覆盖标题；点击「恢复原岗位」还原并隐藏跨岗提示条；<br>2. **A2 多面试官累加**：连续 2 次搜索（先搜“张伟”勾选 → 改搜“李明”勾选），顶部固定「已选面试官 (2)」胶囊栏同时显示两人（含部门+工号），点击胶囊 `×` 精准移除第一位，确认提交时 `reviewerIds` 包含剩余完整列表；空输入展示常用推荐。 |

### 7.2 手机端 Flutter 单测与 Widget 测试（`apps/mobile`）

| 测试文件 | 必测用例（Acceptance Tests） |
| :--- | :--- |
| `test/recruiting_calibration_test.dart` | 1. **A3 原件直达默认态**：点击有已核验 PDF 原件的候选人（如「陆冰冰」），无需二次点击即直接渲染 `EmbeddedAttachmentReader`（验证 `openCalls == 1`、`resume_watermark_layer` 可见、顶部 `Calibration + N/M + Prev/Next` 与底部 `dock_agree_btn / dock_reject_btn / dock_push_btn` 同时可见，360px 窄屏 0 overflow）；<br>2. **A3 轻量切标签**：轻点 `文本与AI摘要` 立刻看到结构化简历（「合肥工业大学」「新华三技术有限公司」），再点 `附件原件` 无重新下载复显；<br>3. **A3 无原件/Word 优雅回退**：点击无原件候选人（「胡先生」）自动落 `文本与AI摘要` 且展示缺原件提示（0 `pdfRenderer.open` 调用）；Word 原件回退文本并保持反泄密提示；<br>4. **A1 手机端跨岗推送**：打开 `ZhiyuPushSheet`，修改推荐岗位为新岗位并验证批次标题自动联动、手改标题后不再覆盖；提交 `POST recruiting/zhiyu/push` 携带 `recommendedJobTitle`；<br>5. **A2 手机端多面试官胶囊栏**：先搜“王磊”勾选 CQ0182 → 换关键词搜“陈帆”勾选 CQ0511 → 顶部固定胶囊栏同时显示 2 人（含部门/工号），点 `×` 移除 1 人后提交仅含剩余 ID。 |
| `test/resume_attachment_viewer_test.dart` | 1. **A3 切人释放与防 OOM 压力测试**：模拟 12 页 PDF 滚动验证 5 页滑窗 LRU 生效；模拟连续快速切人 A → B → C（含 A 下载慢返回竞态），断言 `close(pathA)` 必定被调用、迟到下载绝不触发 `open(pathA)`、最终仅 `pathC` 保持打开、退出页面后 `openCount - closeCount == 0`；<br>2. **安全红线零回归**：嵌入态下前后台切换 `AppLifecycleState.inactive` 立即出现 `resume_privacy_curtain`；全局 0 Share/Save/Export 按钮；30MB 拦截与 304 复用均通过。 |

### 7.3 全量质量门禁命令

```bash
# 1. 桌面插件（后端 + 前端）
cd packages/dsh-plugin-recruiting
npm run typecheck && npm run lint && npm test && npm run build

# 2. 手机端 Flutter（分析 + 全量单测）
cd apps/mobile
flutter gen-l10n && flutter analyze && flutter test

# 3. 安全审计（0 findings）
scripts/security-audit.sh
```

---

## 8. 里程碑与发布清单（含 Android + iOS `v1.2.6 build 13` 同步计划）

### 8.1 实施里程碑（待 Gate 1/2 获批后进入 Stage 3）

| 里程碑 | 内容 | 预计产出与验证点 |
| :--- | :--- | :--- |
| **M1：后端与桥接层（A1 + A2 底座）** | `zhiyu-client.ts` 跨岗上下文/防 409/溯源、`config-store.ts` 常用面试官、`zhiyu-push-service.ts` 与 `recruiting-mobile-bridge.ts` 统一收口、`recommendedJobOptions` 输出。 | `npm test` 后端单测全绿（含新增跨岗/同日补推隔离/常用面试官用例）。 |
| **M2：桌面端校准台 UI（A1 + A2）** | `Modals.tsx` + `RecruitingReviewTab.tsx` 推荐岗位 Combobox、标题联动、固定已选面试官胶囊栏、连续多选与常用推荐。 | `npm run typecheck && npm run lint && npm test && npm run build` 全绿，桌面真机/DMG 验证通过。 |
| **M3：手机端 Flutter（A1 + A2 + A3）** | `zhiyu_push_sheet.dart`（A1+A2）、`attachment_reader_controller.dart` + `embedded_attachment_reader.dart` + `candidate_resume_page.dart`（A3）、Android/iOS 原生 `PdfRendererPlugin` 防重开加固、`l10n` 双语补齐。 | `flutter analyze && flutter test` 全绿（含 360px 窄屏与连点切人防 OOM 压测）。 |
| **M4：Stage 4 联调与真机 QA** | 桌面端 ↔ 传感 Neo ↔ 手机端（Android + iOS 真机）端到端联调：跨岗推知遇验证知遇后台批次岗位/来源备注/独立批次；多面试官验证知遇通知多人；手机连续切 15 份 PDF 简历监控内存无增长与 0 崩溃。 | 产出 Stage 4 验证报告 + Visual QA 截图。 |
| **M5：Gate 3 审批与多端同步发布** | 按 §8.2 发布清单同步部署桌面插件、传感 Neo 与手机端 `v1.2.6 (build 13)`。 | 全链路冒烟 100% PASS。 |

### 8.2 多端同步发布清单（Android + iOS `v1.2.6 build 13`）

> **发布顺序原则**：**先升桌面插件后端（含传感 Neo），再发新版手机 App**；公网 `relay-gateway` 与 `relay-agent` 无需停服升级。

1. **桌面端插件发布（本机 Mac + 传感 Neo）**：
   - 构建 `packages/dsh-plugin-recruiting`（`npm run build`），挂载更新至 DSH 桌面端并重启 DSH；
   - 验证 `~/.local/share/zhiyu-workbench/.workbench/recruiting-mobile.json`（`0600`）在线，`GET /recruiting-mobile/batches` 返回 `recommendedJobOptions`，且越权路由仍 404；
   - 保持既有 `dshbots-relay.env` 与 `dshbots-mobile-devices.json` 零改动，既有手机配对零重扫。
2. **手机端版本号升级（`apps/mobile/pubspec.yaml`）**：
   - `version: 1.2.5+12` → **`version: 1.2.6+13`**（Android `versionName=1.2.6 / versionCode=13`，iOS `CFBundleShortVersionString=1.2.6 / CFBundleVersion=13`）。
3. **Android Release APK 构建**：
   ```bash
   cd apps/mobile
   flutter build apk --release --target-platform android-arm64 \
     --build-name=1.2.6 --build-number=13 \
     --dart-define=AUTH_BASE_URL=https://zhiyu.ciqtek.com/dshbots-gw \
     --dart-define=ZHIYU_WEB_URL=https://zhiyu.ciqtek.com/m/
   ```
   - 产物：`apps/mobile/build/app/outputs/flutter-apk/app-release.apk` → 归档命名为 `dsh-bots-1.2.6-b13-arm64.apk`。
4. **iOS Release IPA 构建与签名（与 Android 同版本号 `1.2.6+13` 同步）**：
   ```bash
   cd apps/mobile
   flutter build ipa --release \
     --build-name=1.2.6 --build-number=13 \
     --export-options-plist=ios/ExportOptions.plist \
     --dart-define=AUTH_BASE_URL=https://zhiyu.ciqtek.com/dshbots-gw \
     --dart-define=ZHIYU_WEB_URL=https://zhiyu.ciqtek.com/m/
   ```
   - 产物：`dsh-bots-1.2.6-b13.ipa`（或按公司渠道同时上传 TestFlight / 企业 OTA，与既有 `version.json` 的 `ios.installMode` 保持一致）。
5. **网关版本清单原子发布（`scripts/publish-mobile-release.sh`）**：
   - 先执行 `--dry-run` 校验 SHA-256、文件体积、iOS `CFBundleIdentifier` 与合并后 `version.json`：
     ```bash
     scripts/publish-mobile-release.sh \
       --version 1.2.6 --build 13 \
       --android-apk /path/to/dsh-bots-1.2.6-b13-arm64.apk \
       --ios-ipa /path/to/dsh-bots-1.2.6-b13.ipa \
       --changelog "校准台升级：1) 推送知遇支持编辑推荐岗位实现跨岗推荐；2) 面试官多选固定已选胶囊栏与常用推荐；3) 点击候选人直达附件简历原件且切人更省内存。" \
       --dry-run
     ```
   - 确认无误并获 Gate 3 批准后去掉 `--dry-run` 执行正式发布，自动完成 `/healthz` 与 `/app/version?platform=android|ios` 冒烟核验。
6. **回滚预案**：
   - 桌面插件异常：还原上一版本 `dist/` 并重启 DSH（`recent-reviewers.json` 与 `PushTransaction` 新字段均可选向后兼容，无数据迁移风险）；
   - 手机 App 异常：备份并恢复网关 `/data/dshbots-gateway/state/releases/version.json` 至 `1.2.5 (build 12)`，客户端更新检测立即回退至 `1.2.5`。

---

## 9. 需主人拍板的细口径（Gate 1/2 确认项）

以下 4 项均已给出推荐默认方案，如主人无异议，审批通过后将直接按推荐方案落地实现：

1. **【A1 · 桌面端多选跨多个原岗位轮次时】**：当 HR 一次勾选来自 2 个以上原岗位轮次的候选人时，默认「推荐岗位」输入框留空（保持各候选人原岗位自动分批推送，行为不变）；若 HR 显式输入/选择了目标岗位 B，则将本次所选人选全部按跨岗推荐至岗位 B（按原轮次分别建跨岗新批并各自附原岗位溯源）。**（推荐：采用此方案；备选：多轮勾选时禁用改岗，仅单轮/单人允许跨岗）**
2. **【A1 · 已推知遇候选人是否允许再次跨岗重推】**：本轮聚焦「A 岗筛出尚未推知遇（`not_pushed` / `failed`）→ HR 跨岗推荐至 B 岗」主场景，维持既有“同一候选人推知遇成功后即锁死防重推”的策略 2 门禁，暂不开放同一人多次推送至多个知遇批次。**（推荐：维持单次锁死门禁，防止误操作重复建档）**
3. **【A2 · 空输入常用面试官数据源】**：以本地 `<workbenchDir>/recent-reviewers.json`（历史成功推送沉淀的常用 OneID 面试官，桌面与手机自动共享）作为空输入默认推荐；首次使用无历史时展示清晰搜索引导（不报“未找到”）。暂不强依赖知遇远端 `screening_search_reviewers` 支持空关键词。**（推荐：本地共享常用列表，零外部接口依赖）**
4. **【A3 · 手机端点击「上一位/下一位」切人时的视图默认策略】**：每次切到新候选人时，按新候选人自身附件状态智能判定默认视图（有已核验 PDF/图片原件默认落「附件原件」，无原件落「文本与AI摘要」），与桌面端 `resolveSmartDefaultDocMode` 完全对齐。**（推荐：按新候选人智能默认，确保有原件始终 0 二次点击）**
