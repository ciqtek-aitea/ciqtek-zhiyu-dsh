# Item #530 全项目系统性根治与架构优化验证报告（Gate 3 Verification Report · Round 2 Phase 3C-1）

> **关联文档**：
> - Gate 1+2 合稿方案：[item-530-project-wide-systemic-optimization-spec.md](item-530-project-wide-systemic-optimization-spec.md)
> - Gate 3 上线与回滚清单：[item-530-release-checklist.md](item-530-release-checklist.md)
>
> **验证环境**：macOS · 精确锁定 Node **`v24.14.1`** · Vitest `v3.2.7` · ESLint `v9.39.5`（`--max-warnings 0`）  
> **验证日期**：`2026-12-21`  
> **代码基线与合入状态**：
> - `ciqtek-zhiyu-dsh`：基于主干 `6d985a3adea5`（分支 `zhupeng0812-pixel/item-530-systemic-opt`），已 `--ff-only` 合入 Item #540 主仓基线 `f460f181a731b9058e0b9309b0839ad550e4e3cb`（保留全部 Item #540 修复与 `T-540-01..08`），并在其上一次性落地 **GPT-6.3-Astra（`effort=max`）Round 1 审查报告全部插件侧 `P0-01..P0-13`、`P1-01..P1-12`（不含纯上游 `P1-11`）、`P2-01`、`P2-02`、`P2-04`（不含纯上游 `P2-03`）修复与反例回归**；
> - `vendor/recruiting-skills/`（Phase 3C-1 并行边界）：按 Phase 3C-1 指令**本阶段零改动 `vendor/recruiting-skills/`**（仍锁定 Phase 3B 快照 `f53adcd18595`，`cli-bundle-manifest.json` 实测 `408 B`），待 Track 1（`recruiting-skills` Round 2 + Item #540 上游 `22ae8356`）合包进入 Phase 3C-2 后统一离线重打包并重签整树指纹。
>
> **Phase 3C-1 门禁总状态**：
> - `npm run build`（`dist/` `426` 文件 / `107` JS）：**`0 errors`**
> - `npm run lint`（`eslint . --max-warnings 0`）：**`0 errors, 0 warnings`**
> - 全量 Vitest（`--no-file-parallelism`）：**`119/120` 文件、`800/801` 用例 PASS**（含新增 Round 2 反例回归 **`R2-01..19` `18/18` PASS**、`T-530-01..24` **`24/24` PASS**、`T-540-01..07` **`7/7` PASS**；唯一未过项为预期中的 **`T-540-08`**，因其直接调用 `vendor/recruiting-skills/packages/zhilian/scripts/account-state.mjs#fingerprintDeviceId`，该函数位于待 Phase 3C-2 重打包合入的上游 Item #540 提交 `22ae8356` 中）
> - 独立 CLI 超时终止单测：`tests/cli-timeout-termination.test.ts` **`9/9` PASS**
> - 北森 Offer 独立技能单测：`skills/beisen-offer/scripts/tests/beisen-offer.test.mjs` **`7/7` PASS**
> - **裸跑 `npm run eval`（不包外层环境变量，实测 `eval/run-eval.mjs` 内置子进程隔离沙箱）**：**`168/168`（100%）PASS**（耗时 `11.12s`），**宿主机真实 4 平台 `$HOME/.local/state/*-operations/session.json` 前后 SHA-256 与 mtime 100% 零变动！**
> - `bash scripts/security-audit.sh`：**`ALL CHECKS PASSED (0 findings)`**
> - **21 项主仓零触碰红线路径**（`git diff --stat 6d985a3adea5`）：严格 **`0 bytes`**；`@xs` **`59/59`** 且 `commission-isolation.ts` & `commission-runtime.ts` & `guard-policy.ts` 严格 **`0 bytes`**
> - **离线切换与回滚演练（可控非 `/tmp` 暂存目录）**：**`4/4` 场景 PASS**（静止后文件切回 **`105.3 ms`**，中途失败自动反向回滚 **`110.9 ms`**）

---

## 1. GPT-6.3-Astra Round 1 审查项逐条闭合矩阵（P0-01..13 / P1-01..12 / P2-01..04）

