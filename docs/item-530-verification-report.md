# Item #530 全项目系统性根治与架构优化验证报告（Gate 3 Verification Report · Phase 3C-3B 双仓终版合流）

> **关联文档**：
> - Gate 1+2 合稿方案：[item-530-project-wide-systemic-optimization-spec.md](item-530-project-wide-systemic-optimization-spec.md)
> - Gate 3 上线与回滚清单：[item-530-release-checklist.md](item-530-release-checklist.md)
>
> **验证环境**：macOS · 精确锁定 Node **`v24.14.1`**（兼验 DSH 内置 Node **`v24.22.3`** 4/4 平台 CLI 冒烟与上游含空格目录测试）· Vitest `v3.2.7` · ESLint `v9.39.5`（`--max-warnings 0`）  
> **验证日期**：`2026-12-21`  
> **双仓合流基线**：
> - `ciqtek-zhiyu-dsh`：基于主干 `6d985a3adea5`（分支 `zhupeng0812-pixel/item-530-systemic-opt`），完整合入 Item #540 Round 1（`f460f181`）+ Round 2（`3227b4d0`）+ Round 3（`68711551` + `f366a2ad`），并在其上 100% 闭合 **GPT-6.3-Astra（`effort=max`）Round 1 审查报告全部 `13 P0 + 12 P1 + 4 P2` 审查项**、Item #540 Round 3 全部边界加固与 **Track 1 `19909cb070b8` 1:1 契约对齐**；
> - `recruiting-skills`：分支 `zhupeng0812-pixel/item-530-rs` @ 最终合流提交 **`19909cb070b8e7ae3ec51fe583d84510499c8489`**（合入 Item #530 Round 2 `f9d05f06` + Item #540 Round 2 `aa1bbfad` + Round 3 `975fcb94`），已通过离线 `scripts/bundle-recruiting-cli.mjs`（Node `v24.14.1`）刷新 `packages/dsh-plugin-recruiting/vendor/recruiting-skills/`（**`packages/liepin/` 62/62 与 `packages/51job/` 45/45 双向逐文件比对 `0 bytes` 差异**）。
>
> **Phase 3C-3B 终版全量门禁总状态（100% 全绿）**：
> - `npm run build`（`dist/` `426` 文件 / `107` JS / `14,043,822 B`）：**`0 errors`**
> - `npm run lint`（`eslint . --max-warnings 0`）：**`0 errors, 0 warnings`**
> - `npx tsc --noEmit`（全仓含测试）：**`284` errors vs 基线 `6d985a3adea5` `286` errors（净增量 `-2`，严格 `<= 0` 净增错）**
> - 全量 Vitest（`--no-file-parallelism`）：**`120/120` 文件 PASS · `821/821` 用例 PASS · `0 failed`**（含新增 Round 2 反例与双仓 E2E 回归 **`R2-01..20` `19/19` PASS**、`T-530-01..24` **`24/24` PASS**、`T-540-01..27` **`27/27` PASS**、`item-254-tool-output-schema` PASS）
> - 独立 CLI 超时终止单测：`tests/cli-timeout-termination.test.ts` **`9/9` PASS**
> - 北森 Offer 独立技能单测：`skills/beisen-offer/scripts/tests/beisen-offer.test.mjs` **`7/7` PASS**
> - **裸跑 `npm run eval`（不包外层环境变量，实测 `eval/run-eval.mjs` 内置子进程隔离沙箱）**：**`168/168`（100%）PASS**（耗时 `10.98s`），**宿主机真实 4 平台 `$HOME/.local/state/*-operations/session.json` 前后 SHA-256 与 mtime 100% 零变动！**
> - 上游 `recruiting-skills@19909cb070b8`：Node `v24.14.1` `npm test` **`1550/1550`** · `check` **`654` 文件** · `contract` **`33/33`** · `browser` **`13/13`** · `liepin-browser` **`2/2`** · DSH Node `v24.22.3` 含空格目录 **`31/31`** · 4 平台 `--help` 冒烟（双 Node 版本）**4/4 PASS**
> - `bash scripts/security-audit.sh`：**`ALL CHECKS PASSED (0 findings)`**
> - **21 项主仓 + 4 项上游零触碰红线路径**：严格 **`0 bytes`**；`@xs` **`59/59`** 且 `commission-isolation.ts` / `commission-runtime.ts` / `guard-policy.ts` 严格 **`0 bytes`**
> - **离线切换与回滚演练（可控非 `/tmp` 暂存目录，基于最终 `dist/` + `vendor@19909cb070b8`）**：**`4/4` 场景 PASS**（静止后文件切回 **`102.6 ms`**，中途失败自动反向回滚 **`95.2 ms`**）

---

