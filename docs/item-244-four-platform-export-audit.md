# Item #244 — BOSS / 智联 / 51job 导出下载域名、官方在线简历导出协议与四平台收附件补采只读摸底报告

- **日期**: 2026-12-12
- **分支**: `zhupeng0812-pixel/feat-four-platform-parity`（仅本地开发分支，零远端推送）
- **隐私与合规声明**: 本文档及全部核查过程**零 PII**（不含任何候选人真实姓名、手机号、邮箱、微信号、简历正文或会话 Cookie/Token）；**零付费动作 / 零写平台调用**；**零宿主机 Session 变更**；**未修改 `patches/dsh-desktop-recruiting-bridge.patch` 与 `recruiting-skills`**。所有在无登录态下无法直接观测的运行时行为均明确标注为**「未实网确认」/「未实网验证」**，绝不臆测。

---

## 1. 浏览器下载白名单域名审计（对比当前 `patches/dsh-desktop-recruiting-bridge.patch`）

### 1.1 当前补丁白名单基线（`patches/dsh-desktop-recruiting-bridge.patch` L64–107）

| 平台分区 | 当前允许 `https:` 域名后缀 | 当前允许 `blob:` 源域名后缀 | 备注 |
| :--- | :--- | :--- | :--- |
| `boss` (`persist:dsh-recruit-boss*`) | `zhipin.com`, `bosszhipin.com` | `zhipin.com` | 含 `m.zhipin.com`, `pdf.zhipin.com`, `img.bosszhipin.com` |
| `zhilian` (`persist:dsh-recruit-zhilian*`) | `zhaopin.com`, `zhaopin.cn`, `zhaopin.com.cn` | `zhaopin.com`, `zhaopin.cn` | 含 `rd6.zhaopin.com`, `storage-public.zhaopin.cn`, `c-res.zhaopin.cn` |
| `51job` (`persist:dsh-recruit-51job*`) | `51job.com`, `51jobcdn.com` | `51job.com` | 含 `ehirej.51job.com`, `cupid.51job.com`, `mall.51job.com`, `mallapi.51job.com` |
| `liepin` (`persist:dsh-recruit-liepin*`) | `liepin.com`, `lietou-static.com` | `liepin.com` | 已在 Item #242 核实 `tdoss.liepin.com` |

### 1.2 三平台真实下载与导出域名逐项核实

#### A. BOSS 直聘

- **代码与协议证据（`recruiting-skills/packages/boss`）**:
  - 聊天附件下载入口：`https://m.zhipin.com/wflow/zpgeek/download/preview4boss?encryptParam=<token>`（见 `protocol/scripts/boss/domain/attachment.mjs:58,62`）。
  - CLI 硬校验：`scripts/operations.mjs:434` 强制限定附件初始下载 URL 必须满足 `https:` 且 `hostname === 'zhipin.com' || hostname.endsWith('.zhipin.com')`。
  - 需注意：`protocol/scripts/boss/api/history.mjs:139` 下载请求采用 `redirect: "follow"`，因此若服务端对 `preview4boss` 返回 HTTP 302 跳转至外部对象存储，协议代码层未对中间跳主机单独白名单截断。
- **公开无鉴权前端 JS 证据**:
  - 入口：`https://www.zhipin.com/web/chat/index` → `https://static.zhipin.com/zhipin-boss/index/v11958/static/js/app.js`（SHA-256: `d6746ce8512e000e6e2012a83e926110507f622eeea9a6ba009455098bd66ec5`）→ 主业务包 `https://static.zhipin.com/zhipin-boss/index/v11958/static/js/240.js`（5.55 MB，SHA-256: `e6048740bab46463df9189aaf7a58213868d680f10fe1ac12387ad860e92d6d0`）。
  - 全量静态观测到的 BOSS 生产域：`www.zhipin.com`、`m.zhipin.com`、`pdf.zhipin.com`（海报 PDF 预览 `@16643`）、`res.zhipin.com`、`static.zhipin.com`、`img.bosszhipin.com`、`lie.zhipin.com`、`mianshi.zhipin.com`、`meet.zhipin.com`、`live.zhipin.com`、`nebula.zhipin.com`、`insight.zhipin.com`、`ceping.zhipin.com`、`sao.zhipin.com`、`z.zhipin.com`；以及猎头意向沟通报告 PDF 下载接口 `/wapi/hunter/h5/intention/boss/recommend/detail/pdf/download`（相对当前 `www.zhipin.com` 域，`@2361052`, `@2370353`）与 `/wflow/zpgeek/download/preview4geek`（`@3347251`）。
  - 在 `240.js` 全文中**未观测到**任何 `aliyuncs.com`、`myqcloud.com`、`qcloud.com`、`bcebos.com`、`ksyun.com` 等第三方云对象存储域名。