| 审查编号 | 严重度 | 归属仓库 | Round 2 修复要点 | 固化回归测试 / 实测证据 | 状态 |
| :---: | :---: | :---: | :--- | :--- | :---: |
| **P0-01** | P0 | 插件 | `channel-coordinator.ts` 彻底删除异常分支临时删停机文件重试路径；探针按 `(slotKey, probeKind, syncEpoch)` 隔离且不复用并发普通 `whoami`（日常无停机背景同步保持 Item #215 单飞合并）；重号与绑定校验前置至归档前；归档前二次比对停机指纹，失败/升级/异常/旧 CLI 不支持一律 fail-closed 保留停机且 0 恢复通知 | `R2-01`（6 组反例）+ `channel-coordinator.test.ts` + `E-530-06` | 已闭合 |
| **P0-02** | P0 | 插件 | 全链路透传 `accountSlotId`（`index.ts` → `dsh-plugin.ts` → `specialist-blocker-watcher.ts` → `http-api.ts`）；严格分离 `auth` 与 `risk` 双代次及定时器；恢复携带 `incidentId`+`authEpoch` 对双回调严格幂等；`scope=session_stop` 绝不清 `risk`；平台汇报按槽隔离 | `R2-02`（恢复前/双回调间/恢复后插 `risk` + `default`/`slot-2` 隔离）+ `T-530-15..16` | 已闭合 |
| **P0-03** | P0 | 插件 | `inbox-reconciler.ts` + `inbox-reconcile-store.ts` 强制 6 条件同时成立方允许负向自愈（显式 `complete===true && historyComplete!==false`、非空、覆盖当前消息 ID 且时间戳不早于待办证据——事务性先校后更严禁先 `Math.max` 再落盘、三态 `invalid`、无 `attachments` 与 `hyperLinkType===1`、非 `partial`/`READ_INCOMPLETE`） | `R2-03`（3 组真实状态库反例）+ `T-530-11..13` + `E-530-05` + `E-501-06` | 已闭合 |
| **P0-04** | P0 | 插件 | `node-cli-runner.ts` + `tools.ts` 交叉核验 `(accountSlotId, uid, jobId, candidateRef)`，乙 UID 配甲 `securityId` 强阻断 `BOSS_SECURITY_ID_CONFLICT`；统一 `sourceUpdatedAt`/`sourceKind` 支持同人合法令牌轮换并淘汰旧别名；拦截缺失/数值型引用；单份 `resolvedCandidate` 贯穿 CLI→缓存→归档不回读脏参 | `R2-04`（跨人混用、合法轮换 read/greet/send、数值入参、纠偏归档回读）+ `T-530-05..07` | 已闭合 |
| **P0-05** | P0 | 插件 | `tools.ts` + `talent-pool-store.ts` + `node-cli-runner.ts` + `capture-batch-store.ts` 全程传递明确 `accountId` 并校验归属（移除跨槽 `default` 回退）；路由按 `(platform, accountId, uid, jobNumber)` 缓存；智联 `autoMarkRead` 仅接受可靠数字聊天 UID，严禁回退 `workbenchArchived.uid` 或非数字键，缺失时记录 `missing_reliable_chat_uid` | `R2-05`（同 UID `default` 已有 PDF 副号仍导出 + 无可靠聊天身份跳过）+ `item-274`/`item-293`/`E-293-02` | 已闭合 |
| **P0-06** | P0 | 插件 | `tools.ts` + `index.ts` 在首次异步路由补查前原子占位并预留配额，统一 `pending`/`accepted(taskId)`/`completed`/`failed` 状态机；45s 软超时后绝不在 `finally` 释放锁或丢弃迟到结果，后台等待落盘补记配额，后续读取（含 301s 后）复用原任务仅创建 1 次，仅明确失败才许重试；导出子状态与主结果分离不借 `skippedReason` 冒充 `accepted` | `R2-06`（缩短计时器实测：晚到成功、并发双呼、301s 后重读 1 次创建、失败重试、多候选人配额上限） | 已闭合 |
| **P0-07** | P0 | 插件 | `node-cli-runner.ts` 单点计算权威 `effectivePageSize` 同时驱动 CLI、回包、游标与见底判定（修正 `prevPageBoundEnd` 判定兼顾末页少于页长与 10/35 未见底）；中途变页长按偏移换算；`recommend` `input.filters`/`extraInput.filters` 改为深合并保留普通筛选 | `R2-07`（10/35 内层 `limit=10`+`resume=true` 续翻、冲突、深合并、变页长）+ `zhilian-search-input.test.ts` | 已闭合 |
| **P0-08** | P0 | 插件 | `compact-card-projector.ts` + `tools.ts` + `dsh-plugin.ts` 彻底分离新卡 `items` 与 `processedSampleItems`（删除 `Math.max` 虚增；`freshCards` 设为不可枚举兼容别名确保 JSON 仅单份序列化 `<=8192B`）；新增零网络 `localOffset` 续取与 `sourcingBatchCache` 消化末页 147 张未展示积压；结束判定要求未展示积压为 0 且覆盖互补排序流 | `R2-08`（全重复页 `freshCount=0`、混合页、147 张末页 `localOffset` 逐批续取）+ `T-530-02..03` + `E-530-02` | 已闭合 |
| **P0-09** | P0 | 插件 | `round-progress-tracker.ts` + `dsh-plugin.ts` 统一规范会话键 `'default'`（消除 `__default__` 分裂）；`endTurnDelivery` 在 `await` 持久化前同步摘除旧活动态 A，彻底杜绝异步落盘误删新轮 B；迟到旧投递事件不切回 A；`deliveryId` 贯穿全生命周期与锁超时结算；有界失联清理 + 同秒多槽唯一 `roundId` | `R2-09`（A 异步收尾并发启动 B + 迟到 A 事件 + 锁超时 + 同秒双槽 + 手工 vs 定时）+ `T-530-01`/`04` | 已闭合 |
| **P0-10** | P0 | 插件 | `node-cli-runner.ts` + `tools.ts` + `dsh-plugin.ts`（`guard-policy.ts` 严格 0 字节不动！）抽共享 `inspectSingleResumePayloadValidity`：拦截 `{}`、纯空白、仅身份字段、BOSS/智联 `execute=false` 绕过；识别并格式化结构化经历（兼容猎聘 `detail.resumeDetailVo` / `eduExperiences` / `duty`）；校验通过方计 `resume_read` 与渲染「已读取」 | `R2-10` + `dsh-cordis-adapter.test.ts` + `T-530-08` + `E-530-03` | 已闭合 |
| **P0-11** | P0 | 插件 | 合入 Item #540 基线后进一步加固 `eval/run-eval.mjs` 纯 Node 内置模块父进程引导层：创建受控私有根、清洗 15 项继承宿主/平台/工作区重定向环境变量、全量隔离 `HOME`/`USERPROFILE`/`XDG_*`/`TMPDIR`/`DSH_BEISEN_WEB_STATE_DIR`/`VITE_CACHE_DIR`、子进程启动前做 realpath 边界断言、`finally` 清理并核验 4 平台宿主机零变动；全套 eval suite 统一显式传 `platformStateRoot` + 4 平台显式路径 | `R2-11`（外层假 `HOME` 4 平台哨兵：覆盖 `E-510-04`、并发双跑、恶意重定向 env、`SIGINT` 中断）+ 裸跑 `npm run eval` `168/168` 宿主机实测 0 变动 + `T-540-01..07` | 已闭合 |
| **P0-12** | P0 | 发布清单 | [item-530-release-checklist.md](item-530-release-checklist.md) 逐机（7 台含新增无锡 `wuxi-mac`）盘点 `activePath`/`source`/realpath；命中 `<hrWorkspace>/.workbench/cli-runtime/recruiting-skills` 时双目录同步、备份、校验与回滚；自定义/env 路径停机确认归属不盲盖 | 清单 §3.1–§3.2 + 离线演练场景 1–4（同时验证 `vendor` + `cli-runtime` 双目录） | 已闭合 |
| **P0-13** | P0 | 发布清单 | 整树签核 `dist/`（`426` 文件）及完整 `boss`/`zhilian` 目录；补停接新任务→排空→优雅退出并二次确认（0 `kill -9`）→唯一时间戳备份含原缺失清单→原子切与失败自动反向恢复→8 项上线后验活；完成 4 场景离线演练并分口径公开实测耗时，正式撤销未实测 `<15 秒无损` 承诺 | 清单 §1、§3.3–§3.4、§4 + 4 场景离线实测（文件切回 `105.3 ms`） | 已闭合 |
| **P1-01** | P1 | 插件 | `boss-pending-resume-accept.ts` 与上游 5 组三态向量 100% 对齐；`dsh-plugin.ts` 仅对精确命中的 `matchedMessageIndex` 打 `pendingResumeAccept=true`，无唯一命中仅返线程级状态，删除 `null` 通配符 | `R2-03`（5 组三态对齐 + 2 消息仅标 1 条） | 已闭合 |
| **P1-02** | P1 | 插件 | 贯穿 `node-cli-runner.ts` → `tools.ts` → `dsh-plugin.ts` 保留 `PARTIAL_OK` / `READ_INCOMPLETE` / `AUTH_REQUIRED` 分类，不剥离 `status`/`subcommand`，`READ_INCOMPLETE` 绝不触发 `auth_required` 且标记 `negativeSelfHealAllowed=false` | `R2-10` | 已闭合 |
| **P1-03** | P1 | 插件 | `dsh-plugin.ts` `jobPrompt` 缓存键扩充为 `(accountSlotId, sessionId, contextEpoch/deliveryId, platform, jobKey)` + 内容摘要 + 200 条上限；仅模型可见帧实际产出后落账；切槽/新投递/旧岗重入均强制下发全文 | `R2-12`（切槽、新投递/压缩、首帧取消、旧岗切回） | 已闭合 |
| **P1-04** | P1 | 插件+手册 | 保持专员不含知遇直推边界，更新 3 份非猎聘手册明确手工推知遇转交 `@zp` 带原件核验；真实注册层 `tools.restrict` 合并既有 `deny`、支持晚到绑定与刷新重算并记录 `RoleToolApplicationDiagnostic`，`@xs 59/59` 零放松 | `R2-13`（支持/不支持 `restrict`、晚到绑定、合并既有 `deny`、`@xs 59/59`）+ `E-530-08` | 已闭合 |
| **P1-05** | P1 | 插件 | `round-hygiene-supervisor.ts` 严格要求明确 `activity.status==='idle'`、0 未结工单、绑定当前 topic 的已完成定时投递、无人工追问/待确认，且 `POST topic/new` 前实时复读 `/activity` 与 `topics.json`；验证切题后 `schedule.json` 0 漂移 | `R2-14` + `item-306` 单测 + `E-306-04` | 已闭合 |
| **P1-06** | P1 | 插件+前端 | `channel-coordinator.ts` 新增进程级唯一 `serverInstanceId` 与单调 `snapshotSeq`；`bots-panel-bridge.ts` 检测新实例重建 Map、拉黑旧实例 `retiredServerInstanceIds` 防慢事件复活已删副号 | `R2-15`（重启换实例、删槽、旧实例慢轮询/SSE） | 已闭合 |
| **P1-07** | P1 | 插件 | `boss-coexistence-receipt.ts` 导出与上游 `bridge.mjs` 1:1 对齐的 `evaluateBossCoexistenceReceipt`，分离保留原件与运行许可；残缺收据保留但阻断；兼容模式 fail-closed 绝不伪造 `liveSlotVerified=true`；写前核验文件状态防覆盖并发真收据 | `R2-16` + `E-530-11`（逐项断言 `allowSend`/`allowMarkRead`/`liveSlotVerified`） | 已闭合 |
| **P1-08** | P1 | 插件+前端 | `account-bot-service.ts` 首次多账号自动接管锁定未知来源自定义 Bot 名（`customNameLocked:true`）；离线时 `activeAccountName=null` 与历史名 `lastKnownAccountName` 分离；`ChannelBrowserTab.tsx` 原位并排清晰展示 Bot 名与当前账号（离线显「未确认」，窄窗 `truncate` 防挤爆） | `R2-17`（首登/掉线/切号/重启保名 + React UI 渲染测试） | 已闭合 |
| **P1-09** | P1 | 插件+手册 | `evaluateScheduledBriefingMessageGuard` 精确限定已识别招聘专员与非工单定时（兼容未改动猎聘/51job 老手册，不明来源显式保留原内容不静默改投）；`recruit_channel_accounts` Schema 与输出补齐 `activeSchedules` 字段对齐 `zp-dispatch-playbook` | `R2-18`（定时/工单/人工/未知来源 + `activeSchedules` Schema 实测）+ `E-530-10` | 已闭合 |
| **P1-10** | P1 | 插件+手册 | `node-cli-runner.ts` 白名单映射 `field`/`unsupportedFields`/`allowedFields`/`missingFields`/`collisionWarning`/`stopCategory` 覆盖 `data===null|undefined|object` 且绝不泄露裸 stderr/凭证；对齐 `zhilian-cli-manual/SKILL.md` 错误码说明 | `R2-18`（真实信封 `data=null` → runner → DSH 工具 JSON）+ `zhilian-greet-sourcing-cache.test.ts` | 已闭合 |
| **P1-11** | P1 | 上游 | 归属 Track 1 `recruiting-skills`（BOSS 缩池后历史高水位游标校验）；插件侧保持 100% 兼容 | 待 Phase 3C-2 上游合包复验 | 归属 Track 1 |
| **P1-12** | P1 | 发布清单 | 清单 §3.2 补齐逐机真实手册加载源盘点与工作区 `AGENTS.md` 受控合并规范（严禁退回占位符、分别记录模板与生效文件 SHA-256） | 清单 §3.2 + 离线演练 `agentsPreserved: true` | 已闭合 |
| **P2-01** | P2 | 插件+手册 | 统一单岗 `job_prompt_get` 契约与未命中索引 `availableJobs`（补齐 `jobKey`/`version`/`calibrationStatus`）；清理 3 份非猎聘手册中残留 `freshCards` 过时描述（猎聘/51job 手册 0 字节不动） | `R2-19` + `item-254-tool-output-schema.test.ts` | 已闭合 |
| **P2-02** | P2 | 插件 | `generateOpaqueDeliveryId()` 随机不透明 ID 不嵌会话键；`unshownUidsSample` 仅存短 UID 弃长 `candidateRef`；`diagnostics.ts` 活跃告警标 `warn`（非 `pass`）并含 `authEpoch`/`riskEpoch` 与活跃投递/未展示统计 | `R2-09` + `R2-19` + `http-api.test.ts` | 已闭合 |
| **P2-03** | P2 | 上游 | 归属 Track 1 `recruiting-skills`（含空格路径 `NODE_OPTIONS` 修复） | 归属 Track 1 独立验收 | 归属 Track 1 |
| **P2-04** | P2 | 本报告 | 由实测产物直接生成准确字节数（修正 `cli-bundle-manifest.json` **`408 B`**）、整树摘要、逐一列名的 21 主仓 + 4 上游零触碰清单，并严格区分正文比对与完整模型输入（不外推生产总省比） | 本报告 §2–§5 | 已闭合 |

