# Item #342 技术规格与评测文档：北森 Mavens+ AI 电话外呼（Hybrid-Preflight）

> **实现分支**：`zhupeng0812-pixel/feat-beisen-ai-phone-342`  
> **前置实证**：[协议只读调研报告](item-342-beisen-ai-phone-discovery.md)｜[Owner 单次受控实测报告](item-342-live-test-report.md)

---

## 1. 架构概览（Hybrid-Preflight）

采用 **DSH 确定性只读预检 + 北森 Mavens `AIRecruiter` 受控执行与回读** 混合架构，复用 DSH 现有北森个人登录态快照（`~/.local/state/beisen-web/session.json`，权限 `0600`，严格 Browser → Protocol 单向只读）与 `quark_s` AES-256-CBC 动态签名器：

```
HR (@beisen / @zp)
  ├─ 1. recruit_beisen_phone_status     ──▶ 只读：AIIntelligent Quark + GetAccessibleAgentInfo + GetSkillList + GetUserTasksByCursor + GetAsyncTaskListByCursor
  ├─ 2. recruit_beisen_phone_call
  │     ├─ action="preview" (默认)       ──▶ 0 Mavens 写入：Calling Window(09:00-21:00) + 单人 applyId 校验 + Recruitment 预检 → 5 分钟 TTL confirmToken + 中文确认卡
  │     ├─ action="execute"             ──▶ 需 confirmedByUser=true + 精确 confirmToken + 稳定 operationId → 预写 0600 wx 账本 → CreateTask → Chat/Chat SSE (+有界 Reconnect)
  │     ├─ action="continue"            ──▶ 若 Mavens 暂停待确认（ask_user_question / 文本确认），绝不自动代答；经 HR 确认后显式 Chat/Continue(behavior:"allow") 或 Chat/Chat
  │     └─ action="cancel"              ──▶ Chat/StopConversation 取消待确认会话
  └─ 3. recruit_beisen_phone_readback   ──▶ 只读优先：GetAsyncTaskListByCursor + GetTaskHistoryV2（命中历史缓存 0 写入）；仅 CompletedUnread 且缺失时按 operationId 单次拉取 viewResultPrompt（绝不重拨）
```

---

## 2. 核心工程模块与契约

1. **核心服务**：`packages/dsh-plugin-recruiting/src/host/services/beisen-mavens-phone-service.ts`
   - **Quark 策略隔离**：按 `(app, tenantId, operatorUserId)` 独立缓存 `AIIntelligent` 与 `Recruitment` 动态策略，保留 `hookOverride` / 规则漂移熔断。
   - **1.6.16 SSE 全协议解析**：`MavensSseParser` + `interpretMavensSseEvent` 严格区分正文与 `thinking*`/`round_*`/`plugin_tool_inject_messages` 内部帧，支持 `max_batch_duration` 有界 `Chat/Reconnect`，流中断/无终态直接标 `outcome_unknown`（`retryAllowed: false`）。
   - **0600 `wx` 幂等账本**：`~/.local/state/beisen-web/phone-call-ledger/<operationId>.json` 在网络写入前原子落盘；重复 `operationId` 报 `OPERATION_ALREADY_ATTEMPTED_READ_HISTORY`；仅存 `intentHash`/`taskId`/`conversationId`/`asyncTaskId`/状态，零明文手机号与 Cookie。
   - **回读防重复刷对话**：因 `1.6.16` 实测 `viewResultPrompt` 后 `AsyncTask` 仍保持 `CompletedUnread`，`readback` 强制优先命中 `GetTaskHistoryV2` 历史缓存（`writesPerformed: 0`）。
2. **安全门禁与工具注册**：
   - `packages/dsh-plugin-recruiting/src/host/guard-policy.ts`：`evaluateBeisenPhoneToolGuard`（三层强制：ToolRegistry、`tools.guard`、`tools/pre-execute`）。
   - `packages/dsh-plugin-recruiting/src/host/dsh-plugin.ts`：注册 3 个严格 `additionalProperties: false` schema 工具并纳入 `DINGTALK_HM_FORBIDDEN_BEISEN_WEB_TOOLS`。
   - `@xs` `tools.deny` 三路同步至 **`58/58`**：`commission-isolation.ts`、`scripts/bootstrap-hr-desktop.mjs`、`scripts/setup-recruiting-bots.mjs`。

---

## 3. 安全红线与归属矩阵

| 维度 | 硬规则 | 拒绝码 |
|---|---|---|
| 角色归属 | 仅限 `@beisen` 与 `@zp`；`@liepin/@boss/@zhilian/@job51` 硬拒 | `BEISEN_PHONE_BOT_ROLE_FORBIDDEN` |
| 销售提成隔离 | `@xs` 58/58 `tools.deny` + 运行时硬拦截 | `COMMISSION_RECRUITING_TOOL_FORBIDDEN` |
| 外部钉钉隔离 | `[DINGTALK_HM_SESSION]` 3/3 工具全量硬拒 | `DINGTALK_HM_BEISEN_FORBIDDEN` |
| 定时/自动回合 | `schedule` / `watchdog` / `cron` / `agent-message` 硬拒外呼写动作 | `SCHEDULED_TURN_MUTATION_FORBIDDEN` / `NON_HUMAN_TURN_MUTATION_FORBIDDEN` |
| 拨打时段 | 严格限 `Asia/Shanghai 09:00–21:00` | `BEISEN_PHONE_OUTSIDE_CALLING_WINDOW` |
| 对象边界 | 严禁裸手机号冷拨、严禁批量外呼、自助约面时段 ≤ 15 | `BEISEN_PHONE_CANDIDATE_RECORD_REQUIRED` / `BEISEN_PHONE_SINGLE_CANDIDATE_ONLY` / `BEISEN_PHONE_SLOTS_LIMIT_EXCEEDED` |
| 两段式确认 | `confirmToken` 5 分钟过期、单次消费、防参数篡改；零自动代答 | `BEISEN_PHONE_CONFIRM_TOKEN_*` |
| 防重与脱敏 | 预写 `0600` `wx` 账本 + 0 重试 + 全量手机号/邮箱/签名脱敏 | `OPERATION_ALREADY_ATTEMPTED_READ_HISTORY` / `BEISEN_WEB_OUTCOME_UNKNOWN` |

---

## 4. Golden Eval 用例清单（`eval/item-342-eval-suite.ts`）

- `E-342-01`：Bot 归属矩阵（`@beisen` & `@zp` 放行；`@liepin/@boss/@zhilian/@job51` 在 `guard` + `pre-execute` 双层 12/12 硬拒）
- `E-342-02`：`@xs 58/58` 三路清单、strict `output.schema`、系统提示词与预设手册同步 + 运行时 `@xs` 硬拒
- `E-342-03`：`[DINGTALK_HM_SESSION]` 对 3 个北森 AI 外呼工具双层 100% 硬隔离
- `E-342-04`：`schedule` / `watchdog` / `agent-message` 自动回合 9/9 硬拒 `execute`/`continue` 外呼写动作，同时放行只读 `status`
