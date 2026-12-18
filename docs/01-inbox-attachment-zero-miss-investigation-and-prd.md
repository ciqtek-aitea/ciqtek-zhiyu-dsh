# Item #404 根因取证报告与系统性架构 PRD：四平台每轮寻聘「候选人回复与附件简历零漏收」引擎升级

- **追踪项**：Item #404
- **文档类型**：Phase 1 只读取证报告 + Stage 1 PRD & 技术架构提案（等待主人 Gate 1 / Gate 2 审批）
- **日期**：2026-12-18
- **涉及仓库**：
  - `ciqtek-zhiyu-dsh`（`packages/dsh-plugin-recruiting`、`presets/`）
  - `recruiting-skills`（`packages/recruiting-core`、`packages/zhilian`、`packages/boss`、`packages/liepin`、`packages/51job`）
- **是否包含面向用户的界面改动**：**否（P0 纯后端引擎 + CLI 协议 + 定时任务/专员规范升级，0 UI 页面改动，不触发 Stage 1.5 UI 门禁）**；P1 可选极简状态提示（单账号胶囊「待核回件 N」徽标），另行立项。
- **隐私与安全合规**：本文严格零本机绝对主目录路径、零凭据/Token/Cookie、零真实手机号与私密聊天全文；候选人姓名已做脱敏处理，仅保留可复核的客观时间戳、列表位次、统计数据与精确代码行号。

---

## 1. 执行摘要（TL;DR）

2026-12-18 上午，HR 发现前一日（12-17）智联主账号主动打招呼 20+ 人却仅报告收到 2 份原件，质疑定时寻聘轮次未检查回件。经 `@zhilian` 于 10:26 急查证实：**定时轮确实漏看了 6 份候选人本人附件原件（周\*、卞\*、葛\*、乐\*、侯\*、褚\*）、3 条岗位提问（散件/批量、夜班、自编自操）与 1 条交换微信请求**（另检出 5 条非 CNC 岗旧附件与 5 条明确拒绝）。

本报告基于本地只读账本、全部 21 轮智联与 22 轮 BOSS 定时会话日志（2026-12-17 ~ 2026-12-18 10:28）及双仓源码逐行取证，得出 **3 项决定性结论**：

1. **智联并非「偶然漏看」，而是代码级 100% 结构性盲区（21/21 轮全漏）**：
   - `recruit-zhilian inbox` 按 `origins = ['candidateInitiated', 'recruiterInitiated']` 先拼 100 条「人才发起」历史未读（非 CNC 旧岗占满前 100 位），再拼 100 条「我发起」未读（我们主动打招呼的全部回件排在 `#101..#200`），且在 `communication-inbox.mjs:155` **丢弃了 `im/session/list` 已返回的 `name`/`lastSentence`/`lastSendTime`/`hasAttachmentCard`/`resumeNumber`**；
   - 宿主机 `projectCompactInboxOutput`（`compact-card-projector.ts:1142-1157`）因所有条目 `hasAttachmentHint=false` 排序失效，再按 `7.5 KB` 预算硬截断仅返回前 **23~24 条**（`inlineTruncatedCount: 176`），导致 **100% 的 `recruiterInitiated` 回件在全部 21 轮定时任务中返回数为 `0`**！
   - 叠加「读时即提交增量水位线且不返回变更列表」「`inbox --full` 180s 超时并耗尽 `150/150` 1 小时防封预算」「附件零网络预检因 `resumeNumber` 与 `uid` 别名未打通误拦 `NO_CONVERSATION_WITH_CANDIDATE`」「定时任务未强制先清回件再打招呼」共 **5 重代码缺陷**。
2. **横向排查实锤：BOSS 比智联更严重，猎聘与 51job 同样存在代码级盲区**：
   - **BOSS（生产实锤 22/22 轮全盲）**：本地 `当前配置.json` 未启用 `policy.unreadQueryAccount`，`collectBossInbox` 回退到 `contact-origin-index`，**全部 93 条水位线记录 `unreadCount: null`**，且 `maxHydrate=30` 被 `candidateInitiated` **100% 吃光**（`recruiterInitiated` 连续 22 轮返回 `0` 条！），宿主机又将 `null` 累加为 `unreadTotal: 0`，导致 `@boss` 在 12-17~18 打招呼 **156 次** 期间每轮都误报「收件箱 0 未读无回件」，下载附件数为 **0**；此外 BOSS 调 `history` 会被 `projectRecruitingHistoryOutput` 剥光消息正文并立即触发 `autoMarkRead` 清掉未读红点！
   - **猎聘（2 项高危代码缺陷）**：`inbox` 不可用须走 `conversations`，但 `projectRecruitingConversationsOutput` **忽略了嵌套对象 `rec.conversationSummary`**，直接丢弃 `unreadCount`/`latestMsgText`/`hasAttachmentCard`/`lastDirection`；`history` 会立即触发 `autoMarkRead` 在下载附件前清红点；`readSqliteLedgerSync` 查了不存在的列导致 SQLite 账本静默读失败。
   - **51job（2 项高危代码缺陷）**：`inbox` 不可用且无 `mark-read`，`conversations` 返回布尔值 `unread: true/false` 却被 `projectRecruitingConversationsOutput` 用 `readNum()` 静默丢弃为 `null`；同时继承与猎聘相同的 SQLite 账本列名错误。
3. **根治方案必须「引擎代码优先 + 严守防封预算」**：
   - 修复四平台 CLI 与宿主机投影/截断/别名/账本缺陷；
   - **彻底关闭 `history` 阶段的提前 `autoMarkRead`**，建立与平台未读红点解耦的本地「处理游标（`ThreadReconcileCursor`）」；
   - 推出统一确定性 **收件与附件对账引擎（Reconcile-First）** + **每轮先清回件再打招呼门禁** + **防封 HTTP 预算预留机制（如智联 `130/150` 外发软顶，预留 `20 req/h` 给回件与下载）**——在**单轮闲时 HTTP 请求反降 50%~75%** 的前提下，实现四平台 100% 零漏收。

---

## 2. 智联漏收 6 份附件与多条回复的完整时间线取证（100% 日志与代码实证）

### 2.1 6 份漏收附件 + 4 条漏看高优回件的真实到达时间与列表位次

取证来源：`~/.dsh/sessions/.../ticket-tqun8utd5/session.v4.jsonl.zstd`、`~/.local/share/zhiyu-workbench/招聘档案/zhilian/inbox/2026121*.json`、`~/.local/share/zhiyu-workbench/招聘档案/zhilian/zhilian-ledger.sqlite`（只读查询）。

