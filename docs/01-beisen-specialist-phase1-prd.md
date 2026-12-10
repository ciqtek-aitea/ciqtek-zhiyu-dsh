# 北森专员（`@beisen`）Phase 1 升级：个人登录分区与双引擎 CLI · 需求规格文档（Gate 1 PRD v1.0）

- **项目仓库**：`ciqtek-zhiyu-dsh`（工作分支：`zhupeng0812-pixel/beisen-specialist-phase1`）
- **关联事项**：Orca Item #125（延后独立事项：Item #127）
- **文档状态**：Gate 1 评审稿（待主人拍板后进入技术设计）
- **面向用户界面标注**：**包含面向用户的轻量界面改动**——在知遇 DSH 桌面端新增「北森」独立浏览器登录分区入口、状态灯与 `@beisen` 专员「连接」状态管理卡，并在 `@beisen` 对话中规范化输出 HITL-2 人工确认卡片。上述桌面端 UI **100% 复用现有四平台登录分区（`ChannelBrowserTab` / `SUITE_TILE_SPECS`）与专员连接卡（`CommissionConnectionsPanel` / `bots-panel-bridge.ts`）的成熟视觉语言与组件规范，不新增独立视觉体系或复杂全屏页面**；建议主人在 Gate 1 同步拍板**是否跳过 Stage 1.5 三模型 UI 比稿直接进入 Stage 2 技术设计**（详见第 4 节与第 8.3 节）。

---

## 1. 背景与目标

### 1.1 背景与核心痛点

当前 `ciqtek-zhiyu-dsh` 已具备 `@beisen`（北森流程专员）的基础封装，依托 `packages/dsh-plugin-recruiting/src/host/services/beisen-service.ts` 与 `assets/beisen/scripts/{recruitment_api,workflow_api}.mjs` 接入了北森官方应用 OpenAPI（`https://openapi.italent.cn`）。但在真实 HR 日常使用与实测验证中，单靠官方应用 OpenAPI 暴露出三类结构性瓶颈：

1. **北森「业务筛选」无官方 OpenAPI 写接口**：北森官方 OpenAPI 仅支持查询筛选结果，不支持向面试官/筛选官发起业务筛选任务。此前虽已完成 `https://cloud.italent.cn` Web 私有协议的逆向验证（`quark.mjs` 动态签名 + 6 个业务筛选接口），但仍依赖手工打开外部浏览器抓包或独立脚本维系会话，HR 无法在 DSH 内一键登录与自动复用。
2. **官方 OpenAPI Offer 写/发接口存在严重生产级缺陷**：实测表明，通过应用态 OpenAPI 调用建/改/发 Offer 接口会导致操作人被锁死为 `userId=100`（HR 在北森网页端不可见）、读改接口报 `417` 异常，且 `SendOffer` 会直接绕过公司内部审批链并缺少撤销/删除接口。当前代码中 `CreateOfferInfo` / `UpdateOfferInfo` 仍处于 `auto_write` 档位、`SendOffer` 仅受 HITL 提示约束，尚未实施代码级硬封禁，存在极高误操作风险。
3. **面试约面与评价闭环缺少标准化的个人协同与主动回读**：HR 需要在 `@beisen` 对话内顺手查面试官北森日历、经确认后发固定时段正式面试邀约，并在面试结束后自动回收候选人接受/签到状态与面试官评价结论，而非反复切去北森网页手工翻查。

### 1.2 Phase 1 核心目标

Phase 1 聚焦交付「**桌面端个人北森登录通道 + `@beisen` 双引擎 CLI 与安全护栏 + 固定时段约面与评价回读闭环**」三大确定性能力：

- **目标 A · DSH 桌面端北森独立登录分区与单向会话桥接**：在 DSH 桌面端新增与猎聘/BOSS/智联/51job 完全同构的持久化浏览器分区（`persist:dsh-recruit-beisen`，入口域名 `https://cloud.italent.cn`），复用 Electron 主进程 `readSessionSnapshot` 单向只读 Cookie 快照机制，结合 `quark.mjs` 动态签名底座实现免手动抓包、自动刷新的本机个人北森协议通道，并在桌面端/Bot「连接」页提供实时在线状态灯与一键重登入口。
- **目标 B · `@beisen` 双引擎 CLI 架构与硬性安全护栏**：将 `@beisen` 升级为「**官方 OpenAPI 引擎**（稳定读/约面/评价回读/Offer 只读）+ **个人登录态私有引擎 `recruit-beisen-web`**（2 个 Quark 签名底座接口 + 6 个已验证业务筛选私有接口）」双引擎架构；同时在代码层**硬性封禁**所有官方 OpenAPI 建/改/发 Offer 写操作。
- **目标 C · 手动触发固定时段面试邀约 + 面试结果与评价自动回读闭环**：在 `@beisen` 对话内打通「查询面试官北森日历 → HITL-2 强制人工确认卡片 → `ArrangeSingleInterview` 发出正式固定时段邀约 → 回读 `GetInterviewsByApplyId` / `GetEvaluationsByInterviewId` / `GetInterviewEvaluationFile` 自动汇总结论 → 面试通过后主动询问 HR 是否进入线下谈薪/后续 Offer 环节」全闭环。

### 1.3 架构定位与分期边界图（Phase 1 / Phase 2 / Backlog）

```mermaid
flowchart LR
    subgraph DSH["知遇 DSH 桌面端 & @beisen 专员"]
        UI["左侧导航 / Bots 连接卡\n北森状态灯 + 独立 Webview 分区"]
        BOT["@beisen 北森流程专员\n双引擎工具路由 + HITL-2 护栏"]
    end

    subgraph P1["Phase 1 本期范围（Item #125）"]
        BRIDGE["单向只读 Cookie 桥接\npersist:dsh-recruit-beisen\n(严禁反向写 Cookie)"]
        WEBCLI["个人登录态私有引擎\nrecruit-beisen-web CLI\nQuark 2 接口 + 业务筛选 6 接口"]
        OPENAPI["官方 OpenAPI 引擎\nopenapi.italent.cn\n查重/档案/日历/固定时段约面\n面试评价回读/Offer 只读"]
        BAN["硬性代码封禁\n严禁 OpenAPI 建/改/发 Offer"]
    end

    subgraph LATER["明确排除（Out-of-Scope）"]
        P2["Phase 2 规划\nBS-21 多时段自主约面\n个人态 Offer 建/提审/发\n(待 Phase 1 内置浏览器抓包逆向)"]
        B127["独立 Backlog · Item #127\n知遇筛选通过 -> 自动导入北森\n(默认关闭 / 用户可自由开关)"]
        NEVER["永久禁区（仅人工界面）\n删除候选人/错投申请/Offer 草稿"]
    end

    UI -->|"Electron readSessionSnapshot"| BRIDGE
    BRIDGE -->|"0600 本机快照 + RAM Quark 策略"| WEBCLI
    BOT --> WEBCLI
    BOT --> OPENAPI
    OPENAPI -.->|"Hard Deny"| BAN
    BOT -.->|"本期不接入"| P2
    BOT -.->|"本期不实施"| B127
    BOT -.->|"RecruitV6 无删除 API"| NEVER
```

