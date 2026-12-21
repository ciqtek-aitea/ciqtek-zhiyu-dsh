# Item #530 全项目系统性根治与架构优化验证报告（Gate 3 Verification Report · Round 8 终局收口）

> **关联文档**：
> - Gate 1+2 合稿方案：[item-530-project-wide-systemic-optimization-spec.md](item-530-project-wide-systemic-optimization-spec.md)
> - Gate 3 上线与回滚清单：[item-530-release-checklist.md](item-530-release-checklist.md)
>
> **验证环境**：macOS · 精确锁定 Node **`v24.14.1`**（兼验 DSH 内置 Node **`v24.22.3`** 4/4 平台 CLI 冒烟与上游含空格目录测试）· Vitest `v3.2.7` · ESLint `v9.39.5`（`--max-warnings 0`）  
> **验证日期**：`2026-12-22`  
> **双仓合流基线**：
> - `ciqtek-zhiyu-dsh`：基于主干 `6d985a3adea5`（分支 `zhupeng0812-pixel/item-530-systemic-opt`），完整合入 Item #540 Round 1–4（`f460f181` / `3227b4d0` / `68711551` / `f366a2ad` / `91d85ab1`），并在其上 100% 闭合 **GPT-6.3-Astra（`effort=ultra`）Round 1（`13 P0 + 12 P1 + 4 P2`）、Round 2（`A01–A09`/`B01–B13`/`C01–C02`）Round 3–7 残余项与 Round 8 最后 1 P1（`0 P0`：独立工具告警 `grace:tool-independent:*` 计时器分键、CLI 回包 `observedStopHash`/`stopFileFingerprint` 冲突拒 409 + `C02` 诚实边界）**及 **Track 1 `7d2bd4a53574` 1:1 契约对齐**（本轮 0 字节不动 `recruiting-skills` 与 `vendor/recruiting-skills/`）；
> - `recruiting-skills`：分支 `zhupeng0812-pixel/item-530-rs` @ 最终合流提交 **`7d2bd4a535748d5c4f7aee549140cc8ef35a6340`**（合入 Item #530 Round 2–3 + Item #540 Round 2–4 `6ede3426`），已通过离线 `scripts/bundle-recruiting-cli.mjs`（Node `v24.14.1`）刷新 `packages/dsh-plugin-recruiting/vendor/recruiting-skills/`（**`packages/liepin/` 62/62 与 `packages/51job/` 45/45 双向逐文件比对 `0 bytes` 差异**）。
>
> **Round 8 终局全量门禁总状态（100% 全绿）**：
> - `npm run build`（`dist/` `426` 文件 / `107` JS / `14,443,490 B`）：**`0 errors`**
> - `npm run lint`（`eslint . --max-warnings 0`）：**`0 errors, 0 warnings`**
> - `npx tsc --noEmit`（全仓含测试）：**`283` errors vs 基线 `6d985a3adea5` `286` errors（净增量 `-3`，`src/` 与 Round 3–8 新增测试均 `0 errors`，严格 `<= 0` 净增错）**
> - 全量 Vitest（`--no-file-parallelism`）：**`125/125` 文件 PASS · `865/865` 用例 PASS · `0 failed`**（含 Round 8 加固的 **`R7-P0-A07`/`R7-P1-A07` `2/2` PASS** [真随包 CLI 子进程 + `observedStopHash`/`stopFileFingerprint` 冲突拒 409 + `ZHILIAN_PLATFORM_PAUSED`→`CAPTCHA_REQUIRED` 分键 `3→1→0` 组合回归] + 含空格目录双 Node `v24.14.1`/`v24.22.3` R6+R7 `4/4` PASS、Round 6 **`R6-P0/P1-A07` `2/2` PASS**、Round 5 **`R5-P0-1..P2` `5/5` PASS**、Round 4 **`R4-A01..B11` `10/10` PASS**、Round 3 **`R3-A01..C02` `19/19` PASS**、Round 2 **`R2-01..20` `19/19` PASS**、`T-530-01..24` **`24/24` PASS**、`T-540-01..33` **`33/33` PASS**）
> - 独立 CLI 超时终止单测：`tests/cli-timeout-termination.test.ts` **`9/9` PASS**
> - 北森 Offer 独立技能单测：`skills/beisen-offer/scripts/tests/beisen-offer.test.mjs` **`7/7` PASS**
> - **裸跑 `npm run eval`（不包外层环境变量，实测 `eval/run-eval.mjs` 内置子进程隔离沙箱）**：**无空格仓库路径 `168/168`（100%）PASS**，**宿主机真实 4 平台 `$HOME/.local/state/*-operations/session.json` 前后 SHA-256 与 mtime 100% 零变动**；另验 `node eval/run-eval.mjs --json` 管道输出完整无截断（**`68,428 B > 65,536 B`**，合法 JSON `168/168`）；**C02 诚实边界**：含空格工作区路径（如 `Application Support`）下为 `167/168`，唯一失败项 `E-OFFER-11` 来自基线零触碰受保护文件 `skills/beisen-offer/scripts/beisen-offer.mjs:370-373`（本次严格 `0 bytes` 不动，留待独立授权修复）
> - 上游 `recruiting-skills@7d2bd4a53574`：Node `v24.14.1` `npm test` **`1560/1560`**（含 `T-530-RS-01..22` + `T-540-RS-01..19`）· `check` **`654` 文件** · `contract` **`33/33`** · `browser` **`13/13`** · `liepin-browser` **`2/2`** · DSH Node `v24.22.3` 含空格目录 **`49/49`**（`41/41` + `8/8`）· 4 平台 `--help` 冒烟（双 Node 版本）**4/4 PASS**
> - `/opt/homebrew/bin/bash scripts/security-audit.sh`（实测 Homebrew Bash **`GNU bash, version 5.3.15(1)-release (aarch64-apple-darwin25.4.0)`**）：**`ALL CHECKS PASSED (0 findings)`**
> - **21 项主仓 + 4 项上游零触碰红线路径**：严格 **`0 bytes`**；`@xs` **`59/59`** 且 `commission-isolation.ts` / `commission-runtime.ts` / `guard-policy.ts` 严格 **`0 bytes`**
> - **离线切换与回滚演练（针对本次全新 Round 8 终版 `dist/` + `vendor@7d2bd4a53574`，可控非 `/tmp` 暂存目录，演练毕清理）**：**`4/4` 场景 PASS**（中途失败自动回滚 **`98.4 ms`**，原子切换 **`138.3 ms`** / 验活 **`337.1 ms`**，重复切换 **`142.7 ms`**，静止后文件切回 **`96.8 ms`** / 回滚验活 **`28.8 ms`**）

---

## 1. GPT-6.3-Astra Round 1 全部 29 项审查发现逐条闭合矩阵（13 P0 + 12 P1 + 4 P2）

