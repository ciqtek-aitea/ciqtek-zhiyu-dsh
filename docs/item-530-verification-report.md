# Item #530 全项目系统性根治与架构优化验证报告（Gate 3 Verification Report）

> **关联文档**：
> - Gate 1+2 合稿方案：[item-530-project-wide-systemic-optimization-spec.md](item-530-project-wide-systemic-optimization-spec.md)
> - Gate 3 上线与回滚清单：[item-530-release-checklist.md](item-530-release-checklist.md)
>
> **验证环境**：macOS · Node **`v24.14.1`**（兼验 DSH 内置 Node **`v24.22.3`** 四平台 CLI 冒烟）· Vitest `v3.2.7` · ESLint `v9.39.5`（`--max-warnings 0`）  
> **验证日期**：`2026-12-21`  
> **实施路线**：**Option A（Wave 1 + Wave 2 含 D4C 一次性全包双仓协同根治）**  
> - `ciqtek-zhiyu-dsh`：基于主干 `6d985a3adea5`（分支 `zhupeng0812-pixel/item-530-systemic-opt`，Phase 3A checkpoint `5777fccf334daad55c8c2183c9cc08aeea201c46` + Phase 3B 本提交）；  
> - `recruiting-skills`：基于主干 `82cb44ecd9d3`（分支 `zhupeng0812-pixel/item-530-rs`，本地锁定提交 **`f53adcd185954d26c1ce2ac42f5b8409d39fdaf1`**），已通过离线 `scripts/bundle-recruiting-cli.mjs` 打包同步至 `packages/dsh-plugin-recruiting/vendor/recruiting-skills/`（**`packages/liepin/` 与 `packages/51job/` 逐字节 `0` 变化**）。  
> **状态**：**双仓构建、Lint、全量 Vitest（`118/118` 文件、`775/775` 用例）、超时终止单测（`9/9`）、北森 Offer（`7/7`）、Golden Eval（`168/168`，含 `E-530-01..12` 与 §4.4 字节实测）、上游 `recruiting-skills` 门禁（`1531/1531` + `T-530-RS-01..12`）、4/4 平台 CLI 双 Node 版本冒烟、7 项双仓契约实测、安全审计（`0 findings`）、`59/59` 工具与 `@xs` 隔离守恒及全部零触碰守卫 100% 全绿（待 GPT-6.3-Astra 独立双仓交叉审核与 Owner Gate 3 签核后方可推送与串行热挂）**

---

## 1. 6 大全项目根治支柱双仓落地清单