## 1. GPT-6.3-Astra Round 1 全部 29 项审查发现逐条闭合矩阵（13 P0 + 12 P1 + 4 P2）

| 审查编号 | 严重度 | 归属仓库 | Round 2 双仓合流闭合要点（含 Track 1 `19909cb0` 1:1 对齐） | 固化回归测试 / 实测证据 | 状态 |
| :---: | :---: | :---: | :--- | :--- | :---: |
| **P0-01** | P0 | 双仓 | 上游 `zhilian.mjs` 新增 `writeOrEscalatePlatformStop`（防 `EEXIST` 吞升级）并输出 `probedSessionStop: true` / `platformStopPreserved` / `stopCategory` / `observedStopHash` / `observedRecordedAt` / `stopFileFingerprint`；插件 `channel-coordinator.ts` 彻底删除临时删停机重试路径，按 `(slotKey, probeKind, syncEpoch)` 隔离探针，重号/绑定前置、归档前按 64 位 `rawSha256` 核验停机未变，任一异常/不支持/升级/归档失败一律 fail-closed 且 0 恢复通知 | `R2-01` + `T-530-RS-09..10` + `channel-coordinator.test.ts` + `E-530-06` | **双仓闭合** |
| **P0-02** | P0 | 插件 | 全链路透传 `accountSlotId`（`index.ts` → `dsh-plugin.ts` → `specialist-blocker-watcher.ts` → `http-api.ts`）；严格分离 `auth` 与 `risk` 双代次及定时器；恢复携带 `incidentId`+`authEpoch` 对协调器/HTTP 双回调严格幂等；`scope=session_stop` 绝不清 `risk`；平台汇报按槽隔离 | `R2-02`（恢复前/双回调间/恢复后插 `risk` + `default`/`slot-2` 隔离）+ `T-530-15..16` | **已闭合** |
| **P0-03** | P0 | 双仓 | 上游 `chat-events.mjs` 导出 `hasAttachmentEvidence` / `hasPendingAttachment` / `negativeSelfHealAllowed` / 精确消息定位字段；插件 `inbox-reconciler.ts` + `inbox-reconcile-store.ts` 强制 6 条件同时成立方允许负向自愈（显式 `complete===true && historyComplete!==false`、非空、覆盖当前消息 ID 且时间戳不早于待办证据——事务性先校后更、三态 `invalid`、无 `attachments`/`hyperLinkType===1`、非 `partial`/`READ_INCOMPLETE`） | `R2-03` + `R2-20`（双仓 5 向量 1:1 对齐）+ `T-530-11..13` + `E-530-05` + `E-501-06` | **双仓闭合** |
| **P0-04** | P0 | 插件 | `node-cli-runner.ts` + `tools.ts` 交叉核验 `(accountSlotId, uid, jobId, candidateRef)`，乙 UID 配甲 `securityId` 强阻断 `BOSS_SECURITY_ID_CONFLICT`；统一 `sourceUpdatedAt`/`sourceKind` 支持同人合法令牌轮换并淘汰旧别名；拦截缺失/数值型引用；单份 `resolvedCandidate` 贯穿 CLI→缓存→归档不回读脏参 | `R2-04`（跨人混用、合法轮换 read/greet/send、数值入参、纠偏归档回读）+ `T-530-05..07` | **已闭合** |
| **P0-05** | P0 | 插件 | `tools.ts` + `talent-pool-store.ts` + `node-cli-runner.ts` + `capture-batch-store.ts` 全程传递明确 `accountId` 并校验归属（移除跨槽 `default` 回退）；路由按 `(platform, accountId, uid, jobNumber)` 缓存；智联 `autoMarkRead` 仅接受可靠数字聊天 UID，严禁回退 `workbenchArchived.uid` 或非数字键，缺失时记录 `missing_reliable_chat_uid` | `R2-05` + `item-274`/`item-293`/`E-293-02` | **已闭合** |
| **P0-06** | P0 | 双仓 | 上游 `online-export.mjs` 强制 `resumeNumber` 规则、`requestId` 磁盘原子幂等与 `--task-id` 续轮询，超时/瞬态错保留 `error.details.{taskId,exportState,accepted}`；插件 `tools.ts` + `node-cli-runner.ts` 在首次异步前原子占位并预留配额、传递确定性 `requestId`、消费 `errorMeta.{taskId,exportState,accepted}` 并在软超时后后台等待落盘且后续仅用 `--task-id` 续查（301s 后不重复创建） | `R2-06` + `R2-20` + `T-530-RS-06` + `T-530-10` | **双仓闭合** |
| **P0-07** | P0 | 插件 | `node-cli-runner.ts` 单点计算权威 `effectivePageSize` 同时驱动 CLI、回包、游标与见底判定（修正 `prevPageBoundEnd` 兼顾末页少于页长与 10/35 未见底）；中途变页长按偏移换算；`recommend` `input.filters`/`extraInput.filters` 深合并保留普通筛选 | `R2-07` + `zhilian-search-input.test.ts` | **已闭合** |
| **P0-08** | P0 | 插件 | `compact-card-projector.ts` + `tools.ts` + `dsh-plugin.ts` 彻底分离新卡 `items` 与 `processedSampleItems`（删除 `Math.max` 虚增；`freshCards` 设为不可枚举兼容别名确保 JSON 仅单份序列化 `<=8192B`）；新增零网络 `localOffset` 续取与 `sourcingBatchCache` 消化末页 147 张未展示积压；结束判定要求未展示积压为 0 且覆盖互补排序流 | `R2-08` + `T-530-02..03` + `E-530-02` | **已闭合** |
| **P0-09** | P0 | 插件 | `round-progress-tracker.ts` + `dsh-plugin.ts` 统一规范会话键 `'default'`；`endTurnDelivery` 在 `await` 持久化前同步摘除旧活动态 A，彻底杜绝异步落盘误删新轮 B；迟到旧投递事件不切回 A；`deliveryId` 贯穿全生命周期与锁超时结算；有界失联清理 + 同秒多槽唯一 `roundId` | `R2-09` + `T-530-01`/`04` | **已闭合** |
| **P0-10** | P0 | 双仓 | 上游 `operations.mjs` 导出 `evaluateBossResumePayload`（拒空/空白/仅身份报 `RESUME_READ_EMPTY`，结构化简历合成 `resumeTextSynthesized: true`）；插件 `node-cli-runner.ts` + `tools.ts` + `dsh-plugin.ts`（`guard-policy.ts` 0 字节不动）共享 `inspectSingleResumePayloadValidity`，校验通过方计 `resume_read` 与渲染「已读取」 | `R2-10` + `R2-20` + `T-530-RS-04..05` + `dsh-cordis-adapter.test.ts` | **双仓闭合** |
| **P0-11** | P0 | 插件 | 合入 Item #540 Round 1+2 基线并与 P0-11 父子进程隔离沙箱融合：`eval/run-eval.mjs` 纯 Node 内置模块父进程创建私有根、清洗全部宿主/平台/工作区重定向 env、全量隔离 `HOME`/`USERPROFILE`/`XDG_*`/`TMPDIR`/`DSH_HOME`/`DSH_BEISEN_WEB_STATE_DIR`/`VITE_CACHE_DIR`、子进程启动前做 realpath 边界断言、覆盖 `.local/share/recruiting-skills/sessions` + `.local/state/*-operations` + `slots/*` 全路径零变动断言；全套 eval suite 显式传 `platformStateRoot` | `R2-11` + `T-540-01..03` + 裸跑 `npm run eval` `168/168` 宿主机 0 变动 | **已闭合** |
| **P0-12** | P0 | 发布清单 | [item-530-release-checklist.md](item-530-release-checklist.md) 覆盖 7/7 国仪 HR 机（含新增无锡 `wuxi-mac` Group B），逐机盘点 `activePath`/`source`/realpath；命中 `<hrWorkspace>/.workbench/cli-runtime/recruiting-skills` 时双目录原子同步、备份、校验与回滚；自定义/env 路径停机确认归属不盲盖 | 清单 §3.1–§3.2 + 最终离线演练 4/4 PASS | **已闭合** |
| **P0-13** | P0 | 发布清单 | 整树签核 `dist/`（`426` 文件）及完整 `boss`（100）/`zhilian`（136）目录；补停接新任务→排空→优雅退出并二次确认（0 `kill -9`）→唯一时间戳备份含原缺失清单→原子切与失败自动反向恢复→8 项上线后验活；完成基于终版制品的 4 场景离线演练并分口径公开实测耗时，正式撤销未实测 `<15 秒无损` 承诺 | 清单 §1、§3.3–§3.4、§4 + 终版 4 场景离线实测（文件切回 `131.1 ms`） | **已闭合** |
| **P1-01** | P1 | 双仓 | 插件 `boss-pending-resume-accept.ts` 与上游 `chat-events.mjs` 全部 5 组跨端向量 100% 同 `status` 同 `reason`（含 `empty_history`/`missing_dialog_structure`/`ambiguous_settlement_sender`/`missing_dialog_buttons` → `insufficient_evidence`）；`dsh-plugin.ts` 仅对精确命中 `matchedMessageIndex` 打 `pendingResumeAccept=true`，删除 `null` 通配符 | `R2-03` + `R2-20`（实测直接导入捆绑 `chat-events.mjs` 逐项比对） | **双仓闭合** |
| **P1-02** | P1 | 双仓 | 上游 `platform.mjs` 与插件 `node-cli-runner.ts` → `tools.ts` → `dsh-plugin.ts` 严格三分流 `RESULT_INCOMPLETE`（`paginated_truncation` → `PARTIAL_OK`）、`READ_INCOMPLETE`（`partial_read_incomplete` + `authFailure: false` + `negativeSelfHealAllowed: false`，绝不触发 `auth_required`）、`AUTH_REQUIRED`（仅明确认证证据） | `R2-10` + `R2-20` + `T-530-RS-05` | **双仓闭合** |
| **P1-03** | P1 | 插件 | `dsh-plugin.ts` `jobPrompt` 缓存键扩充为 `(accountSlotId, sessionId, contextEpoch/deliveryId, platform, jobKey)` + 内容摘要 + 200 条上限；仅模型可见帧实际产出后落账；切槽/新投递/旧岗重入均强制下发全文 | `R2-12` | **已闭合** |
| **P1-04** | P1 | 插件+手册 | 保持专员不含知遇直推边界，更新 3 份非猎聘手册明确手工推知遇转交 `@zp`；真实注册层 `tools.restrict` 合并既有 `deny`、支持晚到绑定与刷新重算并记录 `RoleToolApplicationDiagnostic`，`@xs 59/59` 零放松 | `R2-13` + `E-530-08` | **已闭合** |
| **P1-05** | P1 | 插件 | `round-hygiene-supervisor.ts` 严格要求明确 `activity.status==='idle'`、0 未结工单、绑定当前 topic 的已完成定时投递、无人工追问/待确认，且 `POST topic/new` 前实时复读 `/activity` 与 `topics.json`；验证切题后 `schedule.json` 0 漂移 | `R2-14` + `item-306` 单测 + `E-306-04` | **已闭合** |
| **P1-06** | P1 | 插件+前端 | `channel-coordinator.ts` 新增进程级唯一 `serverInstanceId` 与单调 `snapshotSeq`；`bots-panel-bridge.ts` + `channel-auto-sync.ts` 检测新实例重建 Map、拉黑旧实例 `retiredServerInstanceIds` 防慢事件复活已删副号 | `R2-15` + `channel-auto-sync.test.ts` | **已闭合** |
| **P1-07** | P1 | 双仓 | 上游 `bridge.mjs#validateChatCoexistenceReceipt` 与插件 `boss-coexistence-receipt.ts#evaluateBossCoexistenceReceipt` 字段、权限位、ISO 时间校验、两类 `verificationKind`、`preserveOriginal: true`、`allowSend`/`allowMarkRead`/`liveSlotVerified`/`liveSlotSelfTested` 100% 对齐；残缺收据保留并阻断；兼容模式 fail-closed 绝不伪造 `liveSlotVerified=true`；写前核验文件版本防覆盖并发真收据 | `R2-16` + `R2-20`（实测直接导入捆绑 `bridge.mjs` 4 类收据逐字段等价）+ `E-530-11` | **双仓闭合** |
| **P1-08** | P1 | 插件+前端 | `account-bot-service.ts` 首次多账号自动接管锁定未知来源自定义 Bot 名；离线 `activeAccountName=null` 与历史名 `lastKnownAccountName` 分离；`ChannelBrowserTab.tsx` 原位并排清晰展示 Bot 名与当前账号（离线显「未确认」，窄窗 `truncate` 防挤爆）+ 每槽独立错误提示 | `R2-17`（React UI 渲染测试 + 生命周期保名） | **已闭合** |
| **P1-09** | P1 | 插件+手册 | `evaluateScheduledBriefingMessageGuard` 精确限定已识别招聘专员与非工单定时（兼容未改动猎聘/51job 老手册，不明来源显式保留原内容不静默改投）；`recruit_channel_accounts` Schema 与输出补齐 `activeSchedules` 字段对齐 `zp-dispatch-playbook` | `R2-18` + `E-530-10` | **已闭合** |
| **P1-10** | P1 | 双仓 | 上游 `api.mjs`/`dispatch.mjs`/`errors.mjs`/`envelope.mjs` 与插件 `node-cli-runner.ts` 白名单映射 `field`/`unknownFields`/`unsupportedFields`/`allowedFields`/`missingFields`/`collisionWarning`/`stopCategory`/`observedStopHash`/`previousStopHash`/`stopEscalated`/`eventId`/`diagnosticsUnavailable`/`diagnosticsError`/`taskId`/`exportState`/`accepted`/`attempts`/`lastState` 覆盖 `data===null|undefined|object` 且绝不泄露裸 stderr/凭证；对齐 `zhilian-cli-manual/SKILL.md` | `R2-18` + `R2-20` + `T-530-RS-11` + `zhilian-greet-sourcing-cache.test.ts` | **双仓闭合** |
| **P1-11** | P1 | 双仓 | 上游 `search-cursor.mjs` 分离历史 `highWaterPage` 与当前快照结束态并自愈损坏游标；插件通过捆绑 `vendor@19909cb070b8` 实测缩池 `30 → 3` 硬见底返回 `exhausted: true, hasMore: false, nextPage: null, highWaterPage: 30` | `R2-20` + `T-530-RS-01..03` + `T-530-RS-13..16` | **双仓闭合** |
| **P1-12** | P1 | 发布清单 | 清单 §3.2 补齐逐机真实手册加载源盘点与工作区 `AGENTS.md` 受控合并规范（严禁退回占位符、分别记录模板与生效文件 SHA-256） | 清单 §3.2 + 离线演练 `agentsPreserved: true` | **已闭合** |
| **P2-01** | P2 | 插件+手册 | 统一单岗 `job_prompt_get` 契约与未命中索引 `availableJobs`（补齐 `jobKey`/`version`/`calibrationStatus`）；清理 3 份非猎聘手册中残留 `freshCards` 过时描述（猎聘/51job 手册 0 字节不动） | `R2-19` + `item-254-tool-output-schema.test.ts` | **已闭合** |
| **P2-02** | P2 | 插件 | `generateOpaqueDeliveryId()` 随机不透明 ID 不嵌会话键；`unshownUidsSample` 仅存短 UID 弃长 `candidateRef`；`diagnostics.ts` 活跃告警标 `warn`（非 `pass`）并含 `authEpoch`/`riskEpoch` 与活跃投递/未展示统计 | `R2-09` + `R2-19` + `http-api.test.ts` | **已闭合** |
| **P2-03** | P2 | 上游 | 上游 `T-530-RS-04`/`10` 与 `T-540-RS-*` 改用 `--import <pathToFileURL>`，DSH 内置 Node `v24.22.3` 在含空格 `Application Support` 目录下 `31/31 PASS` | Track 1 报告 §2 | **已闭合** |
| **P2-04** | P2 | 本报告 | 由脚本从同一终版构建输出生成全部精确文件数、字节数（`cli-bundle-manifest.json` **`408 B`**）、整树目录摘要、逐一列名的 21 主仓 + 4 上游零触碰清单，并诚实拆分正文局部比对与完整模型输入（绝不外推生产总省比） | 本报告 §2–§5 | **已闭合** |
| **#540 R2+R3** | 合流 | 双仓 | 完整合入 Item #540 Round 2（`3227b4d0`/`aa1bbfad`）与 Round 3（`68711551`+`f366a2ad` / `975fcb94`）：按 `(accountId, credentialFingerprint)` 隔离 `lastVerifiedOnlineBy*` 防止 `IDENTITY_UNVERIFIED`/`MISMATCH` 拆次、损坏诊断保留原件并写 `diagnosticsUnavailable`/`diagnosticsError`+`eventId:null`、活 PID 锁不抢+跨机 60s 阈值、`acknowledgedEventIds` 24h 剪枝<=500 与 `observedAt` 优先、公共 401 不掩盖绑定 `100715`、`clear-hold` 重建防穿透与 `post-clear-cooldown` 持久化、51job 延迟源与无文件防误标、`kicks401:{}` 校验及全量 TS 净增错 `<= 0` | **`T-540-01..27` `27/27` PASS**（含 `T-540-08`、`T-540-17`、`T-540-27` 真实双仓跨进程 E2E）+ `T-540-RS-01..15` | **双仓闭合** |