| 审查编号 | 严重度 | 归属仓库 | Round 2 双仓合流闭合要点（含 Track 1 `7d2bd4a5` 1:1 对齐） | 固化回归测试 / 实测证据 | 状态 |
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
| **P0-13** | P0 | 发布清单 | 整树签核 `dist/`（`426` 文件）及完整 `boss`（100）/`zhilian`（136）目录；补停接新任务→排空→优雅退出并二次确认（0 `kill -9`）→唯一时间戳备份含原缺失清单→原子切与失败自动反向恢复→8 项上线后验活；完成基于终版制品的 4 场景离线演练并分口径公开实测耗时，正式撤销未实测 `<15 秒无损` 承诺 | 清单 §1、§3.3–§3.4、§4 + Round 8 终版 4 场景离线实测（文件切回 `96.8 ms`） | **已闭合** |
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
| **P1-11** | P1 | 双仓 | 上游 `search-cursor.mjs` 分离历史 `highWaterPage` 与当前快照结束态并自愈损坏游标；插件通过捆绑 `vendor@7d2bd4a53574` 实测缩池 `30 → 3` 硬见底返回 `exhausted: true, hasMore: false, nextPage: null, highWaterPage: 30` | `R2-20` + `T-530-RS-01..03` + `T-530-RS-13..16` | **双仓闭合** |
| **P1-12** | P1 | 发布清单 | 清单 §3.2 补齐逐机真实手册加载源盘点与工作区 `AGENTS.md` 受控合并规范（严禁退回占位符、分别记录模板与生效文件 SHA-256） | 清单 §3.2 + 离线演练 `agentsPreserved: true` | **已闭合** |
| **P2-01** | P2 | 插件+手册 | 统一单岗 `job_prompt_get` 契约与未命中索引 `availableJobs`（补齐 `jobKey`/`version`/`calibrationStatus`）；清理 3 份非猎聘手册中残留 `freshCards` 过时描述（猎聘/51job 手册 0 字节不动） | `R2-18` + `item-254-tool-output-schema.test.ts` | **已闭合** |
| **P2-02** | P2 | 插件 | `generateOpaqueDeliveryId()` 随机不透明 ID 不嵌会话键；`unshownUidsSample` 仅存短 UID 弃长 `candidateRef`；`diagnostics.ts` 活跃告警标 `warn`（非 `pass`）并含 `authEpoch`/`riskEpoch` 与活跃投递/未展示统计 | `R2-09` + `R2-19` + `http-api.test.ts` | **已闭合** |
| **P2-03** | P2 | 上游 | 上游 `T-530-RS-04`/`10` 与 `T-540-RS-*` 改用 `--import <pathToFileURL>`，DSH 内置 Node `v24.22.3` 在含空格 `Application Support` 目录下 `31/31 PASS` | Track 1 报告 §2 | **已闭合** |
| **P2-04** | P2 | 本报告 | 由脚本从同一终版构建输出生成全部精确文件数、字节数（`cli-bundle-manifest.json` **`408 B`**）、整树目录摘要、逐一列名的 21 主仓 + 4 上游零触碰清单，并诚实拆分正文局部比对与完整模型输入（绝不外推生产总省比） | 本报告 §2–§5 | **已闭合** |
| **#540 R2+R3** | 合流 | 双仓 | 完整合入 Item #540 Round 2（`3227b4d0`/`aa1bbfad`）与 Round 3（`68711551`+`f366a2ad` / `975fcb94`）：按 `(accountId, credentialFingerprint)` 隔离 `lastVerifiedOnlineBy*` 防止 `IDENTITY_UNVERIFIED`/`MISMATCH` 拆次、损坏诊断保留原件并写 `diagnosticsUnavailable`/`diagnosticsError`+`eventId:null`、活 PID 锁不抢+跨机 60s 阈值、`acknowledgedEventIds` 24h 剪枝<=500 与 `observedAt` 优先、公共 401 不掩盖绑定 `100715`、`clear-hold` 重建防穿透与 `post-clear-cooldown` 持久化、51job 延迟源与无文件防误标、`kicks401:{}` 校验及全量 TS 净增错 `<= 0` | **`T-540-01..27` `27/27` PASS**（含 `T-540-08`、`T-540-17`、`T-540-27` 真实双仓跨进程 E2E）+ `T-540-RS-01..15` | **双仓闭合** |


---

## 1.2 GPT-6.3-Astra（`effort=ultra`）Round 2 审查全部 24 项（A01–A09 / B01–B13 / C01–C02）+ Item #540 Round 4 闭合矩阵

