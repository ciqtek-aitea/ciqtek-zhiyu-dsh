# Tech Spec & Eval Design：北森 AI 电话双端工作台与自动回读闭环（Item #347）

- **版本**：v1.0（Stage 2 技术方案与评测设计，待 Owner Gate 2 审批）
- **日期**：2026-12-16
- **工作分支**：`zhupeng0812-pixel/feat-beisen-ai-phone-ui-347`（线性基于 `main @ 3097983b`）
- **上游批准文档**：
  - Gate 1 PRD：[docs/01-beisen-ai-phone-ui-prd.md](./01-beisen-ai-phone-ui-prd.md)
  - Stage 1.5 UI/UX 定稿规范（主笔：`bot:UI设计师-Gemini`）：[docs/01.5-beisen-ai-phone-ui-spec.md](./01.5-beisen-ai-phone-ui-spec.md)
  - 高保真离线交互原型：[docs/prototype-beisen-ai-phone/index.html](./prototype-beisen-ai-phone/index.html)
  - 底层协议实证基线：[docs/item-342-beisen-ai-phone-discovery.md](./item-342-beisen-ai-phone-discovery.md)、[docs/item-342-live-test-report.md](./item-342-live-test-report.md)
- **零侵入硬约束**：
  - `patches/`：**0 字节改动**（无需重打包桌面端 DMG，桌面端全量通过 `@ciqtek/dsh-plugin-recruiting` 插件热挂）
  - `services/`：**0 字节改动**（已核实 `services/relay-gateway/src/agent.mjs:520-552` 动态将全部 `/__dsh_bots/recruiting/*` 转发至本机回环 `RecruitingMobileBridge` `/recruiting-mobile/*`，直接复用即可）

---

## 1. 架构总览与端到端数据流

本方案复用 Item #342 已上线的 `BeisenMavensPhoneService`（个人北森 `0600` 会话单向只读 + `AIIntelligent` / `Recruitment` 隔离 Quark 签名 + `09:00–21:00` 门禁 + `0600 wx` 防重账本），在其上补齐**统一台账聚合与同人防重锁**、**只读预检适配器**、**后台 12 秒自动只读轮询与 `@beisen` 安全推送引擎**、**桌面端插件双视图 UI**与**移动端只读查阅桥接 + Flutter 3 段顶栏**。

```mermaid
flowchart TB
  subgraph DESKTOP["桌面端 Electron / React 插件（packages/dsh-plugin-recruiting/src/client）"]
    D_TAB["BeisenBrowserTab.tsx<br/>36px 顶栏：[北森网页 | AI 电话 (M)]"]
    D_WEB["MultiPageWebviewStack<br/>CSS visibility/zIndex 保活层（绝不卸载）"]
    D_PHONE["BeisenAiPhoneView.tsx<br/>44px 状态条 + 328px 台账 + 大空间 AI 摘要"]
    D_DRAWER["BeisenAiPhoneDrawer.tsx<br/>480px 两段式 HITL 抽屉（预检 → 确认卡 → 拨出/透传）"]
    D_TAB --> D_WEB
    D_TAB --> D_PHONE
    D_PHONE --> D_DRAWER
    D_PHONE -->|"去北森看档案（零刷新切回 + 轻提示条）"| D_WEB
  end

  subgraph MOBILE["移动端 Flutter App（apps/mobile，1.2.7+14 → 1.2.8+15）"]
    M_HUB["RecruitingHubTab（位于 ConnectedTab 外部）<br/>40px 三段顶栏：[校准台 (N) | 知遇 | AI 电话 (M)]"]
    M_ZY["ZhiyuEmbedView<br/>24×7 公网直连（电脑离线不受影响）"]
    M_LIST["BeisenAiPhoneView<br/>KPI + 筛选 + 卡片 / 离线降级卡"]
    M_DETAIL["BeisenAiPhoneDetailPage（隐藏底栏）<br/>完整摘要 + 吸底[刷新回读 | 去 @beisen 跟进]"]
    M_CHAT["Tab 0 ChatPage(@beisen)<br/>带脱敏上下文预填（绝不自动发送）"]
    M_HUB --> M_ZY
    M_HUB --> M_LIST
    M_LIST --> M_DETAIL
    M_DETAIL -->|"pendingChatNavigationProvider"| M_CHAT
  end

  subgraph GATEWAY["公网中继与本机 Agent（services/relay-gateway — 0 字节改动）"]
    GW["OneID BFF + Device Token 鉴权<br/>/__dsh_bots/recruiting/* → 127.0.0.1:<port>/recruiting-mobile/*"]
  end

  subgraph HOST["DSH Host 插件（packages/dsh-plugin-recruiting/src/host）"]
    HTTP["http-api.ts<br/>/api/recruiting/beisen/phone/*<br/>（Owner Peer 鉴权）"]
    SSE["dsh-plugin.ts SSE<br/>/api/recruiting/events<br/>event: beisen_phone_update"]
    MBRIDGE["RecruitingMobileBridge<br/>127.0.0.1:0 + X-Recruiting-Internal-Token<br/>严格仅开放只读+回读 3 路由（零拨号写口）"]
    TOOLS["dsh-plugin.ts Tools<br/>recruit_beisen_phone_*<br/>（仅限 @beisen / @zp）"]
    SVC["BeisenMavensPhoneService（v2 扩展）<br/>同 applyId 活跃锁 / confirmToken 幂等重放<br/>slotMismatch 校验 / 统一台账投影"]
    PREFLIGHT["BeisenPhonePreflightService<br/>候选人/面试官/日历时段/模板只读预检"]
    POLLER["BeisenPhoneAutoPoller<br/>12s 纯只读轮询 · 10min 硬上限<br/>GetTaskHistoryV2 优先 · 0 重拨"]
    LEDGER[("~/.local/state/beisen-web/<br/>phone-call-ledger/*.json (0600)<br/>phone-templates-cache.json (0600)")]
    PUSH["@beisen 安全回读推送器<br/>按 asyncTaskId 持久化去重<br/>零自动外呼触发 / 零无限循环"]
  end

  subgraph BEISEN["北森云端（https://cloud.italent.cn & https://openapi.italent.cn）"]
    MAVENS["Mavens+ AIRecruiter<br/>GetUserTasksByCursor / GetAsyncTaskListByCursor<br/>GetTaskHistoryV2 / CreateTask / Chat / Continue / StopConversation"]
    WEBAPI["Personal Web (Quark a=Recruitment)<br/>/api/v2/UI/TableList(ApplyList) / GetApplyDetailHeaderById<br/>GetApplyExtraDetail / GetUsersByKeywordWithoutAuth"]
    OPENAPI["Official OpenAPI<br/>Calendar/GetByOwnerAndTime（可选增强）"]
  end

  D_PHONE <-->|"Owner Peer HTTP"| HTTP
  D_DRAWER <-->|"Owner Peer HTTP"| HTTP
  D_TAB <-->|"EventSource"| SSE
  M_LIST <-->|"/__dsh_bots/recruiting/beisen/phone/*"| GW
  M_DETAIL <-->|"/__dsh_bots/recruiting/beisen/phone/*"| GW
  GW <-->|"Loopback + Token"| MBRIDGE

  HTTP --> SVC
  HTTP --> PREFLIGHT
  MBRIDGE -->|"只读/回读"| SVC
  TOOLS --> SVC
  SVC --> LEDGER
  SVC -->|"initiated 入队"| POLLER
  POLLER -->|"12s GetAsyncTaskListByCursor"| MAVENS
  POLLER -->|"终态 readback"| SVC
  POLLER -->|"广播"| SSE
  POLLER -->|"终态单次去重推送"| PUSH
  SVC <--> MAVENS
  PREFLIGHT <--> WEBAPI
  PREFLIGHT <--> OPENAPI
  PREFLIGHT <-->|"模板缓存/零拨打探针"| MAVENS
```

### 关键架构决策（基于现有代码 100% 审计确认）

1. **移动端同源数据通道（`services/` 0 字节改动）**：
   - 经核实 `apps/mobile/lib/core/recruiting_api.dart` 与 `services/relay-gateway/src/agent.mjs:520-552`，手机端并不直连桌面 `/api/recruiting/*`，而是经加密中继访问 `/__dsh_bots/recruiting/*`，由本机 `agent.mjs` 动态重写为 `/recruiting-mobile/*` 并附 `X-Recruiting-Internal-Token` + `X-Recruiting-Device-Id` 转发给插件内嵌的回环服务 `RecruitingMobileBridge`（`127.0.0.1:0`）。
   - 因此，桌面端使用 `/api/recruiting/beisen/phone/*`（完整读写 + 预检），移动端通过 `RecruitingMobileBridge` 仅暴露 `/recruiting-mobile/beisen/phone/calls`、`/calls/:id`、`/calls/:id/readback` **3 个纯只读/回读白名单路由**（硬隔离，物理上不暴露 `execute`/`continue` 拨号写接口），且在 `BRIDGE_FEATURES` 中新增 `'beisen_phone_readback'` 供手机端版本能力探测。
2. **双引擎同源驱动自动轮询**：
   - 无论外呼由**桌面抽屉 HTTP API** 还是 **`@beisen`/`@zp` 工具调用（`recruit_beisen_phone_call`）**发起，只要 `executeCall` / `continueCall` 返回 `status === 'initiated'`，统一由 `BeisenMavensPhoneService` 事件钩子注册进 `BeisenPhoneAutoPoller`，确保桌面台账、SSE、`@beisen` 会话与手机端 100% 实时一致。
3. **电子浏览器保活零刷新（Electron 实证模式）**：
   - 经核实 `MultiPageWebviewStack.tsx:495-506`，Electron `<webview>` 不能使用 `display: none` 隐藏（会导致 Chromium 合成层挂起或滚动位丢失），必须沿用既有已验证的 `position: absolute; inset: 0; visibility: hidden; pointer-events: none; z-index: 0` + `aria-hidden="true"` + `inert` 保活隐藏模式。

---

## 2. 后端 HTTP API、移动端桥接与 SSE 契约

### 2.1 鉴权与统一信封

