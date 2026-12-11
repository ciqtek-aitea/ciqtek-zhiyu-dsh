# Item #230（Stage 1 + Stage 2 设计规格）：定稿 JD 收到已验证附件原件自动发起知遇业务筛选

- **文档阶段**：Stage 1（PRD 需求规格）+ Stage 2（Tech Spec 技术方案）合并评审稿（供 Gate 1/2 审批）
- **状态**：Gate 1/2 已获主人批准（`e2875`），Stage 3 + Stage 4 实现落地于本地分支 `zhupeng0812-pixel/feat-finalized-jd-auto-push`（基于 Item #223 `d2b5e51`），待统一 Gate 3 验收放行
- **代码基线（双基线联合对齐）**：
  - 当前主线基线：`zhupeng0812-pixel/manatee` @ `eb0306c`（含 Item #184 `e406cd5`、Item #192 `587e241`、Item #193 `6709bf9`、Item #204、Item #215）
  - Item #223 本地分支：`zhupeng0812-pixel/feat-calibration-bot-loop` @ `d2b5e51`（严格前台准入门禁、统一人工判定 `classifyHumanJudgment()`、T0→T1 附件回流置顶、`recruit_calibration_list` / `recruit_calibration_get`、双防线隔离）
- **适用范围**：DSH 插件 `@ciqtek/dsh-plugin-recruiting`（Host + Client + Presets/Skills）+ Flutter 移动端 `apps/mobile`（向后兼容优先，可选轻量徽标升级）
- **公网网关影响**：**`services/relay-gateway` 0 改动**（透传 JSON 字段，无需重部署）

---

## 0. 北极星目标与不可妥协红线（Non-Negotiable Invariants）

**业务北极星**：对于已在「JD 画像校准台」完成校准并**定稿移交 `@zp`** 的成熟岗位，HR 可按岗位维度绑定「默认知遇推荐岗位 + 默认知遇业务面试官（支持多位）」并开启「**收到已验证附件原件自动发起知遇业务筛选**」——让符合条件的候选人在收到本人 PDF/DOCX 附件原件后**跳过人工二次点推、由宿主机代码确定性自动推送知遇**，同时 **100% 仍进入校准台留痕**，可随时审计、可一键撤回回退人工审阅、异常零静默。

**六条不可妥协红线**：
1. **宿主机确定性执行，绝不依赖 LLM 记忆**：自动推送由宿主机 TypeScript 服务在工具落盘钩子中**代码级确定性触发**，不指望 Bot 记住「某岗位开启了自动推」再去调 `recruit_zhiyu_push`。
2. **先留痕入台、再自动推知遇**：无论自动推成功、跳过还是失败，候选人与附件原件**一律先无损落盘 `TalentPoolStore` + 写入前台 `CaptureBatchStore`**（100% 留痕、校准台立即可见、Bot 只读工具可查）。
3. **策略 2（严格本人原件 SHA-256）永不松动**：自动推送必须通过同一套 `ZhiyuPushService` + `ZhiyuClient.pushBatch`（真实本地原件存在、1B~30MB、实时 SHA-256 校验、`visualReviewed: true`、禁 `chatContacts`、退出码 4 `unknown` 永久锁死）。**绝对禁止用在线简历替代原件自动推送。**
4. **绝对尊重 HR 否决权（Human Veto）**：`classifyHumanJudgment(candidate) === 'unsuitable'` 时**永不自动推送**。
5. **历史存量硬隔离（Historical Backlog Protection）**：开启自动推开关**仅对开启时间戳（`enabledAt`）之后新归档的附件原件生效**，绝不静默扫描或补推历史旧附件；重复下载同 SHA-256 旧附件不得刷新归档时间绕过水位线。
6. **严格域隔离与零静默故障**：`@xs`（销售提成）与 `[DINGTALK_HM_SESSION]`（外部钉钉用人部门）100% 硬隔离；自动推因知遇未授权（`ZHIYU_AUTH_REQUIRED`）、未知态（退出码 4）或上游失败中断时，校准台标记「自动推失败」（支持 1 键手动重试）并经 Item #192 `SpecialistBlockerWatcher` 即时通知 `@zp` 与桌面顶栏提醒条。

---

## 1. 现状代码审计（精确路径与行号）

### 1.1 「定稿移交 `@zp`」现状链路
| 层级 | 文件路径与精确行号 | 现状实现 | Item #230 缺口 / 需修复点 |
| :--- | :--- | :--- | :--- |
| **持久化模型** | `packages/dsh-plugin-recruiting/src/shared/types.ts:250, 960-981`<br>`packages/dsh-plugin-recruiting/src/shared/schemas.ts:260, 466-516` | `JobPromptRecord` 仅有 `calibrationStatus?: 'draft' \| 'calibrating' \| 'calibrated'` 与 `calibratedAt?: string \| null`；**代码库实际并无 `handedOver` 字段**（仅早期 PRD 文档提过）。 | 新增 `handedOverAt?: string \| null` 与嵌套 `autoPushConfig?: JobAutoPushConfig \| null`（含 `enabled`、`enabledAt`、`recommendedJobTitle`、`recommendedJobKey`、`reviewerIds`、`reviewerProfiles`）。 |
| **Store 落盘** | `packages/dsh-plugin-recruiting/src/host/services/job-prompt-store.ts:323-558, 560-604, 861-957` | `upsert()` 写 `job-prompts.json`（`0600`），仅在 `promptChanged \|\| keywordsChanged` 时自增 `version` 与追加 `revisions[]`（`L470-515`）；`resolveForJob()` 执行严格 Plan A 账号级隔离匹配（`L861-957`）。 | 1. `upsert()` 需校验并持久化 `autoPushConfig`（服务端强签 `enabledAt` 水位线，禁前端伪造）；<br>2. 仅改 `autoPushConfig` 不自增 JD `version`；<br>3. 改 JD 文案/回滚版本时保留既有 `autoPushConfig`；若 `calibrationStatus` 降级出 `calibrated`，自动将 `autoPushConfig.enabled` 置 `false`（保留已选面试官）。 |
| **HTTP API** | `packages/dsh-plugin-recruiting/src/host/http-api.ts:1639-1686, 1747-1767` | `GET /api/recruiting/job-prompts` 返回 `items/availableJobs/matched`；`PUT /api/recruiting/job-prompts/:jobKey` 按 `upsertJobPromptInputSchema` 落盘。 | 复用现有 `PUT /api/recruiting/job-prompts/:jobKey` 与 `GET /api/recruiting/job-prompts`，**无需新增路由**，仅扩展请求/响应 Schema。 |
| **前端按钮与交互** | `ReviewWorkbench.tsx:1142-1153`<br>`CalibrationBar.tsx:111-120`<br>`CalibrationDiffDrawer.tsx:539-548, 1432-1443`<br>`RecruitingReviewTab.tsx:1170-1203`<br>`calibration-utils.ts:709-721` | **当前无任何配置弹窗！** 点击 `定稿移交 @zp` 直接调 `handleHandoffToBot()`：未定稿时静默 `PUT calibrationStatus: 'calibrated'`，生成 `buildBotHandoffCommand()` 复制并预填 `@zp`。**同时发现一处既有小缺陷**：`RecruitingReviewTab.tsx:1178-1180` 硬编码传了 `platform: 'all', jobId: null`，在多账号独立 JD（Plan A）场景会丢失原 `platform`/`accountId`/`jobId`。 | 改为点击 `定稿移交 @zp`（或点击顶栏已定稿胶囊）打开极简 `FinalizationHandoverModal`：可配置默认推荐岗 + 默认面试官 + 自动推开关 + 一键关闭撤回；修复透传原记录 `platform`/`jobId`/`accountId`/`accountLabel`/`accountName`。 |
| **Bot 提示词读取** | `packages/dsh-plugin-recruiting/src/host/tools.ts:1596-1642`<br>`packages/dsh-plugin-recruiting/src/host/dsh-plugin.ts:506-533, 760-779, 4008-4089` | `recruit_job_prompt_get` 返回 `JobPromptRecord`，但 `dsh-plugin.ts:506-533` 的 `JOB_PROMPT_RECORD_SCHEMA` 声明了 `additionalProperties: false`，且 `formatLosslessJobPromptGetResult`（`L760-779`）**裁剪掉了 `calibrationStatus` 与 `version`**。 | 在 `JOB_PROMPT_RECORD_SCHEMA` 与 `formatLosslessJobPromptGetResult` 中显式放行可选 `calibrationStatus`、`version` 与紧凑只读摘要 `autoPushSummary`（`enabled`/`recommendedJobTitle`/`reviewerNames`）。 |

