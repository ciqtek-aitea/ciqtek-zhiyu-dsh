# Item #192（模块 B）Stage 1 + Stage 2 根因深挖与技术方案设计：专员卡点全链路实时上报与 `@zp` 活跃会话必达闭环

> **状态**：待 Gate 1 / Gate 2 审批（本轮只读深挖与方案设计，未改动任何业务代码）
> **目标架构**：严格保持「**用户 ↔ 招聘总控（`@zp`） ↔ 各平台子专员（`@boss` / `@zhilian` / `@liepin` / `@job51` / `@beisen`）**」单入口协同架构，彻底消除「子专员遇卡点漏报」「`@zp` 吞报（`NO_REPLY`）」「旧会话/旧子话题路由黑洞」「切页无感知」四大断层。

---

## 一、背景、核心需求与成功标准（Stage 1 PRD）

### 1.1 核心需求
1. **单入口协同不变**：招聘总控（`@zp`）统一向各平台子专员分发任务；用户始终只需面向 `@zp` 指挥与接收反馈，不被底层多专员杂音割裂。
2. **子专员 → `@zp` 必达**：子专员执行任务期间，一旦遇到任何：
   - **平台风险**：安全验证墙、滑块/验证码、风控锁（`ACCOUNT_ON_HOLD` / `*_RISK_BLOCKED` / `*_PLATFORM_PAUSED` / `PLATFORM_STOPPED`）、频控限流（429）；
   - **平台琐事与异常**：登录态失效（四平台掉线 / 北森个人态过期 / 知遇 OneID 未授权）、残留/中断写锁（`account.lock` / `ACCOUNT_LOCK_PRESENT` / `UNRESOLVED_REQUESTS` / `EXTERNAL_ACTION_UNKNOWN`）、商业额度耗尽、网络/模型断链（如 `ENOTFOUND`）、工具参数错误、进程异常退出或静默未上报；
   - **需用户拍板的问题**：同平台多账号归属歧义（`ACCOUNT_DISAMBIGUATION_REQUIRED`）、重名面试官、部分候选人缺附件原件是否先推、北森 HITL-2 外发通知/入职确认；
   一律 **0 重试停手并第一时间上报 `@zp`**，同时由宿主机代码级兜底，确保即便专员进程崩溃或忘调工具也 **≤ 5 秒** 自动唤醒 `@zp`。
3. **`@zp` → 用户当前活跃主会话必达**：
   - 即使「总控统一回复」已开启且多路并行任务尚未跑齐，`@zp` 收到任何 `blocked` / `question` / `failed` / 平台锁卡点时享有 **「卡点熔断特权」**——**严禁输出 `NO_REPLY`**，必须立即在**用户当前正在使用的 `@zp` 活跃主对话**中用 3~5 行醒目 HR 业务人话主动提醒用户，绝不能埋进过期旧会话或旧子话题。
4. **非侵入式切页可视提醒**：
   - 当用户此刻正在「校准台 / 知遇 / 猎聘 / BOSS / 智联 / 51job / 北森 / 其他 Bot / 其他应用」而非 `@zp` 聊天页时，DSH 面板顶部浮现轻量非阻塞卡点提示条 + 左侧 `@zp` 行亮起未读红点 + 窗口失焦时可选触发 macOS 系统通知，一键直达 `@zp` 对话（及对应平台处理页）。

### 1.2 核心验收指标（AC）
- **AC1（子专员正常报卡点）**：`@boss` 在多路并行（如 `@zhilian` 同时运行）中调用 `bot_send_message(status: "blocked")` → **≤ 5 秒** 内 `@zp` 在**当前活跃主会话**主动发出人话提醒（不等待 `@zhilian`、不输出 `NO_REPLY`、不落入旧子话题）。
- **AC2（跨会话/旧子话题工单）**：复现 `tzhkaptqk` 场景（工单创建于旧 discussion / 旧 session，后用户切到新主会话继续交互）→ 专员报 `blocked`/`question`/`failed` 后，**≤ 5 秒** 内 `@zp` 在新主会话 `panel:<currentSessionId>`（无 `topic` 字段）主动发出提醒，且用户直接回复「验证过了，继续」即可由 `@zp` 续跑原工单。
- **AC3（无 `bot_send_message` 静默故障兜底）**：模拟专员触发 `platform-stop.json`、`account.lock`、`ENOTFOUND` 写进 `tickets.json.error`、或工具崩溃未调 `bot_send_message` → **≤ 5 秒** 内 `SpecialistBlockerWatcher` 自动唤醒 `@zp` 主会话向 HR 汇报卡点。
- **AC4（切页可见性与自动消退）**：用户在「校准台 / 知遇 / BOSS」或切到其他 App 时触发卡点 → 顶部提示条 + `@zp` 未读红点（失焦时 + macOS 通知）立即可见，点击一键回到 `@zp`；解除暂停/清锁/续跑后提示自动消退。
- **AC5（防重与零串扰）**：同一卡点 5 分钟内不重复刷屏；重启 DSH 不重放历史失败工单；严格隔离销售提成域（`commission`）与外部钉钉用人部门会话（`[DINGTALK_HM_SESSION]`）；与 Item #182 故障哨兵并行不阻塞。

---

## 二、现场实证与根因深挖（代码级逐行溯源）

本轮对 `~/.dsh/profiles/desktop/node_modules/@kadaliao/dsh-bots/`（`index.js`、`client.js`、`lib/tickets.mjs`、`lib/threads.mjs`、`lib/discussions.mjs`、`lib/channels.mjs`、`lib/prompt.mjs`、`lib/store.mjs`、`lib/watchdog.mjs`）、`~/.dsh/cache/bots/` 现场数据以及 `packages/dsh-plugin-recruiting/` 进行了全量只读剖析，确认 **4 个相互叠加的真实根因**：

### 2.1 根因一（核心）：`@kadaliao/dsh-bots` 跨会话 / 旧 Discussion 路由黑洞（`tzhkaptqk` 现场 100% 复现）

通过核验 `~/.dsh/cache/bots/tickets.json`、`discussions.json`、`bots.json` 与 `messages.jsonl`（第 347–393 行），还原出 14:04:55 事件涉及 **3 个不同的 Harness Session**：

