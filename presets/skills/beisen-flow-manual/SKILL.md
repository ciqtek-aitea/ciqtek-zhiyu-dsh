---
name: beisen-flow-manual
description: 北森（Beisen）招聘 OpenAPI 全流程推动精准手册（需求→职位→简历查重入库→筛选转阶段→面试邀请与评价→Offer 草稿与发送→入职交接），含代码级 HITL 人工审批硬门禁与国仪量子租户实测核验参数。专供「北森流程专员（@beisen）」使用。
---

# 北森招聘全流程推动精准手册（`@beisen` 专用）

> **核心原则**：所有北森流程操作一律通过 DSH 原生工具 `recruit_beisen_list_actions`、`recruit_beisen_describe`、`recruit_beisen_call` 执行（底层调用官方 `https://openapi.italent.cn` 181 接口注册表），严禁编造接口名、字段名、示例 ID 或跳过写后回读。

---

## 一、三层权限与代码级 HITL 硬门禁（工具层强制拦截）

| 级别 | 涵盖范围 | 执行要求 |
|---|---|---|
| **Tier 1 · 只读查询** | 全部 `write: false` 接口（查职位/流程/模板/查重/查申请/查面试/查评价/查 Offer/查待入职） | 直接调用 `recruit_beisen_call`，无需 `executeWrite` |
| **Tier 2 · 可自动执行写操作** | 查重入库（`CreateOrUpdateApplicant`）、投递职位（`CreateApply`）、推进阶段（`TransferPhase`）、推荐职位（`RecommendJob`）、**无对外通知的面试安排/改期/取消草稿**（`ArrangeSingleInterview`/`EditSingleInterview`/`CancelInterview` 通知数组留空、`CancelInterviewArrangeByIds` 三类通知显式传 `4`）、面试签到/双方答复/提交评价（`UpdateInterviewSignStatus`/`ApplicantReplyInterview`/`InterviewerReply`/`SaveEvaluation`）、个人日历同步、**Offer 草稿创建与更新**（`CreateOfferInfo`/`UpdateOfferInfo`）、需求与职位维护 | 传 `executeWrite: true` + 清晰 `purpose`（说明业务目的与对象范围）；默认 `executeWrite: false` 仅做参数校验与预览 |
| **Tier 3 · 强制 HR 显式确认（硬门禁）** | **① 真发面试邀约/改期/取消邮件或短信通知**（`*NoticeSetting` 含 `1`/`2` 等非静默值）<br>**② `SendOffer`（真正向候选人发 Offer）**<br>**③ `SendInfoCollection`（发起入职信息采集）**<br>**④ `Entry` / `CancelEntry` / `BackToReadyEntry` / `EntryHandle`（正式入职/组织员工变更/核减 HC）**<br>**⑤ `AddToBlackList` / `RemooveFromBlackList` / `SetDismission` / 对外发布职位广告（`CreateJobAd`/`UpdateJobAdStatus`）/ 共享主数据（`CreatePost`/`AddJobRanks`/`AddJobGrades`）/ 奖励账本变更** | 代码层强制校验 `confirmedByUser: true`！未获 HR 明确确认时，先调 `executeWrite: false` 展示完整预览（收件人、时间、模板、附件、影响范围），获 HR 明确同意后才传 `executeWrite: true, confirmedByUser: true, purpose: "..."` |

---

## 二、每次调用前的 4 条硬纪律

1. **先 `describe` 再 `call`**：调用任何陌生或写接口前，必先调 `recruit_beisen_describe({ action })` 核对精确字段、必填项与限流，严禁猜字段（例如 `GetResumeModuleList` 实际字段为 `SchoolName`/`CompanyName`，`GetOfferIds` 不接受 `count`）。
2. **时区统一 `Asia/Shanghai` 裸格式**：所有日期时间字段一律使用本地 `YYYY-MM-DDTHH:mm:ss`（如 `2026-12-10T14:00:00`），**严禁把 UTC 字符串直接去 `Z` 或混用 `Z`**。
3. **写后必回读 + 异步轮询不重复建**：
   - `CreateOrUpdateApplicant` / `CreateApply` 返回 `syncId` 后，每 5 秒轮询 `GetApplicantIdBySyncId` / `GetApplyIdBySyncId`（最多 12 次），拿到真实 `applicantId` / `applyId` 才继续；**严禁把 `syncId` 当作 `applicantId` 或 `applyId`**。
   - 写操作超时或返回 `ACCEPTED_NEEDS_READBACK` 时，必须先查回读接口确认是否已落地，严禁自动重发创建/邀约/发 Offer。
4. **租户实测已知常量（国仪量子租户）**：
   - 官方域名：`https://openapi.italent.cn`
   - 应聘者面试通知模板编码：`ApplicantInterviewInvitation`（`GetMsgTemplateList` 实测可用；其他场景先查 `GetMsgTemplateList` 确认）
   - 实测有效 `offerTypeID`：`e98218d1-5aff-4c74-8c0a-4749d9925d5d`（创建 Offer 草稿前仍建议结合目标业务线与 HR 复核）

---

## 三、端到端 7 大流程动作速查

