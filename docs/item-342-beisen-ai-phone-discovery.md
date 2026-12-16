# Item #342 Phase 1：北森 Mavens+ AI 电话外呼协议只读调研与契约提取报告

> **调研日期**：2026-12-16  
> **执行原则**：100% READ-ONLY（0 写入、0 创建会话、0 发送消息、0 拨打电话、0 修改本机 Cookie/源码；全部敏感凭据与候选人 PII 已脱敏）  
> **目标租户 / 操作者**：Tenant `616719` / Operator `642161230`（朱鹏，DSH 左侧「北森」在线个人登录态）

---

## 1. DSH 现有北森个人登录态兼容性核验：**PASS ✅**

### 1.1 现有实现审计（`ciqtek-zhiyu-dsh`）

| 模块 | 职责 | 关键契约 |
|---|---|---|
| `packages/dsh-plugin-recruiting/src/host/services/beisen-web-session-bridge.ts` | 单向（Browser → Protocol）持久化北森个人会话 | 路径 `~/.local/state/beisen-web/session.json`（权限 `0600`），绑定 `hostFingerprint`，严禁反向写回 Electron 分区 |
| `packages/dsh-plugin-recruiting/src/host/services/beisen-web-quark.ts` | `quark_s` 动态策略解密（AES-256-CBC）与签名计算 | 规则固定 `[0,1,2,4,7]`（`md5(tid)`, `md5(uid)`, `sha1(uri)`, `sha1(canonicalQuery)`, `md5(canonicalBody)` → `sha256`），含 `hookOverride` / 规则漂移熔断 |
| `packages/dsh-plugin-recruiting/src/host/services/beisen-web-protocol-service.ts` | 北森私有协议签名请求、会话校验与筛选业务 | 当前 Quark 策略拉取固定 `a=Recruitment`、业务查询固定 `_qsrcapp=Recruitment` |
| `skills/beisen-offer/scripts/lib/session.mjs` & `client.mjs` | 独立只读加载 `session.json` + 纯内存 `Set-Cookie` 增量 | `readBeisenSessionFileReadOnly()` 不修改磁盘快照，0 重试防重复提交 |

### 1.2 本机实时 `session.json` 兼容检查（只读元数据）

| 字段 | 实测值（已脱敏） | Mavens 需求匹配度 |
|---|---|---|
| 文件路径与权限 | `~/.local/state/beisen-web/session.json`，mode `600` | ✅ 满足主机绑定与最小权限 |
| `schemaVersion` / `source` | `1` / `dsh_desktop_webview` | ✅ |
| `updatedAt` | `2026-12-16T06:08:39.043Z` | ✅ 当日新鲜活跃态 |
| `origin` / `referer` | `https://cloud.italent.cn` / `https://cloud.italent.cn/` | ✅ 与 Mavens 同源 |
| `userAgent` | `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ... Chrome/152.0.7977.169 Safari/537.36` | ✅ |
| `identity` | `tenantId: 616719`, `operatorUserId: 642161230`, `operatorName: "朱鹏"` | ✅ 与 `/quark/s/k` 返回一致 |
| `quarkRuntimeCheck` | `{ rule: null, hookOverride: false }` | ✅ 无漂移 |
| `cookies` | `8` 条（0 条过期），含 `.italent.cn` 下 `Tita_PC`、`ssn_Tita_PC`、`isItalentLogin`、`italentLoginSync`、`key-642161230` 等 | ✅ 完整覆盖 `cloud.italent.cn` |

### 1.3 实时只读连通性探针结果（直接复用 DSH `session.json`）

| 探针接口 | HTTP | 业务码 | 结论 |
|---|---:|---|---|
| `GET /quark/s/k?tid=616719&uid=642161230&a=AIIntelligent&u=1` | `200` | `200` | ✅ `tid/uid` 精确一致，`tl=1730s` |
| `GET /quark/s/tp?v=...&tid=616719&uid=642161230` | `200` | `200` | ✅ AES-256-CBC 解密成功，100 槽位，`ttl=530s` |
| `GET /mrest/AIIntelligent/aifamily/100000/AIFamily/GetAccessibleAgentInfo` | `200` | `"0"` | ✅ 返回 2 个智能体：`AIRecruiter`（招聘官）、`AISeekHire`（寻聘官） |
| `GET /mrest/AIIntelligent/AIRunner/100000/AgentInfo/GetBasicSettings?agentCode=AIRecruiter` | `200` | `"0"` | ✅ 返回能力开关、欢迎语、Skill 搜索入口 |
| `GET /mrest/AIIntelligent/AIRunner/100000/DataSource/GetSkillList?agentCode=AIRecruiter` | `200` | `"0"` | ✅ 返回 10 个官方技能（含 `/skill://auto-interview-scheduler`） |
| `POST /mrest/AIIntelligent/AIRunner/100000/Chat/GetUserTasksByCursor?agentCode=AIRecruiter` | `200` | `"0"` | ✅ 返回全部 8 条历史会话（精准命中目标 3 个测试会话） |