| 角色 | Session ID | 说明 |
| :--- | :--- | :--- |
| 旧主会话 | `session-05f4f692-82b8-4ed4-993f-f7d288efb729` | 10:14 产生根消息 `msg-mxics35i7vmc7`（「已停…」） |
| **旧 Discussion 分叉会话** | `session-a2223538-8256-45a0-8062-e3fc88b45a93` | 10:50 用户点击回复 `msg-mxics35i7vmc7`（「继续任务」），`threadSend()` 创建的分叉会话，key = `panel:session-05f4f692...:msg-mxics35i7vmc7` |
| **用户当前活跃主会话** | `session-5a8d0f33-cb2b-4f6a-a620-041454dab2e4` | `bots.json` 中 `@zp` 当前 `sessionId`；11:23–14:58 用户一直在该主会话与 `@zp` 对话 |

工单 `tzhkaptqk` 在 `tickets.json` 中保存的路由元数据如下：
```json
{
  "id": "tzhkaptqk",
  "requester": {
    "kind": "session",
    "sessionId": "session-a2223538-8256-45a0-8062-e3fc88b45a93",
    "botId": "bot-mxegf4u5a8de4"
  },
  "origin": {
    "threadKey": "panel:session-05f4f692-82b8-4ed4-993f-f7d288efb729:msg-mxics35i7vmc7",
    "who": "the user"
  },
  "relay": true
}
```

其在 `@kadaliao/dsh-bots` 内部触发了 **双重路由陷阱**：

1. **陷阱 1A — 主会话续写工单不迁移归属，`requesterAgent()` 执意唤醒旧 Discussion 会话**：
   - 14:03:07 用户在当前主会话 `session-5a8d0f33...` 发消息「已经解锁了」，`@zp` 调用 `bot_send_message(ticket: "tzhkaptqk")` 续跑工单；
   - 在 `index.js:5033-5039`，`appendToTicket()` **仅当调用方是 discussion 且 `reportsGoDirect(next)` 为真时才更新 `showIn`**；在 `report_to: "me"`（`relay: true`）且主会话续写时，**完全不更新 `t.requester.sessionId` 和 `t.origin.threadKey`**；
   - 14:04:55 `@boss` 上报 `status: "blocked"`，`reportTicket()`（`index.js:3035`）调用 `notifyRequester()` → `requesterAgent(t)`（`index.js:2816-2820`）：
     ```js
     // index.js:2816-2820
     const asked = discussions.bySession(r.sessionId);
     if (bot && asked?.botId === bot.id) return (await reopenDiscussion(asked)) ?? agentOf(bot);
     if (bot && bot.sessionId !== r.sessionId) return agentOf(bot);
     ```
     由于 `r.sessionId` 命中了 `discussions.bySession("session-a2223538...")`，`dsh-bots` **直接重新打开并唤醒了旧的 Discussion 会话 `session-a2223538...`**，彻底绕过了 `@zp` 的当前活跃主会话 `session-5a8d0f33...`！

2. **陷阱 1B — 即使唤醒了新主会话，陈旧的 `t.origin.threadKey` 仍会把 `@zp` 回复打上旧 `topic` 标签**：
   - 当中继消息 `bots:report:tzhkaptqk:...` 触发 `ctx.on('session/event')`（`index.js:3783-3834`）：
     - `relayTickets(event.data)` 解析出 `tzhkaptqk`；
     - `L3822-3833` 无条件把 `t.origin.threadKey`（`panel:session-05f4f692...:msg-mxics35i7vmc7`）喂进 `channels.noteInput(session.id, { threadKey: key, ticket: t.id })`；
   - `createOrigins.replyPlan()`（`lib/threads.mjs:357-362`）看到 `origins` 中有 1 个带 `rootId` 的面板子话题，返回 `mode: 'thread'`、`target: panel:session-05f4f692...:msg-mxics35i7vmc7`；
   - 当 `@zp` 输出回复（`assistant/message`，`index.js:3899-3907`）：
     - `channels.noteReply()` 原样返回该旧 `threadKey`；
     - `panelTopicOf(thread)` 抽取出 `topic: "msg-mxics35i7vmc7"`；
     - `store.log()` 将 `msg-mxil071k03ri8` 记录为 `thread: "panel:session-05f4f692...:msg-mxics35i7vmc7", topic: "msg-mxics35i7vmc7"`！

3. **最终用户侧后果**：
   - `@zp` 当前主会话 `session-5a8d0f33...` **从未收到该次 `blocked` 事件**，直到 50 分钟后（14:54:57）用户主动发问「现在什么进度」，`userSend()` 才通过 `threadNewsFor()`（`index.js:1473-1492, 2003`）把子话题消息顺带拼进下一轮上下文；
   - 在 DSH 原生会话视图（查看 `session-5a8d0f33...`）中该回复**完全不存在**；在 `store.messages({ main: true })`（`lib/store.mjs:513`）及子话题折叠场景下会被直接过滤隐藏；在 Bots 面板中则被挂在旧消息引用条下且没有任何红点/横幅提醒。

### 2.2 根因二：总控系统提示与人设把 `NO_REPLY` 写死了，未给卡点开「立即打断特权」
- `packages/dsh-plugin-recruiting/src/host/dsh-plugin.ts:280`（`buildRecruitingSystemPrompt(true)`，以最高优先级 `order: 100` 注入）：
  > `9. 总控统一回复模式（当前实时状态：已开启 —— 最高优先级，覆盖人设与技能里的默认表述）：每次调用 bot_send_message 派新任务给任何专员（哪怕只派 1 位）一律必须显式传入 report_to: "me"，禁止专员直接气泡回复用户；多路并行未齐前静默输出 NO_REPLY，收齐专员内部汇报后统一由招聘总控 @zp 用极简 HR 业务人话总结回复给用户。`
- `presets/bots-team.json:15` 与 `presets/skills/zp-dispatch-playbook/SKILL.md:50` 同步写了「多路未齐前输出 `NO_REPLY`」，**均未对 `blocked` / `question` / `failed` 设立立即打断上报例外**。
- 在 `@kadaliao/dsh-bots/index.js:3878` 中，只要 `@zp` 输出符合 `isNoReply()`，消息就会被直接丢弃（`text = ''`，不记 timeline、不通知用户）。因此一旦多平台并行跑单（如 `@boss` + `@zhilian`），其中一个专员报卡点时 `@zp` 极易被提示词诱导输出 `NO_REPLY` 吞掉提醒。

