# Item #510 校准台界定与关键词 P0 全链路真生效验证报告（Gate 3 Verification Report）

> **关联文档**：
> - Gate 1+2 合稿方案：[item-510-calibration-single-source-of-truth-spec.md](item-510-calibration-single-source-of-truth-spec.md)
> - Gate 3 上线与回滚清单：[item-510-release-checklist.md](item-510-release-checklist.md)
>
> **验证环境**：macOS · Node **`v24.14.1`** · Vitest `v3.2.7` · ESLint `v9.39.5`（`--max-warnings 0`）  
> **验证日期**：`2026-12-21`  
> **代码范围**：纯 `ciqtek-zhiyu-dsh` 单仓（分支 `zhupeng0812-pixel/audit-calibration-keywords-bot`，基于 `524164c`）；**未改动 `recruiting-skills` 仓，未改动 `vendor/recruiting-skills/`（`0 bytes`）**  
> **状态**：**全部 Node `v24.14.1` 构建、Lint、Vitest、Golden Eval `150/150`、北森 Offer、安全审计与 15 路径零触碰守卫 100% 全绿（待 Owner Gate 3 签核后推送与串行热挂）**

---

## 1. 五大 P0 支柱落地清单

| 支柱 | 核心改动文件 | 落地结果摘要 |
| :--- | :--- | :--- |
| **Pillar 1 — 修死 3 处静默失效 Bug** | `src/host/services/job-prompt-store.ts`<br>`src/host/tools.ts`<br>`src/host/dsh-plugin.ts` | ① **Bug 1（单账号旧 `platform:jobId` 遮蔽）**：`JobPromptStore` 新增 `isMultiAccountPlatform`、`hasDistinctRecruitmentTracks`、`findSingleAccountShadowedLegacyItems`、`ensureLegacyArchivedSnapshots`；单账号 `upsert` / `bindFromHistory` 写时无损继承 `autoPushConfig`（含 `enabledAt` 水位线）/`calibratedAt`/`handedOverAt`/`boundFrom`/`revisions`/`version`/`platformKeywords`/`jobStatus` 并保底写入 `archivedJobs` 后退役旧记录；`resolveForJob` 读期增加 `archivedJobs` `jobId→jobTitle` 桥接与单账号严格更新时间戳判胜（兼顾存量 6 机已并存双记录开箱即愈，100% 守护多账号 Plan A、社招/校招同标题双轨、晚写具体记录优先 3 条不变量）。<br>② **Bug 2（`platformKeywords` 剥离与列表/`all` 0 词）**：`JOB_PROMPT_RECORD_SCHEMA`（全嵌套 `additionalProperties: false`）与 `formatLosslessJobPromptGetResult` 完整透出结构化 `platformKeywords` 与 `zhilianSearchKeywords`；列表模式逐项执行 `assembleJobPromptForPlatform`；`recruit_channel_jobs` 与 `attachPromptToPlatformCandidatePayload` 补齐 `version`、`calibrationStatus` 与结构化 `platformKeywords`。<br>③ **Bug 3（`slot-2` 专属 Bot 串读主号）**：`dsh-plugin.ts` 显式透传 `{ sessionId, callerBotHandle, signal }`；`tools.ts` 经 `resolveAmbientAccountBinding()` + `resolveToolAccount()` 自动锁定专属 Bot 的 `boundAccountId` 并复用 `BOT_ACCOUNT_SCOPE_VIOLATION` 硬门禁（`guard-policy.ts` 严格 **`0 bytes`** 未改）。 |
| **Pillar 2 — 智联单短词校验与历史兼容** | `src/shared/zhilian-keywords.ts`（新增）<br>`src/client/components/CalibrationDiffDrawer.tsx`<br>`src/host/services/job-prompt-store.ts` | ① 新建零依赖共享纯模块 `zhilian-keywords.ts`（`inspectZhilianKeywords`、`expandZhilianKeywordsForRead`、`isZhilianCompoundSlashToken`），保留 `C/C++`/`CP/MAS` 等 ASCII 复合技术斜杠词，仅作用于 `zhilian` 绝不破坏 BOSS/猎聘/51job 多词词表。<br>② `CalibrationDiffDrawer.tsx` 复用既有抽屉样式 Token，仅在智联词条存在空格/斜杠/学历城市泛词时展示内联警示条（含折叠头轻量徽标）与「一键拆分为 N 个单短词」按钮（仅回填输入框，不绕过人工静默写盘）。<br>③ 存量 12-11 历史多词词库走读期非破坏展开 `expandZhilianKeywordsForRead`，**磁盘 `job-prompts.json` 0 字节改动**。 |
| **Pillar 3 — 引擎级唯一口径真源 + 搜前生效 + 可审计** | `src/host/dsh-plugin.ts`<br>`src/host/services/job-prompt-store.ts`<br>`src/host/tools.ts`<br>`src/host/services/compact-card-projector.ts`<br>`src/shared/schemas.ts`<br>`src/shared/types.ts`<br>`src/host/services/talent-pool-store.ts` | ① `RECRUITING_SCHEDULED_ROUND_SOP_V3` 升级为 **`7` 行**（`<= 10` 行，完整保留 Item #441/#501 全部 21 个既有规范 Token），置顶条款 `0.` 明确校准台最新界定与 `platformKeywords` 为唯一真源、自动覆盖 `schedule.json` 旧口径与旧词表（`0 bytes` 不动定时任务）。<br>② `JobPromptStore` 新增 `mtimeMs` 缓存 `getSnapshotSync()`、`onChange()` 与 `listResolvedActivePromptsSync()`；`dsh-plugin.ts` 在 `agent/created` & `turn/start` 挂载独立 Section `recruiting:calibration-truth`（`order: 115`，硬上限 `<= 3,600` 字符，关键词优先保底，长画像自动 `[已精简]` 引导 `recruit_job_prompt_get`，未变更时零重建护 KV Cache），**`@xs`、`[DINGTALK_HM_SESSION]` 与 `@beisen` 严格 `0 bytes` 硬隔离**。<br>③ 加固 `recruit_channel_search`：省略顶层 `jobId`（仅 `input.jobId`/`jobNumber`/`jobTitle`）仍匹配并附带 `jobPrompt`；搜索词偏离校准台词表时返回轻量非阻塞 `calibrationKeywordNotice` 并渲染 `【校准台词表提示】`。<br>④ `recruit_round_save_review` 权威落盘向后兼容可选审计字段 `jobPromptKey`、`jobPromptVersion`、`jobPromptUpdatedAt`、`jobPromptCalibrationStatus` 至轮次 JSON 与 `TalentPoolEvaluationRecord`（Zero-PII，旧轮次 Schema 100% 兼容）。 |
| **Pillar 4 — 极简同步 4 份非猎聘通用手册** | `presets/zhiyu-recruiting/AGENTS.md`<br>`presets/skills/zp-dispatch-playbook/SKILL.md`<br>`presets/skills/boss-cli-manual/SKILL.md`<br>`presets/skills/zhilian-cli-manual/SKILL.md` | 仅更新 4 份非猎聘/通用手册中校准台唯一真源覆盖旧定时文案与词表的极简条款（修正 `zhilian-cli-manual` 原「合并」冲突表述）；`liepin-cli-manual`、`51job-cli-manual`、`beisen-flow-manual`、`bots-team.json` 严格 **`0 bytes`** 未改。 |
| **Pillar 5 — 测试、Golden Eval 与发布清单** | `tests/item-510-calibration-truth.test.ts`（新增）<br>`eval/item-510-eval-suite.ts`（新增）<br>`eval/run-eval.mjs` | 新增 `T-510-01..07`（`7/7`）Vitest 单测与 `E-510-01..06`（`6/6`）Golden Eval，总 Golden Eval 达到 **`150/150`（100%）**。 |