- **未实网确认项**:
  - **未实网确认**：浏览会话中点击聊天附件（`m.zhipin.com/wflow/zpgeek/download/preview4boss`）或猎头报告下载时，服务端是否会在运行时通过 302 重定向跳转至 `img.bosszhipin.com`（已在白名单）之外的第三方云存储域名（如 `*.aliyuncs.com` / `*.myqcloud.com`）。
- **白名单缺口结论**: 当前 `zhipin.com` + `bosszhipin.com`（`blob: zhipin.com`）已覆盖 100% 静态观测域；**当前无确凿缺失域**。

#### B. 智联招聘

- **代码与协议证据（`recruiting-skills/packages/zhilian`）**:
  - 业务 API 主域：`https://rd6.zhaopin.com/api/*`、`https://fe-api.zhaopin.com/*`、`https://passport.zhaopin.com/*`。
  - 聊天附件下载链路：`POST rd6.zhaopin.com/api/resume/getAttachResumeInfo` 返回签名 `data.url`，由 `scripts/api.mjs:144` `safeDownloadURL()` 严格校验每跳（`redirect: 'manual'` 最多 4 跳）必须满足 `https:` 且 `hostname` 属于 `zhaopin.com` 或 `zhaopin.cn`。单测样例为 `https://storage-public.zhaopin.cn/resume.pdf`（`tests/api.test.mjs:58`）。
  - 在线简历官方导出链路（上游源码快照 `references/upstream-source/scripts/zhilian/domain/online-resume-export.mjs.txt`）：`POST rd6.zhaopin.com/api/resume/createExportTask` → 轮询 `POST rd6.zhaopin.com/api/resume/saveLocal/getFile` → 下载 `data.fileUrl`。
- **公开无鉴权前端 HTML/JS 证据**:
  - 无 Cookie 访问 `https://rd6.zhaopin.com/` 会 302 跳转至 `https://passport.zhaopin.com/org/login?bkurl=https%3A%2F%2Frd6.zhaopin.com%2F`，其公开脚本域为 `rd5-public.zhaopin.cn` 与 `common-bucket.zhaopin.cn`（均落入 `zhaopin.cn`）。
  - `rd6.zhaopin.com` 登录后业务 SPA 主包无法无鉴权直拉。
- **未实网确认项**:
  - **未实网确认**：`resume/saveLocal/getFile` 返回的 `data.fileUrl` 在运行时真实主机名（是 `storage-public.zhaopin.cn` / `c-res.zhaopin.cn` 等自有 `*.zhaopin.cn` 域，还是 `*.zhaopincdn.com` 或第三方 OSS 如 `*.aliyuncs.com` / `*.myqcloud.com`）。
  - **未实网确认**：`resume/getAttachResumeInfo` 在所有历史文件存储分片上是否均落在 `*.zhaopin.cn` / `*.zhaopin.com`（尽管 `safeDownloadURL` 实测已覆盖主流附件）。
- **白名单缺口结论**: 当前 `zhaopin.com` + `zhaopin.cn` + `zhaopin.com.cn`（`blob: zhaopin.com, zhaopin.cn`）已覆盖 100% 静态观测域（含 `storage-public.zhaopin.cn`、`c-res.zhaopin.cn`、`common-bucket.zhaopin.cn`）。若后续实网在智联页面点「保存/导出」遇到 `*.zhaopincdn.com` 或特定智联 OSS 桶域名被拦，再按实测主机名精准补充。

#### C. 前程无忧（51job）

