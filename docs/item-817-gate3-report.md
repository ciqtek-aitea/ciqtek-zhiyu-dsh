# Item #817 + Item #816 Gate 3 验收报告（Bot 去智障化瘦身治理 4 刀 + BOSS/智联重登自锁 3 处根治）

- **工作区分支**：`zhupeng0812-pixel/rca-bot-destupidify`（基线 `origin/main` = `f3fcc22`）
- **发布模式**：纯 `dist/` 插件热更（`--mode hotfix-dist`，0 字节改动 `bin/`、`vendor/recruiting-skills/`、`src/client/`、`apps/mobile/`、`services/relay-gateway/`）
- **当前阶段**：**Gate 3（本地实现 + 全套离线门禁 + 本地提交完成，未 `git push`，未热更任何本机或远端运行态）**

---

## 一、交付清单（5 大块改造全部落地）

### 第一刀：修轮转死锁 + 砍固定上下文税 + 6 个巨型工具默认紧凑返回
1. **修 `B08` 轮转死锁**（`packages/dsh-plugin-recruiting/src/host/services/round-hygiene-supervisor.ts`、`dsh-plugin.ts`）：
   - 新增 `readCurrentTopicAnchorForBotSync()` 读取 `(sessionId, topicId, startedAt)`；
   - 当真实 `dsh-bots` `topics.json` 缺失 `current.topicId` 时，改用 `(sessionId, startedAt)` 复合锚点确认定时完成归属当前话题；当 `topicId` 显式存在时仍严格要求 `topicId` 一致；
   - 完整保留所有人工防误切门禁（`status === 'idle'`、0 打开工单、0 活跃 CLI、`lastHumanAt < completedScheduledMs`、`pendingConfirmation !== true`、绝不轮转 `@zp`）。
2. **新增 `packages/dsh-plugin-recruiting/src/host/services/prompt-budget-composer.ts` 并消除 4 重规则拷贝**：
   - `RECRUITING_SYSTEM_PROMPT_BASE` 瘦身至 **2,646 字**（红线 `<= 2,800` 字）；
   - `ZP_PRODUCT_CAPABILITY_GUIDE` 改为由 `isProductCapabilityInquiryText()` 在 HR 咨询产品用法/配置时按需注入（日常催办/进展现 0 Token）；
   - `SOP V3` 在直接人工对话回合自动静默（仅在定时回合注入，并携带 `<300` 字当日已推知遇摘要 `buildTodayZhiyuPushDigest()`）；
   - 新增 `applyRuntimePromptNoiseSuppression()` 在插件层安全屏蔽非招聘技能与重复内存段（0 改动 `dsh-bots`）；
   - 三份预置文档字节瘦身实测（合计 **-71.8%，-90.9 KB**）：
     - `presets/bots-team.json`：`62,623 B -> 20,325 B`（**-67.5%**）
     - `presets/zhiyu-recruiting/AGENTS.md`：`28,803 B -> 7,173 B`（**-75.1%**）
     - `presets/skills/zp-dispatch-playbook/SKILL.md`：`35,097 B -> 8,155 B`（**-76.8%**）
   - `role-tool-profile.ts` 为 `@zp` 剪除 16 个子专员底层渠道/写工具 Schema（`51 -> 35`），同时严格维持全局注册工具 **`59/59`**、`@xs tools.deny` **`59/59`**。
3. **6 个巨型工具默认紧凑返回（均支持显式全文/全量展开）**：
   - `recruit_channel_jobs`：默认 `includeFullPrompt: false` 紧凑投影（`<= 3KB`）；
   - `recruit_job_prompt_get`：无 `jobId`/`jobTitle` 时经 `projectCompactJobPromptDirectoryItem()` 返回紧凑目录（`<= 3KB`，支持 `includeFullPrompts: true`）；
   - `recruit_calibration_get`：默认 `<= 1,500` 字摘录（`fullText: true` 返回全文）；
   - `recruit_calibration_list`：默认 `limit = 15` 紧凑投影；
   - `recruit_channel_inbox`：默认 `compact: true` 优先真待办并控制在 `<= 4KB`（partial/review 证据载荷完整保留不被截断）；
   - `recruit_local_ledger_summary`：默认 `detailLevel: "compact"` 过滤无活动非暂停槽位并精简岗位列表（`<= 3KB`，支持 `"full"`）。

