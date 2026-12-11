# Item #242 — 内嵌招聘平台受控下载放行、猎聘解锁在线简历及联系方式采集与官方导出文件旁路归档（Phase 1B 修订版 Gate 1/2 PRD & Tech Spec）

- **状态**: **Phase 1B 修订定稿（纳入 Owner 两项 Gate 1/2 决策，等待最终开工拍板）**
- **关联范围**: Option B 完整三合一方案
  - **Part 1 (P0)**：7 大内嵌平台受控 `will-download` 白名单放行 + 空白下载子页签/空弹窗自动清理
  - **Part 2 (P0)**：猎聘收附件自动补采解锁后在线简历及联系方式入审阅台 + 四平台联系方式统一提取与本地 HR Bot 明文可读
  - **Part 3 (P0，本次升级纳入)**：猎聘官方「保存」导出 Word/PDF 旁路归档（跨 `recruiting-skills` + `ciqtek-zhiyu-dsh` 双仓完整设计，物理隔离严守策略 2 红线）
- **基线提交**: `ciqtek-zhiyu-dsh` (`main @ 3e77fd21`), `recruiting-skills` (`HEAD @ be813a5`)
- **隐私与安全声明**: 本文档与全部核实过程**零 PII**（不含任何候选人真实姓名、手机号、邮箱、聊天正文、简历正文或会话 Cookie/Token），**零业务代码修改**，**零宿主机 Session 变更**，**零付费/写平台动作**。

---

## 0. Owner 已锁定决策（Locked Decisions）

| 决策项 | Owner 拍板结论 | 本文档落地位置 |
| :--- | :--- | :--- |
| **Part 3 纳入 P0** | 先把「猎聘官方保存导出 Word/PDF 旁路归档」一并纳入方案后再开工 | 第 1.2 节（字节级协议契约）、第 2 节（PRD）、第 3.3 节（双仓完整技术设计） |
| **Bot 明文联系方式策略（已锁定）** | **允许本地 HR 桌面会话的 Bot 读取明文联系方式；仍严格屏蔽外部钉钉会话与 `@xs` 销售提成 Bot** | `recruit_calibration_get` 对本地 HR 会话透出 `unlockedContact` + `onlineResumeExport`；`[DINGTALK_HM_SESSION]` 与 `@xs`（42/42 静态 + 运行时 `ctx.tools.guard`）继续 100% 硬拦截；`index.json` 与批量列表接口仍仅存/返布尔标记（详见第 3.2.2 节） |

---

## 1. 只读协议核实与实测证据表

### 1.1 Owner 三个核心问题的核实结论

| # | Owner 问题 | 核实状态 | 100% 实证结论 | 证据来源 |
| :--- | :--- | :--- | :--- | :--- |
| **Q1** | 猎聘在线简历页点**「保存」**调什么接口、支持哪些格式、是否零成本，为何卡空白页签？ | **已从官方公开 JS 字节级 100% 核实** | 1. 先调 `POST /api/com.liepin.zhuque.resexport.can-export`（权限校验）；<br>2. 弹窗支持 **Word (`"word"`) / PDF (`"pdf"`)**（枚举还定义 `"html"`，UI 仅开放 Word/PDF），**零点数消耗、纯只读导出**；<br>3. 点「确定」调 `POST /api/com.liepin.sphinx.generate-doc`（`strategyId: 10`）；<br>4. 成功后合成 `<a href="https://tdoss.liepin.com/o${data.objectId}&download=1" target="_blank">` 并 `.click()`；<br>5. **卡空白页签 & 截图 #3 标题根因**：`target="_blank"` 走 `browser-guests.ts` Case 1 → `MultiPageWebviewStack` 打开新子页签（初始 `about:blank#<lease>`），且 `fallbackTitleFromUrl()` 取 URL 路径末段（`parsed.pathname.split('/').filter(Boolean).pop()`），故 `https://tdoss.liepin.com/o/8QovBu...?...&download=1` 的子页签标题恰好显示为 **`tdoss.liepin.com/8QovBu...`**！随后 `will-download` 被原逻辑对非提成中台分区无条件 `event.preventDefault()` 拦截，文件未保存且空白子页签永久残留。 | `show-resume-detail.889fe925.js`<br>SHA-256: `c5ff9c99de84af7a0a5fd2ad12efde915a36c857268cd93ca29bbbc0ca542875`<br>`@669721`, `@965500..969500`<br>`MultiPageWebviewStack.tsx:102-106` |
| **Q2** | 猎聘在线简历页**右侧已解锁手机号**（`觉得TA还不错:` 下方）与**左侧邮箱**来自哪个接口？是否需额外接口？ | **已 100% 核实（无需额外接口）** | **全部直接来自 `POST /api/com.liepin.rresume.usere.pc.resume-view` 响应体 `data.resumeDetailVo.baseInfo`**，零额外请求：<br>- **左侧邮箱**: `baseInfo.email` + `baseInfo.verifyEmail`（前端过滤纯星号 `/^\**$/`）；<br>- **右侧手机号**: `baseInfo.mobile` + `baseInfo.realMobile` + `baseInfo.verifyMobile` + `baseInfo.mobileType`；<br>- **`mobileType` 完整状态机**（`@668542`, `@683500..689500`）：<br>  - `0` (`showDownloadBtn`)：未解锁（「获取电话」，点击调付费 `resume-score.download` — **严禁调用**）；<br>  - `1` (`showOpenCloudPhoneBtn`)：虚拟云电话（「查看电话」）；<br>  - `2` (`showApplyTipBtn`)：应聘未处理脱敏展示（`138****1234`）；<br>  - **`3` (`showPhoneCopyBtn`)**：**已解锁直出完整手机号**（按钮 `xpath-copy-phone-btn`，直接渲染并复制 `baseInfo.mobile`）。 | `show-resume-detail.889fe925.js`<br>`@521500..526200`<br>`@601200..603500`<br>`@668542`, `@683500..689500` |
| **Q3** | 猎聘「保存」从 `tdoss.liepin.com` 导出的 Word/PDF 文件本身是否包含联系方式？ | **公开 JS 发现矛盾提示；单人实网下载因本机 CLI Session `-1701` 按 Fail-Closed 熔断，Phase 2 自测首位补验** | 1. **前端 JS 文案存在两处提示**（`@968153..968570`）：条件提示称“应聘未处理的简历，保存的简历将无法展示人选完整手机号码”；底部常驻隐私声明称“保存的简历只可用作企业内部招聘使用，且不展示联系方式”。<br>2. **Fail-Closed 原因**：本机 `~/.local/share/recruiting-skills/sessions/` 下 3 份猎聘会话在只读 `get-current-info` 均返回业务码 **`-1701`**（登录态已被新登录替换）。遵循不触碰 `~/.dsh` / `.app` 与不改写 Session 文件红线，已熔断停止实网请求。<br>3. **工程对策**：Part 2 联系方式采集以 `resume-view` 结构化 `baseInfo` 为唯一权威源（不依赖导出文件是否含联系方式）；Part 3 旁路归档导出文件落盘后，本地文本提取会记录非 PII 布尔字段 `containsContactInfo: boolean`，Phase 2 刷新猎聘会话后第一时间单人实网验明并记录。 | `show-resume-detail.889fe925.js` `@968153..968570`<br>本机只读探测 `code: -1701` |

