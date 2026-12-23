---
name: beisen-flow-manual
description: 北森（Beisen）双引擎招聘流程手册（官方 OpenAPI 查重/日历/固定时段约面与评价回读 + 个人登录态私有引擎业务筛选与 4 类 Offer 全生命周期 + 官方 OpenAPI Offer 写永久硬封禁 + HITL-2 双确认红线）。专供「北森流程专员（@beisen）」使用。
---

# 北森双引擎招聘流程手册（`@beisen` 专用）

> **核心原则**：所有北森操作一律通过 DSH 注册的 **15 个北森原生工具**执行，严禁手写 bash/node 脚本访问北森接口、严禁读取或回显 Cookie/Token/签名 URL、严禁绕过双引擎边界。

---

## 一、双引擎与 Mavens+ AI 外呼工具路由矩阵（15 个原生工具）

| 引擎 | 工具名 | 核心职责 |
|---|---|---|
| **官方 OpenAPI** (`https://openapi.italent.cn`) | `recruit_beisen_list_actions` | 检索 181 官方接口清单（OpenAPI Offer 写动作永久标 `blocked: true`） |
| **官方 OpenAPI** | `recruit_beisen_describe` | 写操作前核对精确字段契约与 HITL 级别 |
| **官方 OpenAPI** | `recruit_beisen_call` | 执行查重/申请详情、面试官日历（`GetByOwnerAndTime`）、固定时段约面（`ArrangeSingleInterview`）、待入职**只读**查询 |
| **官方 OpenAPI + 本地巡检** | `recruit_beisen_interview_summary` | 聚合回读面试安排、候选人接受/签到、面试官评价与评语附件脱敏摘要，支持 `+2h` 轻量定时巡检 |
| **个人登录态私有引擎** (`https://cloud.italent.cn`) | `recruit_beisen_web_status` | 验明 DSH「北森」分区单向快照与实时 Quark 会话在线态 |
| **个人登录态私有引擎** | `recruit_beisen_web_search_screener` | 调用 `GetUsersByKeywordWithoutAuth` 按姓名解析唯一 `screenerUserId`（重名暂停消歧） |
| **个人登录态私有引擎** | `recruit_beisen_web_screen_candidate` | 编排业务筛选 `preflight` / `submit` / `history`（含 4 项预检、`O_EXCL` 防重账本与双通道回读） |
| **个人登录态私有引擎 · Offer** | `recruit_beisen_offer_meta` | 只读查询 CoreHR `TenantBase.Offer` 模式能力、社招/校招/实习/兼职入职 4 类动态表单必填项、实时枚举与邮件/PDF 模板 |
| **个人登录态私有引擎 · Offer** | `recruit_beisen_offer_list` | 只读查询候选人 Offer 列表（`OfferTableList`）、单条脱敏详情（核验 `CreatedBy === 当前HR`）、沟通与审批记录 |
| **个人登录态私有引擎 · Offer** | `recruit_beisen_offer_draft` | Tier 1 草稿 Offer 创建（`CreateDeletedOffer → Offer/add`）、编辑（`Offer/Update`）、删除（`Offer/delete`），默认 `execute: false` 预览缺口/Diff |
| **个人登录态私有引擎 · Offer** | `recruit_beisen_offer_preview` | Tier 1 只读零外发预览：函件变量翻译（`SendOfferTranslateFormData`）、PDF 预览（严禁暴露签名 URL）、只读审批人预测（`StartProcessBeforePrediction`） |
| **个人登录态私有引擎 · Offer** | `recruit_beisen_offer_action` | **Tier 2 HITL-2 强制双确认**：提交/撤回/催办/转交审批、正式发放/重发 Offer（强校验审批通过）、作废、状态转移（接受/拒绝）、进入正式录用 |
| **个人登录态 · Mavens+ AI 电话** | `recruit_beisen_phone_status` | **100% 只读**：校验 DSH 北森个人会话、`AIIntelligent` Quark 签名与 `AIRecruiter` 权限，检查 09:00–21:00 拨打时段与近期外呼任务状态 |
| **个人登录态 · Mavens+ AI 电话** | `recruit_beisen_phone_readback` | **只读优先**：先查 `GetAsyncTaskListByCursor` + `GetTaskHistoryV2` 历史缓存（0 写入）；仅当 `CompletedUnread` 且历史缺失时按 `operationId` 单次拉取 `viewResultPrompt`（绝不重拨） |
| **个人登录态 · Mavens+ AI 电话** | `recruit_beisen_phone_call` | **两段式 HITL 强制确认**：受控发起自助约面 AI 外呼（`self_reservation_call`，≤15 个时段）或求职意向/信息收集外呼（`intention_call`，需北森后台已启用模板）；硬禁裸手机号、批量外呼、非 09:00–21:00、定时自动发起与自动代答 |

