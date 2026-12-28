# 标准寻聘 5 步流水线与「校准台唯一真源」产品升级简版方案

> **阶段定位**：Mini-SDLC 方案确认阶段（100% 只读设计，未改动任何源码/测试/配置）  
> **立项来源**：Item #803 · 基于 2026-12-28 六台 HR 设备核心流程全量审计实证（`hr-devices-core-workflow-audit-2026-12-28.md`）  
> **适用仓库**：`ciqtek-zhiyu-dsh`（核心改动收敛于 `packages/dsh-plugin-recruiting` + `presets/`）

---

## 一、核心原则与 UI Flag 判定

### 1.1 核心产品定位与红线边界
1. **做硬标准流程、交由 HR 自由使用、不搞保姆式无限兜底**：产品把「校准标准 → 清旧件 → 精准搜人 → 原件入台直推 → 定时稳态收口」5 步做顺、做硬；不替 HR 脑补缺失岗位标准，不替 HR 瞎猜无归属旧附件的岗位，也不为个别设备写临时兜底逻辑。
2. **租户绝对中性、零硬编码公司名**：严禁把任何具体公司名（如生态关联公司、客户或租户公司名）硬编码进插件通用代码；所有“排除公司 / 关联公司避让 / 硬排除项”统一作为**岗位标准通用字段**由 HR 在校准台自行维护，天然 100% 兼容外部租户，严守 `src/shared/tenant.ts` 与 `item-671-external-tenant-isolation.test.ts` 零泄漏红线。
3. **纯 `dist/` 热更 + `59/59` 工具数守恒 + 拒绝堆高上帝文件**：
   - 严守 `bin/desktop-startup.mjs` 与 `bin/schedule-rebind.mjs` **0 字节 diff**（免重打签名 DMG、防静默回滚）；
   - 工具总数严格维持 **`59/59`** 及 `@xs tools.deny 59/59`（通过扩展既有工具入参/出参闭环，**不新增工具名**）；
   - 零改动上游 `recruiting-skills`（`packages/{liepin,51job,boss,zhilian}` 全部 0 改动）；
   - 6 项核心能力全部抽离为独立 Service 模块并配单测，4 个上帝文件（`dsh-plugin.ts`、`tools.ts`、`node-cli-runner.ts`、`channel-coordinator.ts`）仅做薄接线，单文件净增严格 `< 120` 行。
4. **绝不引入过度拦截**：不设人为总时长上限（无 20 分钟墙）；单笔结果不明永不升级为整号锁死；缺画像门禁绝不误拦纯收件查信、回聊或下载已有附件。

### 1.2 UI Flag 判定：**无新 UI 界面改动，免 Stage 1.5（默认推荐）**

经逐一核查桌面端前端组件（`JobPromptsModal.tsx`、`ReviewWorkbench.tsx`、`CalibrationBar.tsx`、`RecruitingReviewTab.tsx`）与手机端（`apps/mobile`），本升级 **100% 可在后端引擎、工具契约、守卫策略与总控编排层闭环**：

| 涉及交互 | 现有界面复用方式 | 是否需改 UI |
| :--- | :--- | :---: |
| 校准台主画像编辑 / 完整度与防覆盖报错 | `PUT /api/recruiting/job-prompts/:jobKey`（`http-api.ts:3160`）已将 `JobPromptStore.upsert` 报错直传至 `JobPromptsModal.tsx` 错误横幅；主画像文本框天然支持编写「排除公司 / 排除项」段落 | **否** |
| 聊天要求沉淀草稿 & 缺画像拦停引导 | 通过 Bots 主对话由 `@zp` / 专员用 2–3 行业务人话引导确认并写回校准台 | **否** |
| 旧消息静默清理确认 / 定时收口提醒 | 沿用 `@zp` 对话式「先预览清单 → HR 回确认 → 执行」既有交互模式 | **否** |
| 手机端审阅台 / 知遇直推 | 后端回绑真实 `jobKey` 后手机端自动生效，0 客户端改动 | **否** |

> **可选小增强（供主人拍板，默认不纳入首版以省去 Stage 1.5）**：如希望在桌面端 `JobPromptsModal.tsx` 编辑框下方增加 1 个「排除公司（逗号分隔）」独立输入框与 1 行完整度提示条（改动仅限 `JobPromptsModal.tsx` ~45 行，手机端 0 改动），可另立小项或走轻量 UI 确认；**推荐首版 0 UI 改动直接发纯引擎热更**。

---

## 二、5 步标准寻聘流水线改造设计

