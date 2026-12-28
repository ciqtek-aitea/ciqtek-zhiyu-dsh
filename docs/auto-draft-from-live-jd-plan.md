# 在招岗位 JD 自动带入校准台起草初版 — 只读核查与 Stage 1 改造方案

> 状态：Stage 1 方案待确认（仅完成只读代码核查，业务源码 / 配置 / 测试 / `recruiting-skills` 零改动）  
> 目标：彻底解决一线 HR 痛点——「招聘渠道与 ATS 都填过岗位 JD 了，不想在校准台再手工重填一遍」，并打通 Bot 侧按需只读拉取单岗在招 JD 正文的能力。

---

## 0. 硬红线与架构约束确认

本方案严格遵守主仓 `AGENTS.md` 及本次专项 5 条硬红线：

1. **工具总数与权限隔离零膨胀**：严格保持 **59/59** 个 `recruit_*` 工具、`@xs tools.deny = 59/59` 及 59/59 严格 `outputSchema` 对齐；**不新增任何工具名**，仅通过扩展既有 `recruit_channel_jobs` 可选参数与内部宿主机服务解决。
2. **不回退 Item #817 Token 瘦身**：`recruit_channel_jobs` 默认列表调用（不传 `includeDescription: true`）**一字节不增**，继续保持 `<= 3KB` 紧凑返回；仅单岗显式拉取 JD 正文时受控返回 `<= 4KB`。
3. **四平台岗位写操作永久禁令（绝对红线）**：只允许 **100% 只读**拉取在招岗 JD 正文；继续强制向子进程注入 `RECRUITING_DISALLOW_BOT_JOB_WRITE=1` 并保留 `NodeCliRunner` 侧 `BOT_JOB_WRITE_SUBCOMMANDS` 静态封禁，严禁放开任何岗位发布/编辑/复制/上下架/删除能力。
4. **外部租户中性化**：方案对外部租户与内部租户完全通用，零硬编码内部公司名；北森只读岗位/需求仅作为内部租户（`configStore.getEnableBeisenSync() === true`）的可选补充源，外部租户自动跳过、零依赖、零报错。
5. **纯 `dist/` 热更与上帝文件瘦身**：Phase 1（方案 A）保持 `bin/desktop-startup.mjs`、`bin/schedule-rebind.mjs`、`services/relay-gateway/`、`apps/mobile/` 及上游 `recruiting-skills` **0 改动**；核心能力拆入独立服务模块 `live-job-description-service.ts`，确保 4 个上帝文件单次净增均远低于 150 行红线。

---

## 1. 四平台 + 北森只读拉取 JD 正文现状全盘点

基于对主仓与上游 `recruiting-skills`（只读核查 `packages/{boss,zhilian,liepin,51job}` 及 `packages/dsh-plugin-recruiting/assets/beisen`）的穿透代码审计，真实能力矩阵如下：