---

## 2. 目标用户与核心用户旅程

- **核心用户**：使用知遇 DSH 桌面端与 `@beisen` / `@zp` 推进招聘后半程流程的公司 HR（招聘专员 / HRBP）。
- **协同角色**：在北森工作台接收业务筛选任务和面试邀约的用人部门面试官/筛选官（仅作为被派发与反馈评价的对象，不直接操作 DSH）。

### 旅程 A：首次登录北森独立分区与会话过期自恢复

1. HR 打开知遇 DSH 桌面端，在 Bots 底部导航网格（或独立左侧栏降级态）看到与猎聘/BOSS/智联/51job 并列的「**北森**」入口，初始状态灯为**红色**（未登录/未验明）。
2. HR 点击「北森」入口，右侧主区挂载独立持久化浏览器分区（`persist:dsh-recruit-beisen`），自动打开 `https://cloud.italent.cn` 登录页；HR 按日常习惯用本人北森企业账号完成登录（扫码/SSO/账号密码）。
3. 登录完成并进入北森招聘工作台后，DSH 桌面端自动通过主进程 `readSessionSnapshot` **单向只读**采集 `italent.cn` 域下 Cookie 与洁净 Chrome UA，原子写入本机 `0600` 私有会话文件，并由 `recruit-beisen-web` CLI 实时调用 Quark 签名接口（`/quark/s/k` + `/quark/s/tp`）与只读接口完成真实在线身份核验（解析出当前登录操作人 `operatorUserId`、`tenantId` 与账号名）。
4. 核验通过后，「北森」导航磁贴及 `@beisen` 顶栏/「连接」页的「个人北森登录态」状态灯同步转为**绿色**，展示当前已登录操作人标识与最近验明时间。
5. 当后续因长时间未操作或异地顶号导致北森服务端使会话失效（返回 `401/403` 或登录态失效信号）时：
   - `@beisen` 立即**0 重试秒停**受影响的私有协议调用，用业务人话提示 HR「北森个人登录已过期」，并附一键前往「北森」登录分区的指引；
   - 状态灯实时切回**红色**，点击「北森」入口或「连接」页「前往北森重登」按钮即可直接定位至 `https://cloud.italent.cn` 登录页，重新登录后自动单向续桥恢复绿灯。

### 旅程 B：在 `@beisen` 发起并回读北森业务筛选

1. HR 在 `@beisen`（或通过 `@zp` 派单给 `@beisen`）发出明确指令，例如：「把候选人张某在 XX 职位的申请，发给李某做北森业务筛选」。
2. `@beisen` 执行确定性双引擎前置核验：
   - 先通过**官方 OpenAPI 引擎**只读查证候选人申请单（`applyId`、`applicantId`、`jobCode`、`processId`、`processPhaseId`）与已有筛选任务基线；
   - 再通过**个人登录态私有引擎**调用 `GetUsersByKeywordWithoutAuth` 精确解析筛选官姓名到唯一数字 `screenerUserId`（若存在重名，列出部门/账号信息请 HR 消歧，严禁猜测或用操作人 ID 顶替）；
   - 依次执行 3 项只读预检：`FilterResumeCheck`（申请可筛选性）、`FilterResumePageDataV2?deviceType=pc`（获取实时表单元数据与模板编码；若返回 `IsAutoNextPhase=true` 则立即停止以防意外推阶段）、`FilterResumeOfficerCheck`（筛选官与模板校验）及 `GetFiltersByApplyId`（排查是否已发起过同筛选官任务）。
3. 向 HR 展示简洁的发起预览（候选人、职位编号、筛选官姓名与唯一身份、标准简历、有效期 7 天、无外发邮件/短信/抄送、不推进阶段、以及将附带的「HRBP智能体代办」透明附言文案）；若用户本次指令已明确全部要素且无重名/重复冲突，按确认规则执行单次提交。
4. 执行 `FilterResumeOperate` 前先在本地持久化防重账本原子写入 `outcome_unknown`，随后带实时 `quark_s` 签名提交一次请求；提交后通过 `GetFiltersByApplyId` 与官方 OpenAPI 筛选查询做**双通道前后差集回读核验**，确认新任务已真实生成、归属目标筛选官、未触发阶段误推进后，用简洁人话向 HR 汇报结果。

### 旅程 C：手动触发北森固定时段面试邀约（HITL-2 强制确认）

1. HR 在 `@beisen` 对话中提出：「给候选人王某安排下周二下午跟赵总的一面，先帮我看下赵总北森日历空档」。
2. `@beisen` 调用官方 OpenAPI `Calendar/GetByOwnerAndTime`（严格遵守 `< 30` 天时间窗口限制与 `Asia/Shanghai` 本地裸时间格式 `YYYY-MM-DDTHH:mm:ss`）查询面试官指定日期可用时段，并向 HR 汇报可选时间窗。
3. HR 指定具体固定时段、面试方式（现场/视频）及是否需要发邮件/短信通知后，`@beisen` 自动查询必需的租户前置配置（面试方式列表、启用评价表、地点列表、可见 `elinkTabs`、有效通知模板如 `ApplicantInterviewInvitation`），以 `executeWrite: false` 做零网络参数预校验。
4. `@beisen` 在对话中输出结构化的 **HITL-2 强制人工确认卡片**，完整呈现：候选人姓名、目标岗位、面试官、固定开始/结束时间（北京时间）、面试方式与地点/链接说明、通知渠道（邮件/短信对象）与模板名称，并明确等待 HR 回复确认。
5. 仅在收到 HR 明确确认后，`@beisen` 携带 `executeWrite: true, confirmedByUser: true` 与清晰 `purpose` 调用 `ArrangeSingleInterview`；成功后立即保存 `interviewArrangementId` / `interviewScheduleId` / `interviewId`，并调用 `GetInterviewsByApplyId` / `GetInterviewArrangementById` 回读核验落地状态，再用简洁业务人话回复 HR。