- **代码与协议证据（`recruiting-skills/packages/51job`）**:
  - 附件下载端点（`protocol/attachments.mjs:16-21`、`protocol/http.mjs:5-26`、`docs/protocols/51job-attachments.md`）：
    - `POST https://ehirej.51job.com/resumedtl/getattachmentresume`（JSON base64）
    - `POST https://ehirej.51job.com/resumeattach/file`（JSON base64）
    - `POST https://ehirej.51job.com/resumeattach/get_attachment_resume`（binary blob）
    - `GET https://cupid.51job.com/imchat/open/ehire/chat/resumeAttachContent`（binary blob）
    - `POST https://mallapi.51job.com/mall-portal/job/downloadAttachment`（binary blob）
  - 所有受控端点均强制 `redirect: 'error'` 且仅在 `mallapi.51job.com`、`ehirej.51job.com`、`cupid.51job.com`、`open.51job.com` 上执行。
- **公开无鉴权前端 JS 证据**:
  - `https://fecdn.51jobcdn.com/fe/static/mall-portal-front/static/js/index.41da7d3c.js`（2.17 MB，SHA-256: `85c77fe7f57f043b5b2bcc757eb1c4123ed40a5483d20e44dcb1c6c5ace92efc`）与 `https://fccdn.51jobcdn.com/ehire2021/micro/gaea/js/main-27773273-0deabd48.chunk.js`（520 KB，SHA-256: `e6d04b107f517c35f4fcca937bcc11c777b6aee1d47acf00e7627e6eb7b89d7c`）。
  - 全量静态观测到的 51job 域：`mall.51job.com`、`mallapi.51job.com`、`ehire.51job.com`、`ehirej.51job.com`、`ehirehr.51job.com`、`cupid.51job.com`、`open.51job.com`、`mehireapi.51job.com`、`fecdn.51jobcdn.com`、`fccdn.51jobcdn.com`、`img07.51jobcdn.com`、`js.51jobcdn.com`、`s2.51jobcdn.com`。
  - 网页端「保存到本地」（`EhSaveLocal`，`@1749600..@1756000`）：通过 axios 实例 `L`（`baseURL: "https://ehirej.51job.com"`，`module 25654`）以 `responseType: "blob"` 拉取 `GET /export/task/download?taskid=<id>`，随后前端调用 `URL.createObjectURL(new Blob([a], { type }))` 生成 **`blob:https://mall.51job.com/...`** 并触发 `<a download>` 下载。
  - 全量静态包中**未观测到**任何 `aliyuncs.com`、`myqcloud.com`、`qcloud.com`、`bcebos.com`、`ksyun.com` 外部 OSS 域。
- **未实网确认项**:
  - **未实网确认**：旧版 `ehire.51job.com` 独立导出页或其他非 `mall-portal-front` 子模块是否存在外部 OSS 302 跳转。
- **白名单缺口结论**: 当前 `51job.com` + `51jobcdn.com`（`blob: 51job.com`）已覆盖 100% 静态观测域及 `blob:` 下载路径；**当前无确凿缺失域**。

### 1.3 `browser-guests.ts` 安全白名单建议

1. **当前阶段保持 `patches/dsh-desktop-recruiting-bridge.patch` 原样不动**：三平台所有已静态核实的下载/导出域与 `blob:` 源域均已被现有白名单 100% 覆盖。
2. **严禁通配第三方公有云域**：即便后续 HR 实网触发某平台的外部 OSS 重定向（例如智联 `saveLocal/getFile` 或 BOSS `preview4boss` 302 跳转至云存储），**绝不可**将 `*.aliyuncs.com`、`*.myqcloud.com`、`*.qcloud.com`、`*.bcebos.com`、`*.ksyun.com` 加入 `httpsDomains`（否则任意攻击者自建桶均可绕过分区下载白名单）。应仅在实网观测到真实跳转主机后，将其以**精确主机名**（`exactHttpsHosts`，例如 `<verified-bucket>.oss-cn-<region>.aliyuncs.com`）加入对应分区，并维持 `isBlockedDownloadFilename` 可执行后缀拦截与重定向链逐跳校验。

---

## 2. 网页端「保存/导出在线简历」官方 API 与联系方式包含度审计

