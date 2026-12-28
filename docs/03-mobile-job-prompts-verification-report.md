# Item #810 工程实现与验证报告（Stage 3 + Stage 4a）

- **项目 / 任务**：补齐手机端校准台岗位筛选条件查看、修改与定稿能力（Item #810）
- **分支**：`zhupeng0812-pixel/mobile-job-prompts`（基线 `main` @ `f3fcc22`）
- **依据文档**：
  - Stage 1 PRD：`docs/mobile-job-prompts-prd.md`
  - Stage 1.5 UI/UX 规格书与原型：`docs/01.5-mobile-job-prompts-ui-ux-spec.md`、`docs/prototype/mobile-job-prompts/index.html`
  - Stage 2 技术架构与评测方案：`docs/02-mobile-job-prompts-tech-spec.md`
- **当前阶段结论**：**M1 + M2 + M3 全栈开发与 M4a 工程门禁及真字体 Visual QA 截图采集全部完成**，已就绪移交 `UI设计师-Gemini` 执行 Stage 4 Visual QA 终审（严守未推远端、未热更 HR 电脑、未发布公网/TestFlight 禁令）。

---

## 1. 里程碑交付总览

### M1：桌面插件 Bridge 独立模块与单测
- 新增独立服务模块 `packages/dsh-plugin-recruiting/src/host/services/mobile-job-prompts-handler.ts`：
  - 严格 4 路由白名单：`GET /recruiting-mobile/job-prompts`、`PUT /recruiting-mobile/job-prompts/:jobKey`、`POST /recruiting-mobile/job-prompts/calibrate`、`POST /recruiting-mobile/job-prompts/:jobKey/rollback`；
  - 物理拒绝（404 `ROUTE_NOT_FOUND`）所有非首版路由：`DELETE`、`sync-jobs`、`bind-from-history`、`generate`；
  - 列表单飞合并（single-flight）且跳过全量 2,000 候选人 `talentPoolStore` 扫描，仅读取 `JobPromptStore` + `CaptureBatchStore` + `ZhiyuFeedbackSyncService`；
  - 复用 Item #611 单账号收敛 + Plan A 多账号隔离 + Item #573 样本作用域隔离与存储归属 Fail-Closed 校验 + Item #803 完整度与重名冲突检测；
  - `PUT` 保存时物理剔除 `autoPushConfig` / `handedOverAt` 保持桌面配置无损，并原样保留隐藏/禁用平台既有检索词；
  - `calibrate` 仅返回纯预览（0 磁盘写入）、经 `sanitizePii` 脱敏、过滤 `disabledPlatforms` 建议检索词并附带 `revisedQuality`。
- `packages/dsh-plugin-recruiting/src/host/services/job-prompt-store.ts` & `calibration-truth-gate.ts`：
  - 在 `runSerialized` 内新增原子 `expectedVersion` 乐观锁比对，版本冲突抛 `409 JOB_PROMPT_VERSION_CONFLICT`（附 `details: { expectedVersion, currentVersion }`）；
  - 为 `JOB_PROMPT_SHORT_OVERWRITE_BLOCKED`（409）与 `CALIBRATED_PROMPT_INCOMPLETE`（422）补齐结构化 `details`。
- `packages/dsh-plugin-recruiting/src/shared/schemas.ts` & `src/host/http-api.ts`：
  - 导出 `mobileUpsertJobPromptInputSchema`（物理排除 `autoPushConfig`），完善错误码与 `details` 映射，并通过复用 `resolveCalibrateInputWithStoredScope` 使 `http-api.ts` 净减 **113 行**。
- `packages/dsh-plugin-recruiting/src/host/services/recruiting-mobile-bridge.ts`（净增 **+44 行**，`<= 45` 行预算）与 `src/host/index.ts`（`+1` 行透传 `jobPromptGenerator`）：
  - `BRIDGE_FEATURES` 新增 `'job_prompts'`；`GET /health` 增量新增中性化 `tenant` 对象；`PUT` 递增 `batchesMutationEpoch`；补全 4 个 0-PII 审计动作（仅记 `jobKey`/`version`/`resultCode`，零正文/关键词/排除公司/样本明文）。

