# 北森 Offer 个人 Web 协议端点速查（CIQTEK `TenantBase.Offer` 模式）

> 固定源：`https://cloud.italent.cn`。全部请求需携带本人有效 `italent.cn` Cookie、请求头 `x-sourced-by: ajax` / `user_id` / `tenant_id`、Query `shadow_context={appModel:"italent",uppid:""}` / `_qsrcapp` / `quark_s`。

## 编码规则（`checkNewContentType`）
- 命中 `/(M|D)Rest/` 的表单保存/提交端点（如 `/TenantBaseMRest/100000/Offer/{add,Update,sendoffer,transferstatus}`）必须发送 `Content-Type: application/x-www-form-urlencoded`，Body 为 `dataObject=<encodeURIComponent(JSON.stringify(payload))>`。
- 小写 `mrest`、`/api/v2/*`、`/tenantbasemrest/*` 及轻量非表单 JSON 端点（`AutoGeneratePdf`、`GetOfferPrintTemplate`）发送 `Content-Type: application/json`。

## 核心路由清单

| 分组 | Method & Path | 级别 | 验证态 |
| :--- | :--- | :---: | :--- |
| 模式探针 | `GET /mrest/Recruitment/OfferV6/100000/Offer/CreateOfferPageInfo` | Tier 1 | Live |
| 候选人定位 | `POST /api/v2/UI/TableList` (`Recruitment.Apply`, `RecruitV6SearchSpecialFiledCandidateId`) | Tier 1 | Live |
| Offer Tab 列表 | `GET /mrest/Recruitment/OfferV6/100000/CoreHrOffer/OfferTableList` | Tier 1 | Live |
| 动态表单/详情 | `GET /api/v2/UI/FormView?app=TenantBase&metaObjName=TenantBase.Offer&frontendVersion=2025061300` | Tier 1 | Live |
| 批量下拉枚举 | `POST /api/v2/data/datasource`（Body 为数组，禁止 GET） | Tier 1 | Live |
| 资格预检 | `POST /mrest/Recruitment/RecruitmentV6/100000/CheckApplicant/CreateOfferCheck` | Tier 1 | Live |
| 预分配壳 | `POST /mrest/Recruitment/OfferV6/100000/CoreHrOffer/CreateDeletedOffer` | Tier 1 | Live |
| 创建草稿 | `POST /TenantBaseMRest/100000/Offer/add` | Tier 1 | Live |
| 编辑草稿 | `POST /TenantBaseMRest/100000/Offer/Update?id=<offerId>` | Tier 1 | Live |
| 删除草稿 | `POST /mrest/TenantBase/OnBoarding/100000/Offer/delete?id=<offerId>` | Tier 1 | Live |
| 模板变量翻译 | `POST /mrest/TenantBase/OnBoarding/100000/OfferFrontExt/SendOfferTranslateFormData` | Tier 1 | Live |
| PDF 预览 | `POST /TenantBaseMRest/100000/Offer/AutoGeneratePdf?id=<offerId>&templateCode=<code>` | Tier 1 | Live |
| 只读审批预测 | `POST /mrest/TenantBase/TenantBaseNonBusiness/100000/ProcessPrediction/StartProcessBeforePrediction?type=1` | Tier 1 | Live |
| 提交审批 | `POST /tenantbasemrest/100000/EmpApproval/OfferApproval?id=<offerId>` | **Tier 2** | Bundle |
| 撤回审批 | `POST /tenantbasemrest/100000/EmpApproval/revoke?_processInstanceId=<approvalObjectId>` | **Tier 2** | Bundle |
| 催办审批 | `GET /TenantBaseMRest/100000/FrontExt/getUrgePrompt` → `POST /tenantbasemrest/100000/EmpApproval/Urging` | **Tier 2** | Bundle |
| 转交审批 | `POST /TenantBaseMRest/100000/EmpApproval/transferprocess?_approvalObjectid=<approvalObjectId>` | **Tier 2** | Bundle |
| 发送/重发 Offer | `POST /TenantBaseMRest/100000/Offer/sendoffer?id=<offerId>` | **Tier 2** | Bundle |
| 作废 Offer | `POST /mrest/TenantBase/OnBoarding/100000/Offer/cancle?offerid=<offerId>` | **Tier 2** | Bundle |
| 转移 Offer 状态 | `POST /TenantBaseMRest/100000/Offer/transferstatus?id=<offerId>` | **Tier 2** | Bundle |
| 进入正式录用 | `POST /mrest/Recruitment/RecruitmentV6/100000/TransferPhase/TransferBatchApply` | **Tier 2** | Bundle |