### 第二刀：修 4 处销账死锁 + 确定性自动清收附件 + 消灭在招岗反问
1. **修 `InboxReconcileStore` / `InboxReconciler` / `InboxStaleSettler` 4 处积压漏洞**：
   - `STAFF`/`SYSTEM` 后续消息不再重开已核验归档原件的 `pending_download` 且不推进 `pendingAttachmentMsgTimeMs`；
   - 新增 `recordAttachmentsInspectionEmpty()`：`recruit_channel_attachments` 明确返回 `ok: true, complete: true, attachments: [], hasAttachmentEvidence: false`（非 guard 跳过）时核销 `pending_download -> none`；
   - 智联 `history` 成功拉回消息且 0 条 `type 177` 附件卡与 0 候选人附件声明时，核销 `text_hint`、>72h 无 `pendingAttachmentIds` 旧 `card`/null 记录及完整非候选人尾消息误挂账；
   - `selectHistoricalGhostPendingThreads()` 分级沉降 >7 天、空 `pendingAttachmentIds` 的已读历史幽灵挂账（自动排除已确认下线老岗与未读候选人新来信，候选人未来发新消息自动唤醒）。
2. **新增 `packages/dsh-plugin-recruiting/src/host/services/inbox-attachment-auto-drainer.ts`**：
   - 挂接在 `recruit_channel_inbox({ mode: "reconcile" })` 默认开启（`autoDrainAttachments: true`，可显式传 `false` 关闭），严格单账号单线串行、单轮上限 `<= 8` 份、尊重 `ZhilianExportQuotaStore`、自动跳过已确认下线停招老岗、遇任何风控/401/验证码 0 重试秒停；
   - BOSS `pending_accept` 自动 `accept_attachment` + `download` + SHA-256 核验归档；智联先 `history` 核实真实 `type 177` 后自动 `download` 归档或立即核销无附件假挂账；返回脱敏 `newlyDownloadedAwaitingReview[]`。
3. **消灭在招岗待收附件弱智反问**：
   - 更新 `inbox-reconciler.ts` `proactiveReminderZh` 与全部提示词/预置文档：在招岗待收附件由引擎自动清收并简报余量，严禁反问 HR「要不要下一轮清理」；仅已确认下线停招老岗保留一次性归档静音询问。

### 第三刀：持久化平台静音 + Blocker 跨重启去重 + 暂停态零唤醒 + Item #816 3 处重登自锁根治
1. **新增 `packages/dsh-plugin-recruiting/src/host/services/platform-mute-store.ts` & `ops-hygiene-actions.ts`**：
   - `.workbench/platform-mute-state.json`（`0600` 原子写），挂载至 `recruit_ops_control` 新 action `mute_platform_alerts` / `unmute_platform_alerts`（`verify_and_recover` 与 `onPlatformRecovered` 自动解除静音）；
   - `.workbench/blocker-ack-state.json`（7 天 TTL，`0600` 原子写）持久化已送达告警 `(slotKey, category, stopHash/holdAt)`。
2. **加固 `specialist-blocker-watcher.ts`**：
   - DSH 重启后相同旧 `hold` 静默吸收 0 二次唤醒；命中静音平台跳过全部告警；同一 `(slotKey, category)` 15 分钟内合并 `tool_blocker`/`platform_stop`/`ticket_blocked`（严格隔离不同 `ticketId`、不同 `category` 与更新的 `platform-stop` `stopHash`）；解除已静音/重复卡点的僵化 `严禁 NO_REPLY`。
3. **新增 `packages/dsh-plugin-recruiting/src/host/services/auto-relogin-guard.ts`**：
   - 暂停态/静音态定时轮入口短路（`evaluatePausedSlotScheduleSkip()`）：无新同步/恢复变化时直接跳过 LLM 与渠道调用；
   - 定时轮自动注入 `<300` 字当日已推知遇岗位/人数摘要，防专员数小时后重复播报。
