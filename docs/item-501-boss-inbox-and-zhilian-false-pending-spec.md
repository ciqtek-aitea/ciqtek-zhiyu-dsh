# Item #501 — BOSS 收件降级失明 / 候选人主动会话全丢 / 智联系统卡片假待下载 & 多号下载路径双仓根因审计与最小修复方案（Gate 1 + Gate 2 合稿）

> **文档状态**：Stage 1（PRD + 双仓只读根因审计）+ Stage 2（最小修复技术方案 + Golden Eval 验证矩阵）合稿，待 Owner 评审签核后进入 Stage 3 实施。  
> **审计基线（100% 只读）**：
> - Track 1 `recruiting-skills`：`main @ fdc42a03141b`（重点 `packages/boss/`、`packages/zhilian/`、`packages/recruiting-core/`）
> - Track 2 `ciqtek-zhiyu-dsh`：`zhupeng0812-pixel/tilefish @ 3489b1b368c3`（重点 `packages/dsh-plugin-recruiting/src/host/`、`presets/skills/`、`tests/`、`eval/`）
> - **本阶段零代码变更**：仅新增本文档，业务源码、测试文件、线上定时任务、远端主机与 `recruiting-skills` 仓库均为 `0 bytes` 触碰。

---

## 0. 严格边界与红线（Gate 2 & Stage 3 强守卫）

1. **老板本机 BOSS 30 分钟定时频次绝不改动**：`schedule-e5bb2fdd-50e8-4d22-8867-6d754a47aeae` 保持 30 分钟频次运行，**严禁关闭、暂停或降频**，仅通过修复底层根因缺陷恢复真实收件与附件收割。
2. **工具总数与提成域隔离严格守恒**：
   - 原生顶层工具数严格维持 **`59/59`**（`0` 新增顶层工具）；
   - `@xs`（销售提成专员）`tools.deny` 严格维持 **`59/59`**。
3. **严格 `0 bytes` 零触碰红线路径（实施后必须逐项校验 `git diff --stat` 为空）**：
   - Track 1（`recruiting-skills`）：`packages/liepin/`、`packages/51job/`
   - Track 2（`ciqtek-zhiyu-dsh`）：
     - `presets/skills/liepin-cli-manual/`、`presets/skills/51job-cli-manual/`、`presets/skills/beisen-flow-manual/`
     - `packages/dsh-plugin-recruiting/src/host/guard-policy.ts`
     - `packages/dsh-plugin-recruiting/src/host/services/commission-isolation.ts`
     - `presets/commission-bot.json`、`presets/sales-commission/`
     - `apps/mobile/`、`patches/`、`services/relay-gateway/`
     - `package.json`、`package-lock.json`、`packages/dsh-plugin-recruiting/package.json`、`packages/dsh-plugin-recruiting/package-lock.json`
4. **安全与风控底线**：
   - 严禁为解决 BOSS 翻页截断而发起数十页高频请求触发平台风控（BOSS 严格遵守 `8~15s` 单账号串行拟人节拍，翻页必须有硬上限与低请求数设计）；
   - 所有新增持久化字段（watermark / `InboxReconcileStore`）严格 **Zero-PII**、`0600` 原子写入、防符号链接；
   - 仓库内零个人主目录路径、零密钥、零真实候选人 PII、零 Tailscale IP（`bash scripts/security-audit.sh` 必须 `0 findings`）。

---

## 1. 业务背景、多机现场实证与精准代码根因定位

### 1.1 多机真实运行实证汇总（2026-12-18 ~ 12-20）

| 缺陷域 | 老板本机实证 | 陈锦 Neo（`172.16.198.214`）实证 | 宗莹 / 供应链实证 | 业务后果 |
| :--- | :--- | :--- | :--- | :--- |
| **问题 1：BOSS 原生未读回放全线回退盲态** | 2,017 联系人，3 天打招呼 `393` 次，12/19–12/20 连续 `28/28` 轮 `exitCode=2`、`unreadState="unverified_fallback"`、`unknownUnreadSessions=80`、`nativeUnreadFallbackReason="BOSS unread history exceeded maxPages=5"`；实际 watermark 与 `boss-ledger.sqlite` 存在 `58` 个 `candidateInitiated`、`12` 个 `accept_offer_then_collect`、`515` 个 `read_changed_or_uncovered_history`，但连续 2 天收得 **`0` 份原始附件**（`history`/`accept_attachment`/`download` 均 `0` 次）。 | **仅 152 水位联系人 / 451 台账联系人（非 2,000+ 大账号）**，12/18 与 12/20 同样高频触发 `unreadState="unverified_fallback"`、`unknownUnreadSessions=80`！ | 凡启用 `live-platform-jobs` 且 `roles: []` 或历史帧超 5 页的 BOSS 账号均受影响。 | BOSS 收件箱完全退化为无 `unreadCount`、无 `lastMessage`、无 `lastSenderType` 的盲态。 |
| **问题 2：DSH 降级投影丢弃 100% 候选人主动会话 + 横幅误报「收件已清」** | `byOriginCounts: { recruiterInitiated: 50, candidateInitiated: 30 }`，`inlineTruncatedCount: 67`，仅内联 13 条全为 `recruiterInitiated`，**`omittedByOrigin.candidateInitiated = 30`（`30/30 = 100%` 丢弃）**；`roundProgress.progressBanner` 报 **`收件已清(待收附件 0 / 待复 0)`**。 | 同样将 **`35/35`（100%）`candidateInitiated` 全部截断丢弃**（`omittedByOrigin: { recruiterInitiated: 38, candidateInitiated: 35 }`），并出现数十次 **`收件已清(待收附件 0 / 待复 0)`** 假绿灯（12/18 19:29 18次、19:49 16次、12/20 09:27 4次）。 | 全车队 BOSS 降级态下必现。 | `@boss` 看到假绿灯与全空候选人主动会话后直接跳过 `history` 排查，连续多轮盲目继续打招呼。 |
| **问题 3：智联「当前沟通职位」系统卡片假 `pending_download` 且永不自愈** | 本机 **`53` 个**智联会话（其中 CNC 四岗 `30` 个）陷入假 `pending_download`；`@zhilian` 每轮反复调 `history` 更新 `lastCheckedAtMs`，但 `pending_download` 始终无法自愈归零。 | 卡 **`12` 条**假 `pending_download`（其中 `3` 条已调 `history` 复查仍维持 `pending_download`）。 | 宗莹机（`172.16.197.111`）卡 **`28` 条**（12/18 单场会话即出现 `22` 次「当前沟通职位」卡片）。 | 虚假待下载积压污染 `crossJobBacklogNotice` 与 `local_ledger_summary`，并持续消耗每轮智联 `history` 请求预算。 |
| **问题 4（顺查项）：BOSS 多号 `slot-2` 下载 `outputFile` 路径落错根工作区** | — | — | 12/18 供应链 `boss:slot-2` 下载临时文件落到根 `招聘档案/boss/附件简历/_dsh/` 而非 `accounts/boss/slot-2/招聘档案/boss/...`，引发 `LEDGER_REPLAY_REQUIRED` 阻塞 **8 小时**。 | 触发 SQLite 主账本暂停写锁，副号所有写操作与 `ledger replay` 死锁。 |

---

### 1.2 问题 1 精准根因链条：BOSS 触发 `unverified_fallback` 的【全部 5 条】代码分支 + 原因吞没路径

> **关键发现（回应陈锦机仅 152 联系人同样复现之谜）**：BOSS 退化为 `unverified_fallback`（`unknownUnreadSessions=80`）**绝不仅仅**由 `maxPages=5` 导致！逐行审计 `recruiting-skills/packages/boss/` 与 `ciqtek-zhiyu-dsh` 后，共定位到 **5 条独立触发回退的根因分支** 以及 **1 条导致 `nativeUnreadFallbackReason` 静默丢失/被掩埋的可观测性缺陷**：