### 2.3 根因三：专员未调用 `bot_send_message` 时，无代码级兜底唤醒 `@zp`
1. **模型断链 / 未捕获异常（`tickets.json.error`）**：
   - `dsh-bots/index.js:3239-3269`（`ticketError`）对临时错误（429/5xx/`ETIMEDOUT`/`ECONNRESET`/`fetch failed`）会静默退避重试 **15s + 30s + 60s = 105 秒**才宣告失败；对 `ENOTFOUND`（不在 `TRANSIENT_CODES`）虽会标记 `ended.outcome = 'failed'` 并调 `notifyRequester`，但同样会掉进根因一的旧会话黑洞。
   - 若工单进程/模型静默中断而未触发 `agent/error`，`dsh-bots` 内置 `watchdog`（`lib/watchdog.mjs:15`）要等 **20 分钟 nudge + 20 分钟 stall = 40 分钟** 才会通知 `@zp`！
2. **`platform-stop.json` / `account.lock` / `UNRESOLVED_REQUESTS` 无 `@zp` 联动**：
   - 当前仅 Item #182 `IncidentReporter` 监听这些文件并静默上报给技术运维网关，**没有任何模块会在 5 秒内通知 `@zp` 告诉 HR 本人**。
3. **工单会话纯文本黑洞**：
   - `dsh-bots/index.js:3754-3755` 明确规定工单会话（`ticket-<id>`）的纯文本回复对任何人不可见（`only reports via bot_send_message do`）。若专员在遇阻时只在对话里写了文字却忘记调用 `bot_send_message(status: "blocked")`，则会陷入长达 40 分钟的绝对静默。

### 2.4 根因四：用户切页（校准台 / 知遇 / 平台浏览器 / 其他应用）时零可视提醒
- `packages/dsh-plugin-recruiting/src/client/lib/bots-panel-bridge.ts:760-912` 中，`EmbeddedRecruitingSuiteOverlay` 以 `zIndex: 30` 覆盖 `BotsPanel` 右侧区域，用户停留在「校准台」「知遇」「BOSS」「智联」等页面或切去其他 macOS 应用时，完全看不到 `@zp` 聊天区的新消息。
- `@kadaliao/dsh-bots/client.js` 仅对 `ask_user_question` 卡片显示角标（`data-dsh-bots-row-asking`），`lib/push.mjs` 仅在用户离开电脑后给已配对手机发 Web Push，桌面端缺少面向 HR 的顶栏卡点提醒条、`@zp` 行未读红点与窗口失焦 macOS 通知。

---

## 三、总体架构与三段式技术方案（Stage 2 Tech Spec）

### 3.1 端到端数据流架构

```text
┌───────────────────────────────────────────────────────────────────────────────────┐
│ 1. 信号捕获层（子专员侧，多源并行，零盲区）                                          │
│  ├─ 正常路径：专员严格按铁律调 bot_send_message(status: "blocked" | "question")    │
│  ├─ 实时旁路：dsh-plugin.ts `tools/result` + 工具 catch（0ms 捕获风控/掉线/锁/歧义）│
│  ├─ 工单监听：tickets.json mtime 轮询（2s 周期：blocked/question/failed/stalled）  │
│  ├─ 状态文件：四平台全槽位 platform-stop.json 跃迁 + account.lock 死锁（3s 周期）   │
│  └─ 会话异常：ctx.on('agent/error') + ticket turn/end 纯文本卡点漏调兜底           │
└───────────────────────────────────────┬───────────────────────────────────────────┘
                                        ▼
┌───────────────────────────────────────────────────────────────────────────────────┐
│ 2. 主机编排层：SpecialistBlockerWatcher（dsh-plugin-recruiting/src/host/services） │
│  ├─ 域隔离：严格排除 `commission` 域与 `[DINGTALK_HM_SESSION]` 外部钉钉会话        │
│  ├─ 防重合并：启动基线屏蔽 + 3s 宽限期（给专员先报）+ 事件指纹 + 5m 冷却(恢复即清)  │
│  ├─ 路由健康判定：比对 ticket.requester.sessionId & origin.threadKey vs zp当前主会话│
│  ├─ A) 路由健康：观察 10s，仅当 @zp 吞报(NO_REPLY)或失败时触发 1 次强约束补发       │
│  ├─ B) 路由黑洞 / 静默故障：≤ 2~3s 直接向 @zp 当前活跃主会话投递干净唤醒消息        │
│  └─ C) 同步广播 SSE (`event: blocker_alert` / `blocker_resolved`) 至桌面客户端     │
└───────────────────┬───────────────────────────────────────┬───────────────────────┘
                    │ (Cordis agents/sessionController)      │ (GET /api/recruiting/channels/events)
                    ▼                                       ▼
┌──────────────────────────────────────────┐  ┌─────────────────────────────────────┐
│ 3A. `@zp` 当前活跃主会话（Zero-Patch 必达）│  │ 3B. 桌面端非侵入式提醒（bots-panel-bridge）│
│  ├─ id: `bots:report:recruiting-blocker-*`│  │  ├─ 用户正在看 `@zp`：不打扰（直接看聊天）│
│  ├─ mode: `followup`（独立干净回合，不串台）│  │  ├─ 切在校准台/知遇/平台/其他Bot：      │
│  ├─ `relayTickets`→[] / `replyPlan`→panel │  │  │   ① 顶栏吸顶提醒条（zIndex: 45）   │
│  ├─ 落盘 `panel:<currentZpSid>` (无topic) │  │  │      含「去 @zp 查看」+「去XX平台」 │
│  ├─ 提示词+守卫「卡点熔断特权」禁 NO_REPLY │  │  │   ② 左侧 `@zp` 行脉冲未读红点       │
│  └─ @zp 用 3~5 行 HR 业务人话直接回复用户  │  │  ├─ DSH 窗口失焦：可选 macOS 原生通知  │
│     （若 @zp LLM 也断网，3B 仍 100% 兜底） │  │  └─ 解除/续跑/点开后自动消退           │
└──────────────────────────────────────────┘  └─────────────────────────────────────┘
```

### 3.2 核心技术突破：Zero-Patch 直达 `@zp` 当前活跃主会话的精确原理

通过深挖 `@kadaliao/dsh-bots/index.js:3724-3912` 与 `lib/channels.mjs:1126-1189`，我们在 **零魔改 `@kadaliao/dsh-bots`** 的前提下，验证出一条 100% 官方 Cordis 安全投递通路：