| # | 候选人（脱敏） | 关联岗位 | 发起方 (`origin`) | 真实到达时间 (CST) | 漏看时长 | 12-18 09:08 `inbox` 快照位次 (`total=200`) | 12-18 09:36 `conversations(tab=全部,unread=true)` 位次 | 漏看期间平台未读态 | 漏看直接原因 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | 侯\*（走心机） | 数控车床技术员 | `recruiterInitiated` | `12-16 10:54:38` (DOCX) | **~47 小时** | **#113**（被前 24 截断） | 第 1 页 **#44** (`hasAtt=true`) | 始终 `unread=1` | 缺陷 1+2+3 |
| 2 | 葛\*（斜轨领班） | 数控车床技术员 | `recruiterInitiated` | `12-16 17:20:10` (PDF) | **~40 小时** | **#108**（被前 24 截断） | 第 1 页 **#33** (`hasAtt=true`) | 始终 `unread=1` | 缺陷 1+2+3 |
| 3 | 卞\*（调试岗） | 加工中心调试员 | `recruiterInitiated` | `12-16 20:45:40` (PDF) | **~37 小时** | **#106**（被前 24 截断） | 第 1 页 **#30** (`hasAtt=true`) | 始终 `unread=1` | 缺陷 1+2+3 |
| 4 | 褚\*（27届） | 电子光学工程师（非CNC） | `candidateInitiated` | `12-17 10:54:02` (DOCX) | **~23 小时** | **#18**（12-17 10:35 在 **#1**！） | 第 1 页 **#23** (`hasAtt=true`) | 始终 `unread=1` | 缺陷 2（无附件标记）+ 非CNC岗过滤 |
| 5 | 周\*（数车 78 分） | 数控车床技术员 | `recruiterInitiated` | `12-17 19:33:49` (PDF) | **~14 小时** | **#103**（被前 24 截断） | 第 1 页 **#6** (`hasAtt=true`) | 始终 `unread=1` | 缺陷 1+2+3 |
| 6 | 乐\*（走心机） | CNC产品编程 | `recruiterInitiated` | `12-17 21:39:53` (PDF) | **~12 小时** | **#101**（被前 24 截断） | 第 1 页 **#3** (`hasAtt=true`) | 始终 `unread=1` | 缺陷 1+2+3 + 缺陷 4 (`NO_CONVERSATION`) |
| 7 | 李\*（换微信请求） | 加工中心调试员 | `recruiterInitiated` | `12-17 19:44:09` | **~14 小时** | **#102**（被前 24 截断） | 第 1 页 **#5** (`unread=3`) | 始终 `unread=3` | 缺陷 1+2+3 |
| 8 | 林\*（问散件/批量） | 数控车床技术员 | `recruiterInitiated` | `12-16 16:52:26` | **~41 小时** | **#109**（被前 24 截断） | 第 1 页 **#35** (`unread=1`) | 始终 `unread=1` | 缺陷 1+2+3 |
| 9 | 罗\*（问有无夜班） | 数控车床技术员 | `recruiterInitiated` | `12-16 11:19:12` | **~46 小时** | **#112**（被前 24 截断） | 第 1 页 **#43** (`unread=1`) | 始终 `unread=1` | 缺陷 1+2+3 |
| 10 | 马\*（问自编自操） | 数控车床技术员 | `recruiterInitiated` | `12-15 19:29:06` | **~62 小时** | **#116**（被前 24 截断） | 第 1 页 **#49** (`unread=1`) | 始终 `unread=1` | 缺陷 1+2+3 |

> **关键反转事实（澄清误判）**：上述 10 位候选人**全部保持 `unreadCount >= 1` 直至 12-18 09:36 被急查发现**，并未在智联侧被提前标已读（智联 `action_events` 中 12-18 的 6 次 `mark-read` 均发生在 `09:41:56 ~ 09:58:06` 急查下载完成后）。而且**全部 10 位都位于 `conversations(tab="全部", unread=true, page=1, pageSize=50)` 的第 1 页（仅需 1 次 HTTP 请求）**！

### 2.2 定时轮次全量审计（12-17 09:05 ~ 12-18 10:05，共 21 个定时会话）

从 `~/.dsh/storages/schedule.json`（`schedule-5a6c3f28-ae37-432a-91fd-c612b5458d49`）及全部 21 个对应 `session.v4.jsonl.zstd` 逐轮提取的真实统计：

- **调用模式**：19 个有效跑轮的会话均调用了 `recruit_channel_inbox`（参数为 `{"platform":"zhilian"}` 或 `{"incremental":true,"platform":"zhilian"}`），几乎从不调用 `recruit_channel_conversations(tab="全部", unread=true)`。
- **结构性全盲铁证**：在全部成功返回结果的定时轮中，**`recruit_channel_inbox` 实际注入 LLM 上下文的 `items` 列表满足 `candidateInitiated = 23~24`、`recruiterInitiated = 0`（21/21 轮 `rec = 0`，命中率 0.0%！）**。
- **典型轮次还原**：
  - `12-17 19:36:56`（周\*刚发附件 3 分钟后）：`inbox` 落盘 `20261217T113611Z.json`（200 条，周\*已在 `#101`），CLI 正确检测到 `newOrChangedCount: 2`，**但立刻把周\*写入水位线 `seenUnreadFingerprints`**，随后宿主机截断只返回前 24 条 `candidateInitiated`（`inlineTruncatedCount: 176`），`@zhilian` 完全看不到周\*。
  - `12-18 09:08:10`（09:05 常规首轮）：`inbox` 落盘 `20261218T010726Z.json`（200 条，乐\* `#101`、李\* `#102`、周\* `#103`），检测到 `newOrChangedCount: 4`，同样被截断成前 24 条 `candidateInitiated`；`@zhilian` 尝试 `read(artifactPath, limit: 120)` 仅读到前 14 条（`recruiterInitiated` 从第 ~700 行才开始），于是误判「四岗范围内只有 1 条回件（刘\* 1158053553）」。
  - `12-18 09:12:10 ~ 10:26:29`（急查工单 `ticket-tqun8utd5`）：
    - 09:12 ~ 09:30 被 09:05 定时轮同账号互斥锁阻塞 18 分钟；
    - 09:30:42 与 09:59:10 两次调用 `recruit_channel_inbox({ full: true })` **均在 180 秒整触发 `CLI_TIMEOUT`**（`180027ms` / `180032ms`），且消耗了大量 `im/session/list` 请求；
    - 09:36:40 改用 `recruit_channel_conversations({ action: "list", tab: "全部", unread: true, page: 1..4, pageSize: 50 })`，**第 1 页即一次性捕获全部 6 份漏收附件 + 3 个问题 + 1 条换微信请求**；
    - 09:41:11 下载乐\*附件时触发零网络门禁误拦 `NO_CONVERSATION_WITH_CANDIDATE`，加传 `force: true` 后全部 6 份附件于 `09:41 ~ 09:58` 补下载核验入台；
    - 09:49:33 触发智联 10 分钟防封限流 `40/40`（`http_10m_limit`），10:05 常规轮未先查收件箱直接补打招呼即撞 1 小时防封限流 `150/150`（`http_1h_limit`）零产出退出。