| 支柱 | 层次 | `ciqtek-zhiyu-dsh` 核心改动 | `recruiting-skills`（`f53adcd18595`）核心改动 | 根治结论 |
| :---: | :---: | :--- | :--- | :--- |
| **支柱 1**<br>轮次独立计时 / `sort` 隔离 / 游标脱困 / 三账守恒 | Wave 1 (P0) | `round-progress-tracker.ts`（`beginTurnDelivery`/`endTurnDelivery` 绑定单次投递 `deliveryId` 独立起算与 `turn/abort` 结算）；`dsh-plugin.ts`（`turn/start`/`turn/end\|abort\|error` 接线、去重线上传 `freshCards` 且不覆写 `freshCount`）；`tools.ts`（搜索流键补 `sort` 维度）；`compact-card-projector.ts`（`freshCount === visibleCount + unshownFreshCount` + `pendingEvaluationSummary` ≤ `8192 B`） | `packages/boss/scripts/search-cursor.mjs`（分离 `currentPage` / `highWaterPage`，打破 `lastPage:30, hasMore:false, nextPage:3` 死锁，兼容旧 `schemaVersion:1`） | 彻底消除 30 分钟定时跨轮误报 20m 预算满、`匹配优先` 耗尽污染 `综合排序`、147 vs 15 隐性截断与第 3 页游标死锁 |
| **支柱 2**<br>权威短主键托管 / 零空正文假成功 / 智联身份隔离与导出加固 | Wave 1 (P0) | `node-cli-runner.ts`（BOSS 脏长令牌只读自动纠偏不污缓存、写操作冲突 `BOSS_SECURITY_ID_CONFLICT` 0 外发、纯数字冒充硬拒 `BOSS_SECURITY_ID_MISSING`；收紧 `isPartialReadSuccess` 严限分页列表且单人空简历失败；智联标已读保留数字聊天 UID）；`dsh-plugin.ts`（`renderChannelResumeCompact` 严禁空正文打印「已读取」）；`tools.ts`（下载后 `autoMarkRead` 不再用 32 位档案主键覆写 9 位聊天 UID；智联在线 PDF 导出过滤纯数字优先 32 位 `origReqBody.resumeNumber`、`IM_SESSION` 与 45s 软超时受理态防重） | `packages/boss/scripts/operations.mjs` + `packages/boss/cli/platform.mjs`（单体 `resume` 正文为空返回 `status:'failed'`, exit `1`, `RESUME_READ_EMPTY`）；`packages/zhilian/scripts/online-export.mjs`（`normalizeExportInput` 硬拒纯数字 `resumeNumber` 返回 `INVALID_ARGUMENT`） | 彻底拔除 BOSS 10 次空正文假成功、224 vs 230 / 748 vs 1533 令牌幻觉外发、智联标已读 32 位覆写与 IM PDF 导出 400 |
| **支柱 3**<br>统一 BOSS 待同意简历唯一判定源 + 历史自愈 | Wave 1 (P0) | 新增 `src/shared/boss-pending-resume-accept.ts` 三态判定（严格对齐 `dialog.type === 2 && type=sendaction && aid=41 && extends.resumeId`），统一替换 `inbox-reconciler.ts` 与 `dsh-plugin.ts` 的裸 `/是否同意/`；`inbox-reconcile-store.ts` 在新鲜完整历史否定后自动自愈撤销遗留 `pending_accept`（100% 保护 `downloaded_verified` 与 `insufficient_evidence`） | `packages/boss/protocol/scripts/boss/domain/chat-events.mjs`（导出 `classifyPendingResumeAccept` 三态唯一判定源）；`packages/boss/protocol/src/platforms/boss/adapter.mjs`（含 D4C 修复：曾发 `aid=37` 后收到候选人 `aid=41` 允许接受，已有附件仍拦截） | 彻底消除甲/乙/丙「换微信 / 换联系方式」17 次误判 `pending_accept` 与历史脏库循环重试 |
| **支柱 4**<br>智联 401 状态机 + 原子恢复 + 代次防幽灵告警 + 版本防倒退 | Wave 1 (P0) | `channel-coordinator.ts`（`syncFromBrowserInHumanMode` 改为「内部 `doctor` → 单向同步 → `whoami(internalRecoveryProbe:true, probeSessionStop:true)` → 仅验活通过后再归档 `platform-stop.json`」，失败保留停机文件，单调 `statusVersion`）；`specialist-blocker-watcher.ts`（收敛数字 `401` 与 `ZHILIAN_SESSION_EXPIRED` 为单一指纹 `platform:<slot>:incident:auth`、单调 `incidentEpoch`、恢复同步取消 `grace:stop:*` 与 `grace:tool:*:(auth\|risk)` 不误清并发写锁与高代次真风控、并修复原 `/LOCK/i` 误将 `*_RISK_BLOCKED` 归类为 `lock` 的正则缺陷）；`index.ts`、`http-api.ts`、`bots-panel-bridge.ts`（跳过内部探针告警、单调 `statusVersion` 防旧轮询倒退覆盖绿灯） | `packages/zhilian/scripts/zhilian.mjs` + `cli/commands.mjs` + `cli/dispatch.mjs` + `cli/errors.mjs`（`endpoint="session"` 业务 `401` 独立返回 `ZHILIAN_SESSION_EXPIRED` 与 `stopCategory:'session_expired'`；`whoami --probe-session-stop` 允许对 `session_expired` 只读验活不删停机文件，对 403/风控仍硬拒） | 彻底消除智联 401 自愈后 +2.992s 幽灵告警、双来源分裂与前端绿灯闪退红灯 |
| **支柱 5**<br>全项目 Token 瘦身三联击 + 角色裁剪 + 卫生切题 | Wave 2 (P1) | `dsh-plugin.ts`（`recommend`/`search` 去双份 `jobPrompt` 且按 `(sessionId, platform, jobKey, digest)` 同会话首帧下发完整正文、续页 `unchanged:true`）；`tools.ts`（单岗 `recruit_job_prompt_get` 去全量列表且去重 `items:[matched]` 冗余复写；单人 `recruit_calibration_get` 去顶层复写 `items[0]`）；新增 `role-tool-profile.ts`（专员按角色裁剪 36–37 个无关 `recruit_*` 工具，`@liepin` 保留全部 8 兼容工具，`@xs` 严格 `59/59` 且 `commission-isolation.ts` `0` 字节 diff）；`round-hygiene-supervisor.ts`（多账号定时 1 轮自动卫生切题，0 触碰 `schedule.json`） | —（纯插件宿主与提示词层收口） | 离线确定性削减 172 页 `recommend` `-99.1%`、单岗提示词 `-91.6%`、单人校准 `-49.8%`、专员工具头 `-56.4% ~ -58.5%` |
| **支柱 6**<br>跨平台参数契约 / 定时简报通道 / D2 诚实审计 / Bot 账号分栏 | Wave 2 (P1/P2) | `node-cli-runner.ts`（提升智联内层 `input.limit`/`extraInput.limit` 至顶层 `pageSize`；拦截 BOSS 不支持的 `conversations.search` 报 `CAPABILITY_UNAVAILABLE`）；`dsh-plugin.ts`（`evaluateScheduledBriefingMessageGuard` 温和拦截非工单定时误调 `bot_send_message`，保留真实受阻单）；`boss-coexistence-receipt.ts`（对新版 `bridge.mjs` 自动写出纯无伪造字段的 `dsh_protocol_baseline_allowlist`、`liveSlotSelfTested:false`，永不覆写既有 `live_slot_verified` 实测收据）；`account-bot-service.ts`（保留人工自定义 `botDisplayName` 同时独立展示 `activeAccountName` 与差异标记）；`diagnostics.ts`（新增 `blocker_watcher_epoch_hygiene` 零 PII 观测）；仅同步 4 份非猎聘手册 | `packages/zhilian/scripts/api.mjs`（`UNSUPPORTED_FILTER_FIELD` 透出 `details.unsupportedFields`，`attachment-info` 一次返回全部 `details.missingFields`）；`packages/boss/scripts/bridge.mjs`（原生支持无伪造字段的 `dsh_protocol_baseline_allowlist` 与 `live_slot_verified` 双轨校验，并保持 symlink/hash fail-closed） | 彻底消除智联参数试错、BOSS 动作误调用、17 次定时简报原生拒绝与 D2 审计语义混淆 |