---

## 2. 全量门禁实测矩阵（Node `v24.14.1`）

| 序号 | 门禁项 | 执行命令（均锁定 Node `v24.14.1`） | 实测结果 | 状态 |
| :---: | :--- | :--- | :--- | :---: |
| 1 | TypeScript 构建 + Client 打包 | `cd packages/dsh-plugin-recruiting && npm run build` | **`0 errors`**；产出 `dist/client.js`（`1,142,940 B` / `1116.2 kB`）、`dist/host/dsh-plugin.js`（`592,529 B`）、`dist/index.js`（`161 B`）、`dist/recruiting.css`（`154,709 B` / `151.1 kB`） | PASS |
| 2 | ESLint 严格零警告 | `cd packages/dsh-plugin-recruiting && npm run lint` | **`0 errors`, `0 warnings`**（`eslint . --max-warnings 0`） | PASS |
| 3 | 全量 Vitest 单元测试 | `cd packages/dsh-plugin-recruiting && npm test` | **`115/115` 文件 PASS · `743/743` 用例 PASS**（含新增 `tests/item-510-calibration-truth.test.ts` **`7/7`**，耗时 `16.50s`） | PASS |
| 4 | 独立 CLI 超时终止单测 | `cd packages/dsh-plugin-recruiting && npx vitest run tests/cli-timeout-termination.test.ts` | **`1/1` 文件 PASS · `9/9` 用例 PASS**（耗时 `2.42s`） | PASS |
| 5 | 全量 Golden Eval Suite | `cd packages/dsh-plugin-recruiting && npm run eval` | **`150/150`（100%）PASS**（原 `144/144` + 新增 `E-510-01..06` **`6/6`**；Schema 合法率 `100%` · 原文溯源命中率 `100%` · 越权拦截率 `100% / 100% / 100%`，耗时 `8.21s`） | PASS |
| 6 | 北森 Offer 独立技能单测 | `node --test skills/beisen-offer/scripts/tests/beisen-offer.test.mjs` | **`7/7` PASS** | PASS |
| 7 | 仓库安全审计 | `bash scripts/security-audit.sh` | **`0 findings`**（私密密钥 / Tailscale IP / 个人主目录路径 / SSH / Token / 提成原件全 PASS） | PASS |
| 8 | 工具总数与 `@xs` 隔离守恒 | `E-510-06` + `T-510-05` + `E-BS-09` + `E-342-02` | 原生工具严格 **`59/59`**；`@xs tools.deny` 严格 **`59/59`**；`@xs` 与 `[DINGTALK_HM_SESSION]` 在 `recruiting:calibration-truth` 中严格 **`0 bytes`** | PASS |
| 9 | 15 处零触碰路径 diff 强断言 | `git diff --stat 524164c -- <15 forbidden paths>` | 输出完全为空（**`0 bytes` diff**） | PASS |
| 10 | 本机运行态零污染核验 | 测试前后比对 `~/.local/share/zhiyu-workbench/.workbench/job-prompts.json` SHA-256 及隔离 tmpdir | 测试前/后 `job-prompts.json` SHA-256 严格一致（`b45a0b4d81affe8dc012dba02252569fc2074411a0a48a13df3a36010923dcfb`）；全部 Vitest/Eval 仅使用独立 `os.tmpdir()` 并于结束清理，**`0 bytes` 测试污染** | PASS |