| 分支编号 | 精确文件与行号 | 当前逻辑摘要 | 触发场景与为什么 152 人小号也会中招 |
| :--- | :--- | :--- | :--- |
| **Branch 1A（硬截断丢弃全批）** | `recruiting-skills/packages/boss/protocol/scripts/boss/api/unread.mjs:310-316, 387-410`<br>`recruiting-skills/packages/boss/scripts/communication-inbox.mjs:127-131, 150-162` | `unread.mjs:315` 发 MQTT Presence 固定传 **`lastMessageId: 0`**，要求服务端从保留窗口最早期重放**全部事件帧**（含已读消息、双方文本、已读回执、系统消息，并非仅未读会话）；`communication-inbox.mjs:128` 写死 `maxPages: 5`；`unread.mjs:409` 一旦第 5 页仍 `hasMore === true`，直接 **`throw new Error(\`BOSS unread history exceeded maxPages=${maxPages}\`)`**，将前 5 页已拉到的真实未读帧整批抛弃；`communication-inbox.mjs:159` 清空 `rows = []` 跌入 `contact-origin-index`。 | 2,017 联系人（老板机）必超 5 页；**即使是 152~451 联系人的活跃号（陈锦机）**，因 `/wapi/zpmsg/history/pull` 按历史消息+已读回执**事件帧**分页而非按联系人数分页，多轮沟通后极易超 5 页。 |
| **Branch 1B（`live-platform-jobs` + 空 `roles` 100% 必抛）** | `ciqtek-zhiyu-dsh/packages/dsh-plugin-recruiting/src/host/services/channel-coordinator.ts:3296-3297`<br>`ciqtek-zhiyu-dsh/packages/dsh-plugin-recruiting/src/host/services/inbox-reconciler.ts:837-844`<br>`recruiting-skills/packages/boss/scripts/communication-inbox.mjs:128`<br>`recruiting-skills/packages/boss/scripts/workspace-unread.mjs:38-49, 70-79` | DSH 统一将 BOSS 工作区初始化为 `policy.jobScopeMode = "live-platform-jobs"` 且 `roles: []`（`channel-coordinator.ts:3297`）。`inbox-reconciler.ts:838` 在 `reconcile` 模式刻意省略 `jobId` 以免漏跨岗回复，`communication-inbox.mjs:128` 于是传入 `jobIds: []`。但在 `workspace-unread.mjs:46-48`：<br>`const useDynamicJobIds = isLivePlatformJobs && allowedJobs.length === 0 && jobIds.length > 0;`<br>`if (!useDynamicJobIds && (!allowedJobs.length \|\| jobIds.some(...))) throw Error('UNREAD_JOB_SCOPE_MISMATCH');`<br>当 `roles: []` 且 `jobIds: []` 时，`useDynamicJobIds` 为 `false`，`!allowedJobs.length` 为 `true`，**100% 确定性抛出 `UNREAD_JOB_SCOPE_MISMATCH`**！此外即使 `roles` 非空，一旦传入未写入旧 `roles` 的新线上岗 `jobId` 同样抛错；不传 `jobId` 时 `line 70` 也仅遍历静态 `allowedJobs` 漏掉所有新线上岗。 | **陈锦 Neo 等全部采用 Item #419 `live-platform-jobs`（`roles: []`）的新/标准工作区，哪怕只有 1 个联系人，每次 `reconcile` 都 100% 触发回退！** |
| **Branch 1C（`canTryNative === false` 静默跳过且无回退原因）** | `recruiting-skills/packages/boss/scripts/communication-inbox.mjs:116-123`<br>`recruiting-skills/packages/boss/scripts/bridge.mjs:25-27, 132-134, 371-374`<br>`recruiting-skills/packages/boss/scripts/workspace.mjs:18-69, 160-163`<br>`ciqtek-zhiyu-dsh/packages/dsh-plugin-recruiting/src/host/services/channel-coordinator.ts:3254-3268, 3333-3347` | `canTryNative` 要求 4 个前提同时为真：`inboxNativeEnabled(config)` ∧ `ctx.workspace?.ready` ∧ `ctx.bridge?.chat?.bundledInboxSource` ∧ `typeof fetchBossUnreadSnapshot === 'function'`。只要任一为假：<br>① `channel-coordinator.ts` 仅在 `!runtime.sourceRoot` 时写一次绝对路径，后续热挂/切换 `vendor/` 或 `cli-runtime/` 后路径漂移，导致 `bridge.mjs:132-133` 的 `realpath(root) === realpath(runtimeRoot/protocol)` 为 `false` → `bundledInboxSource = false`、`unread = null`；<br>② `workspace.mjs` 任一检查项未就绪（如 `routingFile` 缺失、`workspace-data-root-mismatch` 等）→ `ctx.workspace.ready = false`；<br>③ `policy.unreadQueryEnabled === false` 或 `unreadQueryAccount` 不匹配。<br>**关键盲区**：当 `canTryNative === false` 时直接跳过 `try/catch`，**`nativeUnreadFallbackReason` 维持 `null`**，CLI 与 DSH 完全不透出任何降级原因！ | 任何经过版本升级、切换 CLI 路径或工作区字段不完整的机器，静默退化且日志里看不到 `nativeUnreadFallbackReason`。 |
| **Branch 1D（单点脆断：单 WS 主机 + 单人跨岗/双标签炸毁整批）** | `recruiting-skills/packages/boss/scripts/workspace-unread.mjs:59, 70-89`<br>`recruiting-skills/packages/boss/scripts/communication-inbox.mjs:135-148` | ① `workspace-unread.mjs:59` 写死 `wsPool: session.wsPool.slice(0, 1)`，仅试 1 台 WS 节点，丢弃备选节点 `ws2`/`ws`；<br>② `workspace-unread.mjs:88` 只要**任意 1 名**未读候选人同时出现在 2 个岗位索引下（`jobsByPeer.get(key) === null`），立刻 `throw Error('BOSS_UNREAD_JOB_AMBIGUOUS')` 炸毁整批；<br>③ `communication-inbox.mjs:140, 145` 只要**任意 1 名**未读候选人同时出现在 `labelId=8` 与 `labelId=9`（`ambiguous`）或不在两标签中（`undefined`），立刻 `throw Error('INBOX_ORIGIN_UNVERIFIED')`，被 `line 150` 捕获后清空整批 `rows = []` 回退盲态！ | 多岗位账号极易出现同一候选人关联两个职位或双标签，单人异常拖垮全账号。 |
| **Branch 1E（回退层死水位线 + 恒定 `unknownUnreadSessions=80` 盲态）** | `recruiting-skills/packages/boss/scripts/communication-inbox.mjs:9-11, 62, 174-279`<br>`recruiting-skills/packages/recruiting-core/communication-inbox.mjs:47-68`<br>`recruiting-skills/packages/boss/cli/platform.mjs:363-373`<br>`recruiting-skills/packages/boss/cli/output.mjs:7` | 回退至 `contact-origin-index` 后，默认配额为 `50 recruiterInitiated + 30 candidateInitiated = 80`（`lines 9-11`）。因 BOSS `getBossFriendListV2.json` **不返回 `unreadCount`**，每行 `row.unreadCount` 恒为 `null`（`line 62`），写入 watermark 时 `nextContacts[id].unreadCount` 也恒为 `null`（`line 273`）。**死水位线 Bug**：`line 203` 判定未变动条件写死 **`prev.unreadCount === 0`**——因 `null === 0` 永远为 `false`，watermark **永远跳过 0 个联系人**！每 30 分钟重复水合前 50+30 = 80 人，恒定产出 `unknownUnreadSessions: 80`、`complete: false`、`unreadSessions: null`、`status: "partial"`（`exitCode: 2`），且不计算 `tsChanged`、不保留已有 `lastMessage`/`lastSenderType`。 | 解释了为什么老板机（2,017 人）与陈锦机（152 人）回退后都**精确固定出现 `unknownUnreadSessions: 80`** 且每轮盲扫同一批 80 人。 |

**DSH 是否吞掉 `nativeUnreadFallbackReason` 核查结论**：
- **链路透传核查**：当 `canTryNative === true` 且内部抛错时，`nativeUnreadFallbackReason` 实际已沿 `communication-inbox.mjs:299` → `recruiting-core/communication-inbox.mjs:67, 115` → `node-cli-runner.ts:9739-9759` → `compact-card-projector.ts:1808-1810` → `dsh-plugin.ts:1579` 保留在 JSON 字段中；**但存在 3 处实质吞没/掩埋**：
  1. **源头静默吞没**：当 `canTryNative === false`（Branch 1C）时，`communication-inbox.mjs:116` 保持 `null`，JSON 中完全没有该字段；
  2. **进度横幅完全无视**：`tools.ts:4722-4731` 与 `round-progress-tracker.ts:172-180` 丢弃了 `unreadState` / `unknownUnreadSessions` / `nativeUnreadFallbackReason`，反手打印「收件已清」假绿灯；
  3. **顶部横幅未置顶**：`dsh-plugin.ts:4195-4220`（`renderChannelInboxCompact`）只把多号提示与 `crossJobBacklogNotice` 置顶为可见横幅，未将 `unreadWarningZh` + `nativeUnreadFallbackReason` 置顶提示模型。

---

### 1.3 问题 2 精准根因链条：降级投影丢弃 100% `candidateInitiated` + 进度横幅假绿灯

| 缺陷点 | 精确文件与行号 | 当前逻辑摘要与精准因果 |
| :--- | :--- | :--- |
| **2A：Phase 3 预算分配彻底饿死 `candidateInitiated`** | `ciqtek-zhiyu-dsh/packages/dsh-plugin-recruiting/src/host/services/compact-card-projector.ts:231, 1680-1694, 1705-1760` | ① `DEFAULT_MAX_INLINE_BYTES = 7_500`（`line 231`），`totalBudget = max(2400, 7500 - 1200) = 6_300` 字节（约容纳 **13 条**紧凑项）；<br>② 排序（`lines 1680-1694`）：Tier 3 给 `origin === 'recruiterInitiated' && lastSenderType !== 'STAFF'` 加权，BOSS 降级态下全部 50 条 `recruiterInitiated` 均满足该条件，全排在 30 条 `candidateInitiated` 前面；<br>③ 预算分配（`lines 1739-1759`）：Phase 1 放 `pendingItems`（降级态 0 条）；Phase 2 给 `recruiterItems` 保底 `50%` 预算（~6–7 条），把其余 ~43 条存入 `deferredRecruiter`；**Phase 3（`line 1756`）直接遍历 `[...deferredRecruiter, ...otherItems]`**——把剩余 43 条 `recruiterInitiated` 全排在 `otherItems`（全部 `candidateInitiated`）之前，导致后 50% 预算又被 `deferredRecruiter` 全部吃光！结果 `inlineItems` 13/13 全为 `recruiterInitiated`，**`candidateInitiated` 丢弃率 `30/30 = 100%`（老板机）与 `35/35 = 100%`（陈锦机）**。 |
| **2B：`roundProgress.progressBanner` 误报「收件已清」假绿灯** | `ciqtek-zhiyu-dsh/packages/dsh-plugin-recruiting/src/host/tools.ts:4722-4731`<br>`ciqtek-zhiyu-dsh/packages/dsh-plugin-recruiting/src/host/services/round-progress-tracker.ts:136, 169-180, 342-346` | `tools.ts:4722-4731` 调用 `roundProgressTracker.recordEvent(..., { kind: 'inbox_reconciled', pendingAttachments, pendingReplies })` 时，在 BOSS 盲态下 `pendingAttachments = 0`、`pendingReplies = 0`，且完全未传入 `unreadState` / `unknownUnreadSessions` / `backstopCount`；`round-progress-tracker.ts:172-179` 只要 `inboxReconciledAtMs !== null` 就固定输出：<br>`"[本轮进度: 收件已清(待收附件 0 / 待复 0) · 已打招呼 0/10 · 已读简历 0 · 已耗时 0.0/20.0m · 目标未达标，请继续翻页/换词/串行切岗，勿提前结束]"`<br>直接误导 `@boss` 相信收件已清零，跳过 `history` 检查直奔打招呼。 |
| **2C：BOSS 降级态缺失 `recommendedHistoryChecks` 与防死循环冷却追踪** | `ciqtek-zhiyu-dsh/packages/dsh-plugin-recruiting/src/host/services/inbox-reconciler.ts:1087-1125`<br>`ciqtek-zhiyu-dsh/packages/dsh-plugin-recruiting/src/host/services/inbox-reconcile-store.ts:25-45, 894-998` | 当前仅 `platform === '51job'` 在 `inbox-reconciler.ts:1089` 生成有界 `recommendedHistoryChecks`；BOSS 降级态下既无推荐核查清单，也未在 `InboxThreadReconcileRecord` 中记录「上次 `history` 核查时的消息时间戳（`lastCheckedMsgTimeMs`）」，若仅靠横幅催查而不加冷却，后续每 30 分钟轮次会对同一批时间戳未前进的会话死循环重复查 `history`。 |

---

### 1.4 问题 3 精准根因链条：智联「当前沟通职位」系统卡片假 `pending_download` 且永不自愈

经双仓逐行溯源，发现该问题由 **Track 1（`packages/zhilian`）的 3 处解析缺陷** 与 **Track 2（DSH Host）的 4 处耦合缺陷** 叠加造成：