```mermaid
flowchart LR
  S1["Step 1: 校准台真源门禁<br/>缺/残/冲突拦寻源 · 放行收件<br/>聊天沉淀草稿 · 排除项与反凑数"]
  S2["Step 2: 存量旧信沉降<br/>历史无回复静默归档不发废话<br/>智联幽灵挂账自动沉降"]
  S3["Step 3: 硬条件自动切片搜人<br/>限离职/学历优先预切片<br/>大池裸搜强纠偏防空转"]
  S4["Step 4: 收件回绑与直读隔离<br/>消灭 unassigned-inbox 救活 autoPush<br/>下载直出脱敏正文 · 分页消 spill · 堵本地绕路"]
  S5["Step 5: 定时收口与断网补跑<br/>新定时统一走 @zp 总控<br/>纯断网 0 步失败 15m 补跑 1 次"]
  S1 --> S2 --> S3 --> S4 --> S5
```

---

### Step 1：校准台唯一真源前置门禁 + 防重名/残缺 + 聊天要求沉淀引导 + 反凑数底线

- **现场实证根因**：韦笑兰 47 次、陈锦 8 次（昨日 101 次）、无锡首轮 13 次 `JOB_PROMPT_MISSING_HIGH_RISK` 仅告警不拦截导致空画像裸奔；传感 51 份 active 画像中 18 岗重名、17 份 `<300` 字（91 字残缺 `calibrated` 直接覆盖详细草稿，诱发 6/6 零核磁放水）；明文排除项被无视（电磁岗 4/4 打纯电机）、凑目标数硬打无编程技工、误打关联公司。
- **目标文件与新增模块**：
  - **新增**：`packages/dsh-plugin-recruiting/src/host/services/calibration-truth-gate.ts`（完整度评估、重名冲突判定、主动寻源前置门禁）+ `tests/calibration-truth-gate.test.ts`
  - **修改**：`src/shared/types.ts`、`src/shared/schemas.ts`（`JobPromptRecord` / `upsertJobPromptInputSchema` 增加可选通用字段 `excludedCompanies?: string[]`）、`src/host/services/job-prompt-store.ts`、`src/host/services/candidate-hard-redline.ts`、`src/host/tools.ts`（薄接入）、`src/host/dsh-plugin.ts`（`recruit_job_prompt_save` 参数扩展与系统提示词）、`presets/skills/zp-dispatch-playbook/SKILL.md`、`presets/zhiyu-recruiting/AGENTS.md`
- **行为契约**：
  1. **画像健康度基线与主动寻源前置门禁（精准拦截、绝不误拦收件）**：
     - 完整画像判定（`assessJobPromptQuality`）：去空白有效字符 **`>= 200` 字**，且包含核心岗位要求 + 明确排除项/硬门槛语义（通用词表匹配，零租户词汇）。
     - **拦截范围（仅主动寻源与主动外发）**：`recruit_channel_recommend`、`recruit_channel_search`（排除 `schemaOnly: true` 与 `localOffset > 0` 本地续评）、`recruit_channel_greet({ execute: true })`。
     - **100% 放行范围**：`recruit_channel_inbox`、`recruit_channel_conversations`、`recruit_channel_history`、`recruit_channel_attachments`、`recruit_channel_download`、`recruit_channel_accept_attachment`、`recruit_channel_resume`、`recruit_channel_send`（回复已有会话）、`recruit_channel_jobs`、`recruit_channel_quota`、`recruit_calibration_*`、`recruit_job_prompt_*` **一律不受此门禁阻断**。
     - **分级门禁规则**：
       - 缺失画像 → 0 网络硬拒 `JOB_PROMPT_REQUIRED_BEFORE_SOURCING`；
       - 命中残缺画像（`<200` 字或无排除项/核心要求，含残缺 `calibrated`）→ 0 网络硬拒 `JOB_PROMPT_INCOMPLETE_BLOCKED`；
       - 同槽位同规范化岗位名存在 >=2 份**均完整但内容实质冲突**的 active 画像 → 0 网络硬拒 `JOB_PROMPT_DUPLICATE_CONFLICT`（若仅是“1 份完整 + 1 份短残缺”，读取层自动选完整版并附告警，不阻断工作）；
       - **放行完整 `calibrating` 草稿**：只要完整度达标，未定稿状态仍可正常进行新岗首轮 5–10 人小批量试跑校准（同时保留 `autoPush` 仅限 `calibrated` 的安全阀），避免卡住新 HR 起步。
       - 所有拦截均返回业务大白话 `actionCueZh`，引导 HR 直接把要求发给 `@zp` 沉淀入台或在校准台补齐后再开跑。
  2. **`JobPromptStore` 同槽同岗强去重 + 防残缺覆盖 + 存量安全读优先级**：
     - **写入去重**：`upsert()` 在 `(platform, accountId, normalizedJobTitle)` 维度检测同岗记录——除非 `hasDistinctRecruitmentTracks()` 证实属于不同招聘通道（如社招 vs 校招）且各自带不同 `jobId`，否则归并到同一规范 `jobKey`（传真实 `jobId` 时自动吞并历史无 `jobId` 的简称/标题草稿并保留全部 `revisions`）；
     - **防残缺覆盖**：当原记录有效字数 `>= 200`，新写入 `< 200` 字或长度骤降 `>65%` 且丢失排除项语义时，或试图将 `<200` 字/缺排除项文本保存为 `calibrated` 时，抛出 `JOB_PROMPT_SHORT_OVERWRITE_BLOCKED` / `CALIBRATED_PROMPT_INCOMPLETE`（仅人工 HTTP API 显式传 `confirmShrink: true` 可逃生，Bot 工具路径默认禁用）；
     - **存量脏库读优先级**：`resolveForJob()` 与 `listResolvedActivePromptsSync()` 改为按 **`完整画像(>=200字且含排除项) > calibrationStatus(calibrated > calibrating > draft) > updatedAt`** 择优，立即保护传感等存量设备不再被 91 字残缺版误覆盖。
  3. **聊天要求自动沉淀校准台草稿（不增工具）**：
     - 扩展 `recruit_job_prompt_save` 参数：新增可选 `excludedCompanies?: string[]`（最多 50 项，单条 2–60 字）与 `updateMode?: 'replace' | 'merge_chat_requirement'`（增量融合 HR 对话新要求，自动写入 `calibrating` 修订版并留存前一版 `revisions` 支持一键回滚）；
     - 在系统提示词与 `@zp` 调度手册固化：HR 在聊天里提出任何新门槛/排除要求时，必须先调 `recruit_job_prompt_save` 沉淀进校准台草稿并用 2 行业务人话请 HR 确认，禁止只留在对话记忆里直接开跑。
  4. **通用排除公司/硬门槛代码红线 + 反凑数底线**：
     - `candidate-hard-redline.ts` 新增两类 0 网络硬校验（均基于校准台通用字段/文本确定性解析，**未知信息绝不误杀，零公司名硬编码**）：
       - `excluded_company_matched`：读取 `JobPromptRecord.excludedCompanies` 及主画像文本中的「排除公司 / 关联公司 / 竞对黑名单 / 不挖」段落，规范化比对候选人工作经历公司名（过滤 `<3` 字短词防误伤），命中即 0 网络拦截打招呼；
       - `education_below_minimum`：若校准台明确要求「仅博士 / 仅硕士及以上 / 本科及以上」且简历最高学历明确低于该门槛，0 网络拦截打招呼；
     - 在 `recruit_channel_greet` 描述、错误回执及系统提示词中固化 **宁缺毋滥 / 反凑数底线**：严禁为凑目标打招呼数放宽排除项或对“在职但硬要求离职 / 缺关键技能证据”的人选先打招呼再问，达标不足时如实回报“本轮仅找到 X 位达标人选，未放水凑数”。