### 旅程 D：面试结果与评价自动回读闭环

1. HR 主动询问「王某昨天的一面结果出来了吗？」或由已配置的定时检查触发回读。
2. `@beisen` 调用官方 OpenAPI `GetInterviewsByApplyId` 获取该申请单的面试安排及候选人接受/签到状态，随后调用 `GetEvaluationsByInterviewId` 获取面试官提交的结论（通过/淘汰/待定）与文字评语；若评价包含附件评语文件，再调用 `GetInterviewEvaluationFile` 提取可读结论摘要（严禁暴露免登录签名 URL）。
3. `@beisen` 将结果整理为极简业务摘要汇报给 HR：候选人是否接受与签到、各面试官结论与核心评语要点、是否存在未提交评价的面试官。
4. 闭环收尾引导：
   - 若面试结论为**通过**：主动询问 HR「该候选人本轮面试已通过，是否需要安排下一轮面试，或进入线下谈薪与后续 Offer 流程？」（明确不自动发起或创建 Offer）；
   - 若面试尚缺评价或未签到：提示具体卡点，建议提醒对应面试官补填评价或确认是否改期。

---

## 3. 需求范围（P0 / P1 / Out-of-Scope）

### 3.1 P0（Phase 1 必做闭环）

| 编号 | 模块 | 详细需求 | 涉及代码域（只读核验映射） |
| :--- | :--- | :--- | :--- |
| **P0-1** | 桌面端北森独立浏览器分区与单向 Cookie 桥接 | 1. 扩展上游桌面端补丁 `patches/dsh-desktop-recruiting-bridge.patch`（`apps/desktop/src/browser-guests.ts`），将北森加入持久分区白名单（`persist:dsh-recruit-beisen`）及只读快照域白名单（`italent.cn`，涵盖 `cloud.italent.cn` 与第一方子域），复用 `cleanRecruitUserAgent` 剥离 Electron 标识；<br>2. 严格维持 **Browser → Protocol 单向只读**不变量，禁止暴露任何反向 `cookies.set` 能力；<br>3. 在插件侧注册北森分区描述符（入口 `https://cloud.italent.cn`）、Cookie 过滤/校验与 `0600` 原子快照落盘，以及与 Webview 联动的自动防抖同步（复用 `ChannelBrowserTab` + `channel-auto-sync.ts`）。 | `patches/dsh-desktop-recruiting-bridge.patch`、`packages/dsh-plugin-recruiting/src/shared/{types,channels}.ts`、`src/host/services/*cookie-bridge*`、`src/host/services/channel-coordinator.ts` |
| **P0-2** | 桌面端入口、实时状态灯与「连接」页管理 | 1. 在 Bots 底部导航网格（`SUITE_TILE_SPECS`）及独立左侧栏降级视图新增「北森」入口，附三态状态灯（绿=在线已实时验明、蓝=私有协议执行中、红=未登录/过期/异常，严禁仅凭磁盘快照亮绿灯）；<br>2. 在 `@beisen` 专员页顶栏与原生「连接」Tab 注入双引擎连接态展示卡（分别显示「官方 OpenAPI 配置/连通态」与「个人北森登录态」），提供「前往北森登录/重登」与「立即验证会话」操作；<br>3. 新增/扩展本机 HTTP 状态接口（如扩展 `GET /api/recruiting/beisen/status` 与北森会话同步/核验端点），并推送 SSE 实时状态更新。 | `packages/dsh-plugin-recruiting/src/client/dsh-client-plugin.tsx`、`src/client/lib/bots-panel-bridge.ts`、`src/client/components/ChannelBrowserTab.tsx`、`src/host/http-api.ts` |
| **P0-3** | 个人登录态私有引擎（`recruit-beisen-web` CLI） | 封装独立的北森个人 Web 私有 CLI，直接消费 DSH 单向同步的 `0600` 本机 Cookie 快照，内置 `quark.mjs` 实时动态签名（策略仅驻留内存 RAM，TTL 为 `min(key.tl, policy.l) * 1000`），Phase 1 精确实现 **2 个 Quark 底座接口 + 6 个业务筛选接口**：<br>① `GET /quark/s/k`<br>② `GET /quark/s/tp`<br>③ `POST /mrest/Recruitment/RecruitmentV6/100000/CheckApplicant/FilterResumeCheck`<br>④ `POST /mrest/Recruitment/RecruitmentV6/100000/PageData/FilterResumePageDataV2?deviceType=pc`<br>⑤ `GET /AppFSystemMRest/100000/UserControl/GetUsersByKeywordWithoutAuth`<br>⑥ `POST /mrest/Recruitment/RecruitmentV6/100000/CheckApplicant/FilterResumeOfficerCheck`<br>⑦ `POST /mrest/Recruitment/RecruitmentV6/100000/ApplicantOperate/FilterResumeOperate`<br>⑧ `GET /mrest/Recruitment/RecruitmentV6/100000/FilterResume/GetFiltersByApplyId`<br>并封装为 DSH 主进程受控原生工具供 `@beisen` 调用，禁止 Agent 绕路执行任意 HTTP 或页面脚本。 | `packages/dsh-plugin-recruiting/src/host/services/`（北森私有协议服务 / CLI 封装）、`src/host/dsh-plugin.ts`（原生工具注册）、`src/host/guard-policy.ts` |
| **P0-4** | 官方 OpenAPI 引擎升级与 **Offer 写入硬封禁** | 1. 保留并加固官方 `https://openapi.italent.cn` 引擎（`BeisenWorkflowService`），支撑查重/候选人档案、日历查询（`Calendar/GetByOwnerAndTime`）、固定时段面试邀约（`ArrangeSingleInterview`）、面试结果与评价回读（`GetInterviewsByApplyId` / `GetEvaluationsByInterviewId` / `GetInterviewEvaluationFile`）以及 Offer/待入职**只读**查询；<br>2. **代码级硬封禁（Hard Deny）**：在 `BeisenWorkflowService` 与工具门禁层新增不可绕过的禁用动作集，彻底封禁官方 OpenAPI 的所有建/改/发 Offer 写操作（包括但不限于 `CreateOfferInfo`、`UpdateOfferInfo`、`SendOffer` 及其它 `workflow === 'offer' && write === true` 动作），即便入参同时传 `executeWrite: true` 与 `confirmedByUser: true` 也一律拦截并返回确定性错误码 `BEISEN_OFFER_WRITE_HARD_BLOCKED`；<br>3. 同步修订 `presets/bots-team.json` 中 `@beisen` / `@zp` 的人设描述与 `presets/skills/beisen-flow-manual/SKILL.md`，彻底移除「OpenAPI 可建/改/发 Offer」的旧描述，对齐双引擎职责。 | `packages/dsh-plugin-recruiting/src/host/services/beisen-service.ts`、`src/host/dsh-plugin.ts`、`presets/bots-team.json`、`presets/skills/beisen-flow-manual/SKILL.md` |
| **P0-5** | 手动触发固定时段面试邀约 + 面试结果/评价回读闭环 | 1. 跑通 `@beisen` 对话内查面试官北森日历（`Calendar/GetByOwnerAndTime`，强校验 `< 30` 天窗口与 `Asia/Shanghai` 裸时间）→ 前置配置核对 → **HITL-2 确认卡片** → 经 HR 明确确认后调用 `ArrangeSingleInterview` 发出正式邀约 → 回读核验；<br>2. 跑通按需或定时回读 `GetInterviewsByApplyId` + `GetEvaluationsByInterviewId` + `GetInterviewEvaluationFile`，自动归纳候选人接受/签到状态、面试官结论与评语要点，面试通过后主动询问 HR 是否进入线下谈薪/后续 Offer 环节；<br>3. 补充完整单元测试（双引擎路由、Offer 写入硬封禁、HITL-2 门禁、Quark 签名与防重账本、Cookie 单向桥接、面试回读摘要）并通过 `bash scripts/security-audit.sh`。 | `packages/dsh-plugin-recruiting/src/host/services/beisen-service.ts`、`presets/skills/beisen-flow-manual/SKILL.md`、`packages/dsh-plugin-recruiting/tests/` |