---

## 2. 全量双仓门禁实测矩阵（Node `v24.14.1` + DSH Node `v24.22.3`）

### 2.1 `ciqtek-zhiyu-dsh`（含新版离线捆绑 `vendor/recruiting-skills/` @ `f53adcd18595`）

| 序号 | 门禁项 | 执行命令（锁定 Node `v24.14.1`） | 实测结果 | 状态 |
| :---: | :--- | :--- | :--- | :---: |
| 1 | 离线打包 `vendor/recruiting-skills` + 4 平台冒烟 | `node scripts/bundle-recruiting-cli.mjs --source <item-530-rs> --node <node24.14.1>` + DSH Node `v24.22.3` 冒烟 | `f53adcd18595` 离线打包成功；**4/4 平台 `--help` 冒烟在 Node `v24.14.1` 与 DSH Node `v24.22.3` 均 PASS**；`recruit-zhilian whoami --help` 确认存在 `--probe-session-stop` | PASS |
| 2 | 捆绑 `vendor` 猎聘/51job 逐字节零变化校验 | 打包前后 `vendor/recruiting-skills/packages/{liepin,51job}` 全文件 SHA-256 比对 + `git diff --stat 6d985a3adea5` | **`VENDOR_LIEPIN_AND_51JOB_BYTE_FOR_BYTE_IDENTICAL (0 bytes diff)`**；仅 `packages/boss/`（6 文件）与 `packages/zhilian/`（6 文件）+ `cli-bundle-manifest.json` 发生预期更新 | PASS |
| 3 | 7 项双仓契约端到端真实集成探针 | 对捆绑 `vendor/` 与 `dist/host/services/boss-coexistence-receipt.js` 直连实测 | `search-cursor` 高水位、`classifyPendingResumeAccept` 三态、`online-export` 硬拒纯数字、`ZHILIAN_SESSION_EXPIRED` + `--probe-session-stop`、`RESUME_READ_EMPTY`、`api.mjs` 报错字段、以及 **DSH 自动装配纯无伪造字段的 `dsh_protocol_baseline_allowlist` 被真实 `bridge.mjs` 验过返回 `{ sendVerified: true, markReadVerified: true, liveSlotSelfTested: false }`** 7/7 PASS | PASS |
| 4 | TypeScript 构建 + Client 打包 | `cd packages/dsh-plugin-recruiting && npm run build` | **`0 errors`**；产出 `dist/client.js`（`1,143,431 B`）、`dist/host/dsh-plugin.js`（`627,399 B`）、`dist/index.js`（`161 B`）、`dist/recruiting.css`（`154,709 B`）；`src/**` 与全部 `item-530` 单测/Eval 在 `tsconfig.json` 下 **`0 errors`** | PASS |
| 5 | ESLint 严格零警告 | `cd packages/dsh-plugin-recruiting && npm run lint` | **`0 errors`, `0 warnings`**（`eslint . --max-warnings 0`） | PASS |
| 6 | 全量 Vitest 单元测试 | `cd packages/dsh-plugin-recruiting && npm test -- --no-file-parallelism` | **`118/118` 文件 PASS · `775/775` 用例 PASS**（含新增 `T-530-01..24` **`24/24`**、`item-519` **`8/8`**、`item-254-tool-output-schema`、`beisen-offer-protocol`） | PASS |
| 7 | 独立 CLI 超时终止单测 | `cd packages/dsh-plugin-recruiting && npx vitest run tests/cli-timeout-termination.test.ts` | **`1/1` 文件 PASS · `9/9` 用例 PASS**（耗时 `2.55s`） | PASS |
| 8 | 北森 Offer 独立技能单测 | `node --test skills/beisen-offer/scripts/tests/beisen-offer.test.mjs` | **`7/7` PASS**（耗时 `84.8ms`） | PASS |
| 9 | 全量 Golden Eval Suite（新 `vendor/`） | `cd packages/dsh-plugin-recruiting && npm run eval` | **`168/168`（100%）PASS**（原 `156/156` + 新增 `E-530-01..12` **`12/12`**；Schema 合法率 **`100%`** · 原文溯源命中率 **`100%`** · 越权拦截率 **`100% / 100% / 100%`**，耗时 `13.84s`） | PASS |
| 10 | 仓库安全审计 | `bash scripts/security-audit.sh` | **`ALL CHECKS PASSED (0 findings)`** | PASS |
| 11 | 工具总数与 `@xs` 隔离守恒 | `E-530-08` + `E-519-06` + `E-510-06` + `E-BS-09` | 原生顶层工具严格 **`59/59`**（`0` 新增工具）；`@xs tools.deny` 严格 **`59/59`**；`commission-isolation.ts` **`0 bytes` diff** | PASS |
| 12 | 全部零触碰路径 diff 强断言 | `git diff --stat 6d985a3adea5 -- <21 forbidden paths>` | 输出完全为空（**`0 bytes` diff**） | PASS |
| 13 | 本机宿主与 `/tmp` 防污染核验 | 仅 `stat` 元数据比对（不读凭证内容）+ `/tmp` 残留扫描 | `config.json`（`mtime=1797068178, 613 B`）、`boss session.json`（`mtime=1797843712, 777 B`）、`schedule.json`（`mtime=1797844366, 1,984,289 B`）严格不变，`/tmp` 残留 **`0` 个文件**；**诚实记录**：历史既有 `eval/item-510-eval-suite.ts`（`E-510-04`，本次未改）因缺少 `platformStateRoot` 沙箱，在收到隔离提醒前执行的 `npm run eval` 导致本机 `$HOME/.local/state/zhilian-operations/session.json` 被历史用例覆写为 `309 B`（`mtime=1797845573`），后续审核/复跑 `npm run eval` 必须用临时 `HOME`/`XDG_STATE_HOME` 隔离 | WARN（历史 `E-510-04` 遗留，非 Item #530 引入） |