### 1.2 `ZhiyuPushService`、`PushPreviewModal`（Item #193 + Item #184）与 Bot 知遇工具现状
| 模块 | 文件路径与精确行号 | 现状能力与关键机制 | Item #230 复用与增强点 |
| :--- | :--- | :--- | :--- |
| **统一推送编排** | `packages/dsh-plugin-recruiting/src/host/services/zhiyu-push-service.ts:199-232, 256-292, 343-1353` | 桌面 `POST /api/recruiting/zhiyu/push`（`http-api.ts:1361-1366`）、手机 `POST /recruiting-mobile/zhiyu/push`（`recruiting-mobile-bridge.ts:660`）与 Bot 工具 `recruit_zhiyu_reviewers` / `recruit_zhiyu_push`（`tools.ts:2882-2962`）的唯一事实源。<br>- `inspectCandidates()`（`L495-682`）：猎聘别名归一化（`lp_* ↔ user:*`）、跨 Round/Pool/Tx 合并 `pushState`、零网络 SHA-256 核验；<br>- `materializeRoundForPush()`（`L688-829`）：无轮次直推自动落盘 `direct-push-<platform>-<hash>`；<br>- `syncPostPushStores()`（`L834-840`）：回写 `TalentPoolStore.recordRoundEvaluations` 并调 `captureBatchStore.notifyExternalChange(platform)` 推 SSE。 | 1. 在 `ZhiyuPushService` 内增加 **per-canonical-UID 进程内单飞互斥锁（`inFlightUidLocks`）**，同时保护 `executePushForHttp`、`previewOrExecuteBotPush` 与新增 `executeAutoPush`，根绝并发重推；<br>2. 增强 `mergePushStates()`（`L271-292`）保留 `pushMode`、`autoPushedAt`、`autoPushError`、`autoPushErrorCode`；<br>3. 复用 `searchReviewersWithSourceForHttp`（`L426-437`，空查询返回 `recent-reviewers.json`）供定稿弹窗选面试官。 |
| **底层知遇事务与 `sourceRunId`（Item #184 `e406cd5` + Item #193）** | `packages/dsh-plugin-recruiting/src/host/services/zhiyu-client.ts:30-102, 626-1036, 1043-1138` | - 默认 `requestId = dsh-push-${randomUUID()}`（`L658`），截取 `requestIdTail8`（`L87-92`）；<br>- 跨岗推荐（Item #193）：`buildCrossJobDerivedSourceRunId()`（`L51-61`）派生 `-xjob-<hash8>-<YYYYMMDD>-<tail8>`，严禁 `appendTo` 混批，自动附原平台原岗位溯源备注（`L891-908`），绝不改写本地 `round.jobContext`；<br>- 直推合成轮次（`direct-push-*`）：`buildDatedDerivedSourceRunId()`（`L94-102`）按次派生唯一带日期+tail8 的 `sourceRunId`；<br>- 真实轮次：北京时间同日自动 `appendTo`（`L770-792`），跨日拆新批；<br>- 退出码 4 未知态永久锁死 `tx.locked = true`（`L998-1015`），仅只读对账 `reconcilePushTransaction`（`L1043-1138`）可解锁。 | 1. `PushBatchParams` 新增 `pushMode?: 'manual' \| 'auto'`、`autoPushAuthorization?: { jobKey: string; enabledAt: string }`；<br>2. **自动推同日智能合批（见 §2.4 & Q2）**：既有同日 `appendTo` 未校验 `reviewerIds` 一致性（`L772-782`）；自动推需按 `(platform, account, effectiveJobContext.key, sortedReviewerIds, pushMode: 'auto')` 精确匹配北京时间当日既有 `succeeded` 自动推批次再 `appendTo`，否则按 `buildAutoPushDerivedSourceRunId` 新建独立批次（支持防抖且换面试官/跨日自动拆批）。 |
| **前端弹窗与面试官选择器（Item #193）** | `packages/dsh-plugin-recruiting/src/client/components/Modals.tsx:33-115, 138-890` | `PushPreviewModal` 已具备：`buildRecommendedJobSuggestions()` 岗位联想下拉、有序 `Map<userId, ZhiyuReviewer>` 顶部已选胶囊栏（`L660-704`）、连续搜索防竞态（`searchSeqRef`）、空输入展示最近常用面试官（`L791-795`）与 `ZHIYU_AUTH_REQUIRED` 内联引导条（`L731-767`）。 | 将 `Modals.tsx:645-838` 的多面试官选择器抽为轻量共享组件 `<ZhiyuReviewerMultiPicker />`，`PushPreviewModal` 与新增 `FinalizationHandoverModal` 直接复用，0 重复代码。 |

### 1.3 附件原件归档、Item #223（`d2b5e51`）准入门禁与 T0→T1 回流链路
| 模块 | 文件路径与精确行号 | 现状实现（含 Item #223 `d2b5e51`） | Item #230 集成关键发现 |
| :--- | :--- | :--- | :--- |
| **统一附件下载工具** | `packages/dsh-plugin-recruiting/src/host/tools.ts:2482-2629`（`d2b5e51` L2660-2674） | 四平台统一走 `recruit_channel_download`（**历史 `recruit_liepin_download` 已统一收口，不再独立存在**）。下载成功后依次执行：<br>1. `talentPoolStore.archiveVerifiedOriginalAttachment(...)`；<br>2. `captureBatchStore.recordAttachmentCapture({ ..., sourcingChannel: 'im', surfaceInFreshImBatch: true, greeted, greetedAt, hasArchivedOriginalResume, attachmentVerified: true })`（T1 自动置顶前台新批次 + SSE 广播）。 | **主触发点（Trigger 1）**：紧接 `recordAttachmentCapture` 之后调用 `autoZhiyuPushService.maybeAutoPushOnAttachmentArchived(...)`，将结构化 `autoPushResult` 并入 `result.data`（`CLI_RESULT_OUTPUT_SCHEMA.data` 为 `type: 'json'`，0 Schema 破坏）。 |
| **大批量 Shell 附件导入** | `packages/dsh-plugin-recruiting/src/host/services/shell-resume-ingestor.ts:856-968` | Branch A（直扫 PDF/DOCX 文件，`L872-905`）与 Branch B（CLI download JSON，`L935-967`）同样调用 `archiveVerifiedOriginalAttachment` + `recordAttachmentCapture`。 | **同步接入 Trigger 1**（支持可选注入 `autoZhiyuPushService`），确保脚本批量回流附件也受同一套水位线与防重护栏保护，且不会误推旧目录里已存在的历史文件。 |
| **原件归档时间戳陷阱（重要发现！）** | `packages/dsh-plugin-recruiting/src/host/services/talent-pool-store.ts:1965-2040, 2077-2243`（`d2b5e51` L2240-2320） | `archiveAttachmentIfVerified()` 在**相同 `actualSha256` 附件文件已存在磁盘（`alreadyExists === true`）时，仍无条件用 `new Date().toISOString()` 覆盖 `archivedAt`**（`L2024`）！ | **必须修复**：当 `existing?.verified && existing.sha256?.toLowerCase() === actualSha256.toLowerCase() && existing.archivedAt` 时，**保留原有 `existing.archivedAt`** 并在返回值中附带 `isNewAttachment: false`。此举从根源杜绝「重复下载/重复扫描历史旧 PDF 刷掉旧时间戳、绕过 `enabledAt` 水位线导致误推历史存量」！ |
| **Item #223 准入与打招呼/评审回写** | `packages/dsh-plugin-recruiting/src/shared/calibration-semantics.ts`（`d2b5e51` 全文）<br>`tools.ts`（`d2b5e51` `recruit_channel_greet` L2913-3030、`recruit_round_save_review` L1470-1590、`recruit_calibration_list/get` L3195-3565）<br>`dsh-plugin.ts`（`d2b5e51` L399-468） | - `classifyHumanJudgment()` 为跨端单一事实源（`suitable` / `unsuitable` / `unreviewed`）；<br>- `isVisibleInCalibrationWorkbench()` 严格控制前台准入；<br>- `recruit_channel_greet(execute: true)` 回写 `greeted: true` + `greetedAt` 并即时晋升前台；<br>- `recruit_calibration_list` / `get` 输出 Schema `CALIBRATION_LIST_OUTPUT_SCHEMA` 设了 `additionalProperties: false`（`dsh-plugin.ts` `d2b5e51` L401, L411）。 | 1. 接入 **Trigger 2（`recruit_round_save_review`）** 与 **Trigger 3（`recruit_channel_greet`）**，优雅承接「先收到冷投递附件原件 → 后经 AI 初筛推荐或打招呼」的合法自动推闭环；<br>2. 同步扩展 `CALIBRATION_LIST_OUTPUT_SCHEMA` 与 `recruit_calibration_list/get` 返回项，暴露 `pushMode`、`autoPushedAt`、`autoPushError`。 |