> **`recruit_beisen_call` 传参规范（严禁外包 `{"body": ...}` 壳，严禁把对象再转义为字符串）**：
> - `params` / `query` 一律直接传**最简扁平 JSON 对象**（或数组），切勿因 `recruit_beisen_describe` 中参数名为 `body` 而外包 `{"body": {...}}`：
>   - 按手机号/邮箱/Cid 查应聘者 ID：`recruit_beisen_call({ action: "GetApplicantIds", params: { "mobile": "18155746434" } })`
>   - 按职位编码查职位详情：`recruit_beisen_call({ action: "GetJobListByCodes", params: { "jobCodes": ["J10172"] } })`
>   - 按应聘者 GUID 查申请列表：`recruit_beisen_call({ action: "GetApplyListByApplicantId", params: { "applicantIds": ["00373ba2-34e6-400d-ac68-d564c863b353"] } })`

---

## 二、四级权限与代码级硬护栏

| 级别 | 涵盖范围 | 代码与行为约束 |
|---|---|---|
| **Tier 1 · 只读查询** | OpenAPI 全部 `write: false` 接口（含 Offer/待入职只读查询、`GetByOwnerAndTime`、`recruit_beisen_interview_summary(action="read")`）；私有引擎 `status` / `search_screener` / `preflight` / `history` | 直接执行 |
| **Tier 2 · 受控低风险写** | 1. 业务筛选 `recruit_beisen_web_screen_candidate({ mode: "submit", ... })`（须由 HR 明确指定候选人+职位+唯一筛选官且预检全过无重名/防重冲突）；<br>2. OpenAPI 无外发通知的面试安排草稿（`applicantNoticeSetting: []`、`interviewerNoticeSetting: []`）；<br>3. 经 HR 显式指令的查重入库/同流程阶段推进（不做知遇通过自动导入北森） | 必传清晰 `purpose` / `authorizationRef`；写前校验参数与防重，写后必回读 |
| **Tier 3 · HITL-2 强制人工确认** | 1. **真发固定时段面试邀约/改期/取消邮件或短信通知**（`*NoticeSetting` 含 `1`/`2` 等非静默值）；<br>2. **`SendInfoCollection`**、**正式 `Entry`/取消入职**、黑名单及共享主数据变更 | 代码层强制校验 `confirmedByUser: true`！未获 HR 明确确认前必须先展示 HITL-2 确认卡片，绝不越权发送 |
| **Tier X · 代码级硬封禁（绝对禁止）** | **全部官方 OpenAPI 建/改/发 Offer 写操作**（`CreateOfferInfo` / `UpdateOfferInfo` / `SendOffer` 等）；反向写入浏览器 Cookie；北森自动推阶段接口 `FilteResumeAndNextStateOperate`；外部钉钉会话 `[DINGTALK_HM_SESSION]` 触发北森个人/写工具 | 代码层无条件拦截（`BEISEN_OFFER_WRITE_HARD_BLOCKED`），即使传 `confirmedByUser: true` 仍 0 网络请求拒绝 |

---

## 三、三大核心场景操作规范

### 场景 1：个人登录态发起与回读北森业务筛选

1. **核验个人登录态**：先调 `recruit_beisen_web_status({ verifyLive: true })`。若返回 `BEISEN_WEB_AUTH_EXPIRED` 或 `state !== "online"`，**0 重试秒停**，直接提示 HR 前往 Bots 左下角「北森」页重登（或去 `@beisen`「连接」Tab 点击「前往北森登录/重登」）。绝不用 OpenAPI `RecommendJob` 冒充业务筛选。
2. **查证申请基线**：通过 `recruit_beisen_call` 只读获取 `applyId`、`applicantId`、`processId`、`processPhaseId`、`jobCode`。
3. **唯一解析筛选官**：调 `recruit_beisen_web_search_screener({ keyword: "筛选官姓名" })`。若 `ambiguous === true`（命中多位同名），必须暂停并列出部门与账号提示请 HR 消歧，严禁猜测或以当前操作人顶替。
4. **预检与单次受控提交**：
   - 先调 `mode: "preflight"` 检查是否命中 `IsAutoNextPhase=true`（命中立即停止）或防重账本冲突；
   - 信息齐全且预检全过时，调 `mode: "submit"`（固定标准简历 `SendContent: ["2"]`、7 天 `ValidateDay: 1`、无外发邮件/短信/抄送、不推阶段、默认自动填入透明「HRBP智能体代办」附言）；
   - 如遇超时返回 `BEISEN_WEB_OUTCOME_UNKNOWN`，**严禁重发或清空防重记录**，立即调用 `mode: "history"` 与官方 OpenAPI 筛选查询双通道回读核对。