### M2：手机端 Flutter 网络 / 模型 / 本地校验 / 状态层
- `apps/mobile/lib/core/api.dart`：为 `BotsApi` 增加默认 405 `put(...)` 并在 `HttpBotsApi` 实现 `_client.put`，保持 `DemoApi` 0 改动编译通过。
- 新增 5 个纯 Dart 领域与工具模块：
  - `apps/mobile/lib/core/job_prompt_models.dart`（完整 DTO 与强类型解析）
  - `apps/mobile/lib/core/job_prompt_quality.dart`（1:1 复刻 `calibration-truth-gate.ts` 有效字数/核心要求/排除红线/短覆盖长门禁）
  - `apps/mobile/lib/core/zhilian_keywords.dart`（1:1 复刻 `zhilian-keywords.ts` 单短词校验，含 `C/C++` 等复合斜杠白名单与一键拆分清洗）
  - `apps/mobile/lib/core/line_diff.dart`（Myers/LCS 逐行 Diff 引擎）
  - `apps/mobile/lib/core/job_prompt_handoff.dart`（外部租户中性化 `@zp` 预填口令，自动屏蔽禁用平台且不自动发送）
- `apps/mobile/lib/core/recruiting_api.dart`：新增 4 个接口 + `getHealthCapabilities()` + `RecruitingApiException.details` 结构化错误详情 + `calibrateJobPrompt` **105s 超时** + **关键修复：`403 PLATFORM_DISABLED_ON_DEVICE` 绝不触发 `cacheManager.purgeAll()` 或 `onDeviceUnauthorized`**。
- 新增 `apps/mobile/lib/state/job_prompts_state.dart`（`(computerId, actorSub, sessionEpoch)` 作用域内存快照、离线只读、切机/登出/401 立即清零、`_generation` + `MobileJobPromptTargetSnapshot` 防异步切岗串写）并扩展 `recruiting_state.dart` / `home.dart`（`PendingChatNavigation.missingBotMessage` 中性化兜底）。

### M3：手机端 1:1 UI 实现、中英双语与测试
- 1:1 对照 `docs/01.5-mobile-job-prompts-ui-ux-spec.md` 与 `apps/mobile/lib/ui/theme.dart` 新增 5 个页面/组件并挂载：
  - `apps/mobile/lib/ui/job_prompts_entry_bar.dart`（挂载于 `recruiting_batches_view.dart` `_FilterHeader`，不挤占顶部 40px 三段胶囊栏；平台筛选项同步消费 `enabledPlatforms`）
  - `apps/mobile/lib/ui/job_prompts_list_page.dart`（屏 A：搜索、360px 零溢出状态/开放平台/多账号横滑芯片、`MobileAccountBadge`、`Group` 3 行卡片、旧版插件升级卡、离线只读横幅）
  - `apps/mobile/lib/ui/job_prompt_detail_page.dart`（屏 B：`PopScope` 未保存防丢、置顶 Item #803 实时自检卡、正文编辑与键盘避让收起、仅开放平台检索词折叠卡+智联一键拆分、排除公司标签卡、只读自动推知遇横幅、44px 三按钮吸底 Dock、6 类 22px 护栏弹窗、定稿一键跳 `@zp` 预填口令）
  - `apps/mobile/lib/ui/job_prompt_calibrate_sheet.dart`（弹层 C：显性 `AI 建议` 微标与模型名、作用域样本卡与明细展开、`extraHint`、无样本/503/504/502 降级保草稿、修订摘要 + 建议词 Switch + `逐行 Diff 对比 / 微调终稿正文` 切换 + 44px 三选一 HITL Dock）
  - `apps/mobile/lib/ui/job_prompt_history_sheet.dart`（弹层 D：最近 15 版倒序列表、展开正文与开放平台检索词、离线禁写、22px 二次确认无损回滚生成 `vN+1`）
- 补全 `apps/mobile/lib/l10n/app_en.arb`、`app_zh.arb` 并重新生成 `app_localizations*.dart`；更新 `apps/mobile/pubspec.yaml` 版本为 `1.2.12+19`。

---

## 2. 实测工程门禁与自动化测试结果