| 平台 | 是否存在官方网页端「导出/保存在线简历」接口 | 已观测端点 / 参数 / 格式 | 零点数/额度消耗核实 | 导出文件是否含已解锁联系方式 | 是否建议新增 `recruiting-skills` 旁路导出命令 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **BOSS 直聘** | **否（常规招聘场景无）**<br>（仅猎头付费「意向沟通报告」存在 `/wapi/hunter/h5/intention/boss/recommend/detail/pdf/download`，非普通在线简历导出） | 常规在线简历无公开 PDF/Word 导出按钮与接口（在线简历正文受 WASM 加密保护 `encryptGeekDetailInfo`）；HR 依赖 IM 交换本人附件（`preview4boss`）。 | 不适用（猎头报告为付费订单流程，**严禁调用**） | 不适用（**未实网验证**） | **不建议 / 不可行**。<br>保持「收附件后自动补采 `recruit-boss resume` JSON + 审阅台渲染」即可。 |
| **智联招聘** | **是**（上游源码快照已记录） | 1. `POST https://rd6.zhaopin.com/api/resume/createExportTask`（`pageCode: 4109`，`{ fileType: "PDF", exportItems: [{ jobNumber, resumeNumber, resumeLanguage }], enterScene }`）；<br>2. 轮询 `POST https://rd6.zhaopin.com/api/resume/saveLocal/getFile`（`{ fileId }`）→ 取 `data.fileUrl`；<br>3. `GET data.fileUrl` 下载 `%PDF-`。<br>（另存在 `resume/detail/getExportResumeQrCode`，用于手机扫码导出） | **未实网验证**（`api-catalog.json` 目前将 `resume-export-create` 标为 `effect: "write"`, `execution: "plan-only"`, `validation: "unverified"`；尚未实网验证是否 0 扣费或存在导出频控/日限额） | **未实网验证** | **暂缓（P2 待验证）**。<br>智联 `resume/detail` JSON 已完整包含结构化履历与已解锁 `user.phone`/`user.unlockedPhone`/`user.email`，且该导出接口尚未实网核验费用与 `fileUrl` 域名。待 Owner 批准单人实网核验确认 0 成本且主机安全后再评估是否加旁路 PDF 归档。 |
| **前程无忧 (51job)** | **是**（已从 `index.41da7d3c.js` 字节级核实 `EhSaveLocal`） | 1. 权限前置检查：`asset/queryAssetNew`（`assetType: 16` 检查 `isDeduction`，`@1605928`）；<br>2. `POST https://ehirej.51job.com/export/task/add`（`{ type: "ehire_resume", sychronize: 0, channel: "3", params: JSON.stringify({ exportType: "pdf" \| "word", exportResumeList, showTag: "1" \| "0" }) }`，`@1753900`）；<br>3. 轮询 `GET https://ehirej.51job.com/export/task/status?taskid=<id>` 至 `data[id] == 1`；<br>4. `GET https://ehirej.51job.com/export/task/download?taskid=<id>`（`responseType: "blob"`，支持 `pdf` / `word` / `zip` / `excel`）。 | **未实网验证**（前置强依赖 `assetType: 16` 的 `isDeduction` 与 VIP 权益弹窗，存在企业套餐权限/扣减风险！） | **未实网验证** | **暂不实现（红线风险高）**。<br>因强绑定 `assetType: 16` 权益核验且当前 `51job/protocol/http.mjs` 未放行 `/export/task/*`，在未实网确认 0 扣费前严禁自动调用；保持 `recruit-51job resume` JSON 补采即可。 |
| **猎聘 (Liepin)** | **是**（Item #242 已落地 `31deebb`） | `can-export` → `sphinx.generate-doc`（`strategyId: 10`, `pdf`/`word`）→ `tdoss.liepin.com` | 已核实零点数只读导出 | 本地落盘后记录非 PII `containsContactInfo` | **已实现**（仅猎聘继续在 `recruit_channel_download` 后执行 Part 3 旁路 PDF 导出）。 |

---

## 3. 四平台收附件后 `channelResume` 路由参数与联系方式提取字段矩阵

### 3.1 `cliRunner.channelResume(platform, ...)` 路由契约与 `recruit_channel_download` 路由拼装来源