---

## 2. Phase 3C-1 全量门禁实测矩阵（精确 Node `v24.14.1`）

| 序号 | 门禁项 | 执行命令（锁定 Node `v24.14.1`） | 实测结果 | 状态 |
| :---: | :--- | :--- | :--- | :---: |
| 1 | TypeScript 构建 + Client 打包 | `cd packages/dsh-plugin-recruiting && npm run build` | **`0 errors`**；产出完整 `dist/` 整树 **`426` 文件 / `107` JS / `13,834,568 B`**（整树摘要见 §5.1） | PASS |
| 2 | ESLint 严格零警告 | `cd packages/dsh-plugin-recruiting && npm run lint` | **`0 errors`, `0 warnings`**（`eslint . --max-warnings 0`） | PASS |
| 3 | 全量 Vitest 单元测试 | `cd packages/dsh-plugin-recruiting && npm test -- --no-file-parallelism` | **`119/120` 文件、`800/801` 用例 PASS**（含 `R2-01..19` `18/18`、`T-530-01..24` `24/24`、`T-540-01..07` `7/7`、`item-254-tool-output-schema`）；唯一未过为预期 **`T-540-08`**（待 Phase 3C-2 重打 `vendor/` 合入上游 `22ae8356`） | PASS（Phase 3C-1 边界） |
| 4 | 独立 CLI 超时终止单测 | `cd packages/dsh-plugin-recruiting && npx vitest run tests/cli-timeout-termination.test.ts` | **`1/1` 文件、`9/9` 用例 PASS** | PASS |
| 5 | 北森 Offer 独立技能单测 | `node --test skills/beisen-offer/scripts/tests/beisen-offer.test.mjs` | **`7/7` PASS** | PASS |
| 6 | **裸跑 Golden Eval（内置子进程沙箱）** | `cd packages/dsh-plugin-recruiting && npm run eval`（**无外层 HOME 包装**） | **`168/168`（100%）PASS**（耗时 `11,118 ms`；Schema 合法率 `100%` · 原文溯源 `100%` · 越权拦截 `100%/100%/100%`） | PASS |
| 7 | **宿主机 4 平台 `session.json` 零变动哨兵** | 裸跑 `npm run eval` 前后只读比对 `$HOME/.local/state/{boss,zhilian,liepin,51job}-operations/session.json` 的 `bytes` / `mtimeMs` / `SHA-256`（不读凭据正文） | `boss`: `777 B` / `mtime=1797843712687` / SHA 逐字节一致；`zhilian`: `2857 B` / `mtime=1797851103247` / SHA 逐字节一致；`liepin`/`51job`: 均保持不存在（`HOST_SESSIONS_ZERO_MUTATION=PASS`） | PASS |
| 8 | 外层假 `HOME` 4 平台哨兵自动化回归 | `tests/item-530-round2-regressions.test.ts` (`R2-11`) | 依次执行 `E-510-04`、并发双跑、注入恶意重定向环境变量及 `SIGINT` 异常中断，4 平台哨兵文件 SHA-256 与 mtime **100% 零变动** | PASS |
| 9 | 仓库安全审计 | `bash scripts/security-audit.sh` | **`ALL CHECKS PASSED (0 findings)`**（注：静态模式扫描仅覆盖脚本规则集，另经全量 diff 人工复核 0 PII/凭据） | PASS |
| 10 | 工具总数与 `@xs` 隔离守恒 | `E-530-08` + `R2-13` + `E-519-06` + `E-510-06` | 原生顶层工具严格 **`59/59`**；`@xs tools.deny` 严格 **`59/59`**；`commission-isolation.ts`、`commission-runtime.ts`、`guard-policy.ts` 严格 **`0 bytes`** | PASS |
| 11 | 21 项主仓零触碰路径硬断言 | `git diff --stat 6d985a3adea5 -- <21 paths>` | 输出严格为空（**`0 bytes`**，逐一明细见 §4） | PASS |
| 12 | 离线切换与回滚全流程演练 | 4 场景离线演练（非 `/tmp` 隔离暂存目录，毕即清理） | **`4/4` PASS**：中途失败自动回滚 **`110.9 ms`**、干净切换 **`211.2 ms`**（验活 `295.0 ms`）、重复切换 **`298.6 ms`**、静止后文件切回 **`105.3 ms`**（回滚验活 `24.5 ms`） | PASS |