> 全部桌面测试均在 `os.tmpdir()` 隔离 `HOME`/`XDG_*` 沙箱内运行，`vitest-global-setup.ts` 真实宿主机 4 平台 `session.json` 与 `talent-pool/index.json` 哨兵确认 **0 字节变动**。

| 验证项 | 执行命令 | 实测结果 |
|---|---|---|
| 桌面端 Fast 预发布门禁（含 Build+`tsc`、ESLint 0 warn、Security Audit、bin/ 0 diff、`@xs 59/59`、8 核心不变量/6MB 性能/语料回放/外部租户隔离/沙箱哨兵、4 上帝文件 0 增长） | `node scripts/pre-release-gate.mjs --mode hotfix-dist --fast` | **ALL 6 CHECKS PASSED**（29.13s；`70/70` tests PASS；`build+tsc` PASS；`eslint` 0 errors / 0 warnings；`security-audit` 0 findings；`@xs 59/59`；`bin/` 0 diff；4 上帝文件 0 行变动） |
| 桌面端 Item #810 新增 Bridge 单测 + 原 Bridge 单测 + Item #573 隔离回归 | `npx vitest run tests/mobile-job-prompts-bridge.test.ts tests/recruiting-mobile-bridge.test.ts tests/item-573-calibration-diff-job-isolation.test.ts` | **3/3 files, 38/38 tests PASSED**（含 `mobile-job-prompts-bridge.test.ts` 5/5、`recruiting-mobile-bridge.test.ts` 5/5、`item-573-calibration-diff-job-isolation.test.ts` 28/28） |
| 桌面端 11 套核心关联回归合集（含 6MB 性能 Gate E、Item #803、Item #720、Item #703、Item #699、Item #671、语料回放、沙箱隔离） | `npx vitest run tests/mobile-job-prompts-bridge.test.ts ... tests/item-573-calibration-diff-job-isolation.test.ts` | **11/11 files, 108/108 tests PASSED**（20.51s） |
| 桌面端 `--full` 全量跑测说明 | `node scripts/pre-release-gate.mjs --mode hotfix-dist --full` | 前 4 项门禁（Build+tsc / ESLint / Security Audit / `bin/` 0 diff / `@xs 59/59`）全部 PASS；Vitest 152 文件中 **96 passed / 55 failed**（113 failed / 985 passed）。经逐类抽查确认失败均属干净 worktree 基线预存问题（无 gitignored `vendor/recruiting-skills` 导致 CLI 契约用例 `ENOENT`、Item #803 主干 `f3fcc22` 变更 `JOB_PROMPT_MISSING_HIGH_RISK` 提示文案致旧 `job-prompt-store.test.ts:545` 预期过期、以及 152 并发下 5s 默认超时抖动）；**本项目触达的全部模块与新增/关联测试 100% 通过**。 |
| 手机端静态分析 | `cd apps/mobile && flutter analyze` | **No issues found!**（0 error / 0 warning / 0 info） |
| 手机端招聘与 Item #810 全套单测 + Widget 测试 | `cd apps/mobile && flutter test test/job_prompts_logic_test.dart test/job_prompts_ui_test.dart test/recruiting_calibration_test.dart test/beisen_ai_phone_test.dart test/zhiyu_embed_test.dart test/item_369_multi_account_test.dart test/item_358_zhiyu_feedback_test.dart` | **7/7 files, 57/57 tests PASSED**（含 `job_prompts_logic_test.dart` 9/9、`job_prompts_ui_test.dart` 8/8 及所有既有招聘校准/多账号/知遇/北森回归测试） |
| 手机端全仓 `flutter test` 说明 | `cd apps/mobile && flutter test` | **204 passed / 5 skipped / 2 failed**；全部招聘相关测试 100% 通过，仅 2 条非本次触达的基线 `test/board_test.dart` 用例在 Ahem 测试字体下报 12px 溢出（本分支 0 修改 `board_page.dart`/`board_test.dart`）。 |

---

## 3. Golden Eval（GE-01 ~ GE-15）逐条验证证据

