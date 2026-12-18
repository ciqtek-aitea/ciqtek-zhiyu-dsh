# Tech Spec & Eval Design：四平台收件与附件简历零漏收系统重构

- **追踪项**：Item #404（Stage 2 Read-Only Audit + 双仓技术方案与评测设计）
- **输入基线**：
  - Stage 1 调查与 PRD：`docs/01-inbox-attachment-zero-miss-investigation-and-prd.md`（Owner Gate 1 已批准）
  - 关联基线规范：`docs/02-multi-account-tech-spec.md`（Item #369）、`docs/02-account-dedicated-bots-tech-spec.md`（Item #380）
- **双仓代码基线**：
  - Track 1（协议 CLI 仓）：`recruiting-skills` (`cli-dev @ 24cdd0635d21`)
  - Track 2（宿主机插件仓）：`ciqtek-zhiyu-dsh` (`zhupeng0812-pixel/forensic-item-404-investigation @ 183d0593f5c4`)
- **状态**：Stage 2 Tech Spec & Golden Eval Design（待 Owner Gate 2 审批后进入 M1–M3 实施）

---

## 1. Executive Summary & Confirmed Zero-Touch Invariants

### 1.1 目标与核心技术决策

围绕 2026-12-17~18 智联 6 份附件与多条候选人提问漏看事故及四平台横向审计结论，本技术方案采用 **「协议 CLI 止血（Track 1）+ 宿主机确定性对账/投影/门禁引擎（Track 2）+ 预设与既有定时任务无损对齐」** 三层协同设计，以代码级契约彻底消除四平台每轮漏看与漏收，同时使闲时防封 HTTP 请求量较升级前持平或下降 50%–75%。

**8 项关键技术决策**：
1. **复用既有工具名 `recruit_channel_inbox`（零新增工具）**：通过新增可选参数 `mode?: "reconcile" | "incremental" | "full"`（默认 `"reconcile"`）、`targetJobIds?: string[]`、`includeBackstop?: boolean`，将四平台收件对账统一收敛到既有 `recruit_channel_inbox`，原生工具总数严格保持 **59 个**，`@xs` 销售提成专员 `tools.deny` 严格保持 **59/59** 零漂移。
2. **打通宿主机双重投影漏洞（实码审计重大发现）**：除修复 `compact-card-projector.ts:projectCompactInboxOutput` 外，必须同步扩展 `dsh-plugin.ts:projectRecruitingInboxOutput`（L1340–1499）的字段保留与 `metaKey` 白名单，否则 `lastMessage`、`pendingResumeAccept`、`unreadState`、`byOriginCounts`、`otherJobPendingAttachments`、`ledgerBackstopCandidates` 会在 `renderChannelInboxCompact` 渲染层被静默剥离。
3. **非风控外发预留软顶 `OUTBOUND_RESERVE_BUDGET_REACHED`**：在 `recruiting-core/safety-budget.mjs` 对智联（`130/150` 1h、`32/40` 10m）与猎聘（`68/80` 1h、`20/25` 10m）建立外发预留线，仅约束主动寻源/打招呼（`search`/`recommend`/`greet`/`resume`），永不拦截收件/历史/附件/下载/回复/标已读；同步在 `node-cli-runner.ts` 与 `incident-reporter.ts` 将其注册为 `protective_cooldown` 与 `isBenignNonFaultError`，绝不误触发风控锁或 Incident Sentinel 误报。
4. **智联零截断双路径兼容**：`recruit_channel_inbox(mode="reconcile")` 默认改走智联单次 `conversations(tab:"全部", unread:true, page:1, pageSize:50)`（1 req 统一按时间混排我发起+人才发起）+ 每小时 1 次 `conversations(tab:"全部", page:1, pageSize:30)` 兜底 HR 手点清红点；同时升级 `zhilian/scripts/communication-inbox.mjs` 保留完整摘要字段、`recruiterInitiated` 优先、安全分页上限与无毒化水位线，并保持 `collectZhilianInbox` 直接库调用默认 `maxPages=10 / partialOnPageLimit=false` 以零破坏兼容全部 1477+ 存量单测。
5. **BOSS 原生未读默认安全开启 + 优雅降级**：在 `boss/scripts/workspace-unread.mjs` 保留 `enabled(config)` 向后兼容（保障 `handled-read.test.mjs:97` 独立 `unread` 命令禁用断言零破坏），新增 `inboxNativeEnabled(config)` 在已绑定有效数字 `account.expectedUserId` 且未显式禁用（`policy.unreadQueryEnabled !== false`）时于 `collectBossInbox` 自动优先执行原生只读未读回放（`maxPages: 5`）；遇作用域/网络异常自动优雅降级至 `recruiterInitiated` 优先（`50 + 30`，单批 100 人仅 3 reqs）批量水合，修复 `ts === 0` 永久跳过 Bug，并严禁将 `unknownUnreadSessions > 0` 汇总为 `unreadTotal: 0`。
6. **`autoMarkRead` 闭环安全重构（兼容 `E-290-02`）**：从 `autoMarkConversationReadAfterChatAction` 允许列表移除 `history` 与 BOSS `accept-attachment`；仅在 `download` 核验归档且会话无其他未下载附件/未答复提问时允许自动标已读，或在终态由专员显式调 `recruit_channel_mark_read`；保留 `send` 无前置来信时跳过（`outbound_write_skipped`）以 100% 兼容 `E-290-02`，同时在智联 `contact.mjs` 内联 `markRead` 处增加未下载 `type 177` 附件保护。
7. **本地持久化游标 `InboxReconcileStore`（零 PII / 0600 / 防符号链接 / 有界淘汰）**：以 `${platform}:${accountId}:${uid}` 为硬隔离主键持久化 `lastSeenMsgTime`/`lastHandledMsgTime`/`attachmentState`/`replyTriageState`/`lastCheckedAt` 及跨重启 `resumeNumber ↔ uid` 别名映射，同时解决 51job 无 `mark-read`、HR 手点清红点及智联 `NO_CONVERSATION_WITH_CANDIDATE` 误拦三大根因。
8. **引擎级「先清回件再打招呼」顺序护栏**：在 `RoundProgressTracker` 与 `tools.ts` 追踪 `inboxReconciledAtMs` 与待收附件/待复数；定时/自动寻聘回合未先对账（或距上次对账 `> 20 min`）直接调用 `greet`/`recommend`/`search` 时 0 网络返回可恢复软门禁 `INBOX_RECONCILE_REQUIRED_FIRST`；交互式人工回合注入非阻塞提示横幅，确保日常人工指令零摩擦。

### 1.2 实码核验的零改动边界（Zero-Touch Invariants）

| 目录 / 文件 / 维度 | 审计核验结论 | 本版变更量 |
| :--- | :--- | :--- |
| `patches/` | 纯宿主机工具与协议 CLI 升级，不涉及任何桌面壳或 Electron 补丁。 | **0 bytes** |
| `services/relay-gateway/` | 公网中继仅透传消息与状态流，不感知收件对账载荷。 | **0 bytes** |
| `apps/mobile/` | P0 明确零 UI 改动；既有校准台筛选/详情接口 Schema 完全不变。 | **0 bytes** |
| `package.json`（根仓及插件包） | 零新增第三方 npm 运行时依赖（复用 Node 内置 `node:sqlite`、`node:fs/promises`、`node:crypto`、`zod`）。 | **0 bytes** |
| `packages/dsh-plugin-recruiting/src/host/guard-policy.ts` | `CHANNEL_READONLY_NETWORK_TOOLS`（L1022–1034）已包含 `recruit_channel_inbox`；不新增工具名、不改动任何权限与 `@xs` 隔离逻辑。 | **0 bytes** |
| `@xs` `tools.deny` 隔离计数 | 工具总数严格维持 **59 个**，`@xs` `tools.deny` 严格维持 **59/59**（`dsh-plugin.ts:324`、`presets/bots-team.json:17`、`setup-recruiting-bots.mjs:551-592` 零漂移）。 | **59/59 不变** |
| 多账号硬隔离（Item #369 / #380） | 全部水位线、状态游标、内存缓存、`RoundProgressTracker` 键与专属 Bot 绑定均严格携带 `(platform, accountId)`，严禁跨号串写或串读。 | **100% 保持** |

---

## 2. End-to-End Architecture Diagram

```mermaid
flowchart TB
  subgraph SCHED["定时任务与专员入口 (presets & schedule.json)"]
    BOT["@zp / 四平台专员 & 专属账号 Bot\n每轮固定顺序: Step1 inbox(reconcile) -> Step2 清附件/回件 -> Step3 寻源打招呼"]
  end

  subgraph HOST["Track 2: ciqtek-zhiyu-dsh (packages/dsh-plugin-recruiting/src/host)"]
    TOOLS["tools.ts\nrecruit_channel_inbox(mode='reconcile')\n全量 allItems 写 recentInboxActivityBySlot\n定时回合 inbox-before-greet 软门禁"]
    RPT["RoundProgressTracker\ninboxReconciledAtMs / pendingAttachments\nOUTBOUND_RESERVE_BUDGET_REACHED 优雅收尾"]
    IRS["InboxReconcileStore (0600 原子写/零PII)\nkey: platform:accountId:uid\nhandledCursor / attachmentState / aliases"]
    PROJ["compact-card-projector.ts + dsh-plugin.ts\n高优附件&我发起优先 + 50%内联硬配额\nunknownUnread -> unreadTotal:null\n猎聘 conversationSummary / 51job unread / BOSS body"]
    RUNNER["NodeCliRunner + incident-reporter.ts\n安全 autoMarkRead (禁 history / accept-attachment)\nOUTBOUND_RESERVE -> protective_cooldown (非风控)"]
    TPS["TalentPoolStore + SQLite 账本\n0ms 72h 已打招呼无原件兜底 (K=3/2)\n修复猎聘/51job SQLite 列名 + 智联别名映射"]
  end

  subgraph CLI["Track 1: recruiting-skills (vendor 内嵌同步)"]
    CORE["recruiting-core\ncommunication-inbox.mjs (保留完整字段/游标)\nsafety-budget.mjs (checkOutboundReserveBudget)"]
    ZL["zhilian CLI\nconversations(全部,unread) + inbox 字段补齐\ncontact.mjs 未下载 type177 禁标已读"]
    BOSS["boss CLI\nworkspace-unread 默认只读回放 + 优雅降级\ncontact-origin-index 50+30 公平水合 & ts=0 修复"]
    LP51["liepin / 51job CLI\nliepin 68/80 外发预留线\n51job 协议零改动 (0 bytes)"]
  end

  BOT --> TOOLS
  TOOLS --> RPT
  TOOLS --> IRS
  TOOLS --> TPS
  TOOLS --> PROJ
  TOOLS --> RUNNER
  RUNNER --> CORE
  RUNNER --> ZL
  RUNNER --> BOSS
  RUNNER --> LP51
```

---

## 3. Track 1 (`recruiting-skills`) 详细技术规格

### 3.1 `packages/recruiting-core/communication-inbox.mjs`

**现状锚点**：`packages/recruiting-core/communication-inbox.mjs:1-86`

#### 3.1.1 变更清单与签名
1. **`origins` 常量保持不变**（`['candidateInitiated', 'recruiterInitiated']`），避免影响外部引用方；同时新增导出推荐遍历顺序常量：
   ```js
   export const PRIORITY_ORIGINS = Object.freeze(['recruiterInitiated', 'candidateInitiated']);
   ```
