# Item #342 Part 1：面向 Owner（朱鹏）单次受控 AI 电话外呼实测报告

> **实测时间**：2026-12-16 14:30–14:33 CST（Asia/Shanghai 09:00–21:00 合法时段内）  
> **测试租户 / 操作者**：Tenant `616719` / Operator `642161230`（朱鹏，100% 只读加载 `~/.local/state/beisen-web/session.json`，零 Cookie 写回）  
> **安全边界确认**：目标候选人 = `朱鹏`（`157****2171`，`applyId: 7e43b380-ccef-4ad5-8558-6231a8d37d4f`，职位「精益实习生」）；面试官 = **`朱鹏`（`642161230`，仅此 1 人，0 名其他同事收到通知）**；总外呼拨打次数 = **严格 1 次（0 重试）**；所有凭据、Cookie、`quark_s` 与敏感信息均已脱敏。

---

## 1. 实测结论：**PASS ✅（端到端全链路打通）**

| 验证环节 | 结果 | 关键证据 |
|---|---|---|
| DSH 个人会话 + `AIIntelligent` Quark 签名 | ✅ PASS | `/quark/s/k` & `/quark/s/tp` HTTP 200，身份严格匹配 `616719 / 642161230` |
| 自助约面 AI 外呼发起（`SaveSelfReservation` + `SendOutboundCall`） | ✅ PASS | 租户智能外呼账号与余额可用；真实发起外呼（业务任务 `f594c684-d5ef-4b1b-8343-85f1a81d56fa`） |
| 自身作为面试官测试可行性 | ✅ PASS | `GetInterviewerSchdules(interviewerIds:[642161230])` 与 `SaveSelfReservation(interviewerIds:[642161230])` 均通过，0 同事被打扰 |
| `AsyncTask` 实时生命周期流转 | ✅ PASS | `Running`（「数据准备完成,开始拨打外呼」）→ 36s 后 `CompletedUnread`（「外呼拨打完成」） |
| 结果回读（`viewResultPrompt` + `GetTaskHistoryV2`） | ✅ PASS | 单次 `Chat/Chat(viewResultPrompt, asyncTaskId)` 返回结构化 Markdown 结果表；二次读取直接命中 `GetTaskHistoryV2` 纯只读缓存 |
| 信息收集/求职意向外呼模板零拨打探测 | ✅ PASS（重大利好） | `MainProcessToolsApi/GetIntentionCallTemplates` 返回 **2 个已启用模板**（`0` 异步任务、`0` 拨打） |

---

## 2. 完整实测轨迹（`senclaw-agent-runtime-pc@1.6.16`）

### 2.1 自助约面 AI 电话外呼会话（`taskId: 75a7f755-8a81-4025-8941-6ab7fed4d534`）

1. **Step 1A 只读预检**：`GET /mrest/Recruitment/RecruitmentV6/100000/ApplyDetail/GetApplyExtraDetail?applyId=7e43b380-ccef-4ad5-8558-6231a8d37d4f` → `HTTP 200 / code: 200`，确认归属 `精益实习生(J10184)`。
2. **Turn 1（确认预览，`conversationId: 7aaab2e8-2b02-4eab-8977-83f49993eba3`）**：
   - 触发工具：`view_skill(auto-interview-scheduler)` → `recruitMain/bs_get_apply_detail`、`InterviewToolsApi/GetInterviewData`、`InterviewToolsApi/GetVideoTools`、`InterviewToolsApi/GetInterviewerSchdules(interviewerIds:[642161230], durationMinutes:60, interviewWayId:3)`。
   - **确认模式实测**：返回**普通文本 `done`（`completed: true`）确认卡**（未走 `ask_user_question` 中断帧），逐项核对候选人=朱鹏、面试官=朱鹏（仅 1 人）、初试、简版默认评价表、视频面试（腾讯会议）、60 分钟、2 个未来时段（`2026-12-17 14:00-15:00` / `15:00-16:00`）、预约通知=智能外呼，并等待人工确认。
3. **Turn 2（单次外呼发起，`conversationId: e42e2228-0f5d-4c22-9ed1-e5d4b8203711`）**：
   - 用户发送确认指令后，`AIRecruiter` 依次调用：
     - `InterviewToolsApi/SaveSelfReservation`：`applicants:[{applyId:"7e43b380-..."}]`, `interviewerIds:[642161230]`, `interviewWayId:3`, `videoWay:4`, `duration:60`, `applicantSelfReservationNoticeSetting:[3]`, `applicantNoticeSetting:[1,2]`, `reservableTimes`（2 个时段）→ `tool_call_end` 成功。
     - `InterviewToolsApi/SendOutboundCall`：`{"taskId":"f594c684-d5ef-4b1b-8343-85f1a81d56fa"}` → `tool_call_end` 成功。