### 1.2 猎聘官方「保存」导出协议字节级契约（`show-resume-detail.889fe925.js`）

全部接口共用猎聘前端 `n(24202)` 导出方法 `zS(url, payload, options)` 与基址 `Fd = "https://api-lpt.liepin.com"`，与已验证的 `resume-view`、`favorite-remove-resume`、`get-resume-attachment` 完全同源，均走 `LiepinClient._post()` 标准协议栈（`POST` + `application/x-www-form-urlencoded` + `origin: https://lpt.liepin.com` + `referer: https://lpt.liepin.com/resume/showresumedetail?resIdEncode=...` + `x-fscp-std-info: {"client_id":"40156"}` + `x-xsrf-token` + Cookie）。

#### Step 1：只读导出权限检查（`@968815`）
- **Endpoint**: `POST https://api-lpt.liepin.com/api/com.liepin.zhuque.resexport.can-export`
- **Content-Type**: `application/x-www-form-urlencoded`
- **请求体**: `resIdEncode=<string>`
- **响应契约**:
  - 允许导出：`{ "flag": 1, "data": ... }`
  - 不支持/拒绝：`flag !== 1`（前端弹窗提示“您当前的版本不支持使用该功能。开启更多功能请联系猎聘客户经理400-0602-378”）→ 协议层映射为确定错误码 `LIEPIN_ONLINE_EXPORT_UNAVAILABLE`（归类非致命，不触发账号风控 Hold）。

#### Step 2：生成官方导出文档（`@965740`, `@967010`, `@967319`）
- **Endpoint**: `POST https://api-lpt.liepin.com/api/com.liepin.sphinx.generate-doc`
- **Content-Type**: `application/x-www-form-urlencoded`
- **格式枚举（`g`）**: `WORD = "word"` | `PDF = "pdf"` | `HTML = "html"`（UI 仅开放 `"word"` 与 `"pdf"`）
- **请求体（Form 字段）**:
  - `strategyId`: `"10"`（整数 `10`）
  - `params`: JSON 字符串：
    ```json
    {
      "encryResId": "<resIdEncode>",
      "applyId": "",
      "resumeFmt": "pdf" | "word",
      "dqCode": "",
      "jobtitleCode": "",
      "sss": "",
      "sScene": "",
      "ejobId": "<ejobId or empty string>",
      "sphinxScene": "1"
    }
    ```
  - **字段必填性分析**（核自 `@669721`、`@766599`、`@965800..966200`）：
    - 必填：`encryResId`（即 `resIdEncode`）、`resumeFmt`（`"pdf"` | `"word"`）、`sphinxScene`（固定 `"1"`）；
    - 可选默认空串 `""`：`applyId`、`dqCode`、`jobtitleCode`、`sss`、`sScene`、`ejobId`（若本地路由/详情已持有 `ejobId` 或 `applyId` 则透传，否则空串 `""`）。
- **响应契约**:
  - 成功：`{ "flag": 1, "data": { "objectId": "<string>" } }`
  - 失败：`flag !== 1`（按 `businessError` 统一识别 `-1401`/`-1701`/风控/限流/业务拒绝）。

#### Step 3：`tdoss.liepin.com` 文件下载（`@967319`）
- **前端原始拼接**: `"https://tdoss.liepin.com/o".concat(e.data.objectId, "&download=1")`
- **URL 形态实证**:
  - 因前端直接拼接 `"&download=1"`（而非 `"?download=1"`），证明 `data.objectId` 通常以 `"/"` 开头且已含 `"?"` 签名参数（例如 `/8QovBu...?...`），拼出 `https://tdoss.liepin.com/o/8QovBu...?...&download=1`；
  - 这也 100% 解释了 Owner 截图 #3 子页签标题 `tdoss.liepin.com/8QovBu...`（由 `MultiPageWebviewStack.tsx:105` `fallbackTitleFromUrl` 提取末段路径名生成）；
  - **健壮性防御规范**：协议层拼接时兼容三类返回值：
    1. `objectId` 已是 `https://tdoss.liepin.com/...` 完整 URL → 直接解析并校验；
    2. `objectId` 以 `/o/` 开头 → `https://tdoss.liepin.com${objectId}`（避免双 `/o/o/`）；
    3. `objectId` 以 `/` 开头或短码 → `https://tdoss.liepin.com/o${objectId.startsWith('/') ? objectId : '/' + objectId}`；
    4. 若 URL 尚未包含 `download=1`，按是否已有 `?` 附加 `&download=1` 或 `?download=1`；
    5. 严格主机白名单校验：`url.protocol === 'https:' && url.hostname === 'tdoss.liepin.com' && !url.port && !url.username && !url.password && (url.pathname.startsWith('/o/') || /^\/[A-Za-z0-9._-]+$/.test(url.pathname))`；重定向采用 `redirect: 'manual'` 最多允许 2 跳且每一跳均须命中 `https://tdoss.liepin.com`，否则立即阻断（`LIEPIN_DOWNLOAD_HOST_DENIED`）。
- **下载体硬校验**：
  - 大小上限 `<= 30 MB`（复用 `openAttachment` 流式硬上限）；
  - 拒绝 `text/html` / `application/json` 或以 `<!doctype` / `<html` / `{` 开头的错误页；
  - Magic bytes 强校验：`pdf` 必须命中 `%PDF-`；`word` 必须命中 OOXML `PK\x03\x04`（`.docx`）或 OLE2 `\xD0\xCF\x11\xE0\xA1\xB1\x1A\xE1`（`.doc`），若未来猎聘返回 RTF/MHTML 需显式报错而不静默存脏文件。

> 注：前端点击保存后回调 `(0,e6.iM)({ resIdEncode, behaviorType: 110 })`（`/api/com.liepin.rresume.operatorrecord.resume-behavior-record-callback`）仅为可选操作埋点，非导出依赖，协议层不额外调用。

### 1.3 本机离线留痕库（Talent Pool）现状与跨平台域名审计（零 PII）

- **留痕库实证（209 人）**：
  - 猎聘 55 人：30 份历史 `original-resume.json` 全部为筛选期未解锁快照（`mobileType === 0`，真实手机/邮箱均为 `0/30`）；今日（2026-12-11 18:31）新下载的 **2 份猎聘 PDF 附件**（300 KB / 332 KB）全部 `hasOriginalResume: false`，证实 `recruit_channel_download` 从未自动补采在线简历。
  - 智联 148 人（138 份在线简历）：抽样 30 份中 **25/30 已含 `response.data.user.phone`、5/30 已含 `response.data.user.email`**，当前提取器未提取，开启读取期零网回填即可立刻盘活。
- **7 大内嵌平台真实下载域名核实**：
  - 猎聘：`*.liepin.com`（含 `tdoss.liepin.com`、`lpt.liepin.com`）、`*.lietou-static.com`
  - BOSS：`*.zhipin.com`（含 `m.zhipin.com`）、`*.bosszhipin.com`
  - 智联：`*.zhaopin.com`、`*.zhaopin.cn`、`*.zhaopin.com.cn`（核自 `zhilian/scripts/api.mjs:140`）
  - 51job：`*.51job.com`（含 `ehirej.51job.com`、`cupid.51job.com`）、`*.51jobcdn.com`（核自 `51job/protocol/attachments.mjs:16-21`）
  - 北森：`*.italent.cn`、`*.beisen.com`、`*.beisencdn.com`
  - 知遇：`zhiyu.ciqtek.com`
  - 销售提成：`commission.ciqtek.com`（既有规则 100% 不变）