2. **`summarizeInbox(params)` 向后兼容扩展**：
   ```js
   export function summarizeInbox({
     platform,
     accountId,
     workspaceId,
     source,
     jobId,
     rows,
     complete = true,
     hasMore = false,
     nextPageByOrigin = null,
     newOrChangedSessionIds = null,
     nativeUnreadFallbackReason = null,
   })
   ```
   - 保持 L23–33 的严格身份与会话冲突校验（`sessionId`、`uid`、`origin`、`jobId`、`unreadCount` 一致性），保留 `row` 上所有附加字段（如 `name`、`jobTitle`、`resumeNumber`、`lastMessage`、`hasAttachmentCard`、`pendingResumeAcceptHint`）原样进入 `items`。
   - 返回对象保持全部既有字段完全不变（`platform`, `accountId`, `workspaceId`, `jobId`, `source`, `observedAt`, `complete`, `unreadSessions`, `observedUnreadSessions`, `unreadByOrigin`, `unknownUnreadSessions`, `items`），仅按需附加可选元字段：
     - `...(hasMore ? { hasMore: true } : {})`
     - `...(nextPageByOrigin && Object.keys(nextPageByOrigin).length ? { nextPageByOrigin } : {})`
     - `...(Array.isArray(newOrChangedSessionIds) ? { newOrChangedSessionIds } : {})`
     - `...(nativeUnreadFallbackReason ? { nativeUnreadFallbackReason } : {})`
3. **`writeInbox(...)`（L54–86）摘要透传**：
   - 在 L78–85 返回摘要中新增透传（仅当 `report` 存在对应字段时输出，保证旧单测 `assert.deepEqual` 零破坏）：
     - `hasMore`、`nextPageByOrigin`、`newOrChangedSessionIds`、`nativeUnreadFallbackReason`。
   - 保持 `0600` 原子写入、禁止覆写已有文件（`OUTPUT_EXISTS`）、禁止越出 `dataRoot`（`INBOX_OUTPUT_OUTSIDE_DATA_ROOT`）及符号链接解析防护不变。

---

### 3.2 `packages/recruiting-core/safety-budget.mjs` + 智联/猎聘调用点

**现状锚点**：
- `packages/recruiting-core/safety-budget.mjs:8-92, 160-361`
- `packages/zhilian/scripts/zhilian.mjs:327-334, 717-730`
- `packages/liepin/scripts/operations.mjs:110, 279, 318, 353`

#### 3.2.1 默认外发预留阈值常量（Zero-Starvation Reserve）

| 平台 | 10 分钟硬上限 | 10 分钟外发预留软顶 | 预留给收件（10m） | 1 小时硬上限 | 1 小时外发预留软顶 | 预留给收件（1h） |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **智联 (`zhilian`)** | `40` | **`32`** | `8 reqs` | `150` | **`130`** | `20 reqs` |
| **猎聘 (`liepin`)** | `25` | **`20`** | `5 reqs` | `80` | **`68`** | `12 reqs` |

- `DEFAULT_ZHILIAN_SAFETY_LIMITS` 新增：
  ```js
  outboundReserveHttpPer10Min: 32,
  outboundReserveHttpPerHour: 130,
  ```
- `DEFAULT_LIEPIN_SAFETY_LIMITS` 新增：
  ```js
  outboundReserveHttpPer10Min: 20,
  outboundReserveHttpPerHour: 68,
  ```
- **`validateSafetyLimits(value, defaults)` 零回归兼容规则**：
  - 若调用方传入自定义 `value.httpPer10Min` 且未显式传 `value.outboundReserveHttpPer10Min`，则自动设 `outboundReserveHttpPer10Min: null`（不应用硬编码 `32`/`20`，避免既有单测如 `item-332-zhilian-antiban.test.mjs:165` 使用小数值 `httpPer10Min: 5` 时触发非预期预留拦截）。同理适用于 `httpPerHour`。
  - 若调用方显式传 `outboundReserveHttpPer10Min: false | null` 或 `outboundReserveEnabled: false`，则关闭预留检查。
  - 若显式传入正整数，校验 `1 <= outboundReserve < hardLimit`，否则抛 `INVALID_SAFETY_LIMITS`。

#### 3.2.2 外发请求分类与检查函数签名

```js
export const OUTBOUND_RESERVE_BLOCKED_ACTIONS = Object.freeze(new Set([
  'search',
  'recommend',
  'greet',
  'resume',
  'resume-detail',
  'talent/search/list',
  'talent/recommend',
  'resume/detail',
  'assets/order/fastPay',
  'assets/order/createOrUpdate',
]));

export const INBOUND_PROTECTED_ACTIONS = Object.freeze(new Set([
  'inbox',
  'conversations',
  'conversation-filters',
  'conversation-count',
  'conversation-search',
  'quick-new-greetings',
  'history',
  'session-by-user',
  'attachments',
  'attachment-info',
  'download',
  'send',
  'send-message',
  'mark-read',
  'request-attachment',
  'whoami',
  'session',
  'quota',
  'jobs',
  'job-list',
  'job-detail',
]));

export function isOutboundSourcingOperation({ action = '', request = '', pathname = '' } = {}) {
  const keys = [action, request, pathname].map((s) => String(s || '').trim()).filter(Boolean);
  if (keys.some((k) => INBOUND_PROTECTED_ACTIONS.has(k))) return false;
  return keys.some((k) => OUTBOUND_RESERVE_BLOCKED_ACTIONS.has(k));
}

export function checkOutboundReserveBudget(state, {
  action = '',
  request = '',
  pathname = '',
  nowMs = Date.now(),
  limits = DEFAULT_LIEPIN_SAFETY_LIMITS,
  codePrefix = 'LIEPIN',
} = {}) { ... }
```

- **行为契约**：
  1. 若 `!limits?.enabled` 或 `!isOutboundSourcingOperation({ action, request, pathname })`，直接返回 `{ ok: true, reserved: false }`（**0 误拦**：`inbox`、`conversations`、`history`、`attachments`、`download`、`send`、`mark-read`、`request-attachment`、`whoami`、`quota`、`jobs` 永远放行至硬上限）。
  2. 先查 10m 窗口 `httpIn10Min.length >= limits.outboundReserveHttpPer10Min`，再查 1h 窗口 `bucket.httpTimestamps.length >= limits.outboundReserveHttpPerHour`。
  3. 触发时抛出确定性**非风控**错误：
     ```js
     const err = buildSafetyError(
       'OUTBOUND_RESERVE_BUDGET_REACHED',
       `已达${platformName}外发预留水位线（${observed}/${reserveThreshold}，硬上限 ${hardLimit}），暂停新寻源/打招呼，剩余 ${hardLimit - reserveThreshold} 次额度专属预留给收件箱与附件简历下载`,
       {
         reason: window === '10m' ? 'outbound_reserve_10m' : 'outbound_reserve_1h',
         platform: codePrefix,
         window,
         reserveThreshold,
         hardLimit,
         reservedForInbox: hardLimit - reserveThreshold,
         observed,
         retryAfterMs,
         cooldownUntil: new Date(until).toISOString(),
         isOutboundReserve: true,
         notRiskBlocked: true,
       },
     );
     err.isOutboundReserve = true;
     ```
  4. `isSafetyCooldownCode(code)` 同步更新正则：
     ```js
     export function isSafetyCooldownCode(code) {
       return typeof code === 'string' && (
         code === 'OUTBOUND_RESERVE_BUDGET_REACHED'
         || /(?:_SAFETY_BUDGET_REACHED|_OUTBOUND_RESERVE_BUDGET_REACHED|_TRANSPORT_COOLDOWN|_ERROR_CIRCUIT_OPEN)$/.test(code)
       );
     }
     ```
  5. **调用接入点**：
     - `packages/zhilian/scripts/zhilian.mjs:722`（`guardedRequest`）：紧接 `checkSafetyBudget(...)` 之后调用 `checkOutboundReserveBudget(preState, { action: action || '', request: safetyRequest, pathname: spec.pathname, nowMs: nowFn(), limits: effectiveSafetyLimits, codePrefix: 'ZHILIAN' })`；并在 `packages/zhilian/cli/errors.mjs` 将 `OUTBOUND_RESERVE_BUDGET_REACHED` 分类为 `status: 'blocked', retryPolicy: 'retry-later'`（非风控）。
     - `packages/liepin/scripts/operations.mjs:279, 318`（`beginAction`）与 `L353`（`transportRequest` 子请求）：紧接 `checkSafetyBudget(...)` 之后调用 `checkOutboundReserveBudget(state, { action: scope.action, request: requestName, nowMs: this.now(), limits: this.safetyLimits, codePrefix: 'LIEPIN' })`；并在 `packages/liepin/cli/envelope.mjs` 将其分类为非风控 `retry-later`。
  6. **只读预算余量诊断助手**（供宿主机 72h 账本兜底零网络决策）：新增纯函数 `inspectSafetyBudgetHeadroom(state, { nowMs, limits })` 返回 `{ http10mUsed, http10mLimit, http10mRemaining, http1hUsed, http1hLimit, http1hRemaining, outboundReserveReached, backstopAllowed }`。

---

### 3.3 智联 `packages/zhilian/scripts/communication-inbox.mjs`、`cli/dispatch.mjs` 与 `scripts/contact.mjs`

**现状锚点**：
- `packages/zhilian/scripts/communication-inbox.mjs:10-206`
- `packages/zhilian/cli/dispatch.mjs:939-974, 1012-1112`
- `packages/zhilian/scripts/contact.mjs:438-445`

#### 3.3.1 `communication-inbox.mjs` 精确改造
1. **修复时间戳提取（L24–37）**：
   - 将字段扫描顺序升级为 `['communicateTime', 'sortTime', 'modifiedTime', 'lastMsgTime', 'lastSendTime', 'lastMessageTime', 'updateTime', 'modifyTime']`，再回退解析 `item.lastSentence.sendTime`。实盘智联 `im/session/list` 返回 `communicateTime`/`sortTime`，此前 `extractZhilianLastMsgTimeMs` 优先查了不存在的 `lastMsgTime`，全靠 `lastSentence` 兜底。
2. **保留完整 `im/session/list` 摘要字段（替代 L155 裸 5 字段）**：
   抽取复用 `parseZhilianLastSentence(item.lastSentence, accountId)`（与 `cli/dispatch.mjs:940-967` 对齐）：
   ```js
   // 每条 row 保留的字段（兼容旧消费方必需字段，仅追加可读摘要）
   {
     sessionId,
     uid: String(item.userId ?? ''),
     jobId: String(item.jobNumber ?? ''),
     origin,
     unreadCount: item.unreadCount,
     name: String(item.userName || item.name || '').trim() || undefined,
     jobTitle: String(item.jobTitle || '').trim() || undefined,
     resumeNumber: String(item.resumeNumber || '').trim() || undefined,
     resumeLanguage: item.resumeLanguage != null ? String(item.resumeLanguage) : undefined,
     lastSendTime: lastMsgTime, // 毫秒时间戳或 ISO，便于宿主机统一排序
     lastSenderType, // 'CANDIDATE' | 'STAFF' | 'SYSTEM' | null
     lastMessage: lastText.slice(0, 120) || undefined,
     hasAttachmentCard, // Number(parsedLast?.type) === 177 || /附件简历/.test(lastText)
     candidateState: item.candidateState ? String(item.candidateState) : undefined,
     isNewOrChanged, // 增量模式下标注本轮新增或未读/时间变化的会话
   }
   ```
   > **零 PII 水位线铁律**：写入 `*.inbox-watermark.json` 的 `seenUnreadFingerprints` 仍严格仅存 `{ lastMsgTime, unreadCount, origin }`，**绝不把 `name` 或 `lastMessage` 写入水位线文件**！
3. **`recruiterInitiated` 优先顺序**：
   - L109 改为 `for (const origin of PRIORITY_ORIGINS)`（先抓 `recruiterInitiated`，再抓 `candidateInitiated`）。
   - 核验既有测试：`recruiting-core/tests/communication-inbox.test.mjs:12-27` 断言总请求数与 `unreadByOrigin` 对象键不依赖跨源顺序；`item-306-zhilian-efficiency.test.mjs:123-126` 分别过滤 `candPages` 与 `recPages`，完全兼容。