### 1.4 Item #192 `SpecialistBlockerWatcher` 现状与复用点
- `packages/dsh-plugin-recruiting/src/host/services/specialist-blocker-watcher.ts:20-27, 82-84, 674-828, 1387-1498`：
  - 原生已定义 `platform: 'zhiyu'`（中文标签 `'知遇'`、`targetView: 'zhiyu'`）及 `ZHIYU_AUTH_REQUIRED`；
  - 已具备 Zero-Patch 直达 `@zp` 活跃主会话（`deliverToDispatcherActiveSession`，`L702-786`，固定 `replyPlan.mode === 'panel'` 无旧子话题污染）、`blocker_alert` / `blocker_resolved` SSE 广播、`bots-panel-bridge.ts` 顶栏非阻塞横幅 + `@zp` 未读红点 + 失焦 macOS 通知，以及严格的 `isCommissionSession` & `isDingTalkHmSession` 域隔离；
  - 既有 `observeToolOrCliBlocker()`（`L1387-1498`）面向专员 CLI 报错，带有 3 秒宽限期（等待专员自己调 `bot_send_message`）且仅匹配 `ACTIONABLE_TOOL_BLOCKER_RE`。
- **Item #230 扩展**：在 `SpecialistBlockerWatcher` 新增一等方法 **`reportAutoPushFailure(...)`**（`source: 'auto_push_failed'`，**0 秒宽限即时上报**，按 `zhiyu:auto_push:auth` / `zhiyu:auto_push:unknown:<reqId>` / `zhiyu:auto_push:upstream:<jobKey>` 分组做 5 分钟冷却防刷屏；并在 `markZhiyuAutoPushRecovered()` / 任意知遇推送或授权恢复时自动广播 `blocker_resolved` 清零横幅与冷却）。

---

## 2. 目标端到端架构与交互设计（Stage 1 PRD + Stage 2 Tech Spec）

### 2.1 端到端数据流与状态机

```mermaid
flowchart TD
  subgraph CFG["1. 定稿与自动推配置（校准台 UI → JobPromptStore）"]
    U1["HR 点击「定稿移交 @zp」\n或点击顶栏「已定稿」状态胶囊"] --> M1["FinalizationHandoverModal\n• 复用 Item #193 岗位联想 + 多面试官选择器\n• 开关：收到已验证附件原件自动发起知遇业务筛选\n• 硬校验：开启必须 ≥1 位默认面试官且为已定稿态"]
    M1 --> S1["PUT /api/recruiting/job-prompts/:jobKey\n服务端签发 enabledAt = nowIso（历史水位线）\n仅改配置不污染 JD version"]
  end

  subgraph TRIG["2. 宿主机确定性触发管道（不依赖 LLM 记忆）"]
    T1["Trigger 1（主力）:\nrecruit_channel_download /\nshell-resume-ingestor\n归档已验证原件 PDF/DOCX"]
    T2["Trigger 2（冷投递后补推）:\nrecruit_round_save_review\n写入 decision='recommend'"]
    T3["Trigger 3（有原件后打招呼）:\nrecruit_channel_greet(execute=true)"]
    T1 & T2 & T3 --> LEDGER["第一步强制落盘留痕：\nTalentPoolStore + 前台 CaptureBatchStore + SSE\n（100% 进校准台，Bot 只读工具可见）"]
    LEDGER --> GATE["AutoZhiyuPushService 确定性 7 重门禁\n① 账号隔离解析 JD（Plan A）→ 已定稿 & enabled=true & ≥1 面试官\n② 非外部钉钉 HM / 非提成会话\n③ 策略 2 本人附件原件 SHA-256 核验通过（绝不用在线简历）\n④ 历史水位线：attachment.archivedAt >= enabledAt\n⑤ HR 否决权硬保护：humanJudgment !== 'unsuitable'\n⑥ AI 初筛准入：greeted || aiRecommend || humanSuitable（且非 AI 淘汰）\n⑦ 幂等与并发锁：per-UID single-flight 锁 + 未推/非推送中/非未知态"]
  end

  GATE -- "任一不满足（安全跳过）" --> SKIP["保留在审阅台（原状态不变）\n工具返回 autoPushResult.status='skipped' + 清晰原因"]
  GATE -- "全通过" --> PUSH["ZhiyuPushService.executeAutoPush()\n• 复用统一 ZhiyuClient.pushBatch（策略 2 + 同日合批/跨岗溯源）\n• 落盘 pushMode='auto', autoPushedAt, pushStatus='succeeded'\n• 同步 TalentPoolStore + CaptureBatchStore + SSE"]

  PUSH -- "成功" --> OK["校准台显示「⚡ 已自动推知遇」\n工具返回 autoPushResult(status='succeeded', batchUrl, doNotCallZhiyuPushAgain=true)\nBot 直接汇报结果，严禁二次调 recruit_zhiyu_push"]
  PUSH -- "失败 / ZHIYU_AUTH_REQUIRED / 未知态" --> FAIL["附件原件安全留在校准台\n标记「⚠ 自动推失败」（1 键预填手动重试）或「● 待对账」\nSpecialistBlockerWatcher.reportAutoPushFailure()\n→ 顶栏横幅 + @zp 红点 + 活跃主会话人话提醒（零静默）"]
```

---

### 2.2 定稿移交配置 UX（极简零膨胀）

#### 2.2.1 两个自然入口（0 新增顶栏按钮）
1. **既有按钮 `定稿移交 @zp`**（`ReviewWorkbench.tsx:1145`、`CalibrationBar.tsx:113`、`CalibrationDiffDrawer.tsx:1435`）：点击不再盲目直接跳走，而是弹出轻量 `FinalizationHandoverModal`（宽 560px，结构对齐 `PushPreviewModal`）。
2. **既有顶栏校准状态胶囊**（`ReviewWorkbench.tsx:1013-1028`）：当当前聚焦岗位为 `calibrated` 时，胶囊可点击：
   - 未开自动推：`已定稿`（hover 提示「点击配置自动推知遇或移交 `@zp`」）
   - 已开自动推：`已定稿 · 自动推知遇 (N位面试官)`（翠绿微强调，点击即刻打开同一弹窗查看/改面试官/1 键关闭撤回回退人工审阅）。