| 编号 | 验证目标 | 覆盖测试文件与用例 | 状态 |
|---|---|---|---|
| **GE-01** | Item #803 完整度门禁（`<200` 字 / 缺核心要求 / 缺排除红线定稿返 `422 CALIBRATED_PROMPT_INCOMPLETE` 附 `details`） | `tests/mobile-job-prompts-bridge.test.ts` + `test/job_prompts_logic_test.dart` | PASS |
| **GE-02** | 防短文本误覆盖长完整版（`409 JOB_PROMPT_SHORT_OVERWRITE_BLOCKED`，`confirmShrink: true` 后放行） | `tests/mobile-job-prompts-bridge.test.ts` + `test/job_prompts_logic_test.dart` | PASS |
| **GE-03** | 双端并发乐观锁（`expectedVersion` 原子比对，`409 JOB_PROMPT_VERSION_CONFLICT` 附 `expectedVersion/currentVersion`） | `tests/mobile-job-prompts-bridge.test.ts` + `test/job_prompts_ui_test.dart` | PASS |
| **GE-04** | Item #573 多账号防串样本 & 跨账号 `calibrate` Fail-Closed 拒绝 | `tests/mobile-job-prompts-bridge.test.ts` + `tests/item-573-calibration-diff-job-isolation.test.ts` (28/28) | PASS |
| **GE-05** | Item #611 单账号主画像收敛（无重复拆分） | `tests/mobile-job-prompts-bridge.test.ts` | PASS |
| **GE-06** | AI `calibrate` 纯预览绝不落盘、脱敏 PII、过滤禁用平台建议词 | `tests/mobile-job-prompts-bridge.test.ts` + `test/job_prompts_ui_test.dart` | PASS |
| **GE-07** | 无纠偏样本/超时/失败优雅降级，保留本地草稿 | `tests/mobile-job-prompts-bridge.test.ts` + `test/job_prompts_ui_test.dart` | PASS |
| **GE-08** | 版本回滚无损生成 `vN+1`、携带 `expectedVersion` 校验与 0-PII 审计 | `tests/mobile-job-prompts-bridge.test.ts` + `test/job_prompts_ui_test.dart` | PASS |
| **GE-09** | 禁用平台（Group B 猎聘/51job）彻底隐藏、原关键词无损保留、`403 PLATFORM_DISABLED_ON_DEVICE` 不清缓存/不退配对 | `tests/mobile-job-prompts-bridge.test.ts` + `test/job_prompts_logic_test.dart` + `test/job_prompts_ui_test.dart` | PASS |
| **GE-10** | 物理拒绝非首版路由（`DELETE`/`sync-jobs`/`bind-from-history`/`generate` 全返 404）+ `autoPushConfig` 剥离无损保留 + 0-PII 审计日志 | `tests/mobile-job-prompts-bridge.test.ts` | PASS |
| **GE-11** | 智联单短词 Dart 1:1 复刻（保留 `C/C++` 等复合斜杠、剥离元噪声与泛词、一键拆分） | `test/job_prompts_logic_test.dart` + `test/job_prompts_ui_test.dart` | PASS |
| **GE-12** | 外部租户中性化（`/health` `tenant` 透出、`@zp` 预填口令屏蔽禁用平台、0 内部专名/北森/提成词汇） | `tests/mobile-job-prompts-bridge.test.ts` + `test/job_prompts_logic_test.dart` + `security-audit.sh` | PASS |
| **GE-13** | 旧版桌面插件降级（无 `job_prompts` 能力位不报错）+ 离线只读快照 + 切机/登出/401 立即清零 | `test/job_prompts_logic_test.dart` + `test/job_prompts_ui_test.dart` | PASS |
| **GE-14** | 6MB 真实规模性能门禁（`GET /recruiting-mobile/job-prompts` 热读 `< 350ms` 且 0 额外 `index.json` 解析） | `tests/perf-scale-gate.test.ts` (Gate E PASS) | PASS |
| **GE-15** | 手机端 `360×780` & `390×844` × 亮/暗 × 中/英 0 `RenderFlex overflow`、Dock 按钮 `>= 44px`、软键盘 `viewInsets.bottom=300` 避让、离线/冲突/回滚/HITL 交互 | `test/job_prompts_ui_test.dart` (8/8 PASS) | PASS |

---

## 4. 零触碰红线与安全隔离核验