4. **安全分页上限、游标输出与无毒化水位线**：
   - 新增参数：`partialOnPageLimit = false`、`originOrder = PRIORITY_ORIGINS`。
   - 直接调用 `collectZhilianInbox` 时保持 `maxPages = DEFAULT_ZHILIAN_INBOX_MAX_PAGES (10)` 且 `partialOnPageLimit = false`（确保 `communication-inbox.test.mjs:26`、`item-306-zhilian-efficiency.test.mjs:68-140`、`item-332-zhilian-antiban.test.mjs:676-706` 100% 零破坏）。
   - 在 `packages/zhilian/cli/dispatch.mjs:handleInbox`（L1082）中支持 `--max-pages N` 并设置 CLI 安全默认：
     - `--incremental`（无 `--max-pages`）：`maxPages = 2, partialOnPageLimit = true`（每源最多 2 页 = 100 条，总上限 4 页，杜绝 `150/150` 与 180s 超时）；
     - `--full`（无 `--max-pages`）：`maxPages = 5, partialOnPageLimit = true`（每源最多 5 页 = 250 条，总上限 10 页，永不炸 180s 超时）。
   - 当 `partialOnPageLimit === true` 且某 `origin` 翻满 `effectiveMaxPages` 仍返回 50 条未结束时：
     - 不抛 `INBOX_PAGE_LIMIT`，而是标记 `complete = false`、`hasMore = true`、`nextPageByOrigin[origin] = effectiveMaxPages + 1`、`truncatedOrigins.add(origin)`；
     - **无毒化水位线原则**：仅对未截断的 `origin` 合并/更新 `seenUnreadFingerprints`；只要存在任意截断源（`!complete`），**禁止推进 `lastCheckedAt` 全局水位线**（保留旧 `lastCheckedAt` 或仅落盘未截断源指纹），避免下轮误以为截断页之后的未读已处理完毕。
   - **显式输出 `newOrChangedSessionIds: string[]`**：增量模式下记录所有未命中 `unchangedAndOlder` 的 `sessionId`；全量/无有效水位线模式下返回本轮采集的 `sessionId` 列表。

#### 3.3.2 `packages/zhilian/scripts/contact.mjs` 内联 `markRead` 附件保护

**现状锚点**：`packages/zhilian/scripts/contact.mjs:438-445`

```js
// L438-445 升级为：
if (result.effectConfirmed && plan.action !== 'greet' && result.session?.sessionId) {
  const beforeMsgs = result.beforeHistory?.response?.data?.messages || [];
  const afterMsgs = result.afterHistory?.response?.data?.messages || [];
  const attBefore = zhilianAttachmentHistoryState(beforeMsgs, plan.uid);
  const attAfter = zhilianAttachmentHistoryState(afterMsgs, plan.uid);
  const hasCandidateAttachment = Boolean(attBefore.hasCandidateAttachment || attAfter.hasCandidateAttachment);
  if (hasCandidateAttachment && plan.allowMarkReadWithAttachment !== true) {
    result.markReadSkipped = 'pending-candidate-attachment';
    result.markReadConfirmed = false;
  } else if (
    Number(result.session.unreadCount) === 0
    && result.session.unreadCount !== null
    && result.session.unreadCount !== undefined
    && result.session.unreadCount !== ''
  ) {
    result.markReadSkipped = 'already-read';
    result.markReadConfirmed = true;
  } else {
    try {
      await acknowledgeSessionRead(ctx, result.session, result);
    } catch (e) {
      result.markReadConfirmed = false;
      result.markReadStop = e.code || 'MARK_READ_FAILED';
      result.markReadError = { code: e.code || e.message };
    }
  }
}
```

- **效果与兼容**：
  - 候选人已发 `type 177` 附件原件时，专员发回复或索要消息绝不会顺手把会话标成已读，确保附件未被下载前红点不丢失；
  - 既有测试 `item-306-zhilian-efficiency.test.mjs:402-492`（纯文本会话 `unreadCount: 2` 无 `type 177` 附件）行为 100% 不变。

---

### 3.4 BOSS `packages/boss/scripts/workspace-unread.mjs`、`communication-inbox.mjs` 与 `cli/platform.mjs`

**现状锚点**：
- `packages/boss/scripts/workspace-unread.mjs:1-71`
- `packages/boss/scripts/communication-inbox.mjs:1-229`
- `packages/boss/cli/platform.mjs:316-372`
- `packages/boss/scripts/contacts.mjs:36-98`（实测 `getBossFriendListV2` 单次 HTTP POST 批量水合 100 联系人）

#### 3.4.1 `workspace-unread.mjs` 默认安全启用原生未读回放（零破坏旧单测）
1. 保持 `enabled(config)` 原语义（供独立 `unread` 命令使用，确保 `packages/boss/tests/handled-read.test.mjs:97-98` 对 `policy: {}` 返回 `network: false` 100% 通过）：
   ```js
   export function enabled(config) {
     const accountId = String(config?.account?.expectedUserId ?? '');
     return /^\d+$/.test(accountId) && (
       config?.policy?.unreadQueryAccount === accountId
       || config?.policy?.unreadQueryEnabled === true
     );
   }
   ```
2. 新增 `inboxNativeEnabled(config)`（专供 `collectBossInbox` 使用）：
   ```js
   export function inboxNativeEnabled(config) {
     const accountId = String(config?.account?.expectedUserId ?? '');
     if (!/^\d+$/.test(accountId)) return false;
     if (config?.policy?.unreadQueryEnabled === false) return false;
     if (config?.policy?.unreadQueryAccount !== undefined && config?.policy?.unreadQueryAccount !== null && config?.policy?.unreadQueryAccount !== '') {
       return String(config.policy.unreadQueryAccount) === accountId;
     }
     return true;
   }
   ```
   - 账号已绑定有效数字 `expectedUserId`、且未显式关闭 `unreadQueryEnabled: false`、且未绑定到其他账号（防串号）时，**默认启用**只读原生未读回放（Techwolf MQTT IQ + `/wapi/zpmsg/history/pull`，0 已读回执）。
3. 扩展 `readWorkspaceUnread(plan, ctx, { allowBoundAccountDefault = false } = {})`：
   - 当 `allowBoundAccountDefault === true` 时，使用 `inboxNativeEnabled(config)` 替代 `enabled(config)`，默认 `maxPages: 5`（不超 5 页历史回放）。
   - 若 `allowedJobs` 为空但未传 `jobIds`，返回可被 `collectBossInbox` 识别的错误码 `UNREAD_JOB_SCOPE_MISMATCH`，触发优雅降级而非崩溃。

#### 3.4.2 `communication-inbox.mjs` 公平配额、Bug 修复与完整摘要字段
1. **优先原生未读 + 优雅降级**：
   - 在 `collectBossInbox` 中，当 `inboxNativeEnabled(ctx.workspace?.config) && ctx.workspace?.ready && ctx.bridge?.chat?.bundledInboxSource && typeof ctx.bridge?.unread?.fetchBossUnreadSnapshot === 'function'` 时，先在 `try { ... } catch (err)` 内执行 `readWorkspaceUnread({ expectedUserId: String(accountId), payload: { jobIds: jobId ? [jobId] : [], limit: 500, maxPages: 5 } }, ctx, { allowBoundAccountDefault: true })`；
   - 若成功则按 `PRIORITY_ORIGINS` 归类发起方并保留 `latestMessageId`/`unreadCount`；
   - 若失败（如 MQTT 超时、工作区尚未同步 `config.roles` 或 `BOSS_UNREAD_JOB_AMBIGUOUS`），**仅记录 `nativeUnreadFallbackReason = err?.message || 'NATIVE_UNREAD_FAILED'`，不中断任务，平滑降级至下述修复后的 `contact-origin-index` 路径**。
2. **修复 `contact-origin-index` 降级路径 4 处根因**：
   - **遍历顺序**：`for (const origin of PRIORITY_ORIGINS)`（先 `recruiterInitiated` `labelId=9`，后 `candidateInitiated` `labelId=8`）。
   - **公平水合配额**：
     - 未显式传 `maxHydrate` 时，默认总预算升级为 **`80`**（`DEFAULT_BOSS_RECRUITER_HYDRATE = 50` + `DEFAULT_BOSS_CANDIDATE_HYDRATE = 30`；`recruiterInitiated` 剩余未用配额顺延给 `candidateInitiated`）。由于 `contacts.mjs:hydrate()` 单次 `getBossFriendListV2` POST 批量支持 **100** 联系人，50 + 30 仍仅需 **3 次 HTTP 请求**（2 次 `filterByLabel` + 1~2 次批量水合），0 额外风控开销！
     - 当调用方显式传 `maxHydrate`（如单测 `item-306-boss-efficiency.test.mjs:440` 传 `maxHydrate: 10`）时，严格保持总水合数 `<= maxHydrate`，按 `recQuota = Math.ceil(maxHydrate * 50 / 80)`、`candQuota = maxHydrate - recQuota` 分配（未用配额顺延），保证 `hydratedCount === 10` 断言 100% 通过。
   - **修复 L140 `ts === 0` 永久跳过 Bug**：
     ```js
     // 修复前: && (ts === 0 || Number(prev.ts || 0) === ts)
     // 修复后: 仅当存在正时间戳且未变化时才允许跳过！
     const unchanged = Boolean(
       watermarkValid
       && prev
       && prev.origin === origin
       && prev.unreadCount === 0
       && ts > 0
       && Number(prev.ts || 0) === ts
     );
     ```
   - **升级 `summaryRow(item, origin)` 保留关键沟通线索**：
     ```js
     function summaryRow(item, origin) {
       const uid = String(item.uid ?? item.friendId ?? '');
       const friendSource = Number(item.friendSource ?? 0);
       if (!/^\d+$/.test(uid) || !Number.isSafeInteger(friendSource) || friendSource < 0) {
         throw Error('INBOX_PEER_UNVERIFIED');
       }
       const rawLastMsg = typeof item.lastText === 'string' ? item.lastText
         : (typeof item.lastMsg === 'string' ? item.lastMsg : '');
       const lastMessage = rawLastMsg.trim().slice(0, 120) || undefined;
       const lastMsgTime = contactRecencyTs(item) || undefined;
       const name = String(item.name || item.geekName || '').trim() || undefined;
       const jobName = String(item.jobName || item.positionName || '').trim() || undefined;
       const pendingResumeAcceptHint = Boolean(
         item.pendingResumeAccept === true
         || item.resumeStatus === 1
         || (lastMessage && /发送了.*附件简历|请求发送.*简历|附件简历.*接收|向您发送了简历/.test(lastMessage))
       );
       return {
         sessionId: uid + ':' + friendSource,
         uid,
         friendSource,
         origin,
         jobId: String(item.platformJobId || item.encryptJobId || item.encJobId || item.jobId || ''),
         unreadCount: Number.isSafeInteger(item.unreadCount) && item.unreadCount >= 0 ? item.unreadCount : null,
         ...(name ? { name } : {}),
         ...(jobName ? { jobName } : {}),
         ...(lastMessage ? { lastMessage } : {}),
         ...(lastMsgTime ? { lastMsgTime } : {}),
         ...(pendingResumeAcceptHint ? { pendingResumeAcceptHint: true } : {}),
         ...(item.latestMessageId ? { latestMessageId: String(item.latestMessageId) } : {}),
       };
     }
     ```
   - **`unknownUnreadSessions` 精确透出**：当 `source === 'contact-origin-index'` 且水合后仍有 `unreadCount === null` 条目时，`summarizeInbox` 保持 `complete: false, unreadSessions: null, unknownUnreadSessions: N`；宿主机据此输出 `unreadTotal: null, unreadState: "unverified_fallback"`，杜绝谎报 `0 未读`。

---