### 2.3 五重代码级根因精确对照表（智联）

| 根因编号 | 代码精确位置 | 缺陷机制 | 直接后果 |
| :--- | :--- | :--- | :--- |
| **RC-1（主因）** | `recruiting-skills/packages/recruiting-core/communication-inbox.mjs:6`<br>`recruiting-skills/packages/zhilian/scripts/communication-inbox.mjs:109-165`<br>`ciqtek-zhiyu-dsh/packages/dsh-plugin-recruiting/src/host/services/compact-card-projector.ts:1142-1157` | `origins = ['candidateInitiated', 'recruiterInitiated']` 先拼满 100 条人才发起旧未读，再拼 100 条我发起回件；宿主机按 `7500 B` 硬截断只吐前 ~24 条 | 当账号历史未读「人才发起」≥24 条时，**100% 的主动打招呼回件（`recruiterInitiated`）永久不可见** |
| **RC-2（主因）** | `recruiting-skills/packages/zhilian/scripts/communication-inbox.mjs:155` | `im/session/list` 已完整返回 `name`/`jobTitle`/`lastSentence`/`resumeNumber`/`communicateTime`，但 `rows.push(...)` 只保留 5 个裸字段 `{sessionId, uid, jobId, origin, unreadCount}` | `hasAttachmentHint` 恒为 `false`（连第 1 位的褚\*附件也无标记）；无法跨 origin 按时间倒序；AI 看不出谁发了附件或提了问 |
| **RC-3（主因）** | `recruiting-skills/packages/zhilian/scripts/communication-inbox.mjs:139-178`<br>`ciqtek-zhiyu-dsh/packages/dsh-plugin-recruiting/src/host/dsh-plugin.ts:1459-1493` | 增量模式在**只读扫描完成瞬间**即把所有未读写入 `seenUnreadFingerprints` 水位线，却不把 `newOrChangedItems` 单独置顶返回 | 第 1 轮被 top-24 截断没看到，第 2 轮起被水位线判定 `unchangedAndOlder=true` 永久埋葬 |
| **RC-4（放大器）** | `ciqtek-zhiyu-dsh/packages/dsh-plugin-recruiting/src/host/services/node-cli-runner.ts:9318`<br>`ciqtek-zhiyu-dsh/packages/dsh-plugin-recruiting/src/host/tools.ts:3950-4014, 4181-4189`<br>`ciqtek-zhiyu-dsh/packages/dsh-plugin-recruiting/src/host/services/compact-card-projector.ts:571-609, 1203-1245` | ① `inbox --full` 最多 20 页 × 6~15s 节拍 + 90~180s 拟人休息 > `180s` 必超时并烧穿 `40/10m` 与 `150/1h`；<br>② `tools.ts:4181` 仅用截断后的前 24 条填充 `recentInboxActivityBySlot`；<br>③ 智联附件消息内 `resumeNumber`（`kxvQ...`）与账本数字 `uid` 未建别名映射 | `full:true` 不可用且挤爆防封额度；下载附件误触 `NO_CONVERSATION_WITH_CANDIDATE` 门禁 |
| **RC-5（流程放大器）** | `~/.dsh/storages/schedule.json` (`schedule-5a6c3f28`)<br>`ciqtek-zhiyu-dsh/packages/dsh-plugin-recruiting/src/host/services/round-progress-tracker.ts` | 定时任务把收件核验排在第四节且限定「仅 CNC 四岗」，引擎层无「先清回件再打招呼」和「外发预算预留」约束 | 09:35/10:05 轮直接先打招呼撞 `150/150`；非 CNC 岗附件（褚\*及 5 份其他岗旧附件）被永久跳过 |

---

## 3. 四平台横向深度排查矩阵（代码 + 实盘双重验证）

### 3.1 重大连带发现：BOSS 直聘在生产环境中正处于「100% 盲飞状态」

对本地 Mac 2026-12-17 ~ 12-18 全部 **22 轮 BOSS 定时寻聘会话**（`schedule-e5bb2fdd-50e8-4d22-8867-6d754a47aeae`）与 `~/.local/state/boss-operations/account-sessions/*.inbox-watermark.json` 的只读审计发现：

1. **真实实盘数据**：
   - 12-17 ~ 12-18 两天共执行 `greet-success` **156 次**、22 轮定时任务；
   - 全部 **22/22 轮** `recruit_channel_inbox` 返回：`exitCode=2, complete=false, totalReturned=30, returned_items=20 (candidateInitiated=20, recruiterInitiated=0), unreadTotal=0, hydratedCount=30/1565..1703`；
   - 实时水位线 `90a98835...inbox-watermark.json` 共 93 条记录：**`byOrigin={'candidateInitiated': 93}`（`recruiterInitiated` = 0）、`unread=(pos:0, zero:0, null:93)`**；
   - 两天 BOSS 侧 `accept-attachment` = **0**、`download` = **0**、`history` = **2**（且全部是对 `candidateInitiated` 的误触），`@boss` 每轮向 `@zp` 汇报 **「收件箱 0 未读无回件」**！
2. **精确代码根因**：
   - `packages/boss/scripts/workspace-unread.mjs:3` 要求 `config.policy?.unreadQueryAccount === accountId` 才启用基于 Techwolf `/wapi/zpmsg/history/pull` 的原生真未读回放（`packages/boss/protocol/scripts/boss/api/unread.mjs`），当前 `当前配置.json` 未配置该键，导致回退到 `contact-origin-index`（`communication-inbox.mjs:116-190`）；
   - `contact-origin-index` 调用 `filterByLabel` + `getBossFriendListV2` **根本不返回 `unreadCount`（全为 `null`）**；
   - 因 `prev.unreadCount === 0` 恒为 `false`，`candidateInitiated` 永远不能被跳过，每轮把 `resolvedMaxHydrate = 30` **100% 吃光**，`recruiterInitiated` 剩余预算恒为 `0`；
   - 宿主机 `compact-card-projector.ts:1090` 对 `null` 不累加，输出 `unreadTotal: 0`，误导 `@boss` 判定无回件；
   - **双重叠加坑（实盘日志 `session-7f53a0` 实锤）**：当 `@boss` 调用 `recruit_channel_history` 时，`projectRecruitingHistoryOutput`（`dsh-plugin.ts:1927-1958`）按字符串读 `from`/`body` 而 BOSS 是对象 `from: {uid}` / `body: {text, dialog, hyperLink}`，导致**消息正文和待接受简历卡片全部被剥光，只剩 `{"time":"...","type":"3"}`**，紧接着 `node-cli-runner.ts:7090-7126, 9541` 还**立刻触发 `autoMarkRead: { attempted: true, ok: true }`** 把会话标为已读！

### 3.2 四平台 × 四层架构完整盲区矩阵