| 审查编号 | 严重度 | 归属 | Round 3 根治闭合要点（与 Track 1 `7d2bd4a53574` + Item #540 R4 `91d85ab1` 1:1 对齐） | 固化回归测试 | 状态 |
| :---: | :---: | :---: | :--- | :--- | :---: |
| **A01** | P0 | 双仓 | 智联历史过期恢复严认受控探针成功 + 账号身份匹配 + 同一停机凭证；归档与上游共用 `platform-stop.lock` 互斥锁，锁内复核 `rawSha256` 严禁无条件 `unlink`；读失败（`EIO`）抛错不降 `null`；对接 `--expected-stop-hash` / `archiveVerifiedPlatformStop` | `R3-A01` + `T-530-RS-17..18` | **双仓闭合** |
| **A02** | P0 | 双仓 | `specialist-blocker-watcher.ts` 按槽保存 `(eventId, category, stopHash, fileVersion)`，同路径 `401→100715` 原位升级立即撤销旧 `auth` 计时器并登记新 `risk` 计时器；迟到 `session_stop` 恢复保活 `risk`；兼容风险型 401（`stopCategory=risk_or_blocked` / `isChallenge=true`） | `R3-A02` + `T-540-28..33` | **双仓闭合** |
| **A03** | P0 | 插件 | 冷缓存请求甲、回包明确属于乙时在 `node-cli-runner.ts` 与 `tools.ts` 双层强阻断 `BOSS_RESUME_IDENTITY_MISMATCH`（含顶层 `input.uid` 核验），0 缓存、0 归档、0 `resume_read` | `R3-A03` | **已闭合** |
| **A04** | P0 | 插件 | 全链路按已解析槽位隔离岗位上下文（`slot-2` 省略 `jobId` 不受 `default` 污染）；`autoMarkRead` 仅采信合理聊天数字 UID（1–15 位，拒 32 位合成号，冲突即跳过） | `R3-A04` + `auto-mark-read` | **已闭合** |
| **A05** | P0 | 双仓 | 导出发起前持久化意图，消费上游 `EXPORT_CREATE_OUTCOME_UNKNOWN`（exit 4）保留配额与待对账态（连呼 3 次+重启仅 1 次创建）；首次创建与 `--task-id` 续取共用在途锁与后台归档管线；真正启动时才置 `dispatched=true`，取消意图带 `expectedRequestId` 护栏 | `R3-A05` + `T-530-RS-19..20` | **双仓闭合** |
| **A06** | P0 | 插件 | 首次取回保存不可变有序候选项快照 + 不透明 `batchToken`，中途真实归档 147 人每窗 16 人仍稳定收齐 **147/147**（1 次平台调用）；缓存未命中/令牌不匹配返回 `LOCAL_BATCH_CACHE_EXPIRED`（0 平台请求）；分页积压按 `pageId` 独立维护并按 `windowOffset` 去重 | `R3-A06` | **已闭合** |
| **A07** | P0 | 插件 | `clear-stop` 跨进程按槽互斥锁（`post-clear-op.lock`）保护状态迁移，读取并保留 `Math.max(existingUntilMs, localUntilMs, cliUntilMs)`，重复调用/双实例不缩减有效冷静期；工作区/CLI 解除失败（含 `EIO` / `NEW_RISK_STOP_DETECTED` / `CLEAR_ALREADY_IN_PROGRESS`）严格透传非 200 错误 | `R3-A07` + `T-540-29` | **已闭合** |
| **A08** | P0 | 插件 | 同步前、探针回读、验活后复查与归档全程传同一 `stopScope`，A/B 双向互不串入 `100715` | `R3-A08` | **已闭合** |
| **A09** | P0 | 插件 | 同步入口登记单调 `syncEpoch`（仅无停机后台自动同步复用并发探活，其余按代次隔离），异步提交前逐一复核代次与会话快照，迟到旧验活（成功/失败）绝不覆盖已确认新账号 | `R3-A09` + `channel-coordinator` | **已闭合** |
| **B01** | P1 | 插件 | 智联明确 `hasMore=false` 终态优先于陈旧 `totalCount`（第 3 次 `resume` 0 CLI 调用）；中英文排序别名（`综合`/`comprehensive`/`COMPLEX`、`匹配`/`match`/`RELEVANCE`）在 `sortMode` 与 `streamKey` 同步规范化 | `R3-B01` | **已闭合** |
| **B02** | P1 | 插件 | `RoundProgressTracker` 已结算索引按 `(sessionKey, deliveryId)` 隔离，先拒旧终态再结算，`sessionDeliveries` 上界 `<=200` + 失联 TTL 裁剪 | `R3-B02` | **已闭合** |
| **B03** | P1 | 双仓 | `inspectSingleResumePayloadValidity` 直接支持 `geekWorkExpList[].workContent` 等全部字段，与上游 `operations.mjs#evaluateBossResumePayload` 1:1 一致 | `R3-B03` + `T-530-RS-21` | **双仓闭合** |
| **B04** | P1 | 清单 | 清单严格对齐 `cli-runtime-manager.ts` 枚举 `env/user_updated/custom/bundled/fallback`，明确本地只读 `realpath` 与 `cli-bundle-manifest.json` 原始文件字节 SHA-256 | 清单 §3.2 / §3.4 | **已闭合** |
| **B05** | P1 | 双仓 | 插件 `boss-pending-resume-accept.ts` 与捆绑 `chat-events.mjs` 全部 8 组三态向量（含 `history_incomplete` / `missing_offer_uid` / `hasVisibleResumeOfferClue`）100% 同结果 | `R3-B05` | **双仓闭合** |
| **B06** | P1 | 插件 | `channelInbox`（BOSS + 智联）仅分页截断转 `PARTIAL_OK`，`READ_INCOMPLETE` 恒保 `ok:false`、`complete:false`、`negativeSelfHealAllowed:false` 且绝不写完整基线 | `R3-B06` | **已闭合** |
| **B07** | P1 | 插件 | `jobPrompt` 缓存键组合投递+压缩代次+槽位+会话最后可见岗，压缩代次推进或 `default→slot-2→default` 均刷新全文，销毁时清理 | `R3-B07` | **已闭合** |
| **B08** | P1 | 插件 | `RoundHygieneSupervisor` 仅认匹配当前 `topicId` 的可信完成事件切题，裸 `scheduledAt`/`deliveredAt` 或 `failed` 态绝不误切 | `R3-B08` | **已闭合** |
| **B09** | P1 | 前端 | 侧栏（`bots-panel-bridge.ts`）与渠道面板（`channel-auto-sync.ts`）共用已退役 `serverInstanceId` 拒绝集合+全量序号+删槽墓碑，`old→new→old` 稳守 `new`，增量事件不可单方面切代 | `R3-B09` | **已闭合** |
| **B10** | P1 | 双仓 | `boss-coexistence-receipt.ts` 原子 `fs.link` 不覆写落位保护并发 `live_slot_verified`，且与 `bridge.mjs` 1:1 拒绝带首尾空格的 `verificationKind`/`userId`/`requestId`/`verifiedAt` | `R3-B10` + `T-530-RS-22` | **双仓闭合** |
| **B11** | P1 | 插件 | 不动猎聘/51job 旧手册，旧语法 `status="blocked"/"question"` 省略 `to` 返 `NON_TICKET_BLOCKER_REQUIRES_EXPLICIT_ZP_TARGET`（不误判普通简报）且绝不回显原消息片段 | `R3-B11` | **已闭合** |
| **B12** | P1 | 清单 | 清单 §3.2 显式分开盘点 `recruitingWorkdir` / `hrWorkspace` / 插件包 / Bot 自有技能正文 4 类目录，严禁用模板哈希冒充已生效证据 | 清单 §3.2 / §3.4 | **已闭合** |
| **B13** | P1 | 双仓 | 读写双侧强制钳位 `collisionAcknowledgedAt <= nowIso`，存量 `+2m` 后 `+1s/+2s/+3s` 3 次 401 在主机与捆绑 `account-state.mjs` 均严格计 `1→2→3` | `R3-B13` | **双仓闭合** |
| **C01** | P2 | 插件 | `toOpaquePersistedDeliveryId` 对调用方原始 `deliveryId` 做 SHA-256 哈希去 PII；`diagnostics.ts` 输出主动作与附属标已读/导出分类计数 | `R3-C01` | **已闭合** |
| **C02** | P2 | 插件+文档 | `eval/item-340-eval-suite.ts` 与 `eval/item-342-eval-suite.ts` 改 `fileURLToPath`（零触碰 `skills/beisen-offer`）；`eval/run-eval.mjs` `--json` stdout flush 后再退出（实测 `68,424 B` 完整）；修正验证报告 `P2-01→R2-18` 与 `effort=ultra` | `R3-C02` + `--json` 管道实测 | **已闭合** |
| **#540 R4** | 合流 | 双仓 | 合入 Item #540 Round 4（主仓 `91d85ab1` + 上游 `6ede3426`）：`--account-id`/`--disallow-risk-upgrade`、`NEW_RISK_STOP_DETECTED`、`legacyUnverifiedCount`、风险型 401 分类、51job 坏/删文件、真实打包 CLI 解除 E2E | `T-540-01..33` **`33/33`**（双 Node） | **双仓闭合** |


---

## 1.3 GPT-6.3-Astra（`effort=ultra`）Round 3 残余 10 项（5 P0 + 5 P1）Round 4 外科收口矩阵

> **收口范围**：上游 `recruiting-skills@7d2bd4a53574` 与 `vendor/recruiting-skills/` 已在 Round 3 100% 通过零差异，本轮严格 **`0 bytes` 不触碰上游与 `vendor/`**，仅对 `ciqtek-zhiyu-dsh` 内 7 个核心文件完成 10 项外科根治，并固化独立反例回归 `tests/item-530-round4-regressions.test.ts`（**`10/10` PASS**）。