---

### Step 2：BOSS/全平台存量旧消息安全静默清理 + 智联历史幽灵挂账自动沉降

- **现场实证根因**：无锡 Sara 逐条回复 + 标已读清理 500 条历史旧未读耗时 **105.1 分钟 / 166 步**（其中 `send` 礼貌废话占 44.5 分钟、`mark_read` 占 20.1 分钟）；蔡梦晴 13 份 11 月空会话幽灵挂账每轮重扫撞 `SESSION_HISTORY_UNAVAILABLE` / `MISSING_USER_ID`；传感 `杨*` BOSS 待接受锁卡 5 轮反复报错。
- **目标文件与新增模块**：
  - **新增**：`packages/dsh-plugin-recruiting/src/host/services/inbox-stale-settler.ts`（历史旧会话静默沉降 + 幽灵挂账自动收敛策略）+ `tests/inbox-stale-settler.test.ts`
  - **修改**：`src/host/services/inbox-reconcile-store.ts`、`src/host/services/inbox-reconciler.ts`、`src/host/tools.ts`（`recruit_channel_history` / `recruit_channel_attachments` 失败态记账）、`src/host/dsh-plugin.ts`（扩展 `recruit_ops_control` action，**不增工具**）
- **行为契约**：
  1. **历史无回复旧会话安全静默沉降（严守拟人节流、不并发、不逐条发礼貌话）**：
     - 扩展 `recruit_ops_control` 增加 action `settle_stale_inbox_backlog`（默认 `confirmedByUser: false` 先返回预览统计，获 HR 确认后传 `confirmedByUser: true` 执行）：
       - **L1 零网络本地静默归档（默认，0 平台请求、瞬时完成）**：筛选 `lastSeenMsgTimeMs` 超过 `staleDays`（默认 `14` 天，范围 `7–90` 天）的历史旧未读/无回复会话，**严格豁免**：① 近 72 小时有新互动；② 属于在招岗且存在未下载显式附件卡片或 `pending_accept`；将其在 `InboxReconcileStore` 置为 `replyTriageState: 'stale_archived'` 并记录 `staleArchivedAtMs` 水位线。后续 `reconcile` 自动过滤，**若对方在水位线后发来任何新消息立即自动唤醒**（零漏新信）。
       - **L2 可选限额静默消红点（`syncPlatformRead?: boolean`，默认 `false`）**：如 HR 希望同步消平台红点，单批硬限 `<= 20` 条，严格串行调用现有 `cliRunner.channelMarkRead`（复用内置 BOSS 8–15s / 智联 15–30s 拟人节拍与停机保护，**绝不并发、绝不调用 `send` 发礼貌消息**），未完部分提示可继续下一批。
     - 系统提示词同步封禁“对超 14 天无附件历史旧信逐条发礼貌婉拒/客套话”行为，根治 44.5 分钟 `send` 耗时黑洞。
  2. **智联（及全平台）连续不可达幽灵挂账自动沉降为 `stale_unrecoverable`**：
     - `InboxAttachmentState` 扩展 `'stale_unrecoverable'`；线程记录增加 `historyUnavailableCount`、`lastHistoryUnavailableAtMs`、`staleUnrecoverableReason`（全量向后兼容旧 `inbox-reconcile-state.json`）。
     - 当 `recruit_channel_history` / `recruit_channel_attachments` 返回明确不可恢复业务错（`SESSION_HISTORY_UNAVAILABLE`、`CHAT_NOT_FOUND`、`CONVERSATION_NOT_FOUND`、`MISSING_USER_ID`；**严格排除**网络超时、401 掉线、风控拦截）时，调用 `recordHistoryUnavailable()` 记账（**同 5 分钟内重复失败不累加**，确保跨轮复核）；
     - 满足 **跨轮失败 `>= 2` 次 且 挂账超 `14` 天** 时，自动沉降为 `attachmentState = 'stale_unrecoverable'`、`replyTriageState = 'handled'`，此后不再出现在 `pendingAttachments`、`otherJobPendingAttachments` 与 `recommendedHistoryChecks` 中；
     - BOSS 历史 `pending_accept` 若超 `7` 天且跨轮 `>= 3` 次明确返回邀请失效/过期，同样沉降并在当轮简报最后告知 1 次；
     - **新消息唤醒防误杀**：只要该会话后续收到更新时间戳的新消息或新附件 ID，`recordObservedThreads()` 立即重置为 `pending_download` 恢复跟进。