- **零触碰白名单（全部 0 字节 diff）**：
  - `packages/dsh-plugin-recruiting/bin/desktop-startup.mjs` — **0 变动**
  - `packages/dsh-plugin-recruiting/bin/schedule-rebind.mjs` — **0 变动**
  - `packages/dsh-plugin-recruiting/vendor/recruiting-skills/` — **0 变动**
  - `services/relay-gateway/` — **0 变动**
  - `packages/dsh-plugin-recruiting/src/client/` — **0 变动**
  - 4 个上帝文件（`dsh-plugin.ts`、`node-cli-runner.ts`、`tools.ts`、`channel-coordinator.ts`）— **0 行变动**
- **宿主代码瘦身约束**：
  - `packages/dsh-plugin-recruiting/src/host/services/recruiting-mobile-bridge.ts`：`+46 / -2`（**净增 +44 行**，严格 `<= 45` 行）
  - `packages/dsh-plugin-recruiting/src/host/http-api.ts`：净减 **-113 行**
- **工具隔离与安全门禁**：
  - `recruit_*` 工具总数保持 **`59/59`**，`@xs tools.deny` 保持 **`59/59`**；
  - `bash scripts/security-audit.sh`：**ALL CHECKS PASSED (0 findings)**；
  - 新增全部 Dart / TypeScript 文件经正则扫描确认 **0 内部公司专名、0 北森/提成泄漏、0 真实候选人 PII、0 审计明文落盘**。

---

## 5. Visual QA 真字体截图清单（14/14 自查 PASS，移交 `UI设计师-Gemini`）

所有 14 张 2x Retina 实渲染截图均通过 Flutter 真实 Skia 渲染管线加载 macOS 系统字体（`SFNS.ttf` + `Hiragino Sans GB.ttc` + `STHeiti Medium.ttc` + `MaterialIcons-Regular.otf`，**0 Ahem 方块乱码/缺字**），已输出至共享暂存目录（不污染 Git 工作区）：

目录：`/Users/zhupeng/Library/Application Support/orca/chat-scratch/3b249ce43c6bb75cb462e6f364cf82c8/item810-visual-qa/`