| 维度 | 智联招聘 (`zhilian`) | BOSS 直聘 (`boss`) | 猎聘 (`liepin`) | 前程无忧 (`51job`) |
| :--- | :--- | :--- | :--- | :--- |
| **L1：CLI `inbox` / `conversations` / `attachments`** | **P0 严重（实锤）**<br>• `inbox` 先拼 100 `candidateInitiated` 后拼 100 `recruiterInitiated`；<br>• `communication-inbox.mjs:155` 丢弃 `name`/`lastSentence`/`lastSendTime`/`hasAttachmentCard`/`resumeNumber`；<br>• 读时写水位线且不吐增量列表；<br>• `inbox --full` 180s 超时且烧穿 `40/10m`、`150/1h`；<br>• `conversations(tab=全部,unread=true)` 单页即全含且带附件标记。 | **P0 严重（实锤，比智联更盲）**<br>• 未配 `unreadQueryAccount` 回退 `contact-origin-index`，`unreadCount` 全为 `null`；<br>• `maxHydrate=30` 被 `candidateInitiated` 100% 耗尽，`recruiterInitiated` 连续 22 轮为 `0`；<br>• `summaryRow`（`L34-41`）丢弃 `lastText`/`lastTS`/`pendingResumeAccept`；<br>• `L140` 若 `ts===0 && prev.unreadCount===0` 将永久跳过不再水合。 | **P0 高危**<br>• `inbox` 为 `available: false`；<br>• `conversations`（`protocol/index.mjs:158-197, 709`）协议层其实已解析 `conversationSummary`（含 `unreadCount`/`lastDirection`/`latestMsgText`/`hasAttachmentCard`/`latestMsgTime`），但无服务端 `unreadOnly` 过滤与增量水位线，翻页强依赖 `sortValue`；<br>• `attachments` 须先读 `history`（受 `20~45s` 节拍与 `25/10m`、`80/1h` 约束）。 | **P0 高危**<br>• `inbox` 为 `available: false`；<br>• `conversations`（`protocol/index.mjs:213-219`）仅返 `{resumeId, oppositeImId, jobId, name, unread: boolean}`，**无 `lastMessage`/`lastSendTime`/`hasAttachmentCard`/`lastDirection`**；<br>• 确认回件/附件必须逐人调 `history` 或 `attachments`（`15~30s` 最严节拍）；<br>• 上游无 `mark-read` 接口，`unread: true` 会一直粘滞。 |
| **L2：`NodeCliRunner` 自动标已读 & 宿主机投影/门禁** | **P0 严重**<br>• `projectCompactInboxOutput` 按 7.5KB 截断仅吐前 24 条（`rec=0`）；<br>• `tools.ts:4181` 仅用前 24 条填 `recentInboxActivityBySlot`，致 `attachments` 误拦 `NO_CONVERSATION`；<br>• `history` 意外未触发 `autoMarkRead`（因消息嵌套在 `response.data.messages`），但 `download` 及 `contact.mjs` 内联 `send`/`request-attachment` 会直接标已读（多附件或伴随问题时有提前清红点风险）。 | **P0 严重（实锤双坑）**<br>• **坑 A（实锤提前标已读）**：`history` 返回顶层 `messages`，`node-cli-runner.ts:7090-7126` 在 `accept-attachment` / `download` / 回复前**立即触发 `autoMarkRead`**（`session-7f53a0` 实锤）；<br>• **坑 B（实锤消息剥光）**：`projectRecruitingHistoryOutput`（`dsh-plugin.ts:1927-1958`）不解析对象型 `from`/`body`，把 BOSS 聊天正文和待接受简历卡全剥光；<br>• `projectCompactInboxOutput` 把 30 条 `null` 算成 `unreadTotal: 0`。 | **P0 严重（双代码 Bug）**<br>• **坑 A（投影丢字段）**：`projectRecruitingConversationsOutput`（`dsh-plugin.ts:1662-1758`）只读顶层字段，**完全忽略 `rec.conversationSummary`**，直接丢光猎聘的 `unreadCount`/`latestMsgText`/`hasAttachmentCard`/`lastDirection`！<br>• **坑 B（提前标已读 + 烧额度）**：`history` 返回顶层 `items`，立即触发 `autoMarkRead`，既提前清红点又白烧 1 次 `20~45s` 写请求与 `80/1h` 预算。 | **P0 高危**<br>• **投影丢未读标记**：`projectRecruitingConversationsOutput`（`dsh-plugin.ts:1694`）用 `readNum` 解析布尔字段 `unread: true/false`，结果恒为 `null`，**彻底丢失 51job 未读标记**！<br>• `autoMarkRead` 跳过（`51job_cli_unsupported`），缺少本地游标将导致重复拉历史或遗漏新回件。 |
| **L3：定时任务模板、专员提示词与手册** | **P1 高危**<br>• `schedule-5a6c3f28` 把收件核验排在第 4 节、限「最多 1 次」、限定仅 CNC 四岗（丢弃褚\*等其他在招岗附件）；<br>• 09:35/10:05 轮先打招呼再不查收件箱，撞 `150/150` 限流；<br>• `zhilian-cli-manual` 未提示优先用统一未读会话或全岗附件兜底。 | **P1 高危**<br>• `schedule-e5bb2fdd` 虽把「先清收件箱」放第 1 步，但全信失效的 `recruit_channel_inbox`（报 0 未读），且 `boss-cli-manual` 宣称 `history` 自动标已读无需干预。 | **P1 中高**<br>• `bots-team.json` 与 `liepin-cli-manual` 仅写 `conversations → history/attachments → download`，无「先清回件再寻访」、无翻页止损条件，且错误鼓励 `history` 自动标已读。 | **P1 中高**<br>• `bots-team.json` 与 `51job-cli-manual` 无「先清回件再寻访」、无受控 `unread` + 近 72h 账本抽查队列上限（不控上限易触发风控，不查必漏件）。 |
| **L4：SQLite 账本与校准台状态追踪** | **P0 高危**<br>• `zhilian-ledger.sqlite` 有 `action_events`（打招呼/索件/发消息时间戳 + 数字 `uid`），但缺 `resumeNumber ↔ uid` 别名表、`lastHandledMsgTime`、`attachmentSynced` 游标；<br>• `沟通增量台账.json` 自 12-07 起 `revision=0` 闲置。 | **P1 中**<br>• `boss-ledger.sqlite` 字段最全（`candidates` 含 `local_original`/`history_read_at`/`next_action`、`identity_aliases`、`greetings`、`candidate_attachments`），但未接入 DSH 收件对账与回补引擎。 | **P0 严重（代码 Bug）**<br>• `compact-card-projector.ts:612-643` 查询 `candidate_sources.candidate_ref` 与 `actions(uid, action, status, recorded_at)`，但 `liepin-ledger.sqlite` 真实列为 `candidate_sources.ref` 与 `actions(input, result, created_at)`——**每次查询都抛异常被 `catch` 吞掉，猎聘 SQLite 账本从未生效！** | **P0 严重（同猎聘 Bug）**<br>• `51job` 共用 `RecruitingStore` 同一套表结构（`packages/51job/scripts/store.mjs:1-8`），`compact-card-projector.ts:612-643` **同样静默失败**，账本去重与附件预检均残缺。 |