| 平台 / 来源 | 列表命令现状（是否含 JD 正文） | 现成单岗只读 JD 命令 | 底层只读接口与防写保证 | 实际返回 JD 字段 | Phase 1 是否需改 `recruiting-skills` | 关键边界与缺口 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **BOSS 直聘** | `recruit-boss jobs --online-only`（`GET /wapi/zpjob/job/data/list`）含 `jobId/title/city/status`，**不含 JD 正文** | **已有，直接可用**<br>`recruit-boss job description --workspace DIR --job-id <encryptJobId>` | 纯只读 `GET /wapi/zpjob/job/edit?encJobId=...`（绝不调 `POST /wapi/zpjob/job/save`）；位于 `READS`，**不受** `RECRUITING_DISALLOW_BOT_JOB_WRITE=1` 拦截 | `description.title`、`description.description`（完整 `postDescription`）、`lowSalary`、`highSalary`、`salaryMonth`、`degree`（字典码 `202~205`）、`experience`（字典码 `101/103~107`）；城市由在招列表补齐 | **否（0 改动）** | 宿主归一化层需将 BOSS `degree` / `experience` 字典码映射为可读中文（如 `203=本科`、`204=硕士`、`205=博士`、`104=1-3年`、`105=3-5年`、`106=5-10年`） |
| **智联招聘** | `recruit-zhilian jobs --states RELEASED`（`POST job/list`）仅基础职位信息，**不含 JD 正文** | **已有，直接可用**<br>`recruit-zhilian job detail --workspace DIR --job-number <jobNumber>` | 纯只读 `GET https://rd6.zhaopin.com/api/job/detail?jobNumber=...`（已标记 `live-read-verified-20261026`）；属 `apiRead`，**不受**写禁令拦截 | `response.data.detail`（完整 HTML JD 正文，去标签/`<br>→\n` 即得纯文本）、`response.data.compoundJob`（`jobNumber/jobTitle/state/minSalary/maxSalary/salaryMonths/salaryStructure/education/minYears/quantity`）、`response.data.addressList`（城市与办公地址） | **否（0 改动）** | CLI 自带 15 分钟 `job-detail` sidecar 缓存仅保存 `id/jobNumber/state`，**未缓存 `detail` 正文**；宿主侧必须独立缓存完整 JD 正文 |
| **猎聘** | `recruit-liepin jobs --online-only` 与 `job detail`（`ejobinfo.get-detail`）均**只返回状态/审核/权限，不含 JD 正文** | **已有（有边界）**<br>`recruit-liepin job template --workspace DIR --job-id <jobId>` | 纯只读 `POST /api/com.liepin.kuafu.ejobmanage.pc.ejobinfo.query.get-ejob-modify-info`（绝不调 `save-ejob-draft`/`update-ejob`）；**不受**写禁令拦截；`job-template` 已在 `LIEPIN_PACING_ACTIONS` 白名单内 | `sourceForm` 含：`ejobTitle`、`detailDutyQualify`（完整职责+要求正文）、`ejobMonthlysalary`（`[lowK, highK, months]`）、`detailEdulevel`（附 `choices.educationLevels` 对照表）+ `detailEdulevelTz`（统招）、`workYearLow/High`、`jobAddresses`（`dqName`+`ejobAddress`）、`detailTags/detailDept/detailIndustrys` | **Phase 1 否（0 改动即可覆盖本账号自建普通社招岗）**<br>Phase 2 可选优化 | **2 个真实边界**：① `packages/liepin/scripts/job-create.mjs` L103-112 硬校验仅允许**本账号自建**且**普通社招（`ejobTypeCode='0'`）**，共享岗/非普通岗返回 `JOB_OWNERSHIP_UNVERIFIED` / `LIEPIN_JOB_TYPE_UNSUPPORTED`；② 内部串联全量 `jobList({all:true})` + `jobDetail` + `jobEditorTemplate`（3 类请求 + 20~45s 节流），必须配长缓存，Phase 2 建议在 `recruiting-skills` 补轻量单岗只读命令 |
| **前程无忧（51job）** | `recruit-51job jobs` / `job list` 仅返回 `jobId/title/status/location`，**不含 JD 正文** | **接口已调但正文被裁（唯一缺口）**<br>`recruit-51job job detail --workspace DIR --job-id <jobId>` | 纯只读 `POST https://mallapi.51job.com/mall-portal/job/opr/get_info`（`{mark:'view', jobid}`）；**不受**写禁令拦截 | **核查发现**：`packages/51job/protocol/job-lifecycle.mjs` L97 用 `normalizeJobRecord(data)` 清洗响应，**丢弃了正文/薪资/学历/经验字段**，目前仅输出 `id/title/status/rawCodes/buttons/icons/facts` | **Phase 1 不改（显式返回 `descriptionAvailable: false` 并优雅降级）**<br>**Phase 2 需双仓联动补齐** | 需先用真实 51job 账号只读回放 `mall-portal/job/opr/get_info`（`mark:'view'`）确认实际响应键名，再在 `recruiting-skills` 扩展只读透出字段，执行 `node scripts/bundle-recruiting-cli.mjs` 对齐内嵌包与远端 `cli-runtime` |
| **北森（内部租户可选补充源）** | 仅 `configStore.getEnableBeisenSync() === true` 时启用；外部租户 0 调用跳过 | **已有只读 OpenAPI**<br>`BeisenWorkflowService.callAction` 下 `workflow='demand'` 已注册且经 `DATA_RETURNED` 实测验证的只读接口：`GetJobList`、`GetJobListByIds`、`GetJobListByCodes`、`GetJobAdList`、`GetRequirementWithCondition`、`GetRequirements` | 全量 `write: false`，走既有只读注册表与租户门禁（非内部域名自动关闭并 403） | 职位/招聘需求名称、部门、职责与任职要求描述、地点/学历/经验等；可作内部租户渠道 JD 缺失（如仅在 51job 在招）或显式补充时的事实源 | **否（0 改动）** | 仅在内部租户启用北森且能按职位名/编码**唯一精确匹配**在招职位时补充，严禁模糊拼错同名岗位；外部租户彻底隔离跳过 |