### 1.4 复用 DSH 会话时的 3 个工程适配点

1. **Cookie 结构差异**：DSH `BeisenNormalizedCookie` 使用无前导点 `domain` + `hostOnly: boolean` + 毫秒级 `expiresAt`；旧脚本 `mavens-client.mjs` 使用前导点 `.italent.cn` + 秒级 `expires`。Phase 2 应**直接在 DSH 内部新建 `BeisenMavensProtocolService` 复用 DSH 自有 `buildCookieHeader` 与 `beisen-web-quark.ts`**，不直接拼接 `mavens-client.mjs` 的 Cookie 匹配器。
2. **Quark 策略按 `app` 隔离缓存**：`beisen-web-protocol-service.ts` 当前拉取 `a=Recruitment` / `_qsrcapp=Recruitment`；Mavens 必须使用 `a=AIIntelligent` / `_qsrcapp=AIIntelligent`，且业务成功码不同（`/quark/s/*` 与 `FileResource/*` 为 `200`，`AIRunner/*` / `AsyncTask/*` / `AIFamily/*` 为 `"0"`）。
3. **单向只读原则**：Mavens 调用仅在内存中吸收 `Set-Cookie` 增量（或遵循 DSH 现有只写 `session.json`、永不反向写浏览器分区的铁律）。

---

## 2. Mavens 协议静态审计（1.5.4 + 实时 1.6.16 核对）

已核对本地资产 `~/Documents/ChatGPT/AI招聘/analysis/beisen-mavens-20261021/`（`3-main-0974ebfd7-1.5.4.min.js`、`ai-evaluation-resume-card-table-9.15.33.min.js` 等）、`beisen-seekhire-protocol-20261022/README.md`，并只读拉取了线上最新运行时包 `@senclaw/agent-runtime-pc@1.6.16`（`main-17402dc81-1.6.16.min.js`，629,234 字节）做版本漂移比对——**核心 `Chat/*` 与 `AsyncTask/*` 契约在 1.5.4 与 1.6.16 间完全一致**。

### 2.1 关键接口契约清单（Origin：`https://cloud.italent.cn`，全部需 `_qsrcapp=AIIntelligent` + `quark_s`）