#### 2.2.2 `FinalizationHandoverModal` 界面结构（复用 Item #193 组件）
1. **顶部岗位摘要条**：展示 `岗位名称`、`主画像 vN`、当前账号作用域（Plan A 多账号时显示 `平台 · 账号名`）与一致率 KPI。
2. **核心开关卡片**：
   - 开关标签：**「收到已验证附件原件自动发起知遇业务筛选」**（默认关闭 `false`）；
   - 副说明（1 行）：`开启后，本岗位新收到的已核验 PDF/Word 附件原件在满足初筛条件后自动推送知遇，同时全量保留在审阅台留痕；不会补推开启前的历史旧附件。`
   - **一键撤回**：已开启状态下，轻点关闭开关并保存即可 1 秒退回「人工审阅后手动推知遇」（已绑定的默认面试官与推荐岗位快照保留不丢，下次重开免重选）。
3. **默认推送绑定区**（开启自动推时展开/高亮必选，关闭时折叠为「预填默认面试官（可选）」）：
   - **① 默认知遇推荐岗位（复用 Item #193 Combobox）**：默认回填当前 JD 岗位名；支持从 `availableJobOptions` 下拉联想或自由输入跨岗目标岗位名；若跨岗则展示 1 行暖色溯源提示（与 `PushPreviewModal` 一致）。
   - **② 默认知遇业务面试官（复用共享 `<ZhiyuReviewerMultiPicker />`，必选 ≥ 1 位，最多 20 位）**：
     - 顶部固定「已选面试官 (N)」可移除胶囊栏（姓名 · 部门 · 工号 `×`）；
     - 连续搜索 + 空输入展示 `最近常用面试官`；
     - 未完成知遇 OneID 授权时，内联展示 `ZHIYU_AUTH_REQUIRED` 警告条 + 「前往『知遇』页授权」快捷按钮（允许先保存配置或去授权，但提示授权前自动推会失败并触发告警）。
4. **底部操作栏**：
   - 校验拦截：当开关为 ON 且 `selectedReviewers.size === 0` 时，禁用确认按钮并内联提示 `请至少绑定 1 位知遇业务面试官后再开启自动推`。
   - 按钮：
     - `取消`
     - 若岗位已定稿（编辑态）：`仅保存设置`（不跳离校准台，适合随时改面试官或一键关闭撤回）
     - 主按钮：`确认定稿并移交 @zp`（编辑态为 `保存并通知 @zp`）：落盘 `calibrationStatus: 'calibrated'` + `handedOverAt` + `autoPushConfig`，生成升级版 `buildBotHandoffCommand`（自动附带「已开启自动推知遇，默认面试官：王磊、李敏；附件原件到位后宿主机自动推送，无需重复调推知遇」或「保持人工审阅模式」）并切回 `@zp` 预填。

---

### 2.3 宿主机确定性自动推送管道（`AutoZhiyuPushService`）

新增独立宿主机服务：`packages/dsh-plugin-recruiting/src/host/services/auto-zhiyu-push-service.ts`

#### 2.3.1 七重确定性门禁（按短路顺序执行，0 侥幸）

对任意触发事件 `(platform, canonicalUid, accountId, jobKeyHint, jobTitleHint, triggerKind, sessionContext)`：

| 顺序 | 门禁项 | 精确判定逻辑 | 未通过时的结构化 `skippedReason` |
| :---: | :--- | :--- | :--- |
| **G0** | **会话安全边界** | 若调用上下文属于 `commission`（`@xs`）或 `[DINGTALK_HM_SESSION]`（外部钉钉用人部门），直接短路拒绝。 | `FORBIDDEN_SESSION_CONTEXT` |
| **G1** | **岗位解析与定稿自动推配置** | 按 `TalentPoolCandidateProfile` + 入参合并 `(platform, accountId, jobKey, jobTitle)` 调用 `jobPromptStore.resolveForJob(...)`（严格遵循 Plan A 账号隔离，绝不跨账号读取他号 JD）：<br>- 必须命中 `matched`；<br>- `matched.calibrationStatus === 'calibrated'`；<br>- `matched.autoPushConfig?.enabled === true` 且 `enabledAt` 为合法时间戳；<br>- `matched.autoPushConfig.reviewerIds.length >= 1`。 | `JOB_NOT_FOUND` / `JOB_NOT_FINALIZED` / `AUTO_PUSH_DISABLED` / `NO_DEFAULT_REVIEWERS` |
| **G2** | **策略 2 本人原件硬门禁** | 候选人必须具备 `attachment.kind === 'original_attachment' && attachment.verified === true`，且由 `ZhiyuPushService` 实时执行 `validateAndReadOriginalAttachment`（存在、1B~30MB、实时 SHA-256 匹配）。在线简历永远短路。 | `MISSING_VERIFIED_ATTACHMENT` |
| **G3** | **历史存量水位线保护** | `attachmentArchivedAt = profile.attachment.archivedAt` 必须非空且 `Date.parse(attachmentArchivedAt) >= Date.parse(autoPushConfig.enabledAt)`。<br>（配合 §1.3 修复：重复归档同 SHA-256 旧文件严格保留首次 `archivedAt`，永不刷新绕过！） | `HISTORICAL_ATTACHMENT_BEFORE_WATERMARK` |
| **G4** | **HR 否决权硬保护** | 使用 Item #223 单一事实源 `classifyHumanJudgment(profile)`：<br>若返回 `'unsuitable'`，**绝对禁止自动推送**（绝不覆写 HR 人工淘汰）。 | `HUMAN_VETOED_UNSUITABLE` |
| **G5** | **AI 初筛准入规则（防冷投递垃圾简历直推业务）** | 读取候选人综合信号（兼容 Item #223）：<br>- `isHumanSuitable = (judgment === 'suitable')`<br>- `isGreeted = Boolean(profile.greeted \|\| profile.greetedAt)`<br>- `latestAiDecision = latestEval?.aiDecision ?? profile.latestAiDecision ?? profile.latestDecision`<br>- `hasGroundedAiReview = !isUnratedCandidateLike(...)`<br>- **AI 淘汰保护**：若 `hasGroundedAiReview && latestAiDecision === 'reject' && !isHumanSuitable` → 拒绝（`AI_REJECTED`）；<br>- **正向准入（默认安全策略）**：必须满足 **`isGreeted \|\| (hasGroundedAiReview && latestAiDecision === 'recommend') \|\| isHumanSuitable`**。<br>- 若为未打招呼且未评级的冷投递 IM 附件 → 返回 `UNRATED_INBOUND_NEEDS_AI_SCREEN`（留在校准台，等 Bot 读附件评出 `recommend` 时由 Trigger 2 自动接力推送！）。 | `AI_REJECTED` / `UNRATED_INBOUND_NEEDS_AI_SCREEN` |
| **G6** | **幂等与并发防重** | 先获取 `ZhiyuPushService` 进程内 `inFlightUidLocks`（key = `${platform}:${canonicalUid}`），再合并 Round/Pool/PushTransaction 权威 `pushState`：<br>- `succeeded` → `ALREADY_PUSHED`（附带既有 `batchId`/`batchUrl`）；<br>- `pushing` → `PUSH_IN_PROGRESS`；<br>- `unknown`（退出码 4 锁定）→ `PUSH_LOCKED_UNKNOWN`；<br>- `failed`：若同 `(attachmentSha256, jobKey)` 刚刚已失败，不在非新下载的 Trigger 2/3 上死循环重试（留给 HR 1 键手动重试或新版本附件触发）。 | `ALREADY_PUSHED` / `PUSH_IN_PROGRESS` / `PUSH_LOCKED_UNKNOWN` |