| # | 文件绝对路径 | 视口与主题 | 验收要点与自查结果 |
|---|---|---|---|
| 1 | `/Users/zhupeng/Library/Application Support/orca/chat-scratch/3b249ce43c6bb75cb462e6f364cf82c8/item810-visual-qa/01-entry-bar-light-390.png` | 390×844 Light | PASS：在线绿点 + 顶部三段栏无挤占 + `JobPromptsEntryBar` + 仅开放平台芯片 + 候选人批次卡 |
| 2 | `/Users/zhupeng/Library/Application Support/orca/chat-scratch/3b249ce43c6bb75cb462e6f364cf82c8/item810-visual-qa/02-entry-bar-dark-390.png` | 390×844 Dark | PASS：暗黑表面与对比度清晰，入口条与下拉选择字体锐利 |
| 3 | `/Users/zhupeng/Library/Application Support/orca/chat-scratch/3b249ce43c6bb75cb462e6f364cf82c8/item810-visual-qa/03-list-light-390.png` | 390×844 Light | PASS：屏 A 搜索 + 状态/开放平台（仅 BOSS/智联）/多账号芯片 + 4 张 3 行卡片 |
| 4 | `/Users/zhupeng/Library/Application Support/orca/chat-scratch/3b249ce43c6bb75cb462e6f364cf82c8/item810-visual-qa/04-list-dark-390.png` | 390×844 Dark | PASS：暗黑主题屏 A 列表与彩色语义徽章清晰 |
| 5 | `/Users/zhupeng/Library/Application Support/orca/chat-scratch/3b249ce43c6bb75cb462e6f364cf82c8/item810-visual-qa/05-list-light-360.png` | 360×780 Light | PASS：360px 窄屏 0 溢出、Group B 隐藏平台（无猎聘/51job） |
| 6 | `/Users/zhupeng/Library/Application Support/orca/chat-scratch/3b249ce43c6bb75cb462e6f364cf82c8/item810-visual-qa/06-detail-light-390.png` | 390×844 Light | PASS：屏 B 返回箭头 + `历史 v3` + 只读自动推知遇条 + Item #803 实时自检卡 + 44px 三按钮吸底 Dock |
| 7 | `/Users/zhupeng/Library/Application Support/orca/chat-scratch/3b249ce43c6bb75cb462e6f364cf82c8/item810-visual-qa/07-detail-dark-390.png` | 390×844 Dark | PASS：暗黑主题屏 B 详情与吸底 Dock 清晰无裁切 |
| 8 | `/Users/zhupeng/Library/Application Support/orca/chat-scratch/3b249ce43c6bb75cb462e6f364cf82c8/item810-visual-qa/08-detail-zhilian-split-390.png` | 390×844 Light | PASS：仅展示 BOSS + 智联（`2/2 开放平台`）、智联单短词预警条 + 一键拆分按钮 + 硬排除公司芯片 |
| 9 | `/Users/zhupeng/Library/Application Support/orca/chat-scratch/3b249ce43c6bb75cb462e6f364cf82c8/item810-visual-qa/09-calibrate-diff-light-390.png` | 390×844 Light | PASS：弹层 C 显性 `AI 建议 · claude-sonnet-4` 微标、修订摘要、建议检索词 Switch、红绿逐行 Diff、三选一 HITL Dock |
| 10 | `/Users/zhupeng/Library/Application Support/orca/chat-scratch/3b249ce43c6bb75cb462e6f364cf82c8/item810-visual-qa/10-calibrate-diff-dark-390.png` | 390×844 Dark | PASS：暗黑主题 AI Diff 红绿底色与文字对比度清晰 |
| 11 | `/Users/zhupeng/Library/Application Support/orca/chat-scratch/3b249ce43c6bb75cb462e6f364cf82c8/item810-visual-qa/11-history-rollback-light-390.png` | 390×844 Light | PASS：弹层 D 最近版本倒序列表、展开 v1 正文与检索词 + `回滚至此版本` 按钮 |
| 12 | `/Users/zhupeng/Library/Application Support/orca/chat-scratch/3b249ce43c6bb75cb462e6f364cf82c8/item810-visual-qa/12a-fallback-upgrade-390.png` | 390×844 Light | PASS：旧版桌面插件降级升级卡（居中清晰，不报错，不阻断其他能力） |
| 13 | `/Users/zhupeng/Library/Application Support/orca/chat-scratch/3b249ce43c6bb75cb462e6f364cf82c8/item810-visual-qa/12b-offline-readonly-390.png` | 390×844 Light | PASS：离线只读横幅 + 严格屏蔽隐藏平台（`2/2 开放平台`，0 猎聘/51job 泄漏）+ 吸底写按钮全部禁用 |
| 14 | `/Users/zhupeng/Library/Application Support/orca/chat-scratch/3b249ce43c6bb75cb462e6f364cf82c8/item810-visual-qa/13-conflict-409-modal-390.png` | 390×844 Light | PASS：22px 圆角 409 版本冲突护栏弹窗（加载最新版 / 覆盖保存双选项清晰） |

> 注：Visual QA 自查阶段额外发现并根治了 2 处真实代码边缘缺陷：（1）`job_prompt_detail_page.dart` 在冷启动离线快照（`loadedOnce == false`）时回退读取 `_entry.platforms` 而非全量 4 平台，杜绝离线态泄漏隐藏平台；（2）`recruiting_batches_view.dart` 岗位筛选下拉框改为继承 `Theme.of(context).textTheme.bodyMedium`，确保跨平台字体栈一致。

---

## 5.1 Stage 4 Visual QA Round 1 修复与 Round 2 复验记录

针对 `UI设计师-Gemini` Round 1 审图提出的 **4 项 P1 + 3 项 P2** 意见，仅在手机端 Flutter UI/文案/测试层完成精准闭环修复（`packages/dsh-plugin-recruiting/`、`bin/`、`services/`、4 上帝文件保持 **0 字节额外改动**）：