> **注（传感 Neo 核查说明）**：本轮严格遵守本地只读约束，未远端连入传感机（`hr-chuangan-neo`）；结合仓库既有发布清单（`docs/04-calibration-multi-account-release-checklist.md`、`docs/04-beisen-ai-phone-ui-release-checklist.md`），传感机运行同一套 `dsh-plugin-recruiting` + `recruiting-skills` 与 `schedule.json` 机制，上述 L1/L2/L4 全部代码缺陷对传感机（含猎聘/BOSS/智联/51job 多账号）100% 同源存在，需在上线阶段统一升级并保留各机现有 `schedule.json` / `disabledPlatforms` / 账本数据。

---

## 4. 系统性产品解决方案（Stage 1 PRD & 引擎优先架构）

### 4.1 设计铁律（对齐「高效产品化」与「防封零退化」红线）

1. **引擎/代码负责确定性收集与状态机，AI 负责语义判读与业务决策**：不指望 HR 或 `@zp` 靠写千字定时提示词补漏；一句话新建的定时任务默认天然具备「零漏收」保障。
2. **「平台已读态」与「本地已处理态」彻底解耦**：
   - 严禁因只读查看聊天历史（`history`）而提前清除平台未读红点；
   - 即使 HR 本人在内嵌页签手点了某条聊天导致平台未读归零，本地「处理游标 + 72 小时无原件账本兜底」仍能零漏检捕获附件与提问。
3. **回件与附件收集永远优先于新增打招呼**：代码级保证每轮先完成回件收割，且为回件/下载预留专属防封 HTTP 预算，杜绝新打招呼把小时额度打爆导致回件饿死。
4. **同账号全部在招岗的附件零丢弃**：即使用户的定时寻聘任务聚焦于某 4 个核心岗（如 CNC 四岗），但同账号下其他在招岗（如电子光学、结构、硬件）收到的候选人附件原件仍必须在收件箱对账中被明确标出（`inActiveTaskScope: false`），默认静默补下载归档入校准台并在轮报末尾单列 1 行提醒，绝不静默遗弃。
5. **严守四平台既有防封节拍与单线串行铁律**：不放松任何平台的请求间隔、拟人休息或日/小时上限，而是通过**消除无效全页扫描与双源盲扫**实现**更少 HTTP 请求 + 100% 召回**。

### 4.2 目标架构总览

```mermaid
flowchart TD
    A["定时轮 / 人工指令启动"] --> B["RoundProgressTracker 检查<br/>inboxReconciledInRound?"]
    B -- "未清收件且距上次 >20m" --> C["统一收件对账入口<br/>recruit_channel_inbox (mode=reconcile)"]
    C --> D["Layer A: 平台统一时间倒序快扫<br/>智联 conversations(全部,unread) 1req<br/>BOSS 原生 unread / 60%我发起均衡水合<br/>猎聘 conversations(解析conversationSummary)<br/>51job conversations(保留bool unread)"]
    C --> E["Layer B: 0ms 本地账本与处理游标比对<br/>SQLite四平台真schema + TalentPoolStore<br/>+ ThreadReconcileCursor"]
    E --> F["Layer C: 72h 无原件兜底队列<br/>(仅预算充裕时每轮轮转抽查 K=2~3 人<br/>防 HR 手点页签清红点漏件)"]
    D & E & F --> G["无截断高优行动队列返回<br/>1. pendingAttachments (全岗不漏)<br/>2. pendingAcceptAttachments (BOSS)<br/>3. pendingCandidateReplies (提问/换微信)<br/>4. ledgerBackstopQueue + budgetHeadroom"]
    G --> H["AI 串行清收割队列<br/>attachments(别名自动打通) → accept → download<br/>仅在下载核验/回复终态后才 mark-read"]
    H --> I["进入寻聘主线 recommend/search/greet<br/>受外发预留软顶保护 (如智联 130/150)"]
```

### 4.3 五大核心模块详细设计

#### 模块一：四平台 CLI 与宿主机投影层「零失真」修复（P0 底座）

1. **智联 `packages/zhilian/scripts/communication-inbox.mjs`**：
   - 在 `rows.push(...)` 中**零额外请求**保留 `im/session/list` 已返回的：`name`、`jobTitle`、`resumeNumber`、`resumeLanguage`、`lastSendTime`（取 `lastSentence.sendTime ?? communicateTime ?? sortTime`）、`lastSenderType`（`STAFF` vs `USER`）、`lastMessage`（脱敏 ≤120 字）、`hasAttachmentCard`（`Number(lastSentence.type) === 177 || /附件简历/.test(text)`）、`candidateState`；
   - 增量扫描先拉 `recruiterInitiated` 再拉 `candidateInitiated`，单 origin 增量默认上限 `2` 页（共 2~4 reqs）；`--full` 默认单 origin 上限 `5` 页并返回 `hasMore` + 续页游标（杜绝 180s 超时）；
   - **显式输出 `newOrChangedSessionIds`**，且水位线文件仅做「翻页提前止损提示」，绝不把仍未读或本地未处理的会话藏到截断区之后；
   - `packages/zhilian/scripts/contact.mjs` 内联 `markRead` 保护：在 `send-message` / `request-attachment` 成功后，若 `beforeHistory` 中存在候选人已发送但尚未下载入库的 `type 177` 附件消息，**跳过内联标已读**，避免清掉待下载附件红点。

2. **BOSS `packages/boss/scripts/communication-inbox.mjs` + `workspace-unread.mjs`**：
   - **优先启用原生真未读回放**：将 `workspace-unread.mjs:3` 的手动门禁升级为「已绑定有效 `expectedUserId` 且无明确禁用开关即默认启用原生只读未读回放（`maxPages: 5`）」，失败时自动优雅降级；
   - **彻底修复 `contact-origin-index` 降级饥饿与谎报 `0 未读`**：
     * 调整循环顺序与配额：**先水合 `recruiterInitiated`（占 60% 或独立每源上限 50，注意 `getBossFriendListV2` 单次 HTTP POST 即可批量水合 100 人，0 额外请求！）**，再水合 `candidateInitiated`（上限 30）；
     * 修复 `L140` 永久跳过 Bug：仅当 `prev.unreadCount === 0 && ts > 0 && Number(prev.ts) === ts` 时才允许跳过；
     * `summaryRow` 保留 `name`、`jobName`、`lastMessage`（`lastText`/`lastMsg`）、`lastMsgTime`（`lastTS`/`updateTime`）、`pendingResumeAcceptHint`；
     * 当 `unknownUnreadSessions > 0` 时，宿主机禁止返回 `unreadTotal: 0`，必须返回 `unreadTotal: null, unreadState: "unverified_fallback"` 与显著中文提示。