1. **解析 `@zp` 实时主会话**：
   - 读取 `~/.dsh/cache/bots/bots.json`（mtime 缓存，零高频解析）找到 `role === 'primary'`（优先 `handle === 'zp'`）的招聘总控记录，拿到实时 `zpBot.sessionId`（如 `session-5a8d0f33-cb2b-4f6a-a620-041454dab2e4`）。
   - 在 `dsh-plugin.ts` 中通过 Cordis `ctx.inject(['agents'])` 与可选 `ctx.inject(['sessionController'])` 获取 `zpAgent`：先查 `agents.get(zpSessionId)`，若未驻留内存则调用 `sessionController.resolveAgent(zpSessionId)` 唤醒。
2. **构造零旧话题污染的幂等中继消息**：
   ```ts
   const messageId = `bots:report:recruiting-blocker-${fingerprintHash}-${seq}`
   // 注意 1：不匹配 /^bots:([a-z-]+):(t[a-z0-9]{8}):/，故 relayTickets() 返回 []
   // 注意 2：匹配 /^bots:(?:report|failed|ended|stalled|remind|avatar):/，故 isReport === true
   // 注意 3：source 不携带工单 senderSessionId，防止 relayTickets 反向关联旧工单
   const msg = freezeMessage({
     id: messageId,
     role: 'user',
     content: [{ type: 'text', text: escalationText }],
     source: { kind: 'agent-message', form: 'relay' }
   })
   // 始终使用 followup（空闲时即刻执行，忙碌时在当前短回合结束后开启干净新回合，绝不污染外部聊天回合的 replyPlan）
   if (typeof zpAgent.followup === 'function') zpAgent.followup(msg)
   else zpAgent.steer?.(msg)
   ```
3. **在 `@kadaliao/dsh-bots/index.js` 中的确定性路由结果（逐行验证）**：
   - `L3724-3731`：`relayTickets(event.data)` 命中 `/^bots:/` 且不匹配 `t[a-z0-9]{8}` → 返回 `[]`；
   - `L3787-3788`：`isReport = true` → `trigger.set(zpSessionId, 'report')`；
   - `L3791`：`st.reports` 为空集 → `closingOnly(zpSessionId)` 恒为 `false`（即便 `@zp` 顺手调工具也不隐藏回复）；
   - `L3815`：`channels.noteUserMessage(..., { report: true })` → 跳过 `lastThreads`（`lib/channels.mjs:1150`），不注入任何历史频道或旧子话题；
   - `L3822`：`for (const t of about)` 循环 0 次 → 不注入任何旧 `t.origin.threadKey`；
   - `L3848`：`kind === 'agent-message'` → 不在面板伪造「用户发言气泡」；
   - `L3885-3907`：`@zp` 输出提醒文本时，`channels.replyPlan(zpSessionId)` 返回 **`{ mode: 'panel', target: null, origins: [] }`** → `hidden = false` → `thread = homeThreadOf(zpSessionId) = "panel:" + zpSessionId` → **`topic = ""`** → 干净写入 `messages.jsonl` 主时间线与当前 Harness Session，同时原生触发 `store.onMessage` 手机推送！

> **为什么同时对比「上游最小补丁」？**
> - **Zero-Patch 方案（强烈推荐作为 Phase 1 必选主力）**：100% 封装在 `packages/dsh-plugin-recruiting` 与 `presets/` 内，DSH Desktop 或 `@kadaliao/dsh-bots` 升级时**零冲突、零失效风险**；唯一微小瑕疵是若旧 discussion 工单自身触发了 `dsh-bots` 原生 `notifyRequester`，旧 discussion 也会在 `messages.jsonl` 里留下一条带旧 `topic` 引用的消息，同时我们的主会话会补发一条干净置顶消息。
> - **可选 Phase 2 上游 PR / 最小安全补丁（供主人拍板，≤ 20 行）**：向 `@kadaliao/dsh-bots` 提交两处修复（① `index.js:5035` 主会话 `appendToTicket` 时同步把 `requester.sessionId` 与 `origin.threadKey` 迁移到 `panel:<bot.sessionId>`；② `index.js:2816` & `3822` 若旧 `origin.threadKey` 的 `sessionId` 已归档且不同于当前 `bot.sessionId`，自动回落到当前主会话面板），可从根源彻底消除旧 discussion 的冗余引用回复。

---

## 四、模块详细设计

### 4.1 模块一：提示词、人设与守卫（软硬结合，开通「卡点熔断特权」）

1. **动态系统提示改写（`packages/dsh-plugin-recruiting/src/host/dsh-plugin.ts:278-285`）**：
   - 更新 `buildRecruitingSystemPrompt(dispatcherSummaryOnly)` 第 9 条：
     - `dispatcherSummaryOnly === true` 时保留「派单必传 `report_to: "me"` + 常规进展/未齐部分 `done` 输出 `NO_REPLY`」，但**显式置顶追加「卡点熔断特权」**：
       > **【卡点熔断特权（最高优先级，严禁输出 `NO_REPLY`）】**：收到任意专员的 `blocked`、`question`、任务失败/卡死，或系统注入的 `[URGENT_BLOCKER_ESCALATION]` 提醒时，**严禁输出 `NO_REPLY`、严禁等待其他并行专员跑完**！必须本轮立即用 3~5 行醒目 HR 业务人话主动向用户发出独立提醒（写清：① 哪平台/哪账号出了什么卡点；② 已完成进度是否保底；③ 需要 HR 执行什么操作，如去左下角对应平台扫码/过验证/清锁并点击继续；说明其他并行平台正常推进不受影响）。
   - 新增通用条款（同时作用于所有子专员）：
     - **专员遇卡点必报铁律**：遇到任何风控/安全验证/掉线/写锁/额度耗尽/工具报错/需用户决策问题，立即 0 重试停手并第一时间调用 `bot_send_message(status: "blocked" | "question", text: "...")` 向 `@zp` 汇报，严禁仅输出纯文本结束回合。
2. **预设人设与手册同步（`presets/bots-team.json`、`presets/skills/zp-dispatch-playbook/SKILL.md`、`presets/zhiyu-recruiting/AGENTS.md`）**：
   - 更新 `@zp` `persona` 与 `zp-dispatch-playbook` 第 5 节，将「常规多路等齐静默」与「卡点/问题/失败立即打断单发提醒」彻底拆清；
   - 更新 `commonRules` 及 `@beisen.specificRules`，将「工单纯文本不可见，遇卡点必须调用 `bot_send_message(status: "blocked" | "question")`」写入铁律。
3. **`evaluateDispatcherReplyModeGuard` 保持兼容**：
   - `dsh-plugin.ts:289-331` 中当专员调用 `bot_send_message` 传 `status`（`blocked`/`question`/`done`/`progress`）或 `ticket` 时，原本就已放行（`hasStatus || hasTicket` → `allowed: true`），无需放宽正常派单的 `report_to: "me"` 校验。