#### 2.3.2 三个幂等宿主机触发点（全生命周期无死角）
| 触发点 | 挂载位置 | 触发场景与意义 |
| :--- | :--- | :--- |
| **Trigger 1（主力）** | `tools.ts` `recruit_channel_download`（紧接 `archiveVerifiedOriginalAttachment` + `recordAttachmentCapture` 后）<br>& `shell-resume-ingestor.ts` Branch A/B（附件落盘后） | 覆盖最常见 **T0→T1 链路**：已打招呼 / 已 AI 推荐候选人回复发来 PDF/DOCX 附件原件 → 入台后毫秒级触发自动推知遇。 |
| **Trigger 2（冷投递闭环）** | `tools.ts` `recruit_round_save_review`（紧接 `recordRoundEvaluations` + `recordReviewBatch` 后） | 覆盖 **冷投递 IM 附件链路**：候选人先主动发 PDF（Trigger 1 因 `UNRATED_INBOUND_NEEDS_AI_SCREEN` 安全入台未推）→ Bot 调 `recruit_calibration_get` 读附件正文对照定稿 JD 评分并落盘 `decision: 'recommend'` → Trigger 2 命中（且 `attachment.archivedAt >= enabledAt`）→ 自动推知遇！ |
| **Trigger 3（先有附件后打招呼）** | `tools.ts` `recruit_channel_greet`（Item #223 `d2b5e51`，`execute === true && result.ok` 回写 `greeted: true` 后） | 覆盖少数「先收到附件入库、后由 Bot 补打招呼确认意向」场景（严格受 `attachment.archivedAt >= enabledAt` 保护）。 |
| **显式不触发（边界护栏）** | `PATCH /api/recruiting/rounds/:id/candidates/:uid`（HR 在校准台手动点「认同/捞回」） | **故意不触发自动推**：HR 正在校准台亲自审阅操作时，应由 HR 自主点击「推知遇」或批量勾选推送，避免点一下「认同」就在后台悄悄发走造成失控感。 |

---

### 2.4 统一 `ZhiyuPushService.executeAutoPush`、同日合批与 `sourceRunId` 设计

1. **确定性幂等键 `requestId`**：
   ```ts
   // Deterministic key scoped to candidate + exact attachment SHA-256 + bound target job + sorted reviewers
   // Guarantees retries of the exact same auto-push cannot duplicate, while a brand-new resume PDF version
   // or revised reviewer binding can cleanly form a new transaction if previous one failed (never if succeeded/unknown).
   const requestId = `dsh-auto-push-${platform}-${sha256(JSON.stringify({
     platform,
     canonicalUid,
     attachmentSha256,
     jobKey: matchedJobPrompt.jobKey,
     targetJobNorm: normalizeJobTitleForComparison(effectiveTargetJobTitle),
     reviewerIds: sortedReviewerIds
   })).slice(0, 16)}`
   ```
2. **策略 2 授权证明（不削弱手动/Bot 红线）**：
   - `ZhiyuClient.pushBatch` 保持 `if (!params.confirmedByUser) throw USER_CONFIRMATION_REQUIRED`；
   - 仅宿主机 `ZhiyuPushService.executeAutoPush()` 在校验过 `autoPushConfig.enabled === true && calibrationStatus === 'calibrated'` 后，向 `zhiyuClient.pushBatch` 传入 `confirmedByUser: true, pushMode: 'auto', autoPushAuthorization: { jobKey, enabledAt }`；
   - Bot 工具 `recruit_zhiyu_push` 永远走 `previewOrExecuteBotPush()`，无法伪造 `pushMode: 'auto'`。
3. **北京时间同日合批 vs 拆批（兼容 Item #184 `e406cd5` 与 Item #193 跨岗）**：
   - 当 `pushMode === 'auto'` 时，检索 `configStore.listPushTransactions()` 中**同北京时间自然日**（`formatBeijingIsoDate(tx.createdAt) === todayBeijingDate`）且满足全部 6 项精确相等的既有 `succeeded` 事务：
     1. `tx.platform === platform`
     2. `tx.account === account`
     3. `tx.pushMode === 'auto'`
     4. `tx.autoPushJobKey === matchedJobPrompt.jobKey`
     5. `normalizeJobTitleForComparison(tx.recommendedJobTitle ?? tx.sourceJobTitle ?? '') === normalizeJobTitleForComparison(effectiveTargetJobTitle)`
     6. `sortedEqual(tx.reviewerIds, uniqueReviewerIds)`
   - **命中当日既有自动推批次**：复用 `sameDayAutoTx.batchId` 作为 `appendTo`（`revisionReason: '定稿岗位当日新收附件自动追加推送'`），复用其 `sourceRunId` 与 `sourceBatchId`，避免同一天内 5 位候选人刷出 5 个单人批次打扰业务面试官；
   - **未命中（当日首推 / 跨日 / HR 改了默认面试官或默认推荐岗）**：新建独立批次，`sourceRunId` 按 `buildAutoPushDerivedSourceRunId(roundId, effectiveJobKey, requestId, nowDate)`（含日期 + `requestIdTail8` UUID 熵，跨岗仍带 `-xjob-` 并附原岗位溯源备注），标题默认 `${platformCn}-${effectiveTargetJobTitle}-自动推-${beijingYYYYMMDD}`。
4. **成功与失败状态持久化（全链路落盘 + SSE）**：
   - **成功**：写 `CandidatePushState = { status: 'succeeded', requestId, batchId, pushMode: 'auto', autoPushedAt: completedAt, autoPushError: null, autoPushErrorCode: null, lastError: null, reconciledAt: null }`，同步至 Round + `TalentPoolStore` + `CaptureBatchStore` 并广播 `batch_update` SSE；同时向 `configStore.recordRecentReviewers(reviewerProfiles)` 沉淀常用面试官，并调 `blockerWatcher?.markZhiyuAutoPushRecovered()` 自动消退此前的知遇授权/自动推告警！
   - **失败（如 `ZHIYU_AUTH_REQUIRED` / 上游 4xx/5xx / 网络失败）**：写 `CandidatePushState = { status: 'failed', requestId, batchId: null, pushMode: 'auto', autoPushAttemptedAt: nowIso, autoPushError: friendlyMessage, autoPushErrorCode: code, lastError: friendlyMessage }`，**注意**：若因 `ZHIYU_AUTH_REQUIRED` 在调用 `zhiyuClient.pushBatch` 之前就被前置拦截，仍必须将 `failed` 状态持久化到候选人 `pushState`（回写 Round / `TalentPoolStore` + 广播 SSE），否则校准台看不到「⚠ 自动推失败」标记！
   - **未知态（退出码 4）**：严格延续 Strategy 2 永久锁定 `status: 'unknown', locked: true, pushMode: 'auto'`，校准台显示 `● 待对账`，严禁换键重推。

---

### 2.5 零静默失败通知（复用 Item #192 `SpecialistBlockerWatcher`）

在 `SpecialistBlockerWatcher` 新增 `reportAutoPushFailure(input)`：
- **输入**：`{ platform, accountId, candidateUid, candidateName, jobTitle, targetJobTitle, errorCode, errorMessage, isUnknownLocked, sessionId? }`
- **域隔离守卫**：跳过 `isCommissionSession` / `isDingTalkHmSession`。
- **分级指纹与防刷屏冷却（5 分钟，恢复即清零）**：
  - `errorCode === 'ZHIYU_AUTH_REQUIRED'` → 指纹 `zhiyu:auto_push:auth`，`targetView: 'zhiyu'`，标题 `知遇未授权 · 自动推知遇暂停`，建议指引 `请前往左侧「知遇」页完成一次 OneID 设备码授权；已收到附件的候选人（如 ${candidateName}）已安全留在校准台，授权后可一键重试推送。`
  - `isUnknownLocked === true`（退出码 4）→ 指纹 `zhiyu:auto_push:unknown:${candidateUid}`，`targetView: 'review'`，标题 `自动推知遇结果未知 · 需只读对账`，建议指引 `请前往「校准台」对「${candidateName}」执行只读对账，严禁重复提交。`
  - 其他上游/网络错误 → 指纹 `zhiyu:auto_push:upstream:${jobKey}`，`targetView: 'review'`，标题 `自动推知遇失败（${candidateName}）`，建议指引 `附件原件已安全留在校准台，请点击「自动推失败 · 重试」手动补推。`