> **关键结论**：主力三大渠道（**BOSS、智联、猎聘自建普通岗**）+ 内部租户**北森**在 **Phase 1 无需改动 `recruiting-skills` 任何代码**即可直接打通；仅 **51job** 存在协议字段裁剪缺口（及猎聘共享岗/轻量化优化），放 Phase 2 走双仓联动补齐最稳妥、最快止痛。

---

## 2. Bot 侧打通方案（零工具膨胀 + 零回退 Token 瘦身）

### 2.1 新建独立宿主服务（遵守上帝文件只减不增红线）

新增 `packages/dsh-plugin-recruiting/src/host/services/live-job-description-service.ts`，统一负责：
1. **单岗只读拉取路由**：
   - `boss` → `cliRunner.channelJobDescription('boss', { jobId, workspaceDir, timeoutMs })` → `['job', 'description', '--job-id', jobId]`
   - `zhilian` → `['job', 'detail', '--job-number', jobId]`
   - `liepin` → `['job', 'template', '--job-id', jobId]`
   - `51job` → Phase 1 不发无效重试请求，直接返回结构化 `{ descriptionAvailable: false, unavailableCode: 'PLATFORM_JD_TEXT_NOT_YET_SUPPORTED', unavailableReason: '前程无忧当前只读详情接口暂未透出 JD 正文字段（待下阶段双仓补齐）' }`
2. **跨平台字段归一化 + PII 脱敏**：输出统一结构 `NormalizedLiveJobDescription`：
   - `platform`、`accountId`、`jobId`、`title`、`city`、`salaryText`、`educationText`、`experienceText`、`department`、`tags`、`descriptionText`（纯文本，去 HTML、脱敏手机号/邮箱/外链、硬截断上限 `2,600` 字符）
   - `descriptionAvailable: boolean`、`unavailableCode?`、`unavailableReason?`
   - `source: 'channel_live' | 'beisen_fallback'`、`sourceCommand`、`cached: boolean`、`fetchedAt`
3. **按 `(platform, accountId, jobId)` 本地 0600 缓存 + 并发 Single-Flight + 单岗错误隔离**（详见第 4 节）。
4. **内部租户北森只读补源**（可选）：仅在 `configStore.getEnableBeisenSync() === true` 且渠道 JD 不可用/未命中在招渠道岗时，按精确岗位名查询北森近阶段在招职位（`GetJobList` / `GetJobAdList` + 短缓存），仅在**唯一精确命中**时返回北森 JD；外部租户严格短路跳过。

### 2.2 扩展既有 `recruit_channel_jobs` 参数（保持 59/59 工具数）

涉及 3 个宿主文件的最小薄接线（每文件净增约 `+25 ~ +55` 行，远低于 150 行上限）：

1. **`packages/dsh-plugin-recruiting/src/host/services/node-cli-runner.ts`**：
   - 新增薄方法 `channelJobDescription(platform, { jobId, workspaceDir, timeoutMs })`，**硬编码白名单**仅构造上述 3 条只读命令数组并走 `runChannelCommand`（自动继承 `RECRUITING_DISALLOW_BOT_JOB_WRITE=1`、`BOT_JOB_WRITE_SUBCOMMANDS` 拦截、同槽 FIFO 互斥锁与超时控制）。