---

## 3. 新增用例覆盖明细（`T-510-01..07` & `E-510-01..06`）

### 3.1 新增 Vitest 单测（`packages/dsh-plugin-recruiting/tests/item-510-calibration-truth.test.ts` — `7/7 PASS`）

- **`T-510-01`**：单账号 `all:title:*` 保存无损继承 `autoPushConfig`（含原 `enabledAt` 水位线）、版本号自 `v1` 升 `v2`、退役旧 `boss:job-101` 并桥接 `archivedJobs`、仅传 `jobId`（省略 `jobTitle`）精准命中 `v2`；同时验证存量双记录（旧 `zhilian:Z1` + 新 `all:title:*`）读期即愈并继承旧 `autoPushConfig`。
- **`T-510-02`**：多账号 `boss:default` vs `boss:slot-2` 在保存 `all:title:*` 后零退役、零覆盖、零串读。
- **`T-510-03`**：`JOB_PROMPT_GET_OUTPUT_SCHEMA` 严格通过 `assertExplicitAdditionalProperties`；单查、列表模式（无 `jobId`/`jobTitle`）、`platform="all"` 均完整保留结构化 `platformKeywords`；`recruit_channel_jobs` 与 `recruit_channel_recommend` 透出 `version`、`calibrationStatus` 与 `platformKeywords`。
- **`T-510-04`**：`slot-2` 专属 Bot 通过 DSH 工具包装层传入 `sessionId` 调用 `recruit_job_prompt_get` 省略 `account`（甚至省略 `platform`）自动锁定 `slot-2` 绝不串读 `default`；显式传 `account: "default"` 或 `platform: "zhilian"` 硬拒 `BOT_ACCOUNT_SCOPE_VIOLATION`；`@zp` 仍可跨槽位查看。
- **`T-510-05`**：`RECRUITING_SCHEDULED_ROUND_SOP_V3` 保持 `7` 行（`<= 10`）；15 岗 × 3,000 字长画像搜前注入总长严格 `<= 3,600` 字且完整保留关键词与 `[已精简]` 提示；Cordis `agent/created` 挂载 `order: 115`、`turn/start` 变更感知即时刷新（无变更时零重建）；`@xs`、`[DINGTALK_HM_SESSION]`、`@beisen` 严格 `0 bytes` 注入；`ALL_RECRUITING_TOOL_NAMES` 与 `@xs tools.deny` 维持 `59/59`。
- **`T-510-06`**：智联单短词校验正确拆空格/斜杠并去元词、保留 `C/C++`；`CalibrationDiffDrawer` 渲染产出 `data-testid="zhilian-keywords-warning"` 与 `data-testid="zhilian-keywords-clean-btn"` 且仅限智联（BOSS 零误报）；`recruit_channel_search` 省略顶层 `jobId` 仍附带 `jobPrompt` 且偏离词表产出非阻塞 `calibrationKeywordNotice`（`【校准台词表提示】`），读期展开不改写磁盘 `job-prompts.json`（0 bytes 变动）。
- **`T-510-07`**：`recruit_round_save_review` 权威落盘 `jobPromptKey`/`jobPromptVersion`/`jobPromptUpdatedAt`/`jobPromptCalibrationStatus` 到轮次文件与 `TalentPoolEvaluationRecord`；不含新字段的旧版轮次 JSON 通过 `reviewRoundFileSchema.parse` 100% 兼容。