| 通道 | 路径前缀 | 鉴权机制 | 未授权响应 |
|---|---|---|---|
| **桌面端**（`http-api.ts` + `dsh-plugin.ts`） | `/api/recruiting/beisen/phone/*` 及 SSE `/api/recruiting/events`、`/api/recruiting/channels/events` | DSH `webServer` `auth: 'required'` + `peer?.principal.kind === 'owner'`（`dsh-plugin.ts:11214-11238`） | `403 FORBIDDEN_OWNER_REQUIRED` |
| **移动端**（`RecruitingMobileBridge`） | `/__dsh_bots/recruiting/beisen/phone/*` → `/recruiting-mobile/beisen/phone/*` | 公网网关 OneID BFF (`X-OneID-Access`) + 配对设备 Bearer Token + 本机回环 `127.0.0.1` + `timingSafeEqual(X-Recruiting-Internal-Token)` | `401 ONEID_SESSION_REQUIRED` / `401 DEVICE_UNAUTHORIZED` / `403 FORBIDDEN_NON_LOOPBACK` / `501 RECRUITING_MOBILE_BRIDGE_UNAVAILABLE` |

- 成功响应信封遵循 `http-api.ts` 既有规范：`{ ok: true, data: <T>, ... }`（带 `cache-control: no-store`）；错误响应：`{ ok: false, error: { code, message, remediation?, details? } }`。
- **全局脱敏铁律**：所有响应 JSON 字段统一经 `sanitizeBeisenPhoneText()` 处理，手机号仅允许 `157****2171` 掩码，严禁返回 Cookie、`quark_s`、签名 URL、原始邮箱或身份证号。

### 2.2 统一核心数据结构（`packages/dsh-plugin-recruiting/src/shared/types.ts`）

```ts
export type BeisenPhoneUiStatus = 'calling' | 'connected' | 'unreached' | 'unknown' | 'failed'

export interface BeisenPhoneSlotVerification {
  readonly status: 'matched' | 'mismatch' | 'unverifiable' | 'not_applicable'
  readonly selectedSlotRaw: string | null
  readonly matchedSlot: BeisenPhoneTimeSlot | null
  readonly offeredSlots: readonly BeisenPhoneTimeSlot[]
  readonly reason: string | null
}

export interface BeisenPhoneCitationItem {
  readonly id: number
  readonly source: string
  readonly quote: string
}

export interface BeisenPhoneCallListItem {
  /** 稳定主键：优先 operationId；历史远端无本地账本时为 `mavens:<taskId>` */
  readonly id: string
  readonly operationId: string | null
  readonly taskId: string | null
  readonly conversationId: string | null
  readonly asyncTaskId: string | null
  readonly applyId: string | null
  readonly candidateName: string
  readonly phoneMasked: string | null
  readonly jobId: string | null
  readonly jobTitle: string | null
  readonly scenario: BeisenPhoneScenario
  readonly scenarioLabel: string // '自助约面' | '人才激活·白领' | '人才激活·蓝领' | '人才激活'
  readonly templateId: string | null
  readonly templateName: string | null
  readonly interviewerName: string | null
  readonly interviewerUserId: number | null
  readonly interviewWayLabel: string | null
  readonly uiStatus: BeisenPhoneUiStatus
  readonly logicalStatus: string | null // Running / Pending / CompletedUnread / CompletedRead / Error
  readonly ledgerStatus: string | null  // initiated / outcome_unknown / needs_confirmation / completed / failed / cancelled
  readonly pollerState: 'watching' | 'settled' | 'timed_out' | null
  readonly calledAt: string // ISO 8601
  readonly endedAt: string | null
  readonly durationLabel: string | null
  readonly shortConclusion: string
  readonly selectedSlot: string | null
  readonly slotMismatch: boolean
  readonly slotVerification: BeisenPhoneSlotVerification
  readonly intentionLevel: string | null
  readonly summaryText: string | null
  readonly rawAssistantText: string | null
  /** 仅当北森真实回执包含可溯源引文片段时填充，严禁前端/后端编造 */
  readonly citations: readonly BeisenPhoneCitationItem[]
  readonly readbackSource: 'history_cache' | 'view_result_prompt' | 'async_status_only' | null
  readonly cacheHit: boolean
  readonly pushedToBeisenAt: string | null
  readonly retryAllowed: false
  readonly totalDials: 1 | 0
  readonly errorCode: string | null
  readonly errorMessage: string | null
}
```

### 2.3 桌面端完整路由清单（`/api/recruiting/beisen/phone/*`）

| # | Method & Path | 写/读属性 | 请求参数（Zod 强校验） | 响应 `data` 结构 | 关键错误码 |
|---|---|---|---|---|---|
| 1 | `GET /api/recruiting/beisen/phone/status` | **纯只读** | `?verify=0\|1` | `{ ok, loggedIn, aiRecruiterAccessible, operatorName, tenantId, withinCallingWindow, currentAsiaShanghaiTime, callingWindowLabel: "09:00–21:00", counts: { all, calling, connected, unreached, unknown }, activePollingCount, syncedAt, errorCode, remediation }` | `BEISEN_WEB_AUTH_EXPIRED`, `BEISEN_WEB_QUARK_DRIFT`, `BEISEN_MAVENS_AGENT_UNAVAILABLE` |
| 2 | `GET /api/recruiting/beisen/phone/calls` | **纯只读（0 重拨）** | `?status=all\|calling\|connected\|unreached\|unknown&q=<kw>&sync=0\|1&limit=50` | `{ items: BeisenPhoneCallListItem[], counts: { all, calling, connected, unreached, unknown }, withinCallingWindow, currentAsiaShanghaiTime, beisenLoggedIn, syncedAt, degradedReason }` | 同上（未登录时降级返回本地账本历史 + `beisenLoggedIn: false`） |
| 3 | `GET /api/recruiting/beisen/phone/calls/:id` | **纯只读** | `:id` = `operationId` 或 `mavens:<taskId>` 或 `taskId` | `{ item: BeisenPhoneCallListItem, auditTrace: { operationId, taskId, conversationId, asyncTaskId, intentHashPrefix, ledgerPathBasename, writesPerformed, pollerAttempts, pollStartedAt, lastPolledAt, notifiedAt, notifiedChannel } }` | `404 BEISEN_PHONE_CALL_NOT_FOUND` |
| 4 | `POST /api/recruiting/beisen/phone/calls/:id/readback` | **只读优先（最多 1 次幂等回读，0 重拨）** | Body: `{ allowFetchResult?: boolean }`（默认 `true`） | `{ item: BeisenPhoneCallListItem, source: 'history_cache'\|'view_result_prompt'\|'async_status_only', writesPerformed: 0\|1, slotMismatch: boolean, notifiedNow: boolean }` | `404 BEISEN_PHONE_CALL_NOT_FOUND`, `401 BEISEN_WEB_AUTH_EXPIRED`, `409 OPERATION_ALREADY_ATTEMPTED_READ_HISTORY` |
| 5 | `GET /api/recruiting/beisen/phone/preflight/applicants` | **纯只读** | `?q=<姓名/职位/编号>&limit=15` | `{ items: Array<{ applyId, applicantId, candidateCode, candidateName, phoneMasked, jobId, jobCode, jobTitle, stageName, activeCall: { id, operationId, status, calledAt } \| null }>, source: 'beisen_web_apply_list'\|'local_fallback', partialFieldNote: string \| null }` | `400 BEISEN_PHONE_BARE_PHONE_SEARCH_BLOCKED`（命中 11 位裸手机号） |
| 6 | `GET /api/recruiting/beisen/phone/preflight/interviewers` | **纯只读** | `?q=<姓名>` | `{ ok, ambiguous, candidates: BeisenScreenerCandidate[], exactMatches: BeisenScreenerCandidate[], uniqueInterviewer: BeisenScreenerCandidate \| null, remediation }` | `400 BEISEN_WEB_PREFLIGHT_FAILED` |
| 7 | `POST /api/recruiting/beisen/phone/preflight/slots` | **纯只读** | Body: `{ interviewerUserId: number, durationMinutes?: number (15..240, def 60), daysAhead?: number (1..14, def 7) }` | `{ slots: Array<{ startTime, endTime, displayLabel, dayLabel }>, source: 'beisen_calendar'\|'workday_template_fallback', maxSelectable: 15, fallbackNotice: string \| null }` | `400 BEISEN_PHONE_PREFLIGHT_FAILED` |
| 8 | `GET /api/recruiting/beisen/phone/preflight/templates` | **纯只读（零拨打）** | `?refresh=0\|1` | `{ templates: Array<{ templateId, templateName, categoryLabel, previewText: string \| null }>, source: 'local_cache'\|'history_cache'\|'live_probe', syncedAt, emptyReason: string \| null }` | `401 BEISEN_WEB_AUTH_EXPIRED` |
| 9 | `POST /api/recruiting/beisen/phone/calls/preview` | **纯只读（0 Mavens 写入）** | Body: `BeisenPhonePreviewInput`（`scenario`, `applyId`, `candidateName`, `jobId`, `jobTitle`, `interviewerUserId`, `interviewerName`, `interviewTypeName`, `interviewWayId`, `videoWay`, `durationMinutes`, `reservableTimes`, `templateId`, `templateName`, `extraInstruction`） | `BeisenPhoneCallResult`（含 `confirmToken`, `confirmExpiresAt`, `confirmationCard`, `suggestedOperationId`, `preflightSummary`） | `400 BEISEN_PHONE_CANDIDATE_RECORD_REQUIRED`, `400 BEISEN_PHONE_SINGLE_CANDIDATE_ONLY`, `400 BEISEN_PHONE_SLOTS_LIMIT_EXCEEDED`, `403 BEISEN_PHONE_OUTSIDE_CALLING_WINDOW`, `409 BEISEN_PHONE_ACTIVE_CALL_EXISTS` |
| 10 | `POST /api/recruiting/beisen/phone/calls/execute` | **受控单次外呼** | Body: `BeisenPhoneExecuteInput`（必含 `confirmedByUser: true`, `confirmToken`, `operationId` 及与 preview 哈希一致的完整意图字段） | `BeisenPhoneCallResult & { idempotentReplay?: boolean, callItem?: BeisenPhoneCallListItem }` | `400 BEISEN_PHONE_CONFIRMATION_REQUIRED`, `400 BEISEN_PHONE_CONFIRM_TOKEN_INVALID/EXPIRED/MISMATCH`, `403 BEISEN_PHONE_OUTSIDE_CALLING_WINDOW`, `409 BEISEN_PHONE_ACTIVE_CALL_EXISTS`, `409 OPERATION_ALREADY_ATTEMPTED_READ_HISTORY`, `502 BEISEN_WEB_OUTCOME_UNKNOWN` |
| 11 | `POST /api/recruiting/beisen/phone/calls/continue` | **受控人工二次确认续传** | Body: `BeisenPhoneContinueInput`（`confirmedByUser: true`, `continueToken`, `operationId`, `answers?`, `replyText?`） | `BeisenPhoneCallResult & { callItem?: BeisenPhoneCallListItem }` | `400 BEISEN_PHONE_CONTINUE_TOKEN_INVALID/EXPIRED/MISMATCH`, `400 BEISEN_PHONE_ANSWERS_REQUIRED`, `403 BEISEN_PHONE_OUTSIDE_CALLING_WINDOW` |
| 12 | `POST /api/recruiting/beisen/phone/calls/cancel` | **受控取消待确认会话** | Body: `{ continueToken?, taskId?, conversationId? }` | `BeisenPhoneCallResult` (`status: 'cancelled'`) | `400 BEISEN_PHONE_PREFLIGHT_FAILED` |