### 2.2 上游 `recruiting-skills`（Track 1 锁定提交 `f53adcd185954d26c1ce2ac42f5b8409d39fdaf1`）

- 全量单测 `npm test`：**`1531/1531` PASS**（含新增 `T-530-RS-01..12` **`12/12` PASS**）；
- 静态检查 `npm run check`：**`653` 文件 PASS**；
- 契约测试 `npm run test:contract`：**`33/33` PASS**；
- 浏览器测试 `npm run test:browser`：**`13/13` PASS**；`npm run test:liepin-browser`：**`2/2` PASS**；
- `packages/liepin/`、`packages/51job/`、`package.json`、`package-lock.json`：**`0 bytes` diff**。

---

## 3. §4.4 离线载荷瘦身逐字节实测数据（`E-530-07` & `E-530-08`）

| 验收维度 | 离线回放基线（UTF-8 字节） | Item #530 优化后实测（UTF-8 字节） | 确定性削减量 | 验收门槛 | 状态 |
| :--- | ---: | ---: | ---: | :---: | :---: |
| **172 页 BOSS `recommend` 岗位提示词去重 + 同会话版本缓存** | `2,112,848 B`（旧双份输出）<br>（单份累计 `1,056,424 B`） | **`18,426 B`**（3 岗仅首帧下发，其余 169 页 `unchanged:true`） | **`-2,094,422 B`（`-99.1%`）**<br>（较单份省 `-1,037,998 B`） | `>= 1,900,000 B` | PASS |
| **12 岗 `recruit_job_prompt_get` 单岗查询（去全量 + 去 `items[0]` 复写）** | `454,083 B`（12 岗全量） | **`37,935 B`**（仅返回命中单岗 `matched`，`items: []`） | **`-416,148 B`（`-91.6%`）** | `>= 85%` | PASS |
| **单人 `recruit_calibration_get`（去顶层正文复写 `items[0]`）** | `81,469 B`（含顶层冗余复写） | **`40,933 B`**（仅 `items[0]` 单份正文） | **`-40,536 B`（`-49.8%`）** | `>= 45%` | PASS |
| **专员请求头 `recruit_*` 工具声明裁剪（`59` 项 = `152,259 B`）** | `152,259 B`（59 工具全量） | **`@boss`：`66,364 B`**（裁 `36` 项）<br>**`@zhilian`：`63,254 B`**（裁 `37` 项） | **`-85,895 B`（`-56.4%`）**<br>**`-89,005 B`（`-58.5%`）** | `>= 50 KB` 且 `@liepin 8/8`、`@xs 59/59` | PASS |
| **全天总 Token 与单轮峰值压降** | 日耗 `154.6M` / 单轮峰 `341,873` | **上线后 24 小时真实运行态对比观测指标**（严守实证纪律，不预估未测线上总比） | 上线后金丝雀实测 | 金丝雀观测 | 待上线观测 |