---

### Step 3：按校准台硬条件自动切片搜人（消灭宽池 317 卡 0 转化空转）

- **现场实证根因**：蔡梦晴主号 13:15 搜 `电镜`（`foundTotal=683,847`）/`精密`（`foundTotal=2,443,635`）不传离职状态，连续 20 次搜索扫 317 张新卡结果 **0 读简历、0 打招呼**；`node-cli-runner.ts:12462` 触顶 1000 提示未结合校准台「仅限离职 / 学历下限」硬门槛。
- **目标文件与新增模块**：
  - **新增**：`packages/dsh-plugin-recruiting/src/host/services/search-slice-planner.ts`（硬条件 → 平台白名单切片规划 + 宽池裸搜空转检测）+ `tests/search-slice-planner.test.ts`
  - **修改**：`src/host/services/candidate-hard-redline.ts`（补充 `minEducation` 与 `isCampusRole` 确定性解析）、`src/host/tools.ts`（`recruit_channel_search` 前置预切片与后置大池纠偏，薄接入）、`src/host/services/node-cli-runner.ts`（仅微调 `searchTip` 文案联动）
- **行为契约**：
  1. **搜索前安全预切片（仅限智联已验证白名单字段，0 上游 CLI 改动）**：
     - 复用 `node-cli-runner.ts:3920` 已与上游 `api.mjs` 1:1 对齐的 `ZHILIAN_SEARCH_ALLOWED_FILTER_KEYS`（`careerStatuses`、`educations`、`workYears`、`activeTime` 等），并按 `schemaOnly: true` 字典值精准映射；
     - 当校准台画像明确解析出 `requireResignedOnly === true`（且**非校招岗**）而调用方未显式传 `careerStatuses`/`careerStates` 时：自动预注入 `careerStatuses: ['1']`（离职-随时到岗），优先高转化子池；
     - 当校准台明确解析出 `minEducation`（如博士 / 硕士及以上）且调用方未显式传 `educations`/`education` 时：自动预注入对应学历切片；
     - **严格零遗漏与防误拦护栏**：
       - 若调用方**显式传空数组**（如 `careerStatuses: []`）表示已扫完优先切片需放宽复查，尊重显式传参不强制覆盖；
       - **绝不对校招/实习岗**（`isCampusRole === true`）自动注入社招在职状态或工作年限切片；
       - **绝不自动注入 `expectedCityIds` 锁城**，严守智联默认全国零遗漏红线；
       - 预注入生效后的最终 filters 同步参与 `preSearchQueryHash` 与 `streamKey` 计算，并透出 `data.autoAppliedSlices` 透明可查。
  2. **搜索后大池空转实时纠偏（`foundTotal > 5000`）**：
     - 智联返回 `foundTotal > 5000` 且请求未带任何有效切片（无 `careerStatuses` / `educations` / `workYears`），或同 `(jobId, keyword)` 连续 2 页新卡 0 读简历时：
       - 返回高优先级 `searchSliceDirective`（直接给出下一轮建议切片参数组合，按「在职状态（若限离职）→ 学历 → 工作年限 → 活跃时间」排序）；
       - 若在同一大池裸搜下无视提醒继续无切片翻至第 `>= 3` 页，返回 0 网络结构化纠偏拦截 `ZHILIAN_WIDE_POOL_SLICE_REQUIRED`（传任意切片或显式 `allowUnslicedWidePool: true` 即放行），彻底杜绝 20 页 317 卡 0 转化空转。
     - BOSS 端保持以免费推荐池为主，仅在付费搜索返回大池时附带切片建议，不盲改未验证私有过滤码。