- **双通道必达**：立即广播 `blocker_alert` SSE（桌面顶栏吸顶提醒条 + `@zp` 未读红点 + 失焦 macOS 通知）并注入干净 `[URGENT_BLOCKER_ESCALATION]` 至 `@zp` 当前活跃主会话（卡点熔断特权，禁 `NO_REPLY`）。

---

### 2.6 跨端对齐与 Schema 契约增量

#### 2.6.1 共享类型与 Zod Schema 增量（100% 向后兼容）
- `packages/dsh-plugin-recruiting/src/shared/types.ts` & `src/shared/schemas.ts`：
  1. `CandidatePushState` 新增可选字段：`pushMode?: 'manual' | 'auto' | null`、`autoPushedAt?: string | null`、`autoPushAttemptedAt?: string | null`、`autoPushError?: string | null`、`autoPushErrorCode?: string | null`；
  2. `PushTransaction` 新增可选字段：`pushMode?: 'manual' | 'auto' | null`、`autoPushJobKey?: string | null`；
  3. `JobAutoPushConfig` 接口 + `jobAutoPushConfigSchema`（含 `.refine()`：当 `enabled === true` 时 `reviewerIds.length >= 1`），挂在 `JobPromptRecord.autoPushConfig` 与 `upsertJobPromptInputSchema.autoPushConfig`；`JobPromptRecord` 与 `AvailableJobOption` 附带可选 `handedOverAt?: string | null`、`autoPushEnabled?: boolean`；
  4. `BlockerSourceKind` 新增 `'auto_push_failed'`。

#### 2.6.2 桌面端 UI 视觉与交互增量（零界面膨胀）
- **左侧候选人列表（`ReviewWorkbench.tsx:1774-1815`）**：
  - `status === 'succeeded' && pushMode === 'auto'` → **`✓ 已自动推知遇`**（emerald 胶囊，tooltip 显示时间与目标岗）；
  - `status === 'succeeded'`（手动）→ 维持 **`✓ 已推知遇`**；
  - `status === 'failed' && pushMode === 'auto'` → **`⚠ 自动推失败`**（rose/amber 胶囊，仍保持勾选框可用！）；
  - `status === 'unknown'` → 维持 **`● 待对账`**。
- **右侧候选人主舞台（`ReviewWorkbench.tsx:2266-2310`）**：
  - `status === 'succeeded' && pushMode === 'auto'` → 按钮展示 **`✓ 已自动推知遇 ↗`**（点击直达知遇批次）；
  - `status === 'failed' && pushMode === 'auto'` → 主按钮升级为 **`⚠ 自动推失败 · 一键重试`**，点击打开 `PushPreviewModal` 并**自动预填该岗位绑定的默认推荐岗 + 默认面试官**（HR 只需确认 1 次即补推成功！），并在标题下方展示 1 行简洁失败原因提示条（若错误码为 `ZHIYU_AUTH_REQUIRED`，附「去『知遇』页授权」直达链）。
- **顶部校准状态胶囊（`ReviewWorkbench.tsx:1013-1028`）**：
  - 当聚焦岗位 `calibrated && autoPushConfig?.enabled` 时显示可点击胶囊 **`已定稿 · 自动推知遇`**，点击直接打开 `FinalizationHandoverModal` 查看/改面试官/1 键撤回。

#### 2.6.3 移动端（`apps/mobile`）与公网中继（`services/relay-gateway`）兼容性
- **`services/relay-gateway`**：**0 改动**（已验证透传全部 JSON 字段）。
- **现有手机端 `v1.2.6+13`（零强升兼容）**：`CandidatePushStateInfo.parse()`（`apps/mobile/lib/core/recruiting_models.dart:165-180`）忽略新增可选字段；自动推成功的候选人天然被识别为 `isSucceeded == true`（显示「已推知遇」且禁用重复推送），自动推失败的候选人显示原件就绪且可一键手动补推。
- **手机端增量体验升级（轻量可选，≤40 行 Dart，保留既有 Widget Key）**：
  - `recruiting_models.dart`：`CandidatePushStateInfo` 增加 `pushMode`、`autoPushedAt`、`autoPushError` 解析与 `isAutoPushed` / `isAutoPushFailed` getter；
  - `recruiting_batches_view.dart:777-801` & `candidate_resume_page.dart:343-370, 1641-1655`：分别展示 `已自动推知遇` / `自动推失败` 徽标（复用 l10n key）。

#### 2.6.4 Bot 工具与提示词防重推对齐
1. **`recruit_channel_download`（`tools.ts`）**：返回值 `data.autoPushResult` 含 `{ attempted, status, skippedReason?, batchId?, batchUrl?, recommendedJobTitle?, reviewerNames?, errorCode?, errorMessage?, doNotCallZhiyuPushAgain }`；
2. **`recruit_round_save_review`（`tools.ts` + `dsh-plugin.ts:461-503` `SAVE_REVIEW_OUTPUT_SCHEMA`）** 与 **`recruit_channel_greet`（`tools.ts`）**：附带可选 `autoPushResults`；
3. **`recruit_calibration_list` / `recruit_calibration_get`（Item #223 `d2b5e51` `tools.ts` + `dsh-plugin.ts` `CALIBRATION_LIST_OUTPUT_SCHEMA`）**：新增 `pushMode`、`autoPushedAt`、`autoPushError`；
4. **`recruit_job_prompt_get`（`dsh-plugin.ts:506-533, 760-779`）**：暴露 `calibrationStatus`、`version`、`autoPushSummary`；
5. **系统提示与 Presets 同步**（`dsh-plugin.ts` `RECRUITING_SYSTEM_PROMPT_BASE`、`presets/bots-team.json`、`presets/skills/zp-dispatch-playbook/SKILL.md`、`presets/zhiyu-recruiting/AGENTS.md`）：
   - 明确告知 Bot：当 `recruit_channel_download` / `recruit_round_save_review` / `recruit_channel_greet` 返回 `autoPushResult.doNotCallZhiyuPushAgain === true`（`status === 'succeeded'`）时，**严禁再调用 `recruit_zhiyu_push`**，直接用业务人话告知 HR 已自动发起知遇业务筛选并附面试官与批次链接；
   - 若返回 `skippedReason === 'UNRATED_INBOUND_NEEDS_AI_SCREEN'`，说明是冷投递未评级附件，应先调 `recruit_calibration_get` 研读附件正文对照定稿 JD 评分并调 `recruit_round_save_review`（判 `recommend` 即自动触发知遇推送）；
   - 若返回 `status === 'failed'`，直接向 HR 清晰说明原因（如知遇未授权）与校准台 1 键重试入口。

---

## 3. 拟变更文件清单（Gate 2 审批通过后实施）

