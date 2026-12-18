# Item #423 验证报告：`recruit_local_ledger_summary` 日报指标虚高根治

> **关联文档**：
> - [docs/04-item-423-release-checklist.md](docs/04-item-423-release-checklist.md)
>
> **目标问题**：根治 `recruit_local_ledger_summary`（`@zp` 每日招聘总账/收班日报）在 DSH 重启或磁盘同步后将历史已推知遇、历史审阅台人选与历史简历误计入当日的问题（2026-12-18 线上复现：误报“推知遇 19 人 · 审阅台新增 558 人 · 读简历 955 份”）。
>
> **变更范围**：单仓精准修复（仅 `ciqtek-zhiyu-dsh` 插件核心逻辑与单元测试；**零 `recruiting-skills` 改动、零移动端发布、零引力波节点触碰、零 `47.111.167.219` 触碰、零 `git push`、零个人主目录路径、零真实候选人 PII**）。
>
> **验证环境**：Node `v24.14.1` · 线性基于 `ad614b86a59d`（Item #419 Wave 2）。

---

## 1. 根因定位与精准修复摘要

| 缺陷链路 | 根因 | Item #423 修复措施 |
| :--- | :--- | :--- |
| **1. 手动/Bot 推知遇缺失真实推送时间戳 `pushedAt`** | `ZhiyuClient.pushBatch` 仅对 `auto` 推送写入 `autoPushedAt`，手动 HTTP 与 Bot `previewOrExecuteBotPush` 推送后 `autoPushedAt: null` 且 `reconciledAt: null`。 | - `CandidatePushState` / `PushTransaction` 新增向后兼容可选字段 `pushedAt?: string \| null`（同步更新 `src/shared/types.ts`、`src/shared/schemas.ts` 及 `src/shared/push-timestamp.ts`）。<br>- `ZhiyuClient.pushBatch` 在所有成功路径（HTTP 手动 / Bot / 自动推）与 `reconcilePushTransaction` 均落盘真实 `pushedAt`（对账优先取远端批次 `createdAt` / `tx.createdAt` 而非当日 `now`）。<br>- `ZhiyuPushService`、`CaptureBatchStore`、`TalentPoolStore` 合并同级状态时始终保留既有最早真实 `pushedAt`，绝不覆盖为 `now`。<br>- `TalentPoolStore.hydrateFromLiepinLedgerAndRounds`（Step 3c）从本地 `.workbench/push-transactions/*.json` 零网络精准回填历史 `succeeded` 条目的真实 `pushedAt`，绝不伪造 `new Date()`，且严格保留原 `profile.updatedAt`。 |
| **2. `LocalLedgerAggregator` 滥用 `item.updatedAt` 回退** | `local-ledger-aggregator.ts` 在统计 `zhiyuPushedTotal`、`calibrationNewEntries`、`poolResumesInRange` 三项时均回退或并入了 `item.updatedAt`，导致任一历史条目只要被同步刷新 `updatedAt` 就会被计入当日。 | - **推知遇**：仅取真实推送时间 `pushState?.pushedAt ?? pushState?.autoPushedAt ?? pushState?.reconciledAt` 或本地 `push-transactions/*.json` 对应成功事务时间；**彻底移除 `item.updatedAt` 回退**；缺失真实时间的遗留条目绝不计入当日，同时通过向后兼容字段 `zhiyuPushedCumulative` 与日报文案 `（自动 X / 手动 Y；历史累计 Z 人）` 清晰区分当日与历史累计。<br>- **审阅台新增**：彻底移除 `item.updatedAt`，仅以 `item.firstSeenAt` 落入区间为准（仅当 `firstSeenAt` 缺失/非法时回退 `originalResumeArchivedAt ?? greetedAt`）。<br>- **读简历**：彻底移除 `item.updatedAt`，仅以 `item.originalResumeArchivedAt` 落入区间为准（保留 `Math.max(sqliteStats.resumesRead, poolResumesInRange)`）。 |
| **3. 磁盘重同步无差别刷新历史 `updatedAt`** | `hydrateFromLiepinLedgerAndRounds` 每次启动/同步均遍历全部 SQLite 简历与全部历史轮次，在无实质字段变更时无条件将 `updatedAt` 改写为 `nowIso` 并重写数百个 `profile.json`。 | - `TalentPoolStore` 新增忽略 `updatedAt` 的实质等价检测 `areProfilesSubstantivelyEqual`：`recordRoundEvaluationsUnlocked`、`archiveOriginalResumeUnlocked`、`archiveVerifiedOriginalAttachment`、`recordCandidatePushState`、`updateCandidateCalibration`、`recordCandidateGreeted`、`archiveOnlineResumeExport` 在无实质字段变化时跳过重写 `profile.json` 并严格保留既有 `updatedAt`。<br>- 历史水合/别名合并/去重路径保留历史时间戳，重读同 SHA-256 在线简历保留最早 `originalResumeArchivedAt`。 |

---

## 2. 本机工作区只读验证对比（严格 0 写入）