2. **`packages/dsh-plugin-recruiting/src/host/tools.ts`**：
   - `channelJobsInputSchema` 仅新增 3 个可选字段：
     - `jobId?: string`（目标单个在招职位 ID / `jobNumber`）
     - `includeDescription?: boolean`（默认 `false`）
     - `refreshDescription?: boolean`（可选，默认 `false`，强制绕过缓存重拉，受 5 分钟单岗冷却约束）
   - **防批量扫全岗硬门禁**：若 `includeDescription === true` 但未传非空 `jobId`，直接拒绝并报 `JOB_ID_REQUIRED_FOR_DESCRIPTION`（明确提示「单次仅允许传 1 个 jobId 只读拉取 JD 正文，禁止批量拉取全部在招岗位」）。
   - 当 `includeDescription === true && jobId` 时，调用 `liveJobDescriptionService.getSingleJobDescription(...)`，同时附带该岗既有校准台提示词状态（`hasPrompt / calibrationStatus / version / promptCharCount`），无需再拉整表。
3. **`packages/dsh-plugin-recruiting/src/host/dsh-plugin.ts`**：
   - 在 `recruit_channel_jobs` 的 `parameters` 同步声明上述 3 个可选参数；`output.schema` 继续复用 `CLI_RESULT_OUTPUT_SCHEMA`（**59/59 工具数与严格 Schema 零变动**）。
   - `projectRecruitingJobsOutput` / `renderChannelJobsCompact` 增加单岗 JD 模式分支：
     - **默认列表模式**（`includeDescription !== true`）：100% 沿用 Item #817 紧凑投影，保持 **`<= 3KB`**；
     - **单岗 JD 模式**（`includeDescription === true`）：仅输出该 1 个岗位的归一化 `jobDescription` 对象，对 `descriptionText` 与总序列化体做双保险裁剪，**硬性保证单岗返回 `<= 4KB`**。
   - **权限与外部会话检查**：
     - `@zp`、`@boss`、`@zhilian`、`@liepin`、`@job51` 在 `role-tool-profile.ts` 中均已拥有 `recruit_channel_jobs`，`@zp` 同时拥有 `recruit_job_prompt_save`，`@xs` 继续 59/59 全禁——`role-tool-profile.ts` 与 `commission-isolation.ts` **0 改动**；
     - 外部钉钉会话（`[DINGTALK_HM_SESSION]`）仅在 `jd_clarify` 需求澄清场景放行 `includeDescription: true`（其余外部场景拒绝拉取 JD 原文），兼顾安全与用人部门澄清体验。

### 2.3 Bot 话术与 Item #803 拦截联动

同步精简更新 `presets/skills/zp-dispatch-playbook/SKILL.md`、四平台 `*-cli-manual/SKILL.md` 及 `calibration-truth-gate.ts` 的 `actionCueZh` 提示：
- 当 HR 说「帮我把某个在招岗建进校准台」或 Item #803 触发 `JOB_PROMPT_REQUIRED_BEFORE_SOURCING` / `JOB_PROMPT_INCOMPLETE_BLOCKED` 时：
  1. `@zp` 直接调用 `recruit_channel_jobs({ platform, account?, jobId, includeDescription: true })` 一步拿到该岗真实在招 JD 原文（内部租户若渠道缺正文且启用北森，可顺带调北森只读职位详情补充）；
  2. `@zp` 基于真实 JD 起草符合 Item #803 规范（`>= 200` 字 + 核心硬门槛 + 检索单短词 + 通用排除项与「请 HR 补充排除公司/细分红线」提示）的初版标准，调用 `recruit_job_prompt_save(..., calibrationStatus: 'draft')` 落入校准台草稿并把摘要发给 HR 确认/微调定稿；
  3. 各平台专员（`@boss` / `@zhilian` / `@liepin` / `@job51`）亦可一键拉出在招 JD 原文回传给 `@zp` 或 HR。

---

## 3. 校准台侧「自动带入在招 JD 起草初版」方案对比（方案 A vs 方案 B）

### 3.1 核查到的现有校准台关键事实

1. 桌面端主校准台抽屉 `src/client/components/CalibrationDiffDrawer.tsx`（L1615-1626、L3071-3085）与弹窗 `JobPromptsModal.tsx`（L583-595）**已经内置「AI 起草 / AI 润色」按钮**，统一请求 `POST /api/recruiting/job-prompts/generate`。
2. **重要发现**：`CalibrationDiffDrawer.tsx` 调用 `onGeneratePrompt` 时目前只传了 `{ jobTitle, platform, currentPrompt, extraHint }`，**未传 `jobId` 与 `accountId`**（且主画像默认 `platform: 'all'`）；`JobPromptsModal.tsx` 传了 `jobId`，未传 `accountId`。
3. 手机端（`apps/mobile/`）当前仅接入了列表/保存/纠偏 Diff/回滚 4 个接口（`mobile-job-prompts-handler.ts` L853-875），**尚未接入 `POST /job-prompts/generate`**。
4. 桌面端 `dist/` 热更包（`scripts/mount-plugin-into-dsh.sh`）同时包含 `dist/index.js`（宿主机后端）与 `dist/client.js`（桌面端 React UI），两者均不触碰 `bin/` 与 `services/relay-gateway/`。