### 3.2 P1（Phase 1 视情况顺手增强 / 后续轻量优化）

- **定时回读巡检提醒**：支持 HR 在 `@beisen` 为已约定的面试开启轻量定时检查（如面试结束 2 小时后自动检查一次评价是否已提交），避免频繁轮询触发限流。
- **筛选官快捷记忆提示（非自动代填）**：在同会话内支持记住已消歧的筛选官姓名-部门对照，减少同次对话重复消歧（每次跨任务写操作仍须经实时搜索核验 `screenerUserId`）。

### 3.3 Out-of-Scope / Backlog（本期明确不做，严禁混入开发）

1. **知遇筛选通过 → 自动导入北森（用户可自由开关）**：主人已在 Item #125 明确指示**暂不实施**，已单独登记为计划事项 **Item #127**（后续将作为默认关闭、用户可自由开启的独立功能设计交付），Phase 1 严禁新增任何「知遇通过自动入北森」的后台触发器或同步开关。
2. **候选人自主预约面试（BS-21 多时段自选）**：属于 **Phase 2**，待 Phase 1 在 DSH 内置北森浏览器落地后，由 HR 实操 1 次同源抓包完成接口契约逆向再行接入。
3. **正式 Offer 创建 / 提审 / 发送的个人登录态私有接口**：属于 **Phase 2**，同样待 Phase 1 内置北森浏览器就绪后通过同源抓包逆向补齐；Phase 1 期间 Offer 仅限官方 OpenAPI 只读进度查询，实际发起/审批/发送 Offer 仍由 HR 在北森网页端手工完成。
4. **删除/撤销候选人档案、错投申请或误建 Offer 草稿**：北森 RecruitV6 无删除类接口，永久列为人工在北森界面操作范围，Agent 严禁尝试模拟或绕路删除。
5. **跨设备云端 Cookie 同步与纯协议无浏览器自动登录**：严禁将个人北森 Cookie 上传云端或跨主机复制同步；不承诺长期无人值守免登录续期。

---

## 4. 界面与交互需求说明

> **界面改动定性**：本项目**包含面向用户的轻量界面改动**，但所有桌面端视觉与交互均**100% 复用既有 DSH 招聘插件设计规范与组件**，无新增独立页面范式。

### 4.1 桌面端导航入口与独立浏览器视图（复用四平台分区组件）

- **入口位置**：
  - 当 `@kadaliao/dsh-bots` 激活时：在 Bots 左侧底部导航网格（`SUITE_TILE_SPECS`）中新增「**北森**」磁贴（微标文字建议为「森」，图标沿用 `SidebarPlatformBadgeIcon` 16×16 线性圆角框风格），紧邻四平台入口；
  - 当处于独立左侧栏降级态时：在 `sidebar.panellist` 注册独立入口 `recruiting-channel-beisen`（遵循 `dsh-client-plugin.tsx` 既有模式）。
- **状态灯语义（严格复用 `resolvePlatformDotTone` 三态规范）**：
  - 🟢 **绿灯（online）**：已完成单向快照同步 **且** 经 `recruit-beisen-web` 实时验明个人北森会话有效（拿到真实 `operatorUserId` / 账号显示名）；仅磁盘存在历史 Cookie 文件**绝不**亮绿灯。
  - 🔵 **蓝灯（running）**：`@beisen` 正在执行私有协议操作或同步锁切换中。
  - 🔴 **红灯（offline）**：未登录、Cookie 缺失、服务端会话已过期/被顶下线或触发风控/签名异常。
- **浏览器主体**：直接复用 `ChannelBrowserTab`（`singlePlatform` 模式），加载 `persist:dsh-recruit-beisen` 分区并打开 `https://cloud.italent.cn`；内置「手动同步登录态」与「重新登录」顶部操作条；当 `@beisen` 正在调用私有协议时显示与四平台一致的人机互斥锁提示条，防止并发操作导致会话互踢或状态漂移。