| 缺陷编号 | 精确文件与行号 | 当前逻辑摘要与精准因果 |
| :--- | :--- | :--- |
| **3A：`parseZhilianLastSentence` 判定顺序倒置 + 未按发送方门禁 `hasAttachmentCard`** | `recruiting-skills/packages/zhilian/scripts/communication-inbox.mjs:39-74` | ① `lines 55-64`：`if (rawSenderType...) ... else if (rawSenderId !== null) { ... else lastSenderType = 'CANDIDATE'; } else if ([100, 169, 343].includes(Number(parsed.type))) { lastSenderType = 'SYSTEM'; }`。**顺序错误**：系统卡片（如 `type: 169`「当前沟通」）的 `senderId` 是候选人数字 UID（非空！），因此先命中 `rawSenderId !== null` 被判为 **`CANDIDATE`**，后面的 `[100, 169, 343]` 分支根本不可达！且未识别 `type === "custom"` + `content.title === "当前沟通"` / `fallbackText.receiverText.startsWith("当前沟通职位：")` 结构；<br>② `line 66`：`hasAttachmentCard = Number(parsed.type) === 177 \|\| /附件简历/.test(text)` 未排除 `STAFF` / `SYSTEM`（如 HR 原生 `type: 11` 索件卡「已向对方要附件简历」）。 |
| **3B：`recruit-zhilian conversations` 包装器丢弃 `lastSenderType` 且乱标 `hasAttachmentCard`** | `recruiting-skills/packages/zhilian/cli/dispatch.mjs:939-968`<br>（被 `inbox-reconciler.ts:795, 816` 在 `reconcile` 模式直接调用！） | `dispatch.mjs:945-967` 未复用 `parseZhilianLastSentence`，只提取 `lastSenderId`（数字 UID）而**不输出 `lastSenderType` 与消息 `type`**，且 `line 950` 无视发送方直接 `hasAttachmentCard = Number(parsedLast?.type) === 177 \|\| /附件简历/.test(lastText)`，也不识别系统 `custom` 卡片。 |
| **3C：`incremental-communication.mjs` 同样未过滤系统卡** | `recruiting-skills/packages/zhilian/scripts/incremental-communication.mjs:74-89` | `line 75` 仅按 `String(m.from) === String(candidateId)` 筛选，未像 `packages/zhilian/scripts/contact.mjs:116`（`![169, 343, 177].includes(payload.type)`）和 `upstream-source/.../adapter.mjs.txt:152`（`if (code === 169) return null`）那样剔除 `169`/`100`/`343`/「当前沟通」系统分隔符。 |
| **3D（DSH 致命错位）：用槽位 ID `"default"` 与智联数字 `staffUid` 判等，导致 HR/系统消息全变 `CANDIDATE`！** | `ciqtek-zhiyu-dsh/packages/dsh-plugin-recruiting/src/host/tools.ts:4659, 4910-4914`<br>`ciqtek-zhiyu-dsh/packages/dsh-plugin-recruiting/src/host/services/inbox-reconciler.ts:299-301, 968, 1067`<br>`ciqtek-zhiyu-dsh/packages/dsh-plugin-recruiting/src/host/services/compact-card-projector.ts:1358-1360, 1543-1545` | `tools.ts:4659`（inbox）与 `tools.ts:4913`（history）传入的 `accountId` / `ownAccountId` 都是 **DSH 槽位 ID（`"default"` / `"slot-2"`）**，而非智联真实数字员工 ID（CLI 返回载荷的 `identity.userId`，如 `"68234512"`）！导致：<br>① `compact-card-projector.ts:1544` 的 `lastSenderId === accountId`（`"<staffUid>" === "default"`）**恒为 `false`**，所有 `conversationSummaries` 项（含 HR 索件卡 `hasAttachmentCard: true` 与系统卡）全被判成 `lastSenderType: "CANDIDATE"`，进而触发 `hasExplicitAttachmentCard = true`（`line 1559`），写入 `InboxReconcileStore` 标成 `attachmentState: "pending_download", attachmentEvidence: "card"`（`inbox-reconcile-store.ts:799-802`）！<br>② `inbox-reconciler.ts:299-301`（`analyzeHistoryMessagesForReconcile`）中 `fromUid === "default"` 同样**恒为 `false`**，HR 在 `history` 中发出的问候/提问也被当成候选人消息（`isStaff = false`）误标 `needs_reply` / `needs_hr_decision`！ |
| **3E（DSH 误匹配）：缺系统卡片识别 + 自由文本正则误含裸字面 `177`** | `ciqtek-zhiyu-dsh/packages/dsh-plugin-recruiting/src/host/services/compact-card-projector.ts:1300, 1346-1372, 1547-1573`<br>`ciqtek-zhiyu-dsh/packages/dsh-plugin-recruiting/src/host/services/inbox-reconciler.ts:318-360` | ① `compact-card-projector.ts:1300` 的 `CANDIDATE_ATTACHMENT_TEXT_HINT_RE = /附件\|简历\|pdf\|docx\|177\|resume/i` 将裸数字 **`177`** 与 **`resume`** 当成自由文本子串匹配——只要自定义卡片内容/JSON 文本或 `jobNumber` 出现 `177` 或 `resume` 即误置 `hasAttachmentHint: true`；<br>② `parseZhilianLastSentencePreview` 与 `analyzeHistoryMessagesForReconcile` 均未将 `type === "custom"` 且 `content.title === "当前沟通"` / `fallbackText.receiverText.startsWith("当前沟通职位：")` / `type ∈ {100, 169, 343}` 归为 `SYSTEM`。 |
| **3F（永不自愈死锁）：旧 `card` 脏标绕过自愈 + 下一轮 `inbox` 立刻复毒！** | `ciqtek-zhiyu-dsh/packages/dsh-plugin-recruiting/src/host/services/inbox-reconcile-store.ts:795-831, 933-963`<br>`ciqtek-zhiyu-dsh/packages/dsh-plugin-recruiting/src/host/services/compact-card-projector.ts:1586-1605` | ① Item #430 引入的 `shouldHealLegacyStaffPending`（`inbox-reconcile-store.ts:818-826`）**仅对 `lastSenderType === 'STAFF'` 且非 `'card'` 生效**，既不自愈 `SYSTEM` 卡片，也无法清理被 Bug 3B+3D 错标为 `attachmentEvidence: 'card'` 的历史脏记录；<br>② 即使单次 `recruit_channel_history` 触发 `recordHistoryInspection`（`inbox-reconcile-store.ts:943-947`）把 `pending_download` 暂时清成 `none`，**`recordObservedThreads`（`lines 795-816`）没有任何单调防复毒守卫**：下一轮 `recruit_channel_inbox` 读到同一条时间戳未变的旧会话，再次因 Bug 3B+3D+3E 判为 `CANDIDATE + hasAttachmentHint/hasExplicitAttachmentCard`，**当场把 `attachmentState` 重新覆盖回 `pending_download`**！因此老板机 53 条、陈锦机 12 条（含 3 条已复查）、宗莹机 28 条永远清不掉。 |

---

### 1.5 问题 4 精准根因定位（顺查项）：BOSS 多账号 `slot-2` `download` `outputFile` 路径解析

- **实证结论**：**确有高危 Bug，当前 `main`（`3489b1b368c3`）仍 100% 存在！**
- **精确代码位置与 8 小时阻塞全链条**：
  1. `ciqtek-zhiyu-dsh/packages/dsh-plugin-recruiting/src/host/tools.ts:5024-5038`（`channelDownloadTool`）：在 `runForResolvedAccount(...)`（已将 `slotContext` 切换为 `boss:slot-2`，其 `workspaceDir = <hrWorkspace>/accounts/boss/slot-2`）内调用 `cliRunner.channelDownload(input.platform, { input, candidateRef, uid, out, execute, skipAutoMarkRead: true })`，**未透传 `workspaceDir`**；
  2. `ciqtek-zhiyu-dsh/packages/dsh-plugin-recruiting/src/host/services/node-cli-runner.ts:10156-10158`（`channelDownload`）：
     ```ts
     const targetWs = params.workspaceDir
       ? path.resolve(expandHomeDir(params.workspaceDir))
       : this.hrWorkspace
     ```
     **未调用同类已有的 `this.resolveEffectiveWorkspaceDir(platform, params.workspaceDir)`**（定义于同文件 **`lines 4110-4122`**）！导致未显式传 `params.out` 时：
     - **BOSS（`line 10178`）**：`downloadOut` 落在根工作区 `<hrWorkspace>/招聘档案/boss/附件简历/_dsh/original__<uid>__<uuid>.bin`，而非 `<hrWorkspace>/accounts/boss/slot-2/招聘档案/boss/附件简历/_dsh/...`；
     - **智联（`line 10256`）**：存在**完全相同的副号路径偏差**（落在根 `<hrWorkspace>/招聘档案/zhilian/附件简历/_dsh/`，影响供应链 `zhilian:slot-2`）；
  3. 随后 `node-cli-runner.ts:10195` 调用 `this.runChannelCommand('boss', ['download', ..., '--download-out', downloadOut], { workspaceDir: params.workspaceDir })`；而 `runChannelCommand` 在 **`line 11429`** 正确调用了 `this.resolveEffectiveWorkspaceDir('boss', options.workspaceDir)`，传给 `recruit-boss` 的 `--workspace` 是 `<hrWorkspace>/accounts/boss/slot-2`；
  4. `recruiting-skills/packages/boss/scripts/operations.mjs:583-585` 将 PDF 写入根工作区路径后，`operations.mjs:710` 调用 `ctx.businessLedger.record(plan, enriched)`（此时 `dataRoot = <hrWorkspace>/accounts/boss/slot-2/招聘档案/boss`）；
  5. `recruiting-skills/packages/boss/scripts/primary-ledger.mjs:124` 强校验 `if (!file.startsWith(root + path.sep) || hash(...) !== result.sha256) throw Error('下载原件路径/hash不匹配')` → 必然抛错！
  6. `primary-ledger.mjs:156` 捕获异常后将 `this.paused = true`，写入 `<slot-2>/招聘档案/boss/待同步账本/<hash>.json` 并返回 `{ ok: false, replayRequired: true }`；`platform.mjs:261-268` 返回 `LEDGER_REPLAY_REQUIRED`；
  7. **级联死锁**：后续每次 `slot-2` 启动时 `primary-ledger.mjs:152-153` 检测到 `待同步账本/` 非空即设 `paused: true`，`operations.mjs:697` 阻断全部写操作（`local-ledger-replay-required`），且即便手工运行 `recruit-boss ledger replay`（`primary-ledger.mjs:159-163`）也因待同步包内路径仍在 `slot-2` 的 `dataRoot` 之外而持续失败——直接造成 12/18 供应链 `boss:slot-2` 阻塞 **8 小时**！
- **同文件同类遗漏顺查（全量审计 `node-cli-runner.ts` 全部 `this.hrWorkspace` 引用）**：
  - `node-cli-runner.ts:10156-10158`（`channelDownload`，影响 BOSS `line 10178` & 智联 `line 10256` —— **主缺陷，必修**）
  - `node-cli-runner.ts:9654-9656`（`channelInbox` BOSS 分支生成 `_dsh-inbox/inbox-*.json` —— 当前因 `inbox-reconciler.ts:842` 传了 `workspaceDir` 未爆，但直接调用省略 `workspaceDir` 时会触发 `INBOX_OUTPUT_OUTSIDE_DATA_ROOT`，**1 行顺手修复**）
  - `node-cli-runner.ts:9598, 9601, 9706, 9820`（`hasFreshInboxBaseline` / `lastInboxBaselineAt` 同样未用 `resolveEffectiveWorkspaceDir`，**3 行顺手修复**）
  - （对照：`bossDiskCachePath` `line 5097` 与 `channelAttachments` 智联 `line 9474` 均已正确调用 `this.resolveEffectiveWorkspaceDir(...)`。）