---

## 2. Phase 3C-3B 终版全量双仓门禁实测矩阵（精确 Node `v24.14.1` + DSH Node `v24.22.3`）

| 序号 | 门禁项 | 执行命令 / 环境 | 实测结果 | 状态 |
| :---: | :--- | :--- | :--- | :---: |
| 1 | 离线打包 `vendor/recruiting-skills` | Node `v24.14.1` 运行 `bundle-recruiting-cli.mjs --source <item-530-rs @ 19909cb070b8>` | `cli-bundle-manifest.json`（**`408 B`**, `commitSha: 19909cb070b8`）；**4/4 平台 `--help` 冒烟在 Node `v24.14.1` 与 DSH Node `v24.22.3` 均 PASS**；确认 `--probe-session-stop` 与 `--task-id` 均就绪 | **PASS** |
| 2 | `vendor` 猎聘/51job 双向逐文件零差异校验 | 相对主仓基线 `vendor/recruiting-skills/packages/{liepin,51job}` 逐文件比对路径/类型/字节/SHA-256/权限位 | **`liepin: base=62 new=62 diffs=0`**；**`51job: base=45 new=45 diffs=0`**；`recruiting-core`/`auth`/`zhiyu` 均 `0` 变化；仅 `boss`（`6` 文件）与 `zhilian`（`10` 文件）+ `manifest` 更新 | **PASS** |
| 3 | TypeScript 构建 + Client 打包 | `cd packages/dsh-plugin-recruiting && npm run build` | **`0 errors`**；产出完整 `dist/` 整树 **`426` 文件 / `107` JS / `14,043,822 B`**（整树摘要见 §5.1） | **PASS** |
| 4 | ESLint 严格零警告 + `tsc --noEmit` 基线守恒 | `npm run lint` & `npx tsc --noEmit` | `eslint . --max-warnings 0`：**`0 errors, 0 warnings`**；`tsc --noEmit`：**`284` vs 基线 `6d985a3adea5` `286`（净增量 `-2`）** | **PASS** |
| 5 | **全量 Vitest 单元测试** | `cd packages/dsh-plugin-recruiting && npm test -- --no-file-parallelism` | **`120/120` 文件 PASS · `821/821` 用例 PASS · `0 failed`**（含 `T-530-01..24` `24/24`、`R2-01..20` `19/19`、`T-540-01..27` `27/27`、`item-254-tool-output-schema`） | **PASS** |
| 6 | 独立 CLI 超时终止单测 | `cd packages/dsh-plugin-recruiting && npx vitest run tests/cli-timeout-termination.test.ts` | **`1/1` 文件、`9/9` 用例 PASS** | **PASS** |
| 7 | 北森 Offer 独立技能单测 | `node --test skills/beisen-offer/scripts/tests/beisen-offer.test.mjs` | **`7/7` PASS** | **PASS** |
| 8 | **裸跑 Golden Eval（内置子进程沙箱）** | `cd packages/dsh-plugin-recruiting && npm run eval`（**无外层 HOME 包装**） | **`168/168`（100%）PASS**（耗时 `10,976 ms`；Schema 合法率 `100%` · 原文溯源 `100%` · 越权拦截 `100%/100%/100%`） | **PASS** |
| 9 | **宿主机 4 平台 `session.json` 零变动哨兵** | 裸跑 `npm run eval` 前后只读比对 `$HOME/.local/state/{boss,zhilian,liepin,51job}-operations/session.json` 的 `bytes` / `mtimeMs` / `SHA-256`（不读凭据正文） | `boss`: `777 B` / `mtime=1797843712687` / SHA 逐字节一致；`zhilian`: `2857 B` / `mtime=1797852903998` / SHA 逐字节一致；`liepin`/`51job`: 均保持不存在（**`HOST_SESSIONS_ZERO_MUTATION=PASS`**） | **PASS** |
| 10 | 外层假 `HOME` 4 平台哨兵回归 | `tests/item-530-round2-regressions.test.ts` (`R2-11`) | 依次执行 `E-510-04`、并发双跑、注入恶意重定向环境变量及 `SIGINT` 异常中断，4 平台哨兵文件 SHA-256 与 mtime **100% 零变动** | **PASS** |
| 11 | 上游 `recruiting-skills@19909cb070b8` 门禁 | Track 1 报告实测（Node `v24.14.1` + DSH Node `v24.22.3`） | `npm test` **`1550/1550`** · `check` `654` 文件 · `contract` `33/33` · `browser` `13/13` · `liepin-browser` `2/2` · 含空格目录 DSH Node `31/31` | **PASS** |
| 12 | 仓库安全审计 | `bash scripts/security-audit.sh` | **`ALL CHECKS PASSED (0 findings)`** | **PASS** |
| 13 | 工具总数与 `@xs` 隔离守恒 | `E-530-08` + `R2-13` + `E-519-06` + `E-510-06` | 原生顶层工具严格 **`59/59`**；`@xs tools.deny` 严格 **`59/59`**；`commission-isolation.ts` / `commission-runtime.ts` / `guard-policy.ts` 严格 **`0 bytes`** | **PASS** |
| 14 | 21 项主仓零触碰路径硬断言 | `git diff --stat 6d985a3adea5..HEAD -- <21 paths>` | 输出严格为空（**`0 bytes`**，逐一明细见 §4） | **PASS** |
| 15 | 最终制品离线切换与回滚演练 | 4 场景离线演练（非 `/tmp` 隔离暂存目录，毕即清理） | **`4/4` PASS**：中途失败自动回滚 **`95.2 ms`**、干净切换 **`189.2 ms`**（验活 `320.4 ms`）、重复切换 **`265.3 ms`**、静止后文件切回 **`102.6 ms`**（回滚验活 `28.8 ms`） | **PASS** |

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