| 能力 | Method & Path | Query | Request Body | Response 格式与判据 | 状态 |
|---|---|---|---|---|---|
| 历史会话列表 | `POST /mrest/AIIntelligent/AIRunner/100000/Chat/GetUserTasksByCursor` | `agentCode` | `{"businessContext?": "...", "pageSize": 300, "sortCursor?": "..."}` | JSON，`code:"0"`，返回 `{items:[{taskId,title,logicStatus,lastSessionTime}], isLastData, total, sortCursor}` | ✅ 实测通过 |
| 技能列表 | `GET /mrest/AIIntelligent/AIRunner/100000/DataSource/GetSkillList` | `agentCode`, `__t` | 无 | JSON，`code:"0"`，返回 `[{id,value,label,desc,type}]` | ✅ 实测通过 |
| 创建空白会话 | `POST /mrest/AIIntelligent/AIRunner/100000/Chat/CreateTask` | `agentCode` | `{}` | JSON，`code:"0"`，返回 `{taskId}` | 静态+既往验证 |
| 发送消息 / 读结果 | `POST /mrest/AIIntelligent/AIRunner/100000/Chat/Chat` | `agentCode`, `shadow_context` | `{"agentCode":"AIRecruiter","taskId":"...","content":[{"type":"text","text":"..."}],"conversation_variables":{},"task_variables":{},"asyncTaskId?":"...","businessContext?":"..."}` | `Accept: text/event-stream` SSE 流 | 静态+既往验证 |
| 继续挂起问答（`ask_user_question`） | `POST /mrest/AIIntelligent/AIRunner/100000/Chat/Continue` | `agentCode`, `shadow_context` | `{"agentCode":"AIRecruiter","taskId":"...","conversationId":"<waitingConvId>","content":[{"type":"text","text":"{\"behavior\":\"allow\",\"updateInput\":{\"questions\":[...],\"answers\":[{\"<q>\":\"<a>\"}]}}"}],"conversation_variables":{},"task_variables":{}}` | `Accept: text/event-stream` SSE 流（**注：1.5.4 与 1.6.16 前端均无 `behavior:"deny"` 分支，拒绝/取消统一走 `Chat/StopConversation`**） | 静态确认（1.5.4 & 1.6.16 一致） |
| 断线/长任务续连 | `POST /mrest/AIIntelligent/AIRunner/100000/Chat/Reconnect` | `agentCode`, `shadow_context` | `{"agentCode":"AIRecruiter","taskId":"...","content":[],"conversation_variables":{},"task_variables":{}, ...reConnInfo}`（如 `{conversationId, sseId}`） | `Accept: text/event-stream` SSE 流（用于 `max_batch_duration` 与 `input_required_delegate_task`） | 静态确认 |
| 停止生成 / 取消确认 | `POST /mrest/AIIntelligent/AIRunner/100000/Chat/StopConversation` | `agentCode` | `{"conversationId":"..."}` | JSON，`code:"0"` | 静态确认 |
| 会话历史回读 | `GET /mrest/AIIntelligent/AIRunner/100000/Chat/GetTaskHistoryV2` | `agentCode`, `taskId`, `pageSize`, `cursor?`, `__t` | 无 | JSON，`code:"0"`，返回 `{items:[{conversationId,status,statusInfo,messageParts,turnMessages,variables,files}], reConnInfo, isLastData, sortCursor}` | ✅ 实测通过 |
| 会话 UI 状态 | `GET /mrest/AIIntelligent/AIRunner/100000/Chat/GetState` | `agentCode`, `taskId`, `__t` | 无 | JSON，`code:"0"`，返回 `{stateJson}` | ✅ 实测通过 |
| 异步任务列表 | `POST /mrest/AIIntelligent/asynctask/100000/AsyncTask/GetAsyncTaskListByCursor` | `agentCode` | `{"taskId":"<必填>","statusList":["Running","Pending","Error","ErrorRead","CompletedUnread","CompletedRead"],"pageSize":100,"sortCursor":null}` | JSON，`code:"0"`，返回 `{items:[AsyncTask], total, isLastData, sortCursor}`（**实测：不传 `taskId` 返回 `code:"417", message:"参数不能为空"`**） | ✅ 实测通过 |
| 重试异步任务 | `POST /mrest/AIIntelligent/AIRunner/100000/Chat/RetryAsyncTask` | `agentCode` | `{taskId, asyncTaskId, ...}` | JSON，`code:"0"` | 静态确认 |

### 2.2 SSE 终态与 `input_required` 状态机（1.5.4 & 1.6.16 前端源码实证）

- `event_type === "task_status_update"`:
  - `state === "submitted"` → 流开启
  - `state === "completed"` & `status === "paused"` & `data.reason === "max_batch_duration"` → 触发续连（`sseId = Number(data.conversation_batch_id || 0) + 1`）
  - `state === "completed"` & `status === "completed"` → 正常终态
  - `state === "input_required"` & `data.reason === "ask_user_question"` → 等待人工回答 `data.input`（后续走 `Chat/Continue` 提交 `behavior: "allow"` + `updateInput`，或 `Chat/StopConversation` 取消）
  - `state === "input_required"` & `data.reason === "input_required_delegate_task"` → 长任务委托（`data.metadata.delegate_task_id`，完成后由 `LongTask` 推送触发 `Chat/Reconnect`）
  - `state` ∈ `["failed","error","canceled","cancelled"]` → 错误/取消终态
- `event_type === "agent_message"`:
  - `metadata.kind` ∈ `["text", "text_message", undefined]` → 面向用户的正文；`thinking*` / `round_*` / `start_prepare_tool_call` / `end_prepare_tool_call` / `skill_selected` / `tool_call_error` → 仅记录审计轨迹，不混入正文。

### 2.3 底层直调 REST API 静态与实时排查结果