- **最小改动评估与建议**：仅 **~5 行**改动（外加 `tools.ts:5029` 显式透传 `workspaceDir: resolved.slot.workspaceDir` 双保险），零破坏性、高收益，**强烈建议在 Item #501 中一并合入**！

---

## 2. 最小、低风险双仓修复设计（Track 1 + Track 2）

### 2.1 Track 1：`recruiting-skills` 最小修复方案

#### Pillar 1（BOSS：`packages/boss/` + `packages/recruiting-core/`）

##### (1) BOSS API 协议事实与风控频率权衡
- **协议现状**：BOSS 无独立 HTTP「未读列表」接口（`unread.mjs:3-8`），只能经 WSS `/chatws` 发送 `encodeMqttPresence({ lastMessageId })` 获取 `/message/pull` 游标，再串行请求 `GET /wapi/zpmsg/history/pull` 重放 protobuf 事件帧，经 `reduceBossUnreadConversations` 还原各会话未读数。
- **风控与耗时约束**：BOSS `bridge.mjs` 强制单账号串行 `requestPacing: 8~15s`（均值 `~11.5s/req`），加上每次 `inbox` 需 2–3 个 bootstrap/label 请求：
  - 若盲目放宽 `maxPages` 到 30~50，单次 `inbox` 耗时 `350~600s` 且每 30 分钟连打数十请求 → **直接超时并触发 `BOSS_RATE_LIMITED` / 滑块风控，绝对不可采纳**！
  - **推荐有界预算方案**：
    1. 将默认 `maxPages` 从 `5` 微调为 **`8`**（硬上限 `12`，允许命令行 `--max-pages` 覆盖，**绝不放开到 40/100**）：最坏仅多 `+3` 次 GET（`~+35s`），总时长稳定在 `100~140s`（远低于 `300s` 超时），且 30 分钟内请求密度安全；
    2. **根治非分页原因的无效请求与必崩路径（净减少请求数！）**：
       - `workspace-unread.mjs:38-49, 70-79`：当 `isLivePlatformJobs === true` 且 `jobIds.length === 0`（`reconcile` 全账号模式）时**直接放行**（不再要求 `roles.length > 0`），且在 `line 70` 当 `jobIds.length === 0` 时仅调用 **`1` 次** `ctx.bridge.contacts.index(ctx.client, [''])`（单次 `filterByLabel(labelId=0)` 全量索引），替代过去按 `allowedJobs.length` 逐岗发 `N` 次 HTTP 请求（净省 `N-1` 次请求，直接根治陈锦机与全车队 `live-platform-jobs` 的 `UNREAD_JOB_SCOPE_MISMATCH`！）；当 `isLivePlatformJobs === true` 且传入具体 `jobIds` 时亦放行，无需该 `jobId` 预登记在旧 `roles` 中；
       - `workspace-unread.mjs:59`：放宽为 `wsPool: session.wsPool.slice(0, 2)`，容忍单台 WS 边缘节点抖动；
       - `workspace-unread.mjs:88`：单个候选人归属多岗（`job === null`）时**不再抛 `BOSS_UNREAD_JOB_AMBIGUOUS` 炸毁整批**，保留该行并置 `encryptJobId: ''`、`jobAmbiguous: true`；
       - `communication-inbox.mjs:136-147`：单个未读候选人在 `labelId=8/9` 同时出现（`ambiguous`）或缺失时**不再抛 `INBOX_ORIGIN_UNVERIFIED` 炸毁整批**——两标签均存在时保留该行优先归为 `'recruiterInitiated'` 并附 `originAmbiguous: true`；若均缺失（如仅在 `labelId=0` 全量索引内）归为 `'candidateInitiated'`（确保绝不漏接主动来信）并附 `originInferred: true`（维持 `recruiting-core/communication-inbox.mjs:6` 的 `origins` 契约 100% 兼容）。
    3. **触达 `maxPages=8` 时保留已拉取真实未读（`partial_unread`），严禁整批清空！**：
       - 在 `unread.mjs:387-442` 新增可选参数 `allowPartialOnPageLimit = false`（保持默认 `false` 使严格单人 `reconcile mark_read` 仍 fail-closed）：
         - 当 `allowPartialOnPageLimit === true` 且第 `maxPages` 页仍有 `payload.hasMore === true` 时，**不 throw**，返回 `{ frames, pagesScanned: maxPages, historyComplete: false, truncatedAtMaxPages: true }`；
         - `fetchBossUnreadSnapshot` 仍对已采集的 `frames` 执行 `reduceBossUnreadConversations(frames, { ownUid })`，输出已确认的真实未读会话数组 `items` + `historyComplete: false` + `truncatedAtMaxPages: true`；
       - 在 `workspace-unread.mjs:65` 允许 `allowPartialOnPageLimit` 透传并返回 `{ ..., historyComplete: snapshot.historyComplete, truncatedAtMaxPages: Boolean(snapshot.truncatedAtMaxPages), partialUnread: snapshot.historyComplete === false }`；
       - 在 `communication-inbox.mjs:124-163`：
         - 以 `allowPartialOnPageLimit: true, maxPages: 8` 调用 `readWorkspaceUnread`；
         - 若 `native.historyComplete === true`：正常返回 `unreadState = "verified"`，`complete = native.complete`；
         - 若 `native.historyComplete === false`（`partial_unread` 路径）：**100% 保留 `native.items` 中已还原的真实未读行**（带真实 `unreadCount >= 1`、`latestMessageId`、`latestMessageTime`、`unreadVerifiedFromPartialReplay: true`），再将其与有界 `contact-origin-index` 增量补漏合并（去重 `sessionId`，优先保留真实未读行；仅对未覆盖的高优先级 `tsChanged` + 最新 `candidateInitiated`/`recruiterInitiated` 联系人水合，总补漏上限 `<= 60`，最多仅 2 次批量 `getBossFriendListV2` POST），标注：
           - `source: 'native-partial-plus-contact-index'`
           - `partialUnread: true`、`complete: false`
           - `nativeUnreadFallbackReason: 'BOSS unread history exceeded maxPages=8 (retained N verified unread; remaining unverified)'`
    4. **彻底修好 `contact-origin-index` 回退层与死水位线 + 显式诊断 `nativeUnreadFallbackReason`**：
       - 当 `canTryNative === false` 时（`communication-inbox.mjs:118-123`），**必须**写入精确诊断原因到 `nativeUnreadFallbackReason`（`NATIVE_UNREAD_DISABLED_BY_POLICY` / `WORKSPACE_NOT_READY:<reason>` / `SOURCE_ROOT_MISMATCH` / `UNREAD_MODULE_UNAVAILABLE`），杜绝静默无因回退；
       - 修复 `communication-inbox.mjs:194-278` 水位线比对逻辑：
         - **废除 `prev.unreadCount === 0` 死条件**！改为基于时间戳变化 `tsChanged = Boolean(ts > 0 && (!prev || ts > Number(prev.ts || 0)))` 与新联系人 `isNewContact = !prev`；
         - 在水合排序前，将 **`tsChanged` / `isNewContact` 联系人严格置顶**（在 `candidateInitiated` 与 `recruiterInitiated` 两个池内均先水合 `tsChanged` 再按 `updateTime DESC`）；
         - 每条输出行显式携带 `tsChanged: boolean`（便于 DSH 投影器置顶与 `InboxReconcileStore` 识别变动）；
         - `summaryRow`（`lines 39-70`）保留 `lastText`/`lastMsg`/`lastMessage`、`lastSenderType`（若详情含方向字段）、`pendingResumeAcceptHint`，且水印文件 `.inbox-watermark.json` 严格维持 **Zero-PII**（仅存 `{ origin, ts, unreadCount, jobId }`，绝不存姓名/消息正文）；
         - `packages/recruiting-core/communication-inbox.mjs:21-69, 105-116` 透传 `partialUnread`、`observedUnreadSessions`、`nativeUnreadFallbackReason`（`writeInbox` stdout 摘要补齐 `observedUnreadSessions` 与 `partialUnread`）。
    5. **Phase 2 可选增强（先单次线上协议实测后再开启，不阻塞本轮 Wave 1）**：
       - `chat-mqtt.mjs:219` 已支持在 `encodeMqttPresence` 编码 `field 5 = lastMessageId`。待 Wave 1 上线止血后，可单次只读探测 BOSS 服务端在传入上次最大 `mid` 时是否返回增量页并正确覆盖 `messageRead`；实测确认语义后再落地 `lastMessageId` 持久化游标，使 2,017 人大号未来也可 `1~2` 页达成完全 `verified`。**Wave 1 绝不押注未经线上验证的 `lastMessageId` 服务端行为！**

#### Pillar 3 — Track 1（智联：`packages/zhilian/`）

1. **在 `packages/zhilian/scripts/protocol/domain/im-messages.mjs` 新增权威共享纯函数 `classifyZhilianMessage(raw, ownAccountId)`**，统一供 `communication-inbox.mjs`、`cli/dispatch.mjs`、`incremental-communication.mjs`、`contact.mjs` 调用，彻底消除多处漂移！
2. **智联自定义/系统卡片完整分类防御表（确保 0 误判系统卡 + 0 误杀真实 `type 177` 附件卡与候选人真实文本）**：