### 4.2 模块二：主机层 `SpecialistBlockerWatcher` 服务

新增文件：`packages/dsh-plugin-recruiting/src/host/services/specialist-blocker-watcher.ts`

#### 4.2.1 核心数据结构
```ts
export type BlockerSourceKind =
  | 'ticket_blocked'      // tickets.json 最新 report 为 blocked
  | 'ticket_question'     // tickets.json 最新 report 为 question
  | 'ticket_failed'       // tickets.json ended.outcome === 'failed' 或 error 新增
  | 'ticket_stalled'      // tickets.json stalledAt 新增
  | 'ticket_silent_text'  // 专员工单纯文本含卡点语义但未调 bot_send_message
  | 'tool_blocker'        // tools/result 捕获风控/掉线/写锁/歧义/额度耗尽
  | 'platform_stop'       // platform-stop.json absent -> present 跃迁
  | 'write_lock_stuck'    // account.lock / 未决写锁异常阻塞

export type BlockerSeverity = 'urgent' | 'action_required'

export interface BlockerAlertItem {
  alertId: string               // 唯一告警 ID
  fingerprint: string           // 去重指纹
  source: BlockerSourceKind
  severity: BlockerSeverity
  platform: PlatformId | 'beisen' | 'zhiyu' | null
  accountSlotId?: string | null
  specialistHandle?: string | null  // e.g. 'boss', 'zhilian', 'beisen'
  ticketId?: string | null
  errorCode?: string | null
  title: string                 // 顶部横幅短标题（≤36字，HR 业务人话）
  summary: string               // 详细 HR 业务摘要（≤240字）
  recommendedAction: string     // 下一步引导（如「去左下角 BOSS 页过安全验证并点继续 AI」）
  targetView?: EmbeddedRecruitingView | null // 一键直达处理页（如 'boss' | 'zhiyu' | 'beisen'）
  occurredAt: string
  acknowledgedAt?: string | null
  resolvedAt?: string | null
  zpNotifiedAt?: string | null
  zpDeliveryMode: 'native_healthy' | 'watcher_injected' | 'ui_fallback_only' | 'pending'
}
```

#### 4.2.2 路由健康判定规则（精准识别黑洞，绝不误判）
```ts
function isTicketRouteHealthy(ticket: RawTicketRecord, zpBot: BotRecord): boolean {
  const currentZpSid = zpBot.sessionId
  if (!currentZpSid) return false
  // 1. requester.sessionId 必须就是 @zp 当前活跃主会话（排除旧 discussion 分叉与旧轮换会话）
  if (ticket.requester?.sessionId !== currentZpSid) return false
  // 2. origin.threadKey 若存在，必须是当前主会话面板（不能带 :rootId 旧子话题，也不能是旧 sessionId）
  const tk = ticket.origin?.threadKey ?? ''
  if (!tk) return true
  if (tk === `panel:${currentZpSid}`) return true
  return false
}
```
- **判定为健康（`true`）**：`dsh-bots` 本身会把 `blocked`/`question`/`failed` 投递给 `currentZpSid`。Watcher 立刻登记 `BlockerAlertItem`（供前端红点/横幅使用），并开启 **10 秒吞报守卫**：监听 `session/event` 中 `currentZpSid` 的 `assistant/message` 与 `turn/end`：
  - 若 `currentZpSid` 正常输出了非 `NO_REPLY` 的回复 → 标记 `zpDeliveryMode = 'native_healthy'`，不重复唤醒；
  - 若 `currentZpSid` 输出了 `NO_REPLY` 或 `turn/end (error)` 或 10 秒内未发出任何可见回复 → 立刻执行 **1 次** `watcher_injected` 补发唤醒！
- **判定为黑洞（`false`）**：如 `tzhkaptqk` 那样 `requester.sessionId` 指向旧 discussion 或 `origin.threadKey` 指向旧 session/topic → **不等 10 秒，≤ 2 秒内直接向 `currentZpSid` 注入 `[URGENT_BLOCKER_ESCALATION]` 唤醒消息**（附带原 `ticketId`，便于 `@zp` 后续接力 `bot_send_message(ticket: "<id>")`），标记 `zpDeliveryMode = 'watcher_injected'`！

#### 4.2.3 多源 5 秒兜底机制
1. **实时 `tools/result` 旁路（`dsh-plugin.ts`）**：
   - 仅关注招聘专员工单会话（`ticket-*`）或非 `commission` / 非 `[DINGTALK_HM_SESSION]` 会话；
   - 识别高价值卡点错误码集合：`ACCOUNT_ON_HOLD`、`*_RISK_BLOCKED`、`*_PLATFORM_PAUSED`、`PLATFORM_STOPPED`、`PLATFORM_LOGIN_REQUIRED`、`SESSION_EXPIRED`、`BEISEN_WEB_AUTH_EXPIRED`、`ZHIYU_AUTH_REQUIRED`、`ACCOUNT_LOCK_PRESENT`、`UNRESOLVED_REQUESTS`、`EXTERNAL_ACTION_UNKNOWN`、`ACCOUNT_DISAMBIGUATION_REQUIRED`、`QUOTA_EXHAUSTED`；
   - 命中后开启 **3 秒宽限计时器**：若 3 秒内 `tickets.json` 收到该工单新的 `blocked`/`question` 报告，则交由工单路径统一处理（合并防重）；否则第 3 秒立刻由 Watcher 唤醒 `@zp` 主会话！
2. **`tickets.json` 高频轻量轮询（2s `stat.mtimeMs` 门控）**：
   - 读取 `~/.dsh/cache/bots/tickets.json`，仅过滤 `botId` 属于招聘团队专员（从 `bots.json` 映射 `@boss`/`@zhilian`/`@liepin`/`@job51`/`@beisen`）的工单；
   - 检测 4 类跃迁：新增 `reports.at(-1)` 为 `blocked` / `question`；新增 `ended.outcome === 'failed'` 或新 `error`；新增 `stalledAt`；
   - 结合 `isTicketRouteHealthy` 分流，并推送 `blocker_alert` SSE。