### 3.5 猎聘 (`packages/liepin`) 与前程无忧 (`packages/51job`) 契约核验

| 平台 | Track 1 协议现状实测 | Track 1 改动范围 | Track 2 宿主机适配 |
| :--- | :--- | :--- | :--- |
| **猎聘 (`liepin`)** | `inbox` 维持 `available: false`（`CAPABILITY_UNAVAILABLE`）；`conversations` 已返回完整嵌套 `conversationSummary`（`unreadCount`, `lastDirection`, `oppositeRead`, `latestMsgId`, `latestMsgTime`, `latestMsgText`, `hasAttachmentCard`, `jobTitle`）与 `sortValue` 续页游标；SQLite 表为 `candidate_sources(ref, account, uid, job_id, source, record, updated_at)` 与 `actions(request_id, account, input_hash, input, budget, status, result, created_at, updated_at)`。 | **仅 1 处**：`packages/liepin/scripts/operations.mjs` + `cli/envelope.mjs` 接入 `checkOutboundReserveBudget`（`68/80` 1h、`20/25` 10m），不改 `conversations` / `inbox` 协议。 | `recruit_channel_inbox(mode="reconcile")` 内部直连 `channelConversations('liepin')`；修复 `projectRecruitingConversationsOutput`、`readSqliteLedgerSync`、`InboxReconcileStore` 游标与 72h 兜底（`K=2`）。 |
| **51job (`51job`)** | `inbox` 维持 `available: false`；`conversations` 已返回 `{ id, candidateId, resumeId, accountId, oppositeImId, jobId, name, hasChatSession: true, unread: boolean }`；无 `mark-read` CLI；SQLite 表与猎聘同源 `RecruitingStore`。 | **0 行代码改动（0 bytes）**，100% 保持最严风控协议稳定。 | `recruit_channel_inbox(mode="reconcile")` 内部直连 `channelConversations('51job')`；映射布尔 `unread` → `unreadCount: 1|0`；修复 `readSqliteLedgerSync`；依赖 `InboxReconcileStore` 游标去重 + 严格 `maxHistoryChecks=3` + 72h 兜底（`K=2`）。 |

---

### 3.6 Track 1 存量测试零回归核验矩阵（1477+ Tests）

| 存量测试文件 | 关键断言点 | 零回归保障措施 |
| :--- | :--- | :--- |
| `packages/recruiting-core/tests/communication-inbox.test.mjs` | L23 `calls.length===3`, `unreadSessions===52`, `unreadByOrigin`; L26 `maxPages:1` rejects `/PAGE_LIMIT/`; L44 BOSS `complete:false`, `unknownUnreadSessions:1` | `collectZhilianInbox` 直接调用默认 `partialOnPageLimit=false`、`maxPages=10`；`summarizeInbox` 仅追加可选元字段 |
| `packages/zhilian/tests/item-306-zhilian-efficiency.test.mjs` | L68–140 6 页 full、3 页 burst 65 新消息、stale 305 会话；L402–492 `send-message` (`unreadCount=2` 无附件) 仍调 `markRead` | CLI 安全页数上限仅在 `dispatch.mjs:handleInbox` 生效；`contact.mjs` 仅在存在 `type 177` 候选人附件时跳过 `markRead` |
| `packages/zhilian/tests/item-332-zhilian-antiban.test.mjs` | L165–237 自定义 `testLimits` 测试硬上限；L647–706 `DEFAULT_ZHILIAN_INBOX_MAX_PAGES===10`、`HARD_ZHILIAN_INBOX_MAX_PAGES===20`、999 钳制到 20 并抛 `INBOX_PAGE_LIMIT` | `validateSafetyLimits` 在自定义 `httpPer10Min`/`httpPerHour` 且未显式指定 `outboundReserve*` 时自动置 `null`；常量 `10`/`20` 保持不变 |
| `packages/boss/tests/item-306-boss-efficiency.test.mjs` | L401–447 `full` 水合 60 人、`incremental` 水合 2 人、冷启 `maxHydrate:10` 精确水合 10 人 | 显式传入 `maxHydrate` 时严格按 `50:30` 比例切分并钳制总和 `<= maxHydrate` |
| `packages/boss/tests/handled-read.test.mjs` | L73–79 原生未读 1 → 0；L97–98 `preparePlan('unread', ..., {policy:{}})` 返回 `network:false` | 保留 `enabled(config)` 供独立 `unread` 命令使用；`inboxNativeEnabled(config)` 专供 `collectBossInbox` |

---

## 4. Track 2 (`ciqtek-zhiyu-dsh`) 详细技术规格

### 4.1 多账号硬隔离键约定（100% 对齐 Item #369 & #380）

所有新增与改造状态均严禁退化为仅按 `platform` 或全局 `uid` 建键：

| 层级 / 组件 | 隔离主键格式 | 说明 |
| :--- | :--- | :--- |
| `InboxReconcileStore` 线程游标 | `${platform}:${accountId}:${uid}` | 同平台不同账号（如 `@boss` 与 `@boss-limin`）彻底隔离，同 `uid` 在两号互不干扰 |
| `InboxReconcileStore` 别名索引 | `${platform}:${accountId}:alias:${normalizedAlias}` | 智联加密 `resumeNumber ↔ uid` 仅在同账号槽位内解析 |
| `InboxReconcileStore` 槽位元状态 | `${platform}:${accountId}` | 记录 `lastReconcileAtMs`、`lastAllTabSweepAtMs`（智联每小时 1 次全量页1节拍） |
| `RoundProgressTracker` 轮次键 | `${platform}::${accountId}::${sessionId}` | 保持既有 `roundKey()` 约定，专属 Bot 与主 Bot 独立计时与门禁 |
| `tools.ts` 活跃收件缓存 | `recentInboxActivityBySlot.get(resolved.slotKey)` | `slotKey = ${platform}:${accountId}` |
| `NodeCliRunner` 内存缓存 | `this.scopedCacheKey(platform, id)` | 既有槽位作用域键（`slotKey::id`） |

---

### 4.2 `compact-card-projector.ts` 改造规格

**文件**：`packages/dsh-plugin-recruiting/src/host/services/compact-card-projector.ts`

#### 4.2.1 接口扩展（L107–156）

```ts
export type InboxUnreadState = 'verified' | 'unverified_fallback'
export type InboxAttachmentState = 'none' | 'pending_accept' | 'pending_download' | 'downloaded_verified'
export type InboxReplyTriageState =
  | 'none'
  | 'needs_download'
  | 'needs_reply'
  | 'needs_hr_decision'
  | 'handled'
  | 'declined'

export interface CompactInboxItem {
  platform: PlatformId
  uid: string | null
  candidateRef: string | null
  name?: string
  jobTitle?: string
  jobNumber?: string
  jobId?: string
  encryptJobId?: string
  resumeNumber?: string
  resumeLanguage?: string
  securityId?: string
  encryptUid?: string
  friendSource?: number
  oppositeImId?: string
  sessionType?: string
  hasChatSession?: boolean
  unreadCount: number | null
  hasAttachmentHint: boolean
  pendingResumeAccept?: boolean
  lastMessage?: string
  lastSenderType?: 'CANDIDATE' | 'STAFF' | 'SYSTEM' | null
  lastMsgTime?: string
  origin?: string
  conversationId?: string
  isNewOrChanged?: boolean
  inTargetJobScope?: boolean
  attachmentState?: InboxAttachmentState
  replyTriageState?: InboxReplyTriageState
  ledgerStatus: CandidateLedgerStatus
  skipReason?: string
}

export interface InboxOriginCounts {
  recruiterInitiated: number
  candidateInitiated: number
  unknown: number
}

export interface CompactInboxProjectionResult {
  platform: PlatformId
  mode?: 'reconcile' | 'incremental' | 'full'
  totalReturned: number
  /** Null when unknownUnreadSessions > 0 (NEVER lie with 0 on BOSS unverified fallback!). */
  unreadTotal: number | null
  unreadState: InboxUnreadState
  unknownUnreadSessions: number
  unreadWarningZh?: string
  count: number
  inlineTruncatedCount: number
  byOriginCounts: InboxOriginCounts
  omittedByOrigin: InboxOriginCounts
  items: CompactInboxItem[]
  /** Out-of-scope jobs' pending undownloaded attachments (download & archive only, NEVER auto-push Zhiyu). */
  otherJobPendingAttachments?: CompactInboxItem[]
  /** 72h greeted-without-verified-attachment backstop queue (0ms SQLite/TalentPool scan). */
  ledgerBackstopCandidates?: LedgerBackstopCandidate[]
  reconcileSummary?: InboxReconcileSummary
  nativeUnreadFallbackReason?: string
  artifactPath?: string
  incremental?: boolean
  watermarkUsed?: boolean
  pagesFetched?: number
  newOrChangedCount?: number
  stoppedAtWatermark?: boolean
  hydratedCount?: number
  skippedUnchangedCount?: number
  totalIndexContacts?: number
  baselineRefreshed?: boolean
  fallbackReason?: string
  complete?: boolean
  hasMore?: boolean
  resolvedFilters?: unknown
  compactProjected: true
}
```

> **内部全量回传**：新增 `projectCompactInboxOutputDetailed(...)` 返回 `{ projected: CompactInboxProjectionResult; allItems: CompactInboxItem[] }`（既有 `projectCompactInboxOutput(...)` 保持签名不变，直接返回 `projected` 以零破坏兼容单测），供 `tools.ts` 使用**截断前全量 `allItems`** 刷新 `recentInboxActivityBySlot` 与 `InboxReconcileStore`。

#### 4.2.2 排序优先级、50% 内联配额与禁止 `null` 算 `0`
1. **4 级确定性优先级排序**（替代 L1142–1148）：
   - **P1**：`isPendingAttachment(item)`（`(item.hasAttachmentHint || item.pendingResumeAccept) && item.attachmentState !== 'downloaded_verified'`）降序；
   - **P2**：`item.isNewOrChanged === true` 降序；
   - **P3**：`item.origin === 'recruiterInitiated' && item.lastSenderType !== 'STAFF'`（我主动打招呼且最新发言来自候选人）降序，其次 `(item.unreadCount ?? 0) > 0` 降序；
   - **P4**：标准化时间戳 `parseSortableTimeMs(item.lastMsgTime)` 降序。
2. **至少 50% 内联条数/字节硬配额**（替代 L1150–1157 盲切）：
   - 将 `allItems` 划分为高优池 `priorityPool`（所有 `pendingAttachment` + 所有 `recruiterInitiated`）与常规池 `candidatePool`（其余 `candidateInitiated`/`unknown`）。
   - 总字节预算 `totalBudget = Math.max(2_400, maxInlineBytes - 1_200)`（默认 `6,300 B`）：
     1. 先无条件装入所有 `pendingAttachment`（受总量上限保护，且至少优先占满前 70% 预算，确保 6 份附件永不被挤出）；
     2. 再装入 `recruiterInitiated` 至少占用 `Math.floor(totalBudget * 0.5)` 累计配额；
     3. 剩余预算按排序装入 `candidatePool`；若 `candidatePool` 未耗尽预算，再将余量回补给未装完的 `recruiterInitiated`。
   - 精确统计 `byOriginCounts`（`allItems` 全量按源分布）与 `omittedByOrigin`（截断丢弃按源分布），彻底消除静默黑洞。
3. **禁止将 `unreadCount === null` 汇总为 `unreadTotal: 0`**：
   - 统计 `unknownUnreadSessions`（优先取 `rawData.unknownUnreadSessions`，并与 `allItems.filter(x => x.unreadCount === null).length` 取 `Math.max`）。
   - 若 `unknownUnreadSessions > 0`：
     - `unreadState = 'unverified_fallback'`；
     - `unreadTotal = observedUnread > 0 ? observedUnread : null`（绝不输出 `0`！）；
     - `unreadWarningZh = '当前为联系人降级回退快照，存在 ' + unknownUnreadSessions + ' 条未核验未读计数会话，不可误判为 0 未读；请优先核查顶部我发起/疑似附件会话。'`。
   - 若 `unknownUnreadSessions === 0`：`unreadState = 'verified'`，`unreadTotal = reportedUnreadTotal`。