| 消息特征（`type` / `parsed.type` / 结构字段） | 真实业务含义（已从源码/实测核实） | 归类 `senderType` | `hasAttachmentCard` / `hasExplicitAttachmentCard` | 依据文件 |
| :--- | :--- | :---: | :---: | :--- |
| `parsed.type === 177` 且含 `attachmentIdText`（或 `lastSentence.type === 177`）且非 `STAFF` | **候选人真实本人附件简历卡片** | **`CANDIDATE`** | **`true`**（**100% 必须保留！**） | `im-messages.mjs:25, 60-65` |
| `type === 'custom'` 且（`parsed.type === 169` **或** `parsed.content?.title === '当前沟通'` **或** `parsed.fallbackText?.receiverText` 以 `'当前沟通职位：'`/`'当前沟通职位:'` 开头） | **智联系统自动插入「当前沟通职位」分隔卡**（`sender` 常等于候选人数字 UID！） | **`SYSTEM`** | **`false`**（**核心修复目标**） | 现场实证 + `adapter.mjs.txt:152` + `contact.test.mjs:30` |
| `parsed.type ∈ {100, 343}` 或 `senderId ∈ {'0', 'system'}` 或文本含 `"当前版本不支持显示该内容"` | 系统提示/系统通知/低版本占位卡片 | **`SYSTEM`** | **`false`** | `communication-inbox.mjs:59, 62`、`contact.mjs:116`、`adapter.mjs.txt:138, 155` |
| `parsed.type === 11`（如 `content.scene === 'ATTACH_RESUME' / 'PHONE' / 'WECHAT'`） | HR 发起的原生索要附件/联系方式卡片（文案含「已向对方要附件简历」） | `STAFF`（或 `SYSTEM`） | **`false`**（绝不可因含「附件简历」四字触发假待下载！） | `im-messages.mjs:57`、`contact.test.mjs:21` |
| `parsed.type === 104` | 职位卡片（`[职位卡片]`） | `STAFF` / `SYSTEM` | **`false`** | `adapter.mjs.txt:151` |
| `parsed.type === 313` | 智联在线简历卡（非 PDF/Word 附件原件） | `CANDIDATE` | **`false`**（与真实 `177` 附件严格区分） | `lessons.md:9`、`round.md:14` |
| `parsed.type === 131` | 打招呼自定义卡片（`content.greetingText`） | 按 `senderId === accountId ? 'STAFF' : 'CANDIDATE'` | **`false`** | `contact.test.mjs:6` |
| 普通文本（`type === 1` 或 `type === 'text'`，非上述系统文案） | 真实候选人或 HR 对话文本 | `senderId === accountId ? 'STAFF' : 'CANDIDATE'` | 仅 `CANDIDATE` 且非索件请求句式且明确提及已发附件时由文本启发（不设 `hasExplicitAttachmentCard`） | `im-messages.mjs` + `compact-card-projector.ts:1297-1300` |

3. **精准改动点（Track 1 `packages/zhilian/`）**：
   - **`packages/zhilian/scripts/communication-inbox.mjs:39-74`（`parseZhilianLastSentence`）**：
     - **先检测系统卡片与 `type: 11/104/169/100/343`/「当前沟通」**（优先级**高于** `rawSenderId !== null`！），命中即直接返回 `lastSenderType: 'SYSTEM'`、`hasAttachmentCard: false`；
     - 其次再按 `rawSenderType` / `rawSenderId === accountId` 判 `STAFF` vs `CANDIDATE`；
     - `hasAttachmentCard` 严格门禁：仅当 `lastSenderType !== 'STAFF' && lastSenderType !== 'SYSTEM'` 时才允许 `Number(parsed.type) === 177`（设 `hasExplicitAttachmentCard: true`）或候选人非索件文本命中 `/附件简历/`（且排除 `"当前沟通职位："` 等系统文本）。
   - **`packages/zhilian/cli/dispatch.mjs:939-968`**：
     - 直接调用 `parseZhilianLastSentence(s.lastSentence, ctx.expectedUserId)` 替代手写重复逻辑！
     - 在每个 `conversationSummaries` 项中**新增输出 `lastSenderType` 与 `hasExplicitAttachmentCard`**，并用门禁后的 `parsedLast.hasAttachmentCard`（系统卡/HR 索件卡必为 `false`）。
   - **`packages/zhilian/scripts/incremental-communication.mjs:74-89`**：
     - `classifyCandidateMessages` 过滤 `candidates` 时调用共享 `isZhilianSystemCustomMessage(m)` 剔除系统卡（与 `contact.mjs:116` 对齐）。

---

### 2.2 Track 2：`ciqtek-zhiyu-dsh` 最小修复方案

#### Pillar 2（DSH 投影配额 + 进度横幅防假绿灯 + BOSS 降级冷却 + 极简 SOP）

1. **`packages/dsh-plugin-recruiting/src/host/services/compact-card-projector.ts`**：
   - **类型扩展（`line 120, 180, 193, 205`）**：
     - `InboxUnreadState = 'verified' | 'partial_unread' | 'unverified_fallback'`；
     - 判定逻辑（`lines 1777-1793`）：
       - `unknownUnreadSessions === 0 && rawData.partialUnread !== true` → `'verified'`
       - `(rawData.partialUnread === true || observedUnreadTotal > 0) && unknownUnreadSessions > 0` → `'partial_unread'`
       - 其余 `unknownUnreadSessions > 0` → `'unverified_fallback'`
     - `CompactInboxItem` 透传 `tsChanged?: boolean`（纳入 `isNewOrChanged`）；
     - `unreadWarningZh` 嵌入 `nativeUnreadFallbackReason`（若有），并区分 `partial_unread` vs `unverified_fallback` 精准提示。
   - **彻底修复内联截断配额（`lines 1678-1760`），保证 `candidateInitiated` 永不 `100%` 丢弃**：
     - 保持 `totalBudget = Math.max(2_400, maxInlineBytes - 1_200)`（零上下文膨胀），将单调串联的 Phase 2+3 升级为 **4 阶段确定性配额**：
       - **Phase 1（必出）**：`pendingItems`（`pending_accept` / `pending_download` / `hasAttachmentHint`）——100% 保持原最高优先级；
       - **Phase 2（必出——真实未读 + `tsChanged` / `isNewOrChanged` 双来源交错）**：从剩余会话中提取 `(unreadCount ?? 0) > 0 || tsChanged === true || isNewOrChanged === true`，按 `recruiterInitiated` 与 `candidateInitiated` **1:1 交错**写入（防止任一来源挤光另一来源）；
       - **Phase 3（双来源保底配额）**：在剩余预算内，为 `candidateInitiated` 保底 **`>= 30%` 剩余预算且至少 `>= 3` 条**（只要 `candidateItems.length > 0`），为 `recruiterInitiated` 保底 **`>= 50%` 剩余预算**（同时维持 Item #404 AC-01 保护 `recruiterInitiated` 不被旧 `candidateInitiated` 淹没）；
       - **Phase 4（余量交替填充）**：将剩余 `deferredRecruiter` 与 `deferredCandidate` 按 **1:1 交错**填满剩余预算，最后填 `unknown`。
     - 验证预期效果：在老板机（`50 rec + 30 cand` 降级）和陈锦机（`50 rec + 35 cand` 降级）下，13 条内联名额中 `candidateInitiated` 从 **`0/30` / `0/35`（0%）** 提升至 **`>= 4–5` 条（优先含 `tsChanged` 与最近沟通）**，不再 100% 盲丢！

2. **`packages/dsh-plugin-recruiting/src/host/services/inbox-reconcile-store.ts` & `inbox-reconciler.ts`**：
   - **BOSS 降级态有界推荐核查队列 + 防死循环冷却**：
     - `InboxThreadReconcileRecord` 新增 2 个 Zero-PII 数值字段：`lastCheckedMsgTimeMs?: number | null`、`historyVerifiedNoAttachmentMsgTimeMs?: number | null`；
     - `recordHistoryInspection`（`inbox-reconcile-store.ts:894-998`）写入 `lastCheckedMsgTimeMs = nextSeenTime`；当确认 0 附件（`summary.hasPendingAttachment === false` 且 `summary.historyInspectedMessagesCount > 0`）时写入 `historyVerifiedNoAttachmentMsgTimeMs = nextSeenTime ?? ts`；
     - 在 `inbox-reconciler.ts:1087-1125` 扩展 `recommendedHistoryChecks` 支持 **`platform === 'boss'`**（当 `unreadState === 'unverified_fallback' || unreadState === 'partial_unread'` 或存在 `backstopResult.candidates` 时）：
       - 严格有界：单轮最多 **`5` 人**（配额优先级：最多 `2` 名未冷却的 `candidateInitiated`（`tsChanged` 优先）+ 最多 `2` 名未冷却的 `recruiterInitiated`（`tsChanged` 优先）+ 最多 `1` 名 `ledgerBackstopCandidates`，不足则滚动补齐至 5）；
       - **冷却跳过条件**：若某线程 `thread.lastCheckedAtMs > 0`、无待处理附件/回复，且 `(itemMsgTimeMs !== null && thread.lastCheckedMsgTimeMs !== null && itemMsgTimeMs <= thread.lastCheckedMsgTimeMs)` 或 `(itemMsgTimeMs === null && nowMs - thread.lastCheckedAtMs < 4 * 3600_000)` → **自动跳过**，绝不陷入每 30 分钟重复查同一人的死循环；一旦时间戳前进（`itemMsgTimeMs > lastCheckedMsgTimeMs`）或 `tsChanged === true` 立即重新进入队列！

3. **`packages/dsh-plugin-recruiting/src/host/services/round-progress-tracker.ts`、`tools.ts`、`dsh-plugin.ts`**：
   - **`round-progress-tracker.ts:136, 169-180, 342-346`**：
     - `inbox_reconciled` 事件新增可选字段：`inboxUnreadState?: InboxUnreadState`、`unknownUnreadSessions?: number`、`pendingHistoryChecksRemaining?: number`、`backstopCount?: number`；新增 `{ kind: 'history_checked' }` 事件（每次 `recruit_channel_history` 成功后在 `tools.ts:4922` 触发，将 `pendingHistoryChecksRemaining` 减 1）；
     - **`formatRoundProgressBanner` 硬红线**：
       - 若 `inboxUnreadState === 'unverified_fallback'`：**严禁输出「收件已清」**！改为：`收件降级待核(未核未读 ${unknownUnreadSessions} 条 / 待查 history ${pendingHistoryChecksRemaining} 人 / 兜底 ${backstopCount}) · `，且当 `pendingHistoryChecksRemaining > 0` 时末尾指令改为 `请先对 recommendedHistoryChecks 与置顶候选人逐个调 recruit_channel_history 排查附件与回复，严禁跳过直接打招呼`；
       - 若 `inboxUnreadState === 'partial_unread'`：**严禁输出「收件已清」**！改为：`收件部分核验(已核待收 ${pendingAttachmentsRemaining} / 未核剩余 ${unknownUnreadSessions} / 待查 history ${pendingHistoryChecksRemaining}) · `；
       - 若 `inboxUnreadState === 'verified'`（或未传，向后兼容既有单测）：当 `pendingAttachmentsRemaining === 0 && pendingRepliesRemaining === 0 && (pendingHistoryChecksRemaining ?? 0) === 0 && (backstopCount ?? 0) === 0` 时才输出 `收件已清(...)`；若 `backstopCount > 0` 则显式附加 `72h兜底 ${backstopCount} 人待抽查`。
   - **`dsh-plugin.ts:4195-4220`（`renderChannelInboxCompact`）**：当 `unreadState === 'unverified_fallback' || unreadState === 'partial_unread'` 时，在返回文本最顶部置顶 `【收件降级警示】` 横幅（含 `unreadWarningZh`、`nativeUnreadFallbackReason`、及 `recommendedHistoryChecks` UID 列表），确保 LLM 绝不会错过降级态与核查名单！
   - **`channel-coordinator.ts:3254-3268, 3333-3347`**：当 BOSS `当前配置.json` 中 `runtime.sourceRoot` 指向失效/旧路径而 `this.recruitingSkillsPath/packages/boss/protocol` 存在时，自动刷新 `runtime.sourceRoot`（消除 Branch 1C 静默降级）。