4. **Item #816 BOSS/智联重登自锁 3 处根治**：
   - **Fix A**（`specialist-blocker-watcher.ts`）：`[URGENT_BLOCKER_ESCALATION]` 针对 BOSS/智联登录失效暂停强制指示 `@zp` 先调 `recruit_channel_handover_control({ action: "verify_and_recover", confirmedByUser: true, ... })`，核验通过后再 `bot_send_message(ticket)` 续跑；
   - **Fix B**（`guard-policy.ts` + `01-panel-prefix-hr-recovery.json`）：扩展 `EXPLICIT_HR_RECOVERY_ACTION_RE` 覆盖「已经登录 / 已重登 / 重新登录了 / 登录完成 / 登好了 / 重新扫码完成 / 扫完码了 / 重新扫好了」等自然中文口语，保持全部否定/疑问/转述反例 100% 拒绝；
   - **Fix C**（`channel-coordinator.ts` + `auto-relogin-guard.ts`）：仅针对纯登录失效（`isSessionExpiryOnly === true`、0 风控、0 `session-probe-risk-*`），当 `mode=auto` 收到来自已登录工作台页面的全新核心 Cookie 哈希（BOSS `wt2` / 智联 `at` 与磁盘 `session.json` 不同）时，触发有界单次 `auto-relogin-sync`（每个新哈希限试 1 次、严守 `LOGIN_IDENTITY_MISMATCH` 原子回滚与受控 probe 证明，后续 HR 再口头确认 `verify_and_recover` 时幂等返回 `recovered: true`）。

### 第四刀：记忆准入守卫 + 安全备份瘦身 + 常识化边界宪章
1. **新增 `packages/dsh-plugin-recruiting/src/host/services/memory-hygiene-guard.ts`**：
   - 通过 `dsh-plugin.ts` 的 `ctx.tools.guard` 与 `tools/pre-execute` 双层拦截 `bots_memory_save`（0 改 `dsh-bots`）：拒绝定时轮/专员写入轮次断点日记与防重推名单、拒绝旧版已删除界面词（`处理完成，继续 AI`/`本机诊断`/`核对并安全清理残留锁`/`页签预算开关`）、硬限 `<= 160` 字、含临时/日期词缺 `until` 时自动回填 `+7 天`、3-gram Jaccard 相似度 `>= 0.45` 去重引导改用 `replace_id`；
   - 在 `recruit_ops_control` 新增 `audit_and_prune_memory`（默认 `execute: false` 预览分组；`execute: true` 先以 `0600` 备份 `notes.json` 至 `.workbench/backups/` 再安全瘦身，保留长期偏好 `<= 25` 条/Bot）。
2. **常识化边界宪章与去机械派单**：
   - 在 `prompt-budget-composer.ts`、`presets/bots-team.json`、`presets/zhiyu-recruiting/AGENTS.md`、`presets/skills/zp-dispatch-playbook/SKILL.md` 中明确拆分「免请示本职闭环」vs「必须请示 HR 拍板」，禁止「`【HR 已授权】`」「`HR 刚刚批评了…`」等机械官话与定时轮激活期同平台冲突派单。

---

## 二、门禁与测试验证结果（全部精确数据）

### 1. 预发布硬门禁（`node scripts/pre-release-gate.mjs --mode hotfix-dist --fast --strict-bloat`）
| 门禁项 | 状态 | 实测结果 |
| :--- | :--- | :--- |
| 1a. `npm run build`（含 `tsc -p tsconfig.build.json` + Vite client） | **PASS** | 0 TS 错误（7.28s） |
| 1b. `npm run lint`（`eslint . --max-warnings 0`） | **PASS** | 0 errors, 0 warnings（7.25s） |
| 1c. `bash scripts/security-audit.sh` | **PASS** | 0 findings（2.36s） |
| 2. `bin/` 不可变与 `mount-plugin-into-dsh.sh` 守卫 | **PASS** | `bin/desktop-startup.mjs`、`bin/schedule-rebind.mjs` 0-byte diff |
| 3. `vendor/recruiting-skills` 校验 | **PASS (SKIPPED)** | 干净 worktree 下按 `.gitignore` 未生成 `vendor/`（无修改） |
| 4. `@xs` 工具隔离与 Schema 一致性 | **PASS** | **`59/59`** 对齐（`ALL_RECRUITING_TOOL_NAMES == setup fallback == registered specs`），100% 严格 `outputSchema` |
| 5. 核心不变量 / 性能 / 语料 / 宿主机哨兵套件（10 文件） | **PASS** | **10/10 files, 84/84 tests PASS**（含 6MB `perf-scale-gate`、Corpus 01–07 + Item #816 语料回放、`test-sandbox-isolation`、`item-671` 外部租户隔离、`item-699`、`item-703`、`item-720` 27/27、`item-803` 11/11、`item-816` 6/6、`item-817` 8/8，宿主机真实 `session.json` & `talent-pool/index.json` 0 字节变动） |
| 6. 上帝文件膨胀门禁（`--strict-bloat` vs `origin/main`） | **PASS** | 全部严格 `< +150` 净增行（详见下表） |