| 审查编号 | 严重度 | 改动文件 | Round 4 外科收口要点 | 固化反例回归 | 状态 |
| :---: | :---: | :--- | :--- | :--- | :---: |
| **A01** | **P0** | `channel-coordinator.ts` | 先创建并 `lstat` 校验归档目录再将 `platform-stop.json` 改名为 `.claiming`；认领后全部失败出口统一安全非覆写回退；启动与日常停机检查将遗留 `.claiming` 视为有效阻断项接管；原停机带 `accountId` 时受控回包身份缺失（`RECOVERY_ACCOUNT_IDENTITY_MISSING`）与不匹配一律拒绝归档恢复 | `R4-A01`（目录父路径为文件 `ENOTDIR` / 遗留 `.claiming` / 回包无身份 3 反例） | **已闭合** |
| **A06** | **P0** | `tools.ts` · `dsh-plugin.ts` · `compact-card-projector.ts` · `round-progress-tracker.ts` | 解析明确 `(accountId, sessionKey)` 后最优先处理 `localOffset`（绝不触发收件箱/BOSS 额度/平台请求）；批次缓存改按 `batchToken` 索引的有界 Map（`80` 槽），在模型投影/紧凑渲染/工具 Schema 完整透出并接收 `batchToken`，多批并存禁省 `batchToken`（`LOCAL_BATCH_TOKEN_REQUIRED`）；按已交付序号集合核算未展示数，拒越界偏移（`LOCAL_BATCH_OFFSET_OUT_OF_RANGE`）绝不清零剩余 `131` 人 | `R4-A06`（同岗连取两页各 147 人按第 1 页 `batchToken` 收齐 147/147 + 省令牌报错 + `localOffset=500` 保 131 + BOSS 冷缓存 0 quota/0 search + DSH 投影/渲染/Schema 验证） | **已闭合** |
| **A07** | **P0** | `channel-coordinator.ts` · `http-api.ts` | 无论初始停机为 `401` 还是已为硬风控停机 `100715`，解除提交前一律无条件复检同槽全部停机来源；期间出现新停机或文件版本变化即返回 `NEW_RISK_STOP_DETECTED`（HTTP 409），保持 `intervention_required` 且绝不清除 watcher 告警 | `R4-A07`（初始 `401` 与初始 `100715` 两种前提并发写新 `100715` 均返 409 并保告警） | **已闭合** |
| **A09** | **P0** | `channel-coordinator.ts` | 将规范化 Cookie 会话快照指纹 `snapshotFingerprint` 纳入前台与后台共同的 `runCoalescedWhoamiProbe` 合并键（绝不在后台将代次归 0 忽略快照差异）；不同快照并发后台同步必须分别串行验活，同快照仍合并只验活 1 次；同步提交前双校验代次与快照指纹 | `R4-A09`（两份不同快照后台并发触发 2 次验活且稳守账号 B + 同快照并发合并为 1 次） | **已闭合** |
| **B01** | **P0** | `node-cli-runner.ts` · `tools.ts` | 抽出唯一共享 `normalizeZhilianSearchSort` 供请求参数、游标键、批次缓存、轮次跟踪与互补计划五处共用；通道 1 严格输出 `'RELEVANCE'`（匹配优先/推荐优先），通道 2 严格输出 `'COMPLEX'`（综合/综合排序/comprehensive），绝不对外发送 `'综合'` 或 `'comprehensive'` | `R4-B01`（将 runner 实产入参直喂捆绑 `vendor/.../zhilian/scripts/api.mjs#planRequest` 0 `SyntaxError` + 双路连续末页验证 1 路不早结、2 路准确结轮） | **已闭合** |
| **A02** | **P1** | `specialist-blocker-watcher.ts` | 同类 `401` 宽限期内原位替换为新 `eventId`/`stopHash` 时取消旧 `auth` 计时器并立即重建绑定新摘要的新 `auth` 计时器，杜绝旧回调因摘要不匹配丢弃导致活动告警归 0 | `R4-A02`（宽限期内原位换新 `401` 后等待结束 `listActiveAlerts().length === 1`） | **已闭合** |
| **A05** | **P1** | `node-cli-runner.ts` · `tools.ts` | `onDispatched()` 下沉至 `node-cli-runner.ts` 取得每槽 FIFO 互斥锁、即将启动 `this.executor` 那一刻；取得队列锁首行及启动前双检 `signal.aborted` 直接返 `CLI_ABORTED`；`persistExportIntent` 失败显式抛 `EXPORT_INTENT_PERSIST_FAILED` 不吞错 | `R4-A05`（真实占满 `zhilian:default` FIFO 队列 + 30ms 软超时：超时 0 次、释锁后仍严格 0 次 + 落盘失败显式报错） | **已闭合** |
| **B07** | **P1** | `dsh-plugin.ts` | 订阅宿主 `session/compact`、`context/compact`、`topic/new`、`session/reset` 与 `session/event` 压缩/重置信号推进代次并清缓存；同步加单投递内有界省略上限（`DEFAULT_MAX_JOB_PROMPT_OMISSIONS_PER_DELIVERY = 12`）作为静默压缩兜底 | `R4-B07`（真实注册监听器触发 `session/compact` 与 `session/event` 压缩即刷全文 + 第 13 次连续调用自动刷全文） | **已闭合** |
| **B08** | **P1** | `round-hygiene-supervisor.ts` · `dsh-plugin.ts` | 宿主 `turn/start` 捕获并锁定原始 `topicId`（同步修复 `isScheduledTurnSource` 匹配 `source:schedule`/`scheduleId:*`），`turn/end` 严禁重读已切换的 `topics.json`；计划 `lastDelivery` 与运行时完成记录共用同一严格校验：当前话题存在 `topicId` 时缺失或不相等一律 0 次 `topic/new` | `R4-B08`（省略 `topicId` 与旧 `topicId` 均 0 次切题 + 真实宿主 `turn/start→turn/end` 即使中途换题仍精准透传原 `topicId`） | **已闭合** |
| **B11** | **P1** | `dsh-plugin.ts` | 删除旧角色（`liepin`/`job51`）非工单场景传 `to` 同时传 `status` 时无条件 `allowed=true` 的特例；保留工单协议、省略 `to` 卡点引导与零原文回显，统一引导非工单真实卡点采用 `to: "zp"` 且省略 `status` | `R4-B11`（`liepin` & `job51` 各 3 种非工单参数组合 + 工单放行全覆盖） | **已闭合** |


---

## 1.4 GPT-6.3-Astra（`effort=ultra`）Round 4 残余 5 项（2 P0 + 2 P1 + 1 P2）Round 5 终局收口矩阵

> **收口范围**：GPT-6.3-Astra Round 4 已关闭 10 项中的 6 项（`A01`/`B01`/`A02`/`A05`/`B07`/`B11` 全部 CLOSED），上游 `recruiting-skills@7d2bd4a53574` 与 `vendor/recruiting-skills/` 保持 **`0 bytes` 锁定不动**；本轮仅在 `ciqtek-zhiyu-dsh` 内精确闭环最后 5 点，并新增回归 `tests/item-530-round5-regressions.test.ts`（**`5/5` PASS**，含空格目录双 Node `v24.14.1` / `v24.22.3` `15/15` PASS）。

| 审查编号 | 严重度 | 改动文件 | Round 5 终局收口要点 | 固化反例回归 | 状态 |
| :---: | :---: | :--- | :--- | :--- | :---: |
| **P0-1 · A07** | **P0** | `channel-coordinator.ts` · `specialist-blocker-watcher.ts` · `http-api.ts` | Round 5 闭合冷静期落盘后复检与版本化消警；Round 5 复审发现「解除中标记写盘前升级」与「双实例同类替换宽限期消警」两处邻接时序，已于 **Round 6 (§1.5)** 彻底闭环 | `R5-P0-1` + `R6-P0-A07` + `R6-P1-A07` | **Round 6 闭环** |
| **P0-2 · A09** | **P0** | `channel-coordinator.ts` · `liepin-cookie-bridge.ts` | 同步入口同步登记单调 `syncEpoch` 与 `snap:` 快照指纹，并将 `(accountSlotId, syncEpoch, isCurrentEpoch)` 透传至 `performOneWayBrowserSync` 与底层原子写盘；在浏览器源读取返回后、`fs.mkdir` 前后、取得文件锁后及最终 `rename(tmp, target)` 提交前逐点复验代次，过期即丢弃临时文件并中止写盘 | `R5-P0-2`（分别在 `registerBrowserSource` 读取、写盘前 `fs.mkdir`/取锁前、`whoami` 3 处暂停旧同步甲、放行新同步乙后再恢复甲 → 内存与磁盘 `session.json` 均严格归属乙且 0 残留临时/锁文件） | **已闭合** |
| **P1-1 · A06** | **P1** | `tools.ts` · `round-progress-tracker.ts` | 仅真正新平台网络响应可更新 `observedStreams` 末页 `hardExhausted` 标志；本地 `batchToken`/`localOffset` 续评与窗口重放只更新 `deliveredIndices`/`unshownCount`，绝不用旧批 `hardExhausted=false` 覆写已结束流态 | `R5-P1-1`（同流 2 页各 147 人分别测「先清第 2 页再清第 1 页」「先清第 1 页再清第 2 页」及完成后重放 → 均稳定为 `visibleCards=294`、`unshown=0`、`observedStreams=1`、`allStreamsExhausted=true`） | **已闭合** |
| **P1-2 · B08** | **P1** | `dsh-plugin.ts` · `round-hygiene-supervisor.ts` | `turn/end` 彻底反转优先级，以 `turn/start` 按 `(turnKey, deliveryId)` 锁定的 `startedTopicId` 为唯一真源；若结束事件或可变会话对象携带与 `startedTopicId` 不同的 `topicId` 立即判话题漂移冲突跳过记录；移除 `round-hygiene-supervisor.ts` 中当前话题缺 `topicId` 仍放行切题的宽松分支 | `R5-P1-2`（结束事件携新 `topicId`、会话对象单独携新 `topicId`、以及当前话题与完成记录同时缺 `topicId` 3 组均严格 `0` 次 `topic/new`） | **已闭合** |
| **P2** | **P2** | `tests/item-530-round4-regressions.test.ts` · `tests/item-530-round5-regressions.test.ts` | 将 `new URL(import.meta.url).pathname` 替换为 `fileURLToPath(import.meta.url)`，实测在含空格路径（`Application Support/.../spaced path verify r5`）下 Node `v24.14.1` 与 DSH Node `v24.22.3` 双双 `15/15 PASS` | `R5-P2` + 真实含空格目录双 Node 实测 | **已闭合** |