### 3.2 方案 A（推荐：纯后端 `dist/` 热更、零界面改动、最快当天上线）

1. **宿主机自动在招 JD 解析与注入**（改动 `http-api.ts` + `job-prompt-generator.ts` + 新建 `live-job-description-service.ts`）：
   - 当桌面端校准台点击既有「AI 起草 / AI 润色」（哪怕 `extraHint` 与 `currentPrompt` 全为空！）调用 `POST /api/recruiting/job-prompts/generate` 时：
     - **目标岗自动定位（零前端改动也能精准命中）**：
       - 若请求已带 `jobId`（如 `JobPromptsModal`）：直接按 `(platform, accountId?, jobId)` 拉取该在招岗 JD；
       - 若请求未带 `jobId` 或 `platform === 'all'`（当前 `CalibrationDiffDrawer` 默认路径）：宿主机自动在 `jobPromptStore.listAvailableJobs()` 中按规范化岗位名匹配状态为 `active` 的在招渠道岗，按「**已有本地缓存优先 → 已登录且无风控暂停 → 渠道优先级 `boss > zhilian > liepin > 51job`**」**仅选 1 个主源**只读拉取（不并发扫全平台！）；
       - 若为内部租户（`getEnableBeisenSync() === true`）且上述渠道均无法取得正文（如仅在 51job 在招或渠道未登录），自动尝试按岗位名唯一精确匹配北森在招职位作为补充源（外部租户自动跳过）。
     - **权威事实注入与 Item #803 完整度兜底**：
       - 将拉取到的在招 JD（职位名、城市、薪资、学历、经验、岗位职责与任职要求原文）作为权威事实源注入 `JobPromptGenerator` Prompt，明令不得编造未出现的硬性条件；
       - 在生成阶段校验 Item #803 质量规则（`assessJobPromptQuality`：`>= 200` 有效字数 + 核心硬门槛 + 检索短词 + 明确排除项与「请 HR 按需补充排除公司/团队偏好红线」占位引导），确保生成草稿可直接通过保存与开跑校验；
     - **零前端改动下的来源标注**：
       - API 响应向后兼容新增可选字段 `jdSource?: { applied, source, platform, jobId, cached, fetchedAt, summaryZh, fallbackReason? }`；
       - 同时在生成的草稿顶部附带一行可编辑来源标注（如 `【已自动读取 BOSS直聘 在招 JD 起草，请核对补充排除公司/细分红线后保存】`），让 HR 在现有界面无需任何前端改动就能一眼确认「已自动带入真实 JD」。
     - **优雅降级**：若目标平台未登录/风控暂停/排队忙/猎聘共享岗/51job 暂不支持，**永不报错阻断生成**，自动退回原有纯岗位名 + `extraHint` 起草，并在响应与草稿首行如实注明未读到在招 JD 的原因。
2. **可选微增项（方案 A+，仍属纯桌面 `dist/` 热更，不增按钮、不需原型评审）**：
   - 若希望体验更干净，仅在 `CalibrationDiffDrawer.tsx` 与 `JobPromptsModal.tsx` 追加 ~30 行无布局改动透传：把当前选中岗的 `jobId` / `accountId` 传给 `generateJobPrompt`，并把「已自动读取 `<平台>` 在招 JD 起草」展示在现有 `infoMsg` 状态条（而非写进正文首行）。仍 0 新增控件、0 手机端改动、0 `bin/` 改动。

### 3.3 方案 B（全栈增强：后端 + 桌面端/手机端新增独立「从在招 JD 一键起草」按钮）