### 4.2 `@beisen` 专员顶栏状态胶囊与原生「连接」Tab（复用专员连接卡模式）

- 参照 `bots-panel-bridge.ts` 中 `syncCommissionBotUi` + `CommissionConnectionsPanel` 的成熟注入方式，仅当选中 `@beisen` 专员详情页时呈现（不污染其他专员界面）：
  1. **顶栏状态胶囊**：在 `@beisen` 顶栏 `tablist` 右侧挂载紧凑双状态点胶囊——「**北森 OpenAPI**」+「**北森个人登录**」，点击直达「连接」Tab；
  2. **原生「连接」Tab 管理卡片**：分区展示两路引擎健康状态：
     - **官方 OpenAPI 引擎**：显示配置状态（已配置/未配置，不回显密钥）、官方主机 `https://openapi.italent.cn`、已启用只读/约面能力与「Offer 写入已代码封禁」安全徽标；
     - **个人登录态私有引擎**：显示当前已验明的北森操作人显示名（脱敏/最小身份）、最近验明时间、在线/过期状态，以及「**前往北森登录/重登**」（一键切到北森 Webview 分区）和「**立即校验会话**」两个轻量按钮。

### 4.3 `@beisen` 对话内 HITL-2 强制人工确认卡片

- 在执行任何 Tier 3 高影响写操作（如正式发出带邮件/短信通知的固定时段面试邀约）前，`@beisen` 必须在对话气泡中输出结构化、可读性强的确认预览卡片，包含：
  - **动作标题**：例如 `【待确认 · 发送北森正式面试邀约】`
  - **核心业务字段**（纯 HR 人话，不堆砌底层 JSON 或内部参数名）：候选人姓名、应聘岗位、面试官、固定面试时间（明确标注北京时间）、面试方式与地点/视频方式、将发送的通知渠道（候选人邮件/短信、面试官通知）及模板名称；
  - **影响提示与操作指引**：简明提示「确认后将通过北森正式向候选人/面试官发出通知」，请 HR 回复「确认发送」或指出需修改项。

### 4.4 Stage 1.5 UI 比稿决策建议

由于以上 3 处界面改动均为对既有成熟组件（`ChannelBrowserTab`、`SUITE_TILE_SPECS` 状态灯、`CommissionConnectionsPanel` 注入模式、对话 Markdown 确认卡片）的同构复用，**无新创布局结构与视觉语言**，建议主人在 Gate 1 拍板：**跳过 Stage 1.5 三模型 UI 比稿，直接进入 Stage 2 技术设计文档（Tech Spec）**；若主人希望针对「北森入口排布」或「`@beisen` 连接管理卡」先看一轮可视化高保真稿，则先进入 Stage 1.5。

---

## 5. AI 行为契约、工具路由策略与 HITL 人工介入红线

### 5.1 双引擎工具路由矩阵

`@beisen` 只能调用 DSH 注册的受控原生工具，严禁直接编写 `bash`/`node` 脚本访问北森域名或读取 Cookie 文件。

| 业务场景 | 指定引擎 | 底层通道 / 接口 | 路由与约束说明 |
| :--- | :--- | :--- | :--- |
| 候选人查重、申请详情、职位/流程/模板配置查询 | **官方 OpenAPI** | `recruit_beisen_call` (`GetApplicantIds`, `GetApplyListByApplyId`, `GetJobList`, `GetProcessConfigById`, `GetMsgTemplateList` 等) | 优先用于客观基线读取与写后回读对账 |
| 面试官北森日历可用时段查询 | **官方 OpenAPI** | `recruit_beisen_call` (`Calendar/GetByOwnerAndTime`) | 强校验时间跨度 `< 30` 天，时区统一 `Asia/Shanghai` 裸格式 `YYYY-MM-DDTHH:mm:ss` |
| 固定时段面试邀约（草稿或正式外发） | **官方 OpenAPI** | `recruit_beisen_call` (`ArrangeSingleInterview` 等) | 无通知草稿走 Tier 2；含邮件/短信外发通知必须经 HITL-2 强制确认（`confirmedByUser: true`）；写后必回读核验 |
| 面试结果、签到状态与评价回收 | **官方 OpenAPI** | `recruit_beisen_call` (`GetInterviewsByApplyId`, `GetEvaluationsByInterviewId`, `GetInterviewEvaluationFile`) | 全自动只读回读汇总；绝不输出免登录临时文件签名 URL |
| Offer / 待入职进度查询 | **官方 OpenAPI** | `recruit_beisen_call` (`GetOfferIdsByApplyIds`, `GetOfferInfos`, `GetStaffIds`, `GetStaffInfos`) | **仅允许只读查询** |
| **建 / 改 / 发 Offer 写操作** | **硬性封禁（Tier X）** | 封禁 `CreateOfferInfo`, `UpdateOfferInfo`, `SendOffer` 及全部 `offer` 写动作 | **代码级硬拒绝**（`BEISEN_OFFER_WRITE_HARD_BLOCKED`），引导 HR 在北森界面操作或等待 Phase 2 |
| 北森筛选官姓名精确解析 | **个人登录态私有引擎** | `recruit_beisen_web` (`GET /AppFSystemMRest/100000/UserControl/GetUsersByKeywordWithoutAuth`) | 重名必须暂停交由 HR 消歧，严禁用操作人 ID 顶替 |
| 发起北森业务筛选预检与提交 | **个人登录态私有引擎** | `recruit_beisen_web` (`FilterResumeCheck` → `FilterResumePageDataV2?deviceType=pc` → `FilterResumeOfficerCheck` → `FilterResumeOperate`) + Quark (`/quark/s/k`, `/quark/s/tp`) | 严格执行 6 步安全协议 + 本地防重账本 + 双通道回读；严禁调用 `FilteResumeAndNextStateOperate` |
| 回读北森业务筛选记录 | **双通道校验** | 私有引擎 `GetFiltersByApplyId` + 官方 OpenAPI 筛选任务查询 | 发起前后差集核对，确认新任务落地且阶段未误推进 |

### 5.2 高危红线：官方 OpenAPI Offer 写/发硬性代码封禁

