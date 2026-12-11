# Item #223：校准台准入收口、统一人工筛选与 Bot 只读闭环（北极星极简方案）

- **状态**：Stage 3 + Stage 4 本地实现完成（严格停留在分支 `feat-calibration-bot-loop`，待 Gate 3 验收放行）
- **代码基线**：`origin/main` @ `eb0306c7594d9c9aed091fd823f26af189f614d4`
- **适用范围**：Desktop 插件 `@ciqtek/dsh-plugin-recruiting` + Flutter 移动端 `apps/mobile`（保持 `pubspec.yaml` 为 `1.2.6+13` 直至 Gate 3）+ Bot Presets / Skills
- **网关影响确认**：**`dshbots-gw` 公网中继网关 0 改动**（`services/relay-gateway/src/{gateway,agent}.mjs` 透传全部新增 query 参数，无需重部署）

---

## 1. 北极星设计原则（极简三支柱，零界面膨胀）

Item #223 经主人最终拍板收口为 **3 个高杠杆极简支柱**，砍除一切多余弹层、多选发 Bot 开关、多余状态徽标与快捷键配置，确保 HR 界面干净、步数最少：

1. **支柱一：严格前台校准台准入门禁（「合适即打招呼再入审阅台，不打招呼的不进」）**
2. **支柱二：跨端统一人工判定筛选（桌面端 + 移动端 + 后端单一事实源，零膨胀）**
3. **支柱三：轻量 Bot 只读校准台工具（支持深度研读全文/附件正文 + 多人对比）、安全双防线隔离与北极星提示词同步**

---

## 2. 支柱一：严格前台校准台准入门禁

### 2.1 静默归档 vs 前台可见边界
- `recruit_channel_resume` / `recruit_liepin_resume` 继续将完整在线简历**静默归档**至 `TalentPoolStore`（保障 `hasVerifiedFullOnlineResume` 打招呼门禁、防重与历史证据 100% 完整）。
- **停止**将未打招呼、非 IM、无附件原件的普通在线简历直接写入前台 `CaptureBatchStore` 批次（`sourcingChannel === 'im'` 除外）。
- **统一前台准入谓词** `isVisibleInCalibrationWorkbench()`（位于 `packages/dsh-plugin-recruiting/src/shared/calibration-semantics.ts`）：候选人仅在满足以下任一条件时出现在前台校准台：
  1. **已真实打招呼**：`greeted === true` 或 `greetedAt` 非空（由 `recruit_channel_greet(execute: true)` 成功回写，或从猎聘本地 SQLite `actions` 历史 `greet` 确认记录水合）；
  2. **主动沟通会话**：`sourcingChannel === 'im'`；
  3. **已核验本人附件原件**：`hasVerifiedOriginalAttachment === true` / `attachment.verified === true`；
  4. **HR 已人工校准过**：`humanVerdict !== 'unreviewed'`（绝不隐藏 HR 的历史人工标注）；
  5. **已推送/推送中/待对账**：`pushStatus` 为 `'succeeded' | 'pushing' | 'pending' | 'unknown'`。

### 2.2 打招呼成功即时晋升前台
- `tools.ts` 中 `recruit_channel_greet` 在 `execute === true && result.ok` 时：
  1. 调用 `TalentPoolStore.recordCandidateGreeted(...)` 持久化 `greeted: true`、`greetedAt`、`greetedAccountId`、`greetedAccountLabel` 及轻量跟进句柄 `contactMeta`；
  2. 立即调用 `CaptureBatchStore.recordResumeCapture(..., greeted: true, greetedAt)` 将候选人晋升进当前活跃批次并广播 SSE，前台校准台秒级可见。

### 2.3 历史噪声非破坏性清理
- `GET /api/recruiting/batches`、`GET /recruiting-mobile/batches`、`GET /api/recruiting/talent-pool`（默认前台模式，传 `includeArchived=1` 可读全量）统一应用 `isVisibleInCalibrationWorkbench()`。
- 磁盘上的历史 `TalentPoolStore` 文件**零删除**；整批全为未打招呼旧噪声的已完成批次自动从前台列表隐藏，校准台瞬间清爽。