---

## 1.5 GPT-6.3-Astra（`effort=ultra`）Round 5 残余 2 点（仅 A07：1 P0 + 1 P1）Round 6 终局闭环矩阵

> **收口范围**：GPT-6.3-Astra Round 5 已关闭 `A09`/`A06`/`B08`/`P2` 全部 4 项（0 剩余 P2），上游 `recruiting-skills@7d2bd4a53574` 与 `vendor/recruiting-skills/` 保持 **`0 bytes` 锁定不动**；本轮仅对 `A07` 最后 2 个精准点完成外科闭环，并固化 `tests/item-530-round6-a07-regressions.test.ts`（**`2/2` PASS**，含空格目录双 Node `v24.14.1` / `v24.22.3` `17/17` PASS）。

| 审查编号 | 严重度 | 改动文件 | Round 6 外科闭环要点 | 固化反例回归 | 状态 |
| :---: | :---: | :--- | :--- | :--- | :---: |
| **P0 · A07** | **P0** | `channel-coordinator.ts` | 在 `persistPostClearClearingMarkerToDisk` **之前**按槽位与路径冻结预检快照 `expectedStopsByPath: Map<normPath, {rawSha256, fingerprint}>`；`archivePlatformStopFile` 持 `platform-stop.lock` 后、认领前强制对比冻结摘要，新增停机路径或任何已预检路径 `stopHash`/指纹变化均保留原件不认领不归档并返回 `newStopDetected: true, newRiskStopDetected: true` → 整体返 **HTTP 409 `NEW_RISK_STOP_DETECTED`** 且维持 `intervention_required`；仅将「匹配预检快照且已成功归档」的事件加入消警集合，CLI 归档出预检之外新事件亦 fail-closed 拒清 | `R6-P0-A07`（覆盖 `persistPostClearClearingMarkerToDisk` [无客户端/有离线客户端] 与 `persistPostClearCooldownToDisk` 两写盘点，均调用随包真实 `writeOrEscalatePlatformStop` 升级/注入 `100715` → 全返 409、新文件保留、告警仍为 1） | **Round 7 补齐真 CLI** |
| **P1 · A07** | **P1** | `specialist-blocker-watcher.ts` | `scanPlatformFilesOnce` 检测到同路径同类替换（`sameCategoryReplaced`）时，将已被替代的旧文件告警版本链（`supersededEventIds` / `supersededStopHashes`）关联记录至新观察态、宽限计时器与告警元数据；`markPlatformRecovered` 按版本解除新事件乙时仅结清乙及其关联已知旧链（甲）并按清除类别收敛，严格保留其他槽位、独立工具告警（`:quota`/`:lock`/`:auth`）与后到事件 | `R6-P1-A07`（双实例共享槽位 200ms 宽限期：甲生效 → 实例 2 归档甲 → 下次扫描前写乙 → 扫描确认 1 告警+1 计时器 → 宽限期内 HTTP 解除乙 → 过窗重扫两次严格 `0` 告警 `0` 计时器；另验 `slot-2` 与独立工具告警全保留） | **Round 7 补齐独立工具代次** |


---

## 1.6 GPT-6.3-Astra（`effort=ultra`）Round 6 扩展实测 2 处边界（仅 A07：1 P0 + 1 P1）Round 7 终局闭环矩阵

> **收口范围**：GPT-6.3-Astra Round 6 确认原两条 A07 反例全绿、产物与红线全绿，仅在扩展真实随包 CLI 子进程与同槽独立工具事件时检出 2 处边界；本轮严格 **`0 bytes` 不触碰上游与 `vendor/`**，在纯主仓内精准闭环并固化 `tests/item-530-round7-a07-regressions.test.ts`（**`2/2` PASS**，含空格目录双 Node `v24.14.1` / `v24.22.3` `19/19` PASS）。

| 审查编号 | 严重度 | 改动文件 | Round 7 终局闭环要点 | 固化反例回归 | 状态 |
| :---: | :---: | :--- | :--- | :--- | :---: |
| **P0 · A07** | **P0** | `channel-coordinator.ts` | 宿主完成预检原件归档后，无论初始停机为 `401` 还是 `100715` 硬风险，后续调用智联 `workspaceClearHold` **恒传 `disallowRiskUpgrade: true`**（杜绝二次 CLI 清理认领并删除后到新风险乙）；CLI 回包校验按路径核对真实随包字段 **`observedStopHash`** 并兼容 **`stopFileFingerprint`**（去 `sha256:` 前缀比对），任何路径/版本无法证明属于预检的归档项一律 fail-closed 返 **HTTP 409 `NEW_RISK_STOP_DETECTED`** | `R7-P0-A07`（真实 `NodeCliRunner` + 随包智联 CLI 子进程：初始 `100715` 甲归档后写入乙 → 实传 `--disallow-risk-upgrade`，返 409、乙留盘、重扫 1 警；无乙对照返 200、0 警；另验 `observedStopHash`/`stopFileFingerprint` 冲突返 409） | **已闭合** |
| **P1 · A07** | **P1** | `specialist-blocker-watcher.ts` | `observeToolOrCliBlocker` 为待触发工具计时器标记 `source: 'tool_or_cli'`、`isIndependentToolBlocker` 及独立代次桶 `epochCategory: 'tool:' + codeGroup`（与停机文件 `auth`/`risk` 代次彻底解耦，计时器到期与 `escalateAlert` 均按各自独立代次校验）；`markPlatformRecovered` 与 `scanPlatformFilesOnce` 解除/清理停机文件链（甲→乙）时绝不取消宽限期内的独立 `CAPTCHA_REQUIRED` 工具计时器或压掉其到期回调 | `R7-P1-A07`（双实例甲→乙时序下，分别在「HTTP 解除乙返回前（宽限期内）」与「HTTP 解除乙返回后」报入独立 `CAPTCHA_REQUIRED` → 过窗重扫两次在两种顺序下均结清甲→乙并严格留存 `1` 条 `CAPTCHA_REQUIRED` 活动告警） | **Round 8 补齐独立工具分键** |


---

## 1.7 GPT-6.3-Astra（`effort=ultra`）Round 7 最后 1 P1（0 P0）与非阻塞加固 Round 8 终局闭环矩阵

> **收口范围**：GPT-6.3-Astra Round 7 确认 **全部 P0 均已 CLOSED（0 P0）**、产物与红线全绿，仅余最后 **1 个 P1**（同槽先报 `ZHILIAN_PLATFORM_PAUSED` 再报独立 `CAPTCHA_REQUIRED` 共享 `grace:tool:*` 键导致去重吞警）及 1 处非阻塞 2 行哈希一致性加固；本轮严格 **`0 bytes` 不触碰上游与 `vendor/`**，在纯主仓内精准闭环并在 `tests/item-530-round7-a07-regressions.test.ts` 固化完整组合回归（**`2/2` PASS**，含空格目录双 Node `v24.14.1` / `v24.22.3` R6+R7 `4/4` PASS）。