---

## 3. §4.4 离线载荷瘦身逐字节实测数据与口径边界（P2-04 诚实拆分）

> **口径透明说明（P2-04）**：下表实测数据来自确定性离线回放工具（`E-530-07` / `E-530-08`），衡量的是 **特定冗余载荷正文 / 本地序列化工具声明 JSON 自身的字节差**，**不等于完整模型上下文输入（含系统提示、历史对话、169 帧短 `{ unchanged: true }` 引用包装与外部工具调用）或线上生产总 Token 节省比例**；真实生产全天 Token 与单轮峰值压降仅在金丝雀上线后按相同工作量、观察周期与实际启用率同口径实测，严禁由离线局部正文比例外推生产总省比。

| 评测维度 | 精确测量口径 | 离线回放基线（UTF-8 字节） | Item #530 优化后实测（UTF-8 字节） | 确定性局部字节差 | 状态 |
| :--- | :--- | ---: | ---: | ---: | :---: |
| **172 页 BOSS `recommend` 岗位提示词去重与同会话缓存** | 仅计 3 岗首帧完整岗位提示词正文 vs 旧版每页双份正文（不含 169 帧外层列表包装与短引用键） | `2,112,848 B`（旧双份）<br>（单份累计 `1,056,424 B`） | **`18,426 B`**（3 岗仅首次下发） | **`-2,094,422 B`**（局部正文 `-99.1%`；较单份 `-1,037,998 B`） | PASS |
| **12 岗 `recruit_job_prompt_get` 单岗查询** | 单岗查询工具返回 JSON 序列化体积（去全量列表 + 去 `items[0]` 重复正文） | `454,083 B` | **`37,935 B`** | **`-416,148 B`**（单次调用 JSON `-91.6%`） | PASS |
| **单人 `recruit_calibration_get`** | 单人查询工具返回 JSON 序列化体积（去顶层正文复写） | `81,469 B` | **`40,933 B`** | **`-40,536 B`**（单次调用 JSON `-49.8%`） | PASS |
| **专员 `recruit_*` 工具声明裁剪** | 本地过滤后 59 个 `recruit_*` 工具定义 JSON 序列化体积（不含 DSH 宿主原生非招聘工具） | `152,986 B`（59 工具全量） | **`@boss`: `67,091 B`**（裁 36 项）<br>**`@zhilian`: `63,981 B`**（裁 37 项） | **`-85,895 B`**（`-56.1%`）<br>**`-89,005 B`**（`-58.2%`） | PASS |
| **147 张全新推荐卡单次投影体积** | 去重后模型可见单份 `items` 序列化体积（`freshCards` 为不可枚举兼容别名） | 旧双份数组溢出 `>12 KB` | **`6,482 B <= 8,192 B`**（14 张可见 + 133 张可经 `localOffset` 续取） | 消除双份截断且 100% 可续评 | PASS |
| **完整模型上下文输入与线上 24h 总耗** | 生产实测口径（同工作量、真实启用率、全上下文输入） | 日耗 `154.6M` / 单轮峰 `341,873` | **待金丝雀上线后 24 小时实测**（绝不外推） | 待上线实测 | 待上线观测 |