在方案 A 基础上，额外补齐桌面端与手机端显式交互：
- **桌面端（`CalibrationDiffDrawer.tsx` + `JobPromptsModal.tsx`）**：新增独立「从在招 JD 一键起草」按钮、渠道来源状态胶囊（展示来源平台/缓存时间/一键刷新按钮）与原文折叠预览。
- **手机端（`mobile-job-prompts-handler.ts` + `apps/mobile/` Flutter）**：新增 `POST /recruiting-mobile/job-prompts/generate` 路由（`services/relay-gateway/` 通用透传无需改动），在手机端校准台详情页新增一键起草入口、加载态与 22px 护栏确认流。

### 3.4 方案 A vs 方案 B 综合对比

| 维度 | 方案 A（推荐：纯后端 `dist/` 热更） | 方案 A+（后端 + ~30 行桌面静默透传） | 方案 B（全栈：桌面 + 手机新增一键按钮） |
| :--- | :--- | :--- | :--- |
| **解决核心痛点（免手工重填 JD）** | **100% 解决**（点现有「AI 起草」或找 `@zp` 均自动读在招 JD） | **100% 解决**（且多账号同名岗更精准、状态条更清爽） | **100% 解决**（入口更显性、支持手动点刷新 JD 与手机端起草） |
| **桌面端前端改动** | **0 行** | ~30 行（无新按钮、无布局变化） | ~250–350 行（新按钮、状态胶囊、预览/刷新交互） |
| **手机端 / `relay-gateway` 改动** | **0 改动** | **0 改动** | `mobile-job-prompts-handler.ts` + Flutter 4~5 文件（需重打手机端包） |
| **是否需走 UI 原型确认 & Visual QA** | **否** | **否** | **是**（新增桌面/手机交互组件须原型确认 + 模拟器/真机 QA） |
| **热更安全性（`bin/` 零改动）** | 纯 `dist/` 热更，0 回滚风险 | 纯 `dist/` 热更，0 回滚风险 | 桌面走 `dist/` 热更，**手机端需独立发版** |
| **是否改动 `recruiting-skills`** | **Phase 1 无需改动**（BOSS/智联/猎聘/北森即通） | **Phase 1 无需改动** | 同左；若同时补齐 51job 则需双仓联动 |
| **预估工期** | **0.5 ~ 1 天（当天可上线）** | **1 天（当天可上线）** | **2.5 ~ 3.5 天（含 UI 原型、Flutter 发版与 QA）** |

> **推荐落地节奏**：**先上方案 A（或 A+）当天止痛**，把 BOSS / 智联 / 猎聘（自建普通岗）+ 内部北森 + `@zp` 一步起草全打通；待实际使用一周收集一线反馈后，再决定是否启动 Phase 2（51job 双仓补齐 + 猎聘轻量只读 + 手机端一键起草）。

---

## 4. 防风控、缓存与防封设计

1. **严禁批量扫全量岗位 JD**：
   - Bot 工具 `recruit_channel_jobs(..., includeDescription: true)` 强制校验非空单 `jobId`，缺 `jobId` 直接参数拒绝（`JOB_ID_REQUIRED_FOR_DESCRIPTION`）。
   - 校准台自动起草每次请求**严格最多拉 1 个目标岗、1 个最佳渠道源**，绝不并发请求多平台，也不在列表刷新时后台批量预取全量岗位 JD。
2. **本地持久化长缓存（0600 + 原子写 + 隔离测试目录）**：
   - 文件路径：`<workbenchDir>/cache/live-job-descriptions.json`（由 `ConfigStore` 托管，Vitest 自动隔离在 `os.tmpdir()`，保证宿主机零污染）。
   - 缓存键：`(platform, normalizedAccountId, jobId)`。
   - **TTL 分级**：
     - BOSS / 智联正常在招 JD：**12 小时**（覆盖一个完整工作日，极低频）；
     - 猎聘正常在招 JD：**24 小时**（因 `job template` 内部含 3 步接口与 20~45s 节流，长缓存显著降频提速）；
     - 确定性不可用结果（如 51job 暂不支持、猎聘共享岗/非普通岗）：**10 分钟**负面短缓存，防 Bot/UI 反复重试空打；
     - 显式 `refreshDescription: true` 叠加 **单岗 5 分钟最小冷却**，防误触高频刷接口。
   - **In-Flight Single-Flight**：同键并发请求合并复用同一个进行中的 Promise，零重复请求。