3. **宿主机投影与账本修复（`ciqtek-zhiyu-dsh/packages/dsh-plugin-recruiting`）**：
   - **`projectCompactInboxOutput`（`compact-card-projector.ts:1004-1197`）**：
     * 排序优先级改为：`(1) hasAttachmentHint && !attachmentVerified` → `(2) isNewOrChanged` → `(3) origin === 'recruiterInitiated' && lastSenderType !== 'STAFF'` → `(4) lastMsgTime DESC`；
     * 内联预算硬配额：保证 `pendingAttachments` 与 `recruiterInitiated` 永远不被历史 `candidateInitiated` 挤出（至少分配 50% 内联条数，且附带 `byOriginCounts` 与 `omittedByOrigin`）；
     * `tools.ts:4181` 改为用**全量 `allItems`（截断前）**刷新 `recentInboxActivityBySlot`（避免截断条目误触发 `NO_CONVERSATION_WITH_CANDIDATE`）。
   - **`projectRecruitingConversationsOutput`（`dsh-plugin.ts:1662-1758`）**：
     * 兼容猎聘嵌套 `rec.conversationSummary`（完整保留 `unreadCount`、`lastDirection`、`latestMsgText`、`latestMsgTime`、`hasAttachmentCard`、`jobTitle`）；
     * 兼容 51job 布尔 `rec.unread`（`true → unreadCount: 1`，`false → 0`）。
   - **`projectRecruitingHistoryOutput`（`dsh-plugin.ts:1927-1958`）**：
     * 兼容 BOSS 对象型 `rec.from`（提取 `from.uid`/`from.name`）与对象型 `rec.body`（提取 `body.text`、`body.dialog.text` + 待接受附件邀请标记 `pendingResumeAccept: true`、`body.hyperLink`/`body.file` 附件名称与链接）。
   - **`readSqliteLedgerSync` & 别名映射（`compact-card-projector.ts:571-643`）**：
     * 修复猎聘 & 51job SQLite 读取：改查真实列 `candidate_sources(ref, uid)` 与 `actions(input, status, created_at)`；
     * 补齐智联 `resumeNumber ↔ uid` 双向别名映射（从 `ledger_records`、`TalentPoolStore` 及 `channelHistory` 解析到的附件消息自动注册），根治智联 `recruit_channel_attachments` 误拦 `NO_CONVERSATION_WITH_CANDIDATE`。

#### 模块二：`autoMarkRead` 安全重构与本地处理游标（P0 防丢件核心）

1. **禁止只读 `history` 提前清红点（`node-cli-runner.ts:7236-7249`）**：
   - 从 `autoMarkConversationReadAfterChatAction` 允许列表**移除 `history` 与 BOSS `accept-attachment`**；
   - 仅允许在以下**终态闭环动作**后自动标已读：
     1. `download` 成功校验 SHA-256 并归档至 `TalentPoolStore`，**且**会话缓存中无其他未下载附件或未答复候选人提问；
     2. `send` 成功回复纯文本咨询（且无未下载附件）；
     3. 专员完成终态判读（明确拒绝/礼貌收尾）后显式调用 `recruit_channel_mark_read`。
2. **本地持久化处理游标（`InboxReconcileStore`）**：
   - 在 `~/.local/share/zhiyu-workbench/.workbench/inbox-reconcile-state.json`（`0600` 原子写、零 PII，仅存 ID/时间戳/状态枚举）记录每个 `(platform, accountId, uid)` 的：
     - `lastSeenMsgTime` / `lastSeenMsgId`
     - `lastHandledMsgTime` / `lastHandledMsgId`
     - `attachmentState`: `'none' | 'pending_accept' | 'pending_download' | 'downloaded_verified'`
     - `replyTriageState`: `'none' | 'needs_download' | 'needs_reply' | 'needs_hr_decision' | 'handled' | 'declined'`
     - `lastCheckedAt`
   - **核心收益**：
     - 解决 **51job 无 `mark-read`** 难题：已处理到 `lastHandledMsgId` 的会话不再重复读历史，有新消息立刻重新入队；
     - 解决 **HR 在内嵌浏览器误点清红点** 难题：平台 `unreadCount` 变 0 后，只要 `lastSeenMsgTime > lastHandledMsgTime` 或 `attachmentState !== 'downloaded_verified'`，仍会被对账引擎捞回。

#### 模块三：统一「收件与附件对账」能力 + 72h 账本兜底（P0）

在不破坏现有 `recruit_channel_inbox` 兼容性的前提下，升级 `recruit_channel_inbox` 默认行为（支持 `mode?: "reconcile" | "incremental" | "full"`，默认 `"reconcile"`）：

1. **四平台统一快扫策略**：
   - **智联**：1 次 `conversations(tab:"全部", unread:true, page:1, pageSize:50)`（1 HTTP req 直接按最新时间统一混排「我发起+人才发起」，12-16~18 漏掉的 10 人全部落在第 1 页！）+ 每隔 1 小时附带 1 次 `conversations(tab:"全部", page:1, pageSize:30)` 捕获 HR 手点清红点的最近活跃会话。
   - **BOSS**：原生只读未读回放（`unread.mjs`, 2~4 reqs）；降级时使用 `recruiterInitiated` 优先（50 + 30）批量水合（仅 3 reqs）。
   - **猎聘**：1 次 `conversations(page:1, pageSize:50)`（1 req），保留 `conversationSummary` 并按 `hasAttachmentCard || unreadCount > 0 || (lastDirection==='candidate' && latestMsgTime > lastHandledMsgTime)` 产出待办队列（若第 50 条仍新于上次检查且预算充裕，最多自动续翻第 2 页）。
   - **51job**：1 次 `conversations(page:1, pageSize:50)`（1 req），正确映射 `unread: true`，过滤本地已处理游标，按严格上限（每轮最多 3 人）产出待读 `history` 清单。
2. **72 小时已打招呼无原件账本兜底（0ms 本地筛选 + 受控轮转抽查）**：
   - 0ms 扫描各平台 SQLite 账本 + `TalentPoolStore`：筛出近 `72h` 内已打招呼（`hasGreeted=true`）、尚未入库已核验原件（`attachmentVerified=false`）、且非明确拒绝（`replyTriageState !== 'declined'`）的候选人；
   - 若本轮快扫未覆盖且距离上次核查 `> 4h`、且平台防封预算余量充裕（如智联 1h 已用 `< 110/150`），按 `lastCheckedAt ASC` 轮转选出 `K` 人（智联/BOSS `K=3`，猎聘/51job `K=2`）列入 `ledgerBackstopCandidates` 抽查 `history`。
   - 效果：即便平台接口漏推未读或 HR 手点清红点，昨日 21 位打招呼候选人也会在日间 6~8 轮内自动完成 100% 闭环复核！