---

## 4. 零触碰红线路径逐一核验表（21 项主仓 + 4 项上游）

在精确范围 `git diff --stat 6d985a3adea5` 下核验以下 **21 项主仓受保护路径**，合并输出严格 **`0 bytes`**；上游 `recruiting-skills` 4 项受保护路径在 Phase 3B 基线与 `vendor/recruiting-skills/` 整树比对中同样严格 **`0 bytes`**（Phase 3C-2 重打包后须再次复核）：

| 序号 | 所属仓库 | 精确受保护路径 | `git diff --stat` / 整树比对结果 |
| :---: | :---: | :--- | :---: |
| 1 | 主仓 | `apps/mobile` | `0 bytes` |
| 2 | 主仓 | `patches` | `0 bytes` |
| 3 | 主仓 | `services/relay-gateway` | `0 bytes` |
| 4 | 主仓 | `services/dingtalk-bridge` | `0 bytes` |
| 5 | 主仓 | `packages/dsh-plugin-recruiting/src/host/services/commission-isolation.ts` | `0 bytes` |
| 6 | 主仓 | `presets/commission-bot.json` | `0 bytes` |
| 7 | 主仓 | `presets/sales-commission` | `0 bytes` |
| 8 | 主仓 | `presets/skills/liepin-cli-manual` | `0 bytes` |
| 9 | 主仓 | `presets/skills/51job-cli-manual` | `0 bytes` |
| 10 | 主仓 | `presets/skills/beisen-flow-manual` | `0 bytes` |
| 11 | 主仓 | `packages/dsh-plugin-recruiting/assets/beisen` | `0 bytes` |
| 12 | 主仓 | `packages/dsh-plugin-recruiting/bin/recruit-beisen-web.mjs` | `0 bytes` |
| 13 | 主仓 | `packages/dsh-plugin-recruiting/cordis.patch.yml` | `0 bytes` |
| 14 | 主仓 | `packages/dsh-plugin-recruiting/package.json` | `0 bytes` |
| 15 | 主仓 | `packages/dsh-plugin-recruiting/package-lock.json` | `0 bytes` |
| 16 | 主仓 | `skills/beisen-offer` | `0 bytes` |
| 17 | 主仓 | `presets/bots-team.json` | `0 bytes` |
| 18 | 主仓 | `scripts/migrate-recruiting-schedules.mjs` | `0 bytes` |
| 19 | 主仓 | `packages/dsh-plugin-recruiting/src/host/guard-policy.ts` | `0 bytes` |
| 20 | 主仓 | `packages/dsh-plugin-recruiting/pnpm-lock.yaml` | `0 bytes` |
| 21 | 主仓 | `packages/dsh-plugin-recruiting/src/host/services/commission-runtime.ts` | `0 bytes` |
| U-1 | 上游 / `vendor` | `packages/liepin`（`62` 运行文件，整树摘要 `84b9acba...`） | `0 bytes` |
| U-2 | 上游 / `vendor` | `packages/51job`（`45` 运行文件，整树摘要 `882aac43...`） | `0 bytes` |
| U-3 | 上游 | `package.json` | `0 bytes` |
| U-4 | 上游 | `package-lock.json` | `0 bytes` |