| 审查编号 | 严重度 | 改动文件 | Round 8 终局闭环要点 | 固化反例回归 | 状态 |
| :---: | :---: | :--- | :--- | :--- | :---: |
| **P1 · A07（最后 1 P1）** | **P1** | `specialist-blocker-watcher.ts` | 将独立工具告警（`isIndependentToolBlocker === true`，如 `CAPTCHA_REQUIRED`）宽限计时器键拆分为 `grace:tool-independent:${slotKey}:${codeGroup}`，文件派生暂停提示（如 `ZHILIAN_PLATFORM_PAUSED`）保留 `grace:tool:${slotKey}:${codeGroup}`，同来源内部继续去重；文件解除仅取消文件链及其关联的 `grace:tool:*` 键；`scope='lock_only'`、`scope='all'`、`resolveDisabledPlatformAlerts` 与 `dispose()` 完整覆盖两类键 | `R7-P1-A07`（双实例甲→乙时序下，扫描到乙后先报 `ZHILIAN_PLATFORM_PAUSED`、再在「HTTP 解除前」及「冷静期落盘后返回前」报独立 `CAPTCHA_REQUIRED` → 断言计时器计数严格 `3 → 1 → 0`，过窗重扫两次留存严格 `1` 条告警且 `errorCode === 'CAPTCHA_REQUIRED'`） | **已闭合** |
| **非阻塞加固** | 洁癖加固 | `channel-coordinator.ts` | 校验 CLI 回包 `archived[]` 时，若 `observedStopHash` 与 `stopFileFingerprint`（去 `sha256:` 前缀）同时非空且互相冲突，亦按 `409 NEW_RISK_STOP_DETECTED` 拒绝成功 | `R7-P0-A07`（新增同条归档记录 `observedStopHash` 与 `stopFileFingerprint` 不一致用例，断言 HTTP 409 `NEW_RISK_STOP_DETECTED`） | **已闭合** |

---

## 2. Round 8 终局全量双仓门禁实测矩阵（精确 Node `v24.14.1` + DSH Node `v24.22.3`）

| 序号 | 门禁项 | 执行命令 / 环境 | 实测结果 | 状态 |
| :---: | :--- | :--- | :--- | :---: |
| 1 | 离线打包 `vendor/recruiting-skills` | Node `v24.14.1` 运行 `bundle-recruiting-cli.mjs --source <item-530-rs @ 7d2bd4a53574>` | `cli-bundle-manifest.json`（**`408 B`**, `commitSha: 7d2bd4a53574`）；**4/4 平台 `--help` 冒烟在 Node `v24.14.1` 与 DSH Node `v24.22.3` 均 PASS**；确认 `--probe-session-stop`、`--task-id`、`--expected-stop-hash`、`--account-id`、`--disallow-risk-upgrade` 均就绪 | **PASS** |
| 2 | `vendor` 猎聘/51job 双向逐文件零差异校验 | 相对主仓基线 `vendor/recruiting-skills/packages/{liepin,51job}` 逐文件比对路径/类型/字节/SHA-256/权限位 | **`liepin: base=62 new=62 diffs=0`**；**`51job: base=45 new=45 diffs=0`**；`recruiting-core`/`auth`/`zhiyu` 均 `0` 变化；仅 `boss`（`6` 文件）与 `zhilian`（`10` 文件）+ `manifest` 更新 | **PASS** |
| 3 | TypeScript 构建 + Client 打包 | `cd packages/dsh-plugin-recruiting && npm run build` | **`0 errors`**；产出完整 `dist/` 整树 **`426` 文件 / `107` JS / `14,443,490 B`**（整树摘要见 §5.1） | **PASS** |
| 4 | ESLint 严格零警告 + `tsc --noEmit` 基线守恒 | `npm run lint` & `npx tsc --noEmit` | `eslint . --max-warnings 0`：**`0 errors, 0 warnings`**；`tsc --noEmit`：**`283` vs 基线 `6d985a3adea5` `286`（净增量 `-3`，`src/` 与新增测试 `0 errors`）** | **PASS** |
| 5 | **全量 Vitest 单元测试** | `cd packages/dsh-plugin-recruiting && npm test -- --no-file-parallelism` | **`125/125` 文件 PASS · `865/865` 用例 PASS · `0 failed`**（含 `T-530-01..24` `24/24`、`R2-01..20` `19/19`、`R3-A01..C02` `19/19`、`R4-A01..B11` `10/10`、`R5-P0-1..P2` `5/5`、`R6-P0/P1-A07` `2/2`、`R7-P0/P1-A07` `2/2` [含 Round 8 分键与哈希一致性加固]、含空格目录双 Node R6+R7 `4/4`、`T-540-01..33` `33/33`） | **PASS** |
| 6 | 独立 CLI 超时终止单测 | `cd packages/dsh-plugin-recruiting && npx vitest run tests/cli-timeout-termination.test.ts` | **`1/1` 文件、`9/9` 用例 PASS** | **PASS** |
| 7 | 北森 Offer 独立技能单测 | `node --test skills/beisen-offer/scripts/tests/beisen-offer.test.mjs` | **`7/7` PASS** | **PASS** |
| 8 | **裸跑 Golden Eval（内置子进程沙箱 + `--json` 管道）** | `cd packages/dsh-plugin-recruiting && npm run eval` & `node eval/run-eval.mjs --json` | **无空格路径 `168/168`（100%）PASS**（Schema 合法率 `100%` · 原文溯源 `100%` · 越权拦截 `100%/100%/100%`）；`--json` 管道输出 **`68,428 B`（`>65,536 B` 零截断合法 JSON）**；**C02 边界**：含空格路径下为 `167/168`（唯一失败 `E-OFFER-11` 来自受保护零触碰基线 `skills/beisen-offer/scripts/beisen-offer.mjs:370-373`） | **PASS** |
| 9 | **宿主机 4 平台 `session.json` 零变动哨兵** | 裸跑 `npm run eval` 前后只读比对 `$HOME/.local/state/{boss,zhilian,liepin,51job}-operations/session.json` 的 `bytes` / `mtimeMs` / `SHA-256`（不读凭据正文） | `boss`: `261 B` / `mtime=1797865439418` / SHA 逐字节一致；`zhilian`: `2857 B` / `mtime=1797864538759` / SHA 逐字节一致；`liepin`/`51job`: 均保持不存在（**`HOST_SESSIONS_ZERO_MUTATION=PASS`**） | **PASS** |
| 10 | 外层假 `HOME` 4 平台哨兵回归 | `tests/item-530-round2-regressions.test.ts` (`R2-11`) | 依次执行 `E-510-04`、并发双跑、注入恶意重定向环境变量及 `SIGINT` 异常中断，4 平台哨兵文件 SHA-256 与 mtime **100% 零变动** | **PASS** |
| 11 | 上游 `recruiting-skills@7d2bd4a53574` 门禁 | Track 1 报告实测（Node `v24.14.1` + DSH Node `v24.22.3`） | `npm test` **`1560/1560`** · `check` `654` 文件 · `contract` `33/33` · `browser` `13/13` · `liepin-browser` `2/2` · 含空格目录 DSH Node `49/49` | **PASS** |
| 12 | 仓库安全审计 | `/opt/homebrew/bin/bash scripts/security-audit.sh`（Bash `5.3.15(1)-release`） | **`ALL CHECKS PASSED (0 findings)`** | **PASS** |
| 13 | 工具总数与 `@xs` 隔离守恒 | `E-530-08` + `R2-13` + `E-519-06` + `E-510-06` | 原生顶层工具严格 **`59/59`**；`@xs tools.deny` 严格 **`59/59`**；`commission-isolation.ts` / `commission-runtime.ts` / `guard-policy.ts` 严格 **`0 bytes`** | **PASS** |
| 14 | 21 项主仓零触碰路径硬断言 | `git diff --stat 6d985a3adea5..HEAD -- <21 paths>` | 输出严格为空（**`0 bytes`**，逐一明细见 §4） | **PASS** |
| 15 | Round 8 终版制品离线切换与回滚演练 | 针对本次全新终版 `dist/` + `vendor@7d2bd4a53574` 重跑 4 场景离线演练（非 `/tmp` 隔离暂存目录，毕即清理） | **`4/4` PASS**：中途失败自动回滚 **`98.4 ms`**、干净切换 **`138.3 ms`**（验活 `337.1 ms`）、重复切换 **`142.7 ms`**、静止后文件切回 **`96.8 ms`**（回滚验活 `28.8 ms`） | **PASS** |

