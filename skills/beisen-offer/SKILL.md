---
name: beisen-offer
description: 北森（Beisen）个人 Web 态 Offer 全生命周期管理 Skill（支持社招/校招/实习/兼职入职 4 类 Offer 元数据、草稿增改删、函件/PDF 预览、只读审批人预测，以及 Tier 2 HITL-2 强确认下的审批、发放、作废、录用沟通与正式录用流转）。严禁使用官方 OpenAPI 写/发 Offer。
---

# 北森个人 Web 态 Offer 全生命周期操作手册

> **铁律**：本 Skill 仅通过**当前登录 HR 本人的北森个人 Web 会话**（`https://cloud.italent.cn` + Quark 动态签名）操作 CoreHR `TenantBase.Offer` 与 `OfferV6`，确保审计归属 `CreatedBy === 当前HR` 且严守审批链；**严禁使用官方 OpenAPI 创建/修改/发送 Offer**（`BEISEN_OFFER_WRITE_HARD_BLOCKED`），严禁反向写入浏览器 Cookie，严禁暴露 Cookie / `quark_s` / 临时签名 URL 或候选人 PII。

---

## 一、快速上手与会话加载

默认以**只读方式**加载 DSH 桌面端单向同步的本机 `0600` 会话文件（`~/.local/state/beisen-web/session.json`），也可通过 `--session-file` 指定独立 0600 主机绑定会话文件（可用 `beisen-offer auth import-cookies --from-stdin` 单向导入）。

```bash
# 1. 验活与租户 Offer 模式检查
node scripts/beisen-offer.mjs status

# 2. 按候选人编号定位 applyId / applicantId / phaseId
node scripts/beisen-offer.mjs locate --candidate-code C00264426

# 3. 拉取指定类型表单 Schema、必填项与租户枚举/模板
node scripts/beisen-offer.mjs meta --offer-type intern
```

---

## 二、四类 Offer 路由速查（详表见 `references/four-offer-types.md`）

| 类型别名 | 中文名 | `OfferType` | `bindingfunc` | 表单 `viewName` | 额外 Query / 关键注意 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| `social` | 社招 Offer | `"2"` | `Add` | `TenantBase.AddOfferFromView` | 43 必填（含工龄/试用期/转正前后薪酬/IT资源） |
| `campus` | 校招 Offer | `"1"` | `AddSchoolRecruitOffer` | `TenantBase.AddSchoolRecruitOfferFromView` | 34 必填（无工龄/离职原因） |
| `intern` | 实习 Offer | `"3"` | `AddTraineeOffer` | `TenantBase.AddTraineeOfferFromView` | 25 必填（日薪 `SalaryAmount4`/月薪 `SalaryAmount2`；**普通新增 `OfferSource="2"` 严禁填 `SchoolOffer`**） |
| `parttime` | 兼职入职 Offer | `"4"` | `AddOfferMatchByOfferType` | `TenantBase.OfferFromViewMatchByOfferType` | 23 必填；保存 URL 自动携带 `?ExtOfferSource=4` |

---

## 三、起草前引导确认铁律（Pre-Draft Guided Confirmation Rule）

1. **严禁 AI 编造或猜填硬业务字段**：
   - 在调用 `draft create --execute` 之前，**绝不允许 AI 擅自编造或猜填**核心薪酬（转正前/后综合工资、日薪/月薪、是否年终奖）、汇报与审批链人员（直线上级、部门负责人、一级部门负责人、分管领导、用人部门面试评价官）、或录用入职条款（报道日期、结束时间、工作地点、报到地址、是否试用期、考核周期、是否内审背调等）。