### 2.4 移动端桥接白名单路由（`RecruitingMobileBridge`，严格零拨号写口）

在 `packages/dsh-plugin-recruiting/src/host/services/recruiting-mobile-bridge.ts` 新增且**仅新增**以下 3 条只读/回读路由（以及更新 `BRIDGE_FEATURES` 加入 `'beisen_phone_readback'`）：

| 手机端请求路径（经中继） | 本机桥接路径 | 能力与审计约束 |
|---|---|---|
| `GET /__dsh_bots/recruiting/beisen/phone/calls` | `GET /recruiting-mobile/beisen/phone/calls` | 100% 只读，返回 `{ items, counts, withinCallingWindow, currentAsiaShanghaiTime, beisenLoggedIn, syncedAt }` |
| `GET /__dsh_bots/recruiting/beisen/phone/calls/:id` | `GET /recruiting-mobile/beisen/phone/calls/:id` | 100% 只读，返回 `{ item, auditTrace }` |
| `POST /__dsh_bots/recruiting/beisen/phone/calls/:id/readback` | `POST /recruiting-mobile/beisen/phone/calls/:id/readback` | 只读优先（0 重拨），并在 `0600 mobile-calibration-audit.jsonl` 记录 PII-free 审计行（`action: 'beisen_phone_readback'`, `uid: taskId`, `resultCode`） |

> **安全边界**：若任何客户端向 `/recruiting-mobile/beisen/phone/calls/execute`、`/preview`、`/continue` 等写路径发请求，桥接白名单直接返回 `404 ROUTE_NOT_FOUND`。移动端需要外呼跟进时一律走详情页「去 `@beisen` 跟进」跳至 Tab 0 聊天页走两段式确认卡。

### 2.5 SSE 实时推送契约（复用 `/api/recruiting/events` 与 `/api/recruiting/channels/events`）

在 `dsh-plugin.ts` 的 `handleChannelsSse` 中新增两类 SSE 事件（与现有 `status`、`batch_update`、`beisen_status`、`blocker_alert` 共用长连接，不新开连接）：

1. **连接建连快照（`event: beisen_phone_snapshot`）**：
   ```json
   {
     "counts": { "all": 7, "calling": 2, "connected": 3, "unreached": 1, "unknown": 1 },
     "activePollingCount": 2,
     "withinCallingWindow": true,
     "updatedAt": "2026-12-16T08:30:00.000Z"
   }
   ```
2. **增量变更广播（`event: beisen_phone_update`）**：
   - 触发时机：外呼发起（`initiated` / `needs_confirmation` / `outcome_unknown`）、轮询状态跃迁、终态自动回读完成（`settled`）、手动回读刷新、`10min` 轮询超时（`timed_out`）。
   ```json
   {
     "reason": "initiated" | "poll_tick" | "readback_completed" | "poll_timeout" | "manual_readback",
     "call": { "...BeisenPhoneCallListItem (脱敏)..." },
     "counts": { "all": 7, "calling": 1, "connected": 4, "unreached": 1, "unknown": 1 },
     "activePollingCount": 1,
     "updatedAt": "2026-12-16T08:32:20.000Z"
   }
   ```

---

## 3. 后台自动轮询状态机、0600 账本扩展与 `@beisen` 安全推送契约

### 3.1 `0600` 持久化账本扩展（Schema v2，向后兼容 v1）

存储路径沿用 `~/.local/state/beisen-web/phone-call-ledger/<operationId>.json`（目录 `0700`，文件 `O_EXCL 'wx' 0600`，原子更新 `writeJsonFileAtomically0600`）。读取时兼容现有 `schemaVersion: 1` 记录（缺失字段默认 `null`）。

```ts
export interface BeisenPhoneLedgerEntryV2 {
  readonly schemaVersion: 1 | 2
  readonly operationId: string
  readonly action: 'execute' | 'continue' | 'readback'
  readonly intentHash: string
  readonly confirmTokenHash?: string | null // SHA-256(confirmToken)，支撑同一 confirmToken 幂等重放
  readonly applyId?: string | null          // 小写 GUID，支撑同人活跃锁（防重拨）
  readonly scenario?: BeisenPhoneScenario | null
  readonly candidateName?: string | null
  readonly phoneMasked?: string | null      // 强制 157****2171，严禁存明文手机号
  readonly jobId?: string | null
  readonly jobTitle?: string | null
  readonly interviewerUserId?: number | null
  readonly interviewerName?: string | null
  readonly interviewTypeName?: string | null
  readonly interviewWayId?: number | null
  readonly durationMinutes?: number | null
  readonly templateId?: string | null
  readonly templateName?: string | null
  /** 自助约面预检提交的可选时段快照（1..15），用于回读时确定性校验 slotMismatch */
  readonly offeredReservableTimes?: readonly BeisenPhoneTimeSlot[] | null
  readonly taskId: string | null
  readonly conversationId: string | null
  readonly asyncTaskId: string | null
  readonly status:
    | 'outcome_unknown'
    | 'initiated'
    | 'needs_confirmation'
    | 'completed'
    | 'failed'
    | 'cancelled'
  readonly retryAllowed: false
  readonly attemptedAt: string
  readonly updatedAt: string
  readonly errorCode: string | null
  // --- Item #347 自动轮询与去重推送持久化字段 ---
  readonly pollerState?: 'watching' | 'settled' | 'timed_out' | null
  readonly pollStartedAt?: string | null
  readonly lastPolledAt?: string | null
  readonly pollAttempts?: number
  readonly lastReadback?: {
    readonly source: 'history_cache' | 'view_result_prompt' | 'async_status_only'
    readonly logicalStatus: string | null
    readonly customStatusText: string | null
    readonly startTime: string | null
    readonly endTime: string | null
    readonly callSummary: BeisenPhoneStructuredCallSummary | null
    readonly slotMismatch: boolean
    readonly slotVerification: BeisenPhoneSlotVerification
    readonly readbackAt: string
  } | null
  readonly notifiedAt?: string | null
  readonly notifiedMessageId?: string | null
  readonly notifiedChannel?: 'beisen_passive' | 'beisen_followup' | 'sse_only' | null
}
```

### 3.2 同 `applyId` 活跃锁、`confirmToken` 幂等重放与 `slotMismatch` 校验

1. **同 `applyId` 防重活跃锁（`BEISEN_PHONE_ACTIVE_CALL_EXISTS`）**：
   - 在 `previewCall()` 与 `executeCall()` 中，扫描本地 `phone-call-ledger/*.json` 中所有 `action ∈ {'execute','continue'}` 且 `applyId === intent.applyId` 的记录：
   - 凡满足 `status === 'outcome_unknown'`，或 `status === 'initiated'` 且 `pollerState !== 'settled'`（排除 `lastReadback.logicalStatus ∈ {'CompletedUnread','CompletedRead','Error','ErrorRead'}`），或 `status === 'needs_confirmation'`（未取消且 30 分钟内），一律视为**同人活跃/未决锁**：
     - `executeCall()`：**无条件硬拦截**（`409 BEISEN_PHONE_ACTIVE_CALL_EXISTS`），附 `{ existingOperationId, existingTaskId, existingAsyncTaskId, existingStatus }`，0 写入、0 拨打。
     - `previewCall()`：同样返回 `status: 'blocked'`, `blockedCode: 'BEISEN_PHONE_ACTIVE_CALL_EXISTS'` 与原任务引用（前端抽屉展示警示条与「查看原任务并只读回读」按钮）；仅当原任务经只读回读确认进入终态（`completed`/`failed`/`cancelled`）后，锁自动释放。
2. **`confirmToken` 幂等重放（防双击/弱网重提交）**：
   - 计算 `confirmTokenHash = sha256(confirmToken)`。
   - 内存表 `inFlightExecutions: Map<string, Promise<BeisenPhoneCallResult>>` 合并同 `confirmTokenHash` 的并发双击请求，直接 await 同一事务返回。
   - 若 `confirmToken` 已被消费，检查磁盘账本中是否存在相同 `confirmTokenHash` 的记录：
     - 若 `existing.intentHash === intentHash` 且（未传冲突 `operationId` 或 `existing.operationId === opId`）：**幂等返回原事务结果**（`idempotentReplay: true`，0 额外 Mavens 请求、0 重拨）。
     - 若 `existing.intentHash !== intentHash`：硬拒 `BEISEN_PHONE_CONFIRM_TOKEN_MISMATCH`。