#### 4.2.3 `readSqliteLedgerSync` 真实列名修复与智联双向别名（L499–653）
1. **猎聘 & 51job 真实 Schema 修复**（替代 L610–643 错误列名）：
   - 先通过 `PRAGMA table_info(candidate_sources)` 与 `PRAGMA table_info(actions)` 探测列集（兼顾真实 `RecruitingStore` Schema 与任何历史单测表）：
   - `candidate_sources`：存在 `ref` 列时执行 `SELECT ref, uid, record FROM candidate_sources`，写入 `aliasToUid.set(ref, uid)`；同时解析 `record` JSON 中的 `resumeId` / `candidateId` / `oppositeImId` 注册至 `aliasToUid`；
   - `actions`：存在 `input` 与 `created_at` 列时执行 `SELECT request_id, input, status, created_at FROM actions`，安全解析 `input` JSON 提取 `uid` / `candidateRef` / `action`（或由 `request_id`/`input` 结构推断 `greet`/`send`/`request-attachment`），仅对 `status IN ('confirmed','succeeded','success')` 写入 `greetedUids` 及 `greetedAtMsMap`（供 72h 兜底精确计算时间窗！）。
2. **智联 `resumeNumber ↔ uid` 双向别名表**：
   - 扩充 `CandidateLedgerLookup` 增加 `greetedAtMs: ReadonlyMap<string, number>`、`verifiedAttachmentUids: ReadonlySet<string>` 与 `uidToAliases: ReadonlyMap<string, ReadonlySet<string>>`；
   - 在 `readSqliteLedgerSync` 的 `zhilian` 分支（L595–609）：扫描 `ledger_records(kind, uid, payload)` 与 `action_events` 时，从 JSON `payload` 安全提取 `resumeNumber` / `sessionId` 注册双向别名（`aliasToUid.set(resumeNumber, uid)` + `uidToAliases`）；同时记录 `action_events.recorded_at` 到 `greetedAtMs`；
   - 在 `inspectLocalCandidateLedger`（L671–723）遍历 `TalentPoolStore` 时，除 `candidateRef` 外，同步遍历 `item.aliases` 数组注册到 `aliasToUid`，并把 `item.greetedAt` 写入 `greetedAtMs`、把 `hasOriginalAttachment === true` 写入 `verifiedAttachmentUids`；
   - 支持可选注入 `extraAliases?: ReadonlyMap<string, string>`（由 `tools.ts` 传入 `InboxReconcileStore` 持久化别名与 `cliRunner.lookupZhilianUidAlias()` 内存别名），彻底根治智联 `evaluateAttachmentsPreGuard` 误拦 `NO_CONVERSATION_WITH_CANDIDATE`。

---

### 4.3 `dsh-plugin.ts` 与 `tools.ts` 投影与注册对齐

#### 4.3.1 `dsh-plugin.ts:projectRecruitingInboxOutput`（L1340–1499）
- 在 `compactItems` 单项构建中新增保留：`lastMessage`（`<= 120` chars）、`lastSenderType`、`pendingResumeAccept`、`isNewOrChanged`、`inTargetJobScope`、`attachmentState`、`replyTriageState`、`friendSource`、`encryptJobId`、`jobId`、`oppositeImId`、`resumeLanguage`。
- 当 `dataObj.unreadTotal === null` 时显式保留 `compactData.unreadTotal = null`（避免被跳过或默认值误改）。
- 在 L1464–1489 `metaKey` 白名单中追加：
  - `'mode'`, `'unreadState'`, `'unknownUnreadSessions'`, `'unreadWarningZh'`, `'byOriginCounts'`, `'omittedByOrigin'`, `'otherJobPendingAttachments'`, `'ledgerBackstopCandidates'`, `'reconcileSummary'`, `'nativeUnreadFallbackReason'`, `'roundProgress'`, `'progressBanner'`。

#### 4.3.2 `dsh-plugin.ts:projectRecruitingConversationsOutput`（L1662–1758）
- 提取嵌套 `const convSummary = isPlainRecord(rec.conversationSummary) ? rec.conversationSummary : null`。
- **猎聘兼容**：
  - `unreadCount`：`readNum(rec, ...) ?? readNum(convSummary, ['unreadCount', 'unread', 'unreadNum'])`；
  - `lastMessage`：回退读 `readStr(convSummary, ['latestMsgText', 'lastMessage'])`；
  - `lastSendTime`：回退读 `readStr(convSummary, ['latestMsgTime', 'lastSendTime'])`；
  - `jobTitle`：回退读 `readStr(convSummary, ['jobTitle', 'jobName'])`；
  - 透传 `lastDirection = readStr(convSummary, ['lastDirection'])`、`latestMsgId = readStr(convSummary, ['latestMsgId'])`、`oppositeRead`（boolean）、`hasAttachmentCard = rec.hasAttachmentCard === true || convSummary?.hasAttachmentCard === true`。
- **51job 兼容**：
  - 若 `readNum` 返回 `null` 且 `typeof rec.unread === 'boolean'`（或 `typeof convSummary?.unread === 'boolean'`），映射为 `unreadCount = boolVal ? 1 : 0`！

#### 4.3.3 `dsh-plugin.ts:projectRecruitingHistoryOutput`（L1927–1958）
- **BOSS 对象型 `from` 兼容**：当 `isPlainRecord(rec.from)` 时，提取 `sender = readStr(rec.from, ['name', 'uid'])` 并保留 `fromUid = readStr(rec.from, ['uid'])`。
- **BOSS 对象型 `body` 兼容**：当 `isPlainRecord(rec.body)` 时：
  - 文本提取优先级：`readStr(body, ['text'])` → `readStr(asRecord(body.dialog), ['text'])` → `readStr(asRecord(body.hyperLink), ['text', 'title'])` → `readStr(asRecord(body.file), ['name', 'fileName'])`；
  - 检测待接受附件简历邀请卡片：当 `isPlainRecord(body.dialog)` 且（`Number(body.dialog.type) === 1` 或 `body.dialog.businessType` 标识简历邀请或 `/附件简历|发送.*简历|是否同意|接受简历/.test(dialogText)`）且未处于已接受终态时，标注 `msg.pendingResumeAccept = true` 及 `msg.cardSummary = dialogText.slice(0, 240)`；
  - 附件对象提取：兼容 `asRecord(body.file)` 与 `asRecord(body.hyperLink)` 提取 `filename` 与 `attachmentId`/`url`（脱敏保留文件名与 ID，避免长签名 URL 膨胀）。

#### 4.3.4 `tools.ts` 工具输入与全量缓存修复
- `channelInboxInputSchema`（`tools.ts:708-726`）与 `dsh-plugin.ts:5497-5575` 同步新增 3 个可选参数（**不新增工具名，保持 59/59**）：
  ```ts
  mode: z.enum(['reconcile', 'incremental', 'full']).optional(),
  targetJobIds: z.array(z.string().trim().min(1)).optional(),
  includeBackstop: z.boolean().optional(),
  ```
- `tools.ts:4175-4190`：将循环数据源从截断后的 `compactInbox.items` 改为**全量 `allItems`**，同步写入 `uid`、`candidateRef`、`resumeNumber`、`conversationId` 至 `recentInboxActivityBySlot`，杜绝被截断条目后续调 `recruit_channel_attachments` 误触发 `NO_CONVERSATION_WITH_CANDIDATE`。
- `tools.ts:4351`（`recruit_channel_history`）：解析返回消息同步更新 `InboxReconcileStore`（记录 `lastSeenMsgTime`/`lastSeenMsgId`、智联 `resumeNumber ↔ uid` 别名、检出未下载附件/BOSS `pendingResumeAccept` 时置 `attachmentState = 'pending_download' | 'pending_accept'`）。
- `tools.ts:4538`（`recruit_channel_download`）：当 `archiveVerifiedOriginalAttachment` 核验归档成功后，先更新 `InboxReconcileStore.markAttachmentVerified(...)`，更新 `RoundProgressTracker` `pendingAttachmentsRemaining` 计数，再决定是否允许后置 `autoMarkRead`。

---

### 4.4 `node-cli-runner.ts` 与 `incident-reporter.ts` 安全重构

**文件**：
- `packages/dsh-plugin-recruiting/src/host/services/node-cli-runner.ts`
- `packages/dsh-plugin-recruiting/src/host/services/incident-reporter.ts`

#### 4.4.1 `autoMarkConversationReadAfterChatAction`（L7159–7405）安全策略矩阵

| 调用动作 `hints.action` | 重构前行为 | 重构后行为（Item #404） | `skippedReason` / 状态 |
| :--- | :--- | :--- | :--- |
| `history`（4 平台） | ❌ 自动标已读（漏件主凶） | **永不自动标已读**（`attempted: false`） | `'history_read_does_not_mark_read'` |
| `accept-attachment`（BOSS） | ❌ 接受后立刻清红点，未下载即丢件 | **永不自动标已读**（`attempted: false`） | `'accept_attachment_pending_download'` |
| `attachments`（4 平台） | 跳过 | 保持跳过 | `'non_inbound_read_skipped'` |
| `request-attachment`（4 平台） | 跳过 | 保持跳过 | `'outbound_write_skipped'` |
| `download`（4 平台 `execute: true`） | 盲目标已读 | **仅当**：① 附件已下载校验成功；② 会话缓存与 `InboxReconcileStore` 中**无其他未下载附件且无未答复候选人提问**时，才允许自动标已读 | 无阻断项：`attempted: true`；有剩余待办：`'pending_items_remain_in_thread'`（`attempted: false`） |
| `send`（4 平台 `execute: true`） | 智联/BOSS 走 CLI 内联标已读；猎聘跳过 | 智联/BOSS 复用 CLI `markReadConfirmed`/`readOk`（智联受 Track 1 `type 177` 保护）；猎聘无前置待处理回件/或存在未下载附件时保持 `'outbound_write_skipped'`（**100% 兼容 `E-290-02`**），仅在显式 `markReadAfterReply: true` 且无未下载附件时标已读 | `'alreadyConfirmedByCommand'` / `'outbound_write_skipped'` |
| `recruit_channel_mark_read`（显式） | 手动标已读 | 专员终态结单（如候选人明确拒绝/已完成纯文本回复）时显式调用，同时推进 `InboxReconcileStore.markHandled(...)` | 显式执行 |

> **关键设计**：`NodeCliRunner` 的 `channelDownload` 在下载阶段无法判断附件是否已成功通过 `TalentPoolStore` SHA-256 核验及是否存在其他未答复提问；因此为 `autoMarkConversationReadAfterChatAction` 新增可选守卫回调 `canAutoMarkReadAfterDownload?: (ctx: { platform, accountId, targetId }) => { allowed: boolean; reason?: string }`（由 `tools.ts` 接入 `InboxReconcileStore` 与历史缓存检查），当存在未下载附件或未答复提问（如最新候选人文本包含问号/`薪资`/`地点`/`班次`/`微信号` 且未被回复）时，返回 `{ allowed: false, reason: 'pending_items_remain_in_thread' }`，不消平台红点！

#### 4.4.2 智联别名只读查询接口
- 在 `NodeCliRunner` 新增只读零网络方法：
  ```ts
  lookupZhilianUidAlias(aliasOrResumeNumber: string): string | null
  exportZhilianSlotAliases(): ReadonlyMap<string, string>
  ```
  仅读取当前槽位 `scopedCacheKey('zhilian', ...)` 下的 `zhilianResumeToUidCache`，严禁跨账号串读。