---

### Step 4：收件附件自动归对真实岗位救活 `autoPush` + 附件正文直读 + 校准台分页防 `dsh-spill` + 堵死绕道读本地

- **现场实证根因**：
  - 无锡 Sara 清信轮将 6/7 份下载附件写入 `jobKey="unassigned-inbox"`，即使岗位已开 `autoPush` 也会被 `JOB_NOT_FOUND` 截断；
  - 传感专员下载 PDF 后缺少正文直读能力，直接跑 `bash python3` 偷读本地 PDF；
  - `recruit_calibration_list` 无分页、无 `pushStatus` 过滤、每条附 ~756 字节 BOSS `securityId`，30 条即溢出 `dsh-spill`，诱发传感（12 次）+ 陈锦（5 次）用 `glob`/`grep`/`read` 绕道读本地；
  - `guard-policy.ts:2686` 仅拦 `isShellLikeTool()`，漏掉 `glob` / `grep` / `read`。
- **目标文件与新增模块**：
  - **新增**：
    - `packages/dsh-plugin-recruiting/src/host/services/inbox-job-attributor.ts`（收件附件真实岗位回绑器）+ `tests/inbox-job-attributor.test.ts`
    - `packages/dsh-plugin-recruiting/src/host/services/attachment-summary-sanitizer.ts`（复用 `attachment-text-extractor.ts` + 确定性 PII 脱敏摘要）+ `tests/attachment-summary-sanitizer.test.ts`
  - **修改**：`src/host/tools.ts`（`recruit_channel_download`、`recruit_round_save_review`、`recruit_calibration_list` 薄接入）、`src/host/dsh-plugin.ts`（`CALIBRATION_LIST_OUTPUT_SCHEMA` 与参数同步、`ctx.tools.guard` / `pre-execute` 接线）、`src/host/guard-policy.ts`（新增 `glob`/`grep`/`read` 同级内部留痕隔离）、`tests/fixtures/anonymized-dsh-corpus/07-local-file-bypass-and-safe-reads.json` + `tests/guard-corpus-replay.test.ts`
