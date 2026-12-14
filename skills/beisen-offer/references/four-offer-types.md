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