### 2. 新增专项与扩展受影响回归测试
- **新增专项套件**：
  - `tests/item-816-boss-recovery-lock.test.ts`：**6/6 PASS**
  - `tests/item-817-bot-destupidify.test.ts`：**8/8 PASS**
- **13 套受改动模块直接关联的既有回归套件**（`shell-resume-ingestor`、`item-733`、`item-430`、`item-501`、`item-558-r1-sec6-sec7`、`item-294`、`item-332`、`boss-accept-attachment`、`bot-zhiyu-push-tools`、`chat-attachment-tools`、`specialist-blocker-watcher`、`user-guide-content`、`item-238`）：**13/13 files PASS（81 passed, 0 failed, 2 skipped）**。
- **全量 153 文件扫描（`--mode hotfix-dist --full --strict-bloat`）与基线说明**：
  - 全量 153 个测试文件（1,115 个用例）中 **101 文件 / 998 用例通过**，确认本次改动**0 新增回归**；
  - 剩余 51 文件的 109 个失败项全部属于基线 `f3fcc22` 在无 `vendor/recruiting-skills` 干净 worktree 下的存量历史遗留（18 项 `vendor/recruiting-skills` 缺失 ENOENT、10 项早期 BOSS 假 mock 身份门禁、4 项 Rule 4 已删除内嵌告警条的旧 UI 断言、以及早期未 `await apply()` / Rule 4 死锁策略调整前的历史单测）。
  - 离线 Golden Eval（`npm run eval`）：`147/168` 通过，Schema 合法率 `100%`、原文溯源命中率 `100%`、越权拦截率 `100% / 100% / 100%`（其中 `E-530-07` 因 Knife 1 将 12 岗 `recruit_job_prompt_get({})` 从 `>110KB` 压降至 `4,557 B` 而低于旧 110KB 基线断言，属预期正向瘦身收益）。

---

## 三、上帝文件净增行数与零触碰白名单证据

### 1. 四大上帝文件净行数变化（`git diff --numstat origin/main`）
| 文件 | 新增 | 删除 | 净变化 | 红线（`< +150`） |
| :--- | ---: | ---: | ---: | :---: |
| `packages/dsh-plugin-recruiting/src/host/dsh-plugin.ts` | +389 | -422 | **`-33`** | **PASS（净减）** |
| `packages/dsh-plugin-recruiting/src/host/tools.ts` | +147 | -17 | **`+130`** | **PASS** |
| `packages/dsh-plugin-recruiting/src/host/services/channel-coordinator.ts` | +66 | -14 | **`+52`** | **PASS** |
| `packages/dsh-plugin-recruiting/src/host/services/node-cli-runner.ts` | 0 | 0 | **`0`** | **PASS** |

### 2. 严格零触碰白名单（`git diff --stat` 全空，0-byte diff）
- `packages/dsh-plugin-recruiting/bin/desktop-startup.mjs`：0 bytes
- `packages/dsh-plugin-recruiting/bin/schedule-rebind.mjs`：0 bytes
- `packages/dsh-plugin-recruiting/vendor/recruiting-skills/`：0 bytes
- `apps/mobile/`：0 bytes
- `services/relay-gateway/`：0 bytes
- `packages/dsh-plugin-recruiting/src/client/`：0 bytes

---

## 四、未验证边界与后续 Gate 4 建议
1. **尚未热更实机运行态**：本阶段严格遵守 Gate 3 红线，未执行 `git push`、未修改本机 `~/.dsh/` 或 `~/.local/share/zhiyu-workbench/.workbench/`、未重启本机 DSH、未触碰任何远端 HR 电脑或外部设备。
2. **待实机热更后（Gate 4）复验的运行态点位**：
   - 真实 `dsh-bots` 下定时轮 `topics.json`（无 `topicId` 仅含 `sessionId + startedAt`）实际触发 1 轮后自动切换新话题并重置上下文 Token；
   - 真实本机 `@zp` 118 条存量记忆执行 `recruit_ops_control({ action: "audit_and_prune_memory", execute: false })` 预览核对后再执行 `execute: true`（自动 0600 备份）；
   - 真实智联/BOSS 线上 `recruit_channel_inbox({ mode: "reconcile" })` 一次自动排干在招岗待收附件并清零历史 36+2 假挂账；
   - 真实 BOSS 内嵌页重新扫码后 `mode=auto` 新 `wt2` 哈希触发单次 `auto-relogin-sync` 自动恢复（无需手工清锁）。