- **`recruiting-skills` 关键机制核实**：
  - `liepin/cli/envelope.mjs:35-57` `SECRET_KEYS` 仅脱敏凭据字段，**不脱敏 `mobile`/`realMobile`/`email`**；
  - `liepin/scripts/store.mjs:116` `findConfirmedResumeInRound` 当未传 `roundId` 时直接返回 `null`，故补采省略 `roundId` 即可绕过筛选期未解锁旧缓存；
  - `liepin/cli/run.mjs:464,496` 中 `--out` 为 JSON 统一回执输出文件，**二进制导出文件不得复用 `--out`**，应效仿 `download` 写入工作区私有目录并在回执 JSON 返回 `file` 路径（或可选独立 `--file-out`）。

### 1.4 宿主机 Session 文件零变更证明（SHA-256）

| Session 文件 | SHA-256（核实前后 100% 一致） | 状态 |
| :--- | :--- | :--- |
| `~/.local/state/boss-operations/session.json` | `86cf192760de57af5ac3044aec07fe6c65aef7243deee9de1457c46c724ea018` | 未变更 |
| `~/.local/state/zhilian-operations/session.json` | `051adf2d95874aa219448f161c9c1b9de1d43dca7a9edfc686b7c766327874ca` | 未变更 |
| `~/.local/share/recruiting-skills/sessions/liepin.json` | `85e8a2bf207242c3fd84a9869ac0606ef0ca9fdff7582e67a1a0068ffc78f86a` | 未变更 |
| `~/.local/share/recruiting-skills/sessions/9f899af7.../liepin.json` | `4062d1d0bd02c462367268495f30e4446f61dfb8b2d7ff7d0f48213e6a2fa943` | 未变更 |

---

## 2. Stage 1 — PRD（产品需求文档）

### 2.1 P0 全量范围（三大部件一次立项落地）

| 模块 | 优先级 | 核心能力 |
| :--- | :---: | :--- |
| **Part 1 — 内嵌全平台受控下载放行 + 自动关空白下载页签** | **P0** | 1. 按分区白名单放行全部 7 大内嵌分区（含 4 平台多账号槽位 `persist:dsh-recruit-{platform}-{slot}`），保持 `persist:dsh-commission` 100% 不变；<br>2. 正确放行 `about:blank#<lease>` 空白落地子页签触发的白名单下载（校验整条重定向链 + 拦截全部可执行后缀 + 锁态拒绝 + 原生保存框默认 `~/Downloads`）；<br>3. 下载开始时焦点秒回原页、隐藏占位子页签，下载 `completed`/`cancelled`/`interrupted` 后静默关闭空白子页签或空子弹窗；已提交真实网页的普通子页签绝不误关。 |
| **Part 2 — 解锁后在线简历 & 联系方式自动采集、展示与本地 HR Bot 可读** | **P0** | 1. 扩展 `OriginalResumeBaseInfo` 与 `TalentPoolCandidateProfile`，提取并 `0600` 持久化未脱敏 `phone` / `email` / `wechat` 及验证元数据（自动过滤含 `*` 脱敏串），覆盖猎聘/智联/BOSS/51job 四平台并对已有本地智联/猎聘留痕零网自动回填；<br>2. `recruit_channel_download` 归档猎聘附件成功后，若缺在线简历或仅存未解锁旧快照，自动 best-effort 补采 1 次解锁后 `resume-view`（不传 `roundId` 绕过旧缓存，失败绝不阻塞附件归档与自动推知遇）；<br>3. 审阅台在「原件 PDF/Word」「在线简历」「纯文本」全视角统一展示紧凑「手机 / 邮箱」一键复制胶囊；<br>4. **本地 HR 桌面会话**调用 `recruit_calibration_get` 可直接读取 `unlockedContact` 明文联系方式；外部 `[DINGTALK_HM_SESSION]` 与 `@xs`（42/42）继续 100% 硬阻断；`index.json` 与批量列表接口仅存/返布尔标记。 |
| **Part 3 — 猎聘官方「保存」导出 Word/PDF 旁路归档** | **P0** | 1. 在 `recruiting-skills/packages/liepin` 新增纯只读、零点数 `export-online-resume` 协议与 CLI 命令（`can-export` → `sphinx.generate-doc` → `tdoss.liepin.com` 流式下载 + magic bytes 强校验），并确定性打包进 `packages/dsh-plugin-recruiting/vendor/recruiting-skills`；<br>2. 在 `TalentPoolStore` 新增物理隔离字段 `profile.onlineResumeExport` 与独立存储目录 `candidates/<dir>/online-export/`（`0600`），与 `profile.attachment`（候选人本人原件）**100% 物理隔离**；<br>3. 猎聘收附件并完成解锁在线简历归档后，自动 best-effort 触发 1 次官方导出旁路归档（按 `sourceResumeSha256` 去重，失败绝不影响主流程）；<br>4. 审阅台「在线简历」tab 工具栏提供单按钮「下载在线简历 (PDF/Word)」或「导出在线简历」（支持按需调用 `POST /api/recruiting/talent-pool/:uid/export-online-resume` + `GET .../online-export`），「下载原件」严格保留在「原件 PDF/Word」tab；<br>5. `recruit_calibration_get`（本地 HR 会话）透出 `onlineResumeExport` 元数据；**不新增 Bot 工具（`@xs` 42/42 零变动）**。 |
| **Out-of-Scope** | — | 1. 严禁调用任何付费解锁电话接口（`resume-score.download`）或云电话接口；<br>2. 严禁将 `onlineResumeExport` 或在线简历当作本人附件原件推送知遇（**策略 2 红线不可动摇**）；<br>3. 严禁放开非白名单临时分区或第三方域下载；<br>4. 不改动 `services/relay-gateway/` 及 `apps/mobile/` Flutter UI（移动端仅后端保持审计日志零 PII）。 |

### 2.2 核心安全与隐私红线

1. **策略 2 物理隔离红线**：`ZhiyuPushService`、`AutoZhiyuPushService` 与 `hasVerifiedOriginalAttachment()` 仅认 `profile.attachment.kind === 'original_attachment' && profile.attachment.verified === true`（位于 `candidates/<dir>/attachments/`）；`profile.onlineResumeExport`（`kind: 'platform_online_export'`，位于 `candidates/<dir>/online-export/`）**永不参与知遇推送资格判定、永不作为推送文件上传**。
2. **PII 最小暴露面与零泄露**：
   - `profile.json`、`original-resume.json`、`online-export/*` 全量 `0600` 权限、目录 `0700`；
   - `index.json` 与批量列表接口（`GET /api/recruiting/talent-pool`、`recruit_calibration_list`）**严禁**包含明文手机号/邮箱，仅提供 `hasUnlockedPhone`、`hasUnlockedEmail`、`hasOnlineResumeExport` 布尔标记；
   - 严禁向 `stdout`/`stderr`、`IncidentReporter`、`RecruitingMobileBridge` 审计日志或遥测上报写入明文手机号/邮箱；
   - `[DINGTALK_HM_SESSION]` 与 `@xs` 销售提成 Bot 100% 禁止调用 `recruit_calibration_list` / `recruit_calibration_get`。