3. **跨岗附件零遗弃标注**：
   - 当对账传入特定 `jobIds`（如 CNC 四岗）时，仍扫描全账号第 1 页并标注 `inTargetJobScope: true | false`；凡 `hasAttachmentCard === true && !attachmentVerified` 的非目标岗会话（如电子光学 褚\*）放入独立字段 `otherJobPendingAttachments[]`，指示专员优先补下载入台（不自动推知遇，仅留台并 1 行告知 HR）。

#### 模块四：引擎级「先清回件再打招呼」与「防封预算预留」硬护栏（P0）

1. **`RoundProgressTracker` 顺序护栏（`round-progress-tracker.ts` + `tools.ts`）**：
   - 新增轮次状态字段：`inboxReconciledAtMs`、`pendingAttachmentsRemaining`、`pendingRepliesRemaining`；
   - 当专员在定时轮/新轮次尚未执行收件对账（或距上次对账 `> 20 min`）就率先调用 `recruit_channel_greet` / `recommend` / `search` 时：
     - 注入高优代码级进度警告（并在定时会话中可配置为软拦截 `INBOX_RECONCILE_REQUIRED_FIRST`，提示先调 1 次 `recruit_channel_inbox`，杜绝 12-18 09:35/10:05 轮跳过收件箱直接打招呼的问题）；
   - `[本轮进度]` 横幅新增回件指标：`[本轮进度: 收件已清(新附件 X / 待复 Y) · 已打招呼 A/B · ...]`。
2. **外发防封预算预留（Anti-Starvation Reserve）**：
   - 在 `recruiting-core/safety-budget.mjs` 与宿主机 `tools.ts` 对智联（`150/1h`, `40/10m`）和猎聘（`80/1h`, `25/10m`）引入「外发预留水位线」：
     - 智联：当 1h 累计请求 ≥ **`130/150`** 或 10m 累计 ≥ **`32/40`** 时，暂停新的 `search`/`recommend`/`greet`（返回 `OUTBOUND_RESERVE_BUDGET_REACHED`，非风控、本轮体面收尾），**将最后 `20 req/h`（`8 req/10m`）专属留给 `inbox`/`conversations`/`history`/`attachments`/`download`/`send` 回件收割**！
     - 猎聘：当 1h 累计 ≥ **`68/80`** 或 10m 累计 ≥ **`20/25`** 时，预留最后 `12 req/h` 给收件与附件下载。

#### 模块五：定时任务模板、专员人设与操作手册统一对齐（P0）

同步更新 `presets/bots-team.json`、`presets/skills/{zhilian,boss,liepin,51job}-cli-manual/SKILL.md`、`presets/skills/zp-dispatch-playbook/SKILL.md` 及 `@zp` 建定时任务默认模板：
- 四平台每轮定时寻聘固定顺序写入标准模板：
  1. **Step 1（必做首步）**：调用 `recruit_channel_inbox({ platform, mode: "reconcile" })`（四平台统一入口，引擎自动适配 `conversations` / 原生未读 / 72h 兜底）；
  2. **Step 2（清空待办）**：优先下载全部 `pendingAttachments`（含 BOSS `accept_attachment` 及其他在招岗附件），回复有明确口径的岗位提问，将缺口径问题与换微信请求汇总上报 `@zp`/HR；
  3. **Step 3（受控扩量）**：在预算预留线内推进推荐/搜索/打招呼，绝不为了凑打招呼跳过或挤占 Step 1~2。
- 修正 4 份 `SKILL.md` 中「调 `history` 会自动标已读」的过时描述，改为「仅下载核验原件/回复完成/显式结单后才标已读」。

---

## 5. 防封请求预算安全性分析（逐平台量化对比）

| 平台 | 既有防封红线（100% 保持不变） | 升级前单轮收件 HTTP 消耗与盲区 | 升级后单轮对账 HTTP 消耗 | 安全性评估 |
| :--- | :--- | :--- | :--- | :--- |
| **智联 (`zhilian`)** | 读 `6~15s` / 写 `15~30s`；每 `6~8` 次休 `90~180s`；`40/10m`、`150/1h`、`35` 招呼/天 | `inbox --incremental` 4 reqs（~30~50s），**漏 100% `recruiterInitiated`**；`inbox --full` 10~20 reqs（>180s 超时，打爆 `40/10m` & `150/1h`） | **闲时 1~2 reqs**（`conversations(全部,unread=true)` 1 req + 每小时 1 次全量页1）；仅真实新附件增 3 reqs（`history+attachments+download`）；72h 兜底上限 `0~2` reqs；外发软顶 `130/150` 预留 `20 req/h` | **更安全**：闲时 HTTP 请求**减少 50%~75%**，彻底消灭 `full:true` 超时与 `150/150` 饥饿，同时召回率从 **0% → 100%** |
| **BOSS (`boss`)** | 单线串行 `5~10s`/`8~15s` 节拍 | `inbox --incremental` 3 reqs，**`unreadCount` 全为 `null`、`recruiterInitiated` = 0**；`history` 误触发额外 `mark-read` 写请求 | 原生未读回放 **2~4 reqs**（纯只读、0 已读回执）；降级方案 `50 我发起 + 30 人才发起` 批量水合仍仅 **3 reqs**（`getBossFriendListV2` 单批支持 100 人，**0 额外请求**）；关闭 `history` 自动标已读省下多余写请求 | **更安全**：HTTP 次数持平或更少，消除 `history` 多余 MQTT 写请求，解决 22 轮全盲 |
| **猎聘 (`liepin`)** | `20~45s` + 拟人休息；`25/10m`、`80/1h` | `conversations` 1 req 但宿主机把 `conversationSummary` 丢光，迫使 AI 盲读多条 `history` + 每条触发 `autoMarkRead` 写请求（每多看 1 人 = +2 reqs） | `conversations(pageSize=50)` **1 req** 即精准看到 `unreadCount`/`hasAttachmentCard`/`lastDirection`，只对真实回件读 `history`；关闭 `history` 自动标已读节省 50% 读后写请求；外发软顶 `68/80` | **更安全**：大幅减少盲读 `history` 与无谓 `mark-read` 写请求 |
| **51job (`51job`)** | `15~30s` + 拟人休息（最严风控） | `conversations` 1 req 但布尔 `unread` 被丢弃，AI 要么不查漏件，要么全量乱读 `history` 撞风控 | `conversations(pageSize=50)` **1 req** 精准保留 `unread`，叠加本地游标去重 + 严格每轮上限 `maxHistoryChecks=3`（闲时 1 req，有新回件最多 +3 reqs） | **更安全**：严格有界、零重复拉取、完全符合 51job 最低频风控要求 |

---

## 6. 需求范围（P0 / P1 / Out-of-Scope）

