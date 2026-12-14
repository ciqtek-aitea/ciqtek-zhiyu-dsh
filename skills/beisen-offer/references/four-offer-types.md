# 四类 Offer 表单差异与租户实时枚举速查

## 1. 四类 Offer 结构差异

| 维度 | `social`（社招） | `campus`（校招） | `intern`（实习） | `parttime`（兼职入职） |
| :--- | :--- | :--- | :--- | :--- |
| `OfferType` | `"2"` | `"1"` | `"3"` | `"4"` |
| `bindingfunc` | `Add` | `AddSchoolRecruitOffer` | `AddTraineeOffer` | `AddOfferMatchByOfferType` |
| `viewName` | `TenantBase.AddOfferFromView` | `TenantBase.AddSchoolRecruitOfferFromView` | `TenantBase.AddTraineeOfferFromView` | `TenantBase.OfferFromViewMatchByOfferType` |
| 额外保存参数 | 无 | 无 | 无 | `ExtOfferSource=4` |
| 可见 / 必填字段数 | 84 / 43 | 77 / 34 | 52 / 25 | 42 / 23 |
| 薪酬字段 | `SalaryAmount2BeforeFullTime` / `AfterFullTime` | 同社招 | `SalaryAmount4`(日薪) / `SalaryAmount2`(月薪) | `SalaryAmount4` / `SalaryAmount2` |
| 试用期 & 年终奖 | 必填 | 必填 | 无 | 无 |
| 人资评价区块 | 完整（含工龄/离职原因） | 精简 | 核心项 | 无 |
| IT 办公资源 | 3 项必填 | 3 项可选 | 无 | 3 项必填 |
| 特殊注意 | `WorkYearTotal` 必填 | `Gender` 必填 | 普通新增 `OfferSource="2"` 禁填 `SchoolOffer` | `OfferType` 必填，`extjieshushijian` 结束时间 |

## 2. 租户枚举速查（CIQTEK）

- `OfferStatus`：`1=待发offer`, `2=已发offer`, `3=已接受offer`, `4=已拒绝offer`, `5=已入职offer`, `6=失效Offer`
- `EmployType`：`0=内部员工`, `2=实习生`
- `OfferSource`：`2=新增人员`, `4=校招生提前实习`
- `NotifyType`：`1=邮件`, `2=短信`
- `NotifyLanguage`：`zh_CN=简体中文`, `en_US=英语`, `de=德语`
- `ContractType`：`0=劳动合同`, `1=劳务合同`, `91=实习协议`, `10=其他`, `96=竞业协议`
- `OIdJobSequence`：`53675=研发类`, `53674=生产类`, `53677=营销类`, `53678=支撑类`
- 常用 `OfferTemplate`：
  - `TenantBase.202605191421492722`（集成版·常规）
  - `TenantBase.202605191822394663`（集成版·含年终奖）
  - `TenantBase.OfferSocialRecruitment`（社会招聘offer模板）
  - `TenantBase.202609171004481035`（校园招聘offer模板）

## 3. 起草前 6 分组 HR 确认清单（`confirmationChecklist`）

`meta` 与 `draft create`（预览态）均会按下列 6 个确定性分组归类 4 类 Offer 的必填/缺口字段：

| 分组键 | 业务含义 | AI 行为红线 |
| :--- | :--- | :--- |
| `auto_prefilled_verify` | 系统自动带出·缺项再补（职位/部门/职务/姓名/邮箱/学历/专业/籍贯/婚姻/现居住地/性别/手机号等） | 优先信任系统预填，仅缺项提醒补充 |
| `compensation_must_confirm` | 核心薪酬（转正前/后综合工资、日薪/月薪、是否年终奖等） | **严禁 AI 编造/猜填**（`neverFabricateGroups`） |
| `approvers_reporting_must_confirm` | 汇报与审批链人员（直线上级、部门负责人、一级部门负责人、分管领导、面试评价官） | **严禁 AI 瞎填/顶替**（`neverFabricateGroups`） |
| `onboarding_terms_must_confirm` | 录用与入职安排（报道日期、结束时间、工作地点、报到地址、试用期、考核周期、背调、合同类型等） | **需 HR 拍板确认**（`neverFabricateGroups`） |
| `hr_evaluation_ai_draftable` | 人资综合评价（内推等级、离职原因、现有/期望薪酬、简历真实性、品行判断、求职意向度、核心关注点、距离、综合评价） | AI 可结合简历与面评草拟建议稿，请 HR 一次性确认微调 |
| `it_resources_default_confirm` | IT 办公资源（工位、电脑、显示器） | 默认常规「是/是/是」供 HR 一并确认 |