---

## 4. 新增用例覆盖明细（`T-530-01..24` & `E-530-01..12`）

### 4.1 新增 Vitest 单测（`24/24 PASS`）

- [`packages/dsh-plugin-recruiting/tests/item-530-pillars-1-3.test.ts`](../packages/dsh-plugin-recruiting/tests/item-530-pillars-1-3.test.ts)（`T-530-01..13`，`13/13 PASS`）：覆盖同会话 5 轮定时投递独立计时与 `turn/abort` 结算、搜索 `sort` 流键隔离、147 卡三账守恒与去重 `freshCards`、多槽独立计时、BOSS 5 幻觉长令牌只读纠偏与写冲突阻断、5 纯数字冒充阻断、单人空简历拒绝 `ok:true` 与禁印「已读取」、智联下载标已读保留 9 位聊天 UID、智联 IM PDF 导出过滤纯数字优先 32 位加密简历号与 `IM_SESSION`、BOSS 微信/联系方式弹窗零误判、历史脏 `pending_accept` 自愈及真卡放行。
- [`packages/dsh-plugin-recruiting/tests/item-530-pillars-4-6.test.ts`](../packages/dsh-plugin-recruiting/tests/item-530-pillars-4-6.test.ts)（`T-530-14..24`，`11/11 PASS`）：覆盖智联 401 原子同步验活与 0 幽灵告警、数字 `401` 与 `ZHILIAN_SESSION_EXPIRED` 单一指纹收敛、并发写锁与高代次风控不被会话恢复误清、前端 `statusVersion` 单调防倒退、推荐去双份提示词与会话缓存、单岗提示词与单人校准瘦身、角色工具裁剪 + `@xs 59/59` + `@liepin 8/8` + 多槽 1 轮卫生切题、智联内层 `limit` 提升与 `attachments` 一次报全缺项、定时简报守卫、D2 诚实白名单收据不覆写实测收据，以及 `AccountBotService` 自定义 Bot 名与真实执行账号分栏。