---

## 3. §4.4 离线载荷瘦身逐字节实测数据与口径边界（P2-04 诚实拆分）

> **口径透明说明（P2-04）**：下表实测数据来自确定性离线回放工具（`E-530-07` / `E-530-08`），衡量的是 **特定冗余载荷正文 / 本地序列化工具声明 JSON 自身的字节差**，**不等于完整模型上下文输入（含系统提示、历史对话、169 帧短 `{ unchanged: true }` 引用包装与外部工具调用）或线上生产总 Token 节省比例**；真实生产全天 Token 与单轮峰值压降仅在金丝雀上线后按相同工作量、观察周期与实际启用率同口径实测，严禁由离线局部正文比例外推生产总省比。

| 评测维度 | 精确测量口径 | 离线回放基线（UTF-8 字节） | Item #530 优化后实测（UTF-8 字节） | 确定性局部字节差 | 状态 |
| :--- | :--- | ---: | ---: | ---: | :---: |
| **172 页 BOSS `recommend` 岗位提示词去重与同会话缓存** | 仅计 3 岗首帧及 B07 静默压缩兜底刷新帧（每连续省略 12 帧刷新 1 次，共 15 帧）完整岗位提示词正文 vs 旧版每页双份正文 | `2,112,848 B`（旧双份）<br>（单份累计 `1,056,424 B`） | **`92,130 B`**（3 岗首帧 + B07 有界兜底刷新） | **`-2,020,718 B`**（局部正文 `-95.6%`；较单份 `-964,294 B`） | PASS |
| **12 岗 `recruit_job_prompt_get` 单岗查询** | 单岗查询工具返回 JSON 序列化体积（去全量列表 + 去 `items[0]` 重复正文） | `454,083 B` | **`37,935 B`** | **`-416,148 B`**（单次调用 JSON `-91.6%`） | PASS |
| **单人 `recruit_calibration_get`** | 单人查询工具返回 JSON 序列化体积（去顶层正文复写） | `81,469 B` | **`40,933 B`** | **`-40,536 B`**（单次调用 JSON `-49.8%`） | PASS |
| **专员 `recruit_*` 工具声明裁剪** | 本地过滤后 59 个 `recruit_*` 工具定义 JSON 序列化体积（不含 DSH 宿主原生非招聘工具） | `152,986 B`（59 工具全量） | **`@boss`: `67,091 B`**（裁 36 项）<br>**`@zhilian`: `63,981 B`**（裁 37 项） | **`-85,895 B`**（`-56.1%`）<br>**`-89,005 B`**（`-58.2%`） | PASS |
| **147 张全新推荐卡单次投影体积** | 去重后模型可见单份 `items` 序列化体积（`freshCards` 为不可枚举兼容别名） | 旧双份数组溢出 `>12 KB` | **`6,482 B <= 8,192 B`**（14 张可见 + 133 张可经 `localOffset` 续取） | 消除双份截断且 100% 可续评 | PASS |
| **完整模型上下文输入与线上 24h 总耗** | 生产实测口径（同工作量、真实启用率、全上下文输入） | 日耗 `154.6M` / 单轮峰 `341,873` | **待金丝雀上线后 24 小时实测**（绝不外推） | 待上线实测 | 待上线观测 |

---

## 4. 零触碰红线路径逐一核验表（21 项主仓 + 4 项上游）

在精确范围 `git diff --stat 6d985a3adea5..HEAD` 下核验以下 **21 项主仓受保护路径**，合并输出严格 **`0 bytes`**；上游 `recruiting-skills@7d2bd4a53574` 4 项受保护路径在 `82cb44ecd9d3..7d2bd4a53574` 及双向 `vendor/recruiting-skills/` 逐文件比对中同样严格 **`0 bytes`**：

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

### 5.1 整树目录摘要（Round 8 终版，`vendor/` 与 Round 3–7 严格 0B 一致）

| 目录 | 文件数 | JS/MJS 数 | 总字节数 | 相对基线变更文件数 | 整树目录内容摘要（SHA-256） |
| :--- | ---: | ---: | ---: | ---: | :--- |
| `packages/dsh-plugin-recruiting/dist/` | `426` | `107` | `14,443,490` | 整树构建 | `f2064f41c8c6c5adf4a50c9d601572f839c5ac54a3e9728b4eee502a6c1a3309` |
| `vendor/recruiting-skills/packages/boss/`（`@7d2bd4a53574`） | `100` | `79` | `3,402,247` | `6` | `fb8f6b8d43a5ad57cc6ee61f34d53c2f6f83cd5a689f4c9e19db02c03cd69e6f` |
| `vendor/recruiting-skills/packages/zhilian/`（`@7d2bd4a53574`） | `136` | `64` | `1,582,788` | `10` | `908518b80adac7ddfe2cdc7d056dc66d4ed7cd505c738f276717a6eb8a2f512e` |
| `vendor/recruiting-skills/packages/liepin/`（红线 0B） | `62` | `42` | `584,578` | **`0`** | `84b9acbaa849b98d33dfebbddf9bcb019072ac6afb02dba953a274c4782be2bf` |
| `vendor/recruiting-skills/packages/51job/`（红线 0B） | `45` | `29` | `401,253` | **`0`** | `882aac4332c1b83f19d0f5380677938bd7a69142523505a270c0ffaade99ddf8` |
| `vendor/recruiting-skills/packages/recruiting-core/` | `20` | `18` | `226,036` | `0` | `8bcf73cbbb6df3213a666efc28e964a714824af2dc7d0c356d5cea4049e98fec` |
| `vendor/recruiting-skills/packages/auth/` | `15` | `14` | `122,796` | `0` | `9fd21bf732bf498f8f7010a0339b8ca71a4c894382c21cde2331a6d087ff3ac6` |
| `vendor/recruiting-skills/packages/zhiyu/` | `6` | `4` | `31,916` | `0` | `e20893649e7f710b70b6fc3096251ef6fb81dcc7d7d1ae7dc4dc4c8bfe4a09e7` |

### 5.2 核心构建入口、4 份非猎聘通用手册、`vendor` Manifest 与 16 个变更运行文件精确 SHA-256