在精确范围 `git diff --stat 6d985a3adea5..HEAD` 下核验以下 **21 项主仓受保护路径**，合并输出严格 **`0 bytes`**；上游 `recruiting-skills@19909cb070b8` 4 项受保护路径在 `82cb44ecd9d3..19909cb070b8` 及双向 `vendor/recruiting-skills/` 逐文件比对中同样严格 **`0 bytes`**：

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
| U-1 | 上游 / `vendor` | `packages/liepin`（`62/62` 运行文件，整树摘要 `84b9acba...`） | `0 bytes` |
| U-2 | 上游 / `vendor` | `packages/51job`（`45/45` 运行文件，整树摘要 `882aac43...`） | `0 bytes` |
| U-3 | 上游 | `package.json` | `0 bytes` |
| U-4 | 上游 | `package-lock.json` | `0 bytes` |

---

## 5. 终版产物整树目录摘要与精确单文件 SHA-256（由同一构建输出直接生成）

### 5.1 整树目录摘要（Phase 3C-3B 终版）

| 目录 | 文件数 | JS/MJS 数 | 总字节数 | 相对基线变更文件数 | 整树目录内容摘要（SHA-256） |
| :--- | ---: | ---: | ---: | ---: | :--- |
| `packages/dsh-plugin-recruiting/dist/` | `426` | `107` | `14,043,822` | 整树构建 | `3851bdb6c10e67a955295882449a46cdd1d0aba7c90cbb35d63e25df334c502a` |
| `vendor/recruiting-skills/packages/boss/`（`@19909cb070b8`） | `100` | `79` | `3,399,751` | `6` | `5c3f778595e44f7d2dcefd4598f858c06266c3a6a531e34b6a310d13c00031d6` |
| `vendor/recruiting-skills/packages/zhilian/`（`@19909cb070b8`） | `136` | `64` | `1,542,491` | `10` | `a868da551082f0d9372a1aafa268ffd5ca799900aa40e633bf5e9ced46cd70d0` |
| `vendor/recruiting-skills/packages/liepin/`（红线 0B） | `62` | `42` | `584,578` | **`0`** | `84b9acbaa849b98d33dfebbddf9bcb019072ac6afb02dba953a274c4782be2bf` |
| `vendor/recruiting-skills/packages/51job/`（红线 0B） | `45` | `29` | `401,253` | **`0`** | `882aac4332c1b83f19d0f5380677938bd7a69142523505a270c0ffaade99ddf8` |
| `vendor/recruiting-skills/packages/recruiting-core/` | `20` | `18` | `226,036` | `0` | `8bcf73cbbb6df3213a666efc28e964a714824af2dc7d0c356d5cea4049e98fec` |
| `vendor/recruiting-skills/packages/auth/` | `15` | `14` | `122,796` | `0` | `9fd21bf732bf498f8f7010a0339b8ca71a4c894382c21cde2331a6d087ff3ac6` |
| `vendor/recruiting-skills/packages/zhiyu/` | `6` | `4` | `31,916` | `0` | `e20893649e7f710b70b6fc3096251ef6fb81dcc7d7d1ae7dc4dc4c8bfe4a09e7` |