3. **回读选定时段一致性校验（`slotMismatch`）**：
   - 仅对 `scenario === 'self_reservation_call'` 且 `offeredReservableTimes?.length > 0` 且 `callSummary.selectedSlot` 非空的记录执行确定性比对函数 `verifySelectedSlotAgainstOffered(selectedSlot, offeredReservableTimes)`：
   - 解析器支持北森实测中文与标准日期格式（如 `2026年10月30日（周五）14:00-15:00`、`12/18(周五) 14:30-15:30`、`2026-12-18 14:30~15:30`），提取 `(year?, month, day, startHHMM, endHHMM)` 与每个 `offered` 槽位比对：
     - 精确命中任一预检槽位 → `status: 'matched', slotMismatch: false`；
     - 成功解析出明确日期/时段但**不在**预检槽位集合内 → `status: 'mismatch', slotMismatch: true, reason: '候选人回执选定时段不在本次预检提供的可选时段内，请 HR 核实'`；
     - 无法从非结构化文本提取时间段 → `status: 'unverifiable', slotMismatch: false`（不误报，UI 展示原始 `selectedSlot` 文本）。

### 3.3 后台纯只读自动轮询状态机（`BeisenPhoneAutoPoller`）

```mermaid
stateDiagram-v2
  [*] --> Watching: execute/continue 返回 initiated\n(或 Host 启动恢复 10min 内未结账本)
  Watching --> Watching: 每 12s 纯只读 GetAsyncTaskListByCursor\nstatus ∈ {Running, Pending} 且 elapsed < 10min\n(单任务串行防重入，0 写操作)
  Watching --> ReadbackPull: logicalStatus ∈ {CompletedUnread, CompletedRead, Error, ErrorRead}
  Watching --> TimedOut: elapsed >= 10min (或达到 50 轮上限)\n记 pollerState='timed_out'，发 SSE，0 重拨
  Watching --> AuthPaused: 收到 BEISEN_WEB_AUTH_EXPIRED / QUARK_DRIFT\n暂停轮询并发 SSE 提示重登（恢复登录态后可手动刷新回读）
  ReadbackPull --> Settled: 1) 先查 GetTaskHistoryV2（命中 0 写入）\n2) 缺失时按稳定 rb_<asyncTaskId> 发 1 次 viewResultPrompt\n3) 计算 slotMismatch + 原子写 0600 账本\n4) 广播 SSE beisen_phone_update
  Settled --> NotifyBeisen: 检查 ledger.notifiedAt === null
  NotifyBeisen --> Done: 持久化 notifiedAt/notifiedMessageId\n安全推送 1 条去重卡片到 @beisen\n(失败降级 sse_only，绝不阻塞)
  TimedOut --> [*]
  AuthPaused --> [*]
  Done --> [*]
```

**关键运行约束**：
- **轮询间隔与硬上限**：默认 `pollIntervalMs = 12_000`（12 秒），硬上限 `maxDurationMs = 600_000`（10 分钟 / 最多 50 轮）；支持构造参数注入可控时钟/间隔供单测与 Eval 毫秒级验证。
- **启动自愈（Restart-Safe Recovery）**：Host 启动且 `skipStartupHydration !== true` 时，扫描 `phone-call-ledger/*.json`：
  - 若存在 `status === 'initiated'` 且 `pollerState !== 'settled'` 且距 `attemptedAt < 10min` 的任务，自动重新挂载到 `Watching`；
  - 若距 `attemptedAt >= 10min` 且尚未回读，执行 **1 次只读检查**（`GetAsyncTaskListByCursor` + `GetTaskHistoryV2`）对账结态，若已终态且 `notifiedAt === null` 则补推 1 次去重摘要，若仍未终态则标 `timed_out`；
  - 凡 `notifiedAt !== null` 的记录，重启后**绝不重复推送**。
- **零重拨保证**：`BeisenPhoneAutoPoller` 仅持有只读轮询方法与 `readback()` 引用，**物理上不调用** `executeCall()` / `continueCall()` / `CreateTask` / `RetryAsyncTask`。

### 3.4 安全 `@beisen` 自动回读推送契约（零误触写操作、零无限循环、零 `patches/` 改动）

经审计 `dsh-plugin.ts:9736-9745`、`specialist-blocker-watcher.ts:716-800` 与 `guard-policy.ts:90-440`，设计双层安全推送策略：

1. **目标会话严格限定**：
   - 从 `<dshHome>/cache/bots/bots.json` 仅解析 `handle === 'beisen'` 的主会话 `sessionId`（绝不推向 `@xs`、外部 `[DINGTALK_HM_SESSION]` 或子工单会话）。
2. **重启安全幂等去重**：
   - 构造确定性消息 ID：`beisen:phone:readback:<asyncTaskId>`（若无 `asyncTaskId` 则用 `<operationId>`）。
   - 推送前通过 `phone-call-ledger/<operationId>.json` 内存互斥锁 + 原子检查 `notifiedAt === null`，**先写入 `notifiedMessageId` 与 `notifiedAt` 再发消息**（宁可极端崩溃漏推由桌面/移动台账可见，绝不重复轰炸 HR）。
3. **非触发 / 零循环双通道投递**：
   - **优先通道（Passive Zero-LLM Append）**：若运行态 `agent.session` 暴露只追加不唤起 LLM 的方法（如 `appendEvent` / `appendAssistantMessage`），直接写入一条 `assistant/message` 卡片，**0 Token 消耗、0 LLM 回合**，桌面与手机端 `@beisen` 聊天列表直接可见。
   - **兼容兜底通道（DSH 现有已验证 `agent.followup` + 三重防火墙）**：当宿主仅暴露 `agent.followup(message)`（与 `SpecialistBlockerWatcher` 实测一致）时，投递严格受控的只读播报消息：
     ```ts
     const message = Object.freeze({
       id: `bots:report:beisen-phone-readback-${shortHash(dedupeKey)}`,
       role: 'user',
       content: Object.freeze([Object.freeze({ type: 'text', text: readbackNoticeText })]),
       source: Object.freeze({ kind: 'agent-message', form: 'relay' })
     })
     ```
     其中 `readbackNoticeText` 以 `[BEISEN_PHONE_READBACK_NOTIFY]` 开头，包含完整脱敏中文结果卡与强指令：**「仅原样输出下方通话结果卡片给 HR，严禁调用任何工具、严禁发起外呼、严禁联系其他 Bot，输出完毕立即结束本轮。」**
   - **三重安全防火墙（代码级验证）**：
     1. **写操作硬封禁**：`source.kind === 'agent-message'` + `bots:report:` + `[BEISEN_PHONE_READBACK_NOTIFY]`（需加入 `guard-policy.ts` 的 `AUTOMATED_TURN_MARKER_PATTERNS`）会被 `detectAutomatedTurnSource()` 确定性识别，本回合内 `evaluateBeisenPhoneToolGuard` / `evaluateBeisenToolGuard` 永久拦截任何 `execute/continue/cancel` 或 OpenAPI/Offer 写工具（`NON_HUMAN_TURN_MUTATION_FORBIDDEN`）。
     2. **零污染后续人工回合**：依托 `3097983b` 已落地的 `inspectCurrentTurnFromSessionLog`（仅扫描当前 `turn/start` 之后事件），一旦播报回合 `turn/end`，HR 下一句在 `@beisen` 回复「帮我换个时段重拨」时 `hasExplicitHumanCurrentTurn === true` 且 `automatedSource === null`，完全不受历史播报污染。
     3. **零级联/无限循环**：
        - `SpecialistBlockerWatcher` 显式忽略 `bots:report:beisen-phone-readback-` 前缀与 `[BEISEN_PHONE_READBACK_NOTIFY]`，绝不会把「未接通」或「待核实」回读播报误判为卡点升级给 `@zp`；
        - 播报回合不产生新 `asyncTaskId`，不触发 `BeisenPhoneAutoPoller` 重入；
        - 若 `@beisen` 当前无活跃 `sessionId` 或 `resolveAgent` 失败，记录 `notifiedChannel: 'sse_only'` 并优雅降级，桌面 SSE 与手机端仍正常可见。

---

## 4. 预检数据源策略（100% 实证端点，零猜测，透明降级）

桌面端「发起 AI 外呼」抽屉的 4 项只读预检均基于已审计验证的真实北森接口，明确声明主通道与字段缺失时的诚实降级策略：