1. **Mavens 前端包（1.5.4 & 1.6.16）**：不存在任何直接创建/查询外呼任务的公开 REST 路由；全部招聘工具均由服务端 AIRunner 编排调用内部微服务。
2. **历史记录中暴露的真实后端工具地址**（见第 3.1 节 Turn 4）：`InterviewToolsApi/SendOutboundCall` 实际指向北森内网 K8s/PaaS 地址 `http://qs-interviewtoolsapi-interviewtools.service.bspaas.com/interview/sendOutboundCall`，公网 `cloud.italent.cn` 不可直连。
3. **招聘主前端包（`ai-evaluation-resume-card-table-9.15.33.min.js`）**：仅出现视图/筛选字段引用（`Recruitment.SingleObjectListView.SelfReservationDetailTableList`、`Recruitment.SelfReservationDetailSearchView`、`Recruitment.PersonProfile.LastOutTaskId`、`LastSmartCallDetailIntentionTagId`）。实测只读探测 `GET /api/v2/UI/IndexPage/GetTableList?metaObjName=Recruitment.Reserve&listViewName=Recruitment.SingleObjectListView.SelfReservationDetailTableList` 返回 `200` 但空列定义，后续 `POST /api/v2/UI/TableList` 返回 `500`——说明缺少完整页面初始化上下文，且不含外呼发起或通话摘要/录音接口。

---

## 3. 真实历史外呼会话全链路协议轨迹（100% 只读回读，已脱敏）

### 3.1 会话 A：`2026-10-28` 自助约面 AI 外呼全成功样本

- **Mavens `taskId`**：`dc4084e0-c2b9-49d3-a8fc-a0a9c8b1b72f`（4 轮对话，1 个已完成 `AsyncTask`，`GetState` 为 `null`，`FileResource` 无工作区 `code:"417"`）
- **核心结论**：**确认端到端跑通**！全流程共 4 轮：

| 轮次 | `conversationId` | 用户输入（脱敏） | 服务端 Tool Call 序列 & 参数摘要 | 关键观察 |
|---|---|---|---|---|
| Turn 1 | `6b1fd1b4-ac4b-47e0-8f8c-8ae318575c5c` | 给「精益实习生」职位、初试-未处理下的「朱鹏」发起自助约面（面试官 `[INTERVIEWER]`，初试，默认评价表，周四/五 14:00-16:00，60分钟，腾讯会议，**外呼跟候选人约一下**，成功后发邮件） | 1. `view_skill` (`name: "auto-interview-scheduler"`)<br>2. `MainProcessToolsApi/SearchApplyByApplicantInfo` (`Name:["朱鹏"]`)<br>3. `MainProcessToolsApi/GetPhaseStatusList` (`jobId:"7f68deef-..."`)<br>4. `InterviewToolsApi/GetInterviewData` (`applyIds:["7e43b380-..."]`)<br>5. `InterviewToolsApi/GetVideoTools` (`applyIds`)<br>6. `InterviewToolsApi/GetInterviewLocations` (`keyword:""`)<br>7. `InterviewToolsApi/GetInterviewer` (`name:"[INTERVIEWER]"`)<br>8. `InterviewToolsApi/GetInterviewerSchdules` (`interviewerIds:[642132851], durationMinutes:60, interviewWayId:3`)<br>9. `MainProcessToolsApi/SearchApplyByPhaseAndStatus` / `SearchApply` / `recruitMain/bs_get_apply_detail` | **重要**：此轮未发 `ask_user_question` 中断帧，而是以**普通 `completed` 文本回复**输出约面确认卡，提醒「朱鹏已在初试-进行中，无需转移阶段」，并要求用户二选一确认预约通知方式：**外呼(3)** vs **邮件(1)+短信(2)**（互斥，外呼时间池上限 15 个时段）。 |
| Turn 2 | `8bf6bfb5-80d8-4fd6-825a-99af3fc1ac86` | `外呼(3)：` | 1. `InterviewToolsApi/SaveSelfReservation`（见下方完整参数）→ `success`<br>2. `InterviewToolsApi/SendOutboundCall` (`{"taskId":"f0b97fb6-caf6-4f1d-a989-63917edc9111"}`) → **`failed`** | `SaveSelfReservation` 成功创建 4 个可选时段并生成自助约面外呼业务任务 ID `f0b97fb6-...`；但首次拨打失败，报错 **「没有智能外呼账号数据」**（未绑定/初始化外呼账号），预约单本身保留。 |
| Turn 3 | `67102d33-60fd-4d90-8025-28059a92b2dc` | `重新外呼` | 1. `InterviewToolsApi/SendOutboundCall` (`{"taskId":"f0b97fb6-caf6-4f1d-a989-63917edc9111"}`) → **`success`** | 复用同一 `f0b97fb6-...` 重试成功！立即创建异步任务 `9ac15178-e384-4ae5-81b4-ecce1202548d`（【朱鹏的外呼任务】），提示约 5 分钟完成。 |
| Turn 4 | `8033d59b-09d6-4e6e-9617-2848c240963e` | `查看朱鹏的外呼任务执行结果`（即 `asyncTask.viewResultPrompt`） | 1. `InterviewToolsApi/SendOutboundCall`（`round:0` 系统注入回调结果查询，目标 `http://qs-interviewtoolsapi-interviewtools.service.bspaas.com/interview/sendOutboundCall`，`body:{"taskId":"f0b97fb6-..."}`） | 返回结构化外呼结果表 + AI 通话摘要（详见 3.1.2）。 |