---

## 5. 产物整树目录摘要与精确单文件 SHA-256（由同一构建输出直接生成）

### 5.1 整树目录摘要（Phase 3C-1）

| 目录 | 文件数 | JS/MJS 数 | 总字节数 | 整树目录内容摘要（SHA-256） |
| :--- | ---: | ---: | ---: | :--- |
| `packages/dsh-plugin-recruiting/dist/` | `426` | `107` | `13,834,568` | `68b54d6ed1945cc6c68c21e5bd44e2224da26775d760f5e4f4936086311a6060` |
| `vendor/recruiting-skills/packages/boss/`（Phase 3B 快照） | `100` | `79` | `3,370,550` | `803ddc6f502993f2140e0ce715161b70f566fe99bb73aa7dd24162cd97fb7a8e` |
| `vendor/recruiting-skills/packages/zhilian/`（Phase 3B 快照） | `136` | `64` | `1,459,218` | `0738149654b250d0e02588840fc180aed9deae65196a92ce4b1ff9df1f5b42eb` |
| `vendor/recruiting-skills/packages/liepin/`（红线 0B） | `62` | `42` | `584,578` | `84b9acbaa849b98d33dfebbddf9bcb019072ac6afb02dba953a274c4782be2bf` |
| `vendor/recruiting-skills/packages/51job/`（红线 0B） | `45` | `29` | `401,253` | `882aac4332c1b83f19d0f5380677938bd7a69142523505a270c0ffaade99ddf8` |