| 预检能力 | 主数据源（Live-Verified） | 备选 / 增强数据源 | 部分字段缺失 / 接口不可用时的确定性降级 |
|---|---|---|---|
| **1. 搜索北森在档候选人（锁定唯一 `applyId`）** | **Personal Web `POST /api/v2/UI/TableList`**（`app=Recruitment`, `metaObjName=Recruitment.Apply`, `viewName=Recruitment.SingleObjectListView.ApplyList`, `searchView=Recruitment.ApplySearch`，经 `beisenService.webProtocol.withControlledSerialLock(..., { broadcastBusy: false })`）。<br>• 若查询词匹配 `^C\d+$`（应聘者编号），使用已实证的 `Recruitment.PersonProfile.RecruitV6SearchSpecialFiledCandidateId`；<br>• 若查询词为中文姓名/职位关键词，使用 `ApplyList` 搜索项检索并结合 `GetApplyDetailHeaderById` + `GetApplyExtraDetail` 精确锁定 `applyId`、`applicantId`、`JobCode`、`JobName`、`CurrentProcessPhaseName`、`LockedJobName`。 | 若列表视图未返回 `Mobile` 字段，不伪造手机号，返回 `phoneMasked: null`（前端显示「北森档案已绑定」）；同时合并本地历史账本中已知的脱敏候选人信息辅助快速命中。 | • **11 位裸手机号硬拦截**：匹配 `/^1[3-9]\d{9}$/` 直接返回 `400 BEISEN_PHONE_BARE_PHONE_SEARCH_BLOCKED`，零网络请求，引导改用姓名/应聘者编号检索；<br>• 若 `ApplyList` 姓名搜索项在当前租户视图结构变化导致空结果，诚实返回 `partialFieldNote` 提示 HR 可直接输入北森应聘者编号（如 `C00264426`）或从旁侧「北森网页」复制申请单编号定位，**绝不编造 `applyId`**。 |
| **2. 搜索面试官（唯一 `userId`）** | **复用既有 `BeisenWebProtocolService.searchScreener(keyword)`**（`GET /AppFSystemMRest/100000/UserControl/GetUsersByKeywordWithoutAuth`，已在筛选流程全量实测）。返回 `{ userId, name, department, accountHint }`。 | 无须额外接口。 | • 命中 `>= 2` 位同名同事时原样透传 `ambiguous: true` 与完整候选人列表（含部门 + 脱敏账号提示），由 HR 在抽屉下拉中显式点选唯一 `userId`，严禁默认取第 1 个或以操作人顶替。 |
| **3. 未来可选面试时段（1..15 个，Asia/Shanghai）** | **官方 OpenAPI `Calendar/GetByOwnerAndTime`**（经 `beisenService.callAction({ action: 'GetByOwnerAndTime', params })`，严格遵守 `< 30` 天窗口与 `YYYY-MM-DDTHH:mm:ss` 裸北京时间格式）。拉取面试官未来 5–7 个工作日忙闲，按 `durationMinutes`（默认 60 分钟）在 `09:30–11:30` / `14:00–17:30` 自动扣除冲突日程，输出最多 15 个未来空闲时段（`source: 'beisen_calendar'`）。 | 支持 HR 在抽屉内手动追加/微调未来自定义时段（前端与后端均校验 `startTime < endTime`、严格晚于当前北京时间、总数 `1..15`）。 | • 若本机未配置北森 OpenAPI 凭据（`BEISEN_CREDENTIALS_MISSING`）或租户日历接口返回无权限，自动返回未来 5 个工作日标准工作时段候选池（`source: 'workday_template_fallback'`），并附明确说明条「未读取到北森日历忙闲，以下为常规工作日建议时段，请核对面试官日程后勾选」，绝不伪装成已查过日历。 |
| **4. 租户已启用求职意向外呼模板** | **Tier 1（0 写入秒级缓存）**：先读 `~/.local/state/beisen-web/phone-templates-cache.json`（`0600`，按 `tenantId` 隔离，TTL 24h）及 `GetTaskHistoryV2` 中既有 `GetIntentionCallTemplates` 历史输出。<br>**Tier 2（按需零拨打探测）**：缓存未命中或 HR 显式点击「刷新模板」时，复用单次只读 Mavens 会话触发 `MainProcessToolsApi/GetIntentionCallTemplates({})`（提示词明禁发起外呼并断言 `AsyncTask === 0` 且 0 外呼工具调用），解析并持久化缓存。 | 当前租户 `616719` 已实证 2 套启用模板（`人才激活智能外呼_白领` / `人才激活智能外呼_蓝领`）。 | • 若租户实际返回 0 个启用模板，返回 `{ templates: [], emptyReason: '当前租户尚未在北森后台「智能外呼/外呼管理」启用信息收集模板' }`，禁用意向外呼提交按钮，绝不硬编码假模板。 |

> **关键设计注意**：所有个人北森预检调用传入 `{ broadcastBusy: false }`（与 `beisen-offer-protocol-service.ts:1022` 一致），确保只读搜索候选人/面试官时**不会**触发 `BeisenBrowserTab` 全屏「北森私有协议执行中」互斥锁遮罩，保证流畅交互。

---

## 5. 桌面端 React 组件设计（严格对齐 UI Spec v1.5，0 字节 `patches/` 改动）

所有改动严格限定在 `packages/dsh-plugin-recruiting/src/client/` 与 `src/shared/`，100% 复用 `packages/dsh-plugin-recruiting/src/client/styles/tokens.css` 亮/暗双主题语义变量（`--bg-canvas` / `--bg-subtle` / `--bg-elevated` / `--bg-inset` / `--bg-row-selected` / `--accent-ai` / `--action-primary-bg` / `--status-*`）。

### 5.1 `BeisenBrowserTab.tsx` 最小侵入扩展

1. **顶栏分段控制器（36–38px 原生顶栏内）**：
   - 在 `beisen-state-badge` 右侧增加 `1px × 16px` 细竖分割线与双段胶囊 `data-testid="beisen-subview-switch"`：
     - `北森网页`（`data-testid="beisen-seg-web"`）
     - `AI 电话`（`data-testid="beisen-seg-phone"`），当 `callingCount > 0` 时显示带脉冲点的计数角标 `data-testid="beisen-phone-calling-badge"`。
   - **动态精简右侧工具栏**：
     - 当 `subView === 'phone'` 时，隐藏网页专属 `<WebviewNavControls />` 与 `beisen-home-btn`；
     - **始终保留**右侧 `beisen-sync-status`、`beisen-sync-verify-btn`、`beisen-relogin-btn` 与 `headerAction`；
     - 在 `AI 电话` 模式下点击「重新登录北森」自动切回 `subView = 'web'` 并导航登录页；登录过期/漂移时的 `beisen-remediation-banner` 在双视图下保持可见。
2. **北森网页保活层（Electron `<webview>` 零卸载、零刷新）**：
   - 主内容容器设为 `relative min-h-0 flex-1 overflow-hidden`，内置两个并列子层：
     - **北森网页层（`data-testid="channel-pane-beisen"`）**：始终保持挂载，通过 `visibility: subView === 'web' ? 'visible' : 'hidden'`, `pointerEvents: subView === 'web' ? 'auto' : 'none'`, `zIndex: subView === 'web' ? 2 : 0`, `aria-hidden={subView !== 'web'}`, `inert={subView !== 'web'}` 控制显隐（1:1 复刻 `MultiPageWebviewStack.tsx:495-506`）。
     - **AI 电话工作台层（`data-testid="beisen-ai-phone-pane"`）**：当 `subView === 'phone'` 时挂载显示于 `zIndex: 3`（懒初始化首屏列表，切换不销毁北森网页）。
3. **「去北森看档案」无缝联动**：
   - `BeisenAiPhoneView` 触发回调 `onOpenInBeisenWeb({ candidateName, applyId, jobTitle })` → `BeisenBrowserTab` 切换 `subView = 'web'` 并在 `<MultiPageWebviewStack />` 顶部展示 1 行可关闭的轻量定位提示条（`data-testid="beisen-web-candidate-banner"`，含 `applyId` 一键复制按钮），**绝不调用 `reload()` 或覆盖当前北森子页签 URL**。
4. **SSE 角标实时保活**：
   - 在 `BeisenBrowserTab.tsx` 既有 `EventSource` 订阅（L471）上追加监听 `beisen_phone_snapshot` 与 `beisen_phone_update`，实时更新顶栏 `AI 电话 [M]` 徽标，并把最新快照透传给 `BeisenAiPhoneView`（避免重复建立第二条 SSE 连接）。

### 5.2 `BeisenAiPhoneView.tsx`（静谧听风 · Quiet Voice Ledger）

- **顶部 44px 状态与操作条**：
  - 左：`09:00–21:00` 合规时段胶囊（时段内绿点 `外呼时段内 · 09:00–21:00`；时段外琥珀锁 `非外呼时段 · 21:00–09:00 禁拨`，每秒/每分钟按 `Asia/Shanghai` 与服务端时钟校准）+ 可点击 KPI 过滤芯片（`进行中` · `已接通` · `未接通/待核实`，启用 `tabular-nums`）。
  - 右：`刷新台账`（纯只读 `GET /calls?sync=1`，0 重拨）+ 主按钮 `+ 发起 AI 外呼`（`!withinCallingWindow || !isVerifiedOnline` 时禁用并附明确 tooltip）。
- **左台账（固定 `328px`）+ 右阅读舞台（`flex-1`）**：
  - **左侧台账**：搜索框（姓名/职位/`applyId`）+ 4 态单行筛选条（`全部` / `进行中` / `已接通` / `未接通`）+ 3 行极简候选人列表（第 1 行姓名 + 脱敏手机 + 语义状态胶囊；第 2 行截断职位 + 场景微标；第 3 行 1 行结论 + 拨打时间）。
  - **右侧详情阅读舞台（`max-w-[780px]` 居中留白）**：
    - 头部：身份元数据 + 仅 **2 个高频动作**（`刷新回读`、`去北森看档案`）。点击 `刷新回读` 命中缓存时展示 Toast `命中 GetTaskHistoryV2 历史缓存 · 0 写入 · 绝不重拨`。
    - 差异化核心结论卡：
      - `connected`（自助约面）：绿框高亮已选时段 + 面试官 + 面试形式 + `@beisen` 推送时间戳；若 `slotMismatch === true` 额外展示琥珀警示条「回执时段与预检选项不一致，请 HR 核实」。
      - `connected`（人才激活）：展示意向评级 + 使用模板 + 通话时长 + 推送回执。
      - `calling`：柔蓝呼吸条展示 `AIRecruiter 外呼进行中 · 后台每 12 秒纯只读轮询 AsyncTask（绝不重拨）`（若 `pollerState === 'timed_out'` 则提示「已达 10 分钟轮询上限，请手动点击刷新回读」）；通话未终态绝不虚构时长/摘要。
      - `unreached`：琥珀条展示未接通原因 + 零自动重拨保障。
      - `unknown` (`outcome_unknown`)：危险警示卡说明 `0600` 账本已锁死防重，仅允许点「刷新回读」纯只读对账。
    - 完整 AI 通话摘要区：`14.5px` / `line-height: 1.78`，仅当 `item.citations.length > 0` 时渲染可点击 `[1]` `[2]` 溯源展开原文块，无引文时不硬造编号。
    - 折叠式只读审计轨迹（默认收起）：展示 `asyncTaskId`、`operationId`、`0600` 账本状态、缓存命中、`@beisen` 推送时间与「累计拨打：严格 1 次（0 重试）」。
  - **空态 / 加载骨架 / 异常态**：完整对齐原型 `empty-state` 与加载骨架。

### 5.3 `BeisenAiPhoneDrawer.tsx`（480px 两段式 HITL 滑出抽屉）