4. **极简 SOP/Skill 同步（仅限 BOSS/智联，猎聘/51job/北森严格 0 字节）**：
   - `presets/skills/boss-cli-manual/SKILL.md:21, 127`：仅补充 1 句——遇到 `unreadState: "unverified_fallback"` / `"partial_unread"` 或横幅显示「收件降级待核 / 收件部分核验」时，必须先对 `reconcileSummary.recommendedHistoryChecks` 及置顶 `candidateInitiated`/`tsChanged` 逐个调用 `recruit_channel_history` 核查，严禁直接跳过打招呼；
   - `packages/dsh-plugin-recruiting/src/host/dsh-plugin.ts:366`（`RECRUITING_SCHEDULED_ROUND_SOP_V3` 第 1 条）：补充半句「BOSS 遇降级/部分核验须先按 `recommendedHistoryChecks` 逐人查 `history`」；
   - `presets/skills/zhilian-cli-manual/SKILL.md:162`：补充半句「自动忽略系统「当前沟通职位」卡片并自愈 0 附件历史误标」。

#### Pillar 3 — Track 2（DSH 真实平台 Staff UID 识别 + 系统卡拦截 + `history` 0 附件自愈 & 防复毒）

1. **修复槽位 ID `"default"` vs 智联数字员工 UID 错位**：
   - 在 `inbox-reconciler.ts` 新增纯函数 `extractPlatformOwnUserId(rawData)`：从 `rawData.identity?.userId` / `rawData.accountId`（仅当为纯数字平台 UID 且非 `'default'`/`slot-*` 时）提取真实平台员工 UID；
   - `inbox-reconciler.ts:968, 1067` 传入 `ownPlatformUserId ?? accountId` 给 `projectCompactInboxOutputDetailed`（同时保持 `InboxReconcileStore` 键隔离仍使用槽位 `accountId` 绝不串号！）；
   - `tools.ts:4910-4914` 调用 `analyzeHistoryMessagesForReconcile` 时同样优先传入 `extractPlatformOwnUserId(result.data) ?? resolved.accountId`！
2. **DSH 侧双重防御智联系统卡片 & 移除裸 `177` 自由文本误匹配**：
   - `compact-card-projector.ts:1300`：将 `CANDIDATE_ATTACHMENT_TEXT_HINT_RE` 收紧为 `/附件|简历|pdf|docx|resume/i`（**移除裸字面 `177`**；`type === 177` 仅允许通过结构化 `Number(obj.type) === 177` 触发！）并拒绝以 `{` 开头的原始 JSON 串触发自由文本启发；
   - `compact-card-projector.ts:1312-1373, 1526-1573`：识别智联系统卡片（`rawType ∈ {100, 169, 343}`、嵌套 JSON `content.title === "当前沟通"`、`fallbackText.receiverText` 或 `lastTextRaw` 以 `"当前沟通职位："`/`"当前沟通职位:"` 开头、`type === 11` 索件卡、`type === 104` 职位卡、`type === 313` 在线简历卡），系统卡强制 `lastSenderType = 'SYSTEM'`、`hasAttachmentHint = false`、`hasExplicitAttachmentCard = false`；
   - `inbox-reconciler.ts:269-363`（`analyzeHistoryMessagesForReconcile`）：
     - 同样识别并跳过系统卡片（`isSystem = true`）与 `type === 11`/`104`/`313`，绝不将系统卡或 HR 自己发的文本纳入 `lastCandidateText` / `hasPendingAttachment` / `hasUnansweredQuestion`；
     - 严格仅在 `parsed.type === 177 && attId`（智联）或真实附件/dialog（BOSS/猎聘/51job）且 `!isStaff && !isSystem` 时置 `hasPendingAttachment = true`；
     - 返回 `historyInspectedMessagesCount: rawMessages.length` 与 `lastMessageSenderType`。
3. **存量 53 / 12 / 28 条假 `pending_download` 无损自动自愈 + 防复毒闭环**：
   - **`recordHistoryInspection`（`inbox-reconcile-store.ts:933-996`）**：
     - 当 `summary.hasPendingAttachment === false` 且 `summary.historyInspectedMessagesCount > 0`（证实真实拉取到聊天记录且确有 `0` 份附件）：
       - 无论此前 `attachmentEvidence` 为 `'text_hint'`、`'card'` 还是 `null`，一律将 `attachmentState: 'pending_download'` 自愈清零为 `'none'`、`attachmentEvidence = null`，并记录 **`historyVerifiedNoAttachmentMsgTimeMs = nextSeenTime ?? ts`**；
       - 同步校验 `replyTriageState`：若原为 `'needs_download'` 则清零为 `'none'`；若原为 `'needs_reply'` 但 `summary.hasUnansweredQuestion !== true && summary.needsHrDecision !== true` 且 `lastMessageSenderType` 为 `'STAFF' | 'SYSTEM'` 则同步清零为 `'none'`；
   - **`recordObservedThreads`（`inbox-reconcile-store.ts:795-831`）**：
     - **单调防复毒守卫**：若 `prev?.historyVerifiedNoAttachmentMsgTimeMs != null` 且当前观测的 `nextSeenTime !== null && nextSeenTime <= prev.historyVerifiedNoAttachmentMsgTimeMs`（会话在 `history` 核实 0 附件后并无更新消息！），**严禁**重新置回 `pending_download`；
     - **系统卡 / STAFF 即时自愈**：将 `shouldHealLegacyStaffPending` 扩展为 `shouldHealFalsePending`（覆盖 `lastSenderType === 'STAFF' || lastSenderType === 'SYSTEM'` 且 `!hasAttachmentHint && !hasExplicitAttachmentCard && !pendingResumeAccept` 且 `attachmentEvidence !== 'history' && attachmentEvidence !== 'accept'`，包括将旧版被 `dispatch.mjs` 错标 `'card'` 的智联系统/HR 会话在下一轮直接自愈！）。
   - **自愈效果**：老板机 53 条、陈锦机 12 条、宗莹机 28 条现网脏状态**无需任何人工删改状态文件**，升级上线后下一轮自动归零，且永不复发。

#### Pillar 4（Track 2：`node-cli-runner.ts` + `tools.ts` 多账号槽位路径对齐）

- **`packages/dsh-plugin-recruiting/src/host/services/node-cli-runner.ts`**（共计 ~5 行最小改动）：
  - `lines 10156-10158`（`channelDownload`，覆盖 BOSS `line 10178` & 智联 `line 10256`）：
    ```ts
    const targetWs = this.resolveEffectiveWorkspaceDir(platform, params.workspaceDir)
    ```
  - `lines 9654-9656`（`channelInbox` BOSS 分支）：
    ```ts
    const targetWs = this.resolveEffectiveWorkspaceDir('boss', params.workspaceDir)
    ```
  - `lines 9598, 9601, 9706, 9820`（`hasFreshInboxBaseline` / `lastInboxBaselineAt`）：统一改用 `this.resolveEffectiveWorkspaceDir(platform, workspaceDir)`。
- **`packages/dsh-plugin-recruiting/src/host/tools.ts:5029`**（双保险）：`channelDownloadTool` 调用 `cliRunner.channelDownload` 时补充透传 `workspaceDir: resolved.slot.workspaceDir`。

---

## 3. 跨设备影响评估（6/6 国仪 HR Mac + 引力波节点）

| 节点 / 主机 | 平台分组（`disabledPlatforms`） | 问题 1（BOSS 盲态）触发与影响 | 问题 2（DSH 截断+假绿灯）触发与影响 | 问题 3（智联假 `pending_download`）触发与影响 | 问题 4（多号 `download` 路径）触发与影响 | 升级后预期收益 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **1. Owner Local Mac**（`hr-zhupeng-mac`，金丝雀） | Group A（`[]`） | **已实证重灾区**：2,017 联系人，`28/28` 轮超 `maxPages=5` 回退盲态，连续 2 天 `0` 份 BOSS 附件 | **已实证重灾区**：`30/30`（100%）`candidateInitiated` 丢弃 + 假绿灯 | **已实证重灾区**：`53` 条（CNC `30` 条）永久假 `pending_download` | 若未来新增 BOSS/智联副号将触发；单号无影响 | BOSS 保留 30 分钟频次下恢复真实未读/主动来信收割；53 条智联假待办下一轮自动归零 |
| **2. 陈锦 Neo**（`172.16.198.214`） | Group B（`["liepin","51job"]`） | **已实证命中**：仅 152 水位/451 台账联系人，因 Branch 1B（`live-platform-jobs` + `roles: []`）/1A 高频回退 `unknownUnreadSessions=80` | **已实证命中**：`35/35`（100%）`candidateInitiated` 丢弃 + 数十次假绿灯 | **已实证命中**：卡 `12` 条（3 条已复查仍未清） | 当前单号暂未触发；修复后前瞻免疫 | 彻底消除小号 `UNREAD_JOB_SCOPE_MISMATCH` 降级与假绿灯；12 条智联脏态自愈 |
| **3. 宗莹 Neo**（`172.16.197.111`） | Group B（`["liepin","51job"]`） | **高概率命中**：同样采用 `live-platform-jobs` 工作区策略，只要调用 BOSS `reconcile` 即触发 Branch 1B | **高概率命中**：凡触发 BOSS 降级即 100% 丢弃主动来信并报假绿灯 | **已实证重灾区**：卡 `28` 条（12/18 单场即见 22 次「当前沟通职位」卡） | 当前单号暂未触发；修复后前瞻免疫 | 28 条智联假待办自动归零，BOSS 收件直走原生验证 |
| **4. 韦笑兰 Neo-2**（`172.16.197.208`） | Group B（`["liepin","51job"]`） | **高概率命中**：`live-platform-jobs` 下 BOSS `reconcile` 必触发 Branch 1B/1A | **高概率命中**：同上 | **高概率命中**：智联「当前沟通职位」卡为平台全量自动插入，所有智联账号必遇 | 当前单号暂未触发；修复后前瞻免疫 | 全量免疫 BOSS 盲态/假绿灯与智联假待下载 |
| **5. 传感 Neo**（`172.16.196.226`） | Group A（`[]`） | **中风险（待激活）**：当前智联+BOSS 定时任务为 `paused`（猎聘 7 条活跃），一旦启用或人工调用 BOSS `inbox` 即触发 Branch 1B/1A | **中风险（待激活）**：仅影响 BOSS/智联；**猎聘 7 条定时任务与 `liepin-ledger.sqlite` 100% 零触碰** | **中风险（待激活）**：智联人工/定时启用即触发 | 单号无影响 | 保护传感猎聘红线零漂移前提下，保障智联+BOSS 随时可用 |
| **6. 蔡梦晴·供应链 Neo**（`172.16.196.74`） | Group B（`["liepin","51job"]`），**4 账号多槽位**（`@boss` / `@boss-mengqing` / `@zhilian` / `@zhilian-mengqing`） | **高危命中**：4 条 BOSS/智联高频定时任务均受 Branch 1A/1B 影响 | **高危命中**：多号高频定时下更易被假绿灯跳过收件 | **高危命中**：双智联账号均会持续累积「当前沟通职位」假 `pending_download` | **已实证 P0 命中**：12/18 `boss:slot-2` 因 `download` 路径偏差触发 `LEDGER_REPLAY_REQUIRED` 死锁 **8 小时**；`zhilian:slot-2` 同源隐患 | **收益最大节点**：四项问题一站式闭环，根除 `slot-2` 8 小时死锁并释放 4 账号真实附件收割 |
| **引力波节点**（`yinlibo-neo` / `yinlibo-air` / `yinlibo-ylb`） | 独立部署域（本次红线：**ZERO 触碰**） | 若其未来同步相同 `recruiting-skills` + `dsh-plugin-recruiting` 版本，同样会受益于问题 1/2/3/4 修复 | 同左 | 同左 | 若存在多号槽位同样受益 | **本次灰度严格不触碰引力波任何节点**，待国仪 6 机稳定后再按独立发布窗口评估 |