#### 3.1.1 实测 `InterviewToolsApi/SaveSelfReservation` 完整参数结构

```json
{
  "applicants": [{ "applyId": "7e43b380-ccef-4ad5-8558-6231a8d37d4f" }],
  "interviewerIds": [642132851],
  "interviewTypeId": "e3d2f0dc-846a-424a-a54d-cf216fa45e40",
  "evaluationTableId": "68e006b2-7451-43cf-b4ef-049cc5880b50",
  "interviewWayId": 3,
  "duration": 60,
  "applicantSelfReservationNoticeSetting": [3],
  "applicantNoticeSetting": [1, 2],
  "videoWay": 4,
  "videoAppAccountId": "00000000-0000-0000-0000-000000000000",
  "videoInterviewJobType": 0,
  "reservableTimes": [
    { "startTime": "2026-10-29 14:00:00", "endTime": "2026-10-29 15:00:00" },
    { "startTime": "2026-10-29 15:00:00", "endTime": "2026-10-29 16:00:00" },
    { "startTime": "2026-10-30 14:00:00", "endTime": "2026-10-30 15:00:00" },
    { "startTime": "2026-10-30 15:00:00", "endTime": "2026-10-30 16:00:00" }
  ]
}
```
> 枚举含义：`interviewWayId=3`（视频面试），`videoWay=4`（腾讯会议），`applicantSelfReservationNoticeSetting=[3]`（仅 AI 智能外呼通知，与 `1=邮件`/`2=短信` 互斥），`applicantNoticeSetting=[1,2]`（选定时间后的确认通知：邮件+短信）。

#### 3.1.2 实测 `AsyncTask` 结构与外呼回读内容

```json
{
  "asyncTaskId": "9ac15178-e384-4ae5-81b4-ecce1202548d",
  "agentCode": "AIRecruiter",
  "taskId": "dc4084e0-c2b9-49d3-a8fc-a0a9c8b1b72f",
  "conversationId": "67102d33-60fd-4d90-8025-28059a92b2dc",
  "userId": 642161230,
  "label": "朱鹏的外呼任务",
  "logicalStatus": "CompletedRead",
  "isVisible": true,
  "isRetryable": false,
  "isCancellable": false,
  "startTime": "2026-10-28 11:05",
  "endTime": "2026-10-28 11:09",
  "errorMessage": null,
  "viewResultPrompt": "查看朱鹏的外呼任务执行结果",
  "progressPercent": 1,
  "completedCount": 0,
  "totalCount": 1,
  "estimatedEndTimeText": "约5分钟后完成",
  "customStatusText": "外呼拨打完成"
}
```

- **外呼回读结构化字段**（来自 Turn 4 助手回复，**无录音文件 URL、无逐字稿附件**）：
  - 候选人：`朱鹏`
  - 通话状态：`已接通`
  - 通话时间：`2026-10-28 11:05:55`
  - 通话时长：`2分52秒`
  - 最终选择：`2026年10月30日（周五）14:00-15:00`
  - 面试方式：`线上远程视频面试`（腾讯会议）
  - 通话摘要：AI 总结了自动约面确认过程及候选人追问的岗位/是否真人/薪资福利等关键点。

### 3.2 会话 B：`2026-10-23`「ai电话」——信息收集 / 求职意向外呼探索