#### 4.4.3 `OUTBOUND_RESERVE_BUDGET_REACHED` 非风控信号分类
- `node-cli-runner.ts:1625-1642, 2001-2010`：将 `OUTBOUND_RESERVE_BUDGET_REACHED`（含 `ZHILIAN_OUTBOUND_RESERVE_BUDGET_REACHED` / `LIEPIN_OUTBOUND_RESERVE_BUDGET_REACHED`）纳入 `PROTECTIVE_COOLDOWN_CODES` 与 `classifyPlatformSignal`，映射为 `category: 'protective_cooldown'`（`requiresHumanIntervention: false`，绝不触发 `risk_blocked` 或 `ChannelCoordinator` 人工持锁）。
- `incident-reporter.ts:246, 839`：将 `OUTBOUND_RESERVE_BUDGET_REACHED` 与 `INBOX_RECONCILE_REQUIRED_FIRST` 加入 `isBenignNonFaultError`，杜绝 Incident Sentinel 误报故障单。

---

### 4.5 `InboxReconcileStore` 设计规格

**新文件**：`packages/dsh-plugin-recruiting/src/host/services/inbox-reconcile-store.ts`

#### 4.5.1 存储路径、权限与防符号链接安全契约
- **文件路径**：`path.join(configStore.getWorkbenchDir(), 'inbox-reconcile-state.json')`（生产默认 `~/.local/share/zhiyu-workbench/.workbench/inbox-reconcile-state.json`；单测由 `configStore` 指向 `os.tmpdir()`，内置 `VITEST === 'true'` 禁写真实 home 目录守卫）。
- **目录与文件权限**：父目录 `0o700`，数据文件 `0o600`；采用 `tmp`（`wx`, `0o600`）→ `writeFile` → `sync` → `rename` 原子落盘，配内存串行写锁防并发覆盖。
- **符号链接防护**：读写前对父目录与目标文件执行 `fs.lstat()`；若 `st.isSymbolicLink()` 或非普通文件（`!st.isFile()`），**立即拒绝读写**并抛出 `INBOX_RECONCILE_STORE_UNSAFE_PATH`（读取时可按需 fail-closed 拒载，绝不跟随 symlink 泄露或覆盖任意文件）。
- **零 PII 硬约束**：文件中**严禁**出现候选人姓名、手机号、微信号、邮箱、公司名、岗位描述或原始聊天文本；仅允许保存平台枚举、账号 ID、候选人/会话 ID、数字时间戳、SHA-256 摘要与状态枚举。

#### 4.5.2 Schema 与有界淘汰策略

```ts
export interface InboxThreadReconcileRecord {
  platform: PlatformId
  accountId: string
  uid: string
  candidateRef?: string | null
  sessionId?: string | null
  jobId?: string | null
  origin?: 'recruiterInitiated' | 'candidateInitiated' | 'unknown'
  lastSeenMsgTimeMs: number | null
  lastSeenMsgId: string | null
  lastHandledMsgTimeMs: number | null
  lastHandledMsgId: string | null
  attachmentState: InboxAttachmentState
  verifiedAttachmentSha256?: string | null
  replyTriageState: InboxReplyTriageState
  lastCheckedAtMs: number
  updatedAtMs: number
}

export interface InboxSlotMetaRecord {
  platform: PlatformId
  accountId: string
  lastReconcileAtMs: number | null
  lastAllTabSweepAtMs: number | null
}

export interface InboxReconcileStateFile {
  schemaVersion: 1
  updatedAt: string
  slots: Record<string, InboxSlotMetaRecord> // key: `${platform}:${accountId}`
  threads: Record<string, InboxThreadReconcileRecord> // key: `${platform}:${accountId}:${uid}`
  aliases: Record<string, { uid: string; updatedAtMs: number }> // key: `${platform}:${accountId}:${alias}`
}
```

- **有界容量与 TTL 淘汰**（每次 `save()` 自动裁剪，文件体积稳定 `< 256 KB`）：
  - `HANDLED_OR_DECLINED_TTL_MS = 30 * 86_400_000`（30 天）；
  - `PENDING_TTL_MS = 90 * 86_400_000`（待处理态最长保留 90 天）；
  - `MAX_THREADS_PER_ACCOUNT = 1_000`、`MAX_TOTAL_THREADS = 4_000`（超出时优先淘汰 `handled`/`declined` 中 `updatedAtMs` 最旧记录，再按 LRU 淘汰）；
  - `MAX_ALIASES_PER_ACCOUNT = 2_000`（按 `updatedAtMs` LRU 淘汰）。

#### 4.5.3 关键状态机方法
- `recordObservedThreads(platform, accountId, items, nowMs)`: 更新 `lastSeenMsgTimeMs` / `lastSeenMsgId` / `aliases`；若发现 `hasAttachmentHint` 且当前非 `downloaded_verified`，自动置 `attachmentState = pendingResumeAccept ? 'pending_accept' : 'pending_download'` 与 `replyTriageState = 'needs_download'`；若 `lastSeenMsgTimeMs > lastHandledMsgTimeMs` 且此前为 `handled`，自动重开为 `needs_reply`（**即便 HR 在内嵌浏览器误点清红点也能捞回**）。
- `recordHistoryInspection(platform, accountId, uid, summary, nowMs)`: 更新 `lastCheckedAtMs`、提取 `hasPendingAttachment` / `hasUnansweredQuestion` / `declined` 信号与别名；供 `canAutoMarkReadAfterDownload` 与 72h 兜底使用。
- `markAttachmentVerified(platform, accountId, uid, sha256, nowMs)`: 置 `attachmentState = 'downloaded_verified'`；若会话无未答复提问则同步推进 `replyTriageState = 'handled'`。
- `markHandled(platform, accountId, uid, throughMsgId, throughMsgTimeMs, nowMs)`: 推进 `lastHandledMsgId` / `lastHandledMsgTimeMs`（**彻底解决 51job 无 `mark-read` 重复扫历史的难题**）。
- `hasUnresolvedItems(platform, accountId, uid)`: 返回 `{ unresolved: boolean; reason?: 'pending_attachment' | 'needs_reply' | 'needs_hr_decision' }`。

---

### 4.6 统一 `recruit_channel_inbox` 四平台编排与 72h 账本兜底

**接入位置**：`packages/dsh-plugin-recruiting/src/host/tools.ts`（`channelInboxTool`）+ 独立纯编排模块 `packages/dsh-plugin-recruiting/src/host/services/inbox-reconciler.ts`（便于单测与 Eval 直接调用）。

#### 4.6.1 `mode` 路由策略
- `mode = input.mode ?? (input.full === true ? 'full' : input.incremental === true ? 'incremental' : 'reconcile')`。
- 当 `mode === 'incremental'` 或 `mode === 'full'` 时，走原有 `cliRunner.channelInbox(...)` 路径（但使用升级后的 Track 1 CLI 字段与 `projectCompactInboxOutputDetailed` 排序/防 0 谎报，保持 100% 向后兼容；Liepin/51job 若传 `reconcile` 则自动走下方统一编排）。

#### 4.6.2 `mode === 'reconcile'` 四平台精确执行流

| 平台 | Step A：实时会话快扫（HTTP 成本） | Step B：本地游标融合 & 筛选规则 | Step C：72h 账本兜底（0ms 筛选） |
| :--- | :--- | :--- | :--- |
| **智联 (`zhilian`)** | ① 调用 `channelConversations('zhilian', { tab: '全部', unread: true, page: 1, pageSize: 50 })`（**1 HTTP req**，统一按时间混排我发起+人才发起，**不传 `jobId`** 以便跨岗捕获附件）；<br/>② 若距 `slotMeta.lastAllTabSweepAtMs >= 60m`（或从未扫过），追加 1 次 `channelConversations('zhilian', { tab: '全部', page: 1, pageSize: 30 })`（**+1 HTTP req/h**，捕获 HR 手点清红点会话）并按 `sessionId`/`uid` 合并去重。 | 更新 `InboxReconcileStore`；提取 `lastSentence` 判定 `hasAttachmentCard`、`lastSenderType`；凡 `hasAttachmentCard && attachmentState !== 'downloaded_verified'`、`unreadCount > 0`、`lastSeenMsgTimeMs > lastHandledMsgTimeMs` 均标为 `isNewOrChanged: true`。 | `K = 3`（仅当 `http1hUsed < 110` 且 `http10mUsed < 28`） |
| **BOSS (`boss`)** | 调用升级后的 `channelInbox('boss', { incremental: true })`：<br/>① 默认尝试原生只读未读回放（`maxPages: 5`，**2~4 reqs**，0 已读回执）；<br/>② 失败自动优雅降级为 `recruiterInitiated` 优先 `50+30` 批量水合（**3 reqs**）。 | 同上融合 `InboxReconcileStore`；若 `unknownUnreadSessions > 0`，置 `unreadState = 'unverified_fallback'`、`unreadTotal = null` 并输出中文警示；识别 `pendingResumeAcceptHint`。 | `K = 3`（单线串行受控） |
| **猎聘 (`liepin`)** | ① 调用 `channelConversations('liepin', { pageSize: 50 })`（**1 HTTP req**）；<br/>② 若返回满 50 条且第 50 条 `latestMsgTime > lastReconcileAtMs` 且 `http1hUsed < 56`（留足防封余量），用 `sortValue` 自动续翻第 2 页（硬上限 2 页）。 | 解析嵌套 `conversationSummary`；凡 `hasAttachmentCard || unreadCount > 0 || (lastDirection === 'candidate' && latestMsgTime > lastHandledMsgTimeMs)` 入待办队列。 | `K = 2`（仅当 `http1hUsed < 56` 且 `http10mUsed < 16`） |
| **51job (`51job`)** | ① 调用 `channelConversations('51job', { pageSize: 50 })`（**1 HTTP req**，不传 `jobId` 以免漏其他岗）。 | 映射布尔 `unread` → `unreadCount: 1|0`；叠加 `InboxReconcileStore` 过滤已处理会话；按优先级输出 `recommendedHistoryChecks`（硬上限 `maxHistoryChecks = 3`/轮，绝不撞 51job 最严风控）。 | `K = 2`（单轮总 `history` 建议数仍受 `<= 3` 总帽约束） |

#### 4.6.3 0ms 72 小时已打招呼无原件账本兜底算法
```ts
export interface LedgerBackstopCandidate {
  platform: PlatformId
  uid: string
  candidateRef: string | null
  jobId?: string | null
  greetedAt: string
  lastCheckedAt: string | null
  reason: 'greeted_within_72h_no_verified_attachment'
}
```
1. 0ms 读取 `inspectLocalCandidateLedger(platform, workspaceDir, talentPoolStore, accountId)` + `InboxReconcileStore`；
2. 过滤集合：`nowMs - greetedAtMs <= 72 * 3600_000` 且 `!verifiedAttachmentUids.has(uid)` 且 `thread?.attachmentState !== 'downloaded_verified'` 且 `thread?.replyTriageState !== 'declined'` 且未出现在本轮 Step A 实时快扫集合中 且 `nowMs - (thread?.lastCheckedAtMs ?? 0) > 4 * 3600_000`；
3. 检查防封预算余量（0 HTTP 读平台状态文件，智联 `< 110/150` & `< 28/40`，猎聘 `< 56/80` & `< 16/25`）；不充裕时返回空数组并记录 `reconcileSummary.backstopSkippedReason = 'budget_headroom_low'`；
4. 按 `lastCheckedAtMs ASC`（从未查过优先，其次最久未查）排序，截取 `K` 人（智联/BOSS `K=3`、猎聘/51job `K=2`）输出至 `ledgerBackstopCandidates`。
5. **数学闭环证明**：以昨日智联 21 人为例，日间 7–8 轮定时任务 × `K=3` = 21–24 次抽查，即便平台接口漏推未读或 HR 手点清红点，**当日日间即可自动完成 100% 闭环复核**，单轮额外成本仅 0–3 次只读 `history`。