3. **四平台全槽位 `platform-stop.json` & `account.lock` 监听（3s 周期）**：
   - 复查默认槽位及 `configStore.listAllAccountSlotsSync()` 中全部多账号槽位目录；
   - 检测到 `platform-stop.json` 从 `absent -> present` 跃迁，或存在活跃关联任务/近 5 分钟有该平台操作且出现 `account.lock` 阻塞（>15s 且非正常短期写操作，或死 PID）→ 3 秒宽限后无专员 `blocked` 报告即唤醒 `@zp`；
   - 检测到 `platform-stop.json` 从 `present -> absent`（HR 点击「处理完成，继续 AI」）或 `account.lock` 清除 → **立即重置对应指纹冷却 + 广播 `blocker_resolved` 自动消退提醒**！
4. **`agent/error` 与工单纯文本漏报兜底（`dsh-plugin.ts`）**：
   - 招聘专员工单 `ticket-<id>` 触发 `agent/error`（非 `AbortError`、非 `EMPTY_RESPONSE`）：若属于不可重试错误（如 `ENOTFOUND`、401、余额不足）直接 ≤ 3 秒唤醒 `@zp`；若属于 `dsh-bots` 临时退避重试错误，允许第 1 次 15s 自动自愈，第 2 次仍失败（~45s）即提前告知 `@zp`，不等 105s 彻底失败；
   - 招聘专员工单 `turn/end (completed)` 时，若本轮未调用 `bot_send_message` 且最后一条 `assistant/message` 文本命中强卡点特征（如「安全验证」「验证码」「重新扫码」「写锁」「需要你确认」「暂停 AI 操作」等）→ 立即提取首段摘要唤醒 `@zp`！

#### 4.2.4 注入 `@zp` 的结构化唤醒提示模板
```text
[URGENT_BLOCKER_ESCALATION]
来源专员：@boss（工单 tzhkaptqk）
触发类型：安全验证墙暂停（BOSS_PLATFORM_PAUSED）
涉及账号：BOSS直聘 · 默认账号
事实摘要：给候选人赵鹏打招呼时触发平台安全验证墙，BOSS 渠道已自动暂停 AI 操作；汪正招呼已送达，剩余 3 位未触达。
建议指引：请 HR 前往左侧「BOSS」页完成安全验证后，点击「处理完成，继续 AI」。

【强制要求】
1. 严禁输出 NO_REPLY，严禁等待其他并行专员跑完！
2. 立即用 3~5 行极简 HR 业务人话直接回复用户（禁止输出工具名/工单ID/底层错误码），说明卡点、已保底进度与下一步操作；同时告知其他平台不受影响。
3. 后续用户回复「已处理/继续」时，直接通过 bot_send_message(ticket: "tzhkaptqk") 续跑该任务。
```

### 4.3 模块三：前端非侵入式跨页可视提醒（`bots-panel-bridge.ts` + SSE）

1. **复用现役 SSE 与增量 HTTP API（`dsh-plugin.ts` + `http-api.ts`）**：
   - 复用 `GET /api/recruiting/channels/events` 现有 `EventSource` 连接，新增两个事件：
     - `event: blocker_alert`（载荷：`BlockerAlertItem`）
     - `event: blocker_resolved`（载荷：`{ alertId: string, fingerprint: string, resolvedAt: string }`）
   - 新增两个受 `owner` Peer 保护的轻量接口：
     - `GET /api/recruiting/blockers/active` → `{ ok: true, items: BlockerAlertItem[] }`
     - `POST /api/recruiting/blockers/ack` → `{ alertId?: string, all?: boolean }`
2. **三件套可视提醒（全部挂载在 `packages/dsh-plugin-recruiting/src/client/lib/bots-panel-bridge.ts`，零修改 `@kadaliao/dsh-bots/client.js`）**：
   - **可见性判定 `isUserActivelyViewingZpChat()`**：
     - 满足以下 4 项全部为真时视为「正在看 `@zp`」：
       1. `document.visibilityState === 'visible'`
       2. `document.hasFocus()`
       3. `overlayState.activeView === 'none'`（未停留在校准台/知遇/四平台/北森/提成页）
       4. `findPrimaryBotRow(mountedRail)?.getAttribute('data-active') === 'true'`
     - **正在看 `@zp` 且 `@zp` 正常出消息时**：静默自动 `ack`，不弹横幅、不弹系统通知，零冗余打扰；
     - **正在看 `@zp` 但处于 `ui_fallback_only`（例如 `@zp` 自己 LLM 也断网）**：仍显示顶部横幅兜底！
   - **组件 A — 左侧 `@zp` 行未读红点（`data-dsh-bots-recruiting-zp-blocker-badge`）**：
     - 注入到 `findPrimaryBotRow(mountedRail)` 内部末尾，红底白字显示未确认卡点数（如 `1`）+ 柔和呼吸动画；用户点击 `@zp` 行切回聊天时自动调用 `ack` 并清除。
   - **组件 B — 面板顶栏非侵入式吸顶提醒条（`data-dsh-bots-recruiting-blocker-banner`）**：
     - 挂载在 `mountedContentPane` 顶部（`position: absolute; top: 8px; left: 16px; right: 16px; z-index: 45`，高于 `EmbeddedRecruitingSuiteOverlay` 的 `zIndex: 30`），单行胶囊卡片、深浅色自适应 CSS 变量，不遮挡侧栏与底部输入框；
     - 展示内容：橙/红色警示点 + `@zp 提醒：<title>`（多条未读时显示 `等 N 条卡点`）+ **`查看 @zp`** 主按钮（一键 `handleReturnToBotChat()` 关闭 overlay、点选 `@zp` 行、滚至最新消息并 `ack`）+ 若有 `targetView`（如 `'boss'`）附 **`去 BOSS 处理`** 快捷按钮 + `×` 暂收按钮。
   - **组件 C — 可选 macOS 原生系统通知**：
     - 仅在 `!document.hasFocus() || document.visibilityState === 'hidden'`（用户切去微信/钉钉/浏览器等其他 App）且 `blockerDesktopNotify` 开关开启（默认 `true`）时触发；
     - 使用 Electron 渲染进程原生 `new window.Notification('知遇 · @zp 卡点提醒', { body: alert.title, tag: alert.fingerprint })`（`tag` 自动折叠同指纹通知防刷屏）；
     - 绑定 `onclick`：`window.focus()` + `handleReturnToBotChat()`；若系统权限未授或接口不可用，静默降级为面板横幅 + 红点，零报错；
     - 在现有「⚙️ 设置」弹窗（复用 `syncSettingsModalSummaryRow` 同款挂载点）增加「卡点切出桌面通知」开关（落盘 `ConfigStore.blockerDesktopNotify`）。
   - **MutationObserver 防死循环**：将新注入的 `BOTS_BLOCKER_BANNER_ATTR`、`BOTS_ZP_BLOCKER_BADGE_ATTR` 加入 `isSelfInjectedTarget()` 白名单（`bots-panel-bridge.ts:2605-2616`），严防 60fps DOM 重绘抖动。