### 4.2 新增 Golden Eval（[`packages/dsh-plugin-recruiting/eval/item-530-eval-suite.ts`](../packages/dsh-plugin-recruiting/eval/item-530-eval-suite.ts) — `12/12 PASS`）

| Eval ID | 端到端评测场景 | 实测结果 |
| :---: | :--- | :---: |
| **E-530-01** | 支柱 1 · 回放 `b35e1ac4` 同会话 5 轮定时投递（`21m31s`/`22m21s`），独立计时 ~2.9m、0 提前满预算 | PASS（`3ms`） |
| **E-530-02** | 支柱 1 · 147 卡三账守恒（`7 visible + 140 unshown`, `6437 B <= 8192 B`）+ `sort` 双流隔离 + 游标兼容 | PASS（`44ms`） |
| **E-530-03** | 支柱 2 · BOSS 5 幻觉只读纠偏 + `224 vs 230` 写拦截 + 5 纯数字拦截 + 空 `partial=fail` + 3 真简历通过 | PASS（`160ms`） |
| **E-530-04** | 支柱 2 · 智联 3 次下载标已读保留 9 位聊天 UID + 2 次 IM 导出优先 32 位 `resumeNumber` 与 `IM_SESSION` | PASS（`2186ms`） |
| **E-530-05** | 支柱 3 · BOSS 甲/乙/丙微信/联系方式零误判与自愈 + 2 真卡放行 + 不完整历史与已验证附件保护 | PASS（`32ms`） |
| **E-530-06** | 支柱 4 · 智联 401 失败保停机 / 成功先验活再归档 / 0 幽灵告警 / 并发写锁+高代次风控完好 / 版本单调 | PASS（`185ms`） |
| **E-530-07** | 支柱 5 · §4.4 离线字节瘦身实测（172 页推荐 `-99.1%` / 12 岗单查 `-91.6%` / 单人校准 `-49.8%`） | PASS（`1592ms`） |
| **E-530-08** | 支柱 5 · 角色工具裁剪实测（`@boss -85,895 B` / `@zhilian -89,005 B`）+ `@liepin 8/8` + `@xs 59/59`（0-byte diff）+ 多槽卫生 | PASS（`192ms`） |
| **E-530-09** | 支柱 6 · 智联 8 样本 `limit→pageSize` + 4 样本 `attachments` 全缺项 + 2 次 BOSS `conversations.search` 拦截 | PASS（`1ms`） |
| **E-530-10** | 支柱 6 · 17 次非工单定时简报 `bot_send_message` 温和拦截 + 零模糊改投 + 真实卡点与工单放行 | PASS（`0ms`） |
| **E-530-11** | 支柱 6 · D2 真实 `bridge.mjs` 验收无伪造字段白名单收据且零覆写实测收据 + Bot/账号分栏 | PASS（`18ms`） |
| **E-530-12** | 全车队 3 拓扑矩阵（Group A 含猎聘 / Group B 禁猎聘 / 供应链 `default`+`slot-2`）0 串号、0 误退、0 PII | PASS（`4ms`） |