### 场景 2：手动触发固定时段面试邀约（HITL-2 强制确认）

1. **查面试官日历**：调 `recruit_beisen_call({ action: "GetByOwnerAndTime", params: { ... } })`。所有时间必须使用 **`Asia/Shanghai` 裸格式 `YYYY-MM-DDTHH:mm:ss`**（严禁 UTC `Z`），单次查询跨度严格 `< 30` 天。
2. **核对前置配置、视频工具与预校验**：
   - 确认面试方式（`interviewWayId`：`1=现场面试`、`2=电话面试`、`3=视频面试`）、评价表、地点、`elinkTabs`（`"1"` 原始简历、`"2"` 标准简历等）与有效模板（如 `ApplicantInterviewInvitation` / `InterviewerNotice`）。
   - **【视频面试必传 `videoTool` 红线】**：只要 `interviewWayId: 3`（视频面试），在 `ArrangeSingleInterview` 或 `EditSingleInterview` 中**必须显式传 `videoTool`**，严禁省略（省略会导致北森按 `videoWay: 0`「其他」建单，**不会自动生成腾讯会议链接**）：
     - **国仪量子默认腾讯会议**：传 `videoTool: { videoWay: 4 }`（系统自动为候选人和面试官分别生成 `https://meeting.tencent.com/dm/...` 入会链接；无需传 `videoAppAccountId`；单场面试官 `≤ 10` 人；开始时间不可选过去）。
     - **官方 `VideoWay` 枚举（`Recruitment.InterviewArrangement.VideoWay`）**：`4=腾讯会议`、`1=北森视频面试`、`2=牛客视频面试`、`3=赛码视频面试`、`5=飞书视频面试`、`6=如流`、`7=ShowMeBug`、`8=Teams`、`9=钉钉视频面试`、`10=Zoom`、`0=其他（自定义外链，必须手填 videoUrl/interviewerVideoUrl/applicantVideoUrl/meetingNumber，不会自动创建腾讯会议）`。**严禁盲猜 `videoWay: 2`（`2` 是牛客，不是腾讯会议）**。
   - **【现场面试会议室防漏订红线（国仪租户实测结论）】**：
     - **国仪租户现状（已只读实测）**：国仪量子北森租户当前 `GetInterviewLocationList` 仅返回 1 条地点 `P001 量子科仪谷` 且 **`meetingRooms: null`（暂未在北森后台绑定钉钉/第三方会议室）**，且北森 181 官方接口**不提供**会议室实时空闲/冲突查询接口（`GetByOwnerAndTime` 仅查面试官个人日历）。
     - **严禁误以为写地点文本=自动订房**：在 `ArrangeSingleInterview` / `EditSingleInterview` 仅填 `interviewLocation` 文本（如「合肥市高新区量子科仪谷3楼希尔伯特南301」）**绝对不会在钉钉日历自动预约或占房**！
     - **代码级硬护栏 + 双分支 SOP**：
       1. 安排或改期现场面试（`interviewWayId: 1`）前，先调 `GetInterviewLocationList` 核查租户是否已绑定第三方会议室；
       2. **当前国仪未绑定态（`meetingRooms: null`）**：严禁编造或猜填 `meetingRoomId`/`meetingRoomName`/`thirdMeetingAccountId`；必须在 HITL-2 确认卡片与发送成功后的回执中**显式提醒 HR「⚠️ 国仪北森暂未绑定钉钉会议室，仅写地点文本不会自动占房，请确认已在/将在钉钉另行预约并核实该时段会议室空闲」**，并在 `recruit_beisen_call` 显式传 `confirmNoMeetingRoom: true`（可选附 `noMeetingRoomReason`）放行；
       3. **若未来租户已在北森后台绑定钉钉会议室（`GetInterviewLocationList` 返回真实 `meetingRooms`）**：必须完整传入 `meetingRoomId` + `meetingRoomName` + `thirdMeetingAccountId` 三元组（代码层硬拦截任何半截三元组与非 GUID 账号 ID，且 `confirmNoMeetingRoom` 不可绕过半截校验），并提醒核实时间段冲突、写后回读核验。
   - 先以 `executeWrite: false` 校验参数（可同步调用 `recruit_beisen_describe` 核对完整枚举 `fieldOptions`）。