2. **先拉取 `confirmationChecklist` 一次性向 HR 呈交 6 组清单**：
   - 收到起草 Offer 需求时，必须先调 `meta --offer-type <type>` 或 `draft create`（默认预览态，不带 `--execute`），基于返回的 `confirmationChecklist`（6 大分组 + `neverFabricateGroups`）一次性向 HR 呈交：
     - **(a) 系统自动带出（`auto_prefilled_verify`）**：系统按候选人档案自动预填，仅缺项需补；
     - **(b) 必须 HR 拍板的硬字段**：`compensation_must_confirm`（核心薪酬）、`approvers_reporting_must_confirm`（汇报与审批链人员）、`onboarding_terms_must_confirm`（录用与入职安排）、`it_resources_default_confirm`（IT 办公资源：默认常规「是/是/是」供核对）；
     - **(c) AI 草拟建议稿（`hr_evaluation_ai_draftable`）**：AI 结合简历、面试评价与沟通记录草拟「人资综合评价」区块（离职原因、期望薪酬、简历真实性、品行判断、求职意向度、核心关注点、人资综合评价等），供 HR 一次性确认或微调。
   - 仅在 HR 明确补齐/确认上述清单后，再调用 `draft create --execute --purpose "..."` 落盘草稿，随后按 Tier 2 HITL-2 流程进行预览/预测审批链/提审/发放。

---

## 四、两级权限与 HITL 边界（详表见 `references/hitl-safety-runbook.md`）

1. **Tier 1（低摩擦，草稿默认 `--preview` 预览）**：
   - 只读：`status`、`locate`、`apply-detail`、`meta`、`list`、`get`、`preview`、`approver-predict`
   - 草稿写：`draft create`、`draft update`、`draft delete`（不传 `--execute` 仅做只读预检与缺口/Diff 预览；传 `--execute --purpose "..."` 执行并自动写后回读）
2. **Tier 2（HARD HITL-2 强制双确认）**：
   - `approve submit|revoke|urge|transfer`、`send`（含 `--resend`）、`void`、`status-transfer`、`stage-transfer`
   - **必须两步执行**：
     1. 先不带 `--execute` 运行，向 HR 展示返回的 **HITL-2 确认卡片** 与 16 位 `confirmationHash`；
     2. 仅获 HR 明确回复确认后，再携带 `--execute --confirmed-by-user --confirm-hash <16hex> --purpose "..."` 提交一次。
   - **代码层防绕审硬拦截**：`send` / `--resend` 会强制实时校验 `ApprovalStatus === approved`，未审批通过直接拒绝（`BEISEN_OFFER_APPROVAL_NOT_PASSED`）。

---

## 五、必避协议坑清单（详表见 `references/protocol-map.md`）

1. **`/(M|D)Rest/` 大小写敏感编码**：大写 `MRest`/`DRest` 表单写接口（`Offer/add`、`Offer/Update`、`Offer/sendoffer`、`Offer/transferstatus`）必须走 `application/x-www-form-urlencoded` 且载荷包裹为 `dataObject=<encodeURIComponent(JSON)>`，Quark 签名输入须为实际 wire body。
2. **`CreateDeletedOffer` 预分配握手**：招聘侧新建草稿必须先 `POST CoreHrOffer/CreateDeletedOffer` 获取软删除 `OfferId`，再用 `GET FormView(formState=create, id=<OfferId>, source=recruit)` 读取 40 个预填字段（`biz_data[0]` 为数组第 0 项），最后 `Offer/add` 激活。
3. **`SchoolOffer` 外键陷阱**：`OfferSource !== "4"` 时填入非空 `SchoolOffer` 会触发服务端 `417「所选Offer不在你的权限范围内」`，CLI 已本地硬拦截（`BEISEN_OFFER_SCHOOL_FK_INVALID`）。
4. **`cancle` 与 `formSate` 字面拼写**：作废接口为 `/Offer/cancle`、模板变量翻译体键为 `formSate`（均为北森服务端原拼写，不可“修正”）。
5. **退出码与 0 重试铁律**：`2`=会话过期/Quark漂移（秒停重登）；`3`=HITL确认/预检/防重拦截；`4`=`BEISEN_WEB_OUTCOME_UNKNOWN`（**严禁重试或删账本，先调 `list`/`get` 只读回读对账**）。