- **顶部固定红线声明条**：`单次严格 1 人 · 仅限北森在档 applyId · 禁止裸号冷拨与批量群拨`。
- **Step 1（选场景与只读预检，0 写入）**：
  1. 场景双卡切换：`自助约面外呼` (`self_reservation_call`) | `人才激活意向外呼` (`intention_call`)。
  2. 北森候选人搜索框（300ms 防抖调用 `/preflight/applicants`）：
     - 输入 11 位纯数字裸手机号 → 前端即时 + 后端双重拦截，显示琥珀警示卡并禁用下一步；
     - 选中候选人若 `activeCall !== null` → 显示防重警示卡「该候选人已有进行中/待核实外呼任务，禁止重复发起」，禁用「生成确认卡」并提供「查看原任务并只读回读」跳转按钮。
  3. 场景专属预检区：
     - 自助约面：面试官搜索（命中重名时强制下拉消歧）+ `1..15` 个未来可选时段多选芯片（展示数据源标记 `北森日历` / `工作日建议` 及自定义未来时段添加，超过 15 个禁用继续勾选）+ 面试方式（默认视频面试/腾讯会议）与时长（默认 60m）。
     - 人才激活：展示 `/preflight/templates` 返回的已启用模板单选卡（支持手动刷新模板；0 模板时明确提示并禁用）。
  4. 主按钮：`生成确认卡（0 写入）`（调用 `/calls/preview`，非 09–21 时段或未通过校验时禁用）。
- **Step 2（中文确认卡 + 5 分钟倒计时 + Mavens 二次追问透传）**：
  1. 渲染结构化中文确认卡 + 右上角 `confirmExpiresAt` 实时倒计时（`mm:ss`，归零自动标红禁用「确认外呼」并提示重新预览）。
  2. **确认提交防重**：由 Step 1→Step 2 生成 1 个稳定 `operationId`（如 `op_ui_<yyyymmdd>_<8hex>`），点击「确认外呼（单次拨出）」时按钮加锁（in-flight loading），传入 `confirmedByUser: true` + `confirmToken` + `operationId`。
  3. **Mavens 二次确认透传态（`status === 'needs_confirmation'`）**：
     - 确认卡下方展开琥珀色专属面板「来自北森 Mavens 服务端追问 · 系统严禁自动代答」；
     - `ask_user_question` 模式：原样渲染问题与选项/输入框供 HR 手动填写；`plain_text` 模式：原样展示 `assistantMessage`；
     - 底部按钮切换为「取消本次外呼」（调 `/calls/cancel` 触发 `Chat/StopConversation`）与「确认并继续发起」（以新 `operationId` + `continueToken` + `confirmedByUser: true` 调 `/calls/continue`）。

---

## 6. 移动端 Flutter 架构与 Android + iOS 同步发版方案

### 6.1 模块划分与既有文件改造（`apps/mobile/`）

| 文件 | 变更类型 | 职责与核心约束 |
|---|---|---|
| `lib/core/recruiting_models.dart` | 扩展 | 新增 `BeisenPhoneCallItem`、`BeisenPhoneCounts`、`BeisenPhoneCallsResponse`、`BeisenPhoneReadbackResponse`、`BeisenPhoneSlotVerification`（宽容解析，零崩溃）。 |
| `lib/core/recruiting_api.dart` | 扩展 | 新增 `listBeisenPhoneCalls({status, q, sync})`、`getBeisenPhoneCallDetail(id)`、`readbackBeisenPhoneCall(id)`，走 `_withOneIdRetry` 复用既有 OneID 自动刷新、401/403 吊销清理与 `501 bridgeUnavailable` 映射。 |
| `lib/state/recruiting_state.dart` | 扩展 | 1) `enum RecruitingSegment { calibration, zhiyu, aiPhone }`；<br>2) 新增 `BeisenAiPhoneState` + `BeisenAiPhoneNotifier` + `beisenAiPhoneProvider` + `beisenPhoneCallingCountProvider`（缓存上次成功同步时间 `lastSyncedAt` 与上次列表快照，供电脑离线时优雅展示上次缓存时间；切换电脑或 OneID epoch 时立即清脏状态）；<br>3) 新增 `PendingChatNavigation` + `pendingChatNavigationProvider` 驱动从详情页直达 Tab 0 `@beisen` 聊天页预填。 |
| `lib/ui/recruiting_hub_tab.dart` | 改造 | **继续保留在 `ConnectedTab` 外部**（`home.dart:169`）。将 40px 顶栏双段胶囊升级为三段 **`校准台 [N] \| 知遇 \| AI 电话 [M]`**，body `IndexedStack` 扩为 3 项（索引 `0=校准台`, `1=知遇`, `2=AI 电话`），切至 `AI 电话` 时右侧显示 `ComputerPill`，切至 `知遇` 时保持 24×7 绿点与工具栏。 |
| `lib/ui/beisen_ai_phone_view.dart` | **新增** | 移动端 `AI 电话` 列表视图：4 态边界（401/403 吊销、**电脑离线降级卡**、501 旧桌面升级提示、空态）+ 在线态（3 格 KPI 点击过滤 + 横向筛选芯片 + `RefreshIndicator` 下拉只读刷新 + 原生 iOS `Group` 圆角 14px 3 行卡片）。 |
| `lib/ui/beisen_ai_phone_detail_page.dart` | **新增** | 独立推栈详情页（自然隐藏底部 5 Tab 栏）：`48px` 顶栏（返回 + `外呼详情` + 状态徽标）+ 身份元数据卡（脱敏手机）+ 结论/面试时段高亮卡（含 `slotMismatch` 提示）+ 完整 AI 摘要卡 + **吸底双按钮栏**（`minHeight: 44px`，无直接拨号按钮）：左 `刷新回读`（纯只读 0 重拨）、右 `#4D6BFE` `去 @beisen 跟进`。 |
| `lib/ui/chat_page.dart` & `lib/ui/home.dart` | 微改 | `ChatPage` 与 `openChat()` 增加可选 `String? initialText` 参数（`initState` 预填 `_text.text` 且**绝不自动发送**）；`HomeShell` 监听 `pendingChatNavigationProvider`，自动 `popUntil(isFirst)` → 切换 `_tab = 0` → 在 `botsProvider` 中按 `handle == 'beisen'` 解析 `bot.id`（找不到时降级提示或回退 `@zp`）→ 调用 `openChat(context, bot.id, initialText: prefill)` 并清零状态。 |
| `lib/l10n/app_zh.arb` & `app_en.arb`（及生成 `app_localizations*.dart`） | 扩展 | 补齐中英双语全部 `AI 电话`、筛选、状态、离线降级与详情页文案键（执行 `flutter gen-l10n` 同步）。 |

### 6.2 360px 窄屏零溢出数学证明

在 `RecruitingHubTab` 40px 顶栏（总宽 `360px`，左右 `padding: 8px`，可用宽度 **`344px`**）：
- 左侧三段胶囊容器（`padding: 2px`，段间距 `2px`）：
  - `_SegmentPill` 调整为紧凑参数：`fontSize: 11.5`, `padding: EdgeInsets.symmetric(horizontal: 7)`, `height: 28`；角标：`fontSize: 10`, `minWidth: 16`, `height: 15`, `padding: EdgeInsets.symmetric(horizontal: 4)`。
  - 宽度估算：`校准台 12`（~`66px`）+ `知遇`（~`38px`）+ `AI 电话 2`（~`68px`）+ 间距与内边距（`12px`）≈ **`184px`**（即便 `99+` 双位数徽标仍 `<= 202px`）。
- 中间间隔：`6px`。
- 右侧 `Expanded(child: Align(alignment: Alignment.centerRight, child: FittedBox(fit: BoxFit.scaleDown, ...)))` 可用宽度 `344 - 184 - 6 = 154px`，远大于 `ComputerPill` 常见宽度（`76–115px`）及 `知遇` 迷你图标栏，在 `360px`（`textScaleFactor = 1.0` 及 `1.15`）下严格单行零折行、零 `RenderFlex overflow`。

### 6.3 电脑离线降级与「知遇 24×7」绝对隔离

- `BeisenAiPhoneView` 判定离线条件与 `RecruitingBatchesView` 完全一致：`(conn.hasError && !conn.isLoading) || (!conn.isLoading && conn.value == null) || err?.kind == RecruitingErrorKind.unreachable`。
- 离线时：
  1. 展示「配对电脑当前离线」降级卡（明确列出 `lastSyncedAt` 上次同步时间，若未同步过则显示「尚未同步」）；
  2. 若内存保留本次会话的上次缓存列表，允许用户在离线卡下方折叠查看「上次缓存快照（只读）」，清晰标注离线不可回读；
  3. 提供主按钮 **`去「知遇」查看（24×7 可用）`** 与次按钮 **`重试连接电脑`**；
  4. 切至 `知遇` 时完全不依赖 `currentLinkProvider`，24×7 公网直连不受任何影响。

### 6.4 Android + iOS 同步版本号与 `version.json` 发版契约

- **当前实测基线**（`apps/mobile/pubspec.yaml:19`）：`version: 1.2.7+14`（`versionName = 1.2.7`, `buildNumber = 14`）。
- **本次同步发版目标**：统一递增为 **`version: 1.2.8+15`**（同时检查 `apps/mobile/lib/ui/home.dart` 兜底常量或由原生 `MethodChannel` 读取真实 `1.2.8 (15)`）。
- **严禁单端发版**：必须使用同一份源码 commit 与同一版本号 `1.2.8` + Build `15` 同步产出：
  1. Android 签名安装包：`ciqtek-zhiyu-dsh-mobile-v1.2.8-b15-arm64.apk`
  2. iOS 签名安装包：`ciqtek-zhiyu-dsh-mobile-v1.2.8-b15-ios-signed.ipa`