---

## 4. Golden Eval、单测验证矩阵与离线 `vendor/` 同步步骤

### 4.1 双仓单元测试矩阵

#### Track 1（`recruiting-skills` — Node `v24.14.1` `node --test`）
| 测试文件 | 新增用例 | 覆盖断言 |
| :--- | :--- | :--- |
| `packages/boss/tests/item-501-boss-unread-and-fallback.test.mjs` | `T-501-B1`: `live-platform-jobs` + `roles: []` + `jobIds: []` 原生未读成功 | `readWorkspaceUnread` 不再抛 `UNREAD_JOB_SCOPE_MISMATCH`，且仅调 `1` 次 `contacts.index([''])` |
| 同上 | `T-501-B2`: 触达 `maxPages=8` 保留已拉取真实未读（`partial_unread`） | `collectBossUnreadEventFrames(..., { maxPages: 8, allowPartialOnPageLimit: true })` 不抛错，`collectBossInbox` 保留已验证未读行 + 合并 `tsChanged` 联系人并标注 `partialUnread: true` + 明确 `nativeUnreadFallbackReason` |
| 同上 | `T-501-B3`: 单人跨岗/双标签不炸毁整批 + `canTryNative === false` 必透原因 | `BOSS_UNREAD_JOB_AMBIGUOUS` / `INBOX_ORIGIN_UNVERIFIED` 单行降级不清空 `rows`；`sourceRoot` 失配或 `workspace.ready=false` 时必产出 `nativeUnreadFallbackReason` |
| 同上 | `T-501-B4`: `contact-origin-index` 死水位线修复与 `tsChanged` 置顶 | `prev.unreadCount === null` 时按 `ts > prev.ts` 精确标记 `tsChanged: true` 并置顶水合；watermark 仍为 0 PII |
| `packages/zhilian/tests/item-501-zhilian-system-cards.test.mjs` | `T-501-Z1`: 「当前沟通职位」`custom` 卡（含 `sender === candidate_uid`、有/无 `type: 169`） | `parseZhilianLastSentence` 与 `dispatch.mjs conversations` 均输出 `lastSenderType: 'SYSTEM'`、`hasAttachmentCard: false` |
| 同上 | `T-501-Z2`: 智联全卡片类型回归护栏 | `type: 11`（HR 索件）/ `100` / `104` / `313` / `343` 均 `hasAttachmentCard: false`；**真实候选人 `type: 177` 附件卡与候选人文本回复 100% 保留 `CANDIDATE` + `hasAttachmentCard: true`** |
| 同上 | `T-501-Z3`: `classifyCandidateMessages` 忽略系统分隔符 | 仅含「当前沟通职位」卡时返回 `NO_NEW_CANDIDATE_MESSAGE` |

#### Track 2（`ciqtek-zhiyu-dsh` — Node `v24.14.1` `vitest run`）
| 测试文件 | 新增用例 | 覆盖断言 |
| :--- | :--- | :--- |
| `packages/dsh-plugin-recruiting/tests/item-501-boss-inbox-zhilian-heal.test.ts` | `T-501-D1`: 降级态内联配额绝不丢弃 `candidateInitiated` | 输入 `50 rec + 30 cand`（`unreadCount: null`），内联结果至少保留 `>= 3` 条 `candidateInitiated`（`omittedByOrigin.candidateInitiated < 30`），且 6 条 `pendingAttachments` 场景（AC-01）仍全量置顶 |
| 同上 | `T-501-D2`: `roundProgress.progressBanner` 与 `renderChannelInboxCompact` 严禁假绿灯 | `unverified_fallback` / `partial_unread` 时横幅绝不含 `收件已清`，含 `收件降级待核` / `收件部分核验` + 核查指引；顶部置顶 `【收件降级警示】` + `nativeUnreadFallbackReason`；调完 `history` 递减 `pendingHistoryChecksRemaining` |
| 同上 | `T-501-D3`: BOSS 降级态 `recommendedHistoryChecks` 有界（<=5）与冷却防死循环 | 首次返回最多 5 人（含 `candidateInitiated` + `recruiterInitiated` + `backstop`）；调 `history` 确认无新消息后写入 `lastCheckedMsgTimeMs`，下一轮同时间戳自动跳过，时间戳前进后立即重新入队 |
| 同上 | `T-501-D4`: 智联真实平台 Staff UID 识别 + 系统卡拦截 + 存量 `pending_download` 自愈 + 防复毒 | 即使 `resolved.accountId === 'default'`，仍从 `identity.userId` 识别 HR `STAFF`；「当前沟通职位」与含 `177` 的 `jobNumber` 绝不置 `hasAttachmentHint: true`；现网 53 条旧脏记录（含旧 `'card'` 标记）经 `history` 确认 0 附件后自愈为 `'none'`，且下一轮 `inbox` 同时间戳绝不复毒；真实 `type: 177` 卡片 100% 保持 `pending_download` |
| 同上 | `T-501-D5`: Pillar 4 多账号 `boss:slot-2` / `zhilian:slot-2` `channelDownload` & `channelInbox` 路径隔离 | 在 `slotContext = boss:slot-2` 且未传 `workspaceDir`/`out` 时，`--download-out` 精确落在 `<hrWorkspace>/accounts/boss/slot-2/招聘档案/boss/附件简历/_dsh/...`；`zhilian:slot-2` 落在 `<hrWorkspace>/accounts/zhilian/slot-2/招聘档案/zhilian/附件简历/_dsh/...` |

### 4.2 新增 Golden Eval 矩阵（接续当前 `136/136` → **`144/144`**）

新建 `packages/dsh-plugin-recruiting/eval/item-501-eval-suite.ts` 并接入 `eval/run-eval.mjs`（共新增 `8` 条）：

| Eval ID | 端到端验证场景 | 强断言验收标准 |
| :---: | :--- | :--- |
| **E-501-01** | BOSS `live-platform-jobs` + `roles: []` 原生未读恢复 + 零 `UNREAD_JOB_SCOPE_MISMATCH` | 端到端 `recruit_channel_inbox(boss, reconcile)` 返回 `unreadState: "verified"`（0 降级）或显式原因（非静默） |
| **E-501-02** | BOSS 大账号 `partial_unread` 保留已拉未读 + `tsChanged` 置顶 | 模拟 `maxPages=8` 截断：已拉真实未读行 100% 保留，`unreadState === "partial_unread"`，横幅绝不出现「收件已清」 |
| **E-501-03** | BOSS 盲态 `50 rec + 30 cand` 投影保底配额 + 假绿灯根治 | `inlineItems` 含 `>= 3` 条 `candidateInitiated`（0 次 100% 丢弃），`progressBanner` 含 `收件降级待核` 且不含 `收件已清`，`renderChannelInboxCompact` 顶部置顶 `【收件降级警示】` |
| **E-501-04** | BOSS 降级态 `recommendedHistoryChecks` 有界推进与冷却防死循环 | 首轮产出 `<= 5` 人核查队列；`history` 查完无新消息后次轮自动跳过，时间戳推进后立即复现 |
| **E-501-05** | 智联「当前沟通职位」系统卡 + 裸 `177` 防误判 + 真实 `type: 177` 零漏杀 | 22 条「当前沟通职位」卡 + 5 条 HR 索件卡 + 3 条真实 `type: 177` 混排 → 精确仅产出 **`3` 条** `pending_download` |
| **E-501-06** | 智联存量 53 条脏 `pending_download`（含旧 `'card'`）经 `history` 自动自愈 + 次轮防复毒 | 预置 53 条脏状态 → 经 `history`（0 附件）与下一轮 `inbox` 后全部清零为 `'none'` 且不复毒，`crossJobBacklogNotice` 误报归零 |
| **E-501-07** | Pillar 4 多账号 `boss:slot-2` & `zhilian:slot-2` `recruit_channel_download` 路径隔离 | `boss:slot-2` 下载路径严格位于 `accounts/boss/slot-2/招聘档案/boss/附件简历/_dsh/`，模拟 BOSS 主账本路径校验 100% 通过、0 次 `LEDGER_REPLAY_REQUIRED` |
| **E-501-08** | 红线与零漂移守卫 | 原生工具严格 `59/59`、`@xs tools.deny = 59/59`、全部零触碰路径 `0 bytes` diff、BOSS 30 分钟定时配置无改动 |

### 4.3 全量回归红线清单（Node `v24.14.1`）

| 序号 | 门禁项 | 执行命令 / 校验方式 | 通过标准 |
| :---: | :--- | :--- | :--- |
| 1 | Track 1 `recruiting-skills` 测试 | `cd <recruiting-skills> && node --test packages/boss/tests/*.test.mjs packages/zhilian/tests/*.test.mjs packages/recruiting-core/tests/*.test.mjs` | 100% 全绿；`git diff --stat -- packages/liepin packages/51job` 为空 |
| 2 | 离线 `vendor/recruiting-skills` 确定性同步 | 见 §4.4 | 4 平台 `--help` 冒烟全绿；`vendor/recruiting-skills/packages/{liepin,51job}` SHA-256 与基线逐字节一致 |
| 3 | Track 2 编译 + Lint | `cd packages/dsh-plugin-recruiting && npm run build && npm run lint` | `0 errors`、`0 warnings` |
| 4 | Track 2 全量 Vitest + 独立超时单测 | `npm test && npx vitest run tests/cli-timeout-termination.test.ts` | 100% 全绿（原 `113` 文件 `729` 用例 + 新增用例 + 超时 `9/9`） |
| 5 | 全量 Golden Eval | `npm run eval` | **`144/144`（100%）**（原 `136/136` + `E-501-01..08` `8/8`） |
| 6 | 北森 Offer + 仓库安全审计 | `node --test skills/beisen-offer/scripts/tests/beisen-offer.test.mjs && bash scripts/security-audit.sh` | `7/7` PASS；`0 findings` |
| 7 | 零触碰路径 & 工具数守恒校验 | `git diff --stat <base> -- <15 forbidden paths>` + `ALL_RECRUITING_TOOL_NAMES.length` | 全部禁止触碰路径 **`0 bytes` diff**；工具严格 **`59/59`**、`@xs 59/59`；老板本机 BOSS 30m 定时未触碰 |