3. **单账号严格串行与“不抢占、不顶风控”原则**：
   - 所有只读 JD 拉取经 `ChannelSessionCoordinator.runWithPlatformMutex(slotKey)` 与 `NodeCliRunner.runChannelCommand` 串行排队，并服从各平台 CLI 原生进程锁与节流（BOSS pacing / 智联 pacing / 猎聘 20~45s 随机节流），绝不与同账号在跑寻源/收件并发发包。
   - **健康前置门禁**：拉取前先读本地账号槽位状态——若账号处于 `logged_out`、`paused_risk`、`intervention_required`、`manual_human_takeover` 或该平台已在设备禁用，**0 网络直接跳过并优雅降级**，绝不顶着风控/未登录状态碰平台。
   - **有界排队与超时**：校准台前端起草路径设定排队宽限（如 8s）与单岗执行超时（BOSS/智联 20s、猎聘 45s），超时或锁忙直接平滑降级，不拖死前端按钮也不阻塞后台寻源。
4. **单岗异常只跳过单岗、永不锁整号（遵循引擎三铁律）**：
   - 单岗 JD 拉取超时、返回空正文、解析异常或猎聘单岗权限受限时，仅返回该岗 `descriptionAvailable: false` 并优雅降级，**严禁**置整号 `write_blocked` 或中断同账号其他在招岗任务；仅真实 401/官方风控沿用既有权威分类处理。
5. **只读命令白名单硬约束**：
   - `channelJobDescription` 仅映射 `['job','description']`（BOSS）、`['job','detail']`（智联）、`['job','template']`（猎聘）3 条纯只读命令，且全程强制携带 `RECRUITING_DISALLOW_BOT_JOB_WRITE=1`，永无写风险。

---

## 5. 测试与门禁验收计划（开工后必跑）

1. **新增单测（隔离 `os.tmpdir()`，宿主机零变动）**：
   - `tests/live-job-description-service.test.ts`：覆盖 BOSS/智联/猎聘正常解析与字典码翻译、51job 明确降级、猎聘共享岗/非普通岗单岗隔离不锁号、12h/24h 缓存命中与 5min 强制刷新冷却、Single-Flight 并发合并、风险/未登录槽位 0 网络跳过、内部租户北森精确补源与外部租户 0 调用隔离、PII 脱敏与 `<= 4KB` 裁剪。
   - `tests/channel-jobs-description.test.ts`：验证 `recruit_channel_jobs` 默认列表仍 `<= 3KB`、传 `includeDescription: true` 缺 `jobId` 硬拒绝、单岗返回符合 `CLI_RESULT_OUTPUT_SCHEMA` 且 `<= 4KB`、工具总数 59/59 与 `@xs tools.deny = 59/59` 不变。
   - `tests/job-prompt-generator-live-jd.test.ts`：验证 `POST /api/recruiting/job-prompts/generate` 空 `extraHint` 时自动带入渠道在招 JD 起草且通过 `assessJobPromptQuality`（`>= 200` 字 + 核心要求 + 排除项占位），以及拉取失败时平滑降级不报错。
2. **必跑发布门禁**：
   - `node scripts/pre-release-gate.mjs --mode hotfix-dist --fast`（含 `tsc` + Vite 构建 + ESLint 0 告警 + `security-audit.sh` 0 发现 + `bin/` 防回滚校验 + 上帝文件行数增量检查 + Vitest）
   - 合并前补跑 `--full` 与 `npm --prefix packages/dsh-plugin-recruiting run eval`。

---

## 6. 待主人拍板确认的 2 个决策点

1. **首期范围选择**：直接按 **方案 A（0 前端改动，最快 0.5~1 天热更上线）**，还是按 **方案 A+（附 ~30 行桌面校准台静默透传 `jobId/accountId` + 状态条显示来源，同样纯 `dist/` 热更、1 天上线）**，或直接一步到位做 **方案 B（含桌面新按钮 + 手机端发版，2.5~3.5 天）**？
2. **51job 缺口排期**：是否先按本方案 Phase 1 零改 `recruiting-skills` 立刻上线（BOSS/智联/猎聘/北森先全通，51job 明确提示降级），Phase 2 再用真实 51job 账号回放 `mall-portal/job/opr/get_info` 走双仓联动补齐 51job 与猎聘轻量只读命令？