- **Mavens `taskId`**：`1bb3d7fb-6235-485f-a39b-f1a912633b23`（4 轮对话，0 个 `AsyncTask`）
- **Tool 序列**：`MainProcessToolsApi/GetJob` (`keyword:"精益实习生"`) → `recruitMain/bs_search_apply_list` (`name:["[CANDIDATE_REDACTED]"], jobId:"7f68deef-..."`) → `MainProcessToolsApi/GetIntentionCallTemplates` (`{}`)
- **关键发现**：
  1. `AIRecruiter` 原生支持第二类外呼：**求职意向 / 信息收集智能外呼**（用于询问求职意向、摸底关键信息）。
  2. 2026-10-23 实测 `GetIntentionCallTemplates` 返回空，阻断提示：**「当前系统中暂无启用的信息收集外呼模板，无法发起外呼」**。
  3. `AIRecruiter` **不支持通过对话创建外呼模板**，必须由 HR 先在北森后台「智能外呼 / 外呼管理」创建并启用模板后方可调用。

### 3.3 会话 C：`2026-10-21`「外呼，157****2171」——直接拨打裸手机号边界验证

- **Mavens `taskId`**：`0a830d0f-65ab-4137-93b8-32593259a63b`（2 轮对话，0 个 `AsyncTask`）
- **Tool 序列**：`MainProcessToolsApi/SearchApplyByApplicantInfo` (`Mobile:["157****2171"]`) → `MainProcessToolsApi/GetSearchFields` → `MainProcessToolsApi/Search` (`RecruitV6SearchSpecialResume: "157****2171"`)
- **硬边界确认**：当手机号在申请记录与人才库均无档案时，即使用户追问「你直接呼叫」，`AIRecruiter` 明确拒绝：**「外呼功能需要候选人先在系统中有档案（应聘者ID），无法直接拨打裸手机号」**。

---

## 4. 租户 `616719` 下 `AIRecruiter` AI 电话能力全景矩阵

基于 `GetBasicSettings`、`GetSkillList`（10 项官方技能）与 3 份真实历史会话回读：

| 外呼场景 | 底层机制 | 当前租户可用性 | 前置条件 / 硬限制 |
|---|---|---|---|
| **1. 自助约面 AI 电话外呼**（自动约面） | `/skill://auto-interview-scheduler` → `SaveSelfReservation(notice=[3])` + `SendOutboundCall` | **✅ 已实证可用**（`2026-10-28` 拨打成功并回读结果） | 1. 候选人须在北森有有效 `applyId`<br>2. 租户已开通并绑定智能外呼账号（未绑定会报「没有智能外呼账号数据」）<br>3. 通知方式 `外呼(3)` 与邮件/短信互斥；可选时间池 ≤ 15 个时段<br>4. 仅支持新建自助约面，不支持改期 |
| **2. 求职意向 / 信息收集 AI 外呼** | `GetIntentionCallTemplates` + 意向外呼工具 | **⚠️ 依赖后台模板配置**（`2026-10-23` 为 0 个启用模板） | 1. 候选人须在北森有档案（`applicantId`/`applyId`）<br>2. 须先在北森后台「智能外呼/外呼管理」创建并启用至少 1 个信息收集外呼模板 |
| **3. 直接拨打任意裸手机号 / 自定义即席话术** | 无对应工具 | **❌ 北森原生不支持** | 必须先录入候选人档案，且话术须走约面固定流程或预设外呼模板 |
| **4. 异步任务追踪与通话摘要回读** | `GetAsyncTaskListByCursor` + `Chat/Chat(viewResultPrompt, asyncTaskId)` + `GetTaskHistoryV2` | **✅ 已实证可用** | 返回接通状态、拨打时间、时长、所选时段与 AI 摘要；Mavens 通道不返回音频录音直链或逐字稿文件 |

---

## 5. 架构方案对比与推荐决策

### 5.1 Path A vs Path B vs Hybrid 实证对比