#### 4.6.4 跨岗附件零遗弃（`otherJobPendingAttachments[]`）
- 若调用方传入 `jobId` 或 `targetJobIds`（如 CNC 四岗列表）：
  - Step A 仍扫全账号第 1 页（不把其他在招岗过滤掉）；
  - 每条卡片标注 `inTargetJobScope: boolean`（命中 `targetJobSet` 为 `true`，未传目标岗默认全为 `true`）；
  - 凡 `inTargetJobScope === false && (hasAttachmentHint || pendingResumeAccept) && attachmentState !== 'downloaded_verified'` 的会话，单独收集到 `otherJobPendingAttachments[]`（并在 `reconcileSummary.otherJobPendingAttachmentCount` 计数），附带明确指令：**「其他在招岗待收附件：优先下载归档入校准台并 1 行告知 HR，严禁自动推知遇」**。

---

### 4.7 `round-progress-tracker.ts` 顺序护栏与外发预留展现

**文件**：`packages/dsh-plugin-recruiting/src/host/services/round-progress-tracker.ts` + `tools.ts`

1. **状态与事件扩展**：
   - `RoundExitReason` 新增 `'outbound_reserve_reached'`（中文标签：`已达外发预留水位线，剩余额度留给收件与附件收割`）。
   - `ActiveRoundState` & `RoundProgressSnapshot` 新增：
     ```ts
     inboxReconciledAtMs: number | null
     pendingAttachmentsRemaining: number
     pendingRepliesRemaining: number
     outboundReserveReached: boolean
     ```
   - `RoundProgressEvent` 新增：
     ```ts
     | { kind: 'inbox_reconciled'; pendingAttachments: number; pendingReplies: number }
     | { kind: 'reply_handled' }
     | { kind: 'outbound_reserve_reached' }
     ```
   - `attachment_downloaded` 事件自动递减 `pendingAttachmentsRemaining = Math.max(0, state.pendingAttachmentsRemaining - 1)`。
   - `formatRoundProgressBanner` 升级：
     - 未对账：`[本轮进度: 收件未清(请先调 recruit_channel_inbox) · 已打招呼 A/B · 已读简历 C · 已耗时 T/20.0m · ...]`
     - 已对账：`[本轮进度: 收件已清(待收附件 X / 待复 Y) · 已打招呼 A/B · 已读简历 C · 已耗时 T/20.0m · ...]`
     - 触达外发预留线：`[本轮达标: 收件已清(待收附件 X / 待复 Y) · 已打招呼 A/B · 已读简历 C · 已耗时 T/20.0m · 退出原因: 已达外发预留水位线，剩余额度留给收件与附件收割 · 可落盘并结束本轮向 @zp 汇报]`
2. **「先清回件再打招呼」顺序护栏（`tools.ts`）**：
   - 在 `recruit_channel_greet`（`execute: true`）、`recruit_channel_recommend`、`recruit_channel_search` 执行前检查 `roundProgressTracker.isInboxReconcileFresh(platform, accountId, sessionId, 20 * 60_000)`：
   - **定时 / 自动寻聘回合**（`ambient?.isAutomatedTurn === true || ticketOrigin?.isScheduleOriginated === true` 且未配置关闭 `enforceInboxFirstOnScheduledTurns: false`）：
     - 若本轮尚未执行收件对账（或已过 20 分钟），**0 网络返回可恢复软拦截**：
       ```json
       {
         "ok": false,
         "errorCode": "INBOX_RECONCILE_REQUIRED_FIRST",
         "errorMessage": "定时寻聘回合必须先完成收件与附件对账再进行新寻源或打招呼：请先调用一次 recruit_channel_inbox({ platform, mode: \"reconcile\" }) 清点待收附件与候选人回复。"
       }
       ```
     - 绝不触发风控锁、绝不写入 Incident Sentinel 故障单、专员收到后立即先执行 1 次 `recruit_channel_inbox` 即可解锁。
   - **交互式人工回合**（HR 临时直问搜索某人或单人补打招呼）：不拦截执行，仅在返回体注入 `inboxGuardWarning` 提醒顺手核查收件箱，**零摩擦且零破坏全部既有交互式单测**。
3. **外发预留水位线优雅闭环（`tools.ts`）**：
   - 当 `recruit_channel_search` / `recommend` / `greet` / `resume` 收到 `OUTBOUND_RESERVE_BUDGET_REACHED` 时，自动调用 `roundProgressTracker.recordEvent(..., { kind: 'outbound_reserve_reached' })`，在工具返回附带 `roundProgress`（`targetMet: true`, `exitReason: 'outbound_reserve_reached'`）与 `isBenignReservePause: true`，引导专员正常落盘汇报收尾，而收件/下载链路依然完全畅通。

---

### 4.8 预设模板、技能手册与既有 `schedule.json` 无损迁移契约

#### 4.8.1 预设与技能文档同步更新
| 文件 | 变更内容 |
| :--- | :--- |
| `presets/bots-team.json` | ① `commonRules` 第 2 条删除「查记录自动标已读」过时表述，改为「`history`/`attachments`/BOSS `accept-attachment` 永不提前清红点，仅核验下载无余项/终态显式结单才标已读」；<br/>② `commonRules` 第 7 条与 `@zp` 第 8 条写入四平台每轮固定 3 步顺序：`Step 1 recruit_channel_inbox(mode="reconcile")` → `Step 2 清空 pendingAttachments（含 otherJobPendingAttachments 与 BOSS accept_attachment）+ 处理候选人回复` → `Step 3 在外发预留水位线内推进寻源打招呼`；<br/>③ 更新 `@liepin`（L37）与 `@job51`（L57）说明：统一使用 `recruit_channel_inbox({ platform, mode: "reconcile" })` 作为每轮收件入口。 |
| `presets/skills/{zhilian,boss,liepin,51job}-cli-manual/SKILL.md` | 4 份手册统一修正「`history` 自动标已读」过时说明，补充 `recruit_channel_inbox({ platform, mode: "reconcile" })` 优先顺序、`otherJobPendingAttachments` 处置规范（下载入台 + 1 行提醒，不自动推知遇）及 `OUTBOUND_RESERVE_BUDGET_REACHED` 优雅收尾说明。 |
| `presets/skills/zp-dispatch-playbook/SKILL.md` | 同步 `@zp` 创建/更新定时寻聘任务的标准 3 步模板与收件清零汇报口径。 |

#### 4.8.2 非破坏性 `schedule.json` 迁移脚本契约
- **新脚本**：`scripts/migrate-recruiting-schedules.mjs`
- **实测目标结构**（`~/.dsh/storages/schedule.json`）：
  ```json
  {
    "unit": "...",
    "global": { ... },
    "tables": {
      "tasks": {
        "<taskId>": {
          "createdAt": "...",
          "updatedAt": "...",
          "status": "...",
          "target": { "kind": "...", "sessionId": "..." },
          "record": { "id": "...", "kind": "...", "title": "...", "prompt": "...", "scheduledAt": "..." },
          "involvedSessionIds": [...],
          "lastDelivery": { ... },
          "deliveryHistory": [...]
        }
      }
    }
  }
  ```
- **无损迁移硬铁律**：
  1. 默认 **Dry-Run** 只读打印 diff 预览，仅显式传 `--apply` 时才落盘；支持 `--schedule-file <path>` 参数供单测验证。
  2. 写入前自动生成 `0600` 带时间戳备份文件（`schedule.json.bak.<timestamp>`），采用 `tmp + fsync + rename` 原子写回。
  3. 仅识别招聘寻聘类定时任务（按 `record.title`/`record.prompt` 匹配四平台寻聘/巡检任务，自动跳过非招聘/销售提成/纯日报提醒任务）。
  4. **严格零破坏保留**：`taskId`、`record.id`、`record.kind`、`record.title`、`record.scheduledAt`、所有 cron/周期字段、`target`、`status`、`involvedSessionIds`、`lastDelivery`、`deliveryHistory`、账号绑定、以及所有自定义业务红线（含传感 Neo 岗位红线、过滤规则、汇报格式）**100% 字节级保留**。
  5. **幂等注入**：以固定版本标记 `<!-- RECRUIT_ROUND_SOP_V2:INBOX_FIRST -->` 在 `record.prompt` 头部前置精简 3 步强制顺序段（Step 1 `recruit_channel_inbox(mode="reconcile")` → Step 2 清待收附件/跨岗附件与候选人提问 → Step 3 受控寻源打招呼）；重复执行脚本自动检测标记跳过（0 diff）。

---

### 4.9 Track 2 存量测试影响与零回归说明（671+ Tests）

| 存量测试 / Eval 文件 | 影响分析 | 处理方式 |
| :--- | :--- | :--- |
| `packages/dsh-plugin-recruiting/tests/auto-mark-read.test.ts` | L71–132、L181–243、L245–300、L377–437 为旧 Item #290 语义（断言 `channelHistory` 触发 `autoMarkRead.attempted === true`）。 | **按 Item #404 需求显式更新为新契约**：断言 `channelHistory` 与 BOSS `accept-attachment` 永不触发 `autoMarkRead`（`attempted: false`），并保留/强化 `download` 闭环标已读、去重、非致命失败与 `projectRecruitingHistoryOutput` 透传测试。 |
| `packages/dsh-plugin-recruiting/eval/item-290-eval-suite.ts` | `E-290-02`（L192–250）断言 `request-attachment`/`send` 返回 `outbound_write_skipped`、`replayed` 返回 `replayed_or_duplicate`、`0 mark-read`。 | **100% 保持通过，零改动**（`channelSend` 在无前置来信缓存时继续返回 `outbound_write_skipped`）。 |
| `packages/dsh-plugin-recruiting/tests/item-306-compact-card-projector.test.ts` | L237–284 测试 `projectCompactInboxOutput` 附件优先排序与 `totalReturned===3`。 | **100% 保持通过，零改动**（`u_att_2` 仍排第 1，`u_unread_1` 第 2，`u_read_3` 第 3）。 |
| `packages/dsh-plugin-recruiting/tests/chat-attachment-tools.test.ts` | 断言 `projectRecruitingConversationsOutput`、`projectRecruitingHistoryOutput` 既有字段保留。 | **100% 保持通过，零改动**（纯增量兼容扩展）。 |
| `eval/multi-account-eval-suite.ts` / `@xs` 隔离单测 | 校验多账号隔离与 `@xs` `tools.deny` 59/59 完整性。 | **100% 保持通过，零改动**（工具数保持 59/59）。 |

---

## 5. Golden Eval Suite (`E-404-01..10`) 与验收覆盖矩阵

新增宿主机 Golden Eval 套件 `packages/dsh-plugin-recruiting/eval/item-404-eval-suite.ts` 并接入 `packages/dsh-plugin-recruiting/eval/run-eval.mjs`（全部纯离线零外网、确定性回放，总耗时 `< 2s`），同时在 `recruiting-skills` 配套补充对应零外网单测文件。