- **行为契约**：
  1. **收件附件自动回绑真实 `jobKey`（救活 `autoPush`、严禁瞎猜串岗）**：
     - 识别伪占位键（`unassigned-inbox`、`__unassigned__`、`inbox-cleanup*`、`unknown` 等）；
     - 在 `recruit_channel_download` 归档前 & `recruit_round_save_review` 落盘前，若缺失或命中伪占位键，按确定性证据链依次回查：① 下载/聊天原始入参与回包 `jobId/jobNumber/encryptJobId` → ② `InboxReconcileStore.getThread(platform, accountId, uid)` 记录的真实会话 `jobId`/`jobTitle` → ③ `CaptureBatchStore` / `TalentPoolStore` 同槽位历史可信 `latestJobKey` / `contactMeta.jobId`；
     - 仅当命中唯一且经 `JobPromptStore.resolveForJob()` 校验归属当前账号的真实岗位时，自动回填 `jobKey` + `jobTitle` + `jobTitleSource: 'candidate'`，**直接贯通 `AutoZhiyuPushService.maybeAutoPushCandidate()`**（完整保留既有 G0–G6 全部 7 道门禁：定稿、水位线、人工否决、冷投递必先 AI 评 `recommend`、跨平台防重推）；
     - **无明确证据绝不瞎猜**：仍无法确定归属的杂信保持 `jobKey: null, jobTitleSource: 'unattributed'`，避免串岗错推给错误面试官。
  2. **`recruit_channel_download` 直出脱敏正文摘要（保持 `59/59`）**：
     - 归档核验成功（含 `alreadyArchived: true` 零网络去重命中）后，非阻塞调用 `extractLocalAttachmentText({ filePath, filename, mimeType, maxChars: 6000 })`（复用本机 PDF/DOCX/TXT 零外网提取器，5s 超时防卡死，异常降级为 `status: 'binary_or_scanned'` 绝不影响入库或 `autoPush`）；
     - 经 `attachment-summary-sanitizer.ts` 对提取正文内的**手机号、邮箱、身份证号、微信号线索**做确定性打码后，在回包 `data.attachmentTextSummary` 中返回 `{ kind, status, text, totalChars, truncated, piiRedacted: true }`，彻底消除专员用 `python3` 解析本地 PDF 的诱因。
  3. **`recruit_calibration_list` 分页 + 过滤 + 紧凑投影消灭 `dsh-spill`（保持 `59/59`）**：
     - 新增可选入参：`offset?: number`（默认 `0`）、`pushStatus?: 'all' | 'not_pushed' | 'succeeded' | 'failed' | 'unknown' | 'pushing'`、`includeFollowUpHandle?: boolean`（**默认 `false`**，避免 756B/人的 BOSS `securityId` 撑爆上下文；需跟进句柄时显式传 `true` 或调 `recruit_calibration_get`）；
     - `limit` 默认收紧至 `20`（最大 `50`），`calibrationNote`/`autoPushError` 列表态截断至 `120` 字，回包补充 `offset`、`limit`、`hasMore`、`nextOffset`（同步更新 `CALIBRATION_LIST_OUTPUT_SCHEMA`，严格保持 `additionalProperties: false`）；
     - 单页 JSON 体积由 ~35–45 KB 压降至 **~4–6 KB**，从根源消灭 `dsh-spill`，且 6MB 索引延迟零劣化。
  4. **`guard-policy.ts` 将 `glob`/`grep`/`read` 纳入与 `bash` 同级的只读隔离**：
     - 在 `guard-policy.ts` 新增 `isLocalFileInspectTool()` 覆盖 `glob` / `grep` / `read` / `read_file` / `view` / `find` / `ls` / `list_dir` / `grep_search`（**严格排除全部 `recruit_*` 原生工具**）；
     - 将 `evaluateRecruitingSpecialistShellHygieneGuard()` 扩展覆盖上述本地文件检视工具：仅当 `isRecruitingAgentSession === true`（`@zp` 与四平台招聘专员；**绝不影响 `@xs` 销售提成或非招聘会话**）且路径/模式命中 `.workbench` / `dsh-spill` / `review-candidates` / `talent-pool` / `招聘档案` / `*-ledger.sqlite` / `cli-actions` / `job-prompts.json` / `inbox-reconcile-state.json` 时，硬拒并返回 `RECRUITING_INTERNAL_FILE_READ_FORBIDDEN`（指引改用 `recruit_calibration_list` / `recruit_calibration_get` / `recruit_channel_download` / `recruit_local_ledger_summary`）；
     - 放行普通非内部目录文档读取，并通过新增真机脱敏语料 `07-local-file-bypass-and-safe-reads.json` 回归验证 **18/18 绕路必拦、0 误杀**。

---

### Step 5：定时任务统一收口 `@zp` 总控 + 纯断网 0 步失败自动补跑 1 次

- **现场实证根因**：陈锦 2 条定时直连专员绕过 `@zp`，早间 09:30 断网后既无重试也无告警，BOSS 一整上午空窗 5 小时；传感 09:00、蔡梦晴 09:15 定时遇合肥出口断网 0 工具调用静默作废。
- **目标文件与新增模块**：
  - **新增**：`packages/dsh-plugin-recruiting/src/host/services/schedule-retry-supervisor.ts`（纯断网 0 步失败判定 + 15 分钟单次延迟补跑状态机）+ `tests/schedule-retry-supervisor.test.ts`
  - **修改**：`src/host/services/round-hygiene-supervisor.ts`（`getOpsOverview` 标注 `routingMode: 'zp_hub' | 'direct_specialist_legacy'` 及审计日志类型扩展）、`src/host/dsh-plugin.ts`（在 `session/event` 的 `turn/end` / `turn/error` / `turn/abort` 与 `agent/error` 处薄接入 `scheduleRetrySupervisor`，以及系统提示词更新）、`presets/skills/zp-dispatch-playbook/SKILL.md`、`scripts/migrate-recruiting-schedules.mjs`（增加可选 `--consolidate-to-zp` + `--dry-run` 运维辅助开关）