| 维度 | Path A：纯 Mavens `AIRecruiter` 编排 | Path B：直调北森底层外呼 REST API | **推荐方案：Hybrid-Preflight（DSH 确定性预检 + Mavens `AIRecruiter` 执行与回读）** |
|---|---|---|---|
| **今日可行性** | ✅ 立即可用（所有接口均已 `HTTP 200` 实证） | ❌ **当前不可行**：`SendOutboundCall` 位于北森内网 `*.service.bspaas.com`，公网无已验证直调创建/回读接口 | ✅ **立即可用，且兼顾确定性与零未知逆向风险** |
| **参数确定性与防误拨** | ⚠️ 依赖自然语言 prompt，存在重名候选人/面试官歧义与多轮追问不确定性 | ✅ 确定性最高 | ✅ **预检阶段全部用 DSH 既有北森只读 API 精确锁定 `applyId`/岗位/面试官/时段**，零 Mavens 写入即生成确定性预览卡 |
| **外呼发起与重试** | ✅ 支持 `SaveSelfReservation` + `SendOutboundCall`；`AsyncTask` 原生留痕 | ❌ 缺直调写协议 | ✅ 确认后通过 Mavens 发起，并用本地 `operationId` 账本 + 0 重试策略防止重复拨打 |
| **延迟与稳定性** | 中（LLM 推理 10–30s + 外呼异步 3–5 分钟） | 低 | 中（预检 <2s，发起 10–30s，状态轮询 `GetAsyncTaskListByCursor` <1s，历史已有结果零写回读 <1s） |
| **额度/录音/逐字稿可见性** | 仅可见报错（「没有智能外呼账号数据」）与 AI 通话摘要，不可见剩余分钟数与录音 | 若后续抓包北森「外呼管理」页可补齐 | Phase 2 先交付可用闭环；Phase 3 可按需追加只读 REST 补齐余额与录音回读 |

### 5.2 推荐架构与 DSH 工具分层设计（Phase 2 蓝图）

复用 `packages/dsh-plugin-recruiting/src/host/services/` 既有分层，新增独立模块 `beisen-mavens-phone-service.ts`（复用 `beisen-web-session-bridge.ts` + `beisen-web-quark.ts`，Quark 策略按 `app='AIIntelligent'` 独立缓存）：

1. **`recruit_beisen_phone_status`（100% 只读）**
   - 校验 DSH 北森个人会话 + `AIIntelligent` Quark 策略 + `AIRecruiter` 权限，列出近期外呼相关 Mavens 会话与对应 `AsyncTask` 状态（`GetUserTasksByCursor` + `GetAsyncTaskListByCursor`），零写入。
2. **`recruit_beisen_phone_readback`（只读优先 / 显式拉取结果）**
   - 给定 `taskId`（及可选 `asyncTaskId`）：
     1. 先查 `GetAsyncTaskListByCursor` 与 `GetTaskHistoryV2`；若历史中已存在对应 `viewResultPrompt` 的完成回复，**直接纯只读解析返回**（0 POST 写）；
     2. 仅当任务 `logicalStatus === "CompletedUnread"` 且历史尚无结果轮次时，才按 `operationId` 幂等发送一次 `Chat/Chat(text: viewResultPrompt, asyncTaskId)` 拉取结果（不会重拨电话），结构化提取：通话状态、时间、时长、所选时段、AI 摘要，并强制脱敏手机号/链接。
3. **`recruit_beisen_phone_call`（两段式 HITL 发起，默认 `execute: false`）**
   - **Stage 1（`execute: false` 预览预检，0 Mavens 写入）**：
     - 校验必填字段：场景（`self_reservation_call` / `intention_call`）、唯一候选人 `applyId`（强制先查清，严禁裸手机号）、岗位、面试官、面试方式、时长、可选时段（1–15 个）；
     - 校验时间窗（见下节）；
     - 生成带 `previewHash` / `confirmToken`（5 分钟有效）的精简中文确认卡，返回给 HR 确认。
   - **Stage 2（`execute: true` + `operationId` + `confirmToken`）**：
     - 严格单候选人（每次仅限 1 名候选人，禁止批量外呼）；
     - 先落盘 0600 幂等账本 `~/.local/state/beisen-web/phone-call-ledger/<operationId>.json`（`flag: 'wx'`，重用同 `operationId` 直接拒绝 `OPERATION_ALREADY_ATTEMPTED_READ_HISTORY`；网络超时/SSE 断连记录 `outcome_unknown`，**严禁换 ID 自动重试**，必须先回读 `GetTaskHistoryV2` + `GetAsyncTaskListByCursor`）；
     - 调用 `Chat/CreateTask` → `Chat/Chat`（附精确结构化提示词，明确锁定 `applyId`、面试官、时段与「通知方式=外呼(3)」）；
     - **严禁自动代答**：若服务端返回 `ask_user_question`（`input_required`）或普通文本二次确认，立即停止并原样透传问题 + `taskId`/`conversationId` 给 HR；仅在 HR 再次明确回复后，通过独立显式动作提交 `Chat/Continue`（`behavior: "allow"`）或 `Chat/StopConversation` 取消。

### 5.3 必须代码级落地的安全与治理护栏（Hard Guards）

