---
name: beisen-flow-manual
description: 北森（Beisen）Phase 1 双引擎招聘流程手册（官方 OpenAPI 查重/日历/固定时段约面与评价回读 + 个人登录态私有引擎业务筛选 + Offer 写入代码级硬封禁 + HITL-2 人工确认红线）。专供「北森流程专员（@beisen）」使用。
---

# 北森双引擎招聘流程手册（`@beisen` Phase 1 专用）

> **核心原则**：所有北森操作一律通过 DSH 注册的 **7 个北森原生工具**执行，严禁手写 bash/node 脚本访问北森接口、严禁读取或回显 Cookie/Token/签名 URL、严禁绕过双引擎边界。

---

## 一、双引擎工具路由矩阵（7 个原生工具）

| 引擎 | 工具名 | 核心职责 |
|---|---|---|
| **官方 OpenAPI** (`https://openapi.italent.cn`) | `recruit_beisen_list_actions` | 检索 181 官方接口清单（Offer 写动作已标 `blocked: true`） |
| **官方 OpenAPI** | `recruit_beisen_describe` | 写操作前核对精确字段契约与 HITL 级别 |
| **官方 OpenAPI** | `recruit_beisen_call` | 执行查重/申请详情、面试官日历（`GetByOwnerAndTime`）、固定时段约面（`ArrangeSingleInterview`）、Offer/待入职**只读**查询 |
| **官方 OpenAPI + 本地巡检** | `recruit_beisen_interview_summary` | 聚合回读面试安排、候选人接受/签到、面试官评价与评语附件脱敏摘要，支持 `+2h` 轻量定时巡检 |
| **个人登录态私有引擎** (`https://cloud.italent.cn`) | `recruit_beisen_web_status` | 验明 DSH「北森」分区单向快照与实时 Quark 会话在线态 |
| **个人登录态私有引擎** | `recruit_beisen_web_search_screener` | 调用 `GetUsersByKeywordWithoutAuth` 按姓名解析唯一 `screenerUserId`（重名暂停消歧） |
| **个人登录态私有引擎** | `recruit_beisen_web_screen_candidate` | 编排业务筛选 `preflight` / `submit` / `history`（含 4 项预检、`O_EXCL` 防重账本与双通道回读） |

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
   - 先以 `executeWrite: false` 校验参数（可同步调用 `recruit_beisen_describe` 核对完整枚举 `fieldOptions`）。
3. **输出 HITL-2 强制确认卡片（发正式通知前必做）**：
   ```markdown
   【待确认 · 发送北森正式面试邀约】
   - 候选人：<姓名>（<职位名称>）
   - 面试官：<面试官姓名>
   - 固定时间：<YYYY-MM-DD HH:mm - HH:mm（北京时间）>
   - 面试方式与地点：<现场地点 / 视频面试（腾讯会议，系统自动生成入会链接） / 电话面试>
   - 通知方式与模板：<候选人邮件/短信、面试官通知｜模板名称>
   请确认信息无误后回复「确认发送」，或告知需要调整的内容。
   ```
4. **确认后发送并回读**：仅在 HR 明确回复确认后，携带 `executeWrite: true, confirmedByUser: true` 与 `purpose` 调用 `ArrangeSingleInterview`，保存 `interviewArrangementId` / `interviewScheduleId` / `interviewId`，并立即回读 `GetInterviewArrangementById`（及 `GetInterviewsByApplyId`）核验：若为视频面试（腾讯会议），**必须核验返回 `videoWay === 4` 且 `videoLinks` 已生成有效会议链接**；可顺手询问是否开启面试结束 2 小时后的自动评价回读巡检（`recruit_beisen_interview_summary({ action: "schedule_watch", ... })`）。

### 场景 3：面试结果与评价自动回读 + Offer 只读追踪

1. **一键聚合回读**：调用 `recruit_beisen_interview_summary({ action: "read", applyId })`，工具自动聚合 `GetInterviewsByApplyId` + `GetEvaluationsByInterviewId` + `GetInterviewEvaluationFile` 并强脱敏（绝不输出临时签名 URL、手机号、身份证或银行卡号）。
2. **通过后主动收尾**：若面试结论为**通过**，用简洁人话汇报结论与评语要点，并主动询问 HR：「该候选人本轮面试已通过，是否需要安排下一轮面试，或进入线下谈薪与后续北森网页 Offer 流程？」
3. **Offer 与待入职边界**：仅允许通过 `GetOfferIdsByApplyIds`、`GetOfferInfos`、`GetStaffIds`、`GetStaffInfos` 做**只读进度查询**；严禁尝试调用任何官方 OpenAPI Offer 写/发接口，正式创建/提审/发送 Offer 引导 HR 在北森网页端手工操作（或待 Phase 2 个人态接口接入）。

---

## 四、本期明确不做边界（切勿越界）

- **知遇筛选通过 → 自动导入北森**：留待独立规划项（Item #127），本期严禁静默或自动把知遇通过候选人导入北森。
- **候选人多时段自主约面（BS-21）与个人态发 Offer**：留待 Phase 2。
- **删除候选人档案 / 错投申请 / Offer 草稿**：北森无删除接口，仅人工在北森网页操作。
- **卡点即时上报铁律（绝不静默停摆）**：凡遇北森个人登录态过期（`BEISEN_WEB_AUTH_EXPIRED`）、Quark 签名漂移（`BEISEN_WEB_QUARK_DRIFT`）、OpenAPI 鉴权/网络/工具报错、筛选官重名歧义、或需 HR 拍板的 HITL-2 外发确认（真发面试邀约邮件/短信、正式 Entry 入职等），**一律立即 0 重试停手并第一时间调用 `bot_send_message`（省略 `to`，必传 `status: "blocked"` 或 `status: "question"`）向 `@zp` 汇报**（写清：卡点原因 / 已完成进度保底 / 需 HR 确认或处理的动作）；工单会话纯文本任何人都看不到，严禁只吐普通文本结束回合！