3. **零付费与风控守卫**：Part 2 补采与 Part 3 导出全部复用 `recruit-liepin` 账户互斥锁（`AccountOperations.withLock`）与请求节流门禁（`transportGate`），单人单次、失败即停不重试、绝不触碰付费解锁接口。

### 2.3 可量化验收标准（Acceptance Criteria）

- **AC-1（7 分区受控下载）**：7 大分区 + 4 平台多账号槽位白名单域名与 `blob:` 下载全部正常弹保存框；跨平台域、第三方域、重定向跳出白名单、带凭据 URL、可执行后缀、临时分区、AI 锁态分区 **100% 拦截**；`persist:dsh-commission` 零回归。
- **AC-2（空白下载页签自动关闭）**：猎聘点「保存」新开 `about:blank#<lease>` 加载 `tdoss.liepin.com/o...&download=1` 不被误拒，触发下载瞬间焦点返回原页，下载完成/取消后空白子页签自动关闭；已加载真实网页的子页签不误关。
- **AC-3（猎聘收附件双补采）**：`recruit_channel_download` 归档猎聘附件成功后自动补采解锁后 `resume-view` + 旁路导出官方 PDF/Word（已存在同 `sourceResumeSha256` 则跳过）；任意一步失败均不破坏附件归档与自动推知遇。
- **AC-4（四平台联系方式提取 + 本地 HR Bot 明文可读）**：猎聘 `mobileType === 3` 手机与 `email`、智联 `user.phone`/`user.email`（含本地 138 份存量零网回填）准确提取，含 `*` 脱敏串 100% 过滤；本地 HR 会话 `recruit_calibration_get` 可读 `unlockedContact` 明文与 `onlineResumeExport` 元数据；`[DINGTALK_HM_SESSION]` 与 `@xs` 42/42 100% 拦截；`index.json` 零明文 PII。
- **AC-5（策略 2 负面隔离回归 + 审阅台极简 UI）**：仅有 `onlineResumeExport` 而无 `attachment.verified === true` 的候选人，审阅台「推知遇」按钮仍强制锁定、`ZhiyuPushService` 与 `AutoZhiyuPushService` 100% 拒绝推送；审阅台双视角展示联系方式一键复制，且「在线简历」tab 独立展示「下载在线简历 / 导出在线简历」单按钮，与「原件 PDF/Word」tab 的「下载原件」视觉清晰分离。

---

## 3. Stage 2 — 跨仓详细技术设计（Tech Spec）

### 3.1 Part 1 — 内嵌全平台受控下载放行 + 自动关空白下载页签

#### 改动文件（`ciqtek-zhiyu-dsh`）
1. `patches/dsh-desktop-recruiting-bridge.patch`（涵盖 `apps/desktop/src/browser-guests.ts`, `ipc.ts`, `preload-browser.ts`, `packages/client/ui-sidebar-browser/src/types.ts`, `apps/desktop/tests/browser-guests.spec.ts`）
2. `packages/dsh-plugin-recruiting/src/client/types.ts`
3. `packages/dsh-plugin-recruiting/src/client/components/MultiPageWebviewStack.tsx`

#### 3.1.1 每分区 `will-download` 白名单矩阵（`browser-guests.ts`）

保留现有 `isCommissionDownloadAllowed(pageUrl, itemUrl)` 导出与行为 100% 不变，新增 `isPartitionDownloadAllowed(partition, pageUrl, itemUrl, urlChain?)` 与 `isBlockedDownloadFilename(filename, itemUrl)`：

| 分区 (`partition`) | 允许 `https:` 域名后缀（`host === d \|\| host.endsWith('.' + d)`） | 允许 `blob:` 源域名后缀 | 原生保存框标题 |
| :--- | :--- | :--- | :--- |
| `persist:dsh-commission` | `commission.ciqtek.com`（精确 origin，不变） | `commission.ciqtek.com` | `保存销售提成中台导出文件` |
| `persist:dsh-recruit-liepin` 及 `-<slot>` | `liepin.com`（含 `tdoss.liepin.com`、`lpt.liepin.com`）, `lietou-static.com` | `liepin.com` | `保存猎聘导出文件` |
| `persist:dsh-recruit-boss` 及 `-<slot>` | `zhipin.com`（含 `m.zhipin.com`）, `bosszhipin.com` | `zhipin.com` | `保存 BOSS 直聘导出文件` |
| `persist:dsh-recruit-zhilian` 及 `-<slot>` | `zhaopin.com`, `zhaopin.cn`, `zhaopin.com.cn` | `zhaopin.com`, `zhaopin.cn` | `保存智联招聘导出文件` |
| `persist:dsh-recruit-51job` 及 `-<slot>` | `51job.com`（含 `ehirej.51job.com`、`cupid.51job.com`）, `51jobcdn.com` | `51job.com` | `保存前程无忧导出文件` |
| `persist:dsh-recruit-beisen` | `italent.cn`, `beisen.com`, `beisencdn.com` | `italent.cn`, `beisen.com` | `保存北森导出文件` |
| `persist:dsh-recruit-zhiyu` | `zhiyu.ciqtek.com`（精确 hostname） | `zhiyu.ciqtek.com` | `保存知遇导出文件` |
| 其他所有分区 | **全部拒绝** | **全部拒绝** | — |

**硬守卫规则**：
1. **锁态阻断**：`this.lockedPartitions.has(partition)` → `event.preventDefault()`。
2. **空白下载落地页特判**：定义 `isBlankDownloadGuestUrl(url)` 匹配 `""` 或 `/^about:blank(?:#.*)?$/i`（覆盖 `about:blank#<lease>`）。若 `pageUrl` 非空白，则 `pageUrl` 须命中本分区 `https:` 白名单；若 `pageUrl` 为空白，则放行 `pageUrl` 检查但严格校验 `itemUrl` 及 `item.getURLChain?.()` 每一跳均命中本分区 `https:`/`blob:https:` 白名单，且禁止 `username`/`password`、禁止 `this.isApplicationHost(url)`。
3. **危险可执行后缀硬拦截**：对 `item.getFilename()` 及 `itemUrl` 路径末段检查（大小写不敏感）：`.app`, `.dmg`, `.pkg`, `.mpkg`, `.command`, `.sh`, `.zsh`, `.bash`, `.exe`, `.msi`, `.bat`, `.cmd`, `.com`, `.scr`, `.ps1`, `.vbs`, `.js`, `.mjs`, `.cjs`, `.jar`, `.workflow`, `.scpt`, `.applescript`, `.mobileconfig`, `.plist` → 命中即 `event.preventDefault()`。
4. **文件名清洗与原生保存框**：清洗路径分隔符、控制字符、前导点，长度上限 180；`defaultPath = join(app.getPath('downloads'), safeName)`，`item.setSaveDialogOptions({ title, defaultPath, buttonLabel: '保存' })`。

