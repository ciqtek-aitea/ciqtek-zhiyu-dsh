# Item #558 · 国仪 7 机实网真跑问题闭环修复方案、根因与验收清单

> **基线提交**：`ciqtek-zhiyu-dsh@1dfa1227481f`（Item #530 已发布版本）  
> **实施范围**：仅 `ciqtek-zhiyu-dsh` 主仓修复与限定只读/离线运维；**不改动上游 `recruiting-skills` 仓库、不手改 `vendor/`**（需上游协同项在 §4 显式标明）。

---

## 1. 现场取证与限定运维结论摘要（已完成）

| 项 | 目标范围 | 已证实事实 | 推断/风险评估 | 已执行安全动作与验后态 |
| :-: | :--- | :--- | :--- | :--- |
| **P0-1** | 韦笑兰 Neo-2（`weideMacBook-Neo-2.local` / `172.16.197.208`）+ 无锡 Neo（`SaradeMacBook-Neo.local`） | PID `32278`（`PPID=32254`，`DeepSeek Harness 0.2.3-alpha.4`）仍存活；`07:09:12–13` 首次创建 `@boss`/`@zhilian` 会话后 +4ms，`tccd[968]` 对 `~/Documents/deepseek-harness/zhiyu-recruiting` 弹出 **`AUTHREQ_PROMPTING: kTCCServiceSystemPolicyDocumentsFolder`**；`sample 32278` 证实 2 条 `libuv-worker` 线程 18/18 采样 100% 阻塞在内核 `__open()`，主循环存活故 7878 仍答 HTTP，但 0 出站 CAS 连接、永远停在 `turn/start` + `inbox/spliced` 后 0 step。对照正常机（供应链）`TCC.db` 已授 `DocumentsFolder=2`。 | 无锡 Neo 昨日 18:33 新装且同样指向 `~/Documents/deepseek-harness/zhiyu-recruiting`、无 Documents TCC 授权记录 → 首次无人值守运行存在同类高危死锁风险（严格仅静态分析，未触发真实首跑）。 | 零强杀、零重启、零重放原轮次；已清理 `sample` 产生的一次性临时文件。 |
| **P1-1** | 陈锦 Neo / 宗莹 Neo / Owner 本机 | 3 台机器均存在遗留独立进程 `dsbot-trial`（`--profile dsbot-trial --port 58717`），与生产 `desktop` 共用 `~/.dsh/storages/schedule.json` 和 `~/.dsh/sessions/`；陈锦 `27707` 甚至处于 `118–133% CPU` 崩溃死循环并占住 3 个会话写锁（导致生产机触发 `schedule-59dd6a8a` 报 `already owned by an active write handle`）。3 台均 0 活跃 CLI、0 出站连接。 | 同机双 profile 共享 `~/.dsh` 写句柄必然引发会话抢锁与孤立调度。 | 确证无活跃任务/未决写/自动补发风险后，以正常退出 `SIGTERM` 优雅清理 3 台废弃 `dsbot-trial`；3 台生产 `desktop` + `relay-agent` + `127.0.0.1:7878=401` 验后健康，陈锦 3 个会话锁已全部释放。 |
| **P1-4** | 传感 `zhilian:default` + 供应链 `zhilian:slot-2` | 两笔 `send-message:unknown` 均由死进程遗留、0 `platform-stop.json`、0 活跃 CLI；本地 `writeResponse` HTTP 200 且**只读不标已读**查询智联服务端 `POST rd6.zhaopin.com/api/im/getSessionMsgs` 均实证消息已送达（传感 `matchedMsgId` 于 `17:12:05 CST`，供应链副号 `matchedMsgId` 于 `20:39:33 CST`）。根因：`sendText` 恰好耗尽 10 分钟内第 40/40 次 HTTP 预算，紧随的 `afterHistory` 撞 `http_10m_limit` 导致写后以 `unknown` 退出未释放 `account.lock`。 | 若上游不预留 1 次回读预算，40/40 边界会反复复发。 | 按既有规范离线备份 `resolved/zp-dead-lock-backup-*` 并以离线 JSON 结算两把孤锁；验后 `staleLocks=0`、`unresolvedIntents=0`，两机 `zhilian-ledger.sqlite` SHA-16 100% 未变更，未碰任何平台停机/活锁/其他账号。 |