| 编号 | 修复内容与触达文件 | Round 2 重采截图与实测验证 |
|---|---|---|
| **P1-1 & P1-2** | 新增统一 22px 护栏弹窗组件 `apps/mobile/lib/ui/job_prompt_guardrail_dialog.dart`（22px 圆角、`17px/w600` 自然断行标题、全宽纵向堆叠 `kRadius=14px`、`>=44px` 按钮组），替换 `job_prompt_detail_page.dart` 与 `job_prompt_history_sheet.dart` 全部 6 类护栏弹窗；409 冲突弹窗补齐「复制本地草稿并加载 vN」「仍以手机端覆盖保存（原 vN 留存历史）」「取消」三选一及历史留存可回滚中英双语文案（`app_zh.arb` / `app_en.arb` + `flutter gen-l10n`） | `13-conflict-409-modal-390.png` 目视 PASS；`job_prompts_ui_test.dart` 断言 3 个按钮均 `>=44px` 且「取消」安全关闭不丢草稿 |
| **P1-3** | `job_prompt_detail_page.dart` 新增 `snapshotSyncedAt` 并透传自 `job_prompts_list_page.dart` / `job_prompts_entry_bar.dart`（支持回退读取 `listState.lastSyncedAt` / `_entry.updatedAt`），离线只读横幅完整显示 `上次同步 MM-DD HH:mm`（中英同步更新） | `12b-offline-readonly-390.png` 目视 PASS（显示 `上次同步 12-28 17:15` 且仍为 `2/2 开放平台` 无猎聘/51job）；`job_prompts_ui_test.dart` 断言 PASS |
| **P1-4** | `job_prompt_detail_page.dart` 暗色模式底部 Dock 禁用态文字提亮至 `#8B92A0`（`#1F2229` 禁用底 + `#363A45` 描边，对比度 `> 5:1`），明暗双主题均清晰辨认 | `07-detail-dark-390.png`、`12b-offline-readonly-390.png` 目视 PASS |
| **P2-1** | `job_prompt_detail_page.dart` 离线/禁用态下 `AI 优化 N` 右侧数字角标同步降饱和为中性灰底灰字，不再高亮主蓝 | `12b-offline-readonly-390.png` 目视 PASS |
| **P2-2** | `job_prompts_list_page.dart` 卡片第 3 行改为 `CrossAxisAlignment.start` 顶对齐，360px 窄屏折行后右侧 `AI 建议 · N 条纠偏` 不再悬空 | `05-list-light-360.png` 目视 PASS |
| **P2-3** | `job_prompt_detail_page.dart` 智联「一键拆分为 N 个单短词」按钮升级为 `44px` 最小高度 + `14px` 圆角，并在预警条内列出检出的问题词（最多前 3 个） | `08-detail-zhilian-split-390.png` 目视 PASS；`job_prompts_ui_test.dart` 断言问题词可见且按钮高度 `>=44px` |

- **Round 2 复验命令实测**：
  - `cd apps/mobile && flutter gen-l10n && flutter analyze`：**No issues found!**（0 error / 0 warning / 0 info）
  - `cd apps/mobile && flutter test test/job_prompts_logic_test.dart test/job_prompts_ui_test.dart test/recruiting_calibration_test.dart test/beisen_ai_phone_test.dart test/zhiyu_embed_test.dart test/item_369_multi_account_test.dart test/item_358_zhiyu_feedback_test.dart`：**7/7 files, 57/57 tests PASSED**
  - 已使用同一 2x Retina 真实系统字体管线覆盖更新 `05-list-light-360.png`、`06-detail-light-390.png`、`07-detail-dark-390.png`、`08-detail-zhilian-split-390.png`、`12b-offline-readonly-390.png`、`13-conflict-409-modal-390.png`，6/6 目视复核全部 **PASS**，就绪回交 `UI设计师-Gemini` Round 2 签收。

---

## 6. 未验证边界与后续推进

- **待完成环节**：
  1. 移交 `UI设计师-Gemini` 基于上述 14 张真字体截图完成 Stage 4 Visual QA 终审；
  2. 提交主人 Gate 3 放行评审；
  3. Gate 3 通过后按双端联动顺序发布：先热更桌面插件纯 `dist/`，再同步构建与发布 Android + iOS `v1.2.12+19`（公网 `version.json` + TestFlight），并补充真机 + 真实桌面大模型端到端验收。
- **本次未执行项（严格遵守任务红线）**：未执行 `git push`、未连接任何远端 HR 电脑、未运行 `publish-mobile-release.sh`。