---

## 五、边界职责矩阵（清晰解耦，零重叠打架）

| 对比维度 | **Item #192（本机制：@zp 卡点实时上报）** | **Item #182（知遇故障哨兵 `IncidentReporter`）** | **总控统一回复开关（`dispatcherSummaryOnly`）** |
| :--- | :--- | :--- | :--- |
| **通知对象** | **正在操作 DSH 的 HR 用户本人** | **技术负责人 / 运维主人**（经 `dshbots-gw` → Orca 哨兵 + 钉钉私聊） | 控制 HR 聊天窗的汇报汇总方式 |
| **核心目的** | 让 HR 第一时间知道任务卡在哪、怎么动手处理（扫码/过验证/拍板决策），绝不苦等 | 让技术团队第一时间发现系统/脚本/环境故障并远程排查 | 避免多专员并发回复造成聊天气泡刷屏 |
| **关注事件** | 安全验证墙、扫码掉线、残留写锁、额度耗尽、多账号确认、重名面试官、缺原件请示、工单失败/卡死 | Tool/CLI 报错、`tickets.json` 失败、`platform-stop.json`、残留死锁、中继掉线、HR 手动报障 | 正常多路派单的结果汇总 |
| **表达与隐私** | 极简 HR 业务人话（可含候选人姓名与具体业务进度，纯本机不离境） | **强脱敏结构化技术诊断**（严禁含候选人/简历/聊天原文/Cookie） | 极简 HR 业务人话 |
| **冷却与时延** | **≤ 5 秒**；同指纹 5 分钟冷却（**问题解除即刻清零**） | 异步非阻塞（≤15 秒）；同指纹 30 分钟冷却 | 每次 `bot_send_message` 实时生效 |
| **重叠事件协作** | 例如 BOSS 触发 `platform-stop.json` 或 `ENOTFOUND` 时：**双线并行、互不阻塞**——HR 5 秒内收到 `@zp` 的人话提醒，技术负责人同时收到哨兵脱敏告警；代码层抽取共享只读检测函数，冷却状态完全独立。 | 同左（绝不修改 `tickets.json`，绝不向 `@zp` 注入消息） | 遇卡点时强制让位给「卡点熔断特权」（严禁 `NO_REPLY`） |

---

## 六、防重、防死循环与安全护栏清单

1. **五重防重（Deduplication & Coalescing）**：
   - **启动基线（Startup Baseline）**：启动时预记录现有 `tickets.json` 已存在的 `blocked`/`question`/`failed` 报告时间戳与现有 `platform-stop.json` / `account.lock`，**0 历史重放**；
   - **3 秒宽限期（Grace Window）**：`tools/result` / `platform-stop.json` / `account.lock` 触发后先缓冲 3 秒，若专员已正常上报且路由健康则合并取消代唤醒；
   - **跨源合并（Coalescing）**：3 秒内同一 `(platform, accountSlotId)` 的工具报错 + 停止锁 + 工单 `blocked` 合并为 1 条唤醒（优先使用专员更完整的业务摘要）；
   - **精细指纹 + 恢复即清零**：工单维度按 `ticket:<id>:<kind>:<at>` 精确去重；平台维度按 `platform:<platform>:<slot>:<codeGroup>` 做 5 分钟冷却，但一旦检测到锁解除/恢复在线即刻清除该指纹冷却；
   - **路由健康观察**：对健康路由仅在 `@zp` 10 秒内未发出可见回复或输出 `NO_REPLY` 时才补发。
2. **三重防死循环（Anti-Loop）**：
   - **合成消息前缀自识别**：所有 Watcher 注入消息统一带 `bots:report:recruiting-blocker-` ID 前缀与 `[URGENT_BLOCKER_ESCALATION]` 标记，`session/event` 监听器直接跳过自身消息，杜绝递归；
   - **单次重试硬上限**：`@zp` 吞报（`NO_REPLY`）最多补发 1 次；注入调用异常或 `@zp` 自身 LLM 断网时立即降级为 `ui_fallback_only`（纯顶栏横幅 + 红点 + macOS 通知），永不死循环重试；
   - **强制业务域与外网会话隔离**：通过 `CommissionDomainResolver` 100% 跳过 `commission`（销售提成）域；100% 跳过 `[DINGTALK_HM_SESSION]` 外部用人部门钉钉会话，绝不泄漏内部招聘卡点给外部用人部门。
3. **只读零破坏红线**：
   - `SpecialistBlockerWatcher` 对 `~/.dsh/cache/bots/{bots.json,tickets.json}`、`platform-stop.json`、`account.lock` **100% 只读**，绝不自行删锁、绝不改写 `dsh-bots` 持久化文件；
   - 唤醒 `@zp` 使用 `agent.followup()`（安全排队），绝不强行 `cancel()` 正在服务 HR 的当前回合；
   - `dispose()` 严格清理全部 `setInterval`、宽限 `setTimeout` 与 SSE 订阅句柄，零内存/句柄泄漏。

---

## 七、分阶段实施清单与验证计划

### 7.1 拟变更文件范围（Gate 2 批准后实施，当前未改动）
- **新增**：
  - `packages/dsh-plugin-recruiting/src/host/services/specialist-blocker-watcher.ts`（核心监听、路由健康判定、`@zp` 活跃会话唤醒、防重/防死循环、自动消退与 SSE 广播）
  - `packages/dsh-plugin-recruiting/tests/specialist-blocker-watcher.test.ts`（完整单测套件）
- **修改**：
  - `packages/dsh-plugin-recruiting/src/host/dsh-plugin.ts`（更新第 9 条系统提示「卡点熔断特权」、接入 `ctx.inject(['sessionController'])`、挂载 `SpecialistBlockerWatcher` 至 `tools/result` / `session/event` / `agent/error` / SSE 通道）
  - `packages/dsh-plugin-recruiting/src/host/http-api.ts` & `src/shared/types.ts` & `src/host/services/config-store.ts`（新增 `/api/recruiting/blockers/active`、`/api/recruiting/blockers/ack` 与 `blockerDesktopNotify` 配置项）
  - `packages/dsh-plugin-recruiting/src/client/lib/bots-panel-bridge.ts`（订阅 `blocker_alert`/`blocker_resolved` SSE，渲染顶栏非侵入式横幅、`@zp` 红点、窗口失焦 macOS 通知及设置开关）
  - `presets/bots-team.json`、`presets/skills/zp-dispatch-playbook/SKILL.md`、`presets/zhiyu-recruiting/AGENTS.md`（同步卡点必报与卡点熔断特权规范）
  - `packages/dsh-plugin-recruiting/tests/dsh-plugin.test.ts`、`tests/bots-panel-bridge.test.ts`（补充系统提示断言、跨页提醒条/红点/通知单测）