### 4.4 离线 `vendor/recruiting-skills` 确定性同步步骤（Stage 3 必行）

由于 Item #501 涉及 Track 1（`packages/boss/`、`packages/zhilian/`、`packages/recruiting-core/`）代码变更，必须在 Track 1 单测全绿并提交后，于 Track 2 执行离线 `vendor/` 刷新：

```sh
# 1. 在 Node v24.14.1 环境下，从本地已完成单测的 recruiting-skills 目录确定性打包内嵌 CLI
node scripts/bundle-recruiting-cli.mjs \
  --source ~/Documents/ChatGPT/recruiting-skills \
  --node "$(which node)"

# 2. 校验 vendor/ 内仅 boss / zhilian / recruiting-core 变更，liepin / 51job 严格 0 字节漂移
git diff --stat -- packages/dsh-plugin-recruiting/vendor/recruiting-skills/packages/liepin \
                   packages/dsh-plugin-recruiting/vendor/recruiting-skills/packages/51job

# 3. 校验 Node v24.14.1 构建、全量单测与 Golden Eval 144/144
cd packages/dsh-plugin-recruiting && npm run build && npm run lint && npm test && npm run eval
```

---

## 5. 实施里程碑、预计改动文件清单与风险/回滚策略

### 5.1 预计改动文件清单（双仓严格收口）

- **Track 1（`recruiting-skills` — 预计 7 个源码文件 + 2 个新增测试文件）**：
  - `packages/boss/protocol/scripts/boss/api/unread.mjs`（支持 `allowPartialOnPageLimit` 返回已收集帧与 `truncatedAtMaxPages`）
  - `packages/boss/scripts/workspace-unread.mjs`（修复 `live-platform-jobs` + `roles: []` + `jobIds: []` 必崩、全账号单次 `contacts.index([''])`、2 台 WS 备选、单人跨岗不炸全批、透传 `partialUnread`）
  - `packages/boss/scripts/communication-inbox.mjs`（默认 `maxPages: 8`、保留 `partial_unread` 真实未读并合并增量补漏、修复死水位线 `prev.unreadCount === 0` 并输出 `tsChanged`、补齐 `canTryNative === false` 显式诊断 `nativeUnreadFallbackReason`、单人双标签不炸全批）
  - `packages/recruiting-core/communication-inbox.mjs`（`summarizeInbox` / `writeInbox` 透传 `partialUnread` 与 `observedUnreadSessions`）
  - `packages/zhilian/scripts/protocol/domain/im-messages.mjs`（新增权威 `classifyZhilianMessage` / `isZhilianSystemCustomMessage`）
  - `packages/zhilian/scripts/communication-inbox.mjs`（修复系统卡优先于 `rawSenderId` 判定 + 门禁 `hasAttachmentCard`）
  - `packages/zhilian/cli/dispatch.mjs`（`conversations` 复用 `parseZhilianLastSentence` 并透出 `lastSenderType` / `hasExplicitAttachmentCard`）
  - `packages/zhilian/scripts/incremental-communication.mjs`（过滤系统分隔卡）
  - 新增测试：`packages/boss/tests/item-501-boss-unread-and-fallback.test.mjs`、`packages/zhilian/tests/item-501-zhilian-system-cards.test.mjs`
- **Track 2（`ciqtek-zhiyu-dsh` — 预计 8 个源码/预设文件 + 离线 `vendor/` 同步 + 2 个测试/Eval 文件）**：
  - `packages/dsh-plugin-recruiting/src/host/services/compact-card-projector.ts`（`partial_unread` 状态、双来源保底配额保 `candidateInitiated >= 30% & >= 3`、移除裸 `177` 文本匹配、智联系统卡识别）
  - `packages/dsh-plugin-recruiting/src/host/services/inbox-reconciler.ts`（提取真实平台 `identity.userId` 替代槽位 `"default"`、`analyzeHistoryMessagesForReconcile` 跳过系统卡与 HR 消息、BOSS 降级态有界 `recommendedHistoryChecks <= 5` + 冷却）
  - `packages/dsh-plugin-recruiting/src/host/services/inbox-reconcile-store.ts`（`lastCheckedMsgTimeMs`、`historyVerifiedNoAttachmentMsgTimeMs`、`recordHistoryInspection` 自愈旧 `'card'`/`'text_hint'`、`recordObservedThreads` 单调防复毒 + `SYSTEM` 自愈）
  - `packages/dsh-plugin-recruiting/src/host/services/round-progress-tracker.ts`（降级/部分核验/待查 `history` 时严禁输出「收件已清」，新增 `history_checked` 递减事件）
  - `packages/dsh-plugin-recruiting/src/host/tools.ts`（传全量降级状态给 `roundProgressTracker`、传真实平台 UID 给 `analyzeHistoryMessagesForReconcile`、调用 `history_checked`、Pillar 4 透传 `workspaceDir` 给 `channelDownload`）
  - `packages/dsh-plugin-recruiting/src/host/dsh-plugin.ts`（`renderChannelInboxCompact` 置顶 `【收件降级警示】`、`RECRUITING_SCHEDULED_ROUND_SOP_V3` 第 1 条微补半句）
  - `packages/dsh-plugin-recruiting/src/host/services/channel-coordinator.ts`（自动刷新失效 `runtime.sourceRoot` 防止 Branch 1C 静默降级）
  - `packages/dsh-plugin-recruiting/src/host/services/node-cli-runner.ts`（**Pillar 4 ~5 行修复**：`channelDownload` / `channelInbox` / `hasFreshInboxBaseline` 统一改用 `this.resolveEffectiveWorkspaceDir(...)`）
  - 极简技能文档微调：`presets/skills/boss-cli-manual/SKILL.md`、`presets/skills/zhilian-cli-manual/SKILL.md`
  - 离线同步：`packages/dsh-plugin-recruiting/vendor/recruiting-skills/`（仅 boss/zhilian/recruiting-core 变化）
  - 新增验证：`packages/dsh-plugin-recruiting/tests/item-501-boss-inbox-zhilian-heal.test.ts`、`packages/dsh-plugin-recruiting/eval/item-501-eval-suite.ts`（接入 `eval/run-eval.mjs`）

### 5.2 实施里程碑

| 里程碑 | 内容与交付物 | 门禁要求 |
| :--- | :--- | :--- |
| **Milestone 1（Gate 1+2 签核）** | Owner 审核本文档，明确拍板是否将 **Pillar 4（~5 行多号 `download` 路径修复）** 一并合入 | 获得 Owner 书面批准方可动代码 |
| **Milestone 2（Track 1 实施）** | 在 `recruiting-skills` 独立分支完成 Pillar 1（BOSS）+ Pillar 3（智联）改动与单测 | Node `v24.14.1` `node --test` 全绿；`packages/liepin` & `packages/51job` `0 bytes` diff |
| **Milestone 3（Track 2 实施 + `vendor/` 同步）** | 在 `ciqtek-zhiyu-dsh` 完成 Pillar 2 + Pillar 3 + Pillar 4、同步离线 `vendor/`、补齐单测与 `E-501-01..08`、产出 Gate 3 验证报告与发布清单 | `npm run build` / `lint` / `test` / `eval (144/144)` / `security-audit (0 findings)` / 15 处零触碰红线全绿 |
| **Milestone 4（Gate 3 签核 & 6/6 HR Mac 串行灰度）** | Owner 批准后双仓推送，按 **Owner 本机（金丝雀）→ 陈锦 → 宗莹 → 韦笑兰 → 传感 → 供应链** 直连局域网严格串行热挂 `dist/` + `vendor/` + 极简 Skill（**绝不改动老板本机 BOSS 30m 定时、绝不触碰传感 7 条猎聘定时与引力波节点**） | 上一台验证 BOSS 收件与智联自愈正常且健康探针全绿后，方可推进下一台 |

### 5.3 风险矩阵与秒级回滚策略

| 风险项 | 概率 | 影响 | 缓解措施 |
| :--- | :---: | :---: | :--- |
| **BOSS `maxPages` 上调至 8 引发单轮耗时略增（+35s）** | 中 | 低 | 硬上限锁定 8（最大 12），远低于 `300s` 超时；同时 `live-platform-jobs` 单次 `contacts.index([''])` 净减少 `N-1` 次 HTTP 请求，实测净耗时大概率**下降**而非上升。 |
| **BOSS `partial_unread` 截断页未涵盖最新帧导致旧未读残留** | 中 | 低 | `partial_unread` 明确向模型暴露 `unknownUnreadSessions > 0` 并合并 `tsChanged` 补漏队列，由 `recommendedHistoryChecks`（<=5 人/轮）用 `history` 二次实证，不会漏人也不会误报已读。 |
| **智联自定义卡片误杀真实附件卡** | 低 | 高 | 严格白名单区分：`type === 177` 最高优先级识别为真实附件；系统卡仅匹配精确 `type ∈ {100, 169, 343}`、`content.title === '当前沟通'`、`fallbackText.receiverText` 前缀 `'当前沟通职位：'` 及 `type === 11` 索件卡；单测 + `E-501-05` 双向守护。 |
| **热挂含 `vendor/` 更新需同步替换目标机内嵌 CLI** | 中 | 中 | 串行切换前必须先 `pgrep -af 'recruit-(boss\|zhilian\|liepin\|51job)\.mjs'` 等待活跃进程自然退出，在 `$HOME/.dsh/backups/pre-item501-<date>` 建立 `0700` 全量 `dist/` + `vendor/` + `presets` 备份后原子 `mv` 切换。 |

**秒级无损回滚预案**：
- **单机回滚（<15 秒）**：等待活跃 CLI 退出 → 退出 DSH → 从 `$HOME/.dsh/backups/pre-item501-<date>` 原子 `mv` 恢复 `dist/`、`vendor/` 与两个 Skill 文件 → 保留 `DARWIN_USER_TEMP_DIR` 干净重启并校验 `127.0.0.1:7878 = 401`（新增的 `InboxReconcileStore` 字段为可选纯 JSON 属性，旧版 `sanitizeLoadedState` 会安全忽略未知字段，**零 Schema 破坏**，无需回滚账本或状态文件）。
- **代码仓库回滚**：双仓分别 `git revert <commit>` 后重新执行 `bundle-recruiting-cli.mjs` 与 `npm run build` 即可无损回退。