### 3.2 新增 Golden Eval（`packages/dsh-plugin-recruiting/eval/item-510-eval-suite.ts` — `6/6 PASS`）

| Eval ID | 验证场景 | 实测结果 |
| :---: | :--- | :---: |
| **E-510-01** | 单账号旧 `platform:jobId` 防遮蔽 + `archivedJobs` 桥接 + `autoPushConfig` 水位线保留 + 社招/校招双轨隔离 | PASS（`28ms`） |
| **E-510-02** | `recruit_job_prompt_get` 全模式透出 `platformKeywords` + `slot-2` 专属 Bot 自动锁槽与 `BOT_ACCOUNT_SCOPE_VIOLATION` | PASS（`50ms`） |
| **E-510-03** | 引擎 SOP V3 真源条款（`7` 行）+ `recruiting:calibration-truth` 搜前注入预算硬控（`<= 3,600`）与 `@xs`/HM 零注入 | PASS（`11ms`） |
| **E-510-04** | 智联单短词校验/非破坏读期展开 + `recruit_channel_search` 缺顶层 `jobId` 加固与 `calibrationKeywordNotice` | PASS（`118ms`） |
| **E-510-05** | `recruit_round_save_review` 落盘 `jobPromptVersion` 审计闭环与旧轮次向后兼容 | PASS（`32ms`） |
| **E-510-06** | 全红线守卫：`59/59` 工具数与 `@xs tools.deny 59/59` 守恒 + 15 处零触碰路径 `0 bytes` diff | PASS（`165ms`） |