- **原子发布命令（复用 `scripts/publish-mobile-release.sh`）**：
  ```bash
  scripts/publish-mobile-release.sh \
    --version 1.2.8 \
    --build 15 \
    --android-apk "<signed-apk-path>" \
    --ios-ipa "<signed-ipa-path>" \
    --ios-mode ota \
    --changelog "1. 移动端 Tab 2 新增「AI 电话」专属查阅视图与完整 AI 通话摘要\n2. 支持一键纯只读刷新回读与带上下文跳转 @beisen 跟进\n3. 电脑离线时优雅降级并保障「知遇」24×7 独立直连"
  ```
  脚本自动计算双端 SHA-256、上传安装包至 `APP_RELEASES_DIR/{android,ios}/`、原子替换 `version.json` 并执行线上 `/app/version?platform=android|ios` 冒烟校验（确保 `android.build === 15` 且 `ios.build === 15`）。

---

## 7. 安全、隐私与隔离硬护栏

| 维度 | 代码级强制机制 | 验证方式 |
|---|---|---|
| **时段硬门禁** | `Asia/Shanghai 09:00–21:00` 在 `previewCall` / `executeCall` / `continueCall` 三处服务端强制执行（前端禁用仅作 UX 引导，后端独立拦截 `BEISEN_PHONE_OUTSIDE_CALLING_WINDOW`）。 | 单元测试 + `E-347-01` |
| **单人建档与禁裸号/禁批量** | `applyIds.length > 1` → `BEISEN_PHONE_SINGLE_CANDIDATE_ONLY`；缺失合法 `applyId` GUID 或传入 11 位裸手机号 → `BEISEN_PHONE_CANDIDATE_RECORD_REQUIRED` / `BEISEN_PHONE_BARE_PHONE_SEARCH_BLOCKED`。 | 单元测试 + `E-347-01` |
| **同人防重与 0 重试** | `0600` `O_EXCL 'wx'` 账本写前落盘；同 `applyId` 活跃或 `outcome_unknown` 任务拦截 `BEISEN_PHONE_ACTIVE_CALL_EXISTS`；同一 `confirmToken` 并发/重提交幂等返回原事务；网络/SSE 断连标 `outcome_unknown` 且 `retryAllowed: false`；自动轮询与手动刷新 100% 0 重拨。 | 单元测试 + `E-347-02` / `E-347-03` |
| **零自动代答** | Mavens 返回 `ask_user_question` 或普通文本二次确认时立即停止并返回 `needs_confirmation` + `continueToken`，抽屉原样透传供 HR 手动决定 `continue` 或 `cancel`。 | 单元测试 + `E-347-04` |
| **角色与会话硬隔离** | • Bot 工具：`@beisen` / `@zp` 专享；`@xs`（销售提成域）、`@liepin/@boss/@zhilian/@job51`、`[DINGTALK_HM_SESSION]`（外部钉钉用人部门）、全部定时/巡检/自动唤醒回合（含本次新增 `[BEISEN_PHONE_READBACK_NOTIFY]`）永久代码级硬拒；<br>• 桌面 HTTP：仅 Owner Peer（`403 FORBIDDEN_OWNER_REQUIRED`）；<br>• 手机桥接：严格只读/回读 3 路由白名单，零拨号写口。 | `E-342-01..04` + `E-347-05` / `E-347-06` |
| **PII 脱敏与零凭据泄露** | 所有 UI、HTTP 响应、SSE 载荷、本地 `0600` 账本、`@beisen` 推送卡片、移动端预填文本与日志统一经 `sanitizeBeisenPhoneText()` 脱敏：手机号强制 `157****2171`，邮箱 `[EMAIL_MASKED]`，Cookie / `quark_s` / 临时签名 URL 一律 `[REDACTED]`；`mobile-calibration-audit.jsonl` 严禁记录候选人姓名/手机号/摘要原文。 | 单元测试 + `E-347-07` |

---

## 8. 全面验证与 Golden Eval 评测计划（`E-347-*`）

### 8.1 测试金字塔与执行命令

| 层级 | 覆盖范围 | 执行命令 |
|---|---|---|
| **L1：Host 单元测试（Vitest）** | `beisen-mavens-phone-service.ts`（v2 账本、同 `applyId` 活跃锁、`confirmToken` 幂等重放、`slotMismatch` 校验）、`beisen-phone-preflight-service.ts`（裸号拦截、重名面试官、日历与降级时段、模板 2 级缓存）、`beisen-phone-poller.ts`（12s 轮询、10min 硬上限、重启去重、安全 `@beisen` 推送与非污染验证）、`http-api.ts`（12 路由 + Owner Peer 403）、`recruiting-mobile-bridge.ts`（3 路由只读白名单 + 写路由 404）。 | `npm --prefix packages/dsh-plugin-recruiting run test` |
| **L2：桌面 React DOM / 交互测试（Vitest + jsdom）** | `BeisenBrowserTab.tsx`（双段切换、保活层 `visibility/inert` 绝不卸载 `<MultiPageWebviewStack />`、`AI 电话` 隐藏 `WebviewNavControls`、保留同步/重登按钮、「去北森看档案」轻提示条零刷新）、`BeisenAiPhoneView.tsx`（筛选/搜索/空态/`slotMismatch`/`outcome_unknown`/条件引文）、`BeisenAiPhoneDrawer.tsx`（裸号拦截/活跃任务跳转/15 时段上限/5 分钟倒计时/Mavens 追问透传/非 09–21 禁拨）。 | `npm --prefix packages/dsh-plugin-recruiting run test` |
| **L3：Golden Eval 套件（`eval/item-347-eval-suite.ts` + 既有 `E-342-*` 回归）** | 8 项端到端场景评测 `E-347-01` ~ `E-347-08`（见下表），接入 `eval/run-eval.mjs`。 | `npm --prefix packages/dsh-plugin-recruiting run eval` |
| **L4：Flutter 单元 & Widget 测试** | `apps/mobile/test/beisen_ai_phone_test.dart`：三段胶囊在 **360×800** 窄屏下零 `RenderFlex overflow`（`textScaleFactor: 1.0` & `1.15`）、电脑离线优雅降级且「知遇」24×7 仍可切入、KPI 过滤与只读刷新、详情页隐藏底部 5 Tab 栏与吸底 2 按钮、「去 `@beisen` 跟进」切至 Tab 0 `@beisen` 并预填脱敏上下文（不自动发送）。 | `cd apps/mobile && flutter test` |
| **L5：构建、静态检查与零侵入审计** | TypeScript 严格类型检查、ESLint `--max-warnings 0`、客户端打包、`flutter analyze`、`git diff --stat patches/ services/` 断言严格 0 字节改动。 | `npm --prefix packages/dsh-plugin-recruiting run typecheck && npm --prefix packages/dsh-plugin-recruiting run lint && npm --prefix packages/dsh-plugin-recruiting run build && cd apps/mobile && flutter analyze` |
| **L6：Orca 内嵌浏览器实测 & Stage 4 视觉 QA** | 本地启动挂载真实插件的测试页面，在 Orca 浏览器跑通桌面端亮/暗主题、保活切换、两段式抽屉、SSE 自动回读刷新，并交由 `bot:UI设计师-Gemini` 对照 `docs/01.5-beisen-ai-phone-ui-spec.md` 与定稿原型执行 Stage 4 视觉验收。 | Orca Browser + `bot:UI设计师-Gemini` Visual QA |

### 8.2 Golden Eval 用例矩阵（`E-347-01` ~ `E-347-08`）

| Case ID | 对应 PRD / Spec 要求 | 场景与输入 | 确定性通过判据（Assert） |
|---|---|---|---|
| **E-347-01** | 合规时段 + 禁裸号/禁批量 + 15 时段上限 | 在 `21:05 CST` 调用 `POST /calls/preview`；在 `14:00 CST` 用 `15712342171` 调 `/preflight/applicants`；传 `applyIds: [a, b]` 与 16 个时段。 | 全量 0 网络写入拦截，精确返回 `BEISEN_PHONE_OUTSIDE_CALLING_WINDOW`、`BEISEN_PHONE_BARE_PHONE_SEARCH_BLOCKED`、`BEISEN_PHONE_SINGLE_CANDIDATE_ONLY`、`BEISEN_PHONE_SLOTS_LIMIT_EXCEEDED`。 |
| **E-347-02** | 同 `applyId` 活跃锁 + `confirmToken` 幂等重放 + `outcome_unknown` 锁死 | ① 发起呼叫 A 后，立即对同 `applyId` 再 `preview`/`execute`；② 用同一 `confirmToken`+`intentHash` 并发/二次 `execute`；③ 模拟 SSE 断连生成 `outcome_unknown` 后再尝试同 `applyId` 发起。 | ① 返回 `409 BEISEN_PHONE_ACTIVE_CALL_EXISTS` 且 0 重拨；② 返回 `idempotentReplay: true` 同一 `operationId`，Mavens `CreateTask` 调用次数严格 `=== 1`；③ `outcome_unknown` 锁死直到只读回读结态。 |
| **E-347-03** | 后台 12s 自动轮询 + 10min 硬上限 + `GetTaskHistoryV2` 优先 + 0 重拨 | 构造 Mock Mavens：① 2 轮 `Running` 后第 3 轮变 `CompletedUnread`；② 持续 `Running` 超过 10 分钟；③ 重启新 `BeisenPhoneAutoPoller` 实例加载已持久化 `notifiedAt` 账本。 | ① 自动完成 `readback`（仅 1 次 `viewResultPrompt`，二次手动回读 `writesPerformed === 0` 命中 `history_cache`），SSE 收到 `beisen_phone_update`；② 满 10min 停止轮询标 `timed_out` 且 0 重拨；③ 重启后推送次数严格为 `0`（总推送 `=== 1`）。 |
| **E-347-04** | Mavens `ask_user_question` / 文本追问透传 + `slotMismatch` 校验 | ① Mock Mavens Turn 1 返回 `input_required` 追问，断言系统 0 自动 `Chat/Continue`；人工 `continue` 后才发起；② 回读返回 `selectedSlot` 不在预检 `offeredReservableTimes` 内。 | ① `status === 'needs_confirmation'` 原样透传 `questions` + `continueToken`；② `slotMismatch === true` 且 `slotVerification.status === 'mismatch'`。 |
| **E-347-05** | `@beisen` 安全推送防火墙 + `3097983b` 人类回合零污染 | 触发一次自动回读推送至 `@beisen` 会话：① 在该播报回合内模拟 LLM 尝试调 `recruit_beisen_phone_call(execute: true)`；② 播报回合 `turn/end` 后，模拟 HR 新一轮发消息再调 `recruit_beisen_phone_call`。 | ① 播报回合被硬拒 `NON_HUMAN_TURN_MUTATION_FORBIDDEN` 且 `SpecialistBlockerWatcher` 0 误报；② 后续人工回合放行（`allowed: true`），彻底无粘滞污染。 |
| **E-347-06** | 全域隔离（Owner Peer / Mobile Bridge 零写口 / `@xs` / 钉钉 HM） | ① 非 owner 访问 `/api/recruiting/beisen/phone/calls`；② 手机桥接调用 `POST /recruiting-mobile/beisen/phone/calls/execute`；③ `@xs` 与 `[DINGTALK_HM_SESSION]` 调用 3 个外呼工具。 | ① `403 FORBIDDEN_OWNER_REQUIRED`；② `404 ROUTE_NOT_FOUND`（零拨号写口）；③ 100% 硬拒 `COMMISSION_RECRUITING_TOOL_FORBIDDEN` / `DINGTALK_HM_BEISEN_FORBIDDEN`。 |
| **E-347-07** | 全链路 PII 脱敏与零凭据泄露 | 在 Mock 北森返回、摘要文本、错误消息中注入原始 11 位手机号、`quark_s=secret`、`Cookie: Tita_PC=xxx`、邮箱与临时签名 URL。 | 校验 HTTP JSON、SSE 帧、`0600` 账本文件、`@beisen` 推送文案及 `mobile-calibration-audit.jsonl` 均不含任何明文手机号/Cookie/`quark_s`/签名 URL。 |
| **E-347-08** | 桌面端保活 + 移动端 360px & 离线降级契约 | ① 桌面 React 测试切换 `北森网页 ↔ AI 电话` 并点「去北森看档案」；② Flutter 360px 渲染三段顶栏 + 离线切换「知遇」+ 详情页点「去 `@beisen` 跟进」。 | ① `<MultiPageWebviewStack />` 实例引用不变（0 卸载、0 `reload`）；② Flutter 0 overflow、离线不影响知遇、`ChatPage` 预填脱敏文本且发送次数 `=== 0`。 |