#### 3.1.2 两阶段空白下载页签 / 空子弹窗自动清理

- **主进程新增只读事件 IPC**：
  - `DESKTOP_IPC.browserDownloadStarted = 'dsh-desktop:browser-download-started'` → `{ lease, url, filename, isBlankGuest }`
  - `DESKTOP_IPC.browserDownloadDone = 'dsh-desktop:browser-download-done'` → `{ lease, state: 'completed' | 'cancelled' | 'interrupted', isBlankGuest }`
- **分支 A（`MultiPageWebviewStack` 子 `<webview>`）**：
  - `TabRuntime` 记录 `hasCommittedRealDocument: boolean`（仅在 `did-navigate`/`did-finish-load` 提交非 `about:` 文档后置 `true`）及 `openedFromTabId?: string`。
  - 收到 `browserDownloadStarted` 且 `!tab.isPrimary && isBlankGuest && !hasCommittedRealDocument`：置 `pendingDownloadClose: true`，**立即将焦点切回 `openedFromTabId`（默认 `'primary'`）并在子页签栏隐藏该占位项**（不立刻销毁 `<webview>`，避免与 macOS Save Dialog 竞态）；
  - 收到 `browserDownloadDone` 且 `pendingDownloadClose === true`：调用 `handleCloseSubTab(tab.id)` 卸载 `<webview>` 并 `release(subLease)`（附 10 分钟安全兜底清理，若期间意外加载真实页面则取消关闭）。
- **分支 B（空原生子 `BrowserWindow`）**：
  - 在 `did-create-window` 跟踪 `childCommittedRealDoc` 标记；若 `will-download` 命中空白子窗口，先 `popup.hide()` 消除白窗闪烁，待 `item.once('done', ...)` 后调用 `this.closePopupWindow(popup)`。
- **向后兼容**：`MultiPageWebviewStack` 以可选链 `browserBridge?.onDownloadStarted?.(...)` 订阅，旧版 `.app` 零报错。

---

### 3.2 Part 2 — 解锁后在线简历及联系方式采集、展示与本地 HR Bot 可读

#### 改动文件（`ciqtek-zhiyu-dsh`）
1. `packages/dsh-plugin-recruiting/src/shared/types.ts`
2. `packages/dsh-plugin-recruiting/src/host/services/talent-pool-store.ts`
3. `packages/dsh-plugin-recruiting/src/host/tools.ts`
4. `packages/dsh-plugin-recruiting/src/host/dsh-plugin.ts`（`CALIBRATION_GET_OUTPUT_SCHEMA` 核对）
5. `packages/dsh-plugin-recruiting/src/client/components/ReviewWorkbench.tsx`

#### 3.2.1 联系方式数据模型与跨平台提取

```ts
export interface CandidateUnlockedContact {
  phone?: string | null          // 仅存未脱敏真实手机号（严格过滤含 `*` 脱敏串）
  email?: string | null          // 仅存未脱敏真实邮箱
  wechat?: string | null         // BOSS/智联等交换后的微信号（若有）
  phoneVerified?: boolean | null // 猎聘 baseInfo.verifyMobile
  emailVerified?: boolean | null // 猎聘 baseInfo.verifyEmail
  mobileType?: number | null     // 猎聘 mobileType (0=锁定, 1=云电话, 2=应聘未处理脱敏, 3=已解锁直出)
  source: 'platform_online_resume'
  capturedAt: string
}
```

- **过滤规则**：
  - `extractUnmaskedPhone(...raws)`：去除空白与 `-`，拒绝任何含 `*` 的字符串，验证合法手机/固话格式（如 `^(\+?86)?1[3-9]\d{9}$` 或合法区号固话）；
  - `extractUnmaskedEmail(...raws)`：拒绝任何含 `*` 的字符串，验证 `^[^\s@*]+@[^\s@*]+\.[^\s@*]+$`；
  - 猎聘提取源：`baseInfo.mobile`（仅当 `mobileType === 3` 或非脱敏）与 `baseInfo.realMobile`、`baseInfo.email`、`baseInfo.verifyMobile`、`baseInfo.verifyEmail`、`baseInfo.mobileType`；
  - 智联提取源：`response.data.user.phone`、`response.data.user.email`、`response.data.user.unlockedPhone`；
  - BOSS / 51job 提取源：`baseSource`/`detailObj` 的 `phone` / `mobile` / `mobilephone` / `email` / `weixin` / `wechat`。
- **存量零网回填**：在 `getTalentPoolCandidate()` 读取历史 `original-resume.json` 时，若 `structured.baseInfo` 缺失联系方式但原始 `resumeDetailVo` 中已有真实未脱敏 phone/email（例如本地 138 份智联存量），读取期自动派生返回，零网络请求。

#### 3.2.2 权限分层与 PII 最小暴露面（已按 Owner 决策锁定）

| 通道 / 存储 | 联系方式数据粒度 | 权限边界 |
| :--- | :--- | :--- |
| `profile.json` / `original-resume.json` | 完整 `unlockedContact` + `baseInfo`（明文） | 本地私有文件 `0600`，目录 `0700` |
| `index.json`、`GET /api/recruiting/talent-pool`、`recruit_calibration_list` | **仅布尔标记**：`hasUnlockedPhone`、`hasUnlockedEmail`、`hasOnlineResumeExport` | 严禁批量列表接口携带全库明文 PII |
| `GET /api/recruiting/talent-pool/:uid` | 单人 `profile.unlockedContact` + `originalResume.structured.baseInfo` + `profile.onlineResumeExport` | 仅本地受认证 DSH 桌面审阅台单人详情 |
| **`recruit_calibration_get`（本地 HR 桌面会话）** | **完整明文 `unlockedContact` 对象** + `onlineResumeExport` 元数据（`archived`, `format`, `filename`, `localPath`, `sha256`, `archivedAt`, `containsContactInfo`） | **已锁定**：`!isExternalDingTalkSession && !isSalesCommissionBot` 放行；不新增工具，维持 `CALIBRATION_GET_OUTPUT_SCHEMA`（`candidate` / `items` 为 `json` 类型）严格合规 |
| **`[DINGTALK_HM_SESSION]`（外部钉钉会话） & `@xs`（销售提成 Bot）** | **100% 拒绝访问** | 静态 `tools.deny`（42/42）+ 运行时 `ctx.tools.guard` 双层硬阻断 |
| `stdout`/`stderr`、`IncidentReporter`、`RecruitingMobileBridge` 审计日志 | **零明文 PII** | 严格只记录布尔值、SHA-256 前缀、字节数与错误码 |

#### 3.2.3 猎聘收附件后自动补采解锁在线简历（`tools.ts` `recruit_channel_download`）