- **行为契约**：
  1. **定时任务统一收口 `@zp`（新建强收口 + 存量温和兼容）**：
     - 提示词与调度手册统一规定：所有新建招聘定时任务默认绑定 `@zp` 总控会话，由 `@zp` 统一做前置健康检查、多平台并行派单、收齐汇总与推送决策；
     - **绝不突兀改写存量直连专员定时**（不触碰 `bin/schedule-rebind.mjs`，也不在后台静默篡改 HR 既有 `schedule.json`）；仅在 `recruit_ops_control(action: "overview")` 返回 `routingMode` 与 `legacyDirectSpecialistSchedules` 提示，由 `@zp` 在巡检或 HR 查询时用 1 句大白话提醒并征得同意后再迁移。
  2. **纯断网 0 步失败自动延迟补跑 1 次（防撞车、防风暴、绝不重发已执行步骤）**：
     - **严格 4 项准入条件（缺一不可）**：
       1. 确认为活跃招聘定时任务投递（`wasScheduledTurn === true` 且命中唯一 `scheduleId`）；
       2. **0 有效业务步**：`roundProgressTracker` 确认本投递 `greetedCount === 0 && attachmentsDownloaded === 0 && reviewsSaved === 0 && sourcingPagesCompleted === 0`（任何已产出读/写进展的回合绝不自动补跑）；
       3. **纯网络瞬断特征**：失败原因为明确传输/连接超时或 0-tool LLM 出口断连（`UND_ERR_CONNECT_TIMEOUT` / `ETIMEDOUT` / `ECONNRESET` / `ENOTFOUND` / `EAI_AGAIN` / `NETWORK_ERROR` / `TIMEOUT_ERR`），**严格排除**风控、验证码、401 登录失效、配额耗尽、缺画像门禁与人工中止；
       4. **严格最多补跑 1 次 & 临近下轮自动放弃**：按 `(scheduleId, scheduledWindowBucket)` 幂等去重，每个触发周期最多安排 1 次；若距该任务下次正常定时触发不足 `20` 分钟，直接放弃补跑防撞车。
     - **15 分钟后执行前 5 重安全复检**：定时器到期（`15m + 10~30s` 错峰抖动，`.unref()` 不阻滞进程退出）前，复核：① `schedule.json` 中仍为 `active`；② 期间无新的成功投递；③ 目标 Bot 为 `idle`；④ 目标平台无活跃 CLI 进程且未进入风控/掉线暂停；⑤ 单写者锁校验通过。全部通过后复用 `RoundHygieneSupervisor.runRecruitingScheduleNow({ scheduleId, reason: 'auto_network_retry_once' })` 触发并落审计日志。

---

## 三、跨仓影响与发布形态

| 维度 | 本方案影响评估 |
| :--- | :--- |
| **`ciqtek-zhiyu-dsh` 主仓 `dist/`** | **100% 在本仓纯 `dist/` 热更闭环**（新增 6 个独立 Service 模块 + 对应单测，薄接入现有宿主与提示词） |
| **`bin/desktop-startup.mjs` & `bin/schedule-rebind.mjs`** | **0 字节 diff**，无需重打签名 `.app`/DMG，不会触发 `d737ce5` 静默回滚 |
| **上游 `recruiting-skills` 仓（含 `packages/{liepin,51job,boss,zhilian}`）** | **0 改动**，无需重打 `vendor/recruiting-skills`，无需刷新远端 `cli-runtime` |
| **工具总数与 `@xs` 隔离** | **严格保持 `59/59` 工具数与 `@xs tools.deny 59/59`**，100% 严格 `outputSchema` 对齐 |
| **桌面/手机前端 UI** | **0 改动（免 Stage 1.5）**（仅留可选小项供主人决定） |
| **外部租户（非 `zhiyu.ciqtek.com`）兼容性** | **0 副作用、0 词汇泄漏**：排除公司与硬红线 100% 通用字段驱动，无任何公司名硬编码；新增提示词全部过 `neutralizeExternalTenantText` 与 `item-671` 隔离回归 |

---

## 四、二阶风险与防回归验证门禁

### 4.1 最易踩的 3 个二阶坑及对应防线

| 潜在二阶风险 | 真实发生场景 | 工程防线 |
| :--- | :--- | :--- |
| **风险 1：Step 1 门禁拦太死，把新 HR 首跑或日常清收件箱卡死** | 刚开通账号的新 HR 还没定稿 JD 就想先试跑 5 人，或只想先收今天投来的附件简历 | ① 门禁**只拦主动寻源与主动打招呼**，100% 放行收件/回聊/下载附件；② 放行完整 `calibrating` 草稿（`>=200` 字+排除项）支持小批量起步；③ 存量重名自动择优取完整版不卡死老设备；④ HTTP 人工保存保留 `confirmShrink` 逃生口 |
| **风险 2：Step 4 `glob`/`grep`/`read` 拦截误伤正常会话或工具** | `@xs` 销售提成、普通本地文档读取、或 `recruit_*` 原生工具内部带路径参数被误杀 | ① 仅作用于 `isRecruitingAgentSession === true`（排除 `@xs` 与非招聘会话）；② 明确白名单放行所有 `recruit_*` 工具与非内部路径；③ 先补齐 `recruit_channel_download` 脱敏正文 + `recruit_calibration_list` 紧凑分页两项原生替代再封后门；④ 经真机脱敏语料 `07-local-file-bypass-and-safe-reads.json` 回归验证 **0 误杀** |
| **风险 3：Step 4 劣化 6MB 校准台性能红线，或 Step 5 自动补跑引发并发撞车/重复外发** | 6MB `talent-pool/index.json` 上分页/提取变慢；断网前已打 2 个招呼却误判重跑导致二次打招呼 | ① `recruit_calibration_list` 仅投影当页 `<=20` 条并省去 756B `securityId`，附件提取仅在单次 `download` 时单文件执行（5s 超时、16MB 上限），严守 `perf-scale-gate.test.ts`（详情 `<50ms` / 批次 `<500ms` / 5x 并发 `<800ms`）；② 补跑严格限定 **0 有效步 + 纯网络错 + 每周期最多 1 次 + 距下轮 <20m 取消 + 到点 5 重空闲/锁复检** |