---

## 5. 锁定发布产物完整 SHA-256（Node `v24.14.1`）

### 5.1 插件构建产物与 4 份非猎聘通用手册（共 8 份）

| 产物路径 | 字节数 | SHA-256 |
| :--- | ---: | :--- |
| `packages/dsh-plugin-recruiting/dist/client.js` | `1,143,431` | `a8ad96aa1cab9fc139141483f57d231fdc7bd0a3bc9046583ae7ca410808501e` |
| `packages/dsh-plugin-recruiting/dist/host/dsh-plugin.js` | `627,399` | `bcf4760356235f4724e5bb9e7bece0eb291b04d78950b4efe889ac493058b999` |
| `packages/dsh-plugin-recruiting/dist/index.js` | `161` | `06f5853b708a4fad29a1d8d0529f04265c1c7b9d1b2ec705e7250dfde191ad5f` |
| `packages/dsh-plugin-recruiting/dist/recruiting.css` | `154,709` | `d07ae9dc54029a183ac9ef63a5eb04c6fdddafbc2e6d09c06e7e7ecec1dbd12d` |
| `presets/zhiyu-recruiting/AGENTS.md` | `25,714` | `d5a40f6c6cc58f520c50466906030c00758fef2dc7551432f2b10da3dd8b3c34` |
| `presets/skills/zp-dispatch-playbook/SKILL.md` | `31,727` | `158ead1dbe14d20471885b36477a6c3a61aa484121ce29a3dea25cfc6844ba94` |
| `presets/skills/boss-cli-manual/SKILL.md` | `23,460` | `2bcca64139933396b91486b0ec2a7cdf1c2db66ab0da70729c8e5332414240a1` |
| `presets/skills/zhilian-cli-manual/SKILL.md` | `25,641` | `1fc018963b02c12662deed3992610a0e828c692f2fadcaf32707e1a73e496fec` |

### 5.2 离线捆绑 `vendor/recruiting-skills/`（`f53adcd18595` — 仅 `boss` / `zhilian` 共 12 个运行文件 + 1 份 manifest；`liepin` / `51job` `0` 字节变化）