| Eval ID | 覆盖 AC | 测试场景（零外网确定性构造） | 精确通过断言 |
| :--- | :---: | :--- | :--- |
| **`E-404-01`** | AC-01 | **智联 100 旧人才发起 + 100 我发起（含 6 份 `type 177` 附件、3 条 JD 提问、1 条换微信）回放**：调用 `recruit_channel_inbox({ platform: 'zhilian', mode: 'reconcile' })` 与 `projectRecruitingInboxOutput` | ① 全部 6 份附件与高优回件 **100% 位于返回 `items` 顶部，0 条被截断**；<br/>② 单次闲时 HTTP 请求 `<= 2`（主扫描 1 次 + 每小时最多 1 次全量页1）；<br/>③ `byOriginCounts` 与 `omittedByOrigin` 精确无误，且 `dsh-plugin.ts:projectRecruitingInboxOutput` 未剥离 `lastMessage`/`otherJobPendingAttachments`/`ledgerBackstopCandidates`。 |
| **`E-404-02`** | AC-02 | **智联 `resumeNumber ↔ uid` 双向别名与全量缓存防误拦**：通过 `inbox`/`conversations`/`history` 发现加密 `resumeNumber`（与账本数字 `uid` 不同源，且包含被内联字节截断的后排条目），调用 `recruit_channel_attachments`（不传 `force: true`） | ① `evaluateAttachmentsPreGuard` 返回 `allowed: true`（**0 次 `NO_CONVERSATION_WITH_CANDIDATE` 误拦**）；<br/>② 重启模拟（重建 `InboxReconcileStore` 与 `inspectLocalCandidateLedger`）后仍能从持久化别名/SQLite `ledger_records` 零网络解析 `resumeNumber ↔ uid`。 |
| **`E-404-03`** | AC-03 | **BOSS 原生只读未读默认启用 + 优雅降级防饥饿 + 历史对象解析**：分别模拟 ① 仅配 `account.expectedUserId` 未配 `unreadQueryAccount`；② 原生未读抛出 WS 超时触发 `contact-origin-index` 降级（100 人才发起 + 20 我发起，含 `ts === 0` 且 `unreadCount === null`）；③ BOSS 对象型 `from`/`body.dialog` 待接受附件消息 | ① 场景 1 自动走 `native-message-read-sync` 并完整返回 `recruiterInitiated`；<br/>② 场景 2 优雅降级，先水合 `recruiterInitiated`（全部 20 人均被水合），`ts === 0` 不被永久跳过，返回 **`unreadTotal: null, unreadState: 'unverified_fallback', unknownUnreadSessions > 0`**（绝不谎报 `0`）；<br/>③ `projectRecruitingHistoryOutput` 完整提取 BOSS 文本、`from.uid` 与 `pendingResumeAccept: true`。 |
| **`E-404-04`** | AC-04 | **猎聘 & 51job 投影、SQLite 真实列名与游标去重**：构造真实 `RecruitingStore` SQLite（`candidate_sources(ref, uid, record)` + `actions(request_id, input, status, created_at)`）、猎聘嵌套 `conversationSummary` 与 51job 布尔 `unread: true` | ① 猎聘 `conversations` / `inbox(reconcile)` 完整透出 `unreadCount`/`latestMsgText`/`hasAttachmentCard`/`lastDirection`；<br/>② 51job 准确映射 `unread: true -> unreadCount: 1`，首轮后标记 `InboxReconcileStore.markHandled`，二轮不再重复拉取，每轮 `recommendedHistoryChecks.length <= 3`；<br/>③ 两平台 `readSqliteLedgerSync` 无异常加载全部 `greetedUids` 与 `aliasToUid`。 |
| **`E-404-05`** | AC-05 | **四平台 `autoMarkRead` 安全护栏 & 智联内联 `type 177` 保护**：调用 4 平台 `channelHistory`、BOSS `channelAcceptAttachment`、以及「有剩余未答复提问时的 `channelDownload`」vs「单附件干净闭环的 `channelDownload`」 | ① 4 平台 `channelHistory` 与 BOSS `accept-attachment` 均返回 `autoMarkRead.attempted === false`（0 次 `mark-read` CLI 调用）；<br/>② 有剩余待办项时 `download` 返回 `skippedReason: 'pending_items_remain_in_thread'`；<br/>③ 干净闭环 `download` 正常标已读；智联 `contact.mjs` 在 `beforeHistory` 含 `type 177` 时 `markReadSkipped === 'pending-candidate-attachment'`。 |
| **`E-404-06`** | AC-06 | **HR 手点清红点恢复 + 72h 账本兜底 + 跨岗附件零遗弃**：模拟候选人已发附件但平台 `unreadCount` 被 HR 点清为 `0`；模拟 21 位近 72h 已打招呼无原件人选；传入单岗 `targetJobIds` 但另一在招岗收到附件 | ① 本地游标仍检出未下载原件（`attachmentState: 'pending_download'`）；<br/>② 72h 账本兜底按 `lastCheckedAt ASC` 轮转输出 `K=3`（智联/BOSS）/`K=2`（猎聘/51job），且预算余量不足时自动降为 0；<br/>③ 非目标岗附件进入 `otherJobPendingAttachments[]`（`inTargetJobScope: false`），不自动推知遇。 |
| **`E-404-07`** | AC-06 | **引擎顺序护栏 + 外发预留软顶非风控闭环**：① 定时回合未先调 `inbox` 直接调 `greet`/`search`；② 智联 1h 达到 `130/150`（或 10m `32/40`）、猎聘达到 `68/80` 后调 `greet` vs `inbox`/`history`/`attachments`/`download` | ① 定时回合 0 网络返回 `INBOX_RECONCILE_REQUIRED_FIRST`，执行 1 次 `recruit_channel_inbox(mode="reconcile")` 后立即放行，交互式人工回合不硬拦；<br/>② 外发请求 0 网络返回 `OUTBOUND_RESERVE_BUDGET_REACHED`（`classifyPlatformSignal.category === 'protective_cooldown'`、`isBenignNonFaultError === true`、0 风控锁），而 `inbox`/`history`/`attachments`/`download`/`send` 全部正常放行。 |
| **`E-404-08`** | Multi-Account | **多账号硬隔离（Item #369 / #380 对齐）**：同平台双账号（`zhilian:default` 与 `zhilian:slot-2`；`boss:default` 与 `boss:slot-2`）出现相同候选人 `uid` 与加密 `resumeNumber` | ① `InboxReconcileStore` 状态、别名、`lastAllTabSweepAtMs`、`RoundProgressTracker` 顺序门禁、与 `recentInboxActivityBySlot` 100% 按 `(platform, accountId)` 隔离，账号 A 已处理/已对账绝不影响账号 B；<br/>② 专属 Bot 跨号调用仍触发既有 `BOT_ACCOUNT_SCOPE_VIOLATION`。 |
| **`E-404-09`** | Security | **`InboxReconcileStore` 0600 权限、防符号链接、零 PII 与有界淘汰**：向 `inbox-reconcile-state.json` 路径预置 symlink；写入含姓名/手机号的候选人对象；灌入 1,500 条记录 | ① 存在 symlink 时严格拒读拒写（`INBOX_RECONCILE_STORE_UNSAFE_PATH`），目标外部文件 0 改动；<br/>② 正常落盘权限 `mode & 0o077 === 0`（`0600`），原始 JSON 文本正则扫描 **0 姓名/0 手机号/0 聊天原文**；<br/>③ 自动裁剪至 `<= 1,000` 条/账号，优先保留 `pending_*`。 |
| **`E-404-10`** | AC-07 & Invariants | **工具计数 `@xs` 59/59 零漂移 + `schedule.json` 无损迁移幂等性**：校验插件注册工具全集、`presets/bots-team.json` 与 `migrate-recruiting-schedules.mjs` 对合成 `schedule.json`（含传感红线与非招聘任务）执行 2 次 `--apply` | ① 注册原生工具总数严格等于 `59`、`@xs` `tools.deny` 覆盖 `59/59`、`guard-policy.ts` 0 改动；<br/>② `schedule.json` 迁移保留全部 `id`/`scheduledAt`/`target`/`status`/`deliveryHistory` 与传感红线，非招聘任务 0 改动，第 2 次执行幂等 0 diff 且生成 `0600` 备份。 |

---

## 6. Milestone Breakdown & Verification Plan

### M1：Track 1（`recruiting-skills`）实现与全量单测
1. 修改 `packages/recruiting-core/communication-inbox.mjs` 与 `safety-budget.mjs`；
2. 修改 `packages/zhilian/scripts/communication-inbox.mjs`、`cli/dispatch.mjs`、`cli/errors.mjs`、`scripts/zhilian.mjs`、`scripts/contact.mjs`；
3. 修改 `packages/boss/scripts/workspace-unread.mjs`、`scripts/communication-inbox.mjs`、`cli/platform.mjs`；
4. 修改 `packages/liepin/scripts/operations.mjs`、`cli/envelope.mjs`（`packages/51job` 保持 **0 bytes** 变更）；
5. 新增 Track 1 零外网回归测试（覆盖 `OUTBOUND_RESERVE_BUDGET_REACHED`、智联富字段/分页无毒化水位线/`type 177` 护栏、BOSS 原生默认启用/优雅降级/`50+30` 公平水合/`ts===0` 修复）；
6. **门禁**：运行 `recruiting-skills` 全量单测（**1477+ 存量 + 新增全绿，0 回归**）。

### M2：Track 2（`ciqtek-zhiyu-dsh`）实现、Vendor 同步与全量编译测试
1. 新增 `inbox-reconcile-store.ts` 与 `inbox-reconciler.ts`；
2. 改造 `compact-card-projector.ts`、`dsh-plugin.ts`、`tools.ts`、`node-cli-runner.ts`、`incident-reporter.ts`、`round-progress-tracker.ts`；
3. 更新 `presets/bots-team.json`、4 份 `presets/skills/*-cli-manual/SKILL.md`、`presets/skills/zp-dispatch-playbook/SKILL.md`，新增 `scripts/migrate-recruiting-schedules.mjs`；
4. **Vendor 内嵌包同步**：执行 `node scripts/bundle-recruiting-cli.mjs --source <recruiting-skills-dir>` 同步更新 `packages/dsh-plugin-recruiting/vendor/recruiting-skills` 并通过 4 平台 `--help` 冒烟；
5. 更新 `tests/auto-mark-read.test.ts` 至 Item #404 安全语义，补充 Track 2 单元测试；
6. **门禁**：
   - `git diff --stat` 验证零改动边界（`patches/`、`services/relay-gateway/`、`apps/mobile/`、`package.json`、`guard-policy.ts` 均 0 bytes）；
   - `npm run build` + `npx eslint --max-warnings 0` 0 告警；
   - `vitest` 全量单测（**671+ 存量 + 新增全绿**）。

### M3：Golden Eval + 本地 Mac 真机只读冒烟
1. 实现 `packages/dsh-plugin-recruiting/eval/item-404-eval-suite.ts`（`E-404-01..10`）并接入 `eval/run-eval.mjs`；
2. 执行 `node packages/dsh-plugin-recruiting/eval/run-eval.mjs`，确认 **历史全部套件 + `E-404-01..10` 100% PASS**；
3. **本地 Owner Mac 真机只读冒烟**（严格 0 外发写请求、0 改线上账号状态）：
   - 智联账号执行 1 次只读 `recruit_channel_inbox({ platform: 'zhilian', mode: 'reconcile' })`：核验仅 1–2 次 HTTP、我发起候选人及历史附件精准置顶、无 `NO_CONVERSATION_WITH_CANDIDATE`、无风控锁；
   - BOSS 账号执行 1 次只读 `recruit_channel_inbox({ platform: 'boss', mode: 'reconcile' })`：核验原生只读回放（或 `50+30` 优雅降级）、捞出 12-17~18 潜在漏看回件、绝不谎报 `unreadTotal: 0`、0 已读回执写请求；
   - 对 `~/.dsh/storages/schedule.json` 执行 `node scripts/migrate-recruiting-schedules.mjs` Dry-Run 核对 diff，确认零破坏。

### Gate 3：灰度发布与观察
1. 提交 Owner 审阅 M1–M3 评测与真机只读冒烟证据；
2. Gate 3 批准后：先在本地 Owner Mac 执行 `setup-recruiting-bots.mjs` + `migrate-recruiting-schedules.mjs --apply` 并观察 2–3 轮定时任务（核验 `[本轮进度: 收件已清(...)]` 与附件自动归档闭环）；
3. 确认稳定后，再同步部署至传感 Neo 及其他 HR 机器（严格保留各机既有账号、定时任务排期与传感业务红线）。