1. 先完成 `effectivePool.archiveVerifiedOriginalAttachment(...)` 落盘，确保原件归档主流程 100% 独立安全；
2. 仅对 `platform === 'liepin' && input.execute !== false` 检查 `effectivePool.getTalentPoolCandidate(archivedRes.uid, 'liepin')`：
   - 若已有 `originalResume` 且 `(mobileType === 3 || (unmaskedPhone && unmaskedEmail))` → 跳过联网补采（`skippedReason: 'already_hydrated_with_contact'`）；
   - 若缺失 `candidateRef` 或 `jobId` → 跳过（`skippedReason: 'missing_route_for_resume_refresh'`）；
   - 否则在隔离 `try/catch` 中调用 1 次 `cliRunner.channelResume('liepin', { candidateRef, jobId, requestId: 'post-dl-resume-...', execute: true, workspaceDir })`（**不传 `roundId`**，绕过 `store.mjs` 同轮旧快照复用）；
   - 成功后调用 `effectivePool.archiveOriginalResumeFromPayload(...)` 落盘，并刷新 `captureBatchStore` 的 `hasArchivedOriginalResume: true`；
   - 随后进入 Part 3 旁路导出判断（见第 3.3.2 节）。

---

### 3.3 Part 3 (P0) — 猎聘官方「保存」导出 Word/PDF 旁路归档（跨双仓完整设计）

#### 3.3.1 仓库 A：`recruiting-skills/packages/liepin`（最小增量、严格只读）

##### 改动文件清单
1. `packages/liepin/protocol/index.mjs`
2. `packages/liepin/scripts/runtime.mjs`
3. `packages/liepin/cli/spec.mjs`
4. `packages/liepin/cli/run.mjs`
5. `packages/liepin/scripts/cli.mjs`
6. `packages/recruiting-core/cli.mjs`（仅在 `valueFlags`/`fieldNames` 追加 `format`、`resume-id`，以及分发 `export-online-resume`）
7. 新增单元测试：`packages/liepin/protocol/online-export.test.mjs`、`packages/liepin/tests/export-online-resume-cli.test.mjs`

##### 协议层设计（`packages/liepin/protocol/index.mjs`）
1. `ENDPOINTS` 追加：
   - `canExportOnlineResume: '/api/com.liepin.zhuque.resexport.can-export'`
   - `exportOnlineResume: '/api/com.liepin.sphinx.generate-doc'`
2. `requestNames` 映射独立符号名（timing 日志零 PII）：
   - `canExportOnlineResume`、`exportOnlineResume`、`exportOnlineResumeDownload`
3. 新增辅助校验函数 `resolveLiepinTdossExportUrl(objectId)`：
   - 校验 `objectId` 非空、无控制字符；
   - 按第 1.2 节规则拼出规范 `https://tdoss.liepin.com/...` 下载 URL 并保证带 `download=1`；
   - 严格校验 `protocol === 'https:' && hostname === 'tdoss.liepin.com' && !port && !username && !password`；不合法立即抛 `LIEPIN_DOWNLOAD_HOST_DENIED`。
4. 新增方法 `LiepinClient.exportOnlineResume({ resumeId, candidate, jobId, applyId = '', format = 'pdf', maxBytes = 30 * 1024 * 1024 } = {}, beforeDownload)`:
   - 校验 `format` 严格为 `'pdf' | 'word'`（否则 `LIEPIN_INPUT_REQUIRED`）；
   - 通过现有 `this._resolveResumeId({ resumeId, candidate, jobId })` 解析权威 `resIdEncode`（必要时自动调 `get-resume-id`）；
   - **Step 1**: 调用 `this._post(ENDPOINTS.canExportOnlineResume, { resIdEncode }, { sourceUrl, allowBusinessResult: true })`：
     - 若 `flag !== 1`（排除登录失效/风控已由 `businessError` 抛出），抛出 `LiepinProtocolError('LIEPIN_ONLINE_EXPORT_UNAVAILABLE', '当前猎聘账号版本不支持导出在线简历')`；
   - **Step 2**: 调用 `this._post(ENDPOINTS.exportOnlineResume, { strategyId: 10, params: JSON.stringify({ encryResId: resIdEncode, applyId: clean(applyId), resumeFmt: format, dqCode: '', jobtitleCode: '', sss: '', sScene: '', ejobId: clean(jobId), sphinxScene: '1' }) }, { sourceUrl })`；
     - 校验 `typeof data?.objectId === 'string' && data.objectId.trim()`，否则抛 `LIEPIN_PROTOCOL_UNVERIFIED`；
   - **Step 3**: 通过 `this.transportGate(..., 'exportOnlineResumeDownload')` 流式下载 `tdoss.liepin.com`（复用 `openAttachment`，`redirect: 'manual'` 最多 2 跳且每跳均须通过 `tdoss.liepin.com` 主机校验，上限 `maxBytes`）：
     - 校验 HTTP 200、非 `content-range`、非 HTML/JSON 错误页；
     - **Magic bytes 强校验**：
       - `pdf` → 必须命中 `%PDF-`（`ext = '.pdf'`, `contentType = 'application/pdf'`）；
       - `word` → 命中 `PK\x03\x04` 归类 `.docx`（`application/vnd.openxmlformats-officedocument.wordprocessingml.document`），命中 `\xD0\xCF\x11\xE0\xA1\xB1\x1A\xE1` 归类 `.doc`（`application/msword`）；不匹配则抛 `LIEPIN_ONLINE_EXPORT_INVALID`；
     - 从 `Content-Disposition` 安全提取 `suggestedFilename`（清洗控制字符/路径分隔符，缺失则回退 `liepin-online-${resIdEncode.slice(0, 10)}${ext}`）；
     - 返回 `{ bytes, format, ext, contentType, sha256, bytesLength, sourceUrl, sourceUrlHash, suggestedFilename, resumeId: resIdEncode }`。

##### Runtime 与 CLI 层设计（`runtime.mjs`, `cli/spec.mjs`, `cli/run.mjs`, `recruiting-core/cli.mjs`）
- **命令形态**：
  ```sh
  recruit-liepin export-online-resume \
    --workspace <DIR> \
    --candidate-ref <REF> | --resume-id <RES_ID> \
    [--job-id <JOB_ID>] \
    [--format pdf|word] \
    [--request-id <ID>] \
    [--execute] \
    [--out <ENVELOPE_JSON>]
  ```
- **零侵入老工作区授权兼容**：
  - 默认无 `--execute` 返回零网络预览 `{ status: 'preview', kind: 'export-online-resume', format, localBudgetKind: null, network: false, requiresExplicitExecute: true }`；
  - 带 `--execute` 时进入 `this.ops.withLock`（零本地配额消耗 `localBudgetKind: null`，不扣减 `view`/`collect` 额度）；
  - 授权校验接受 `allowedKinds` 含 `'export-online-resume'` **或** 已含 `'resume'` / `'download'`（确保既有 HR Mac 无需重写 `当前配置.json` 即可开箱即用！）；
  - 二进制文件按 `0600` 写入 `<workspace>/<cfg.paths.downloads>/online-exports/<sha256><ext>`（目录 `0700`，存在同 SHA 文件则校验哈希一致后幂等复用），**不冲突于 `--out` JSON 回执文件**；
  - `stdout` JSON 回执返回：
    ```json
    {
      "status": "confirmed",
      "confirmed": true,
      "data": {
        "file": "/abs/.../online-exports/<sha256>.pdf",
        "sha256": "<64-hex>",
        "bytes": 123456,
        "format": "pdf",
        "ext": ".pdf",
        "contentType": "application/pdf",
        "suggestedFilename": "...",
        "resumeId": "...",
        "source": "liepin-sphinx-generate-doc",
        "isCandidateOriginalAttachment": false
      }
    }
    ```
  - 特别说明：`LIEPIN_ONLINE_EXPORT_UNAVAILABLE`（版本不支持）**不调用 `rememberError` 触发账号 Hold**，确保非尊享版/低版本账号完全不受干扰。