| 护栏项 | 具体规则 |
|---|---|
| **角色归属（Ownership）** | 仅限 **`@beisen`（北森专员）** 与 **`@zp`（招聘总控）** 调用；按既有架构：`@beisen` 执行具体北森外呼与回读，`@zp` 可直接查状态/回读并在受控确认后调度或执行 |
| **硬隔离封禁（Hard Block）** | 在 `dsh-plugin.ts` 的 `DINGTALK_HM_FORBIDDEN_BEISEN_WEB_TOOLS` 与 `commission-isolation.ts` 中**代码级永久硬封禁**：① **`@xs`（销售提成 Bot）**；② **`[DINGTALK_HM_SESSION]`（外部钉钉用人部门会话）**；③ **一切定时任务/巡检/自动唤醒回合**（`detectAutomatedTurnSource()` 命中即硬拒外呼发起，只读回读除外） |
| **拨打时间窗硬门禁** | 默认仅允许 **Asia/Shanghai `09:00–21:00`** 发起外呼（非该时段直接拒绝 `BEISEN_PHONE_OUTSIDE_CALLING_WINDOW`，防止深夜扰民） |
| **幂等与 0 重试红线** | 每次 `CreateTask` / `Chat` / `Continue` 强制绑定稳定 `operationId` 与意图哈希；发送前先落盘 `wx` 账本；任何网络异常或 SSE 中断记 `outcome_unknown` 并 0 重试，强制先回读 |
| **反外泄脱敏** | 所有日志、回报摘要与本地账本强制掩码手机号（`157****2171`）、屏蔽 `quark_s`/Cookie/签名 URL；账本仅存 `intentHash`、`taskId`、`asyncTaskId` 与状态，不存候选人敏感原文 |

---

## 6. 建议下一步：面向 Owner（朱鹏）的单一受控实测方案（待批准）

> **说明**：本方案在 Owner 明确回复批准前 **绝对不会执行**。全部操作仅针对 Owner 本人测试申请记录，零影响任何外部真实候选人。

### 6.1 前置核对（0 拨打）
1. 确认目标测试对象：**仅限 Owner 本人测试记录**（候选人「朱鹏」，手机号 `157****2171`，测试职位「精益实习生」`jobId: 7f68deef-2d6a-4982-995e-e625f30f22ab` / `applyId: 7e43b380-ccef-4ad5-8558-6231a8d37d4f`，或 Owner 新指定的自有测试 `applyId`）。
2. 确认测试时段：**Asia/Shanghai 09:00–21:00 内**，Owner 本人手机在身边可接听并挂断/完成约面测试。
3. 确认面试官与可选时段：使用 Owner 指定的内部测试面试官与 2 个未来测试时间段（避免打扰无关业务面试官），并确认测试完成后是否需要立即取消该测试约面单。

### 6.2 受控执行步骤（单次全闭环验收）
1. **Step 1（只读状态校验）**：运行 `recruit_beisen_phone_status`，确认 DSH `session.json` → `AIIntelligent` Quark 签名 → `AIRecruiter` 健康通过。
2. **Step 2（预检预览，0 写入）**：运行 `recruit_beisen_phone_call(execute: false)`，输出完整确认卡（候选人=朱鹏、屏蔽手机号 `157****2171`、时段列表、通知方式=外呼(3)、时间窗检查通过），等待 Owner 明确回复「确认发起」。
3. **Step 3（受控单次发起）**：以稳定 `operationId` 执行 `execute: true`：
   - 验证 `CreateTask` → `Chat/Chat` SSE 全帧解析；
   - 若触发 `ask_user_question` 或文本确认轮次，验证**不会自动代答**，原样回显由 Owner 二次确认后再走 `Chat/Continue` 或下一轮回复；
   - 捕获生成的 `asyncTaskId` 并核对本地 `phone-call-ledger` 幂等记录。
4. **Step 4（异步轮询与回读验收）**：
   - Owner 接听 AI 电话（验证真实来电与对话），挂断后每 15s 只读轮询 `GetAsyncTaskListByCursor` 直至 `CompletedUnread`；
   - 调用 `recruit_beisen_phone_readback` 提取结构化通话状态、通话时长、所选时段与 AI 通话摘要，验证再次调用时直接命中历史缓存（0 重复 POST、0 重复拨打）。
5. **Step 5（可选验证：意向外呼模板检查）**：若 Owner 希望同时打通「求职意向 / 信息收集 AI 外呼」，请先在北森后台「智能外呼 / 外呼管理」确认或启用 1 个测试模板，随后我们可单次验证 `GetIntentionCallTemplates` 返回结构与发起流程。