### 2.4 往期候选人附件回流自动置顶（T0 → T1 生命周期）
- **T0**：候选人打招呼后以 `online_only`（「在线简历」）进入前台批次，HR 可先标「认同」等待附件原件。
- **T1（数小时或数天后）**：候选人回复并发送 PDF/DOCX 附件原件，`recruit_channel_download` / `TalentPoolStore.archiveVerifiedOriginalAttachment` 将附件合入同一 `uid`（严格保留既有 `greeted`、`greetedAt`、`jobKey`/`jobTitle`、`aiReview`、`humanVerdict`、`calibrationNote`），并通过 `CaptureBatchStore.recordAttachmentCapture(..., surfaceInFreshImBatch: true, sourcingChannel: 'im')` 写入**最新顶部「主动沟通」批次 + SSE 广播**；旧批次投影同时实时刷新为「有原件」，绝不遗失历史判定或被埋在旧批次里。

---

## 3. 支柱二：统一人工判定与在线/原件筛选（桌面端 + 移动端同步）

### 3.1 单一事实源 `classifyHumanJudgment()`
- TypeScript：`packages/dsh-plugin-recruiting/src/shared/calibration-semantics.ts`
- Dart 1:1 镜像：`apps/mobile/lib/core/recruiting_models.dart`（`HumanJudgmentCategory` + `RecruitingCandidateCard.humanJudgment`）
- 映射规则：
  - **`suitable`（认同/合适）**：`humanVerdict === 'false_negative'`，或 `humanVerdict === 'aligned'` 且（未评 OR AI 原始判定 `!== 'reject'`）；
  - **`unsuitable`（不合适）**：`humanVerdict === 'false_positive'`，或 `humanVerdict === 'aligned'` 且（已评 AND AI 原始判定 `=== 'reject'`）——**彻底修复移动端历史 Bug（AI 淘汰 + 认同 AI 曾被错归为「已认同」）**；
  - **`unreviewed`（未审）**：`humanVerdict === 'unreviewed'` 或为空。

### 3.2 后端兼容查询参数（0 网关改动）
- `filterAndProjectCaptureBatches`、`GET /api/recruiting/batches`、`GET /recruiting-mobile/batches`、`GET /api/recruiting/talent-pool`、`GET /recruiting-mobile/talent-pool` 新增向后兼容参数 `humanFilter?: 'all' | 'suitable' | 'unsuitable' | 'unreviewed'`；
- 响应附带可选 `humanCounts: { suitable, unsuitable, unreviewed }` 及候选人级 `humanJudgment` / `greetedAt`。

### 3.3 桌面端与移动端极简 UI
- **桌面端**：
  - `ReviewWorkbench.tsx` 左侧筛选栏仅增加 **1 行紧凑筛选**：`人工：全部 | 认同 | 不合适 | 未审`（附实时计数，与现有平台/AI/原件/来源/批次/岗位/搜索无缝组合）；在既有 `📎 有原件` 同一行右侧紧邻增设互斥小胶囊 **`仅在线`**（零新增行高），一键区分「全部 / 有原件 / 仅在线」；
  - `CalibrationBar.tsx` 与顶栏快捷纠偏对未评候选人显示直观 **`合适` / `不合适`**（不写 `aiDecision: 'reject'`，来回切换不污染），复选框与「推知遇」策略 2 门禁原样保持零改动。
- **移动端（`apps/mobile`，版本维持 `1.2.6+13`）**：
  - `recruiting_batches_view.dart` & `recruiting_state.dart` 芯片轨采用统一语义 `未审 | 仅看有原件 | 认同 | 不合适`（调用 `humanJudgment`，修复 AI-淘汰+认同AI 误分类）；
  - `candidate_resume_page.dart` & `calibration_reason_sheet.dart` 对未评在线简历显示 **`✓ 合适` / `✕ 不合适`**（保留全部既有 Widget `Key` 防回归，不引入多余多选模式或弹层）。

---

## 4. 支柱三：Bot 只读校准台工具、安全隔离与北极星提示词

### 4.1 两个零网络只读原生工具（工具总数 `40 → 42`，`isConcurrencySafe: () => true`）
1. **`recruit_calibration_list`**：
   - 支持按 `batch`（`#N` / `latest` / `batchId`）、`jobTitle`、`platform`、`account`、`humanFilter`、`hasOriginalAttachment`、`sourcingChannel`、`q`、`limit`（默认 30，上限 100）过滤前台可见校准台候选人。
   - 返回精简列表（严禁塞入完整 `rawResumeText`）：`uid`、`name`、`company`、`jobTitle`、`platform`、`accountId`、`accountLabel`、`batchLabel`、`humanJudgment`、`calibrationNote`、`hasVerifiedAttachment`、`resumeKind`（`'attachment' | 'online_only'`）、`attachmentArchivedAt`、`pushStatus`、`sourcingChannel`、`greetedAt` 与轻量 `followUpHandle`（`candidateRef`、`jobId`、`boss.{numericUid,securityId,friendSource}`、`zhilian.{userId,resumeNumber,jobNumber}`），确保按**原归属账号槽位**无缝跟进；传 `hasOriginalAttachment: true` 时自动按最新 `attachmentArchivedAt` 倒序置顶新回流附件。
