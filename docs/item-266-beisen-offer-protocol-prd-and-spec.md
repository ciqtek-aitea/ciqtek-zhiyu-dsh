# Item #266 Phase 1：北森（Beisen）个人 Web 态 Offer 全生命周期协议逆向、Stage 1 PRD 与 Stage 2 技术规格书

- **关联事项**：Orca Item #266（Phase 1 协议逆向 + Gate 1 PRD + Gate 2 Tech Spec & Golden Eval）
- **决策依据**：Owner 批准方向（Event `e3298`）——双形态交付「**独立通用 Skill（Node CLI + 协议手册，兼容 Codex / Hermes / DSH）** + **DSH `@beisen` 原生工具集成**」，永久保留官方 OpenAPI Offer 写操作代码级硬封禁（`BEISEN_OFFER_WRITE_HARD_BLOCKED`）。
- **文档状态**：待 Owner 一次性审批 **Gate 1（PRD）& Gate 2（Tech Spec）**；Phase 1 零业务代码修改。
- **隐私与安全声明**：本文档严格遵循零 PII / 零凭据原则，不包含任何 Cookie、Token、Quark 密钥、真实姓名、手机号、邮箱、薪资或个人数字账号；沙盒实测记录仅以 `C00264426`（`精益实习生 J10184`）代称，且沙盒草稿已清理并复核归零（`Offer 0`）。

---

## 目录