### 3.1 后端（`@ciqtek/dsh-plugin-recruiting` Host & Shared）
| 文件 | 变更类型 | 职责摘要 |
| :--- | :--- | :--- |
| `packages/dsh-plugin-recruiting/src/shared/types.ts` | 修改 | 新增 `JobAutoPushConfig`、`JobAutoPushReviewerSnapshot`、`CandidatePushMode`、`AutoPushAttemptResult`；扩展 `JobPromptRecord`、`AvailableJobOption`、`CandidatePushState`、`PushTransaction`、`BlockerSourceKind`。 |
| `packages/dsh-plugin-recruiting/src/shared/schemas.ts` | 修改 | 扩展 `jobPromptRecordSchema`、`upsertJobPromptInputSchema`（含开启必选 ≥1 面试官约束）、`candidatePushStateSchema`、`pushTransactionSchema`。 |
| `packages/dsh-plugin-recruiting/src/host/services/job-prompt-store.ts` | 修改 | `upsert()` 持久化 `autoPushConfig`、服务端强签 `enabledAt` 水位线、降级自动关闭开关、保留既有 `autoPushConfig`、`listAvailableJobs()` 透出 `autoPushEnabled`。 |
| `packages/dsh-plugin-recruiting/src/host/services/talent-pool-store.ts` | 修改 | 修复 `archiveAttachmentIfVerified()`（同 SHA-256 重复归档保留原 `archivedAt` 并返回 `isNewAttachment`）；`recordRoundEvaluations` / `pickPushState` 保留 `pushMode`/`autoPushedAt`/`autoPushError`；新增轻量 `recordCandidatePushState()` 供前置失败落盘。 |
| `packages/dsh-plugin-recruiting/src/host/services/capture-batch-store.ts` | 修改 | `mergeCanonicalPushState` 与 `txPushState` 投影保留 `pushMode`/`autoPushedAt`/`autoPushError`/`autoPushErrorCode`。 |
| `packages/dsh-plugin-recruiting/src/host/services/zhiyu-client.ts` | 修改 | `PushBatchParams` 支持 `pushMode`、`autoPushAuthorization`；实现自动推同日合批（严格校验 `reviewerIds` + `autoPushJobKey` + 目标岗位一致）与 `pushMode` 落盘至 `PushTransaction` 及候选人 `pushState`。 |
| `packages/dsh-plugin-recruiting/src/host/services/zhiyu-push-service.ts` | 修改 | 新增进程内 per-canonical-UID 单飞互斥锁（保护 HTTP/Bot/Auto 三路并发）；新增 `executeAutoPush()` 统一入口；`mergePushStates` 保留自动推字段。 |
| `packages/dsh-plugin-recruiting/src/host/services/auto-zhiyu-push-service.ts` | **新增** | 宿主机确定性自动推编排服务：7 重硬门禁（会话隔离、Plan A 定稿解析、策略 2 原件、水位线、HR 否决权、AI 初筛准入、并发/幂等）、前置失败持久化、对接 `SpecialistBlockerWatcher.reportAutoPushFailure()`。 |
| `packages/dsh-plugin-recruiting/src/host/services/specialist-blocker-watcher.ts` | 修改 | 新增 `reportAutoPushFailure()`（`source: 'auto_push_failed'`，0s 宽限即时唤醒 `@zp` + 顶栏横幅 + 5 分钟分组冷却）与 `markZhiyuAutoPushRecovered()` 自动消退。 |
| `packages/dsh-plugin-recruiting/src/host/tools.ts` | 修改 | 在 `recruit_channel_download`（Trigger 1）、`recruit_round_save_review`（Trigger 2）、`recruit_channel_greet`（Trigger 3）接入 `autoZhiyuPushService`；在 `recruit_calibration_list/get` 暴露 `pushMode`/`autoPushedAt`/`autoPushError`。 |
| `packages/dsh-plugin-recruiting/src/host/services/shell-resume-ingestor.ts` | 修改 | Branch A/B 附件归档后接入可选 `autoZhiyuPushService`（严格受 `enabledAt` 水位线约束）。 |
| `packages/dsh-plugin-recruiting/src/host/http-api.ts` & `src/host/index.ts` | 修改 | `http-api.ts` `PUT /api/recruiting/job-prompts/:jobKey` 透传 `autoPushConfig`/`handedOverAt`；`index.ts` 装配 `autoZhiyuPushService` 并注入 `toolRegistry`/`httpRouter`。 |
| `packages/dsh-plugin-recruiting/src/host/dsh-plugin.ts` | 修改 | 更新 `JOB_PROMPT_RECORD_SCHEMA`、`formatLosslessJobPromptGetResult`、`SAVE_REVIEW_OUTPUT_SCHEMA`、`CALIBRATION_LIST_OUTPUT_SCHEMA` 与系统提示词防重推规则。 |

### 3.2 前端（Desktop Client）、移动端（可选轻量同步）与 Presets
| 文件 | 变更类型 | 职责摘要 |
| :--- | :--- | :--- |
| `packages/dsh-plugin-recruiting/src/client/components/Modals.tsx` | 修改 | 抽出共享 `<ZhiyuReviewerMultiPicker />`；新增 `FinalizationHandoverModal`（定稿移交 + 默认推荐岗/多面试官绑定 + 自动推开关 + 1 键撤回）；`PushPreviewModal` 支持 `initialRecommendedJobTitle` / `initialReviewers`（用于失败一键重试预填）。 |
| `packages/dsh-plugin-recruiting/src/client/components/RecruitingReviewTab.tsx` | 修改 | `handleHandoffToBot` 改为打开 `FinalizationHandoverModal`；修复 Plan A 多账号透传原 `platform`/`jobId`/`accountId`；点击「自动推失败 · 一键重试」自动回填默认推荐岗与面试官打开 `PushPreviewModal`。 |
| `packages/dsh-plugin-recruiting/src/client/components/ReviewWorkbench.tsx` | 修改 | 列表与主舞台新增 `✓ 已自动推知遇`、`⚠ 自动推失败`（+ 一键重试按钮与原因条）；顶栏已定稿胶囊支持展示 `已定稿 · 自动推知遇` 并点击直达设置弹窗。 |
| `packages/dsh-plugin-recruiting/src/client/lib/calibration-utils.ts` & `src/client/types.ts` | 修改 | 扩展 `buildBotHandoffCommand` 附带自动推状态摘要；同步 `UpsertJobPromptPayload` 类型。 |
| `presets/bots-team.json`、`presets/skills/zp-dispatch-playbook/SKILL.md`、`presets/zhiyu-recruiting/AGENTS.md` | 修改 | 同步防重推规范与冷投递附件评分接力自动推指引。 |
| `apps/mobile/lib/{core/recruiting_models,ui/recruiting_batches_view,ui/candidate_resume_page}.dart` | 修改（可选轻量） | 解析 `pushMode`/`autoPushError` 并展示 `已自动推知遇` / `自动推失败` 徽标（`services/relay-gateway` **0 改动**）。 |

---

## 4. 测试与评测计划（Test & Eval Plan）