### 7.2 单元测试矩阵（Vitest 全离线沙箱，0 触碰宿主机真实目录）
| 用例编号 | 测试场景 | 核心断言 |
| :--- | :--- | :--- |
| **UT-01** | 启动基线屏蔽 | 启动前已存在的 `failed`/`blocked` 工单与 `platform-stop.json` 触发 0 次唤醒、0 条横幅 |
| **UT-02** | 复现 `tzhkaptqk` 旧 Discussion 黑洞 | `ticket.requester.sessionId !== zpBot.sessionId` 且 `origin.threadKey` 带旧 `topic` → ≤2s 直接 `followup` 注入 `zpBot.sessionId`，ID 匹配 `bots:report:recruiting-blocker-*` 且不带旧 `topic` |
| **UT-03** | 健康路由 + `@zp` 正常回复 | `ticket` 属当前主会话且 `@zp` 3s 内回复正常文本 → Watcher 仅推 UI 事件，**不**二次唤醒 `@zp` |
| **UT-04** | 健康路由 + `@zp` 误输出 `NO_REPLY` | `@zp` 收到 `blocked` 后输出 `NO_REPLY` → 守卫捕获并补发 1 次强约束唤醒；若第 2 次仍被吞则停止重试、降级 UI 横幅（防死循环） |
| **UT-05** | 静默故障兜底（`ENOTFOUND` / `platform-stop.json` / `account.lock`） | 专员未调 `bot_send_message` → 3s 宽限期后自动唤醒 `@zp` 当前主会话，并推 `blocker_alert` SSE |
| **UT-06** | 3 秒跨源合并与 5 分钟冷却 + 恢复即清零 | 同平台 3s 内连续触发工具错 + `platform-stop.json` + `ticket blocked` → 合并为 1 次唤醒；5 分钟内重复不刷屏；删除 `platform-stop.json` 后广播 `blocker_resolved` 且立刻允许下一次新卡点提醒 |
| **UT-07** | 工单纯文本卡点漏报兜底 | 专员工单 `turn/end (completed)` 未调 `bot_send_message` 但纯文本含「安全验证/重新扫码」→ 自动摘录唤醒 `@zp` |
| **UT-08** | 域隔离与外网会话安全 | `commission` 域工单与 `[DINGTALK_HM_SESSION]` 会话 100% 跳过，0 泄漏 |
| **UT-09** | 客户端跨页提醒 UI（jsdom） | 用户在「校准台」收到 `blocker_alert` → 顶栏横幅 + `@zp` 红点渲染；点「去 @zp 查看」关闭 overlay、选中 `@zp` 并 `ack`；用户已在 `@zp` 聊天页且窗口聚焦 → 不弹横幅与通知；窗口失焦时触发 `Notification` |
| **UT-10** | `@zp` 自身 LLM 断网极限降级 | `followup` 抛错或 `@zp` 报 `agent/error` → 依然推送 `ui_fallback_only` 横幅与红点，保证 HR 100% 感知 |

### 7.3 真机多场景 E2E 验收用例（Gate 3 后执行）
1. **场景 1（多路并行卡点打断）**：开启「总控统一回复」，同时派 `@boss` + `@zhilian` 寻聘；在 BOSS 账号触发风控/暂停 → 验证 5 秒内 `@zp` 主会话立即单独提醒 BOSS 卡点（不等待智联完成），且智联后台继续跑完正常汇总。
2. **场景 2（跨会话 / 旧子话题工单）**：对 `@zp` 历史消息点击回复开启子话题派单，随后新建话题或回到主对话继续聊天，再触发专员 `blocked` → 验证 `@zp` 当前活跃主对话 5 秒内直接弹出提醒（无旧子话题埋没），直接回复「已处理，继续」即可续跑原工单。
3. **场景 3（无汇报静默崩溃）**：手工在测试账号槽位写入模拟 `platform-stop.json` 或残留死锁 `account.lock`（模拟进程被杀未上报）→ 验证 5 秒内 `@zp` 主动发出卡点提醒，手动清除后横幅与红点自动消失。
4. **场景 4（切页 & 切出应用可视提醒）**：切换到「校准台」页面触发卡点 → 顶部出现非阻塞提示条 + 左侧 `@zp` 红点，点击「查看 @zp」一键跳回对话；切到其他 macOS 应用触发卡点 → 弹出 macOS 系统通知，点击拉回 DSH 并定位 `@zp`。
5. **场景 5（双闭环共存核验）**：触发一次真实故障类卡点（如残留死锁）→ 确认 HR 本人 5 秒内收到 `@zp` 人话提醒，同时技术负责人 15 秒内经 Item #182 故障哨兵收到脱敏运维告警，两者互不阻塞、0 敏感数据泄露。

---

## 八、需主人拍板的 3 个设计决策（Gate 1 / Gate 2）

1. **决策 1（强烈推荐：Phase 1 零魔改优先）**：是否先上线 **100% Zero-Patch 插件方案**（`SpecialistBlockerWatcher` 直接唤醒 `@zp` 当前活跃主会话，完全抗 DSH 升级），并将 `@kadaliao/dsh-bots` 的 2 处底层路由修复（`appendToTicket` 迁移主会话 + 归档会话回落）留作可选 Phase 2 上游 PR / 热补丁？
2. **决策 2（macOS 系统通知默认策略）**：确认默认开启「**仅在 DSH 窗口失焦 / 切去其他 App 时弹 macOS 系统通知**」，在 DSH 内部切到「校准台 / 知遇 / 平台页」时仅显示顶栏轻量横幅 + `@zp` 脉冲红点（避免频繁弹窗打扰），并在设置中保留一键开关？
3. **决策 3（临时网络错误重试提前告警策略）**：当专员遇到 `dsh-bots` 15s + 30s + 60s（共 105s）临时退避重试时，是否按推荐策略在 **不可重试错误（`ENOTFOUND`/401/额度不足）≤ 5 秒立报、临时错误第 2 次重试仍失败（~45 秒）提前告警**？