---

## 4. 15 处零触碰路径核验与构建产物 SHA-256

### 4.1 15 处零触碰路径（实测全部 `0 bytes` diff）

1. `packages/dsh-plugin-recruiting/vendor/recruiting-skills/`
2. `packages/dsh-plugin-recruiting/src/host/guard-policy.ts`
3. `packages/dsh-plugin-recruiting/src/host/services/commission-isolation.ts`
4. `packages/dsh-plugin-recruiting/assets/beisen/` 及 `packages/dsh-plugin-recruiting/bin/recruit-beisen-web.mjs`
5. `skills/beisen-offer/`
6. `presets/skills/beisen-flow-manual/`
7. `presets/skills/liepin-cli-manual/`
8. `presets/skills/51job-cli-manual/`
9. `presets/commission-bot.json`、`presets/sales-commission/`、`presets/bots-team.json`
10. `apps/mobile/`
11. `patches/`
12. `services/relay-gateway/`
13. `package.json`、`package-lock.json`
14. `packages/dsh-plugin-recruiting/package.json`、`packages/dsh-plugin-recruiting/package-lock.json`
15. `scripts/migrate-recruiting-schedules.mjs`

### 4.2 关键构建与手册产物 SHA-256（Node `v24.14.1`）

| 产物路径 | 字节数 | SHA-256 |
| :--- | ---: | :--- |
| `packages/dsh-plugin-recruiting/dist/client.js` | `1,142,940` | `d38ebbde7a3f5a0d43866c72ceafaffbdec1555544cccb372e79e3383ff48103` |
| `packages/dsh-plugin-recruiting/dist/host/dsh-plugin.js` | `592,529` | `ac1abdf7bd493c4d674607dda8f2f9b7b7593197cd1b8e35c0d364a5cca63805` |
| `packages/dsh-plugin-recruiting/dist/index.js` | `161` | `06f5853b708a4fad29a1d8d0529f04265c1c7b9d1b2ec705e7250dfde191ad5f` |
| `packages/dsh-plugin-recruiting/dist/recruiting.css` | `154,709` | `d07ae9dc54029a183ac9ef63a5eb04c6fdddafbc2e6d09c06e7e7ecec1dbd12d` |
| `presets/zhiyu-recruiting/AGENTS.md` | — | `c9ec9deef7f82514627c752b8a7a4535ff02f7257cdfb042edf1a52ea041dc7e` |
| `presets/skills/zp-dispatch-playbook/SKILL.md` | — | `4b66a5c9110a9e87c7b3f90ea8728fd0c6f725d68d61b00f8d3290def54a43cb` |
| `presets/skills/boss-cli-manual/SKILL.md` | — | `aab7d41ccbe4d5a51507dbf57841e2175ad791c92720ac73bdd26e6c21e90d7d` |
| `presets/skills/zhilian-cli-manual/SKILL.md` | — | `d340e72456c49c5361f3a45dede5a4f5b4f37fde13b140bacc1032deb3ea756e` |

---

## 5. 诚实边界说明

- 本阶段严格遵守 Gate 3 前红线，**未执行 `git push`**、**未重启或热挂本机/远端 DSH Desktop**、**未对真实线上 BOSS/智联平台发起网络请求**；真实线上定时会话的 `recruiting:calibration-truth` 搜前命中率与 `CalibrationDiffDrawer` 人工交互一键拆词体验将在 Owner 批准 Gate 3 后于金丝雀机（Owner Local Mac）首轮实测验证。
- 仓库 `packages/dsh-plugin-recruiting/assets/beisen/assets/data/*.json` 属 `.gitignore:28` 忽略的本地北森离线数据文件，本工作树同步了与基线一致的只读忽略文件以保证 `E-BS-06/07` 与 `E-OFFER-01` 全量离线回归通过，Git 跟踪与 `git diff` 均为 `0 bytes`。