---

## 2. 主仓根因定位与小步修复方案（分 5 阶段本地提交）

### 阶段 1 · P0-1：冷启动 Turn 死锁守卫与 macOS TCC 预检
- **根因**：无人值守首跑或首次建会话时，若工作目录位于未授权 `~/Documents` 等 TCC 受控目录，底层 `open()` / `git` 阻塞导致 `turn/start` 后永远无 `step/start`，且无超时退出与重试去重保护。
- **方案**：
  1. 新增 `src/host/services/cold-start-turn-guard.ts`：
     - `probeWorkspaceAccessibilityBounded()`：有界非阻塞探测工作目录可读性，超时或 `EPERM`/`EACCES` 时定性 `MACOS_DOCUMENTS_TCC_BLOCKED`（不阻塞主事件循环）。
     - `ColdStartTurnWatchdog`：覆盖初始空 `sessionId`、双 Bot 并发冷启动、同会话并发初始化、失败/取消与有界超时退出（触发可选中止回调、释放会话槽位锁、记录可观测诊断），并通过 `recordOutboundWriteExecuted` / `shouldSuppressRetryOutboundWrite` 防止已外发轮次在取消/重试时重复外发。
  2. 接入 `src/host/dsh-plugin.ts`（监听 `turn/start`、`step/start`、工具调用、`turn/end`/`abort`/`error`/dispose）与 `diagnostics.ts` / `recruiting-mobile-bridge.ts`。
  3. 更新 `scripts/bootstrap-hr-desktop.mjs`（支持 `--workdir-mode tcc-safe` / `ZHIYU_TCC_SAFE_WORKDIR=1` 为全新无人值守机提供非 `~/Documents` 目录选项，绝不迁移已有生产配置）与 `scripts/launch-dsh-clean.sh`（只读 TCC 与重复宿主预检）。

### 阶段 2 · P1-1 & P2-5：重复实例竞争守卫、定时任务精确绑定与旧提示词安全兼容
- **根因**：
  1. 缺少对同机多 DSH profile（如 `dsbot-trial`）共享 `~/.dsh` 写句柄的运行前/运行中检测；
  2. `RoundHygieneSupervisor.listActiveRecruitingSchedules()` / `listRecruitingSchedules()` 仅按 `target.sessionId === bot.sessionId` 绑定，一旦 `topic/new` 轮转会话，既有调度立刻失联；且触发被占锁会话时仅抛裸 HTTP 500；
  3. 存量定时任务提示词含旧版 `bot_send_message` 汇报指令，在非工单轮触发拒绝时易引起模型重复重试或误计为阻断故障。
- **方案**：
  1. 新增 `src/host/services/process-contention-guard.ts`：只读枚举并识别同机竞争 profile/重复宿主，暴露 `DSH_PROFILE_CONTENTION_DETECTED` 诊断，严禁自动盲杀。`scripts/launch-dsh-clean.sh` 增加重复启动检测。
  2. 增强 `src/host/services/round-hygiene-supervisor.ts`：按 `botId` → 现行 `bot.sessionId` → `topics.json` 历史会话 / `involvedSessionIds` → 唯一 `(platform, accountId)` / `botHandle` 准确绑定；输出 `activeBotSessionId` 与 `sessionDrifted`；保留 HR 自定义提示词与时窗且零改写生产 `schedule.json`；`runRecruitingScheduleNow` 显式识别 `already owned by an active write handle` 返回 `SESSION_WRITE_HANDLE_LOCKED`，并在 `sessionDrifted` 时避免静默失联。
  3. 增强 `dsh-plugin.ts` 旧提示词 `bot_send_message` 安全兼容：完整保留 B11 / `T-530-22` / `E-530-10` 全部拒绝码与真实卡点不吞不改投约束；对明确携带 `@zp` 前缀的非工单真实卡点放行兼容规范化；对旧提示词常规完成汇报拦截标记为温和兼容引导（不污染失败遥测），同时保持 HR 自定义与时窗原样。