### 4.1 后端单元测试矩阵（新增 `tests/item-230-finalized-jd-auto-push.test.ts`，全离线 Vitest 沙箱）
| 编号 | 测试场景 | 核心断言 |
| :--- | :--- | :--- |
| **UT-01** | **定稿自动推配置校验与版本不污染** | 未选面试官开启 `autoPushConfig.enabled: true` → 被 Zod/Store 拒绝（`AUTO_PUSH_REVIEWER_REQUIRED`）；在 `calibrating` 态开启 → 被拒绝；在 `calibrated` 态绑定 2 位面试官开启 → 服务端写入 `enabledAt` 且 JD `version` 不自增；关闭开关 → `enabled: false, enabledAt: null` 但保留已选面试官；修改 JD 文案或回滚版本不丢失 `autoPushConfig`。 |
| **UT-02** | **T0→T1 端到端自动推成功（核心闭环）** | 岗位已定稿并开启自动推 → 候选人 T0 打招呼进台（`online_only`）→ T1 调 `recruit_channel_download` 归档已验证 PDF → ① 先落盘 `TalentPoolStore` + 置顶前台 `CaptureBatchStore`；② 宿主机自动调 `ZhiyuPushService.executeAutoPush`；③ 落盘 `pushMode: 'auto'`, `autoPushedAt`, `status: 'succeeded'` + 广播 SSE；④ `recruit_channel_download` 返回 `autoPushResult: { status: 'succeeded', batchUrl, doNotCallZhiyuPushAgain: true }`；⑤ `recruit_calibration_list/get` 可读到 `pushMode: 'auto'`。 |
| **UT-03** | **策略 2 在线简历硬阻断** | 仅有在线简历无已验证 PDF/DOCX 附件 → Trigger 2/3 均短路 `MISSING_VERIFIED_ATTACHMENT`，0 知遇网络调用。 |
| **UT-04** | **HR 否决权硬保护** | 候选人被 HR 标为 `false_positive` 或 `aligned + aiReject`（`classifyHumanJudgment === 'unsuitable'`）后收到附件原件 → 仍入校准台留痕，但自动推硬短路 `HUMAN_VETOED_UNSUITABLE`，0 网络调用。 |
| **UT-05** | **冷投递未评级 IM 附件安全保护 + Trigger 2 接力** | 未打招呼、无 AI 评分的冷投递 IM 候选人发来 PDF → `recruit_channel_download` 入台留痕并返回 `skippedReason: 'UNRATED_INBOUND_NEEDS_AI_SCREEN'`（0 推知遇）；随后 Bot 调 `recruit_round_save_review(decision: 'recommend')` → Trigger 2 自动触发推送知遇成功！若判 `reject` → 短路 `AI_REJECTED`。 |
| **UT-06** | **历史存量水位线硬保护（含同 SHA-256 重复下载）** | 在 `T=10:00` 归档候选人 A 的 PDF → `T=10:05` 开启岗位自动推（`enabledAt=10:05`）→ ① 开关保存本身 0 推送；② `T=10:06` 重复下载候选人 A 的相同 SHA-256 PDF → `archivedAt` 保持 `10:00 < 10:05` → 短路 `HISTORICAL_ATTACHMENT_BEFORE_WATERMARK`；③ `T=10:07` 候选人 A 发送全新内容 PDF（新 SHA-256）→ `archivedAt=10:07 >= 10:05` → 正常自动推送！ |
| **UT-07** | **并发单飞锁与 Bot 二次调用防重** | 同时并发触发 `recruit_channel_download` 自动推与手动 `executePushForHttp` / Bot `recruit_zhiyu_push` → 仅发出 **1 次** `screening_upload_batch` 网络写入，另一路被单飞锁串行化并返回 `CANDIDATE_ALREADY_PUSHED`。 |
| **UT-08** | **多账号 Plan A 隔离与跨岗自动推** | BOSS 账号 A 开启自动推、账号 B 同名岗位未开启 → 账号 B 收到附件绝不误读账号 A 的自动推配置；绑定自定义 `recommendedJobTitle` 时自动生成 `-xjob-` 独立批次并附原岗位溯源备注，本地 `round.jobContext` 0 污染。 |
| **UT-09** | **同日自动推合批 vs 换面试官/跨日拆批** | 同北京时间日先后收到候选人 A、B 附件（同账号/同目标岗/同面试官集合）→ B 自动 `appendTo` A 的批次；HR 中途修改默认面试官后收到 C 附件 → 自动拆建新批次（绝不混入旧面试官批次）。 |
| **UT-10** | **零静默故障处理（`ZHIYU_AUTH_REQUIRED` / 500 / 退出码 4）** | 知遇未授权时收到附件 → 附件仍完整留在校准台、`pushState` 持久化为 `{ status: 'failed', pushMode: 'auto', autoPushErrorCode: 'ZHIYU_AUTH_REQUIRED' }`、`SpecialistBlockerWatcher.reportAutoPushFailure()` 立刻推 SSE + 唤醒 `@zp` 主会话（5 分钟冷却内第 2 份附件不刷屏）；授权恢复后手动重试成功自动消退告警；退出码 4 未知态永久锁死 `status: 'unknown', locked: true`。 |
| **UT-11** | **安全域隔离（`@xs` & `[DINGTALK_HM_SESSION]`）** | 外部钉钉 HM 会话与销售提成会话触发时自动推短路且 0 告警泄漏；`recruit_calibration_list/get` 输出严格通过 `CALIBRATION_LIST_OUTPUT_SCHEMA`（`additionalProperties: false`）。 |

### 4.2 前端与移动端测试（Vitest jsdom + Flutter Test）
- `packages/dsh-plugin-recruiting/tests/item-230-auto-push-ui.test.tsx`：
  - `FinalizationHandoverModal`：未选面试官禁开开关、多面试官累加与移除、跨岗建议联动、保存并移交 `@zp`、1 键关闭撤回；
  - `ReviewWorkbench`：`✓ 已自动推知遇`、`⚠ 自动推失败` 徽标与主舞台 1 键重试预填默认面试官与推荐岗位；顶栏 `已定稿 · 自动推知遇` 胶囊交互。
- `apps/mobile/test/recruiting_calibration_test.dart`：新增 `pushMode: 'auto'`（成功 / 失败）解析与向后兼容测试。

### 4.3 离线 Eval 与上线前门禁
- `npm run build` + `npx eslint --max-warnings 0 .` + `npx vitest run`（全量绿）；
- `services/relay-gateway` 全量单测通过且 `git diff services/relay-gateway` 为空；
- `bash scripts/security-audit.sh` 0 findings；
- 若同步合入移动端轻量徽标：`flutter analyze`（0 issues）+ `flutter test` 全绿；
- **端到端演示验收（Stage 4 / Gate 3 前）**：在隔离测试工作区验证「定稿绑定 2 位面试官开启自动推 → 模拟收到已验证 PDF → 校准台出现 `✓ 已自动推知遇` → 模拟停授权再收 1 份 PDF → 校准台出现 `⚠ 自动推失败` + 顶栏红条 + `@zp` 主动人话提醒 → 1 键撤回关闭开关后收到第 3 份 PDF 停留在人工审阅态」。

---

## 5. 主人最终拍板记录（Gate 1 / Gate 2 已锁定，`e2875`）

1. **决策 1（冷投递未评级 IM 附件策略 — 已锁定）**：
   - **全量入台、主动必评、高分自动推、低分留台审阅**（0 多余 UI 开关）：
     - 所有主动沟通/冷投递 IM 附件无论评分高低一律 100% 进入前台校准台（`isVisibleInCalibrationWorkbench` 对 `sourcingChannel === 'im'` 与已核验原件恒为真，低分/`reject` 也完整留台可见）；
     - Trigger 1（`recruit_channel_download`）对未评级冷投递附件返回 `skippedReason: 'UNRATED_INBOUND_NEEDS_AI_SCREEN'` 及明确 `nextAction`，指导 Bot 先调 `recruit_calibration_get` 研读附件正文对照定稿 JD 评分并调用 `recruit_round_save_review` 落盘（不论高分或低分均落盘入台）；
     - Trigger 2（`recruit_round_save_review`）在判 `decision === 'recommend'` 且满足 7 重门禁时由宿主机自动推送知遇；`review` / `reject` 留在校准台供 HR 审阅，不打扰业务面试官。

2. **决策 2（同日自动推批次聚合策略 — 已锁定）**：
   - 采用 **北京时间同日智能合批**：仅当 `(platform, account, pushMode: 'auto', autoPushJobKey, normalized effectiveTargetJobTitle, sorted reviewerIds)` 全部精确匹配当天既有 `succeeded` 自动推批次时自动 `appendTo`；跨北京时间自然日、更换默认面试官或修改目标推荐岗位时自动拆建独立新批。

3. **工程交付边界（已锁定）**：
   - 直接基于 Item #223 本地提交 `d2b5e51` 创建本地分支 `zhupeng0812-pixel/feat-finalized-jd-auto-push`（不改动 `feat-calibration-bot-loop` 分支指针）；
   - 严格保持本地提交：不合并 `main`、不推送远端、不热挂任何 HR Mac、`apps/mobile/pubspec.yaml` 维持 `1.2.6+13`、`services/relay-gateway/*` 保持 0 改动。