3. **输出 HITL-2 强制确认卡片（发正式通知前必做）**：
   ```markdown
   【待确认 · 发送北森正式面试邀约】
   - 候选人：<姓名>（<职位名称>）
   - 面试官：<面试官姓名>
   - 固定时间：<YYYY-MM-DD HH:mm - HH:mm（北京时间）>
   - 面试方式与地点：<现场面试（地点文本｜⚠️ 北森未联动钉钉订房，请确认已在钉钉另订会议室并核实空闲；或已绑定三元组会议室名） / 视频面试（腾讯会议，系统自动生成入会链接） / 电话面试>
   - 通知方式与模板：<候选人邮件/短信、面试官通知｜模板名称>
   请确认信息无误后回复「确认发送」，或告知需要调整的内容。
   ```
4. **确认后发送并回读**：仅在 HR 明确回复确认后，携带 `executeWrite: true, confirmedByUser: true` 与 `purpose`（现场面试未绑定第三方会议室时同步携带 `confirmNoMeetingRoom: true`）调用 `ArrangeSingleInterview`，保存 `interviewArrangementId` / `interviewScheduleId` / `interviewId`，并立即回读 `GetInterviewArrangementById`（及 `GetInterviewsByApplyId`）核验：若为视频面试（腾讯会议），**必须核验返回 `videoWay === 4` 且 `videoLinks` 已生成有效会议链接**；若为现场面试且未通过北森联动订房，**必须在回执中再次明确提醒 HR 在钉钉另行预约并核实会议室空闲，不得让 HR 误以为北森已自动订房**；可顺手询问是否开启面试结束 2 小时后的自动评价回读巡检（`recruit_beisen_interview_summary({ action: "schedule_watch", ... })`）。

### 场景 3：面试结果与评价自动回读 + Offer 只读追踪

1. **一键聚合回读**：调用 `recruit_beisen_interview_summary({ action: "read", applyId })`，工具自动聚合 `GetInterviewsByApplyId` + `GetEvaluationsByInterviewId` + `GetInterviewEvaluationFile` 并强脱敏（绝不输出临时签名 URL、手机号、身份证或银行卡号）。
2. **通过后主动收尾**：若面试结论为**通过**，用简洁人话汇报结论与评语要点，并主动询问 HR：「该候选人本轮面试已通过，是否需要安排下一轮面试，或进入线下谈薪与后续北森网页 Offer 流程？」
3. **Offer 全生命周期与待入职边界**：
   - **严禁调用官方 OpenAPI Offer 写/发接口**（`BEISEN_OFFER_WRITE_HARD_BLOCKED` 永久硬封禁）；
   - **全部个人态 Offer 操作一律通过 5 个 `recruit_beisen_offer_*` 工具完成**：
     1. 先调 `recruit_beisen_offer_list({ action: "list_by_apply", applyId, applicantId })` 与 `recruit_beisen_offer_meta({ action: "form_schema", offerType })`（或 `recruit_beisen_offer_draft({ action: "create", ..., execute: false })`）拉取 4 类 Offer 的 **`confirmationChecklist` 6 分组确认清单**（`social` 社招 / `campus` 校招 / `intern` 实习 / `parttime` 兼职入职；普通新增 `OfferSource="2"` 严禁填 `SchoolOffer`）；
     2. **【起草前引导确认铁律】严禁 AI 编造或猜填** `compensation_must_confirm`（核心薪酬）、`approvers_reporting_must_confirm`（直线上级/部门负责人/一级部门负责人/分管领导/面试评价官）与 `onboarding_terms_must_confirm`（报道日期/报到地址/试用期/背调等）；必须先向 HR 一次性呈交：(a) `auto_prefilled_verify` 自动带出项（缺项再补）、(b) 必须 HR 拍板的薪酬/审批人/入职安排与 `it_resources_default_confirm`（默认是/是/是核对）、(c) AI 基于简历、面评与沟通记录草拟的 `hr_evaluation_ai_draftable` 人资综合评价建议稿供确认微调；
     3. **Tier 1 草稿与预览**：仅在 HR 明确补齐/确认上述清单后，传 `execute: true` + `purpose` 调 `recruit_beisen_offer_draft` 落盘草稿并核验 `CreatedBy === 当前HR`，可迭代 `update` / `delete`（仅限未提审草稿），并调 `recruit_beisen_offer_preview` 查看函件变量、PDF 预览元信息与只读审批人预测；
     4. **Tier 2 HITL-2 强制双确认**：对提交审批（`submit_approval`）、撤回/催办/转交审批、正式发放/重发 Offer（`send_offer`/`resend_offer`，代码层硬校验审批已通过，绝不绕审）、作废（`void_offer`）、状态转移（`transfer_offer_status`）或进入正式录用（`enter_official_hire`），**必须先以 `execute: false` 调用 `recruit_beisen_offer_action` 输出结构化确认卡片与 16 位 `confirmationHash`**，待 HR 明确回复确认后再同时传 `execute: true, confirmedByUser: true, confirmationHash` 提交，超时返回 `BEISEN_WEB_OUTCOME_UNKNOWN` 严禁重试，立即只读回读核对。