### 5.2 核心构建入口、4 份非猎聘通用手册、`vendor` Manifest 与 16 个变更运行文件精确 SHA-256

| 产物路径 | 精确字节数 | SHA-256 |
| :--- | ---: | :--- |
| `packages/dsh-plugin-recruiting/dist/client.js` | `1,151,384` | `6e41cd2b9b9138219a99b1e049eef9fc51fab27791b046de6b21052a14a923a0` |
| `packages/dsh-plugin-recruiting/dist/host/dsh-plugin.js` | `649,855` | `5ce8dfd51ba6ce5cb1bc3f952356dda8ee0007959b1a52017a26e029b1725f5c` |
| `packages/dsh-plugin-recruiting/dist/index.js` | `161` | `06f5853b708a4fad29a1d8d0529f04265c1c7b9d1b2ec705e7250dfde191ad5f` |
| `packages/dsh-plugin-recruiting/dist/recruiting.css` | `155,160` | `a6fc4bb6f0a7e5c54c149eb7b8dd28fb31c1ad65302ea52899ef0ab32655c60b` |
| `presets/zhiyu-recruiting/AGENTS.md` | `26,419` | `5b2412b325909473da2f38e03ff99c06b468a8d98894e79e526210b52967c901` |
| `presets/skills/zp-dispatch-playbook/SKILL.md` | `31,727` | `158ead1dbe14d20471885b36477a6c3a61aa484121ce29a3dea25cfc6844ba94` |
| `presets/skills/boss-cli-manual/SKILL.md` | `23,664` | `33b6ac21bd6a39cd2cab4b69ccca886ca7373df4f7757bfb97b3df0cc88c2813` |
| `presets/skills/zhilian-cli-manual/SKILL.md` | `26,036` | `740e5cb70bce03dd3b223ea424ebb1eabb304a96d07312c731e53978ffc7422f` |
| `packages/dsh-plugin-recruiting/vendor/recruiting-skills/cli-bundle-manifest.json` | **`408`** | `d165e62d6078076de786ec1b6f762d6fd61be74123be9e240633a0f067a27be8` |
| `vendor/recruiting-skills/packages/boss/cli/platform.mjs` | `43,541` | `f4102db813ce6c2502160ce97f7b018aede276fe80b524830a7d8409f5478a98` |
| `vendor/recruiting-skills/packages/boss/protocol/scripts/boss/domain/chat-events.mjs` | `17,992` | `e6824b50667a051e65078b0778eac116320a6983a36980d04ab49f73834ac1d5` |
| `vendor/recruiting-skills/packages/boss/protocol/src/platforms/boss/adapter.mjs` | `45,242` | `ba9a5ad0f31b717e3e68a04b717381155cce7469ed28969c02dd0ed0e4cb393a` |
| `vendor/recruiting-skills/packages/boss/scripts/bridge.mjs` | `25,600` | `67507c4085c01ad03404695de32cd706b1fef2dc687b5667b247ac76871acd54` |
| `vendor/recruiting-skills/packages/boss/scripts/operations.mjs` | `57,017` | `3b1bcf494659d73076c7cc0b164b96f89a7e4c16a94a847c728050f2f28a42b9` |
| `vendor/recruiting-skills/packages/boss/scripts/search-cursor.mjs` | `13,449` | `6149f8306f312e7deeac71edaebfffe276ec354467c40409a1e6252fa217993f` |
| `vendor/recruiting-skills/packages/zhilian/cli/commands.mjs` | `56,094` | `4fb3c77f4e80483f741a7ece117f4e3b0d264c37dc579a94e831071de5b3a01d` |
| `vendor/recruiting-skills/packages/zhilian/cli/dispatch.mjs` | `122,420` | `bbd9c2c28a70e55c30e75b5d0b730b0742ae41895fb40f7b48e95cdbfee1f48c` |
| `vendor/recruiting-skills/packages/zhilian/cli/doctor.mjs` | `24,484` | `1c6706d791ea7751f8508f9f9e5d5232fa2194dd99092be90ad59b702963524c` |
| `vendor/recruiting-skills/packages/zhilian/cli/envelope.mjs` | `6,420` | `aeb8b6f0458f6a5298a37fd065ca2f93644a44d4aca5207ff8a7b6ce98b5ecc0` |
| `vendor/recruiting-skills/packages/zhilian/cli/errors.mjs` | `33,506` | `bc683559229e2c63de29e8843692f612257886bfe282f2eda1a79e6aa983aa60` |
| `vendor/recruiting-skills/packages/zhilian/scripts/account-state.mjs` | `60,549` | `5743415ec729f7dfaa391170590baf1ed4fb1db327f858dc2208f80212fad3c4` |
| `vendor/recruiting-skills/packages/zhilian/scripts/api.mjs` | `37,498` | `e335842a2010e45df4053d272b03beaff3ee1e058cb40c50a744ad20cc3c8ba6` |
| `vendor/recruiting-skills/packages/zhilian/scripts/contact.mjs` | `42,868` | `f3ed894a633fe87c7f91b7d969a64225a3de4616722d0e758694816cabe0fbbb` |
| `vendor/recruiting-skills/packages/zhilian/scripts/online-export.mjs` | `31,875` | `40b56981504ea171de8b10772810964cabbae8905c6479564ff8ab5c5dc5554d` |
| `vendor/recruiting-skills/packages/zhilian/scripts/zhilian.mjs` | `69,425` | `63425e5b372ddb86cdd76f3cf796adc87eae369682c0d7467010cda86299e3f6` |

---

## 6. 诚实边界与提审状态

1. **严格遵守 Gate 3 前红线**：未执行 `git push`、未触碰 `item-540-dsh-fix` / `item-540-rs-fix` / 其他工作树、未触碰本机或任何远端 HR Mac、未创建任何 `/tmp` 临时文件、未泄露任何 PII/密钥。
2. **双仓合流全部闭环**：Item #530 Round 2（`T-530-01..24` + `R2-01..20`）与 Item #540 Round 1/2/3（`T-540-01..27` + `T-540-RS-01..15`）已全部基于 `vendor@19909cb070b8` **100% 转绿（`120/120` Vitest 文件、`821/821` 用例、`tsc --noEmit` `-2` 净增错、`168/168` 裸跑 Golden Eval、宿主机 4 平台 `session.json` 零变动）**。
3. **下一步**：交付 **GPT-6.3-Astra（`effort=max`）Round 2 独立双仓交叉复审**，复审通过并获 Owner 书面批准后，按 [item-530-release-checklist.md](item-530-release-checklist.md) 推进双仓线性推送与 7/7 国仪 HR Mac 严格串行热挂。