### 阶段 3 · P1-4：Mobile Bridge `configuredAccounts` 如实暴露写阻塞
- **根因**：`buildConfiguredAccountsSnapshot()` 仅读取内存 `coordinator.getStatus()?.state ?? 'human_gui'`，未结合磁盘 `account.lock`、未决写入意图与 `platform-stop.json`，导致存在死锁/写阻塞的账号槽位被误报健康。
- **方案**：扩展 `ConfiguredAccountProjection`（向后兼容可选字段 `loginState`、`riskHold`、`riskCode`、`writeBlocked`、`writeBlockKind`、`writeBlockCode`、`writeBlockReason`、`healthStatus`），在 `configured-accounts-projector.ts` 中执行 0 网络磁盘写锁与急停检查，严格区分 `healthy` / `write_blocked` / `risk_hold` / `logged_out` / `unknown`，绝不误报健康。

### 阶段 4 · P1-2 & P1-3：智联搜索参数统一归位与智联收件真假附件精准消警
- **P1-2 根因与方案**：`localOffset`、`resume`、`batchToken`、`jobId` 被模型误放入 `input` 后落入 `mergedFilters` 触发 `UNSUPPORTED_FILTER_FIELD`。新增统一校验归位器 `resolveAndNormalizeZhilianSearchArgs()`，由 `tools.ts` 与 `node-cli-runner.ts` 共用：仅在无歧义时将这 4 个控制键归位顶层并保留原有筛选语义与翻页身份；顶层与 `input` 冲突时 0 网络报 `SEARCH_PARAM_CONFLICT`；未知/非法筛选字段明确报 `UNSUPPORTED_FILTER_FIELD`；同步统一 schema 与说明文案。
- **P1-3 根因与方案**：
  1. `inbox-reconciler.ts` 将智联真实 `history` 返回中的 `{ complete: false, historyComplete: true }` 误判为不完整，导致 `negativeSelfHealAllowed` 恒为 `false`、历史误报 `pending_download` 永不清零；修复为优先识别明确 `historyComplete === true` 且无 `partial/truncated/stoppedEarly/failure` 的权威完成态，同时严守分页不完整/异常/缺消息绝不消警；
  2. `compact-card-projector.ts` 补齐智联非附件卡类型（`99`/`131` 与在线简历卡 `104`/`313`），收紧纯文本自介提及“在线简历/投递简历前/看简历”的误触发，同时 100% 保留真 `type 177` 附件卡与明确附件发送提示；
  3. 权威消警严格按 `(platform, accountId, uid/sessionId, latestMsgTimeMs/inspectedMsgIds)` 作用域执行，绝不吞掉新消息、旧真附件或已下载原件。

### 阶段 5 · P2-1 ~ P2-6 细节治理
- **P2-1**：BOSS `download` 缺索引时在宿主边界将上游 `INTERNAL_ERROR`（`没有对应 attachment-index`）映射为明确业务错误码 `BOSS_ATTACHMENT_INDEX_NOT_FOUND` 并提示先查 `history`。
- **P2-2**：统一 `recruit_channel_attachments` schema/说明，明确智联场景须先从 `recruit_channel_history` 获取 `attachmentId` 等四元组（非列表工具）。
- **P2-3**：BOSS `history` 0 网络预校验非数字 `uid` 返回 `BOSS_NUMERIC_UID_REQUIRED`；为定时寻聘轮注入 `Asia/Shanghai (UTC+8)` 北京时间锚点与时区规则，消除简报混打 UTC 时间。
- **P2-4**：修复 `channel-coordinator.ts` 两处调用 `ensureBossLiveJobWorkspacePolicy` / `autoBindBossWorkspaceAfterWhoami` 漏传 `slotKey` 导致副号共存收据写入 `boss:default` 的根因；在 `boss-coexistence-receipt.ts` 增加 `stateRoot` 槽位推断与冲突 `SLOT_KEY_STATE_ROOT_MISMATCH` fail-closed 保护（不改实机现有收据）；强化 BOSS 长 `securityId` 完整传递与 `uid` 宿主托管说明，严禁弱化 `BOSS_SECURITY_ID_CONFLICT`。
- **P2-6**：将 `getRoleToolDiagnostics` 接入已鉴权 `/api/recruiting/health` 与 `/recruiting-mobile/health`，对 `sessionId` 做不可逆短哈希脱敏（`sess_<8hex>`），零凭据零 PII。