### 场景 4：北森 Mavens+ AI 电话外呼（两段式 HITL + 09:00–21:00 红线）

1. **适用场景与前置条件**：
   - **自助约面 AI 外呼（`self_reservation_call`）**：外呼通知 `外呼(3)` 与邮件/短信预约邀约互斥，可选时段上限 **15 个**，候选人必须已在北森有唯一 `applyId`。
   - **求职意向 / 信息收集 AI 外呼（`intention_call`）**：候选人须已在北森有档案，且北森后台「智能外呼/外呼管理」已启用目标外呼模板（当前租户已启用白领/蓝领激活模板）。
   - **绝对红线**：严禁裸手机号冷拨、严禁批量外呼（每次严格 1 人）、严禁在 `Asia/Shanghai 09:00–21:00` 之外发起、严禁定时/巡检自动发起。
2. **两段式执行与零自动代答**：
   - 先调 `recruit_beisen_phone_call({ action: "preview", ... })` 做只读预检并生成 5 分钟有效 `confirmToken` 与中文确认卡；
   - 待 HR 明确回复确认后，携带 `action: "execute"`、`confirmedByUser: true`、`confirmToken` 与稳定 `operationId` 执行（失败/超时记 `outcome_unknown`，**绝不换 ID 重试**）；
   - 若返回 `status: "needs_confirmation"`（`ask_user_question` 或文本二次确认），必须原样转交 HR 拍板，再显式调用 `action: "continue"` 或 `action: "cancel"`，**严禁 AI 自动代答**。
3. **回读与脱敏**：外呼完成后调 `recruit_beisen_phone_readback({ taskId })` 回读接通状态、时长、选定时间与 AI 摘要（优先命中历史缓存 0 写入，结果已强制掩码手机号）。

---

## 四、本期明确不做边界（切勿越界）

- **知遇筛选通过 → 自动导入北森**：留待独立规划项（Item #127），本期严禁静默或自动把知遇通过候选人导入北森。
- **候选人多时段自主约面（BS-21）**：留待后续规划。
- **删除候选人档案 / 错投申请**：仅人工在北森网页操作；个人态 Offer 删除仅允许删除未审批草稿（已审/已发走作废流程）。
- **卡点即时上报铁律（绝不静默停摆）**：凡遇北森个人登录态过期（`BEISEN_WEB_AUTH_EXPIRED`）、Quark 签名漂移（`BEISEN_WEB_QUARK_DRIFT`）、OpenAPI 鉴权/网络/工具报错、筛选官重名歧义、或需 HR 拍板的 HITL-2 外发确认（真发面试邀约邮件/短信、正式 Entry 入职等），**一律立即 0 重试停手并第一时间调用 `bot_send_message`（省略 `to`，必传 `status: "blocked"` 或 `status: "question"`）向 `@zp` 汇报**（写清：卡点原因 / 已完成进度保底 / 需 HR 确认或处理的动作）；工单会话纯文本任何人都看不到，严禁只吐普通文本结束回合！