2. **`recruit_calibration_get`**：
   - 支持单人 `uid` 或最多 5 人 `uids` 横向对比（按人数自动控字符预算防上下文膨胀），`maxTextChars` 默认 **`12000`**（上限 `24000`）。
   - 返回分析就绪的完整只读档案：结构化摘要、完整在线简历正文与 `structuredSections`、本地零依赖提取的**已核验附件简历正文**（`attachment-text-extractor.ts`：纯 Node ZIP XML 解析 DOCX + `textutil` 兜底 + `pdftotext` / macOS PDFKit / 纯 Node PDF 文本流兜底；扫描图片/二进制明确回报 `attachmentTextStatus`）、既有 AI 评分/逐字证据/缺口与 HR `calibrationNote`。

### 4.2 静态 + 运行时双防线安全隔离
- `commission-isolation.ts`：`ALL_RECRUITING_TOOL_NAMES` 更新至 **42 个**工具。
- `scripts/setup-recruiting-bots.mjs`：`FALLBACK_ALL_RECRUITING_TOOL_NAMES` 同步补齐 `recruit_channel_accounts` 与 2 个新工具，严格 **42 个**。
- `dsh-plugin.ts` `ctx.tools.guard`：新增运行时硬拦截 `callerDomain === 'commission' && exec.name.startsWith('recruit_')`（`COMMISSION_RECRUITING_TOOL_FORBIDDEN`），即便热挂载插件尚未重跑 `setup-recruiting-bots.mjs`，`@xs` 亦 0ms 强隔离。
- `dsh-plugin.ts` `evaluateDingTalkHmToolGuard`：新增 `DINGTALK_HM_FORBIDDEN_CALIBRATION_TOOLS`（`DINGTALK_HM_CALIBRATION_FORBIDDEN`），硬禁止 `[DINGTALK_HM_SESSION]` 外部用人部门读取内部 HR 校准台。

### 4.3 北极星提示词与 Preset 同步
- `dsh-plugin.ts`（`RECRUITING_SYSTEM_PROMPT_BASE` / `buildRecruitingSystemPrompt`，热挂载即生效于全部 HR Mac 无需重置 Bot）+ `presets/bots-team.json` + `presets/skills/{zp-dispatch-playbook,boss-cli-manual,zhilian-cli-manual,liepin-cli-manual,51job-cli-manual}/SKILL.md` 同步确立三条铁律：
  1. **寻聘准入铁律（「合适即打招呼再入审阅台，不打招呼的不进」）**：读完整在线简历（静默归档）→ 对照 JD 合适则当场 `recruit_channel_greet(execute: true)` 并写 AI 评语自动进台；不合适不打招呼不进前台；新岗未定稿时提醒首轮小批量（先打 5~10 个招呼）进台校准，不提供「只抓不打招呼堆满台」的口子。
  2. **深度研读/对比/出面试题免确认直跑**：HR 要求分析/对比审阅台简历或出面试题时，直接调 `recruit_calibration_list` + `recruit_calibration_get`（零外网纯只读，免二次确认）。
  3. **校准台对外跟进方案 B 保守确认**：HR 口述要求对审阅台候选人执行索要附件/发消息等外发写操作时，必先调 `recruit_calibration_list` 查清原 `accountId`、原件态与会话态，**先列简洁确认清单等 HR 回「确认」后**再按原账号串行 `execute: true`。

---

## 5. Stage 4 验证门禁清单

- Node `v24.14.1`：`packages/dsh-plugin-recruiting` 执行 `npm run build`、`npx eslint --max-warnings 0 .`、`npx vitest run`（含 `tests/item-223-calibration-bot-loop.test.ts`）。
- `services/relay-gateway`：全量单测通过且 0 代码改动。
- `apps/mobile`：`flutter analyze`（0 issues）、`flutter test`（全绿，含 Item #223 回归用例）、确认 `pubspec.yaml` 仍为 `1.2.6+13`。
- `bash scripts/security-audit.sh`：0 findings。
- 宿主机 `~/.local/state/{boss,zhilian}-operations/session.json` SHA-256 前后 100% 一致。