在严格只读模式（直接以只读适配器读取本地 `.workbench/talent-pool/index.json`、`push-transactions/*.json` 与只读 SQLite，校验 `index.json` 的 `mtime` 与文件大小前后 100% 未变）下，针对 `2026-12-18`（Asia/Shanghai）执行修复后的 `LocalLedgerAggregator.summarizeLedger({ range: 'today', includeShiftReport: true })`：

| 指标（2026-12-18 当日） | 修复前（异常虚高） | 修复后（只读实测） | 核对结论 |
| :--- | :---: | :---: | :--- |
| **推知遇（当日）** | `19` 人 | **`3` 人**（智联 3：手动 3 / 自动 0；BOSS 0 / 猎聘 0 / 51job 0） | 与 `.workbench/push-transactions/*.json` 中 `2026-12-18` 真实成功推送事务（09:58 手动 1 笔 + 11:55 Bot 2 笔）100% 精确一致；其余 16 笔为 `2026-12-10..17` 历史推送 |
| **推知遇（历史累计）** | 混入当日 | **`19` 人**（`zhiyuPushedCumulative: 19`，日报显示 `推知遇 **3** 人（自动 0 / 手动 3；历史累计 19 人）`） | 当日与累计界限清晰，无混淆 |
| **审阅台新增（当日）** | `558` / `559` 人 | **`93` 人**（BOSS 88 + 智联 5 + 猎聘 0 + 51job 0） | 消除 ~466 条历史条目被 `updatedAt` 污染导致的虚高 |
| **读简历（当日）** | `955` / `964` 份 | **`301` 份**（BOSS 245 + 智联 56 + 猎聘 0 + 51job 0） | 消除 ~663 条历史简历被 `updatedAt` 污染导致的虚高 |
| **已确认打招呼 / 本人原件** | `92` 次 / `6` 份 | **`92` 次 / `6` 份** | SQLite 与原件归档计数完全稳定 |
| **本地工作区写入检查** | — | **`index.json` `mtime` & `size` 100% 未变（0 字节写入）** | 严格只读验证达标 |

---

## 3. 全量门禁汇总（Node `v24.14.1`）

| 门禁项 | 命令 / 范围 | 结果 | 关键指标 |
| :--- | :--- | :---: | :--- |
| **TypeScript 编译 + Client 打包** | `npm run build` | **PASS** | `0 errors`；产出 `dist/client.js`（`1099.1 kB`）+ `dist/recruiting.css`（`147.7 kB`） |
| **ESLint 静态检查** | `npm run lint` | **PASS** | `0 warnings`、`0 errors`（`--max-warnings 0`） |
| **新增专项单元测试** | `npx vitest run tests/local-ledger-aggregator.test.ts` | **PASS** | **`6/6` 全绿**（覆盖 HTTP/Bot/Auto/对账 `pushedAt` 落盘与保留、历史条目 `updatedAt` 刷今日仍报 `0`、当日精确 `2` 推、`calibrationNewEntries`/`resumesRead` 免疫 `updatedAt`、重同步 0 刷 `updatedAt` 与事务回填） |
| **全量 Vitest 单元测试** | `npx vitest run --maxWorkers=4` | **PASS** | **`110/110` 测试文件、`706/706` 用例全绿**（含 `bot-zhiyu-push-tools` `8/8`、`item-230` `8/8`、`talent-pool-store` `6/6`、`capture-batch-store` `5/5`、`item-340` `6/6`） |
| **独立进程超时终止测试** | `npx vitest run tests/cli-timeout-termination.test.ts` | **PASS** | **`1/1` 文件、`9/9` 用例全绿** |
| **全量 Golden Eval** | `npm run eval` | **PASS** | **`116/116`（100%）** — 含 **`E-340-03` PASS**、**`E-387` `8/8` PASS**（`E-387-03` `0.7ms`）与 **`E-404` `10/10` PASS** |
| **北森个人 Web Offer 测试** | `node --test skills/beisen-offer/scripts/tests/beisen-offer.test.mjs` | **PASS** | **`7/7` 用例全绿** |
| **仓库安全审计** | `bash scripts/security-audit.sh` | **PASS** | **`0 findings`** |
| **零触碰边界核验** | `patches/`, `services/relay-gateway/`, `apps/mobile/`, `package.json`, `package-lock.json`, `guard-policy.ts`, `dsh-plugin.ts`, `vendor/recruiting-skills/`, `channel-coordinator.ts`, `node-cli-runner.ts` | **PASS** | **严格 `0 bytes` diff**；工具总数与 `@xs tools.deny` 维持 `59/59` |
| **路径与 PII 卫生扫描** | 全量新增/修改代码、单测与文档 | **PASS** | 零个人主目录路径、零密钥/凭据、零真实候选人 PII |

---

## 4. 结论

Item #423 单仓精准修复已在 Node `v24.14.1` 下 100% 通过全部构建、Lint、全量 Vitest（`110/110` / `706/706` + `cli-timeout-termination` `9/9`）、Golden Eval（`116/116`）、`beisen-offer`（`7/7`）、安全审计（`0 findings`）、零触碰边界校验及本机工作区只读复核，具备提交 **Gate 3 审批与 6/6 HR Mac 顺序纯热挂** 的全部条件。