基于已实测的严重生产风险：
1. 应用态 OpenAPI 创建 Offer 会将创建/操作人锁死为系统账号 `userId=100`，导致 HR 在北森网页界面无法正常查看与跟进；
2. 对 OpenAPI 创建的 Offer 执行读改操作触发 `417` 错误；
3. `SendOffer` 直接对外发出 Offer，绕过公司内部审批链，且北森无任何 Offer 删除/撤回接口。

**硬性代码契约**：
- 在 `BeisenWorkflowService`（`evaluateBeisenHitlGuard` 及 `callAction` 最前置入口）新增不可配置的硬封禁层：凡匹配 `workflow === 'offer' && write === true` 或命中显式封禁清单（`CreateOfferInfo`、`UpdateOfferInfo`、`SendOffer` 及其他 Offer 变更类动作）的调用，**无条件拒绝执行**（包括预览/执行，即使同时传入 `executeWrite: true` 与 `confirmedByUser: true`），统一返回错误码 `BEISEN_OFFER_WRITE_HARD_BLOCKED` 与中文说明「Phase 1 已硬性封禁通过官方 OpenAPI 创建、修改或发送 Offer，请前往北森网页端手工处理」。
- `recruit_beisen_list_actions` / `recruit_beisen_describe` 返回元数据时需显式标注该类动作为 `blocked` / `hard_denied`，防止大模型反复试探调用。

### 5.3 四级权限与 HITL 人工介入契约

| 权限级别 | 动作范围 | 代码门禁行为 |
| :--- | :--- | :--- |
| **Tier 1 · 只读查询** | OpenAPI 全部 `write: false` 接口；私有引擎 `whoami`、筛选官搜索、筛选预检与 `GetFiltersByApplyId` | 直接执行，无需人工确认 |
| **Tier 2 · 受控低风险写** | OpenAPI 无外发通知的面试草稿（通知参数为空或 `4`）、核验后申请查重/投递（仅限 HR 显式指令触发，不做知遇自动导入）；私有引擎 `FilterResumeOperate`（在 HR 已明确指定候选人+职位+唯一筛选官且全部预检通过、无重名/防重冲突时，采用固定安全参数单次发起） | 必须传 `executeWrite: true` + 业务 `purpose`；写前校验参数与防重记录，写后必回读 |
| **Tier 3 · HITL-2 强制人工确认** | **① 官方 OpenAPI 发出带邮件/短信通知的固定时段面试邀约/改期/取消**（`ArrangeSingleInterview` / `EditSingleInterview` / `CancelInterview` / `CancelInterviewArrangeByIds` 含非静默通知参数）；<br>**② 正式入职/采集/黑名单/主数据写操作**（`SendInfoCollection`、`Entry`、`CancelEntry`、`AddToBlackList` 等）；<br>**③ 业务筛选存在重名筛选官、缺失明确指令或附言内容待确认场景** | 代码层强制拦截无 `confirmedByUser: true` 的写请求；必须先向 HR 展示结构化 HITL-2 确认卡片并获得明确回复确认后方可执行 |
| **Tier X · 硬性代码封禁** | **全部官方 OpenAPI Offer 写/发接口**（`CreateOfferInfo` / `UpdateOfferInfo` / `SendOffer` 等）；反向写入浏览器 Cookie；北森私有 `FilteResumeAndNextStateOperate`（自动推阶段接口）；非受控任意 HTTP 请求 | 代码层绝对拒绝，无任何覆盖开关 |

### 5.4 北森业务筛选私有协议专项硬约束

为确保 `recruit-beisen-web` 与已验证的 `cloud.italent.cn` 协议契约 100% 一致，Phase 1 实施必须遵守以下硬约束：

1. **固定安全参数范围**：单次提交严格限定为 **单申请单（1 条 `ApplyId` + `ApplicantId`）、单筛选官（1 个已实时解析的数字 `FilterUserIds`）、标准简历（`SendContent: ["2"]`）、7 天有效期（`ValidateDay: 1`，严禁误填为 7 导致枚举错位）、无对外邮件/短信/抄送（`NoticeMethod: []`、`CarbonCopyIds: []`、`CarbonCopyNoticeSetting: []`）、不推进阶段（省略 `ProcessId`/`BeforePhaseId`/`BeforeStatusId`，且严禁调用 `FilteResumeAndNextStateOperate`）**。
2. **动态元数据强门禁**：每次提交前必须拉取最新 `FilterResumePageDataV2?deviceType=pc`：
   - 若返回 `IsAutoNextPhase === true`，立即中止并向 HR 报告风险；
   - `MessageTemplate` 必须从本次实时响应的 `MessageTemplates` 按 `SelectedTemplateCode` 动态匹配，严禁硬编码历史模板。
3. **透明代办附言（`FilterPostscript`）**：支持最长 1000 字符的附言文本。由智能体自动发起业务筛选时，默认写入透明代办声明（使用当前真实操作人姓名，例如：`【HRBP智能体代办】本次筛选由HRBP智能体通过<操作人姓名>的北森账号发起，并非本人手工提交。请结合职位要求审阅简历，并在北森反馈筛选结果。`），除非 HR 明确要求自定义或不填附言；不得冒称已变更北森系统审计归属人。
4. **Quark 动态签名即时校验与熔断**：每次操作前向 `/quark/s/k` 与 `/quark/s/tp` 拉取新鲜策略并解密存放在内存 RAM，核验返回的 `uid`/`tid` 与当前登录会话一致；若服务端变更签名规则、策略解密失败或检测到 `hookOverride`，必须立即**熔断停止**，严禁继续发写请求。

### 5.5 异常降级与沟通规范

- **会话过期 / 风控 / 签名漂移降级**：私有引擎遇到 `401`/`403`/`412`、登录态失效、Quark 策略异常或网络超时，**0 重试秒停**；若是写请求超时/断连，严禁自动重发，必须先通过只读回读接口对账并将结果明确告知 HR；同时将「北森」状态灯置红，给出直达「北森」分区的重登引导。
- **不跨引擎越界兜底**：个人登录态过期时，**不得**擅自尝试用官方 OpenAPI `RecommendJob` 等无关接口冒充「发起业务筛选」。
- **极简 HR 业务沟通规范**：遵守 `presets/bots-team.json` 既有 5 条铁律——结论先行（默认 ≤ 5 行）、只说业务人话（不堆砌底层接口路径/参数/UUID，排障或对账时仅附必要业务单号）、无异常不报平安、不写冗余免责声明、结尾给出 1 句顺手业务建议。