4. **`AsyncTask` 轮询状态迁移（`asyncTaskId: 6c9e6ffa-54a7-4bcf-ae80-5ea00db3571d`）**：

| 轮询序号 | 时间（UTC / CST） | `logicalStatus` | `customStatusText` | `startTime` / `endTime` |
|---:|---|---|---|---|
| Poll 0 | 06:31:44Z / 14:31:44 | `Running` | `数据准备完成,开始拨打外呼` | `2026-12-16 14:31` / `null` |
| Poll 1 | 06:31:56Z / 14:31:56 | `Running` | `数据准备完成,开始拨打外呼` | `2026-12-16 14:31` / `null` |
| Poll 2 | 06:32:08Z / 14:32:08 | `Running` | `数据准备完成,开始拨打外呼` | `2026-12-16 14:31` / `null` |
| Poll 3 | 06:32:20Z / 14:32:20 | `CompletedUnread` | `外呼拨打完成` | `2026-12-16 14:31` / `2026-12-16 14:32` |

5. **Turn 3（单次 `viewResultPrompt` 回读，`conversationId: 99f301df-2569-4f80-9463-e13e7bde4a8a`）**：
   - 发送 `Chat/Chat(text: "查看朱鹏的外呼任务执行结果", asyncTaskId: "6c9e6ffa-54a7-4bcf-ae80-5ea00db3571d")`。
   - 返回结构化表格：`应聘者: 朱鹏`、`外呼状态: 未接通`、`通话时长: —`、`通话摘要: —`，并提示自助约面单已创建成功。
   - **后续只读验证**：`Chat/GetTaskHistoryV2` 返回 `items.length === 3`，最后一条即该结果回复。

### 2.2 `1.6.16` SSE 帧细节与工程关键发现（直接指导 Part 2 实现）

1. **观测到的 `event_type`**：`conversation_start`、`agent_message`、`task_status_update`、`conversation_end`。
2. **观测到的 `agent_message.metadata.kind`**：除正文与 `thinking`/`thinking_round_start`/`thinking_round_end`/`round_start`/`round_end` 外，工具流使用 `start_prepare_tool_call` → `end_prepare_tool_call` → `tool_call` → `tool_call_end`，且 `1.6.16` 存在内部消息类型 **`plugin_tool_inject_messages`**（解析器必须忽略其正文，绝不混入助手回复）。
3. **`CompletedUnread` 不会因 `viewResultPrompt` 自动变 `CompletedRead`**（实测回读后 `AsyncTask` 仍为 `CompletedUnread`，需前端单独调 `SetAsyncTaskRead` 才改已读）。因此 `recruit_beisen_phone_readback` **必须先查 `GetTaskHistoryV2` 是否已有匹配 `viewResultPrompt` 的完成回复**——命中则直接纯只读解析返回（0 写入、绝不重复刷对话），未命中才按 `operationId` 发送一次 `viewResultPrompt`！
4. **确认形态双路径兼容**：`AIRecruiter` 发起外呼时既可能返回**普通文本确认卡**（`done` 且未调用 `SendOutboundCall`），也可能返回 `input_required / ask_user_question` 帧；Phase 2 `recruit_beisen_phone_call` 必须同时识别两种待确认态（检测 `tool_call` 中是否已触发 `SendOutboundCall` / `SaveSelfReservation` 或存在 `ask_user_question`），绝不自动代答。

### 2.3 零拨打信息收集 / 求职意向外呼模板探测（`taskId: b53e95d9-cf16-461f-ba3a-db4f6bf0c0e1`）

- 工具调用：`MainProcessToolsApi/GetIntentionCallTemplates({})` → 成功；`AsyncTask` 数量 = **`0`**（确认零拨打、零写入）。
- 当前租户 `616719` 已启用 **2 个求职意向/信息收集外呼模板**：
  1. `人才激活智能外呼_白领`（`03cf2501-79f2-4b94-b334-1ef72ce9a0b3`）
  2. `人才激活智能外呼_蓝领`（`2ec59ee1-ef7a-4154-a7fd-55f6414a5e58`）
- 结论：租户已具备**自助约面外呼**与**信息收集/人才激活外呼**双场景落地条件！