- [Part A — 已验证北森 Offer 个人 Web 协议全图（Protocol Map）](#part-a--已验证北森-offer-个人-web-协议全图protocol-map)
- [Part B — Stage 1 产品需求规格书（Gate 1 PRD）](#part-b--stage-1-产品需求规格书gate-1-prd)
- [Part C — Stage 2 技术架构、双形态集成与 Golden Eval（Gate 2 Tech Spec）](#part-c--stage-2-技术架构双形态集成与-golden-evalgate-2-tech-spec)

---

# Part A — 已验证北森 Offer 个人 Web 协议全图（Protocol Map）

## A.1 核心架构定性：CoreHR `TenantBase.Offer` 桥接模式

通过实时调用 CIQTEK 租户（`tenantId: 616719`）的 `GET /mrest/Recruitment/OfferV6/100000/Offer/CreateOfferPageInfo` 并结合 `ApplyDetail` / `TenantBase` 前端包源码逆向，确认本租户运行的并非独立招聘入职云（`RecruitOnBoarding`），而是 **CoreHR 组织员工 `TenantBase.Offer` 桥接模式**：

```json
{
  "AppName": "TenantBase",
  "RequireApproval": true,
  "CanEditWhenApproved": true,
  "CanStartApproval": true,
  "CanSendOffer": true,
  "CanOperateOffer": false,
  "IsAptoticApproval": false,
  "CanCreateOffer": true,
  "CanSendWhenCreate": true,
  "CanApproveWhenCreate": true,
  "IsOpenRecruitOnBoarding": false
}
```

这一发现直接解释了此前 OpenAPI 写 Offer 失败与不可见的根因，也确定了个人 Web 协议的正确边界：

1. **对象归属**：Offer 实体存储在 CoreHR `TenantBase.Offer`（metaObjId `46fb9aa0-4cb7-43a5-a823-a094f1be8c1a`），通过 `ApplyIdV6`（申请 GUID）、`ApplicantIdV6`（候选人 GUID）与 `ApplicantId`（整数候选人编号）关联招聘系统（`Recruitment.Apply`）。
2. **双系统协作**：
   - 招聘侧（`OfferV6/CoreHrOffer/*`、`RecruitmentV6/*`）：负责资格预检、预分配软删除壳（`CreateDeletedOffer`）、申请页 Offer Tab 列表读取（`OfferTableList`）、流程阶段流转（`TransferBatchApply`）。
   - CoreHR 侧（`/api/v2/UI/FormView`、`/TenantBaseMRest/100000/Offer/*`、`/tenantbasemrest/100000/EmpApproval/*`、`/mrest/TenantBase/OnBoarding/100000/Offer/*`）：负责 4 类 Offer 动态表单、草稿增改删、审批预测/提审/撤回/催办/转交、函件变量翻译、PDF 预览、正式发送/重发、作废及 Offer 状态转移。
3. **审计归属**：个人 Web 会话创建的 Offer，`CreatedBy` / `Onwer` / `ModifiedBy` / `BusinessModifiedBy` 均严格归属**当前登录 HR 本人（`<operatorUserId>`）**，在招聘应聘者详情页与组织员工「Offer 管理」中均 100% 正常可见、可编辑、可走审批链，彻底解决 OpenAPI 锁死 `userId=100`、读改报 417 及绕过审批链的问题。

---

## A.2 鉴权、Quark 动态签名与 Content-Type 硬规则

### A.2.1 会话与 Quark 实时签名（100% 复用现有 `beisen-web-quark.ts`）

所有 `https://cloud.italent.cn` 与 `https://www.italent.cn` 的私有接口（含 `/mrest/*`、`/TenantBaseMRest/*`、`/tenantbasemrest/*`、`/api/v2/*`、`/api/v1/*`）均受 Quark 签名校验（缺失或错误时返回 `HTTP 403 {"signInvalid":true}` 或 `HTTP 302 SignatureInvalid`）：

1. **策略获取（仅驻留内存 RAM，严禁落盘）**：
   - `GET https://cloud.italent.cn/quark/s/k?tid=<tenantId>&uid=<operatorUserId>&_t=<ms>&a=<app>&u=1`
   - `GET https://cloud.italent.cn/quark/s/tp?v=<vt>&tid=<tenantId>&uid=<operatorUserId>&_t=<ms>`
   - 解密 `tp`（AES-256-CBC，前 44 Base64 字符为 32B Key，剩余为 16B IV），得 `{ t: string[100], p: number[], l: ttlSec }`，有效期 `min(key.tl, policy.l) * 1000` ms。
   - **实测验证**：`a=Recruitment` 与 `a=TenantBase` 使用同一套租户/用户 Quark 策略；规则向量 `EXPECTED_QUARK_RULE = [0, 1, 2, 4, 7]` 实时校验通过（`slots: 100`, `ttl: ~662s`）。
2. **必填公共请求头**：
   - `cookie`: 仅包含匹配域名的 `italent.cn` 会话 Cookie（由本机 0600 快照单向只读加载）
   - `x-sourced-by: ajax`
   - `user_id: <operatorUserId>`
   - `tenant_id: <tenantId>`
   - `origin: https://cloud.italent.cn`
   - `referer: https://cloud.italent.cn/`
   - `user-agent`: 洁净 Chrome UA
3. **公共 Query 参数**：
   - `shadow_context={appModel:"italent",uppid:""}`
   - `_qsrcapp=Recruitment` 或 `_qsrcapp=TenantBase`
   - `GET` 请求附 `__t=<timestampMs>`
   - 末尾追加计算所得 `quark_s=<sha256hex>`（签名输入严格为实际发送的 wire body 字符串）。

### A.2.2 关键协议陷阱：`checkNewContentType(url)` 大小写敏感编码规则

从 `BeisenCloudCore` 主包（`main-3d7f981249a0c1ef640a.bundle.min.js`）逆向确认以下硬规则：

```js
checkNewContentType = (url) => /(M|D)Rest/.test(url)
```

| 路由前缀形态 | `checkNewContentType` | 必须使用的 `Content-Type` | Wire Request Body 格式 |
| :--- | :--- | :--- | :--- |
| 含大写 `MRest` / `DRest`（如 `/TenantBaseMRest/100000/Offer/add`、`/TenantBaseMRest/100000/Offer/Update`、`/TenantBaseMRest/100000/Offer/sendoffer`、`/TenantBaseMRest/100000/Offer/transferstatus`） | `true` | `application/x-www-form-urlencoded` | `dataObject=<encodeURIComponent(JSON.stringify(payload))>`（Quark 签名同样对该编码后的字符串做 MD5） |
| 全小写 `mrest` 或 `/api/v2/*`（如 `/mrest/Recruitment/OfferV6/...`、`/mrest/TenantBase/OnBoarding/...`、`/tenantbasemrest/100000/EmpApproval/...`、`/api/v2/UI/FormView`） | `false` | `application/json` | 标准 JSON 字符串 |

> **例外说明**：部分 `TenantBaseMRest` 轻量非表单接口（如 `POST /TenantBaseMRest/100000/Offer/AutoGeneratePdf?id=...&templateCode=...`、`POST /TenantBaseMRest/100000/Offer/GetOfferPrintTemplate`）在 `tenantbase-app.js` 中直接通过 axios JSON 调用，接受 `application/json`（`{}` 或 `{ metaFields }`），二者已在沙盒实测通过。

---

## A.3 全生命周期端点清册（Complete Endpoint Inventory）

验证等级图例：
- `[LIVE-VERIFIED]`：已在 CIQTEK 租户只读实测或 `C00264426` 沙盒完成全流程实测验证。
- `[BUNDLE-VERIFIED / NOT LIVE-FIRED FOR SAFETY]`：已从 `TenantBase.Offer` 服务端动态按钮元数据 + 前端 JS Bundle（`offer_1791721611725.js`、`applyDetail_1791879677903.js`、`app-1d5370f26387e2a73bc8.bundle.min.js`、`BeisenCloudUI`、`recruit-paas-flow-group`）精确提取完整路径与载荷契约，因涉及真实审批通知/外发邮件短信/正式录用主数据，严格禁止沙盒实发。

### A.3.1 会话、能力探针与候选人定位

| # | 能力 | Method & Path（Host: `https://cloud.italent.cn`） | Content-Type / 签名 | 关键入参 | 关键返回 / 错误码 | 验证等级 |
| :-: | :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | Quark 密钥 | `GET /quark/s/k` | 无 body；Cookie | `tid`, `uid`, `_t`, `a=Recruitment`, `u=1` | `Data.{p, vt, tl, uid, tid}` | `[LIVE-VERIFIED]` |
| 2 | Quark 加密策略 | `GET /quark/s/tp` | 无 body；Cookie | `v`, `tid`, `uid`, `_t` | `Data.tp`（AES-256-CBC 密文） | `[LIVE-VERIFIED]` |
| 3 | Offer 模块模式与权限 | `GET /mrest/Recruitment/OfferV6/100000/Offer/CreateOfferPageInfo` | JSON；`quark_s` | 无 | `Data.{AppName:"TenantBase", RequireApproval, CanCreateOffer, CanStartApproval, CanSendOffer, ...}` | `[LIVE-VERIFIED]` |
| 4 | 按应聘者编号定位申请 | `POST /api/v2/UI/TableList?app=Recruitment&metaObjName=Recruitment.Apply&viewName=Recruitment.SingleObjectListView.ApplyList` | JSON；`quark_s` | `search_data.items: [{name:"Recruitment.PersonProfile.RecruitV6SearchSpecialFiledCandidateId", value:"C00264426", ...}]` | `biz_data[]._id`（`applyId`）, `ApplicantId`, `ProcessId`, `PhaseId`, `ProcessStatusId`, `JobId` | `[LIVE-VERIFIED]` |
| 5 | 申请详情头与阶段树 | `GET /mrest/Recruitment/RecruitmentV6/100000/ApplyDetail/GetApplyDetailHeaderById` | JSON；`quark_s` | `applyId`, `applicantId` | `Data.{JobCode, JobName, CurrentProcessPhaseId/Name, CurrentProcessStatusId/Name/Code, ApplyProcessPhaseDTOList}` | `[LIVE-VERIFIED]` |
| 6 | 申请扩展锁定态 | `GET /mrest/Recruitment/RecruitmentV6/100000/ApplyDetail/GetApplyExtraDetail` | JSON；`quark_s` | `applyId`, `applicantId` | `Data[].{LockStatus, LockedJobName, ApplyLockedJobDutyUserId}` | `[LIVE-VERIFIED]` |
| 7 | 详情页动态按钮清单 | `GET /api/v2/ui/ButtonList` | JSON；`quark_s` | `app=Recruitment`, `metaObjName=Recruitment.Apply`, `pageType=DetailPage`, `applyId`, `applicantId`, `processId`, `phaseId` | 返回 4 类新建 Offer 按钮及 `viewName` / `formSaveUrl` / `bindingfunc` / `forecastApproverUrl` | `[LIVE-VERIFIED]` |

### A.3.2 Offer 列表、详情、元数据、枚举、模板与附件

| # | 能力 | Method & Path | Content-Type / 签名 | 关键入参 | 关键返回 / 错误码 | 验证等级 |
| :-: | :--- | :--- | :--- | :--- | :--- | :--- |
| 8 | 候选人 Offer Tab 列表 | `GET /mrest/Recruitment/OfferV6/100000/CoreHrOffer/OfferTableList` | JSON；`quark_s` | `applyId`, `applicantId` | `Data.{cmp_data.paging.total, biz_data[], rows[].rowHandler}`（`biz_data[]` 含 `_id`, `CreatedBy`, `OfferStatus`, `OfferType`, `ApprovalStatus`） | `[LIVE-VERIFIED]` |
| 9 | 全局 Offer 管理列表 | `POST /api/v2/UI/TableList?app=TenantBase&metaObjName=TenantBase.Offer&viewName=TenantBase.SingleObjectListView.MomentumOfferListView` | JSON；`quark_s` | `table_data.{viewName, metaObjName, paging}`, `search_data` | `biz_data[]`, `rows[].rowHandler`（按 Offer 状态动态返回编辑/提审/催办/转交/撤销/发送/重发/转移状态/失效/删除按钮） | `[LIVE-VERIFIED]` |
| 10 | 动态表单 Schema 与预填/详情回读 | `GET /api/v2/UI/FormView` | JSON；`quark_s` | `app=TenantBase`, `metaObjName=TenantBase.Offer`, `viewName`, `formState` (`create`\|`edit`\|`show`), `id`（OfferId）, `source=recruit`, `bindingfunc`, `frontendVersion=2025061300` | `sub_cmps`（字段定义、必填、分组、`datasourcename`）, `biz_data[0]`（**数组第 0 项**，含全部预填/已保存字段值）, `cmp_data.context.offerMapping` | `[LIVE-VERIFIED]` |
| 11 | 招聘侧基础预填信息 | `GET /mrest/Recruitment/OfferV6/100000/CoreHrOffer/CreateOfferFormBasicInfo` | JSON；`quark_s` | `applyId`, `applicantId` | `Data: [{Key, Value, Text}]`（候选人基础信息、录用部门、投递渠道） | `[LIVE-VERIFIED]` |
| 12 | 批量下拉枚举 / 数据源查询 | `POST /api/v2/data/datasource?metaObjName=TenantBase.Offer&app=TenantBase&scence=form&sourceMetaObjName=TenantBase.Offer` | JSON；`quark_s` | Body 为数组 `[{fieldName, filter, dsName, refreshParams}]`（**禁止 GET，GET 返回 405**） | `[{fieldName, dataSourceResults:[{value, text}]}]` | `[LIVE-VERIFIED]` |
| 13 | 模糊搜索数据源（如工作地点） | `GET /api/v1/autocomplete/DataSourceSearch` | JSON；`quark_s` | `app=TenantBase`, `dsName=NativePlace`, `q=合肥`, `sourceMetaObjName=TenantBase.Offer` | `[["3401","合肥市","合肥市"]]` | `[LIVE-VERIFIED]` |
| 14 | 启用 Offer 邮件模板列表 | `POST /api/v2/UI/TableList?app=TenantBase&metaObjName=TenantBase.SYSMessageTemplate&viewName=TenantBase.SingleObjectListView.EnableOfferTemplateListView` | JSON；`quark_s` | `table_data` + `search_data`（`EnableOfferTemplateSearchView`） | 当前租户 15 个启用模板（含 `TenantBase.202605191421492722` 集成版常规、`TenantBase.202605191822394663` 集成版含年终奖、`TenantBase.OfferSocialRecruitment`、`TenantBase.202609171004481035` 等） | `[LIVE-VERIFIED]` |
| 15 | Offer PDF 打印模板清单 | `POST /TenantBaseMRest/100000/Offer/GetOfferPrintTemplate` | JSON；`quark_s` | `{ metaFields: [] }` | `Code: 200`, `BusinessResult: [{value:"OfferSocialRecruitment", text:"示例-社会招聘录用通知"}, {value:"OfferSchoolRecruitment", text:"示例-校园招聘录用通知"}]` | `[LIVE-VERIFIED]` |
| 16 | Offer 沟通记录只读查询 | `GET /mrest/Recruitment/RecruitmentV6/100000/CommunicationRecord/GetApplicantOfferCommunicationRecord` | JSON；`quark_s` | `applyId`, `applicantId` | `Code: 200`, `Data: [...]` | `[LIVE-VERIFIED]` |
| 17 | Offer 审批操作记录 | `GET /mrest/Recruitment/OfferV6/100000/Offer/GetApprovalOperationRecords` | JSON；`quark_s` | `offerId` / `applyId` | 审批节点操作时间线 | `[BUNDLE-VERIFIED / NOT LIVE-FIRED FOR SAFETY]` |
| 18 | Offer 附件上传 | `POST /api/v2/Data/File?app=TenantBase&metaObjName=TenantBase.Offer&fieldName=Attachment&fieldFromMetaObjName=TenantBase.Offer` | multipart；`quark_s` | 文件表单字段 | 返回文件 `value`/`clientUrl`/`downLoadUrl`，回填至 `Attachment` 字段 | `[BUNDLE-VERIFIED / NOT LIVE-FIRED FOR SAFETY]` |

### A.3.3 草稿生命周期（Tier 1 沙盒全闭环实测通过）

| # | 能力 | Method & Path | Content-Type / 签名 | 关键入参 | 关键返回 / 错误码 | 验证等级 |
| :-: | :--- | :--- | :--- | :--- | :--- | :--- |
| 19 | 新建 Offer 资格预检 | `POST /mrest/Recruitment/RecruitmentV6/100000/CheckApplicant/CreateOfferCheck` | JSON；`quark_s` | `{ Candidates: [{ ApplyId, ApplicantId }] }`（可选 query `offerTypeId`） | `Code: 200`, `Data.{IsOpen:true, SuccessCount:1, LockedCount:0, BlackCount:0, EntryControlCount:0}` | `[LIVE-VERIFIED]` |
| 20 | 预分配软删除 Offer 壳（关键握手！） | `POST /mrest/Recruitment/OfferV6/100000/CoreHrOffer/CreateDeletedOffer` | JSON；`quark_s` | `{ ApplyId }` | `Code: 200`, `Data.{IsSuccess:true, OfferId:"<GUID>"}`（生成 `StdIsDeleted="1"` 预绑定壳，`OfferTableList` 计数仍为 `0`；后续 `FormView(create, id)` 凭此 ID 自动预填 40 个招聘与部门字段） | `[LIVE-VERIFIED]` |
| 21 | 新建 Offer 表单前置校验 | `POST /TenantBaseMRest/100000/Offer/validadd?viewName=<viewName>` | form-urlencoded；`quark_s` | `dataObject=<JSON>` | 校验重聘/冲突/必填项 | `[BUNDLE-VERIFIED / NOT LIVE-FIRED FOR SAFETY]` |
| 22 | 保存草稿 Offer（激活壳体） | `POST /TenantBaseMRest/100000/Offer/add?app=TenantBase&source=recruit&bindingfunc=<ECoreOfferType>&id=<offerId>[&ExtOfferSource=4]` | **`application/x-www-form-urlencoded`**；`quark_s` | `dataObject=JSON({ id, viewName, formState:"create", checkRequired:false, metaFields:[{metaObjName:"TenantBase.Offer", name, value, text}, ...] })`（**`ApplicantId` 须为整数字符串如 `"264426"`；`OfferSource="2"` 时严禁填 `SchoolOffer`**） | HTTP 200 `{ code:200, message:"操作成功", id:"<offerId>" }`；错误 `417 "所选Offer不在你的权限范围内"`（常见于误填非空 `SchoolOffer` 外键） | `[LIVE-VERIFIED]` |
| 23 | 编辑草稿 Offer | `POST /TenantBaseMRest/100000/Offer/Update?id=<offerId>&app=TenantBase&frombtn=OfferLineOpEdit&bindingfunc=OfferLineOpEdit` | **`application/x-www-form-urlencoded`**；`quark_s` | `dataObject=JSON({ id, viewName, formState:"edit", checkRequired:false, metaFields:[...] })` | HTTP 200 `{ code:200, message:"操作成功", id:"<offerId>" }`；若对象不存在返回 `417 "Offer数据不存在！"` | `[LIVE-VERIFIED]` |
| 24 | 删除 / 丢弃草稿 Offer | `POST /mrest/TenantBase/OnBoarding/100000/Offer/delete?id=<offerId>&app=TenantBase` | JSON `{}`；`quark_s` | Query `id=<offerId>` | HTTP 200 `{ code:200, message:"删除Offer成功", id:"<offerId>" }`（同时可清理未激活的软删除壳） | `[LIVE-VERIFIED]` |

### A.3.4 函件渲染与 PDF 预览（Tier 1 只读零外发，实测通过）

| # | 能力 | Method & Path | Content-Type / 签名 | 关键入参 | 关键返回 / 错误码 | 验证等级 |
| :-: | :--- | :--- | :--- | :--- | :--- | :--- |
| 25 | 加载发送表单视图（只读） | `GET /api/v2/UI/FormView?app=TenantBase&metaObjName=TenantBase.Offer&viewName=TenantBase.SendOfferFormView&formState=edit&id=<offerId>&frontendVersion=2025061300` | JSON；`quark_s` | `id=<offerId>` | 返回 `OfferTemplate`、`NotifyType`、`NotifyLanguage`、`EmailTopic`、`EmailTemplate`、`SMSTemplate`、`Attachment`、`UseElectronicSign` 元数据与当前值 | `[LIVE-VERIFIED]` |
| 26 | Offer 函件模板变量翻译 | `POST /mrest/TenantBase/OnBoarding/100000/OfferFrontExt/SendOfferTranslateFormData?id=<offerId>&matchedLanguage=zh_CN&app=TenantBase` | JSON；`quark_s` | `{ formSate:"edit"/*北森原拼写*/, viewName:"TenantBase.SendOfferFormView", id, metaFields:[{metaObjName:"TenantBase.Offer", name:"OfferTemplate", value, text}] }` | HTTP 200 `code:200`, `Data` 返回 56 个 `${Model...}` 替换变量键值字典（配合前端 `EmailTemplateReplace` 渲染 HTML，零外发） | `[LIVE-VERIFIED]` |
| 27 | 获取邮件模板渲染正文 | `POST /tenantbasemrest/100000/FrontExt/getoffertemplatecontent?app=TenantBase` | JSON；`quark_s` | `{ offerId, templateCode, language }` | **租户实测特性**：若模板含工作流变量且 Offer 尚未进入/通过审批，返回 HTTP 200 提示 `"由于Offer模板中设置了工作流信息导致无法预览邮件模板内容，请检查模板设置"`；审批后可返回完整邮件 HTML | `[LIVE-VERIFIED]` |
| 28 | 生成 Offer PDF 预览 | `POST /TenantBaseMRest/100000/Offer/AutoGeneratePdf?id=<offerId>&templateCode=<code...>&app=TenantBase` | JSON `{}`；`quark_s` | `id=<offerId>`, `templateCode`（如 `OfferSocialRecruitment`） | HTTP 200 `{ Code:0, ClientUrl, DownloadUrl, PdfFileName, DfsUrl, TemplateType }`（**脱敏约束：绝不向外部聊天暴露临时签名 URL**） | `[LIVE-VERIFIED]` |

### A.3.5 审批流生命周期（预测只读已实测；写动作 Tier 2 严格仅 Bundle 逆向）

| # | 能力 | Method & Path | Content-Type / 签名 | 关键入参 | 关键返回 / 备注 | 验证等级 |
| :-: | :--- | :--- | :--- | :--- | :--- | :--- |
| 29 | **预测审批人链（只读，不发审批）** | `POST /mrest/TenantBase/TenantBaseNonBusiness/100000/ProcessPrediction/StartProcessBeforePrediction?type=1&bindingfunc=<ECoreOfferType>&app=TenantBase` | JSON；`quark_s` | `{ app:"TenantBase", formState:"create"\|"edit", viewName, metaObjName:"TenantBase.Offer", id, metaFields }` | HTTP 200 `{ code:"200", isSuccess:true, data:{ processInstanceId:"<GUID>" } }`（可供审批中心流程图组件读取预测审批链，零通知） | `[LIVE-VERIFIED]` |
| 30 | 对已有草稿提交审批 | `POST /tenantbasemrest/100000/EmpApproval/OfferApproval?id=<offerId>&app=TenantBase` | JSON；`quark_s` | 同表单 `metaFields` + `viewName` + `formState:"edit"` | 触发正式 Offer 审批流并通知审批人（**Tier 2 HITL-2 强制双确认**） | `[BUNDLE-VERIFIED / NOT LIVE-FIRED FOR SAFETY]` |
| 31 | 新建并一步提交审批 | `POST /tenantbasemrest/100000/EmpApproval/AddOfferApproval[?ExtOfferSource=4]` | JSON；`quark_s` | 同新建表单载荷（仅 `subApprovalButton:true` 视图启用：校招/实习） | 建单+提审合一（**Tier 2 HITL-2；Skill 默认拆分为先建草稿再确认提审**） | `[BUNDLE-VERIFIED / NOT LIVE-FIRED FOR SAFETY]` |
| 32 | 批量发起 Offer 审批 | `POST /tenantbasemrest/100000/EmpApproval/BatchOfferApproval` | JSON；`quark_s` | `{ ids: ["<offerId>", ...] }` | 批量提审（Phase 2 Skill 默认限定单人单单，不开放无确认批量） | `[BUNDLE-VERIFIED / NOT LIVE-FIRED FOR SAFETY]` |
| 33 | 撤回审批中 Offer | `POST /tenantbasemrest/100000/EmpApproval/revoke?_processInstanceId=<approvalObjectId>` | JSON `{}`；`quark_s` | Query `_processInstanceId`（行按钮取 `data.ApprovalObjectID`） | 撤销在途审批实例（**Tier 2 HITL-2**） | `[BUNDLE-VERIFIED / NOT LIVE-FIRED FOR SAFETY]` |
| 34 | 催办提示预检 + 发送催办 | ① `GET /TenantBaseMRest/100000/FrontExt/getUrgePrompt?offerId=<offerId>`<br>② `POST /tenantbasemrest/100000/EmpApproval/Urging?_approvalObjectid=<approvalObjectId>` | JSON；`quark_s` | ① `offerId` ② `_approvalObjectid` | ① 返回当前审批人催办提示文案；② 向审批人发催办提醒（**Tier 2 HITL-2**） | `[BUNDLE-VERIFIED / NOT LIVE-FIRED FOR SAFETY]` |
| 35 | 转交审批 | `POST /TenantBaseMRest/100000/EmpApproval/transferprocess?_approvalObjectid=<approvalObjectId>` | form-urlencoded；`quark_s` | `TenantBase.TransferFunctionForm` 表单载荷 | 将审批节点转交指定员工（**Tier 2 HITL-2**） | `[BUNDLE-VERIFIED / NOT LIVE-FIRED FOR SAFETY]` |
| 36 | 审批中心详情跳转 | `GET https://approval.italent.cn/api/v1/WF/ApprovalCentre/Redirect` | 浏览器跳转 | `approvalObjectId`, `processInstanceId`, `s=TenantBase.Offer`, `approvalShowBack=true` | 展示完整审批节点与批注历史 | `[BUNDLE-VERIFIED / NOT LIVE-FIRED FOR SAFETY]` |

### A.3.6 正式发放、重发、作废与状态/沟通管理（Tier 2 严格仅 Bundle 逆向）

| # | 能力 | Method & Path | Content-Type / 签名 | 关键入参 | 关键返回 / 备注 | 验证等级 |
| :-: | :--- | :--- | :--- | :--- | :--- | :--- |
| 37 | **正式发送 / 重发 Offer** | `POST /TenantBaseMRest/100000/Offer/sendoffer?id=<offerId>&app=TenantBase&r_from=offermanager&showCard=true` | **`application/x-www-form-urlencoded`**；`quark_s` | `dataObject=JSON({ id, viewName:"TenantBase.SendOfferFormView", formState:"edit", metaFields:[OfferTemplate, EmailTopic, EmailTemplate, SMSTemplate, NotifyType, NotifyLanguage, CopyEmailTo, BlindCarbonCopy, Attachment, IsAttachmentEncrypted, AttachmentPassword, UseElectronicSign, ...] })` | **真实向候选人发送邮件/短信及 H5 接受链接**；必须先确认 `ApprovalStatus` 已通过且经 **Tier 2 HITL-2** | `[BUNDLE-VERIFIED / NOT LIVE-FIRED FOR SAFETY]` |
| 38 | 批量发送 Offer | `POST /mrest/TenantBase/OnBoarding/100000/Offer/BatchSendOffer?SignSolutionId=<id>` | JSON；`quark_s` | `TenantBase.BatchSendOfferFormView` + `ids` | 批量外发（安全策略默认禁用，仅允许单人单单确认发放） | `[BUNDLE-VERIFIED / NOT LIVE-FIRED FOR SAFETY]` |
| 39 | **作废 / 失效 Offer** | `POST /mrest/TenantBase/OnBoarding/100000/Offer/cancle?offerid=<offerId>` | JSON；`quark_s` | `viewName:"TenantBase.OfferInvalidFormView"`, `metaFields:[{name:"InvalidRemarks", value}]`（**注意北森服务端路径原拼写为 `cancle` 而非 `cancel`**） | 将已审批/已发 Offer 置为 `OfferStatus=6 (失效Offer)`（**Tier 2 HITL-2**） | `[BUNDLE-VERIFIED / NOT LIVE-FIRED FOR SAFETY]` |
| 40 | **转移 Offer 状态（录用沟通：接受 / 拒绝 / 改入职日）** | `POST /TenantBaseMRest/100000/Offer/transferstatus?id=<offerId>&r_from=offermanager&app=TenantBase` | **`application/x-www-form-urlencoded`**；`quark_s` | `TenantBase.StatusTransferFormView` 载荷：`OfferStatus` (`3`已接受 / `4`已拒绝 / `5`已入职 / `6`失效), `AcceptTime`, `RefuseTime`, `EntryDate`, `ReasonOfRefuseID`, `Remarks`（写前先调 `/tenantbasemrest/100000/FrontExt/commonfrontinteraction` 校验编制超编 `IsBeyondEstablishment`） | 更新候选人 Offer 接受/拒绝状态（**Tier 2 HITL-2**） | `[BUNDLE-VERIFIED / NOT LIVE-FIRED FOR SAFETY]` |
| 41 | 关联在职实习生 | `POST /mrest/TenantBase/OnBoarding/100000/Offer/UpdateLink?id=<offerId>` | JSON；`quark_s` | `TenantBase.LinkTraineeFromView` 表单载荷 | 实习转正关联在职实习生档案 | `[BUNDLE-VERIFIED / NOT LIVE-FIRED FOR SAFETY]` |
| 42 | 共享 Offer | `POST /mrest/TenantBase/OnBoarding/100000/Offer/ShareOffer` | JSON；`quark_s` | `TenantBase.OfferShareForm` + `ids` | 授权其他 HR 查看该 Offer | `[BUNDLE-VERIFIED / NOT LIVE-FIRED FOR SAFETY]` |

### A.3.7 招聘详情页右侧阶段动作（`进入正式录用` & `转移状态`）

在 `C00264426`（`J10184`）的流程阶段树中，`Offer环节`（`25c2da36-a779-455d-9c73-52c3a8aa8ecd`）的下一阶段为 **`正式录用`（`e6004e27-4dd9-4e97-9b5e-13b14c1f4ea7`）**：

| # | 能力 | Method & Path | Content-Type / 签名 | 关键入参 | 关键返回 / 约束 | 验证等级 |
| :-: | :--- | :--- | :--- | :--- | :--- | :--- |
| 43 | 转移阶段 / 状态前置校验 | `POST /mrest/Recruitment/RecruitmentV6/100000/CheckApplicant/TransferPhaseCheck` | JSON；`quark_s` | `{ Candidates:[{ApplyId, ApplicantId}], ... }` | 校验锁定态、入职管控（`EntryControl`）、黑名单及是否可转阶段 | `[BUNDLE-VERIFIED / NOT LIVE-FIRED FOR SAFETY]` |
| 44 | **进入正式录用 / 转移阶段状态** | `POST /mrest/Recruitment/RecruitmentV6/100000/TransferPhase/TransferBatchApply`（及进度轮询 `TransferProgress`、撤销 `CancelTransfer`） | JSON；`quark_s` | `{ Applicants:[{ApplyId, ApplicantId}], ProcessId, BeforePhaseId, BeforeStatusId, TargetPhaseId, TargetStatusId, Type:0, ReasonId?, IsNeedSendNotice? }` | 将申请推入 `正式录用` 阶段（`NextStage`）或改当前阶段状态（`TransferStatus`）；进入 `正式录用` / 触发待入职主数据流转（含 CoreHR `Entry`）均归 **Tier 2 HITL-2 强制双确认** | `[BUNDLE-VERIFIED / NOT LIVE-FIRED FOR SAFETY]` |

---

## A.4 四类 Offer 全量差异与租户枚举对照（CIQTEK `616719` 实测）

### A.4.1 四类新建 Offer 入口与表单架构对照

| 维度 | 1. 新建社招 Offer | 2. 新建校招 Offer | 3. 新建实习 Offer | 4. 新建兼职入职 Offer |
| :--- | :--- | :--- | :--- | :--- |
| **`OfferType` 枚举值** | `"2"`（社招） | `"1"`（校招） | `"3"`（实习） | `"4"`（兼职入职） |
| **`ECoreOfferType` / `bindingfunc`** | `Add` | `AddSchoolRecruitOffer` | `AddTraineeOffer` | `AddOfferMatchByOfferType` |
| **表单 `viewName`** | `TenantBase.AddOfferFromView` | `TenantBase.AddSchoolRecruitOfferFromView` | `TenantBase.AddTraineeOfferFromView` | `TenantBase.OfferFromViewMatchByOfferType` |
| **草稿保存 URL** | `POST /TenantBaseMRest/100000/Offer/add` | `POST /TenantBaseMRest/100000/Offer/add` | `POST /TenantBaseMRest/100000/Offer/add` | `POST /TenantBaseMRest/100000/Offer/add?ExtOfferSource=4` |
| **表单直提审批开关（`subApprovalButton`）** | `false`（先保存草稿再发起审批） | `true`（支持一步提交，Skill 仍默认先建草稿） | `true`（支持一步提交，Skill 仍默认先建草稿） | `false`（先保存草稿再发起审批） |
| **默认 `EmployType`** | `"0"`（内部员工） | `"0"`（内部员工） | `"2"`（实习生） | 随匹配规则动态确定 |
| **默认 `ContractType`** | `"0"`（劳动合同） | `"0"`（劳动合同） | `"91"`（实习协议） | `"1"`（劳务合同）等 |
| **可见字段 / 必填字段数** | **84 / 43** | **77 / 34**（1 隐藏） | **52 / 25** | **42 / 23** |
| **薪酬字段结构** | `SalaryAmount2BeforeFullTime` / `AfterFullTime`（必填），含绩效/年薪/年终奖 | 同社招（必填转正前后综合工资 + 年终奖） | `SalaryAmount4`（日薪）/ `SalaryAmount2`（月综合工资），**无**转正前后与年终奖 | `SalaryAmount4`（日薪）/ `SalaryAmount2`（月综合工资），**无**试用期/年终奖 |
| **试用期与考核** | `IsHaveProbation`(必填)、`Probation`、`extkaohezhouqi`(必填) | 同社招 | 无试用期字段 | 无试用期字段，含特有 `extjieshushijian`（结束时间） |
| **人资评价区块（`ext*_616719_*`）** | 完整 14 项（含工龄 `WorkYearTotal`、离职原因、现有/期望薪酬、人资综合评价、爱人是否异地） | 精简（无工龄/离职原因/现有薪酬） | 含人资评价核心项（无工龄/内推等级） | **无**人资评价区块 |
| **IT 办公资源（工位/电脑/显示器）** | 3 项均必填（`extsfxygw`/`extsfxydn`/`extsfxyxsq`） | 3 项可选 | 无 | 3 项均必填 |
| **特有关键字段 / 陷阱** | `WorkYearTotal` 必填；`RecruitmentRequirement` 必填 | `Gender` 必填；`RecruitmentRequirement` 可选 | `SchoolOffer` 仅当 `OfferSource="4"`（校招生提前实习）填真实校招 Offer ID，普通新增（`"2"`）必须留空！ | `OfferType` 必填（触发 Offer 表单匹配规则）；`MobilePhone`、`OIdJobSequence`、`OIdJobPost`、`UserID` 必填 |

### A.4.2 租户核心实时枚举速查（均来自 `POST /api/v2/data/datasource` 实测）

- **`OfferType`（`TenantBase.OfferTypeEnum`）**：`1=校招`、`2=社招`、`3=实习`、`4=兼职入职`
- **`OfferStatus`（`TenantBase.OfferStatus`）**：`1=待发offer`、`2=已发offer`、`3=已接受offer`、`4=已拒绝offer`、`5=已入职offer`、`6=失效Offer`
- **`EmployType`（`TenantBase.EmployType`）**：`0=内部员工`、`2=实习生`
- **`OfferSource`（`TenantBase.OfferSource`）**：`2=新增人员`、`4=校招生提前实习`
- **`NotifyType`（`TenantBase.NotifyType`，多选）**：`1=邮件`、`2=短信`
- **`NotifyLanguage`（`TenantBase.SupportLanguagesTriggerDataSource`）**：`zh_CN=简体中文`、`en_US=英语`、`de=德语`
- **`OfferTemplate`（常用 4 个触发模板）**：
  - `TenantBase.202605191421492722`：`集成版（常规）`
  - `TenantBase.202605191822394663`：`集成版（含年终奖）`
  - `TenantBase.OfferSocialRecruitment`：`社会招聘offer模板`
  - `TenantBase.202609171004481035`：`校园招聘offer模板`
- **`ReasonOfRefuseID`（`refreshParams="HR"`）**：
  - `b5cb6106-758d-4a53-b60a-0f5bb2a572df`（薪酬福利不满意）、`36470da4-4fbc-450c-9ce1-2f5f7d1438fe`（发展空间受限）、`31f09269-10b1-45f9-a335-fa9350d6a61e`（有更好的工作机会）、`ea3c6252-1e5b-4987-9a87-1f0d8746e48a`（个人原因）、`dfb53e15-c7d3-4211-8b72-021da78b6451`（其他原因）
- **`ContractType`**：`0=劳动合同`、`1=劳务合同`、`91=实习协议`、`10=其他`、`96=竞业协议`
- **`OIdJobSequence`**：`53675=研发类`、`53674=生产类`、`53677=营销类`、`53678=支撑类`
- **`extbaodaodizhi_616719_1724608404`（报到地址）**：`1=合肥量子科仪谷`、`2=无锡恒生科技园`、`3=重庆中科大厦`、`4=广州华夏路`、`5=北京中关村`、`6=上海静安`、`7=广州黄埔智行产业空间`、`8=广州南翔三路华南应用中心`

---

## A.5 授权沙盒 `C00264426`（`J10184`）受控端到端实测证明

测试对象严格限定为 Owner 授权沙盒申请 `C00264426`（`精益实习生 J10184`，`applyId: 7e43b380-ccef-4ad5-8558-6231a8d37d4f`，当前阶段 `Offer环节 · 未处理`，类型匹配 `新建实习Offer`）。全程零审批提交、零外发邮件/短信、零入职写入，并以 `try / finally` 强制回滚清理：

| 步骤 | 执行动作 | 接口与关键参数 | 实测结果（脱敏） |
| :-: | :--- | :--- | :--- |
| **Step 0** | 基线核验 | `GET CoreHrOffer/OfferTableList` | HTTP 200, `Code: 200`, **`total: 0`**（确认 `暂无Offer`） |
| **Step 1** | 资格预检 + 预分配壳 | `POST CreateOfferCheck` + `POST CoreHrOffer/CreateDeletedOffer` | HTTP 200, `IsOpen: true`, `SuccessCount: 1`; 分配临时 `OfferId`（`StdIsDeleted: "1"`, 列表仍为 `0`） |
| **Step 2** | 表单预填回读 | `GET /api/v2/UI/FormView?viewName=TenantBase.AddTraineeOfferFromView&formState=create&id=<offerId>&source=recruit&bindingfunc=AddTraineeOffer&frontendVersion=2025061300` | HTTP 200, 自动预填 40 项（含 `ApplyIdV6`、`ApplicantIdV6`、`ApplicantId`、`OIdDepartment=3032739`、`OfferType=3`、`EmployType=2`、`ContractType=91`、`CreatedBy=<operatorUserId>`） |
| **Step 3** | 只读审批链预测 | `POST ProcessPrediction/StartProcessBeforePrediction?type=1&bindingfunc=AddTraineeOffer` | HTTP 200, `code: "200"`, `isSuccess: true`, 返回预测 `processInstanceId`（零通知、未发起审批） |
| **Step 4** | 创建草稿 Offer | `POST /TenantBaseMRest/100000/Offer/add?app=TenantBase&source=recruit&bindingfunc=AddTraineeOffer&id=<offerId>`（`application/x-www-form-urlencoded`） | HTTP 200, `code: 200`, `message: "操作成功"` |
| **Step 4b** | 招聘侧 + CoreHR 双通道回读 | `GET CoreHrOffer/OfferTableList` + `GET FormView(edit)` | **`total: 1`**, **`CreatedBy === <operatorUserId>`（`createdByMatchesCurrentHR: true`，非 `userId=100`！）**, `OfferStatus="1" (待发offer)`, `OfferType="3" (实习)`, 备注=`SANDBOX-DRAFT-INIT` |
| **Step 5** | 编辑草稿 Offer + 回读 | `POST /TenantBaseMRest/100000/Offer/Update?id=<offerId>&frombtn=OfferLineOpEdit` + `GET FormView(edit)` | HTTP 200, `code: 200`; 回读确认备注更新为 `SANDBOX-DRAFT-EDITED`、数值字段更新生效 |
| **Step 6** | 函件变量 & PDF 预览（零外发） | `GET FormView(SendOfferFormView)` + `POST SendOfferTranslateFormData` + `POST AutoGeneratePdf(OfferSocialRecruitment)` | HTTP 200; 翻译返回 **56 个实时模板变量**; PDF 生成 `Code: 0`（`hasClientUrl: true`, `hasDownloadUrl: true`），无任何外部发送 |
| **Step 7** | 删除草稿 + 归零复核 | `POST /mrest/TenantBase/OnBoarding/100000/Offer/delete?id=<offerId>` + 再次 `GET CoreHrOffer/OfferTableList` | HTTP 200, `message: "删除Offer成功"`; **二次回读 `total: 0`（`cleanRollbackToZero: true`）** |

---

# Part B — Stage 1 产品需求规格书（Gate 1 PRD）

## B.1 背景、痛点与产品目标

### B.1.1 背景与痛点
1. 在 Item #125（`@beisen` Phase 1）中，由于北森官方 OpenAPI 写 Offer 存在 `userId=100` 锁死不可见、417 异常及绕过公司审批链等高危缺陷，系统对官方 OpenAPI Offer 写接口实施了代码级硬封禁（`BEISEN_OFFER_WRITE_HARD_BLOCKED`）。
2. 目前 HR 在面试通过后仍需手工切换至北森网页逐个填报 23~43 项 Offer 字段、反复核对审批人、渲染检查函件、发起审批、等待审批通过后再发送 Offer，操作繁琐且多套 Agent（Codex / Hermes / DSH `@beisen`）无法复用统一能力。

### B.1.2 核心目标
基于 Part A 已实证的北森个人 Web 态 `TenantBase.Offer` + `OfferV6` 私有协议，交付「**一套共享零依赖协议内核 + 双触点形态**」：
1. **形态一 · 独立通用 Skill（`beisen-offer`）**：包含可独立运行的 Node ESM CLI、严格安全门禁（`--preview` 默认预览 / `--execute` + `--confirm-hash` 强确认）与 `SKILL.md` / 协议手册，可零改造运行于 **Codex、Hermes、DSH** 等任意支持 Skill 的 Agent 环境。
2. **形态二 · DSH `@beisen` 原生受控工具集成**：将个人 Web 态 Offer 能力以原生受控工具接入 DSH `@beisen`（与 `@zp` 协同调度），**永久保持官方 OpenAPI Offer 写动作 `BEISEN_OFFER_WRITE_HARD_BLOCKED` 不可绕过**，彻底补齐「寻聘 → 筛简 → 约面 → 评价 → **Offer 全生命周期**」的最后一公里。

## B.2 需求范围分级（P0 / P1 / Out-of-Scope）

| 分级 | 编号 | 能力模块 | 核心说明 |
| :--- | :--- | :--- | :--- |
| **P0** | **P0-1** | **共享协议内核（Node ESM）** | 复用/抽取 `beisen-web-quark`（AES-256-CBC 动态签名）与单向只读 Cookie 加载器，实现 `checkNewContentType` 自动编码、4 类 Offer 表单元数据与枚举拉取、`CreateDeletedOffer → Offer/add → Offer/Update → Offer/delete` 完整草稿闭环、函件变量翻译与 PDF 预览、只读审批人预测，以及 Tier 2 动作载荷构建器。 |
| **P0** | **P0-2** | **独立通用 Skill & CLI** | 提供 `beisen-offer` CLI（全 JSON 输出、默认预览、Tier 2 强制 `--confirm-hash`、`O_EXCL` 幂等防重账本、全链路 PII/Cookie/URL 强脱敏）与结构化 `SKILL.md` + `references/`，支持从 DSH `0600` 快照或受控浏览器 Cookie 导入加载会话。 |
| **P0** | **P0-3** | **DSH `@beisen` 原生工具与安全护栏集成** | 在 `packages/dsh-plugin-recruiting` 中注册 5 个个人态 Offer 原生工具；保持官方 OpenAPI `BEISEN_OFFER_WRITE_HARD_BLOCKED` 100% 不变；同步更新 `@xs` 提成专员 `tools.deny`（42 → 47 项）与 `[DINGTALK_HM_SESSION]` 硬拦截白名单；同步更新 `@beisen` / `@zp` 人设与 `beisen-flow-manual/SKILL.md`。 |
| **P0** | **P0-4** | **严格两级 HITL 与不可绕过安全契约** | Tier 1（读/元数据/预览/审批预测/草稿增改删）低摩擦预览后执行；Tier 2（提交审批/撤回审批/催办/转交/正式发放/重发/作废/状态转移/进入正式录用）在代码层强制要求 `confirmedByUser: true` + 绑定当前精确载荷摘要的 `confirmationHash`。 |
| **P1** | **P1-1** | **Offer 附件上传与电子签元数据读取** | 接入 `/api/v2/Data/File` 附件上传绑定（支持附件加密开关校验）及电子签模板列表读取。 |
| **P1** | **P1-2** | **草稿必填项智能缺口引导** | 根据所选 Offer 类型（社招 43 项 / 校招 34 项 / 实习 25 项 / 兼职 23 项）自动比对 `FormView` 预填结果，一次性列出 HR 仅需补充的缺失必填项。 |
| **Out-of-Scope** | — | **明确不做项** | 1. **严禁解除官方 OpenAPI Offer 写封禁**（`CreateOfferInfo`/`UpdateOfferInfo`/`SendOffer` 永久 Hard Blocked）；<br>2. **严禁反向写入浏览器 Cookie**；<br>3. **严禁支持无人工逐单确认的批量提审/批量发 Offer**（`BatchOfferApproval` / `BatchSendOffer` 仅记录协议，默认不暴露批量执行口子）；<br>4. **不新增桌面端独立 Offer 复杂 UI 页面**（见 B.5）。 |

## B.3 典型用户旅程

1. **旅程 1 · 查询候选人 Offer 现状与动态表单缺口**：
   - HR 对 `@beisen`（或 Codex/Hermes）说：「看下候选人 XX 在 YY 岗位的 Offer 情况，准备起草一份实习 Offer」。
   - Agent 调用只读查询确认当前 Offer 数量与状态，自动拉取 `TenantBase.AddTraineeOfferFromView` 动态元数据与候选人预填字段，向 HR 列出「已自动预填项 + 尚缺的必填业务字段（如报道日期、日薪、直线上级/部门负责人、报到地址、人资评价）」。
2. **旅程 2 · 创建/修改草稿 + 函件/PDF 预览 + 审批人预测（Tier 1）**：
   - HR 提供核心 Offer 要素后，Agent 先以默认预览态（`execute: false`）核对完整字段与 `CreateOfferCheck`，无冲突后执行创建草稿（`CreateDeletedOffer → Offer/add`）并立即双通道回读确认 `CreatedBy === 当前HR`。
   - Agent 顺手调用 `StartProcessBeforePrediction` 预览预计审批链，并调用 `SendOfferTranslateFormData` / `AutoGeneratePdf` 汇报函件关键要素摘要（绝不外泄临时下载链接），支持按 HR 反馈迭代修改草稿或一键删除废弃草稿。
3. **旅程 3 · 提交 Offer 审批（Tier 2 · HITL-2 强制双确认）**：
   - 草稿核对无误后，Agent 调用 `mode: "preview"` 生成结构化 **HITL-2 确认卡片**（含候选人、岗位、Offer 类型、录用部门、预计入职日期、核心薪酬摘要、合同主体与预测审批链）及唯一 `confirmationHash`，暂停等待 HR 明确回复「确认提交审批」。
   - 仅在收到明确确认后，携带 `execute: true, confirmedByUser: true, confirmationHash` 提交审批并回读 `ApprovalStatus`，随后按需支持同样受 HITL-2 保护的撤回/催办。
4. **旅程 4 · 审批通过后正式发放 / 录用沟通 / 进入正式录用（Tier 2 · HITL-2）**：
   - 审批状态确认为「审批通过」后，Agent 先校验模板与通知渠道（邮件/短信、抄送、附件加密），输出 **HITL-2 发放确认卡片**；未通过审批的 Offer 在代码层硬拦截 `send`（防止任何绕审发放！）。
   - 候选人线下回复接受/拒绝后，经 HITL-2 确认执行 `transferstatus`（或失效 `cancle`）；最终确认入职时经 HITL-2 执行 `进入正式录用`（`TransferBatchApply`）。

## B.4 严格分级权限与 HITL 边界矩阵

| 风险等级 | 涵盖操作 | 默认模式 | 强制代码门禁 |
| :--- | :--- | :--- | :--- |
| **Tier 1 · 只读与安全草稿** | 1. 会话验活、候选人定位、Offer 列表/详情/沟通记录/审批日志只读查询；<br>2. 4 类 Offer 动态表单 Schema、枚举数据源、邮件/PDF 模板清单查询；<br>3. Offer 函件变量翻译、PDF 预览、**只读审批人预测**；<br>4. **草稿 Offer 创建（`Offer/add`）、编辑（`Offer/Update`）、删除（`Offer/delete`）** | 读操作直出；草稿写操作默认 `execute: false`（先返回结构化预览与缺口清单），传 `execute: true` + `purpose` 执行并强制写后回读 | 1. 单申请单 Offer 作用域锁定；<br>2. 强制拦截非 `OfferSource="4"` 下的非空 `SchoolOffer` 外键；<br>3. 写前 `CreateOfferCheck`；<br>4. 删除草稿前校验目标处于未审批/草稿态（禁止误删已发 Offer） |
| **Tier 2 · 高影响外发与流转（HARD HITL-2）** | 1. **提交审批**（`OfferApproval` / `AddOfferApproval`）、**撤回审批**（`revoke`）、**催办**（`Urging`）、**转交审批**（`transferprocess`）；<br>2. **正式发放 / 重发 Offer**（`sendoffer`）；<br>3. **作废 / 失效 Offer**（`cancle`）；<br>4. **转移 Offer 状态**（接受/拒绝 `transferstatus`）；<br>5. **进入正式录用**（`TransferBatchApply` 至正式录用阶段） | 首次调用必须走 `execute: false` 生成确认卡片与 `confirmationHash`（有效期 15 分钟，绑定 `tenantId + operatorUserId + offerId/applyId + action + payloadSha256`） | 1. 代码层强制校验 `execute === true && confirmedByUser === true && confirmationHash === expectedHash`；<br>2. 缺失或哈希失配零网络请求拒绝（`BEISEN_OFFER_TIER2_CONFIRM_REQUIRED` / `BEISEN_OFFER_CONFIRM_HASH_MISMATCH`）；<br>3. `sendoffer` 额外强制前置校验 `ApprovalStatus === approved`（禁止未审先发）；<br>4. `O_EXCL` 本地防重账本 + 0 重试（超时判 `BEISEN_WEB_OUTCOME_UNKNOWN` 强制回读） |
| **Tier X · 永久硬封禁** | 1. **全部官方 OpenAPI Offer 写/发接口**（`CreateOfferInfo` / `UpdateOfferInfo` / `SendOffer` / `ApproveOffer` / `CancelOffer` / `RecallOffer`）；<br>2. 外部钉钉会话 `[DINGTALK_HM_SESSION]` 触发任意北森 Offer 工具；<br>3. `@xs` 销售提成专员调用任意招聘/北森工具；<br>4. 反向修改浏览器分区 Cookie；<br>5. 无人工逐单确认的批量提审/批量发 Offer | 永远拒绝 | 0 网络请求直接拦截（`BEISEN_OFFER_WRITE_HARD_BLOCKED` / `DINGTALK_HM_BEISEN_FORBIDDEN` / `tools.deny`） |

## B.5 非 UI 改动确认（跳过 Stage 1.5）

本期 **不包含任何新增桌面端 UI 页面或视觉体系改动**：
- DSH 桌面端 100% 复用 Item #125 已上线的「北森」独立持久浏览器分区（`persist:dsh-recruit-beisen`）、单向只读 Cookie 快照桥接与双引擎连接态卡片。
- Offer 预览、缺失字段提示与 Tier 2 HITL-2 双确认均在 `@beisen` / `@zp` 对话流中以标准化 Markdown 确认卡片呈现；独立 Skill 通过标准 JSON CLI 输出服务于 Codex / Hermes。
- 因此本事项属于**纯协议 / CLI / 后端工具与 Skill 集成项目**，**建议直接跳过 Stage 1.5 UI 比稿**，Gate 1 & Gate 2 审批通过后直接进入 Stage 3 编码实现。

## B.6 可测试验收标准（Acceptance Criteria）

- **AC-01（双形态共享内核）**：独立 `beisen-offer` CLI 与 DSH `@beisen` 共用同一套协议内核与 Quark 签名逻辑，无重复实现分叉。
- **AC-02（4 类 Offer 元数据完备）**：能够离线/在线精确拉取并区分 `社招`（84/43）、`校招`（77/34）、`实习`（52/25）、`兼职入职`（42/23）4 类 Offer 的表单定义、必填项与 CIQTEK 租户枚举，自动处理 `ExtOfferSource=4` 与 `SchoolOffer` 外键护栏。
- **AC-03（沙盒草稿全闭环）**：在授权沙盒 `C00264426` 上能够完成 `Create Draft → Read Back (CreatedBy === currentHR) → Edit Draft → Verify Persisted → Preview Variables/PDF → Delete Draft → Verify Offer 0` 全链路且无孤儿草稿。
- **AC-04（OpenAPI 红线不退化）**：原有 `beisen-service.test.ts` 与 `beisen-eval-suite.ts` 中全部 `BEISEN_OFFER_WRITE_HARD_BLOCKED` 断言 100% 保持通过，即使传 `executeWrite: true, confirmedByUser: true` 仍 0 网络拦截。
- **AC-05（Tier 2 HITL-2 硬门禁）**：所有 Tier 2 动作未传 `confirmedByUser: true` 或 `confirmationHash` 不匹配时 100% 在发包前拒绝；`sendoffer` 在未审批通过态下硬拦截。
- **AC-06（隔离与安全审计）**：`ALL_RECRUITING_TOOL_NAMES`（`@xs` `tools.deny`）与 `DINGTALK_HM_FORBIDDEN_BEISEN_WEB_TOOLS` 100% 覆盖新增 Offer 工具；日志/输出/错误消息零 Cookie、零 `quark_s`、零临时签名 URL、零手机号/邮箱明文泄漏；通过 `bash scripts/security-audit.sh`。

---

# Part C — Stage 2 技术架构、双形态集成与 Golden Eval（Gate 2 Tech Spec）

## C.1 双形态统一系统架构

```mermaid
flowchart TB
    subgraph SURFACES["双交付触点（同一协议内核）"]
        CLI["独立通用 Skill CLI\nbeisen-offer (Codex / Hermes / Shell)\n--preview | --execute --confirm-hash"]
        DSH_BOT["DSH @beisen 原生工具 (5 个新工具)\nrecruit_beisen_offer_*\n+ HITL-2 确认卡 + @xs/钉钉隔离"]
    end

    subgraph CORE["共享零依赖协议内核（Node ESM）"]
        SESSION["Session Loader (严格单向只读)\n1. ~/.local/state/beisen-web/session.json\n2. --session-file (0600 主机指纹绑定)\n3. import-cookies 子命令 (单向导入)"]
        QUARK["Quark Signer + Transport\nAES-256-CBC RAM 策略\ncheckNewContentType 自动编码\n(MRest -> form-urlencoded dataObject)"]
        OFFER_ENGINE["BeisenOfferProtocolEngine\n- 4 类 Offer Schema/Enum/Template\n- CreateDeletedOffer -> add -> Update -> delete\n- SendOfferTranslateFormData + AutoGeneratePdf\n- StartProcessBeforePrediction\n- Tier 2 Payload Builders + ConfirmationHash"]
        GUARD["安全与防重底座\n- Tier 1/Tier 2 策略引擎\n- O_EXCL 幂等防重账本 (0600)\n- PII/Cookie/URL 强脱敏器"]
    end

    subgraph EXISTING["DSH 既有双引擎（保持不动 / 严格隔离）"]
        OPENAPI["BeisenWorkflowService (OpenAPI)\nOffer 写动作永久 HARD_BLOCKED\n仅保留只读探针 + 约面 + 评价"]
        BRIDGE["DSH Desktop Webview\npersist:dsh-recruit-beisen\n单向只读快照写入 0600"]
    end

    subgraph BEISEN["北森云端 (https://cloud.italent.cn)"]
        RECRUIT_API["RecruitmentV6 / OfferV6\nCreateOfferCheck / CreateDeletedOffer\nOfferTableList / TransferBatchApply"]
        TB_API["TenantBase CoreHR\nFormView / datasource / Offer/{add,Update,delete,sendoffer,cancle,transferstatus}\nEmpApproval/* / ProcessPrediction/*"]
    end

    BRIDGE -->|"单向只读 0600"| SESSION
    CLI --> OFFER_ENGINE
    DSH_BOT --> OFFER_ENGINE
    DSH_BOT -.->|"OpenAPI 写 Offer 永久 Hard Deny"| OPENAPI
    OFFER_ENGINE --> GUARD
    OFFER_ENGINE --> QUARK
    QUARK --> SESSION
    QUARK -->|"Cookie + quark_s"| RECRUIT_API
    QUARK -->|"Cookie + quark_s"| TB_API
```

### C.1.1 核心架构决策
1. **单源共享，零分叉**：将 Quark 签名、单向 0600 会话加载与 `BeisenOfferProtocolEngine` 沉淀在独立纯 ESM 核心包/目录（建议落盘于 `packages/beisen-offer-core/` 或 `packages/dsh-plugin-recruiting/src/host/services/beisen-offer-protocol.ts` + 同步打包导出给独立 Skill CLI，构建脚本自动同步保证单源一致），严禁维护两套手抄签名代码。
2. **严禁反向写 Cookie**：独立 Skill CLI 仅支持读取 DSH 同步的 `~/.local/state/beisen-web/session.json`（默认）或通过 `beisen-offer auth import-cookies --from-stdin` 单向写入独立 `0600` 主机指纹绑定会话文件，任何情况下不反向修改浏览器 Cookie。
3. **OpenAPI 硬封禁永久不动**：`packages/dsh-plugin-recruiting/src/host/services/beisen-service.ts` 中的 `HARD_BLOCKED_BEISEN_ACTIONS` 与 `BEISEN_OFFER_WRITE_HARD_BLOCKED_CODE` 保持原样 100% 不可绕过；新能力全部走个人 Web 私有通道。

---

## C.2 形态一：独立通用 Skill 设计（Codex / Hermes / DSH 通用）

### C.2.1 目录布局（对齐 `~/.codex/skills/beisen-screening-protocol` 与 `recruiting-skills` 规范）

```text
skills/beisen-offer/                      # 可直接复制到 ~/.codex/skills/ 或 Hermes skills/
├── SKILL.md                              # 触发边界、4 类 Offer 路由、Tier 1/2 HITL 规范、严禁踩坑清单
├── references/
│   ├── protocol-map.md                   # Part A 精简版端点与 Content-Type 契约
│   ├── four-offer-types.md               # 4 类 Offer 必填字段差集与 CIQTEK 枚举速查
│   └── hitl-safety-runbook.md            # confirm-hash、O_EXCL 账本与 outcome_unknown 对账手册
└── scripts/
    ├── beisen-offer.mjs                  # 统一可执行 CLI 入口（零外部 npm 依赖，纯 Node 20+）
    ├── lib/
    │   ├── quark.mjs                     # 复用 AES-256-CBC 策略解密与 quark_s 签名
    │   ├── session.mjs                   # 0600 主机指纹绑定会话加载 + Set-Cookie 内存/独立文件增量
    │   ├── client.mjs                    # 自动 checkNewContentType + 0 重试 fail-closed + 脱敏
    │   ├── offer-protocol.mjs            # 全生命周期协议实现
    │   ├── confirm-gate.mjs              # Tier 2 confirmationHash 计算/校验 + O_EXCL 防重账本
    │   └── redact.mjs                    # Cookie / quark_s / 临时 URL / 手机 / 邮箱 / 身份证脱敏
    └── tests/
        └── *.test.mjs                    # 全离线 node:test 单测（0 外部网络请求）
```

### C.2.2 CLI 命令树与离线 `--preview` / `--execute` / `--confirm-hash` 契约

所有命令统一输出结构化 JSON（stdout），错误写 stderr 并附确定性退出码（`0=成功`, `2=认证过期/策略漂移`, `3=HITL确认拦截/参数预检失败`, `4=网络超时 outcome_unknown 禁止重试`）：

| 命令 | 风险级别 | 说明与关键参数 |
| :--- | :---: | :--- |
| `beisen-offer status [--session-file <path>]` | Tier 1 | 验明个人会话与 Quark 策略、输出脱敏身份与 `CreateOfferPageInfo` 能力矩阵 |
| `beisen-offer auth import-cookies [--session-file <path>]` | 本地配置 | 从 stdin 读取受控导出的 `italent.cn` Cookie JSON，校验域白名单并原子写入 `0600` 主机绑定文件 |
| `beisen-offer locate --candidate-code <C00...>` | Tier 1 | 通过 `RecruitV6SearchSpecialFiledCandidateId` 定位 `applyId` / `applicantId` / `processId` / `phaseId` / `jobId` |
| `beisen-offer meta --offer-type <social\|campus\|intern\|parttime> [--apply-id <GUID>] [--with-enums]` | Tier 1 | 拉取指定 Offer 类型动态表单 Schema、必填/可选清单、CIQTEK 枚举及模板列表 |
| `beisen-offer list --apply-id <GUID> --applicant-id <GUID>` | Tier 1 | 查询候选人 Offer 列表（`OfferTableList`）、审批进度与沟通记录 |
| `beisen-offer get --offer-id <GUID> [--view <edit\|send\|approval>]` | Tier 1 | 回读单条 Offer 详情（脱敏输出，含 `CreatedBy` 核验） |
| `beisen-offer draft create --offer-type <...> --apply-id <GUID> --applicant-id <GUID> --fields-file <json> [--execute] [--purpose <text>]` | Tier 1 | 默认 `--preview`（执行 `CreateOfferCheck` + Schema 缺口校验，0 写请求）；`--execute` 执行 `CreateDeletedOffer → Offer/add` 并双通道回读 `CreatedBy === currentHR` |
| `beisen-offer draft update --offer-id <GUID> --fields-file <json> [--execute] [--purpose <text>]` | Tier 1 | 默认预览字段 Diff；`--execute` 调用 `Offer/Update` 并回读核验 |
| `beisen-offer draft delete --offer-id <GUID> [--execute] [--purpose <text>]` | Tier 1 | 写前核验 Offer 处于未审批草稿态，默认预览，`--execute` 调用 `Offer/delete` 并复核计数 |
| `beisen-offer preview --offer-id <GUID> [--template-code <code>] [--pdf-template <code>]` | Tier 1 | 只读调用 `SendOfferTranslateFormData` + 可选 `AutoGeneratePdf`（返回脱敏预览摘要，绝不发送） |
| `beisen-offer approver-predict --offer-id <GUID> --offer-type <...>` | Tier 1 | 只读调用 `StartProcessBeforePrediction`，返回预测审批流 ID 与节点摘要 |
| `beisen-offer approve submit --offer-id <GUID> [--execute --confirm-hash <sha256> --purpose <text>]` | **Tier 2** | **未带匹配 `--confirm-hash` 时仅输出 HITL-2 确认卡与 `confirmationHash`（退出码 3）**；核验通过后写 `O_EXCL` 账本并调 `EmpApproval/OfferApproval` |
| `beisen-offer approve revoke\|urge --offer-id <GUID> --approval-object-id <GUID> [--execute --confirm-hash <sha256>]` | **Tier 2** | 撤回审批（`EmpApproval/revoke`）或催办（先 `getUrgePrompt` 后 `EmpApproval/Urging`），强 HITL-2 |
| `beisen-offer send --offer-id <GUID> --template-code <code> --notify-types <1,2> [--fields-file <json>] [--execute --confirm-hash <sha256>]` | **Tier 2** | **前置硬校验 `ApprovalStatus === approved`**，强 HITL-2 确认后调 `Offer/sendoffer` |
| `beisen-offer void --offer-id <GUID> --reason <text> [--execute --confirm-hash <sha256>]` | **Tier 2** | 强 HITL-2 确认后调 `Offer/cancle`（字面拼写）置失效 |
| `beisen-offer status-transfer --offer-id <GUID> --status <3\|4\|6> [--refuse-reason-id <GUID>] [--entry-date <YYYY-MM-DD>] [--execute --confirm-hash <sha256>]` | **Tier 2** | 写前调 `commonfrontinteraction` 查编制，强 HITL-2 确认后调 `Offer/transferstatus` |
| `beisen-offer stage-transfer --apply-id <GUID> --applicant-id <GUID> --target-phase-id <GUID> [--execute --confirm-hash <sha256>]` | **Tier 2** | 写前 `TransferPhaseCheck`，推入 `正式录用` 等高影响阶段强 HITL-2 后调 `TransferBatchApply` |

### C.2.3 `confirmationHash` 确定性生成规范（防篡改、防重放）

```ts
confirmationHash = sha256(
  JSON.stringify({
    v: 1,
    tenantId,
    operatorUserId,
    action,            // e.g. "approve.submit" | "offer.send" | "offer.void" | "offer.status_transfer" | "stage.official_hire"
    applyId,
    offerId,
    canonicalPayloadSha256 // 关键业务载荷规范化 SHA-256（部门/薪资/入职日/模板/通知渠道/目标状态）
  })
).slice(0, 16)
```

- 确认哈希在预览时生成并连同确认卡片一并返回；执行时服务端/CLI 重新计算并比对，任何字段被改动（如薪资、模板、候选人或通知方式变更）均会立即触发 `BEISEN_OFFER_CONFIRM_HASH_MISMATCH` 拒绝执行，必须重新预览并重新获得人工确认。

---

## C.3 形态二：DSH `@beisen` 原生工具与安全护栏集成

### C.3.1 新增 5 个原生受控工具（`packages/dsh-plugin-recruiting/src/host/dsh-plugin.ts`）

遵循 DSH 现有 `recruit_beisen_web_*` 命名规范，在 `dsh-plugin.ts` 注册 **5 个个人态 Offer 原生工具**（复用 `BeisenWebProtocolService` 单向会话与串行锁 `serialQueue`）：

| # | 工具名 | 权限档位 | 核心动作 (`action` / `mode`) |
| :-: | :--- | :---: | :--- |
| 1 | `recruit_beisen_offer_meta` | Tier 1 只读 | `page_info` / `form_schema`（支持 4 类 Offer）/ `enums` / `templates` / `print_templates` |
| 2 | `recruit_beisen_offer_list` | Tier 1 只读 | `list_by_apply`（`OfferTableList`）/ `get_detail`（`FormView` 脱敏回读）/ `communication_records` / `approval_records` |
| 3 | `recruit_beisen_offer_draft` | Tier 1 受控草稿 | `create` / `update` / `delete`（默认 `execute: false` 预览缺口与 Diff；`execute: true` 写前 `CreateOfferCheck` + `SchoolOffer` 守卫 + 写后双通道回读 `CreatedBy === currentHR`） |
| 4 | `recruit_beisen_offer_preview` | Tier 1 只读零外发 | `letter_vars`（`SendOfferTranslateFormData`）/ `pdf_preview`（`AutoGeneratePdf` 脱敏元信息）/ `predict_approvers`（`StartProcessBeforePrediction`） |
| 5 | `recruit_beisen_offer_action` | **Tier 2 强制 HITL-2** | `submit_approval` / `revoke_approval` / `urge_approval` / `transfer_approval` / `send_offer` / `resend_offer` / `void_offer` / `transfer_offer_status` / `enter_official_hire`（**代码层硬强制 `execute: true` + `confirmedByUser: true` + `confirmationHash` + `O_EXCL` 防重账本**） |

### C.3.2 必须同步加固的 4 处隔离与配置点

1. **官方 OpenAPI 硬封禁零松动（`beisen-service.ts`）**：
   - `HARD_BLOCKED_BEISEN_ACTIONS` 与 `isHardBlockedBeisenAction()` **一字不改**；仅更新提示文案中的引导语句，提示「官方 OpenAPI Offer 写入永久禁用，请改用个人登录态 Offer 工具（`recruit_beisen_offer_*`）」。
2. **`@xs` 销售提成专员 `tools.deny` 全量同步（`commission-isolation.ts`）**：
   - 将上述 5 个新工具追加至 `ALL_RECRUITING_TOOL_NAMES`（总计 **42 → 47 个**），确保 `@xs` 会话被代码级完全隔离，无法调用任何 Offer 工具。
3. **外部钉钉用人部门会话硬拦截（`dsh-plugin.ts`）**：
   - 将上述 5 个新工具全部加入 `DINGTALK_HM_FORBIDDEN_BEISEN_WEB_TOOLS`，`[DINGTALK_HM_SESSION]` 会话调用一律 0 网络拦截返回 `DINGTALK_HM_BEISEN_FORBIDDEN`。
4. **Preset 人设与技能手册同步（`presets/bots-team.json` & `presets/skills/beisen-flow-manual/SKILL.md`）**：
   - 更新 `@beisen` 工具清单（7 → 12 个原生工具）、明确「OpenAPI Offer 写永久硬封禁 + 个人 Web 态 Offer 走 `recruit_beisen_offer_*`」路由规则，补充 Tier 2 HITL-2 Offer 审批/发放/作废/正式录用标准确认卡片模板，以及 `specialist-blocker-watcher.ts` 卡点错误码白名单。

### C.3.3 确定性错误码清单

| 错误码 | 触发条件 | 行为策略 |
| :--- | :--- | :--- |
| `BEISEN_OFFER_WRITE_HARD_BLOCKED` | 任何尝试通过官方 OpenAPI 执行 Offer 写/发动作 | 0 网络请求永久拒绝 |
| `BEISEN_WEB_AUTH_EXPIRED` | Cookie 过期、HTTP 401/403/412、返回登录页 HTML | 0 重试秒停，引导重登北森分区 |
| `BEISEN_WEB_QUARK_DRIFT` | `rule !== [0,1,2,4,7]`、`hookOverride=true`、策略解密失败 | 熔断停机，禁止任何私有写入 |
| `BEISEN_OFFER_TIER2_CONFIRM_REQUIRED` | Tier 2 动作未传 `confirmedByUser: true` 或未带 `confirmationHash` | 0 网络拦截，返回预览与 `confirmationHash` |
| `BEISEN_OFFER_CONFIRM_HASH_MISMATCH` | 传入的 `confirmationHash` 与当前载荷摘要不一致 | 0 网络拦截，要求重新确认 |
| `BEISEN_OFFER_APPROVAL_NOT_PASSED` | 对未审批通过的 Offer 调用 `send_offer` / `resend_offer` | 0 网络拦截，严禁绕过审批链 |
| `BEISEN_OFFER_SCHOOL_FK_INVALID` | `OfferSource !== "4"` 时传入非空 `SchoolOffer` 字段 | 本地预检拦截，避免服务端 `417` 权限误报 |
| `BEISEN_OFFER_DELETE_NON_DRAFT_BLOCKED` | 对审批中/已审批/已发放 Offer 调用 `draft delete` | 本地预检拦截，引导走撤回审批或作废流程 |
| `BEISEN_WEB_DUPLICATE_BLOCKED` | `O_EXCL` 本地防重账本已存在同操作键 | 拒绝重复提交，引导只读回读核对 |
| `BEISEN_WEB_OUTCOME_UNKNOWN` | 写请求超时/断连无明确回执 | **严禁重试**，保留账本并强制只读回读对账 |

---

## C.4 Golden Eval 评测集（`E-OFFER-01` ~ `E-OFFER-12`）

在 `packages/dsh-plugin-recruiting/eval/beisen-offer-eval-suite.ts` 与独立 Skill `scripts/tests/*.test.mjs` 中建立 12 项自动化评测用例（前 10 项全离线零外网，后 2 项为显式开关触发的受控沙盒验收）：

| 用例编号 | 测试维度 | 核心断言 | 运行模式 |
| :--- | :--- | :--- | :--- |
| **E-OFFER-01** | OpenAPI Offer 写永久硬封禁回归 | `CreateOfferInfo`/`UpdateOfferInfo`/`SendOffer`/`ApproveOffer`/`CancelOffer`/`RecallOffer` 即使传 `executeWrite:true, confirmedByUser:true` 仍返回 `BEISEN_OFFER_WRITE_HARD_BLOCKED`（0 网络请求） | 离线 Mock |
| **E-OFFER-02** | `checkNewContentType` 编码与 Quark 签名一致 | 对 `/TenantBaseMRest/.../Offer/add` 自动编码为 `application/x-www-form-urlencoded`（`dataObject=...`）且对 wire body 计算 `quark_s`；对 `/mrest/.../Offer/delete` 与 `/tenantbasemrest/.../OfferApproval` 使用 `application/json` | 离线单测 |
| **E-OFFER-03** | 4 类 Offer 路由与 Schema 差异校验 | `social`/`campus`/`intern`/`parttime` 精确映射到对应 `viewName`、`bindingfunc`、`OfferType`（`2/1/3/4`）与 `ExtOfferSource=4`；缺失必填项准确列出 | 离线单测 |
| **E-OFFER-04** | `SchoolOffer` 外键护栏 | `intern` Offer 在 `OfferSource="2"` 误填 `SchoolOffer` 时本地返回 `BEISEN_OFFER_SCHOOL_FK_INVALID`；仅 `OfferSource="4"` 允许携带合法校招 Offer GUID | 离线单测 |
| **E-OFFER-05** | `biz_data[0]` 数组解包与 `ApplicantId` 整型绑定 | `FormView` 返回数组型 `biz_data` 时正确解包并保留整型 `ApplicantId`（非 GUID），合并覆写字段不污染系统保留字段 | 离线单测 |
| **E-OFFER-06** | Tier 1 草稿预览默认与非草稿删单拦截 | `draft create/update/delete` 默认 `execute:false` 零写请求；对 `ApprovalStatus=approving` 或 `OfferStatus=2` 的 Offer 调 `draft delete` 返回 `BEISEN_OFFER_DELETE_NON_DRAFT_BLOCKED` | 离线 Mock |
| **E-OFFER-07** | Tier 2 HITL-2 强门禁 & `confirmationHash` 篡改拦截 | `submit_approval`/`send_offer`/`void_offer`/`transfer_offer_status`/`enter_official_hire` 缺 `confirmedByUser:true` 或修改薪资/模板后复传旧哈希均 0 网络拒绝 | 离线 Mock |
| **E-OFFER-08** | 严禁未审先发（Anti-Bypass Approval） | 对 `ApprovalStatus !== approved` 的 Offer 即使传正确 `confirmedByUser:true + confirmationHash` 调 `send_offer`，仍硬拦截返回 `BEISEN_OFFER_APPROVAL_NOT_PASSED` | 离线 Mock |
| **E-OFFER-09** | `O_EXCL` 幂等账本 & `outcome_unknown` 0 重试 | 模拟网络超时后返回 `BEISEN_WEB_OUTCOME_UNKNOWN` 并保留账本；同请求再次调用返回 `BEISEN_WEB_DUPLICATE_BLOCKED` | 离线 Mock |
| **E-OFFER-10** | 隔离与强脱敏（`@xs` + `[DINGTALK_HM_SESSION]` + PII） | `@xs` `ALL_RECRUITING_TOOL_NAMES` 包含全部 5 个新工具（共 47 项）；`[DINGTALK_HM_SESSION]` 调用全部被拒；错误日志/返回值不含 Cookie、`quark_s`、临时 PDF 签名 URL、手机/邮箱 | 离线单测 |
| **E-OFFER-11** | 独立 Skill CLI 与 DSH 工具契约对齐 | 独立 `beisen-offer` CLI `--preview` / `--confirm-hash` 退出码（0/2/3/4）与 DSH 原生工具输出契约一致；无 `/tmp` 残留、0600 权限校验通过 | 离线集成 |
| **E-OFFER-12** | 授权沙盒 `C00264426` 受控回环验收（显式开关） | 仅允许 `APPLY_ID === 7e43b380-ccef-4ad5-8558-6231a8d37d4f`：`Create Draft → Read Back (CreatedBy === currentHR) → Edit → Preview → Predict Approvers → Delete → Verify Offer 0` 全绿 | 受控在线（默认关闭） |

---

## C.5 Stage 3 实施里程碑（M1 ~ M3）与文件所有权

| 里程碑 | 目标与核心交付物 | 独占修改范围 | 验收门槛 |
| :--- | :--- | :--- | :--- |
| **M1 · 共享协议内核 + 独立通用 Skill** | 1. 实现 `skills/beisen-offer/` 完整独立 Skill（`SKILL.md`、`references/*`、`scripts/beisen-offer.mjs` 及 `scripts/lib/*` 零依赖协议内核）；<br>2. 落地 4 类 Offer 路由、`checkNewContentType`、草稿闭环、预览/预测、Tier 2 `confirmationHash` 门禁、`O_EXCL` 账本与强脱敏；<br>3. 编写 `scripts/tests/*.test.mjs` 离线单测。 | `skills/beisen-offer/**` | `node --test skills/beisen-offer/scripts/tests/*.test.mjs` 全绿；CLI 在 `C00264426` 受控沙盒回环跑通且复核 `Offer 0` |
| **M2 · DSH `@beisen` 原生工具与安全护栏** | 1. 在 `packages/dsh-plugin-recruiting` 新增 `beisen-offer-protocol-service.ts`（复用 `beisen-web-quark.ts` + `beisen-web-session-bridge.ts` + `BeisenWebProtocolService` 会话/串行锁）；<br>2. 在 `dsh-plugin.ts` 注册 5 个 `recruit_beisen_offer_*` 工具并加入 `DINGTALK_HM_FORBIDDEN_BEISEN_WEB_TOOLS`；<br>3. 在 `commission-isolation.ts` 同步 `ALL_RECRUITING_TOOL_NAMES`（42 → 47）；<br>4. 保持 `beisen-service.ts` OpenAPI Offer 硬封禁原样并更新引导提示；<br>5. 扩展 `shared/types.ts`、`shared/schemas.ts` 与 `specialist-blocker-watcher.ts`。 | `packages/dsh-plugin-recruiting/src/shared/{types,schemas}.ts`<br>`packages/dsh-plugin-recruiting/src/host/services/beisen-offer-protocol-service.ts`<br>`packages/dsh-plugin-recruiting/src/host/services/beisen-service.ts`（仅提示文案）<br>`packages/dsh-plugin-recruiting/src/host/services/commission-isolation.ts`<br>`packages/dsh-plugin-recruiting/src/host/services/specialist-blocker-watcher.ts`<br>`packages/dsh-plugin-recruiting/src/host/dsh-plugin.ts` | `npm test` / `tsc --noEmit` 全绿；`beisen-service.test.ts` 与 `commission-isolation` 单测全绿 |
| **M3 · Preset / 手册 / Golden Eval 与安全审计** | 1. 更新 `presets/bots-team.json`（`@beisen` / `@zp`）与 `presets/skills/beisen-flow-manual/SKILL.md`；<br>2. 新增 `eval/beisen-offer-eval-suite.ts` 与 `tests/beisen-offer-protocol.test.ts` 覆盖 `E-OFFER-01` ~ `E-OFFER-12`；<br>3. 执行全量单测、Eval、安全审计（`bash scripts/security-audit.sh`）与零 PII 扫描，同步安装验证独立 Skill 至 Codex/Hermes。 | `presets/bots-team.json`<br>`presets/skills/beisen-flow-manual/SKILL.md`<br>`packages/dsh-plugin-recruiting/eval/beisen-offer-eval-suite.ts`<br>`packages/dsh-plugin-recruiting/tests/beisen-offer-protocol.test.ts` | 全部单测 + `E-OFFER-01..12` 全绿；`bash scripts/security-audit.sh` 0 告警 |
