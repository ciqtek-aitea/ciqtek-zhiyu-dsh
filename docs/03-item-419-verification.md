# Item #419 双仓联合验收与离线内嵌 Parity 验证报告（Stage 3 Track 2 Wave 2）

> **关联文档**：
> - [docs/04-item-419-release-checklist.md](docs/04-item-419-release-checklist.md)
>
> **目标问题**：根治 BOSS 新号/副号工作区静态初始化卡点（`WORKSPACE_INITIALIZATION_REQUIRED` + `CANDIDATE_OUTSIDE_WORKSPACE_ROLES`）、智联 `BUDGET_COUNTER_RESET_REQUIRES_REVIEW` 过期缓存时间倒流误报、智联 IM 数字 UID 导致的 `resumeDetail400` 熔断误伤，以及智联历史回溯分页耗尽后的 `HISTORY_BOUNDARIES_UNVERIFIED` 误阻断（Owner 在 Gate 1+2 一次性批准全部 4 条 Track：A + B + C + D）。
>
> **验证环境**：Node `v24.14.1` · 线性基于 `main`（`65e737e44f9ad4cdf4049a1298d75f660aba2e19`，含 Item #418）· 零 `git push` / 零远端写入 / 零个人主目录路径 / 零真实候选人 PII。

---

## 1. 双仓对齐基线与离线 `vendor/recruiting-skills` 打包核验

| 维度 | 实测结果 |
| :--- | :--- |
| **Track 1 (`recruiting-skills`) 基线提交** | `444bfe89c645dcc847e9ad8c1def28bd71252b7d`（`npm test 1505/1505` · `test:contract 33/33` · `test:browser 13/13` · `test:liepin-browser 2/2` · `npm run check 647/647`） |
| **Track 2 (`ciqtek-zhiyu-dsh`) Rebase 基线** | 线性基于 `main` `65e737e44f9ad4cdf4049a1298d75f660aba2e19`（零冲突；Wave 1 Host 实现与单测提交 `3e530264f8681aafeb9bfe1bbdd7b00e35615412`） |
| **离线 `vendor/recruiting-skills` 清单** | `commitSha=444bfe89c645`（对齐 `444bfe89c645dcc847e9ad8c1def28bd71252b7d`）· `version=0.9.0-alpha.1` · `lockHash=18bbeb4ee132e38abc0260b84b5d124f06b0bfd665bc896ecb3d622fc9142836` |
| **4 平台离线 CLI `--help` 冒烟** | `4/4 PASS`（`recruit-liepin` / `recruit-boss` / `recruit-zhilian` / `recruit-51job`，使用 Node `v24.14.1`） |
| **离线内嵌模块零网络运行时断言（Tracks A–D）** | **`4/4 PASS`**（直接 `import` `packages/dsh-plugin-recruiting/vendor/recruiting-skills/` 验证全部 4 条 Track 已生效） |

---

## 2. Track A–D 跨仓实现与内嵌 Parity 核验摘要

| Track | 覆盖范围（双仓 + 离线内嵌） | 关键防线与运行时实证 |
| :---: | :--- | :--- |
| **Track A（P0）** | **Track 1**：`packages/boss/scripts/{workspace,operations,workspace-unread}.mjs` 支持显式 `policy.jobScopeMode: "live-platform-jobs"`。<br>**Track 2**：`channel-coordinator.ts` 新增 `ensureBossLiveJobWorkspacePolicy(workspaceDir, identity?)`，同时在 `ensurePlatformWorkspaceReady` 与 `autoBindBossWorkspaceAfterWhoami` 中调用（覆盖 `boss:default` 与 `boss:slot-2` 等副号）。 | - 无 `jobScopeMode` 时原子写入 `'live-platform-jobs'`，保留 `paidSearchMaxCardsPerRound: 0`、`defaultExternalPush: false`、已有 `roles` 及自定义 `jobScopeMode`。<br>- 无 `organization.name` 且 `whoami` 含 `companyName` 时自动补填，绝不覆盖已有非空组织名。<br>- 补齐默认/副号 `runtime.sourceRoot` 与 `runtime.sessionCache`，`expectedUserId` 已绑定时幂等初始化 `boss-ledger.sqlite`。<br>- `LOGIN_IDENTITY_MISMATCH` 硬拦截保持 0 写入；未配置 `jobScopeMode` 的旧工作区保持 `ready: false`（100% 向后兼容）；付费搜索保持 Fail-Closed。 |
| **Track B（P0）** | **Track 1**：`packages/zhilian/scripts/{api,zhilian,contact,round-budget,channel-quota,source-channel-budget}.mjs` + `cli/errors.mjs` 实现 `minVerifiedAt`、实时 `quota` 写穿透、`resume` 缓存失效与 pre-send 1 次实时刷新。<br>**Track 2**：`node-cli-runner.ts` 在智联打招呼预算生成处提取并校验 `quotaRes.data?.fetchedAt` 写入 `budgetPayload.baselineAt`（缺失/非法时回退 `new Date().toISOString()`）。 | - 消除 30–50ms 时钟偏斜：`budget.baselineAt` 与 `.quota-cache.json` 的 `verifiedAt` 精确对齐。<br>- 离线模块实测：`readCachedQuota({ minVerifiedAt: T0 + 24s })` 对 `verifiedAt = T0` 返回 `null`，`minVerifiedAt: T0` 命中，`invalidateQuotaCache` 即时失效；真实服务端计数复位与 post-send 校验保持 100% Fail-Closed。 |
| **Track C（P1）** | **Track 1**：`packages/recruiting-core/safety-budget.mjs` 冷却期到期后重置 `endpointErrorStreaks`。<br>**Track 2**：`node-cli-runner.ts` 将 `resumeNumber` 与 `resumeLanguage` 写入 `zhilianConversationCache`，在 `channelResume('zhilian')` 且 `context === 'im'`、且 `resumeNumber` 缺失或纯数字（`/^\d+$/`）时从内存缓存或磁盘 `_dsh-artifacts/conversations-*.json` 自动水合。 | - 离线模块实测：3 次连续 `resumeDetail400` 触发 15 分钟 `ZHILIAN_ERROR_CIRCUIT_OPEN`，冷却到期后单次错误重置连击为 `1` 不再秒锁 15 分钟。<br>- 合法非数字 `resumeNumber` token（如 23/32 位密文）原样透传；非 IM（`recommend` / `search`）寻源水合链路 0 改动。 |
| **Track D（P0）** | **Track 1 + 离线内嵌**：`packages/zhilian/scripts/contact.mjs` 中 `readHistoryCoveringSession` 在合法向后分页返回空页（真实耗尽）且 `historyCoversLatest === true` 时标记 `historyComplete: true` 与 `historyExhaustedBeforeCreatedDate: true`。 | - 离线模块实测复现 `session.createdDate` 早于首条消息 31h 场景：第 1 页覆盖 `lastSentence`、第 2 页返回 `[]` → `historyComplete=true, historyExhaustedBeforeCreatedDate=true, historyPagesFetched=2, historyPageLimitReached=false`；独立 `historyCoversBounds()` 保持严格 `false`，分页触顶与缺最新消息保持 Fail-Closed。 |