| 平台 | `cliRunner.channelResume` 实际调用形态 | 必填路由参数 | 可选/增强参数 | `recruit_channel_download` 路由拼装优先级 | 缺失必填路由时的行为 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Liepin** | `cliRunner.channelResume('liepin', { candidateRef, jobId, requestId, execute: true, workspaceDir })`（**严禁传 `roundId`**，绕过筛选期未解锁 SQLite 缓存） | `candidateRef`, `jobId` | `requestId`（每次新鲜生成）, `execute: true` | `candidateRef`: `input.candidateRef` → `rawInp.candidateRef` → `profile.candidateRef` → `profile.contactMeta.candidateRef`<br>`jobId`: 非复合 `resolvedJobKey` → `originalResume.jobId` → `profile.contactMeta.jobId` → 非复合 `profile.latestJobKey` | 跳过补采，`skippedReason: 'missing_route_for_resume_refresh'` |
| **BOSS** | `cliRunner.channelResume('boss', { input: { candidate }, candidateRef: securityId, jobId: encryptJobId, workspaceDir })`（底层 `recruit-boss resume --input <file>`，要求 `{ candidate: { securityId, ... } }`，无 `--execute`） | `candidate.securityId` | `uid`, `geekId`, `encryptUid`, `encryptGeekId`, `expectId`, `encryptJobId`, `lid`, `suid`, `segs` | 按序合并：`rawInp.candidate` / `rawInp.conversation` / `rawInp` / `input.uid` / `input.candidateRef` / `profile.contactMeta.boss` / `profile.candidateRef` / `originalResume.resumeDetailVo` / `cliRunner.lookupBossResumeRouteHint(...)`（复查 `bossCandidateCache` 与 `bossConversationCache`） | 若最终仍无 `securityId` → 跳过补采，`skippedReason: 'missing_route_for_resume_refresh'` |
| **智联 (Zhilian)** | `cliRunner.channelResume('zhilian', { candidateRef: resumeNumber, jobId: jobNumber, input: { jobNumber, resumeNumber, resumeLanguage, resumeK?, resumeT?, context: 'im' }, workspaceDir })`（底层 `recruit-zhilian resume --input <file>`，严格白名单参数） | `jobNumber`, `resumeNumber`, `resumeLanguage`（缺省回退 `1`） | `resumeK`, `resumeT`, `context`（收附件后默认 `'im'`，命中 `pageCode: 4023` / `IM_SESSION_DETAIL`） | 按序合并：`rawInp` / `input.candidateRef` / 非复合 `resolvedJobKey` / `profile.contactMeta.zhilian` / `profile.resumeId` / `profile.candidateRef` / `originalResume.resumeDetailVo.request.body` / `cliRunner.lookupZhilianResumeRouteHint(...)`（复用 `zhilianSourcingCache`、`zhilianConversationCache` 与 `sourceEvidence` 证据文件 `request.body`） | 若缺少 `resumeNumber` 或 `jobNumber` → 跳过补采，`skippedReason: 'missing_route_for_resume_refresh'` |
| **51job** | `cliRunner.channelResume('51job', { candidateRef, jobId, requestId, execute: true, workspaceDir })`（**严禁传 `roundId`**，防止绑定旧/已关闭轮次或复用旧账本记录） | `candidateRef`, `jobId` | `requestId`（每次新鲜生成）, `execute: true` | `candidateRef`: `input.candidateRef` → `rawInp.candidateRef` → `profile.candidateRef` → `profile.contactMeta.candidateRef` → `originalResume.candidateRef`<br>`jobId`: 非复合 `resolvedJobKey` → `rawInp.jobId` → `originalResume.jobId` → `profile.contactMeta.jobId` → 非复合 `profile.latestJobKey` | 若缺少 `candidateRef` 或 `jobId` → 跳过补采，`skippedReason: 'missing_route_for_resume_refresh'` |

### 3.2 四平台在线简历已解锁联系方式 JSON 路径与提取器修复清单

所有联系方式提取均**100% 拒绝任何包含 `*` 的脱敏字符串**，手机号校验合法中国大陆手机/固话格式，邮箱校验合法邮箱格式，微信号过滤占位词（`未填写`/`未知`/`保密`/`暂无`/`无`/`none`/`null`/`n/a`）。