---

## 6. 非功能性需求与安全合规护栏

| 维度 | 强制要求 |
| :--- | :--- |
| **本地持久化与文件权限** | 所有北森个人会话快照、OpenAPI Token 缓存与防重账本均落盘在用户主目录私有工作区（如 `~/.local/state/beisen-web/`、`~/.local/share/zhiyu-workbench/.workbench/`），目录权限强制 `0700`、敏感文件强制 `0600` 并使用原子临时文件替换（`wx` + `rename`），严禁写入任何 Git 项目目录。 |
| **单向 Cookie 桥接与零云端上传** | Electron 主进程仅提供 `readSessionSnapshot(lease, ['italent.cn'])` 只读接口，严禁暴露 `cookies.set` 等反向写入 API；Cookie 仅存于本机且绝不上传任何中继服务/云端/模型上下文；Quark 动态签名策略仅驻留内存 RAM，不落盘、不跨进程复用旧签名。 |
| **身份隔离与防越权** | 1. 严格区分「当前北森登录操作人 `operatorUserId`」与「目标筛选官 `screenerUserId`」，禁止混用或替填；<br>2. 保持 `@beisen` 与四平台寻聘专员、销售提成专员的工具边界清晰隔离；<br>3. 外部钉钉用人部门会话（`[DINGTALK_HM_SESSION]`）**硬性禁止**触发任何北森写操作（包括业务筛选与面试邀约）。 |
| **全链路日志与响应脱敏** | 工具返回、运行日志、异常报错与对话气泡中**严禁**出现北森 Cookie 原值、`quark_s` 完整签名 URL、`BEISEN_APP_KEY` / `BEISEN_APP_SECRET`、Bearer Token、面试评价文件免登录临时签名 URL，以及身份证号/银行卡号等候选人高敏隐私字段；仓库持续满足 `bash scripts/security-audit.sh` 0 告警。 |
| **幂等性与防重复提交** | 1. **业务筛选防重**：写前以 `SHA256(JSON.stringify([tenantId, applyId.toLowerCase(), screenerUserId]))` 在本地私有防重目录独占创建（`O_EXCL`）状态记录 `outcome_unknown`，请求返回后再更新为 `response_received`；不提供自动清空防重记录的绕过开关，未知状态必须先做双通道回读核对；<br>2. **固定时段面试防重**：调用 `ArrangeSingleInterview` 前先查 `GetInterviewsByApplyId` 核对同申请单是否已存在同时间段/同面试官未取消安排，避免重复约面；写请求超时或返回 `ACCEPTED_NEEDS_READBACK` 时禁止自动重试。 |
| **并发控制与性能** | 单北森账号维度采用串行互斥锁（参照 `ChannelCoordinator` 与 `OneShot` 机制），防止多任务或人机同时操作触发北森互踢；Webview 自动同步沿用防抖与冷却节流；OpenAPI 分页查询保留 `maxBatches` 上限与批次间隔限流（350ms），避免触发 `429`。 |

---

## 7. 可验证的验收标准（Acceptance Criteria）

| 编号 | 验收维度 | 可量化验证条件 |
| :--- | :--- | :--- |
| **AC-01** | 北森独立浏览器分区与白名单隔离 | DSH 桌面端补丁与插件加载后，点击「北森」入口可打开独立持久化分区 `persist:dsh-recruit-beisen` 并正常访问 `https://cloud.italent.cn`；主进程 `readSessionSnapshot` 仅允许读取 `italent.cn` 域下 Cookie（请求非白名单域名必须抛错拒绝），且全程不存在任何反向写 Cookie 接口或调用。 |
| **AC-02** | 单向 Cookie 快照与实时状态灯联动 | HR 在「北森」分区完成登录后，桌面端自动单向落盘 `0600` 会话快照并触发 `recruit-beisen-web` 实时验明；仅当真实在线核验通过后，「北森」导航磁贴与 `@beisen` 顶栏/「连接」页状态灯才亮**绿灯**并显示当前操作人信息；仅有本地磁盘文件但未在线验明或服务端已失效时，状态灯必须为**红灯**。 |
| **AC-03** | 会话过期检测、0 重试秒停与一键重登 | 模拟北森个人会话失效（Cookie 失效 / 服务端返回 `401` / `403`）时，`recruit-beisen-web` 立即 0 重试秒停并返回标准 `AUTH_EXPIRED` 类错误码，状态灯自动切红；点击「连接」页「前往北森重登」可直达北森登录页，重新登录后自动恢复绿灯。 |
| **AC-04** | Quark 签名底座与 6 个业务筛选接口闭环 | `recruit-beisen-web` 完整实现 2 个 Quark 接口（`/quark/s/k`、`/quark/s/tp`）与 6 个已验证业务筛选接口；离线单测覆盖策略 AES-256-CBC 解密、规范化 query/body、`quark_s` 签名一致性、`IsAutoNextPhase=true` 立即中止、禁止调用 `FilteResumeAndNextStateOperate`、以及透明代办附言校验。 |
| **AC-05** | 筛选官重名消歧与持久化防重护栏 | 调用 `GetUsersByKeywordWithoutAuth` 命中多位同名筛选官时，工具/专员必须暂停并列出消歧选项，严禁擅自任选或拿操作人 ID 顶替；对同一 `(tenantId, applyId, screenerUserId)` 二次发起时，本地 `0600` 防重账本必须拦截重复提交；模拟请求超时后状态记录停留在 `outcome_unknown` 且不自动重发。 |
| **AC-06** | 官方 OpenAPI Offer 写入代码级硬封禁 | 单元测试与集成测试验证：通过 `BeisenWorkflowService.callAction` 或 `recruit_beisen_call` 调用 `CreateOfferInfo`、`UpdateOfferInfo`、`SendOffer` 及任意 `workflow === 'offer' && write === true` 动作时，**即便同时传入 `executeWrite: true` 与 `confirmedByUser: true`**，仍 100% 拦截并返回 `BEISEN_OFFER_WRITE_HARD_BLOCKED`（0 网络请求）；同时 `GetOfferIdsByApplyIds` / `GetOfferInfos` 等 Offer 只读查询正常可用。 |
| **AC-07** | 日历查询与 HITL-2 固定时段面试邀约 | 在 `@beisen` 对话中可先调用 `Calendar/GetByOwnerAndTime`（校验 `< 30` 天窗口与 `Asia/Shanghai` 裸时间格式）返回面试官可用时段；发起带邮件/短信通知的 `ArrangeSingleInterview` 前，未传 `confirmedByUser: true` 必被代码门禁拦截并触发 HITL-2 确认卡片展示；HR 确认后携带 `confirmedByUser: true` 成功提交并自动回读 `GetInterviewsByApplyId` 核验。 |
| **AC-08** | 面试结果与评价自动回读及通过后收尾引导 | `@beisen` 可按需调用 `GetInterviewsByApplyId` + `GetEvaluationsByInterviewId` + `GetInterviewEvaluationFile` 自动整合候选人接受/签到状态、面试官结论与评语摘要（绝不泄露临时文件签名 URL）；当回读结论为「通过」时，回复末尾主动询问 HR 是否进入下一轮面试或线下谈薪/后续 Offer 流程，且不触发任何 Offer 写操作。 |
| **AC-09** | 安全合规审计与全链路脱敏 | 异常报错、工具输出、日志文件与会话快照测试验证零泄露（无 Cookie、无 `quark_s`、无 `BEISEN_APP_SECRET`、无 Bearer Token、无临时签名 URL）；外部钉钉会话无法触发任何北森写操作；执行 `bash scripts/security-audit.sh` 结果为 **0 findings**。 |
| **AC-10** | 范围红线防越界校验 | 确认仓库与运行时中**未引入**知遇筛选通过自动导入北森功能（保留至 Item #127）、未接入 BS-21 多时段自主约面与个人态 Offer 写入（保留至 Phase 2）；`presets/bots-team.json` 与 `presets/skills/beisen-flow-manual/SKILL.md` 已同步更新且无旧的「OpenAPI 可建/发 Offer」误导文案。 |