##### Vendor 同步机制
- Phase 2 在 `recruiting-skills` 完成提交并跑通全部协议/CLI 单测后，在 `ciqtek-zhiyu-dsh` 运行：
  ```sh
  node scripts/bundle-recruiting-cli.mjs --source ~/Documents/ChatGPT/recruiting-skills
  ```
  确定性更新 `packages/dsh-plugin-recruiting/vendor/recruiting-skills/` 并通过四平台 `--help` 冒烟校验。

---

#### 3.3.2 仓库 B：`ciqtek-zhiyu-dsh/packages/dsh-plugin-recruiting`（严格策略 2 物理隔离）

##### 改动文件清单
1. `src/shared/types.ts`（新增 `TalentPoolOnlineResumeExport`、`CandidateUnlockedContact`，扩展 `OriginalResumeBaseInfo`、`TalentPoolCandidateProfile`、`TalentPoolIndexEntry`）
2. `src/host/services/talent-pool-store.ts`（新增 `archiveOnlineResumeExport(...)`、`resolveArchivedOnlineResumeExport(...)`、`online-export/` 隔离目录，读写严守 `0600`/`0700`）
3. `src/host/services/node-cli-runner.ts`（新增 `exportLiepinOnlineResume({ candidateRef, resumeId, jobId, format, workspaceDir })`）
4. `src/host/tools.ts`（`recruit_channel_download` 猎聘后置链：原件归档 → 解锁 `resume-view` 补采 → 旁路 `export-online-resume` 归档；`recruit_calibration_get` 透出本地 HR 会话明文 `unlockedContact` + `onlineResumeExport` 元数据）
5. `src/host/http-api.ts`（新增两条受鉴权单人路由）
6. `src/client/types.ts` & `src/client/api-client.ts`（对接新路由）
7. `src/client/components/ReviewWorkbench.tsx`（联系方式一键复制胶囊 + 「在线简历」tab 极简导出/下载按钮）

##### 物理隔离存储结构（策略 2 铁壁）

```text
.workbench/talent-pool/candidates/<dirName>/
├── profile.json                     (0600) — profile.attachment 与 profile.onlineResumeExport 严格分字段
├── original-resume.json             (0600) — 解锁后的完整结构化在线简历 + baseInfo 联系方式
├── attachments/                     (0700) — 仅存候选人本人发来的原件 PDF/Word（策略 2 唯一推送源！）
│   └── <sha256>__<filename>         (0600)
└── online-export/                   (0700) — 仅存猎聘官方「保存」导出的在线简历 PDF/Word（永不推送知遇！）
    └── <sha256>__<filename>         (0600)
```

```ts
export interface TalentPoolOnlineResumeExport {
  kind: 'platform_online_export'
  format: 'pdf' | 'word'
  verified: boolean
  filename: string | null
  localPath: string | null
  archivedPath: string | null
  sha256: string | null
  sizeBytes: number | null
  mimeType: string | null
  source: 'liepin_sphinx_generate_doc'
  archivedAt: string | null
  sourceResumeSha256: string | null
  containsContactInfo?: boolean | null // 仅布尔标记（本地提取判断，零 PII）
}
```

- **策略 2 防误用硬保证**：
  - `resolveArchivedAttachment()` **仅读取 `profile.attachment`**，绝不回退读取 `profile.onlineResumeExport`；
  - `ZhiyuPushService` 与 `AutoZhiyuPushService` 仅检查 `attachment.kind === 'original_attachment' && attachment.verified === true`；
  - Phase 2 必须编写专门的**策略 2 负面回归测试**：构造仅有 `onlineResumeExport.verified === true` 且 `attachment.verified === false` 的候选人，断言 `resolveArchivedAttachment()` 返回 `null`、`AutoZhiyuPushService` 跳过推送、`ZhiyuPushService` 拒绝推送、前端「推知遇」按钮仍处于锁定态！

##### 触发时机与节流守卫
1. **自动旁路归档（`tools.ts` `recruit_channel_download`）**：
   - 仅当 `platform === 'liepin' && input.execute !== false` 且附件已归档、且候选人已拥有 `originalResume`（本次刚补采成功或此前已归档）时执行；
   - **智能去重**：若 `profile.onlineResumeExport?.verified === true` 且 `sourceResumeSha256 === latestOriginalResume.responseSha256`（且格式一致），直接跳过（`skippedReason: 'already_exported_for_current_resume'`）；
   - **独立 `try/catch` + 软超时（45s）**：调用 `cliRunner.exportLiepinOnlineResume({ candidateRef, resumeId, jobId, format: DEFAULT_LIEPIN_ONLINE_EXPORT_FORMAT, workspaceDir })`；成功后写入 `candidates/<dir>/online-export/`，并对导出文件做内存级只读文本探测以写入布尔值 `containsContactInfo`（零 PII 打印）；
   - 若账号版本不支持（`LIEPIN_ONLINE_EXPORT_UNAVAILABLE`）、限流或超时，仅在返回体 `onlineResumeExportHydration: { attempted, ok, format, skippedReason?, errorCode?, containsContactInfo? }` 记录状态，**绝不影响附件归档、在线简历归档与自动推知遇主流程**。
2. **审阅台按需导出 & 下载 API（`http-api.ts`）**：
   - `POST /api/recruiting/talent-pool/:uid/export-online-resume`：接收 `{ format?: 'pdf' | 'word' }`，校验为猎聘候选人后通过 `accountResolver` + `NodeCliRunner` 触发 1 次受锁受节流的 `export-online-resume`，落盘返回更新后的 `onlineResumeExport` 元数据（仅本地受认证桌面端调用，禁止未授权来源）。
   - `GET /api/recruiting/talent-pool/:uid/online-export`：通过 `resolveArchivedOnlineResumeExport(uid)` 校验路径严格位于 `candidates/<dir>/online-export/` 内（防路径穿越与符号链接），复用 `streamVerifiedAttachment` 以 `Content-Disposition: attachment` + `x-attachment-sha256` 流式输出。

##### 审阅台极简 UI 设计（`ReviewWorkbench.tsx`）
- **零视觉冗余原则**：
  1. **联系方式胶囊**（显示在候选人详情条 `er-doc-bar` 左侧或副信息行，切换「原件 PDF/Word」「在线简历」「纯文本」均常驻可见；同时在「在线简历」A4 纸面 `er-paper-header` 展示）：
     - 有已解锁手机：紧凑按钮 `[📞 138... 复制]`，点击调用 `navigator.clipboard.writeText` 显示 1.5s「已复制」轻提示；
     - 有已解锁邮箱：紧凑按钮 `[✉ xxx@xx 复制]`（若 `emailVerified === true` 附极小绿色勾标）；
     - 无联系方式时不渲染任何空占位。
  2. **官方在线简历导出/下载单按钮**（**仅出现在「在线简历」tab 的 `er-doc-bar-right`**，与「原件 PDF/Word」tab 的「下载原件」严格分离，绝不混淆）：
     - 若 `activeTalentDetail?.profile.onlineResumeExport?.verified`：显示单个描边按钮 **`下载在线简历 (PDF)`**（或 `(Word)`），点击直连 `GET /api/recruiting/talent-pool/:uid/online-export` 下载；
     - 若尚未归档且 `activePlatform === 'liepin'`：显示单个轻按钮 **`导出在线简历`**，点击触发 `POST .../export-online-resume`（带 loading 态，完成后自动切为「下载在线简历」并触发下载）；
     - 非猎聘平台不显示该按钮。