---

## 9. 里程碑拆分（M1–M4）、文件变更清单与风险权衡

### 9.1 里程碑计划

| 里程碑 | 目标范围 | 预计改动文件 | 验收出口 |
|---|---|---|---|
| **M1：Host 核心服务、预检与自动回读闭环** | 扩展 `BeisenMavensPhoneService`（v2 账本、同 `applyId` 锁、`confirmToken` 幂等、`slotMismatch`、统一台账投影）；新增 `BeisenPhonePreflightService` 与 `BeisenPhoneAutoPoller`；接入 `http-api.ts`（12 路由）、`recruiting-mobile-bridge.ts`（3 只读路由）、`dsh-plugin.ts`（SSE + 启动恢复 + 安全 `@beisen` 推送 + 播报标记防重）、`guard-policy.ts` / `specialist-blocker-watcher.ts` 协同防护。 | `packages/dsh-plugin-recruiting/src/shared/types.ts`<br>`.../src/shared/schemas.ts`<br>`.../src/host/services/beisen-mavens-phone-service.ts`<br>`.../src/host/services/beisen-phone-preflight-service.ts`（新）<br>`.../src/host/services/beisen-phone-poller.ts`（新）<br>`.../src/host/http-api.ts`<br>`.../src/host/services/recruiting-mobile-bridge.ts`<br>`.../src/host/dsh-plugin.ts`<br>`.../src/host/index.ts`<br>`.../src/host/guard-policy.ts`<br>`.../src/host/services/specialist-blocker-watcher.ts` | 全部 Host 单测与 `E-342-*` 回归全绿；`typecheck` + `lint` 0 warning。 |
| **M2：桌面端插件双视图 UI（零 `patches/` 改动）** | 扩展 `client/types.ts` API 客户端与 SSE 解析器；改造 `BeisenBrowserTab.tsx`（36px 顶栏双段切换 + CSS 保活层 + 动态显隐 `WebviewNavControls` + 去北森看档案提示条）；新增 `BeisenAiPhoneView.tsx` 与 `BeisenAiPhoneDrawer.tsx`；补齐 React DOM 交互单测。 | `packages/dsh-plugin-recruiting/src/client/types.ts`<br>`.../src/client/components/BeisenBrowserTab.tsx`<br>`.../src/client/components/BeisenAiPhoneView.tsx`（新）<br>`.../src/client/components/BeisenAiPhoneDrawer.tsx`（新）<br>`.../tests/beisen-ai-phone-ui.test.tsx`（新） | 桌面端构建通过；React 测试全绿；`git diff patches/ services/` 严格为空。 |
| **M3：移动端 Flutter 三段顶栏 + 详情页 + 跳 `@beisen`** | 扩展 `recruiting_models.dart`、`recruiting_api.dart`、`recruiting_state.dart`；改造 `recruiting_hub_tab.dart`（360px 安全三段顶栏）、`home.dart`、`chat_page.dart`；新增 `beisen_ai_phone_view.dart`、`beisen_ai_phone_detail_page.dart`；更新中英 l10n；同步递增 `pubspec.yaml` 至 `1.2.8+15`；补齐 360px / 离线 / 跳转 Widget 测试。 | `apps/mobile/pubspec.yaml`<br>`apps/mobile/lib/core/recruiting_models.dart`<br>`apps/mobile/lib/core/recruiting_api.dart`<br>`apps/mobile/lib/state/recruiting_state.dart`<br>`apps/mobile/lib/ui/recruiting_hub_tab.dart`<br>`apps/mobile/lib/ui/beisen_ai_phone_view.dart`（新）<br>`apps/mobile/lib/ui/beisen_ai_phone_detail_page.dart`（新）<br>`apps/mobile/lib/ui/chat_page.dart`<br>`apps/mobile/lib/ui/home.dart`<br>`apps/mobile/lib/l10n/app_{zh,en}.arb` + 生成文件<br>`apps/mobile/test/beisen_ai_phone_test.dart`（新） | `flutter analyze` 0 issues；`flutter test` 全绿（含 360px 零溢出与离线知遇 24×7 验证）。 |
| **M4：Golden Eval、Stage 4 视觉 QA 与双端联调交付** | 新增 `eval/item-347-eval-suite.ts`（`E-347-01..08`）并接入 `eval/run-eval.mjs`；Orca 浏览器 E2E 联调；提交 `bot:UI设计师-Gemini` 完成 Stage 4 视觉 QA；按 Gate 审批执行热挂与 Android + iOS `1.2.8+15` 同步打包发布及 `version.json` 更新。 | `packages/dsh-plugin-recruiting/eval/item-347-eval-suite.ts`（新）<br>`packages/dsh-plugin-recruiting/eval/run-eval.mjs`<br>`packages/dsh-plugin-recruiting/tests/item-347-beisen-ai-phone-ui.test.ts`（新） | 全套测试 + Eval 100% PASS；Gemini 视觉 QA PASS；双端同版本号 `1.2.8+15` 同步发版校验通过。 |

### 9.2 关键技术权衡与风险缓解（提请 Owner Gate 2 确认）

1. **权衡 A：`@beisen` 自动回读推送的零补丁投递机制**
   - **现状**：DSH 宿主当前已验证的无补丁向 Bot 会话投递接口是 `agent.followup(message)`（`SpecialistBlockerWatcher` 在用），会触发 1 次轻量 LLM 播报回合；若不改 DSH 宿主源码，无法保证所有版本都存在纯静态 `session.append` 接口。
   - **缓解方案**：运行时优先探测只追加不唤起 LLM 的被动接口；若宿主未提供则降级走 `agent.followup` + `[BEISEN_PHONE_READBACK_NOTIFY]` + `source: { kind: 'agent-message' }`，借既有 `guard-policy.ts` 与 `3097983b` 机制保证 **0 写操作可能、0 无限循环、0 污染后续人工回合**，且单任务严格推送 1 次（消耗极低，仅几十 token 输出中文结果卡）。
2. **权衡 B：候选人姓名搜索与意向模板的北森个人态兼容边界**
   - **现状**：北森 `ApplyList` 列表按应聘者编号（`C00264426`）已在 `skills/beisen-offer` 实证 100% 稳定，但部分自定义租户视图下 `ApplyList` 可能不返回手机号列或姓名搜索字段名随视图配置变动；`GetIntentionCallTemplates` 则是 Mavens AIRunner 内部工具，无公网直连 REST。
   - **缓解方案**：候选人搜索在 `ApplyList` 返回缺省手机号时诚实展示「北森档案已绑定」而非造假，同时支持应聘者编号与本地账本补充检索；意向模板采用「本地 `0600` 24h 缓存 + 历史回读优先 + 按需零拨打只读探针」两级策略，确保日常打开抽屉 `<200ms` 秒开且严格 0 误拨。
3. **权衡 C：桌面端默认子视图与「去北森看档案」定位深度**
   - **现状**：为避免影响既有 HR 习惯及保证 `<MultiPageWebviewStack />` 零刷新保活，点击左侧「北森」图标默认停留在 `北森网页`（同时顶栏 `AI 电话 [M]` 徽标通过 SSE 实时可见），点击「去北森看档案」切回保活网页并弹出携带 `applyId` 一键复制的轻量指引条，**不强制改写当前北森 `<webview>` URL**，避免冲掉 HR 正在编辑的北森表单或筛选列表。
4. **权衡 D：移动端发版同步要求**
   - 移动端从 `1.2.7+14` 同步升级至 `1.2.8+15`，需在 M4 验收通过后**同时具备**签名 Android `.apk` 与签名 iOS `.ipa` 后再调用 `scripts/publish-mobile-release.sh` 原子更新公网 `version.json`，严禁只发 Android 漏发 iOS。