---

## 3. 全量门禁汇总（Node `v24.14.1`）

| 门禁项 | 命令 / 范围 | 结果 | 关键指标 |
| :--- | :--- | :---: | :--- |
| **TypeScript 编译 + Client 打包** | `npm run build` | **PASS** | `0 errors`；产出 `dist/client.js`（`1099.1 kB`）+ `dist/recruiting.css`（`147.7 kB`） |
| **ESLint 静态检查** | `npm run lint` | **PASS** | `0 warnings`、`0 errors`（`--max-warnings 0`） |
| **全量 Vitest 单元测试** | `npx vitest run`（离线包构建后全量复跑） | **PASS** | **`109/109` 测试文件、`700/700` 用例全绿**（含 Track A `channel-coordinator.test.ts` 18/18、Track B `zhilian-greet-sourcing-cache.test.ts` 10/10、Track C `item-244-four-platform-hydration.test.ts` 7/7、旧版 `multi-platform.test.ts` 全绿） |
| **独立进程超时终止测试** | `npx vitest run tests/cli-timeout-termination.test.ts` | **PASS** | **`1/1` 文件、`9/9` 用例全绿** |
| **全量 Golden Eval** | `npm run eval` | **PASS** | **`116/116`（100%）** — 含 **`E-387` `8/8` PASS**（`E-387-03` `0.7ms`）与 **`E-404` `10/10` PASS** |
| **北森个人 Web Offer 测试** | `node --test skills/beisen-offer/scripts/tests/beisen-offer.test.mjs` | **PASS** | **`7/7` 用例全绿** |
| **仓库安全审计** | `bash scripts/security-audit.sh` | **PASS** | **`0 findings`**（私钥/内网 IP/个人路径/令牌/密钥零检出） |
| **零触碰边界核验（vs `65e737e`）** | `patches/`, `services/relay-gateway/`, `apps/mobile/`, `package.json`, `package-lock.json`, `guard-policy.ts`, `dsh-plugin.ts` | **PASS** | **严格 `0 bytes` diff** |
| **工具数 & `@xs` 隔离漂移** | `E-BS-09` / `E-347-07` / `E-387-08` / `E-404-10` | **PASS** | **严格 `59` 原生工具 & `@xs tools.deny = 59/59`**（零新增工具、零 Schema 变更） |
| **路径与 PII 卫生扫描** | 全量新增/修改代码、单测与文档 | **PASS** | 零个人主目录路径、零密钥/凭据、零真实候选人 PII |

---

## 4. 结论

Item #419 双仓实现（Track 1 `444bfe89c645dcc847e9ad8c1def28bd71252b7d` + Track 2 Wave 1+2 Host 实现、单元测试与离线 `vendor/recruiting-skills` 打包）已在 Node `v24.14.1` 下 100% 通过全部构建、Lint、全量 Vitest（`109/109` / `700/700` + `cli-timeout-termination` `9/9`）、Golden Eval（`116/116`）、`beisen-offer`（`7/7`）、安全审计（`0 findings`）及零触碰边界校验，具备提交 **Gate 3 发布审批** 的全部条件。