##### Bot 工具数量与隔离零回归
- **0 新增 Bot 工具**：自动旁路归档内嵌于 `recruit_channel_download`、按需导出走审阅台 UI 按钮、Bot 侧通过既有 `recruit_calibration_get` 读取 `unlockedContact` 与 `onlineResumeExport` 元数据；
- `@xs` `ALL_RECRUITING_TOOL_NAMES` 继续保持 **42/42 零变动**，`[DINGTALK_HM_SESSION]` 隔离规则 100% 沿用。

---

### 3.4 边界条件与安全矩阵

| # | 场景 | 系统行为 |
| :--- | :--- | :--- |
| **E1** | 猎聘点「保存」打开 `about:blank#<lease>` 跳转 `tdoss.liepin.com/o/8QovBu...?...&download=1` | `isBlankDownloadGuestUrl(pageUrl)` 命中且 `itemUrl` + `urlChain` 全在 `*.liepin.com` → 放行原生保存框 → 焦点秒回原页 → `done` 后销毁空白子页签。 |
| **E2** | 第三方重定向下载或恶意可执行后缀（`.dmg`/`.pkg`/`.sh`/`.js`/`.app`） | `urlChain` 任一跳越界或扩展名命中黑名单 → `event.preventDefault()` 硬拦截。 |
| **E3** | 已加载真实网页的子页签内触发下载 | `hasCommittedRealDocument === true` → 正常弹保存框，绝不误关子页签。 |
| **E4** | AI 托管锁态 (`setPartitionLocked(true)`) 触发下载 | 主进程立即 `event.preventDefault()` 阻断。 |
| **E5** | 猎聘账号版本不支持「保存」(`can-export` 返回 `flag !== 1`) | 返回 `LIEPIN_ONLINE_EXPORT_UNAVAILABLE`，不置账号 Hold，不阻断附件归档、在线简历归档或自动推知遇。 |
| **E6** | 仅有 `onlineResumeExport`、无本人原件 `attachment` 的候选人尝试推知遇 | `resolveArchivedAttachment()` 返回 `null`，`ZhiyuPushService` / `AutoZhiyuPushService` / UI 均严格拒绝推送（策略 2 铁律）。 |
| **E7** | 候选人筛选期已缓存 `mobileType === 0` 旧快照，后 IM 发附件解锁联系方式 | `recruit_channel_download` 补采省略 `roundId` + 新 `requestId` → 绕过旧快照拉取最新解锁 `resume-view` 并更新联系方式，同时以新 `responseSha256` 触发/更新旁路导出。 |
| **E8** | `[DINGTALK_HM_SESSION]` 或 `@xs` 尝试读取联系方式 | 42/42 静态 deny + `ctx.tools.guard` 运行时硬拦截，绝不泄露任何明文 PII。 |

---

### 3.5 Phase 2 测试、自测与发版计划（Eval & Rollout Plan）

| 阶段 | 验证内容 | 通过标准 |
| :--- | :--- | :--- |
| **1. `recruiting-skills` 单测** | `online-export.test.mjs` + `export-online-resume-cli.test.mjs` + 全量 `liepin` 套件 | 覆盖 `can-export` 放行/拒绝、`generate-doc` `pdf`/`word` 载荷与 `tdoss` 3 种 `objectId` 形态拼接、非 `tdoss` 重定向拦截、HTML/JSON 错误页拦截、PDF/DOCX/DOC magic bytes 校验、preview vs `--execute`、旧工作区授权兼容、0600 落盘与幂等复读。 |
| **2. Desktop Patch 单测** | `apps/desktop/tests/browser-guests.spec.ts` | 覆盖 7 分区 + 多账号槽位放行、`about:blank#<lease>` 放行与重定向链拦截、可执行后缀拦截、锁态拦截、`browserDownloadStarted`/`Done` 派发、空白弹窗自动隐藏销毁、`persist:dsh-commission` 零回归。 |
| **3. Plugin Host & UI 单测** | `packages/dsh-plugin-recruiting` Vitest 全量 + `typecheck` + `lint` | 覆盖四平台联系方式提取与 `*` 过滤、智联存量零网回填、猎聘收附件两阶段补采（`resume-view` + `export-online-resume`）与失败降级、**策略 2 负面测试（`onlineResumeExport` 永不可推知遇）**、`recruit_calibration_get` 本地 HR 明文放行 vs 钉钉/`@xs` 42/42 硬阻断、`index.json` 零 PII 回归、`MultiPageWebviewStack` 空白子页签自动关闭、`ReviewWorkbench` 胶囊与单按钮渲染。 |
| **4. 单人实网自测（`下载完，你自己去验证`）** | 刷新猎聘会话后，选 1 位已解锁 IM 候选人端到端实测 | 1. 实测 `recruit-liepin export-online-resume` 真实调用 `can-export` → `generate-doc` → `tdoss.liepin.com` 下载至 `mktemp -d`，校验真实格式、字节数、`containsContactInfo` 布尔值与 `resume-view` 手机/邮箱哈希一致性（零 PII 输出，验证完立即 `rm -rf`）；<br>2. 在新构建 `.app` 内嵌猎聘点「保存」，验证弹出原生保存框、文件完整落地且空白 `tdoss` 子页签自动消失。 |
| **5. 部署边界** | 热挂载 vs DMG 升级 | - **Part 2 + Part 3**（含重新打包的 `vendor/recruiting-skills`）：热挂载 plugin 即可生效；<br>- **Part 1**（`patches/dsh-desktop-recruiting-bridge.patch`）：需 `scripts/apply-dsh-patch.sh` + `scripts/build-hr-dmg.sh` 重打 DMG 升级 `.app`（旧 `.app` 挂载新 plugin 向后兼容零报错）。 |

---

## 4. 最终 Gate 1/2 拍板点（仅剩 2 项极简确认）

1. **决策点 1 — 猎聘官方导出旁路归档默认格式**：
   - **选项 A（推荐）**：默认 **`PDF`**（跨 Mac/移动端/打印排版 100% 一致，审阅台手动按需导出时仍同时支持选择 PDF 或 Word）。
   - **选项 B**：默认 **`Word`（`.docx`/`.doc`）**（方便 HR 二次编辑标注，审阅台手动按需导出仍同时支持 PDF/Word）。
2. **决策点 2 — 正式开工确认（Gate 1/2 Sign-Off）**：
   - 确认以上 **Part 1 + Part 2 + Part 3** 双仓方案（`recruiting-skills` + `ciqtek-zhiyu-dsh`），即刻启动 **Phase 2 实现与本机端到端自测**（全部单测 + 单人实网验证通过后再进入 Gate 3 发版与 DMG 构建）。