---

## 8. 风险、依赖与 Gate 1 决策项

### 8.1 风险与缓解措施

| 风险 | 影响 | 缓解策略 |
| :--- | :--- | :--- |
| 北森前端升级 Quark 签名规则或接口字段 | 导致 `recruit-beisen-web` 业务筛选接口报错或验签失败 | 严格实施运行时规则校验与 fail-closed 熔断，一旦 `rule` 变更或返回验签失败立刻 0 重试秒停并告警，绝不盲目重试；官方 OpenAPI 通道不受影响。 |
| HR 在外部浏览器与 DSH 北森分区同时登录触发互踢 | 个人会话失效频率升高 | 在「北森」分区与「连接」页提示建议日常在 DSH 内使用北森；采用人机互斥锁避免 AI 与 HR 并发请求；失效后支持一键快捷重登自动续桥。 |
| OpenAPI 与个人 Web 接口间的数据最终一致性延迟 | 发起业务筛选或面试邀约后瞬间回读可能短暂未见 | 明确禁止「查不到即自动重发」；采用本地持久化防重账本 + 退避回读（或明确回报未知态由人工复核）。 |
| 上游 DSH Desktop 补丁升级冲突 | `patches/dsh-desktop-recruiting-bridge.patch` 在升级上游 DSH 版本时需同步适配 | 补丁改动严格收敛在 `browser-guests.ts` 分区白名单正则与域名映射表两处极小增量，保持与四平台完全同构。 |
| OpenAPI 注册表资产文件打包路径差异 | `beisen-service.ts` 依赖 `assets/beisen/assets/data/recruitment_workflows.json` 与 `recruitment_readonly.json`，需确保发版打包脚本与开发态路径一致 | Stage 2 技术设计阶段明确资产校验与打包检查清单，避免离线或打包后缺文件。 |

### 8.2 前置依赖

1. **北森应用 OpenAPI 凭据**：运行环境已通过环境变量或本机 `beisen-openapi.env`（`0600`）配置有效的 `BEISEN_APP_KEY` / `BEISEN_APP_SECRET` 及租户对应接口权限（日历、面试、评价、Offer 只读）。
2. **HR 个人北森账号权限**：使用业务筛选功能的 HR 需具备对应招聘职位的操作权限（创建人或已共享协作者）。
3. **DSH Desktop 补丁构建环境**：应用 `patches/dsh-desktop-recruiting-bridge.patch` 更新桌面端构建以激活 `persist:dsh-recruit-beisen` 分区白名单。

### 8.3 待主人 Gate 1 拍板决策项

1. **【决策 1 · UI 阶段路由】**：本需求界面改动 100% 复用现有四平台浏览器分区与专员「连接」卡成熟组件（零新创视觉体系），**是否批准跳过 Stage 1.5 三模型 UI 比稿，直接进入 Stage 2 技术设计（Tech Spec）？**
2. **【决策 2 · 浏览器分区命名规范】**：代码库现有四平台与知遇分区均遵循统一正则 `persist:dsh-recruit-(zhiyu|liepin|boss|zhilian|51job)` 与 TypeScript 模板类型 `` `persist:dsh-recruit-${PlatformId}` ``。建议 Phase 1 正式分区名采用 **`persist:dsh-recruit-beisen`**（以保持类型与补丁完全同构，文档与 UI 简称为「北森分区」），请确认是否同意？（若需字面严格使用 `persist:beisen` 也可单独豁免适配。）
3. **【决策 3 · 业务筛选提交时的确认粒度】**：当 HR 在对话中已明确点名「候选人 + 目标职位 + 筛选官」且前置 3 项预检全部通过、无重名冲突时，业务筛选提交是否直接按 **Tier 2 受控执行**（带透明「HRBP智能体代办」附言，执行后双通道回读汇报），还是同样要求先弹出确认卡片等待二次确认？
4. **【决策 4 · 面试结果/评价回读触发方式】**：Phase 1 是否以「**HR 对话内按需查询 + 面试结束后定时轻量回读**」为主？如启用定时回读，建议默认间隔为面试结束 **2 小时后**检查一次（未出结果则当日下班前再补查一次，避免高频轮询），请确认是否符合预期。