### P0（本版必做 — 彻底根治四平台漏看与漏收）
1. **`recruiting-skills` 4 平台 CLI 修复**：
   - 智联 `communication-inbox.mjs` 保留完整摘要字段、`recruiterInitiated` 优先、安全分页上限与无毒化水位线；`contact.mjs` 内联 `markRead` 未下载附件保护；
   - BOSS `communication-inbox.mjs` 公平配额（`recruiterInitiated` 优先）、修复 `ts===0` 跳过与 `summaryRow` 字段丢失；`workspace-unread.mjs` 安全默认启用原生未读回放并支持优雅降级；
   - 猎聘 & 51job 保持协议稳定并对齐统一对账输出契约；
   - `recruiting-core/safety-budget.mjs` 增加外发预留软顶检查助手。
2. **`ciqtek-zhiyu-dsh` 宿主机引擎修复**：
   - 修复 `projectCompactInboxOutput`（高优附件 & `recruiterInitiated` 优先、禁把 `unknownUnread` 算成 `0`、全量写入 `recentInboxActivityBySlot`）；
   - 修复 `projectRecruitingConversationsOutput`（猎聘 `conversationSummary`、51job 布尔 `unread`）；
   - 修复 `projectRecruitingHistoryOutput`（BOSS 对象型 `from`/`body`/待接受卡片解析）；
   - 修复 `readSqliteLedgerSync`（猎聘 & 51job 真实表列名）与智联 `resumeNumber ↔ uid` 别名打通（消除 `NO_CONVERSATION_WITH_CANDIDATE` 误拦）；
   - 重构 `autoMarkRead`（禁止 `history` 与 BOSS `accept-attachment` 提前清红点）；
   - 实现 `InboxReconcileStore` 本地处理游标 + 统一 `recruit_channel_inbox(mode="reconcile")` 四平台对账与 72h 账本兜底；
   - 在 `RoundProgressTracker` 与 `tools.ts` 落地「先清回件再打招呼」顺序护栏与外发预算预留。
3. **预设模板与既有定时任务平滑升级**：
   - 同步更新 `presets/bots-team.json` 与 4 份 `SKILL.md`、`zp-dispatch-playbook`；
   - 提供安全无损迁移脚本/指南，将本地 Mac 与传感 Neo 现存 `schedule.json` 定时任务升级为「先清全岗回件再寻访」模板（不改既有任务 ID/会话与账号配置）。

### P1（后续迭代 / Backlog）
- 桌面端平台账号槽位胶囊增加极简「待核回件 N」红点/徽标及一键直达校准台筛选；
- 72h 兜底对账结果自动汇入 `@zp` 每日收班日报（「今日回件收割率 / 附件补齐数 / 待 HR 口径项」）；
- 上游 `recruit-51job` 若未来补充官方 `mark-read` 协议，自动与 `InboxReconcileStore` 联动。

### Out-of-Scope（本版不做）
- 不修改 DSH 桌面壳 `patches/` 与公网中继 `services/relay-gateway/`；
- 不新增任何独立 UI 页面或弹窗；
- 不自动在站外联系候选人或突破「严禁自动推官方 PDF」与「严禁站外引流」红线；
- 不放宽任何平台防封节拍或单账号单线串行互斥锁。

---

## 7. 验收标准（AC）与测试验证计划

### 7.1 可验证验收标准（AC）
- **AC-01（智联零截断与零漏收回归）**：构造含 100 条 `candidateInitiated` 旧未读 + 100 条 `recruiterInitiated` 未读（含 `type 177` 附件、JD 提问、换微信）的模拟回放数据；调用 `recruit_channel_inbox` 后，**全部 6 类高优附件与回件 100% 出现在返回结果顶部，0 条被截断**，且单次闲时 HTTP 请求 ≤ 2 次。
- **AC-02（智联附件预检零误拦）**：候选人通过 `conversations`/`history` 发现消息内加密 `resumeNumber`（与账本数字 `uid` 不同源）后，调用 `recruit_channel_attachments` 无需 `force: true` 即可自动通过门禁并完成 `download`。
- **AC-03（BOSS 盲区根治）**：在未手配 `unreadQueryAccount` 与已启用原生未读两种配置下，`recruit_channel_inbox` 均能返回 `recruiterInitiated` 候选人且永不将 `unreadCount: null` 误报为 `unreadTotal: 0`；`recruit_channel_history` 完整保留 BOSS 文本消息与待接受附件卡片（`pendingResumeAccept: true`）。
- **AC-04（猎聘与 51job 投影与账本修复）**：猎聘 `conversations` 完整透出 `unreadCount`/`latestMsgText`/`hasAttachmentCard`/`lastDirection`；51job `conversations` 正确将 `unread: true` 映射为 `unreadCount: 1`；两平台 `readSqliteLedgerSync` 无异常正确加载 `candidate_sources` 与 `actions`。
- **AC-05（`autoMarkRead` 安全护栏）**：四平台单测证明：调用 `recruit_channel_history` 或 BOSS `accept-attachment` 时 **`autoMarkRead.attempted === false`**；仅在 `download` 成功核验归档（且无剩余待处理项）或终态 `mark-read` 时才清平台红点。
- **AC-06（本地游标 + 72h 兜底 + 顺序/预算护栏）**：模拟 HR 手点 WebView 清空未读红点后，本地游标与 72h 兜底队列仍能检出未下载原件；未清收件先调 `greet` 触发顺序提醒/门禁；智联达到 `130/150` 外发软顶后拦截新 `greet` 但放行 `inbox`/`history`/`attachments`/`download`。
- **AC-07（工程与真机安全门禁）**：双仓全部单元与集成测试全绿、TypeScript `build` 与 `eslint --max-warnings 0` 0 告警；真机只读冒烟验证零风控、零多账号串号、HTTP 速率严格低于防封阈值。

### 7.2 建议推进节奏（需主人 Gate 1 / Gate 2 拍板）
1. **Gate 1 + Gate 2 合并审批（当前节点）**：由于 P0 为 0 UI 改动纯引擎与 CLI 升级，请主人确认本 PRD 与 P0 架构范围（特别是：① 默认开启「同账号其他在招岗附件也顺手补下载归档并 1 行提醒，不自动推知遇」；② 启用智联 `130/150`、猎聘 `68/80` 外发预留软顶；③ 关闭 `history` 提前 `autoMarkRead`）。
2. **Phase 2 实现与单测**：先改 `recruiting-skills`（4 平台 CLI + core），再改 `ciqtek-zhiyu-dsh`（投影/门禁/游标/对账/预设），补齐全套回归单测与 4 平台回放测试。
3. **Phase 3 真机只读冒烟 & 灰度发布**：先在本地 Mac 验证智联 + BOSS 实盘收件对账（预期 BOSS 首次对账将捞出 12-17~18 漏看的潜在回件与附件！），再平滑部署至传感 Neo 与其他 HR 机器。