---

## 3. 逐项验收矩阵

| 项 | 失败复现用例 | 回归验证覆盖点 |
| :-: | :--- | :--- |
| P0-1 | 冷启动 `sessionId=null` / TCC 阻塞卡死在 `turn/start` 后无 `step/start` | 单/双 Bot 并发冷启动、同会话并发初始化、取消与超时有界退出、已外发轮次重试去重防重发、正常冷/热启动无误杀 |
| P1-1 | 模拟 `dsbot-trial` 竞争进程 + 轮转后旧 `target.sessionId` 失联 + 写锁占柄错误 | `botId`/账号/历史会话准确绑定、`sessionDrifted` 检测、`SESSION_WRITE_HANDLE_LOCKED` 诊断、不修改 `schedule.json` 与保留 HR 时窗 |
| P1-2 | `input` 误放 `localOffset`/`resume`/`batchToken`/`jobId` 落入 `mergedFilters` | 无歧义归位、顶层/内层冲突报 `SEARCH_PARAM_CONFLICT`、未知筛选键报 `UNSUPPORTED_FILTER_FIELD`、筛选与分页身份不变 |
| P1-3 | 智联在线简历卡/纯文字误标 `pending_download` 且 `{ complete: false, historyComplete: true }` 无法消警 | 在线卡/类型 99/131/纯文字不误报、权威无附件按账号+会话+消息消警、新消息/真 `type 177` 附件/分页不完整/报错绝不误消 |
| P1-4 | 存在死锁或未决写入时 `configuredAccounts` 仍返回 `human_gui` 看似健康 | 精确区分 `healthy` / `write_blocked` / `risk_hold` / `logged_out` / `unknown`、真锁与停机保护、主副号完全隔离 |
| P2-1~6 | 各对应边界错误/缺失字段/非数字 uid/UTC 时间/副号 `slotKey` 错写成 `boss:default`/健康端点缺脱敏角色诊断 | 全部 6 项精确单测 + 冲突保护 + 无凭据无 PII 校验 |

---

## 4. 需上游 `recruiting-skills` 协同事项（本仓不改上游、不手改 `vendor`）
1. **智联 `http_10m_limit` 写前预算预留（P1-4 根源）**：执行 `send-message` / `greet` 等写动作前至少预留 2 次 HTTP 预算（1 次写请求 + 1 次 `afterHistory` 回读），避免第 40/40 次写成功但回读撞限导致 `unknown` 留锁。
2. **智联 `request-audit.jsonl` 外层 `requestId` 关联**：将外层操作 `requestId` 透传写入单次 HTTP 审计条目，便于离线对账直连证明。
3. **BOSS `download` 缺索引错误码规范化（P2-1）**：上游直接返回结构化业务错误码（如 `BOSS_ATTACHMENT_INDEX_NOT_FOUND`）替代 `INTERNAL_ERROR`。
4. **智联 `history` 分页完成态语义对齐（P1-3）**：明确区分“本页已权威覆盖最新消息窗口（`historyComplete`）”与“更早历史页是否拉尽（`hasMoreOlderPages`）”。
5. **待上游提交验证后集成**：上游合入后通过 `scripts/bundle-recruiting-cli.mjs` 重新打包验证集成。