### 4.2 发布前强制回归门禁（严格对齐 `AGENTS.md` 第 9 条）

```bash
# 1. 每批次提交前快检门禁（<= 60s，开启上帝文件净增硬校验）
node scripts/pre-release-gate.mjs --mode hotfix-dist --fast --strict-bloat

# 2. 全部批次完成发版前全量门禁 + Eval 评测
node scripts/pre-release-gate.mjs --mode hotfix-dist --full --strict-bloat
npm --prefix packages/dsh-plugin-recruiting run eval
```

门禁自动校验项覆盖：
- `npm run build`（含 `tsc -p tsconfig.build.json`）+ `eslint`（0 warning）+ `scripts/security-audit.sh`（0 发现）；
- `bin/desktop-startup.mjs` & `bin/schedule-rebind.mjs` **0 字节 diff**；
- `@xs 59/59` 工具隔离与全量 `outputSchema` 对齐；
- `tests/perf-scale-gate.test.ts`（~6MB `index.json` / 2,000 候选人性能红线）；
- `tests/guard-corpus-replay.test.ts`（含新增绕路与正常放行真机脱敏语料回放，0 误杀）；
- `tests/item-671-external-tenant-isolation.test.ts`（外部租户零国仪词汇/零北森提成泄漏）；
- `tests/vitest-global-setup.ts` 宿主机零变动哨兵（4 平台 `session.json` + `talent-pool/index.json` 100% 字节不变）；
- 6 个新增独立模块单测 + 端到端 5 步流水线集成回归测试。

---

## 五、实施里程碑与工作量估算（3 批次，共约 4–4.5 人日）

| 批次 | 覆盖范围 | 核心交付物（独立模块 + 单测） | 预估工作量 | 业务即时收益 |
| :--- | :--- | :--- | :---: | :--- |
| **Batch 1（P0 质量与闭环止血）** | **Step 1 + Step 4** | `calibration-truth-gate.ts`、`inbox-job-attributor.ts`、`attachment-summary-sanitizer.ts`；`JobPromptStore` 防重名防残缺；`candidate-hard-redline.ts` 通用排除公司/学历；`recruit_calibration_list` 紧凑分页；`guard-policy.ts` 封堵 `glob/grep/read` + 新语料 | **1.5–2 天** | 彻底终结空画像/残缺重名放水与误打排除公司；救活收件 `autoPush`；消灭 `dsh-spill` 与 18 次/日绕路读本地 |
| **Batch 2（P1 效率清障）** | **Step 2 + Step 3** | `inbox-stale-settler.ts`、`search-slice-planner.ts`；`InboxReconcileStore` 静默沉降与 `stale_unrecoverable`；`recruit_channel_search` 智联自动切片与大池空转纠偏 | **1.5 天** | 终结 105 分钟收件长征与智联幽灵挂账报错；消灭智联宽池 317 卡 0 转化空转 |
| **Batch 3（P1 调度收口与稳态）** | **Step 5 + 全量收官** | `schedule-retry-supervisor.ts`；`RoundHygieneSupervisor` `@zp` 收口审计提示；`migrate-recruiting-schedules.mjs` 可选收口参数；全量 `pre-release-gate --full` + `eval` | **1 天** | 早间瞬断 15 分钟自动无感补跑不丢轮；定时架构统一收口至 `@zp` |

---

## 六、待主人确认的 2 个关键决策点

1. **是否确认首版按「0 前端 UI 改动（免 Stage 1.5）」推进？**  
   - **推荐**：先 0 UI 改动最快上线纯引擎热更（现有校准台文本框 + 对话式沉淀已闭环），若后续 HR 反馈需要独立「排除公司」可视化输入框再做 1 个轻量前端小迭代。
2. **Step 1 门禁与 Step 3 自动切片的默认行为确认**：  
   - **Step 1**：缺画像 / `<200` 字残缺 / 实质冲突重名时**硬拦截主动寻源与打招呼**，但**放行完整 `calibrating` 草稿试跑**及**全部收件查信/下附件**——是否认可该松紧度？  
   - **Step 3**：当校准台明确写明“仅招已离职 / 学历下限”且搜索未传过滤条件时，默认**自动预注入对应切片优先扫高转化池**（扫完可显式传空数组放宽、绝不自动锁城、绝不误拦校招）——是否认可？