### 5.2 核心构建入口、4 份非猎聘通用手册与 `vendor` Manifest / 差异运行文件 SHA-256

| 产物路径 | 精确字节数 | SHA-256 |
| :--- | ---: | :--- |
| `packages/dsh-plugin-recruiting/dist/client.js` | `1,148,820` | `4128d8fbbf7a559bd5097b528077053ff28d51407d045a5dee05988010e98968` |
| `packages/dsh-plugin-recruiting/dist/host/dsh-plugin.js` | `649,855` | `5ce8dfd51ba6ce5cb1bc3f952356dda8ee0007959b1a52017a26e029b1725f5c` |
| `packages/dsh-plugin-recruiting/dist/index.js` | `161` | `06f5853b708a4fad29a1d8d0529f04265c1c7b9d1b2ec705e7250dfde191ad5f` |
| `packages/dsh-plugin-recruiting/dist/recruiting.css` | `155,160` | `a6fc4bb6f0a7e5c54c149eb7b8dd28fb31c1ad65302ea52899ef0ab32655c60b` |
| `presets/zhiyu-recruiting/AGENTS.md` | `26,419` | `5b2412b325909473da2f38e03ff99c06b468a8d98894e79e526210b52967c901` |
| `presets/skills/zp-dispatch-playbook/SKILL.md` | `31,727` | `158ead1dbe14d20471885b36477a6c3a61aa484121ce29a3dea25cfc6844ba94` |
| `presets/skills/boss-cli-manual/SKILL.md` | `23,664` | `33b6ac21bd6a39cd2cab4b69ccca886ca7373df4f7757bfb97b3df0cc88c2813` |
| `presets/skills/zhilian-cli-manual/SKILL.md` | `26,036` | `740e5cb70bce03dd3b223ea424ebb1eabb304a96d07312c731e53978ffc7422f` |
| `packages/dsh-plugin-recruiting/vendor/recruiting-skills/cli-bundle-manifest.json` | **`408`** | `8b2cf2f1e353573dfa34c2d68252e05d68e745c6cef175c622bdc986ee33ffab` |
| `vendor/recruiting-skills/packages/boss/cli/platform.mjs` | `37,221` | `ba18b3921aa2ba83ccbd1f48ae87ec1082017bc6e41a6ac2c4e98770d38fde8f` |
| `vendor/recruiting-skills/packages/boss/protocol/scripts/boss/domain/chat-events.mjs` | `9,916` | `433881dbdbbf821b42340388d61ae499e99264f8e6c0cf940cf68596160bba3f` |
| `vendor/recruiting-skills/packages/boss/protocol/src/platforms/boss/adapter.mjs` | `44,404` | `316d49cb2724da36ce889db78a9a06ddb4dffffa88e4c575e4e673ab7ff2ab03` |
| `vendor/recruiting-skills/packages/boss/scripts/bridge.mjs` | `22,703` | `a4760876cfa26af1a27d063f7f8510697196e3fed01eccdab265a16e5ce4f4c3` |
| `vendor/recruiting-skills/packages/boss/scripts/operations.mjs` | `49,618` | `a8917cd260b19d28f4a30832db9d6f594deb3ea2773042fec84c011ee8b839be` |
| `vendor/recruiting-skills/packages/boss/scripts/search-cursor.mjs` | `9,778` | `fce0aa467d466ca872b4d344fc704937fd6965a79b009e29ecd4f67bc31f24c5` |
| `vendor/recruiting-skills/packages/zhilian/cli/commands.mjs` | `55,662` | `7321844b89e036edb03d6448b31288e1ad6374077ab28f51fbdf46ab7abd4a7e` |
| `vendor/recruiting-skills/packages/zhilian/cli/dispatch.mjs` | `121,127` | `faee5335dcfe75e62c43667987af9448ded93569d81efbd85b910143cc2eac48` |
| `vendor/recruiting-skills/packages/zhilian/cli/errors.mjs` | `29,951` | `c45453c3c6a88cd6487d523d6f0527bb0e54f5a5b0b6dce764837c867e0611e6` |
| `vendor/recruiting-skills/packages/zhilian/scripts/api.mjs` | `36,383` | `291109d75553d3b9184819ea99fc85a73e9d9a347c6b2f63c7af4a20bd505280` |
| `vendor/recruiting-skills/packages/zhilian/scripts/online-export.mjs` | `21,965` | `0bdaec81248f3bc91ad392b14b2b740563d72bb99a5f8b47717c6b2fe3d5e840` |
| `vendor/recruiting-skills/packages/zhilian/scripts/zhilian.mjs` | `53,825` | `678045eb109d8e11d9eac8b778626cf2ed82269eea60e62c0c9b4fbd62a15664` |