| 产物路径 | 精确字节数 | SHA-256 |
| :--- | ---: | :--- |
| `packages/dsh-plugin-recruiting/dist/client.js` | `1,154,377` | `5b5578c1fba114218a892c84fe0af4791782fbebd9127fb0fa9407637a074ec3` |
| `packages/dsh-plugin-recruiting/dist/host/dsh-plugin.js` | `662,132` | `d690f3b4a103b13b8f88552d3cc9017dbfffd1e09bf09c31852ae34d63515105` |
| `packages/dsh-plugin-recruiting/dist/index.js` | `161` | `06f5853b708a4fad29a1d8d0529f04265c1c7b9d1b2ec705e7250dfde191ad5f` |
| `packages/dsh-plugin-recruiting/dist/recruiting.css` | `155,160` | `a6fc4bb6f0a7e5c54c149eb7b8dd28fb31c1ad65302ea52899ef0ab32655c60b` |
| `presets/zhiyu-recruiting/AGENTS.md` | `26,419` | `5b2412b325909473da2f38e03ff99c06b468a8d98894e79e526210b52967c901` |
| `presets/skills/zp-dispatch-playbook/SKILL.md` | `31,727` | `158ead1dbe14d20471885b36477a6c3a61aa484121ce29a3dea25cfc6844ba94` |
| `presets/skills/boss-cli-manual/SKILL.md` | `23,664` | `33b6ac21bd6a39cd2cab4b69ccca886ca7373df4f7757bfb97b3df0cc88c2813` |
| `presets/skills/zhilian-cli-manual/SKILL.md` | `26,036` | `740e5cb70bce03dd3b223ea424ebb1eabb304a96d07312c731e53978ffc7422f` |
| `packages/dsh-plugin-recruiting/vendor/recruiting-skills/cli-bundle-manifest.json` | **`408`** | `9faf58bf4e389364c06cd541a45de8a23933d4c85ecb448b02dcf36b37732e78` |
| `vendor/recruiting-skills/packages/boss/cli/platform.mjs` | `43,541` | `f4102db813ce6c2502160ce97f7b018aede276fe80b524830a7d8409f5478a98` |
| `vendor/recruiting-skills/packages/boss/protocol/scripts/boss/domain/chat-events.mjs` | `19,587` | `af77bd6ae782fe1133d4664feee674cdf7458e6be684fa08829e0ec6ea07e2b9` |
| `vendor/recruiting-skills/packages/boss/protocol/src/platforms/boss/adapter.mjs` | `45,242` | `ba9a5ad0f31b717e3e68a04b717381155cce7469ed28969c02dd0ed0e4cb393a` |
| `vendor/recruiting-skills/packages/boss/scripts/bridge.mjs` | `25,845` | `e6f5a8280cb10b17386c4489c44706761f615a5fb1c6f701b0a39f1501b01de4` |
| `vendor/recruiting-skills/packages/boss/scripts/operations.mjs` | `57,673` | `5eff5f2412c88e256ca9c7fa71b0fc44130affe699076f60be495fedd8de17c9` |
| `vendor/recruiting-skills/packages/boss/scripts/search-cursor.mjs` | `13,449` | `6149f8306f312e7deeac71edaebfffe276ec354467c40409a1e6252fa217993f` |
| `vendor/recruiting-skills/packages/zhilian/cli/commands.mjs` | `57,014` | `dc63410599144b8b1da89ef67721e9ac73534e274af76b4f195b7f3f78f1734c` |
| `vendor/recruiting-skills/packages/zhilian/cli/dispatch.mjs` | `135,125` | `a20c527c3ea887752f34e35de27e007d6fb9e091c10291e6523b9d362dca30ac` |
| `vendor/recruiting-skills/packages/zhilian/cli/doctor.mjs` | `24,695` | `6a7c1db9864914177d739087224608d69380741c8451c986bb12ee74c40bcd8d` |
| `vendor/recruiting-skills/packages/zhilian/cli/envelope.mjs` | `6,420` | `aeb8b6f0458f6a5298a37fd065ca2f93644a44d4aca5207ff8a7b6ce98b5ecc0` |
| `vendor/recruiting-skills/packages/zhilian/cli/errors.mjs` | `36,589` | `5ee61f6bff08e0e454af224e1d7d469122b5058bc812f27ca803421a6b69f906` |
| `vendor/recruiting-skills/packages/zhilian/scripts/account-state.mjs` | `66,897` | `6178dc89b9a0e23659edbc9818776da070afa22f8e651a488166e542ceaa77d9` |
| `vendor/recruiting-skills/packages/zhilian/scripts/api.mjs` | `37,498` | `e335842a2010e45df4053d272b03beaff3ee1e058cb40c50a744ad20cc3c8ba6` |
| `vendor/recruiting-skills/packages/zhilian/scripts/contact.mjs` | `42,868` | `f3ed894a633fe87c7f91b7d969a64225a3de4616722d0e758694816cabe0fbbb` |
| `vendor/recruiting-skills/packages/zhilian/scripts/online-export.mjs` | `37,174` | `c93eac6320d4daf4ce93d0031098f45aba57757325a1240703e410ebfb008bcc` |
| `vendor/recruiting-skills/packages/zhilian/scripts/zhilian.mjs` | `81,156` | `29dd57565a481e788ab96aaad7d7c42f84965497d0fcdb9531906d16b3a987d0` |

---

## 6. 诚实边界与提审状态

1. **严格遵守 Gate 3 前红线**：未执行 `git push`、未触碰 `recruiting-skills` 或 `vendor/recruiting-skills/`（保持 `@7d2bd4a53574` 与 `408 B` manifest 0B 不变）、未触碰 `item-540-dsh-fix` / 其他工作树、未触碰本机或任何远端 HR Mac、未创建任何 `/tmp` 临时文件、未泄露任何 PII/密钥；21 项主仓零触碰红线路径 `0 bytes` diff，`@xs 59/59`。
2. **C02 含空格路径边界诚实说明**：在标准无空格仓库工作区运行 `npm run eval` 为 **`168/168`（100%）PASS**；新增 Round 4–8 回归测试统一使用 `fileURLToPath(import.meta.url)`，实测在含空格路径下双 Node（`v24.14.1` 与 DSH `v24.22.3`）R6+R7 均 **`4/4`（100%）PASS**（R4–R5 `15/15` 已同口径验证通过）；而在含空格路径下运行整套 `npm run eval` 为 **`167/168`**，唯一失败用例 `E-OFFER-11` 源于基线受保护零触碰文件 `skills/beisen-offer/scripts/beisen-offer.mjs:370-373`（本次严格保持 `0 bytes` 未改动，明确留待后续独立授权修复）。
3. **Round 8 终局全部闭环与新演练**：Item #530 Round 1–8（`T-530-01..24` + `R2-01..20` + `R3-A01..C02` `19/19` + `R4-A01..B11` `10/10` + `R5-P0-1..P2` `5/5` + `R6-P0/P1-A07` `2/2` + `R7-P0/P1-A07` `2/2` [含 Round 8 独立工具分键 `3→1→0` 与 CLI 哈希一致性加固]）与 Item #540 Round 1–4（`T-540-01..33` `33/33` + `T-540-RS-01..19` `19/19`）全部 **100% 转绿（`125/125` Vitest 文件、`865/865` 用例、`tsc --noEmit` `283` [`-3` 净增错]、`168/168` 裸跑 Golden Eval + `68,428 B` `--json` 管道完整、宿主机 4 平台 `session.json` 零变动、Homebrew Bash `5.3.15` `security-audit` `0 findings`）**，并已基于本次全新 Round 8 终版 `dist/` 重跑 4/4 离线切换与回滚演练（自动回滚 `98.4 ms`、切换 `138.3 ms`、静止后文件切回 `96.8 ms`，严格坚持生产端到端 `20–90 秒` 口径、绝不宣称 `<15 秒无损`）。
4. **下一步**：交付 **GPT-6.3-Astra（`effort=ultra`）Round 8 终局复审**（0 P0 / 0 P1 / 0 P2 阻断项），复审通过并获 Owner 书面批准后，按 [item-530-release-checklist.md](item-530-release-checklist.md) 推进双仓线性推送与 7/7 国仪 HR Mac 严格串行热挂。