### 1. 承接知遇筛选通过 → 入北森 & 推进到面试阶段（`sourcing` + `screening`）
1. **精确查重**：`GetApplicantIds`（用手机号/邮箱/CID）；如已存在确认是否同一人。
2. **投递到目标职位**：先 `GetJobList` / `GetJobListByIds` 确认在招 `jobId` 和启用流程 `GetProcessList` → `GetProcessConfigById`。再调 `CreateApply`（带真实职位、渠道与原件简历）→ 轮询 `GetApplyIdBySyncId` 取 `applyId`。
3. **核对并推进阶段**：`GetApplyListByApplyId` 核对当前 `processId`/`phaseId`/`statusId` → 按 `GetProcessConfigById` 返回的**同一流程内合法目标阶段/状态**调用 `TransferPhase`（禁止跨流程硬套阶段 ID；不默认传 `isSkipApplyLock=true`）→ 回读确认实际阶段。
4. ⚠️ 注意：北森公开 OpenAPI 无「发起面试官筛选任务」接口，切勿伪造 `taskId` 或用 `RecommendJob`（推荐到另一职位）冒充。

### 2. 面试安排、邀约、改期与评价闭环（`interview` — 全链路 `READBACK_VERIFIED`）
1. **前置配置**：`GetInterviewTypeList`（方式）、`GetInterviewEvalutionTable`（启用评价表）、`GetInterviewLocationList`（地点）、`GetAllShareableELinkTabs`（可见页签）、`GetMsgTemplateList({ sceneCode: "ApplicantInterviewInvitation", status: true })`。
2. **面试官核验**：使用已核验的员工真实 `userId`（注意 `GetInterviewers` 是面试运营档案，返回 `beisenUserId=0` 不代表该员工不能做普通面试官）。先通过钉钉日历协调面试官与候选人时间（北森日历不等于钉钉邀请送达）。
3. **安排面试**：`ArrangeSingleInterview` 指定 `applyId`、`createdBy`、`interviewerIds`、时间（`YYYY-MM-DDTHH:mm:ss`）、方式、评价表、elinkTabs。
   - **草稿/内部排期（自动）**：`applicantNoticeSetting: []`、`interviewerNoticeSetting: []`。
   - **正式发邀约通知（HITL 门禁）**：先展示候选人/面试官/时间/地点/模板预览，获 HR 确认后传 `confirmedByUser: true` 与对应通知方式 `[1]`（邮件）/`[2]`（短信）。
   - 保存 **`interviewArrangementId`、`interviewScheduleId`、`interviewId`** 三种 ID，严禁混用；随后调 `GetInterviewsByIds` / `GetInterviewArrangementById` 回读核验。
4. **改期 / 答复 / 签到 / 评价 / 取消**：
   - 改期：`EditSingleInterview` 后回读（对外通知同受 HITL 门禁）。
   - 同步真实反馈：`ApplicantReplyInterview`、`InterviewerReply`、`UpdateInterviewSignStatus`（不把日程到点当出席）。
   - 评价：`GetEvaluationsByInterviewId` 查评价表结构 → `SaveEvaluation`（`interviewEvaluationId` 区分新增/覆盖，严禁代造面试官意见）；共享评价用 `ShareInterviewEvalution`（回读须传 `includeSharedContent: true`）。
   - 取消：`CancelInterview` / `CancelInterviewArrangeByIds`（不发通知时三类均显式设 `4`；已评价面试不可取消）。

### 3. Offer 草稿、发送与入职交接（`offer`）
1. **查询既有 Offer**：`GetOfferIdsByApplyIds` → `GetOfferInfos`。
2. **创建/更新 Offer 草稿（Tier 2 可自动）**：`CreateOfferInfo`（必填 `offerTypeID`、`applyId`、`applicantId`，核对薪资/部门/岗位/汇报线/试用期等获准数据）→ `GetOfferInfos` 回读全部字段与 `approvalState`；修改用 `UpdateOfferInfo` 后回读。
3. **正式发送 Offer（Tier 3 强制 HITL 门禁）**：调用 `SendOffer` 前，必须向 HR 完整呈现 `offerId`、收件人姓名/邮箱/手机、`noticeTemplateCode`、`communicationType`（`1` 邮件 / `2` 短信）、有效期与固定附件清单，**获得 HR 明确同意后才传 `executeWrite: true, confirmedByUser: true`**；提示 HR「接口受理不等于送达，更不等于候选人接受」。
4. **待入职与正式入职（Tier 3 强制 HITL 门禁）**：`GetStaffIds` / `GetStaffInfos` 跟踪待入职；`SendInfoCollection`、`Entry`、`CancelEntry`、`BackToReadyEntry` 必须经 HR 显式确认，绝不拿简历推断代替真实入职采集资料，绝不自动污染组织员工主数据。

### 4. 需求到职位、渠道与配置检查（`demand` / `channels` / `configuration`）
- 需求与职位：`GetRequirementWithCondition` → `CreateRequirement`/`UpdateRequirement` → `CreateJob`（本租户强制关联 `requirementId`）→ 局部修改优先 `JobEditPartial` → `RelateJobToRequirement` 后回读。
- 渠道与内推：`GetChannelList`（区分 guid 与 intId）、`GetReferrerInfo`、`InternalRecommendedApply`；对外发布职位广告（`CreateJobAd`/`UpdateJobAdStatus`）与奖励账本写操作均受 HITL 门禁保护。
- 每次回报必须输出：**候选人 / 申请 / 面试 / Offer 四类真实 ID + 当前回读状态 + 待 HR 确认项（如有）**，绝不回显密钥、Token 或免登录签名 URL。