---

## 6. 诚实边界与 Phase 3C-2 待合包衔接项

1. **严格遵守 Phase 3C-1 红线**：未执行 `git push`、未改动 `vendor/recruiting-skills/`、未触碰其他工作树（`item-540-dsh-fix` 或 `recruiting-skills`）、未触碰本机或任何远端 HR Mac、未创建任何 `/tmp` 临时文件、未泄露任何 PII/密钥。
2. **预期唯一挂起单测 `T-540-08`**：Item #540 的 `T-540-08` 校验 `vendor/recruiting-skills/packages/zhilian/scripts/account-state.mjs#fingerprintDeviceId`（上游 Item #540 提交 `22ae8356`）。因 Phase 3C-1 明确禁止重打 `vendor/`，该用例将在 **Phase 3C-2**（Track 1 `recruiting-skills` Round 2 + `22ae8356` 合包离线重打包至 `vendor/` 后）连同全量 `120/120` Vitest、整树摘要刷新与 GPT-6.3-Astra Round 2 复审一并收口。
3. **测试隔离已彻底封堵（P0-11）**：裸跑 `npm run eval` 经实测 100% 在子进程私有隔离根内运行，宿主机 4 平台 `session.json` 前后零变动，并已由 `R2-11` 外层假 `HOME` 哨兵回归（含并发与 `SIGINT` 异常中断）固化防回退。