| 平台 | `resume` 命令返回结构与已解锁联系方式 JSON 路径 | 验证标志 / 状态位 | 本次 Task 1 核查发现的提取器缺口与 Task 2 修复 |
| :--- | :--- | :--- | :--- |
| **Liepin** | `detail.resumeDetailVo.baseInfo`:<br>- 手机：`realMobile`, `mobile`（仅 `mobileType === 3` 或非 `0/1/2` 且无 `*` 时放行）<br>- 邮箱：`email` | `mobileType` (`0`=锁定, `1`=云电话, `2`=应聘脱敏, `3`=已解锁直出), `verifyMobile`, `verifyEmail` | 既有逻辑已完备，保持 100% 不变。 |
| **BOSS** | `resume`（`detail.decrypted`，即 `geekDetailInfo` / `geekDetail`）:<br>- `geekBaseInfo.{ phone, mobile, tel, email, weixin, wechat, wx, wechatId, weixinId }`<br>- `geekDetail.{ phone, mobile, email, weixin, wechat }` / `contactInfo.{ ... }` / `contact.{ ... }`<br>- `geekSocialContactList[]`（社交账号数组，含微信/邮箱/电话条目）<br>- 顶层 `resume.{ phone, mobile, email, weixin, wechat }` | `baseSource.phoneVerified` / `contactInfo.phoneVerified`（若存在） | **修复 1**：原提取器在同时存在 `baseInfo` 与 `geekBaseInfo` 时会跳过 `geekBaseInfo`，且未解包 `geekDetail`、`contactInfo`/`contact` 对象与 `geekSocialContactList` 数组，亦未覆盖 `wx`/`wechatId`/`weixinId` 别名。Task 2 统一纳入 `extractUnlockedContactFieldsFromResumeDetail`。 |
| **智联 (Zhilian)** | `response.data.user`（及 `response.data.resume`）:<br>- 手机：`user.phone`, `user.mobile`, **`user.unlockedPhone`**（`resume-markdown.mjs.txt:131` 实证可为明文手机号字符串！）, `user.sensitivePhone`（仅当未脱敏时通过 `*` 过滤）<br>- 邮箱：`user.email`<br>- 微信：`user.wechat`, `user.weixin`, `user.wx` | `user.unlockedPhone`（既可能是布尔 `true`，也可能是明文手机号字符串，为有效手机号时同步置 `phoneVerified: true`） | **修复 2（关键 Bug）**：原代码仅将 `user.unlockedPhone` 传给 `parseOptionalBooleanFlag` 而未传给 `extractUnmaskedPhone`，导致仅返回 `user.unlockedPhone: "138..."` 的智联简历漏提手机号！Task 2 修复为同时兼容字符串手机号与布尔标志。 |
| **51job** | `detail`（`getmallresume` / `getresume` 返回的 `body.data`，存档在 `originalResume.resumeDetailVo` 中为 `innerData`）:<br>- `detail.baseInfo` / **`detail.baseinfo`**（小写 `i`，见 `51job/protocol/attachments.mjs:76`） / `detail.resume.baseinfo` / `detail.resume.baseInfo`<br>- `detail.contact` / `detail.contactInfo` / `baseinfo.contact`<br>- 字段：`mobile`, `mobilephone`, `phone`, `tel`, `email`, `wechat`, `weixin`, `wechatId` | `baseSource.phoneVerified` / `baseSource.emailVerified`（若存在） | **修复 3（关键 Bug）**：原 `extractRawContactPatch` 未解包 `innerData.detail` 且未兼容小写 `baseinfo` 与 `contact`/`contactInfo` 嵌套对象，导致 51job 存档与读期回填可能漏提联系字段。Task 2 统一由导出的 `extractUnlockedContactFieldsFromResumeDetail` 处理，并在 `extractGenericPlatformResume` 与 `getTalentPoolCandidate` 双向复用。 |

### 3.3 `needsUnlockedOnlineResumeRefresh(detail)` 四平台判定规则

- `!detail?.originalResume` → **`true`**（缺少在线简历，立即补采 1 次）。
- **`liepin`**：保持原精确规则——`mobileType === 3` 或 `(hasPhone && hasEmail)` → `false`（跳过），否则 `true`。
- **`boss` / `zhilian` / `51job`**：合并检查 `profile.unlockedContact`、`originalResume.structured.baseInfo` 与 `extractUnlockedContactFieldsFromResumeDetail(platform, originalResume.resumeDetailVo)`——若已有任意一项未脱敏联系方式（`hasPhone || hasEmail || hasWechat`）→ **`false`**（零额外网络请求）；否则 → **`true`**（说明在线简历抓于 IM 交换前未解锁状态，收附件后自动补采 1 次）。