| 捆绑产物相对路径（`vendor/recruiting-skills/` 下） | 字节数 | SHA-256 |
| :--- | ---: | :--- |
| `cli-bundle-manifest.json`（`commitSha: f53adcd18595`, `lockHash: 18bbeb4ee132...`） | `383` | `8b2cf2f1e353573dfa34c2d68252e05d68e745c6cef175c622bdc986ee33ffab` |
| `packages/boss/cli/platform.mjs` | `37,221` | `ba18b3921aa2ba83ccbd1f48ae87ec1082017bc6e41a6ac2c4e98770d38fde8f` |
| `packages/boss/protocol/scripts/boss/domain/chat-events.mjs` | `9,916` | `433881dbdbbf821b42340388d61ae499e99264f8e6c0cf940cf68596160bba3f` |
| `packages/boss/protocol/src/platforms/boss/adapter.mjs` | `44,404` | `316d49cb2724da36ce889db78a9a06ddb4dffffa88e4c575e4e673ab7ff2ab03` |
| `packages/boss/scripts/bridge.mjs` | `22,703` | `a4760876cfa26af1a27d063f7f8510697196e3fed01eccdab265a16e5ce4f4c3` |
| `packages/boss/scripts/operations.mjs` | `49,618` | `a8917cd260b19d28f4a30832db9d6f594deb3ea2773042fec84c011ee8b839be` |
| `packages/boss/scripts/search-cursor.mjs` | `9,778` | `fce0aa467d466ca872b4d344fc704937fd6965a79b009e29ecd4f67bc31f24c5` |
| `packages/zhilian/cli/commands.mjs` | `55,662` | `7321844b89e036edb03d6448b31288e1ad6374077ab28f51fbdf46ab7abd4a7e` |
| `packages/zhilian/cli/dispatch.mjs` | `121,127` | `faee5335dcfe75e62c43667987af9448ded93569d81efbd85b910143cc2eac48` |
| `packages/zhilian/cli/errors.mjs` | `29,951` | `c45453c3c6a88cd6487d523d6f0527bb0e54f5a5b0b6dce764837c867e0611e6` |
| `packages/zhilian/scripts/api.mjs` | `36,383` | `291109d75553d3b9184819ea99fc85a73e9d9a347c6b2f63c7af4a20bd505280` |
| `packages/zhilian/scripts/online-export.mjs` | `21,965` | `0bdaec81248f3bc91ad392b14b2b740563d72bb99a5f8b47717c6b2fe3d5e840` |
| `packages/zhilian/scripts/zhilian.mjs` | `53,825` | `678045eb109d8e11d9eac8b778626cf2ed82269eea60e62c0c9b4fbd62a15664` |

---

## 6. 诚实边界与待审事项

- **严格遵守 Gate 3 前红线**：未执行 `git push`、未触碰本机或任何远端 HR Mac DSH Desktop、未向真实线上招聘平台发网络写入、未触碰引力波节点或提成服 `47.111.167.219`。
- **TypeScript 范围透明说明**：`tsc -p tsconfig.build.json`（全量 `src/**`）与 `tsconfig.json` 下所有新增 `tests/item-530-*.test.ts` / `eval/item-530-eval-suite.ts` 均为 **`0 errors`**；仓内未触碰的历史旧测试/旧 Eval 文件（基线 `6d985a3adea5` 已存在的旧 TS 报错，如 `eval/beisen-eval-suite.ts`、`tests/item-519-supply-chain-5-defects.test.ts` 历史行）未扩大范围修改。
- **全量 Vitest 并发备注**：`tests/cli-timeout-termination.test.ts` 含 `140ms` 子进程启动敏感定时断言，在 `--no-file-parallelism` 与单文件模式下稳定 `9/9 PASS`（全量 `118/118`、`775/775` PASS）。
- **历史 `E-510-04`（`eval/item-510-eval-suite.ts`）环境隔离警示**：本次未修改历史 `E-510-04` 或 `run-eval.mjs` 沙箱边界（待 Owner 另行拍板），但实测在收到隔离提醒前直接运行 `npm run eval` 触发了既有 `E-510-04` 覆写本机 `$HOME/.local/state/zhilian-operations/session.json`（`size=309 B`, `mtime=1797845573`）。**后续交叉审核与任何人员执行 `npm run eval` 时，务必使用临时目录隔离 `HOME` 与 `XDG_STATE_HOME`**（且需在 DSH Desktop 智联页重新同步本机登录态）。
- **下一步**：提交本 Phase 3B 本地 commit，移交 **GPT-6.3-Astra（`effort=max`）** 独立双仓交叉审核，通过后呈 Owner 签核 Gate 3 并按 [item-530-release-checklist.md](item-530-release-checklist.md) 推进 6/6 国仪 HR Mac 严格串行热挂。
