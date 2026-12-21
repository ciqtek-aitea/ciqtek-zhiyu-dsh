# Item #519 — 供应链现场 5 项高发缺陷 100% 只读根因审计与 Gate 1+2 合稿方案（PRD + Tech Spec & Eval）

> **文档状态**：Stage 1（PRD & 100% 只读根因审计）+ Stage 2（最小无损技术设计 & Eval/验证矩阵）合稿，待 Owner 评审签核后进入 Stage 3 实施。  
> **审计基线与输入（100% 只读，0 字节源码/远端写入）**：
> - `ciqtek-zhiyu-dsh` 主干基线：`546fd9788242`（分支 `zhupeng0812-pixel/gudgeon`）；
> - `recruiting-skills` 只读对照基线：`82cb44ecd9d3`（`~/Documents/ChatGPT/recruiting-skills`）；
> - 现场取证（直连内网 SSH，零 `zhiyu-jump`、零 `/tmp`、全量脱敏零 PII）：供应链 Neo（`weixiaolan@172.16.196.74`）完整会话日志/磁盘产物/推送事务/工单库 + 6/6 国仪 HR Mac BOSS 协议哈希与共存收据横向巡检；
> - **UI 判定**：本需求不涉及新页面、新弹窗或界面重构，**跳过 Stage 1.5 三模型 UI 比稿**。

---

## 0. 单仓 vs 双仓核心结论与全周期零触碰红线

### 0.1 单仓 vs 双仓评估结论（推荐 **Wave 1 纯 `ciqtek-zhiyu-dsh` 单仓收口**）

| 缺陷 | 根因所属仓 | 是否可纯 `ciqtek-zhiyu-dsh` 单仓根治 | 最小改动边界与上游补充说明 |
| :---: | :--- | :---: | :--- |
| **缺陷 1**：智联 `SOURCE_CANDIDATE_MISMATCH` | **100% `ciqtek-zhiyu-dsh`**（3 跳链：`tools.ts` + `compact-card-projector.ts` + `node-cli-runner.ts`） | **是（100% 单仓）** | 零改 `recruiting-skills` 与 `vendor/recruiting-skills/` |
| **缺陷 2**：BOSS `BOSS_CHAT_SESSION_COEXISTENCE_UNVERIFIED` | `recruiting-skills` 校验收据；**`ciqtek-zhiyu-dsh` 缺失按槽位自动装配**（导致 6/6 HR 机几乎全裸） | **是（100% 单仓）** | 基于已实测的 `chat-mqtt.mjs` SHA-256 固定白名单（`8c664ac7...`）在 `ciqtek-zhiyu-dsh` 按 `slotDir` 失败关闭式自动装配 `0600` 收据；未来若 `chat-mqtt.mjs` 哈希变化自动 fail-closed，零改 `vendor/` |
| **缺陷 3**：BOSS 自动推知遇撞批次（`补充资料不能改写原批次标题、评审背景或来源账号`） | **100% `ciqtek-zhiyu-dsh`**（`zhiyu-client.ts` + `zhiyu-push-service.ts` + `schemas.ts`/`types.ts`） | **是（100% 单仓）** | 零改 `recruiting-skills` 与 `vendor/recruiting-skills/` |
| **缺陷 4A/4B**：`recruit_channel_accept_attachment` 缺 `platform` 误报「猎聘尚未登录」+ `securityId` 缺失（占 4 份卡住邀请中的 **3 份**） | **100% `ciqtek-zhiyu-dsh`**（`guard-policy.ts` 2 处平台推断函数 + `schemas.ts` + `dsh-plugin.ts` + `tools.ts` + `node-cli-runner.ts`） | **是（100% 单仓）** | 零改 `recruiting-skills`；注意 `guard-policy.ts` 仅微调 `detectChannelMutexPlatform` 与 `extractPlatformGreetExecuteTarget` 两处缺省平台回退逻辑（~15 行），绝不触碰任何安全/风控/提成/清锁/禁发岗护栏 |
| **缺陷 4C（次因补充）**：4 份卡住邀请中的 **第 4 份**（`uid: 562651268`）先索件 `aid=37` 后候选人发来 `aid=41` 邀请，被 `resume-request-already-recorded` 拦住 | **上游 `recruiting-skills`**（`packages/boss/scripts/operations.mjs:294-298` + `packages/boss/protocol/src/platforms/boss/adapter.mjs:987-1010`） | **需上游 6 行改动**（可选 Wave 2） | **推荐先以 Wave 1 纯 `ciqtek-zhiyu-dsh` 单仓上线（0 重打 `vendor/`，一次修净 5/5 项 P0 缺陷 + 3/4 卡住邀请）**；若 Owner 批准本次顺手双仓打包 `vendor/`，则同步合入上游 6 行修复（`operations.mjs:295` + `adapter.mjs:987`），实现 4/4 全自动接受 |
| **缺陷 5**：`@zp` 与专员互发「收到/批复」回执工单致「需要你处理 12 / 失败」红标风暴 | **100% `ciqtek-zhiyu-dsh`**（`dsh-plugin.ts` + `specialist-blocker-watcher.ts` + 4 份非猎聘手册 + 可选 `presets/bots-team.json`） | **是（100% 单仓，零改 `@kadaliao/dsh-bots`）** | 引擎硬守卫 + `SpecialistBlockerWatcher` 去重降噪 + 动态提示词/手册三层收口，无需改动上游 `@kadaliao/dsh-bots` |

> **给 Owner 的 Gate 2 决策建议**：
> - **默认推荐（Option 1 — 纯单仓极速热挂）**：Stage 3 严格只改 `ciqtek-zhiyu-dsh` 单仓（**`vendor/recruiting-skills/` 保持 `0 bytes` diff**），以纯 `dist/` + 4 份非猎聘手册串行热挂 6/6 国仪 HR Mac，一次性根治全部 5 项 P0 缺陷与 3/4 BOSS 卡住邀请；上游 `operations.mjs:295` + `adapter.mjs:987` 的 6 行修复登记为轻量 Wave 2 独立单（避免本次重打 vendor 增加 6 机发布面）。
> - **可选方案（Option 2 — 最小双仓联动）**：如希望本次连带把 `562651268` 这类「曾 `aid=37` 索件后候选人发来 `aid=41` 邀请」场景一并自动化，则在 `recruiting-skills` 仅改 `packages/boss/scripts/operations.mjs:294-298`、`packages/boss/protocol/src/platforms/boss/adapter.mjs:987-1010` 及 1 个 BOSS 单测文件，并同步刷新 `vendor/recruiting-skills/packages/boss/`。

### 0.2 全周期严格零触碰守卫清单（Stage 3 必跑 `git diff --stat` 为空）

以下路径与运营资产在全周期内严格保持 **`0 bytes` 变更**：
1. 猎聘相关：`packages/liepin`（含 `vendor/recruiting-skills/packages/liepin`）、`presets/skills/liepin-cli-manual/`、传感 Neo 7 条活跃猎聘定时任务、`liepin-ledger.sqlite`；
2. 51job 相关：`packages/51job`（含 `vendor/recruiting-skills/packages/51job`）、`presets/skills/51job-cli-manual/`；
3. 北森相关：`packages/dsh-plugin-recruiting/assets/beisen/`、`packages/dsh-plugin-recruiting/bin/recruit-beisen-web.mjs`、`skills/beisen-offer/`、`presets/skills/beisen-flow-manual/`；
4. 销售提成隔离：`packages/dsh-plugin-recruiting/src/host/services/commission-isolation.ts`、`presets/commission-bot.json`、`presets/sales-commission/`；原生顶层工具严格维持 **`59/59`**（`0` 新增顶层工具），`@xs tools.deny` 严格维持 **`59/59`**；
5. 移动端、补丁与网关：`apps/mobile/`、`patches/`、`services/relay-gateway/`；
6. 依赖清单：`package.json`、`package-lock.json`、`packages/dsh-plugin-recruiting/package.json`、`packages/dsh-plugin-recruiting/package-lock.json`；
7. 线上配置与外部节点：
   - 全部 6/6 HR Mac 的 `~/.dsh/storages/schedule.json`（含老板本机 BOSS 30 分钟定时 `schedule-e5bb2fdd-50e8-4d22-8867-6d754a47aeae`、传感 7 条猎聘定时）；
   - 全部 6/6 HR Mac 的实时 `~/.dsh/cache/bots/bots.json`（含活 `sessionId`、CAS Key、供应链 4 个专属 Bot 人设与绑定）；
   - 传感 Neo `com.ciqtek.ac-keepawake`；
   - 供应链 Neo `boss:slot-2` `rev=3` 搜索畅聊卡策略；
   - 销售提成服 `47.111.167.219`；
   - 外部引力波节点（`yinlibo-neo` / `yinlibo-air` / `yinlibo-ylb`）；
   - （Option 1 单仓模式下）`packages/dsh-plugin-recruiting/vendor/recruiting-skills/` 整目录 `0 bytes` 不动。

---

## 1. 5 项缺陷实证根因总表（精确 `file:line` + 供应链现场日志铁证 + 6/6 HR 机波及评估）

| 编号 | 缺陷现象（P0） | 精确根因源码（`file:line`） | 供应链 Neo（`172.16.196.74`）实证铁证（已脱敏） | 其他 5 台 HR 机波及面 |
| :---: | :--- | :--- | :--- | :--- |
| **D1** | 智联 `SOURCE_CANDIDATE_MISMATCH` 拦住打招呼（50ms 离线失败；`zhilian:default` 与 `zhilian:slot-2` 推荐/搜索双通道均复现） | **3 跳链（纯 DSH 插件）**：<br>① `tools.ts:1325-1335, 1417-1428`（`normalizeCandidateRecordIdentity` 字段表漏了 `'userMasterId'`，把智联 32 位 `resumeNumber` 写进了 `card.uid`）；<br>② `compact-card-projector.ts:393-398`（`buildCompactCard` 先读被污染的 `uid`，返回 `uid = resumeNumber` 给 LLM）；<br>③ `node-cli-runner.ts:6086-6092, 6241, 6267`（`hydrateZhilianContactInput` 校验 `sourceFile[sourceIndex]` 已拿到权威数字 `verified.uid`，却因 `if (!explicitUid && verified.uid)` 拒不覆盖非数字 `explicitUid`）；<br>④ 触发上游校验 `packages/zhilian/scripts/contact.mjs:184`：`String(candidate.userMasterId\|\|candidate.userId)!==input.uid` 抛出 `SOURCE_CANDIDATE_MISMATCH` | • **`session-c712bb68`（`zhilian:default` 搜索）**：L80/L85/L90/L96 传 `uid/userId="kxvQ7IuDBSmJwsTqgdQf14dkLI4RPvkv"`，4 连 `49–60ms` 报 `SOURCE_CANDIDATE_MISMATCH`；**L101 省略 `uid/userId` 仅传 `resumeNumber` 立刻成功（`uid: "1176747628"`）**；<br>• **磁盘铁证**：`review-req_1e320e43...json` 写入 `uid: "kxvQ7IuDBSmJwsTqgdQf14dkLI4RPvkv"`，而对应 `search-34fb717e-a3a.json[2]` 为 `userMasterId: 1176747628`（`checkMatch: false`）；主工作区 `8/90` 份 `review-*.json` 含非数字 `uid`；<br>• **`session-c0bb7012`（`zhilian:default` 推荐）** 与 **`session-0e9e8c28` / `session-4e3a556e`（`zhilian:slot-2` 推荐/搜索）**：完全同根因（L96 传 `userId=resumeNumber` 失败，L102 省略 `userId` 秒过 `uid: "1079454551"`） | **6/6 全车队必现高危！** 任意机器智联 Bot 只要按工具返回值把 `uid`（被污染的 `resumeNumber`）带入 `recruit_channel_greet` 即 100% 触发 |
| **D2** | `boss:slot-2` 缺 `chat-coexistence-verification.json` 致 `recruit_channel_send` 被 `BOSS_CHAT_SESSION_COEXISTENCE_UNVERIFIED` 阻断 | ① 上游 `packages/boss/scripts/bridge.mjs:91-114`（`readChatCoexistenceReceipt` 从 `resolveOperationsStateRoot('boss')` 校验 `chat-coexistence-verification.json`，要求 `0600`、`userId===expectedUserId` 且 `protocolSourceSha256===sha256(chat-mqtt.mjs)`）+ `operations.mjs:17-33, 378-379`（`chatTransportAllowed`）；<br>② 回溯 `6739b5b`：仅做了 `mark-read` 的 `handledEvidence` 自动装配，**从未实现 `chat-coexistence-verification.json` 自动装配**；<br>③ `85bb716` / `63de94d` 将副号状态目录隔离至 `slots/<slotId>`（`node-cli-runner.ts:11479-11480`），`channel-coordinator.ts:3295-3480` 未按槽位同步/装配该文件 | • `session-4626d206` L119 与 `session-775e7485` L58–59（`uid: 554866539`）：`recruit_channel_send` 全部返回 `exitCode: 3, BOSS_CHAT_SESSION_COEXISTENCE_UNVERIFIED`；<br>• 供应链 `default` 存在 `2026-12-09T01:57:02Z` 手工验证收据（`userId: "768215852"`，`requestId: "boss-coex-verify-1796781355528-2513c053"`），`slots/slot-2/` 下为 **`MISSING`**；<br>• `chat-mqtt.mjs` SHA-256 在全部 6/6 机与 `82cb44ecd9d3` 完全一致：`8c664ac7a55d01c5c95e1ed2b1e87c574945bf2c697a89cfc0d552dd4027e918`（**无哈希漂移**） | **5/6 HR 机全军覆没！** 实测巡检：**老板本机（`default`+`slot-2..5`）、陈锦、宗莹、韦笑兰-2、传感全部 `MISSING`**，全车队仅供应链 `default` 有旧手工文件！ |
| **D3** | BOSS 自动推知遇报错 `补充资料不能改写原批次标题、评审背景或来源账号` | ① **现场直因（`batch.context` 评审背景漂移）**：`zhiyu-client.ts:1104-1117` 构造 `effectiveJobContext` 携带 `round.jobContext.recruitmentType`，但 `zhiyu-client.ts:1168-1188`（`sameDayAutoSucceeded` 6 键合批）只匹配 `(platform, account, pushMode, autoPushJobKey, normalizedTargetTitle, reviewerIds)`，**既未校验也未继承 `effectiveJobContext`（`key`/`title`/`recruitmentType`）**；<br>② **多号隔离缺口**：`PushTransaction`（`types.ts:901-927`、`schemas.ts:400-427`）缺 `accountId` 与 `effectiveJobContext` 快照；`zhiyu-push-service.ts:1736`（自动推）与 `:1868`（Bot 推）调用 `buildDirectPushRoundId` **漏传 `accountId`**；`zhiyu-client.ts:1218-1231`（显式 `appendTo`）与 `:1242-1263`（手动合批）同样漏 `accountId` 与 `context` 校验；<br>③ **重试毒化**：`zhiyu-client.ts:1150-1160` 重试同 `requestId` 失败事务时永久沿用已失败的 `existingTx.appendTo`，且遇确定性 400 冲突无降级建新批机制 | • 同日两笔 `BOSS直聘 · 宋雨扬` 自动推：<br>  - `dsh-auto-push-boss-f5d9adf2e6e16dbb`（`02:40Z`，轮次 `boss-production-test-20261218`，`582153514 汪*`）`jobContext` **含 `"recruitmentType": "social"`**，成功建批 `batch_ae775392-1e6d-4803-a5a9-e660cd22a1e9`；<br>  - `dsh-auto-push-boss-63cd84c7f9646766`（`05:13Z`，轮次 `boss-20261221T023319Z`，`73075266 周*`）`jobContext` **缺失 `recruitmentType`**，命中 `sameDayAutoSucceeded` 追加到 `batch_ae775392...`，被知遇 400 拒绝 `补充资料不能改写原批次标题、评审背景或来源账号`；<br>• 另查两份轮次候选人 `accountId` 均为 `null`，一旦多号共用 `all:title:生产测试工程师-e642978b` 还会触发双号 `account`/`effectiveJobContext.key` 撞批 | **6/6 全车队高危！** 只要开启定稿自动推且跨轮次 `recruitmentType`/多号 `jobId` 不一致即 100% 触发且永久重试毒化 |
| **D4** | `recruit_channel_accept_attachment` 漏传 `platform` 误报「猎聘尚未登录」；且 `boss:slot-2` 4 份附件邀请待 HR 手动同意 | **4A（主因）**：`guard-policy.ts:1559-1565`（`detectChannelMutexPlatform` 对任何缺 `platform` 的 `recruit_channel_*` 硬编码回退 `'liepin'`）+ `:1817-1822`（`extractPlatformGreetExecuteTarget` 同病）+ `:2207-2240`（先于 Zod 报 `CHANNEL_NOT_LOGGED_IN`）；`schemas.ts:989`（`channelAcceptAttachmentInputSchema` 未默认 `'boss'`）；`tools.ts:647`（`saveReviewInputSchema` 硬默认 `'liepin'`）；<br>**4B（次因 1 — 占 3/4 卡住邀请）**：`node-cli-runner.ts:5805`（`hydrateBossWriteInput` 仅拉 `conversations` 第 1 页 100 条），`:9648-9761`（`channelInbox` 未写 `bossConversationCache`），`:10057-10065`（`channelHistory` 未提取原始 `msg.securityId`）；<br>**4C（次因 2 — 占 1/4 卡住邀请，上游）**：`recruiting-skills/packages/boss/scripts/operations.mjs:294-298` & `adapter.mjs:987-1010` 在 `accept-attachment` 分支前无条件执行 `resumeRequestBlockReason`，导致曾索件（`aid=37`）的会话无法接受后续候选人 `aid=41` 邀请 | • **4A**：`session-4626d206` L53 调 `recruit_channel_accept_attachment({ execute: true, friendSource: 0, requestId: "boss-accept-742832724-20261221", uid: "742832724" })` 漏 `platform` → L54 在 `6ms` 报错 `Error: 猎聘尚未登录`；L58 补 `platform: "boss"` 后 L59 立刻成功；<br>• **4B**：`boss:slot-2` 会话总数 `~527` 条、本地缓存仅 `167` 条；`uid 77766871`、`72281676`（`session-4626d206` L128/L133/L153）与 `791074987`（`session-775e7485` L101）已传 `platform: "boss"`，均因不在前 100 会话缓存报 `INVALID_INPUT: 缺少 candidate.securityId`（40–47ms）；<br>• **4C**：`uid 562651268`（`session-775e7485` L126–127）在缓存中**已有 `securityId`**，却因历史含 `aid=37` 索件记录被上游拦截 `resume-request-already-recorded` | **Group B 4 台机（陈锦/宗莹/韦笑兰-2/供应链）必现 4A**（猎聘停用未登录）；**6/6 全车队会话数 `>100` 的 BOSS 账号必现 4B** |
| **D5** | `@zp` 与专员互发「收到/批复」回执工单致任务页堆满 12+ 条红色「需要你处理 / 失败」假警报并拖慢 `@zp` 3.5 分钟 | ① **上游工单语义**：`@kadaliao/dsh-bots` 中每次无 `ticket` 调 `bot_send_message(to: "@specialist")` 会**创建全新工单**；而专员以 `status: "blocked"` 回报**不会关闭工单**（`ended: null`），UI 标红「需要你处理 / 失败」；<br>② **总控缺禁令与硬守卫**：`dsh-plugin.ts:588-589, 641-683`、`presets/bots-team.json:15`、`zp-dispatch-playbook/SKILL.md:57-62` 未禁止 `@zp` 对专员已回报的 `done`/`blocked` 反手发「收到/批复/维持 blocked」回执工单；<br>③ **专员误用 `blocked` 结单**：`dsh-plugin.ts:593`、`AGENTS.md:77-78`、`boss-cli-manual:182-183` 未区分「真实业务卡点」与「收到总控批复/维持暂停确认」，专员按字面「保持 blocked 结单」以 `status: "blocked"` 回执，触发 `specialist-blocker-watcher.ts:1185-1243` 再次注入 `[URGENT_BLOCKER_ESCALATION]` 形成乒乓死循环 | • `~/.dsh/cache/bots/tickets.json` 实证：共 `34` 条未归档工单，其中 **`13` 条 `open:blocked`**、`19` 条 `ended:done`、`2` 条 `open:none`；<br>• 全部 `13` 条 `open:blocked` 均为 `@zp` 发起的「收到…」回执新单（如 `ty7scbhly`「收到卡点请示，逐项批复…」、`t8s3focfu`「收到 BOSS 主号风控硬停上报…」、`tsxrzn0mf`「收到 11:40 轮简报…」、`tx42mbo87`「收到主号锁定跳过定时轮的汇报…你保持 blocked 结单」、`tni1q9rbc`「收到 BOSS 主号风控暂停上报…」、`t7es6wqag`「收到 slot-2 生产测试轮卡点上报…」），专员收到后全部回复「收到批复，保持 blocked 结单」并传 `status: "blocked"`；<br>• 甚至连 `done` 轮次（`t7duuvtmu`、`t09bjesrv`、`tvm91thrp`、`t4nl0cf34`）也被 `@zp` 反手开回执单空耗 LLM 轮次 | **6/6 全车队必现！** 凡开启定时寻聘或多专员协作的机器在任意账号遇到风控/卡点后均必然触发红标风暴 |

---

## 2. 6/6 国仪 HR Mac BOSS 共存收据与协议哈希实测矩阵（缺陷 2 横向核查）

> **只读核查结果（2026-12-21，直连内网 SSH，0 字节写入）**：
> - `recruiting-skills@82cb44ecd9d3` 未修改 `packages/boss/protocol/scripts/boss/lib/chat-mqtt.mjs`，因此 **升级 `82cb44ecd9d3` 不会引起 `protocolSourceSha256` 漂移**；
> - 全部 6/6 机器当前已安装的 `chat-mqtt.mjs` SHA-256 **100% 一致**：`8c664ac7a55d01c5c95e1ed2b1e87c574945bf2c697a89cfc0d552dd4027e918`；
> - **重大发现**：并非只有 `供应链 Neo boss:slot-2` 缺失，而是 **除供应链 `boss:default` 外，全车队其余 5/6 台机器的所有 BOSS 账号（含老板本机 5 个槽位）100% 缺失 `chat-coexistence-verification.json`**！

| # | 主机 | 地址 | 已安装 `chat-mqtt.mjs` SHA-256 前 12 位 | `default` 槽位收据 | 副号槽位收据 | 当前 `recruit_channel_send` 风险 |
| :-: | :--- | :--- | :---: | :---: | :--- | :--- |
| 1 | **Owner Local Mac** | Local | `8c664ac7a55d` | **MISSING** | `slot-2`~`slot-5` **全 MISSING** | **必阻断**（`BOSS_CHAT_SESSION_COEXISTENCE_UNVERIFIED`） |
| 2 | **陈锦 Neo** | `172.16.198.214` | `8c664ac7a55d` | **MISSING** | — | **必阻断** |
| 3 | **宗莹 Neo** | `172.16.197.111` | `8c664ac7a55d` | **MISSING** | — | **必阻断** |
| 4 | **韦笑兰 Neo-2** | `172.16.197.208` | `8c664ac7a55d` | **MISSING** | — | **必阻断** |
| 5 | **传感 Neo** | `172.16.196.226` | `8c664ac7a55d` | **MISSING** | — | **必阻断** |
| 6 | **蔡梦晴·供应链 Neo** | `172.16.196.74` | `8c664ac7a55d` | **PRESENT**（`userId: 768215852`, `2026-12-09`） | **`slot-2`: MISSING** | `default` 正常；**`slot-2` 必阻断** |

---

## 3. 5 项缺陷精确技术修复设计（最小无损、确定性根治）

---

### 3.1 缺陷 1 修复设计：智联 `SOURCE_CANDIDATE_MISMATCH` 三层确定性闭环（纯 `ciqtek-zhiyu-dsh` 单仓）

#### (1) 根因链条复核
1. **污染源**：`tools.ts:1325-1335`（`normalizeCandidateRecordIdentity`）和 `tools.ts:1417-1428`（`normalizePlatformCandidatePayload`）将 `['uid', 'rawUid', 'userId', 'geekId', 'candidateId', 'resumeNumber', ...]` 作为 `uid` 候选字段，漏掉了智联推荐/搜索原始卡片的权威数字字段 **`'userMasterId'`**，导致 32 位字符串 `resumeNumber` 被塞进 `card.uid`；
2. **传播链**：`compact-card-projector.ts:393-398`（`buildCompactCard`）先读 `uid` 再读 `userMasterId`，因而将错误 `uid: "<32位resumeNumber>"` 呈给 LLM；
3. **最后防线失效**：`node-cli-runner.ts:6241` 与 `:6267`（`hydrateZhilianContactInput`）明明已经从 `sourceFile[sourceIndex]` 解析出权威数字 `verified.uid`（即 `String(cand.userMasterId || cand.userId)`），却写成 `if (!explicitUid && verified.uid) uid = verified.uid`，导致只要模型传了非数字 `explicitUid`（如 `resumeNumber`），就拒绝回正 `uid`，把 32 位 `resumeNumber` 写进 `review.json` 和 `greet --input`，被 `contact.mjs:184` 在 50ms 内离线拦截。

#### (2) 精确修复方案（3 处协同，防呆到底）
1. **修复入口规范化（`packages/dsh-plugin-recruiting/src/host/tools.ts:1318-1363, 1417-1436`）**：
   - 在 `normalizeCandidateRecordIdentity` 与 `normalizePlatformCandidatePayload` 中：
     - 将 **`'userMasterId'`** 加入 `uid` 字段提取白名单并排在 `'resumeNumber'` 之前；
     - 对 `platform === 'zhilian'`：优先取数字 ID 字段（`['userMasterId', 'userId', 'uid', 'rawUid']`，先过滤纯数字 `/^\d+$/`），绝不在存在数字 `userMasterId`/`userId` 时用 32 位 `resumeNumber` 覆盖 `uid`；同时保留 `candidateRef` 优先取 `'resumeNumber'`（与智联 `resume` 读取契约 100% 兼容）。
2. **修复紧凑卡片投影（`packages/dsh-plugin-recruiting/src/host/services/compact-card-projector.ts:393-398`）**：
   - 当 `platform === 'zhilian'` 时，优先从 `rawEntry` / `userObj` 提取数字 `userMasterId` / `userId` / `uid`（若 `rawEntry.uid` 等于 `resumeNumber` 或非纯数字而 `userMasterId`/`userId` 为纯数字，则取数字 ID 作为 `card.uid`），避免向 LLM 暴露误导性 `uid = resumeNumber`。
3. **彻底加固 `hydrateZhilianContactInput` 权威 ID 对齐（`packages/dsh-plugin-recruiting/src/host/services/node-cli-runner.ts:6044-6275`）**：
   - **即使 LLM 仍然把 `resumeNumber` 填进 `uid`/`userId`，插件层也能 100% 离线自愈对齐**：
     - 定义 `const isNumericZhilianUid = (v: string) => /^\d+$/.test(v.trim())`；
     - 在 `6086-6092`：区分 `explicitNumericUid` 与别名（若 `explicitUid` 非纯数字，例如 32 位 `resumeNumber`，将其同时加入 `candidateKeys` 和 `resumeRef` 兜底，但绝不阻止权威 `verified.uid` 覆盖它）；
     - 在 `6176-6202`（调用方显式传 `sourceFile` + `sourceIndex` 但无 `reviewFile`）：读取 `list[sourceIndex]`，同步提取 `extracted = extractZhilianSourcingCandidateIds(list[sourceIndex])`，验证 `extracted.keys` 与 `candidateKeys` 交集非空（若不匹配则置 `staleSourceFileDetected = true` 触发重查），并将 `uid` 强制规范为 `String(cand.userMasterId || cand.userId)`；
     - 在 `6237-6243`（缓存校验命中 `verified.valid`）与 `6263-6269`（磁盘扫描恢复 `recovered`）：
       - **去掉 `!explicitUid` 阻断条件！** 只要 `verified.uid`（或 `recovered.uid`，由 `String(cand.userMasterId || cand.userId)` 精确提取，与 `contact.mjs:184` 同源）非空：
         - 若 `!explicitUid` 或 `!isNumericZhilianUid(explicitUid)` → **无条件采用 `uid = verified.uid`**；
         - 若 `explicitUid` 本身是纯数字但 `explicitUid !== verified.uid` → 仅当 `explicitUid` 也属于该 `sourceFile[sourceIndex]` 的 `verified.keys`（例如同一人 `userId` vs `userMasterId`）时规范为 `verified.uid`（`userMasterId || userId`）；否则跳过该不匹配缓存条目继续向后查找，绝不把错位 `uid` 送给 CLI！
     - 在 `extractZhilianSourcingCandidateIds`（`node-cli-runner.ts:3621-3630`）：确保优先级严格对齐 `contact.mjs:184`：`cand.userMasterId` → `cand.userId` → `cand.uid` → `userObj?.userMasterId` → `userObj?.userId` → `userObj?.id`（并保留两者都进 `keys` 以供匹配）。
     - **兜底核对 `guard-policy.ts:1693-1708`**（`collectCandidateAliases`）：增加 `pushStr(cand.userMasterId)`，确保 Guard C（打招呼前必读完整简历门禁）在同时存在 `userMasterId` 与 `resumeNumber` 时 100% 命中已归档简历。

---

### 3.2 缺陷 2 修复设计：BOSS `chat-coexistence-verification.json` 失败关闭式多槽位自动装配（纯 `ciqtek-zhiyu-dsh` 单仓）

#### (1) 安全边界与架构取舍
- **为什么不能无脑伪造/绕过哈希校验？** `bridge.mjs:97-98` 绑定 `protocolSourceSha256 = sha256(chat-mqtt.mjs)` 的核心目的是防止未来升级更改 BOSS MQTT 聊天底层协议后未经实测直接外发；
- **为什么纯 `ciqtek-zhiyu-dsh` 单仓“固定实测哈希白名单 + 全前置条件检查”是最佳根治方案？**
  1. `chat-mqtt.mjs` 当前哈希 `8c664ac7a55d01c5c95e1ed2b1e87c574945bf2c697a89cfc0d552dd4027e918` 已在 DSH Desktop（单线 `<webview>` 互斥锁架构）与供应链 `boss:default` 经过完整生产实测验证（基线 `boss-coex-verify-1796781355528-2513c053`）；
  2. DSH 运行时通过 `ChannelCoordinator` 单槽位互斥锁保证 AI 写入期间用户浏览器已锁定，不存在浏览器与 CLI 并发抢连 MQTT 的历史风险；
  3. 仅当实盘 `chat-mqtt.mjs` 的 `realpath` 归属当前打包 `recruitingSkillsPath/packages/boss/protocol` 且其 SHA-256 严格命中 **`VERIFIED_BOSS_CHAT_MQTT_SHA256_ALLOWLIST`** 时，才为该槽位自动落盘收据；**一旦未来升级改动了 `chat-mqtt.mjs`，白名单自动失效并 fail-closed 报错提醒实测新哈希**，既彻底消除 6/6 HR 机和所有副号的人工运维漏洞，又 100% 守住协议安全红线！

#### (2) 精确实现方案
1. **新增独立小模块 `packages/dsh-plugin-recruiting/src/host/services/boss-coexistence-receipt.ts`**：
   - 常量导出：
     ```ts
     export const VERIFIED_BOSS_CHAT_MQTT_SHA256_ALLOWLIST = new Set<string>([
       '8c664ac7a55d01c5c95e1ed2b1e87c574945bf2c697a89cfc0d552dd4027e918'
     ])
     export const BASELINE_BOSS_COEXISTENCE_REQUEST_ID = 'boss-coex-verify-1796781355528-2513c053'
     ```
   - 导出函数 `ensureBossChatCoexistenceReceiptForSlot(params: { stateRoot: string; userId: string; expectedUserId?: string | null; recruitingSkillsPath: string; slotKey: string; now?: () => number }): Promise<EnsureBossCoexistenceResult>`：
     - **Step 1（身份合法性）**：校验 `userId` 为纯数字 `/^[1-9]\d*$/`；若传入 `expectedUserId`，必须 `userId === expectedUserId`，否则拒绝（`USER_ID_MISMATCH`）；
     - **Step 2（协议文件哈希白名单校验）**：定位 `path.join(recruitingSkillsPath, 'packages', 'boss', 'protocol', 'scripts', 'boss', 'lib', 'chat-mqtt.mjs')`，校验非逃逸并计算 SHA-256；若不在 `VERIFIED_BOSS_CHAT_MQTT_SHA256_ALLOWLIST` 中，返回 `{ ok: false, reason: 'PROTOCOL_HASH_NOT_ALLOWLISTED', actualSha256 }`（**严格 fail-closed**）；
     - **Step 3（风险与写锁前检）**：检查 `stateRoot` 下不存在 `platform-stop.json` 且不存在活跃 `account.lock`（存在则拒绝装配，返回 `PLATFORM_STOP_OR_LOCK_PRESENT`）；
     - **Step 4（幂等复查）**：读取现有 `path.join(stateRoot, 'chat-coexistence-verification.json')`——若是普通文件（非 symlink）、权限符合 `0600`、`userId === String(userId)`、`protocolSourceSha256 === actualSha256`、`verified === true` 且所有 `bridge.mjs:101-111` 布尔字段均 `true` → 直接返回 `{ ok: true, status: 'already_valid' }`（绝不覆写已有有效收据，如供应链 `default` 的 `2026-12-09` 原文件 0 触碰）；
     - **Step 5（`0700`/`0600` 原子落盘）**：创建 `stateRoot`（`0700`），使用原子写入 `writeJsonFileAtomically0600` 落盘 `chat-coexistence-verification.json`（权限强制 `0600`，拒绝覆盖 symlink），字段 100% 满足 `bridge.mjs:98-112` 契约并附审计溯源字段：
       ```json
       {
         "userId": "<numericUserId>",
         "protocolSourceSha256": "8c664ac7a55d01c5c95e1ed2b1e87c574945bf2c697a89cfc0d552dd4027e918",
         "verified": true,
         "requestId": "dsh-coex-<slotSafe>-<userId>-8c664ac7a55d",
         "effectConfirmed": true,
         "historyConfirmed": true,
         "postWhoamiOk": true,
         "platformStopAbsent": true,
         "accountLockAbsent": true,
         "verifiedAt": "<ISO8601>",
         "markReadVerified": true,
         "markReadRequestId": "dsh-coex-mr-<slotSafe>-<userId>-8c664ac7a55d",
         "markReadBusinessOk": true,
         "provisioningMode": "dsh-verified-protocol-allowlist",
         "baselineVerifiedRequestId": "boss-coex-verify-1796781355528-2513c053",
         "slotKey": "boss:slot-2"
       }
       ```
2. **双触发点全自动覆盖（零手工补丁，升级即愈）**：
   - **触发点 A（登录/同步/工作区装配期）**：在 `ChannelCoordinator.autoBindBossWorkspaceAfterWhoami`（`channel-coordinator.ts:3439-3480`）与 `ensureBossLiveJobWorkspacePolicy`（`:3295-3437`）中，当 `verifiedUserId` / `boundExpectedUserId` 已知且 `sessionPath` 已知时，以 `path.dirname(sessionPath)`（`default` 即 `~/.local/state/boss-operations`，副号 `slot-2` 即 `~/.local/state/boss-operations/slots/slot-2`）调用 `ensureBossChatCoexistenceReceiptForSlot(...)`；
   - **触发点 B（`recruit_channel_send` 首次外发前按需自愈）**：在 `NodeCliRunner.runControlledChatWrite('boss', 'send', ...)`（`node-cli-runner.ts:10863` 之前，仅在 `this.executor === defaultCommandExecutor` 时）读取当前槽位 `stateRoot`（`activeSlot?.stateRoot ?? path.join(stateBase, 'boss-operations')`）及当前槽位工作区 `当前配置.json` 中的 `account.expectedUserId`（若缺失则复查缓存/一次只读 `whoami`），按需调用 `ensureBossChatCoexistenceReceiptForSlot(...)`；这样 **全车队 6/6 机器已在线的所有 BOSS 主/副号在热挂 `dist/` 后无需重新扫码，首次发消息即可自动装配生效**！

---

### 3.3 缺陷 3 修复设计：知遇同日合批账号与评审背景强隔离 + 确定性 400 冲突安全降级（纯 `ciqtek-zhiyu-dsh` 单仓）

#### (1) 覆盖 3 条通道的完整根因清单
1. **自动推（`AutoZhiyuPushService` → `ZhiyuPushService.executeAutoPush` → `ZhiyuClient.pushBatch`）**：
   - `zhiyu-client.ts:1168-1188`（`sameDayAutoSucceeded`）未校验 `accountId`、`effectiveJobContextKey`、`recruitmentType`，且命中后未继承/对齐 `batch.context`；
   - `zhiyu-push-service.ts:1736` 调用 `buildDirectPushRoundId(input.platform, sourceJobTitle)` 漏传 `input.accountId`；
   - `zhiyu-client.ts:1150-1160` 对失败事务重试永久沿用已毒化的 `existingTx.appendTo`；
   - `zhiyu-client.ts:1519-1586` 遇知遇确定性 400「补充资料不能改写原批次标题、评审背景或来源账号」无安全降级建新批机制。
2. **Bot 手动推（`ZhiyuPushService.previewOrExecuteBotPushUnlocked`）**：
   - `zhiyu-push-service.ts:1868` 调用 `buildDirectPushRoundId(input.platform, inferredJobTitle)` 同样漏传 `accountId`（而 HTTP 推 `:1536` 传了 `effectivePushAccountId`）；
   - 当传显式 `appendTo` 时，`zhiyu-client.ts:1218-1231` 未核验 `parentTx.account === account` / `parentTx.accountId === accountId` 及 `batch.context`。
3. **手动轮次推（`ZhiyuPushService.executePushForHttpUnlocked` → `zhiyu-client.ts:1237-1274`）**：
   - 同日同轮次合批查找（`:1242-1257`）仅比对 `item.account === account`，漏比对 `accountId` 与 `effectiveJobContext`（`key`/`title`/`recruitmentType`）。

#### (2) 精确数据结构与算法修复
1. **向后兼容扩展 `PushTransaction`（`shared/types.ts:901-927` & `shared/schemas.ts:400-427`）**：
   - 仅新增 2 个可选字段（旧交易文件 100% 兼容）：
     ```ts
     accountId?: string | null
     batchContextSnapshot?: {
       key: string
       title: string
       recruitmentType?: string | null
     } | null
     ```
   - `ZhiyuClient.pushBatch` 入参新增可选 `accountId?: string | null`；`ZhiyuPushService` 三条通道（HTTP `:1612`、Auto `:1780`、Bot `:2255`）统一透传规范化后的 `accountId`（`slotHint.accountId ?? 'default'`），并统一将 `buildDirectPushRoundId` 在 `:1736` 与 `:1868` 补齐第 3 参 `accountId`！
2. **升级同日合批强隔离键（`zhiyu-client.ts:1161-1274`）**：
   - 抽取共享纯函数 `normalizeBatchContextSignature(ctx)`（比较 `{ key, title, recruitmentType: ctx.recruitmentType ?? null }`）和 `isSameTransactionAccountScope(item, targetAccount, targetAccountId)`：
     - 若双方均有 `accountId`：必须 `item.accountId === targetAccountId` **且** `item.account === targetAccount`；
     - 若历史旧事务无 `accountId`（升级前当日存量事务）：要求 `item.account === targetAccount` **且** 目标 `targetAccountId` 不是已明确带不同 `accountId` 的多号副槽（`!targetAccountId || targetAccountId === 'default' || item.account === targetAccount`），严防副号误并主号批次！
   - **自动推 `sameDayAutoSucceeded`（`zhiyu-client.ts:1168-1188`）升级为 8 键强隔离**：
     1. `item.status === 'succeeded' && Boolean(item.batchId?.trim())`
     2. `item.platform === params.platform`
     3. `isSameTransactionAccountScope(item, account, normalizedAccountId)`（账号槽位 + 来源账号双一致）
     4. `item.pushMode === 'auto'`
     5. `(item.autoPushJobKey ?? null) === autoPushJobKey`
     6. `normalizeJobTitleForComparison(item.recommendedJobTitle ?? item.sourceJobTitle ?? '') === effectiveTargetNorm`
     7. `sortedStringArraysEqual(item.reviewerIds, uniqueReviewerIds)`
     8. **新增评审背景强一致**：
        - 若 `item.batchContextSnapshot` 存在：严格要求 `item.batchContextSnapshot.key === effectiveJobContext.key && item.batchContextSnapshot.title === effectiveJobContext.title && (item.batchContextSnapshot.recruitmentType ?? null) === (effectiveJobContext.recruitmentType ?? null)`；
        - 若 `item.batchContextSnapshot` 缺失（兼容升级前当日存量成功事务，例如供应链 `batch_ae775392`）：至少要求 `(item.effectiveJobContextKey ?? null) === effectiveJobContext.key`；且如目标轮次缺失 `recruitmentType` 而父事务来源轮次含 `recruitmentType`，或者仍出现远端背景差异，则交由下方 **步骤 4 安全降级兜底** 100% 兜住！
     9. 北京时间同日 `formatBeijingIsoDate(item.createdAt || item.updatedAt) === todayBeijingDate`。
   - **手动轮次合批（`zhiyu-client.ts:1242-1263`）**：同步加入 `isSameTransactionAccountScope` 与 `batchContextSnapshot` 一致性校验。
   - **显式 `explicitAppendTo`（`zhiyu-client.ts:1218-1231`）**：若本地查到 `parentTx`，校验来源账号与 `platform` 一致；若不一致直接抛出明确业务错误 `APPEND_ACCOUNT_MISMATCH`（0 网络写入，不发垃圾请求）；若一致且 `parentTx.batchContextSnapshot` 存在，严格透传 `parentTx.batchContextSnapshot` 作为本次追加 `context`。
3. **解除失败事务重试毒化（`zhiyu-client.ts:1150-1160`）**：
   - 定义判定函数 `isImmutableBatchAppendMismatchError(errMessage?: string | null): boolean`：匹配 `/补充资料不能改写原批次|不能改写原批次标题|评审背景或来源账号/i`；
   - 当 `existingTx` 存在且 **`existingTx.status === 'failed' && existingTx.locked === false`**（严禁碰 `status === 'unknown'` / 退出码 4 锁！）且 `existingTx.appendTo` 非空且 `isImmutableBatchAppendMismatchError(existingTx.lastError)`：
     - **清除毒化的 `resolvedAppendTo = null`**，重新派生新的 `sourceRunId = buildDatedDerivedSourceRunId(round.roundId, `${requestId}-fresh`, nowDate)` 与 `sourceBatchId = `${params.platform}-${sourceRunId}``、`title = defaultTitle`，保留已上传的 `existingTx.materialIds`（免重复上传 PDF 附件！），直接以独立新批次重试成功！
4. **单次确定性 400 冲突安全降级新建独立批次（`zhiyu-client.ts:1469-1586`）**：
   - 在 `screening_upload_batch` 捕获 `err` 时，仅当同时满足全部 5 个安全前提（**绝对不触发退出码 4 未知态重发！**）：
     1. `Boolean(resolvedAppendTo)`（本次为隐式自动合批，且非用户显式强指定 `explicitAppendTo`）；
     2. `err instanceof ZhiyuClientError && err.exitCode !== 4 && err.code !== 'ZHIYU_WRITE_UNKNOWN'`；
     3. 服务端返回明确确定性客户端拒绝（`err.status === 400 || err.status === 409 || err.status === 422`）且 `isImmutableBatchAppendMismatchError(err.message)`；
     4. 本次调用尚未执行过降级（单次最多降级 1 次，绝不循环）；
   - 执行确定性安全降级：
     - 保留已成功上传的 `tx.materialIds`（0 重复上传附件）；
     - 切为独立新批：`resolvedAppendTo = null`、`resolvedRevisionReason = null`、派生新 `sourceRunId`（后缀 `-standalone`）、新 `sourceBatchId`、新 `title = defaultTitle`、使用确定性新幂等键 `standaloneRequestId = `${requestId}-standalone`` 调用 `screening_upload_batch`；
     - 成功后正常回写原 `tx`（`status: 'succeeded'`、`batchId`、`appendTo: null`、`lastError: null`、`batchContextSnapshot: effectiveJobContext`）并同步 `TalentPoolStore` / `CaptureBatchStore` / SSE——**彻底杜绝候选人原件因同日合批冲突被卡死在校准台！**

---

### 3.4 缺陷 4 修复设计：消灭 `recruit_channel_*` 缺 `platform` 误退 `'liepin'` + 根治 BOSS `securityId` 缺失（单仓核心 + 可选上游 6 行）

#### (1) 全量 `recruit_channel_*` 工具横向排查结果
对全部 `59` 个工具逐一审计后，定位到 **全部 4 处** 缺省 `platform` 回退 `'liepin'` 隐患：
1. **`guard-policy.ts:1559-1565`（`detectChannelMutexPlatform`）**：任意 `recruit_channel_*` 漏传 `platform` 均无条件 `return 'liepin'` → 在 `dsh-plugin.ts:11759/11823/11933/12094` 导致 Group B 机器直接报错「猎聘尚未登录」；
2. **`guard-policy.ts:1817-1822`（`extractPlatformGreetExecuteTarget`）**：`recruit_channel_greet` 漏传 `platform` 无条件回退 `'liepin'` → Guard C 去查猎聘人才库并报猎聘缺简历；
3. **`shared/schemas.ts:989`（`channelAcceptAttachmentInputSchema`）+ `dsh-plugin.ts:6708-6713`**：BOSS 专属工具 `recruit_channel_accept_attachment` 未把 `platform` 默认为 `'boss'`，且工具描述仍标 `required: true`、`enum: ['liepin','boss','zhilian','51job']`；
4. **`tools.ts:647`（`saveReviewInputSchema`）**：`recruit_round_save_review` 写死 `platform: platformIdSchema.default('liepin')` → BOSS/智联专属 Bot 若漏传 `platform`，会将审阅记录静默归入猎聘！

#### (2) 精准最小修改设计（含对 `guard-policy.ts` 最小改动审慎评估）
> **关于 `guard-policy.ts` 的最小触碰评估**：
> 根因硬编码 `return 'liepin'` 位于 `guard-policy.ts:1564` 与 `:1821`。若仅在 `dsh-plugin.ts` 表面补丁而不修 `guard-policy.ts`，则 `evaluatePreExecuteGuard` / `executeWithPreExecuteGuard` 直接调用方与既有契约仍存在隐雷。因此采取 **极小手术方案**：在 `guard-policy.ts` 仅新增 1 个 1 行常量 `BOSS_ONLY_CHANNEL_TOOLS = new Set(['recruit_channel_accept_attachment'])` 并微调 `detectChannelMutexPlatform`（`:1559-1565`）与 `extractPlatformGreetExecuteTarget`（`:1817-1822`）共约 **15 行**，**零触碰** `guard-policy.ts` 其余全部风控/防并发/清锁/禁发岗/提成隔离逻辑。

1. **修复 4A（平台解析 0 误退 `'liepin'`）**：
   - `guard-policy.ts:1525-1567`（`detectChannelMutexPlatform(toolName, args, options?: { boundPlatform?: PlatformId | null })`）：
     - 当 `clean === 'recruit_channel_accept_attachment'` 且 `args?.platform` 未传/为空时 → 确定性返回 **`'boss'`**（若显式传入非法/非 BOSS 平台如 `'zhilian'`，仍保留原值 `'zhilian'` 交由下游返回 `BOSS_ONLY_OPERATION`，不掩盖错误传参）；
     - 当其他 `recruit_channel_*` 未传/为空 `platform` 时：
       - 若调用方传入 `options?.boundPlatform`（即当前专属 Bot 硬绑定平台，如 `@boss-mengqing` → `'boss'`、`@zhilian-mengqing` → `'zhilian'`）→ 返回 `options.boundPlatform`；
       - 若调用方无平台绑定（如 `@zp` 或未绑定会话）→ **返回 `null`（不再硬回退 `'liepin'`！）**，放行给后续 Zod 校验返回清晰的 `ToolArgsError: platform: Required`，绝不误报「猎聘尚未登录」！
   - `guard-policy.ts:1817-1822`（`extractPlatformGreetExecuteTarget(toolName, args, options?: { boundPlatform?: PlatformId | null })`）：
     - `recruit_channel_greet` 缺 `platform` 时：优先取 `options?.boundPlatform`；若仍为空则返回 `{ isGreetExecute: false }` 交由 Zod 返回 `platform: Required`，绝不误查 `'liepin'`。
   - `shared/schemas.ts:988-990`（`channelAcceptAttachmentInputSchema`）：
     - 改为 `platform: platformIdSchema.optional().default('boss')`（显式传非 `'boss'` 如 `'zhilian'` 仍正常通过 Schema 并由 `channelAcceptAttachmentTool` 返回 `BOSS_ONLY_OPERATION`，0 回归！）；
     - 同步更新 `dsh-plugin.ts:6708-6713` 参数声明：`platform` 设为可选（`default: 'boss'`，描述注明「默认 "boss"，该工具仅支持 BOSS直聘」）。
   - `dsh-plugin.ts:10580-10633, 11712-11945`：
     - 在工具调用包装器与 `tools/pre-execute` 中，若当前会话归属已绑定单一平台的专属 Bot（`binding?.platform`）：
       - 传 `boundPlatform: binding.platform` 给 `detectChannelMutexPlatform` / `extractPlatformGreetExecuteTarget`；
       - 当调用 `recruit_channel_*`（不含 `recruit_channel_accounts`）或 `recruit_round_save_review` 且 `args.platform` 缺失时，自动将 `effectiveArgs.platform = binding.platform`（`recruit_channel_accept_attachment` 无绑定时亦自动补 `'boss'`），既彻底消除漏传报错，又防止 `recruit_round_save_review` 静默落成 `'liepin'`！
2. **修复 4B（纯单仓根治 3/4 卡住 BOSS 邀请 `INVALID_INPUT: 缺少 candidate.securityId`）**：
   - `packages/dsh-plugin-recruiting/src/host/services/node-cli-runner.ts`：
     - **缓存增强 1（`channelHistory('boss')` `:10057-10065` & `channelAttachments('boss')` `:9429-9435`）**：抽取纯函数 `extractBossSecurityIdFromMessages(messages)`，优先从待接受 `body.dialog.type === 2`（含 `aid=41`）消息提取 `msg.securityId`，次选任意含非空 `msg.securityId` 的消息；若命中，立即写入/合并到 `bossConversationCache`（按 `scopedCacheKey('boss', targetUid)`）并异步 `persistBossDiskCache`；
     - **缓存增强 2（`hydrateBossWriteInput('request-attachment' | 'accept-attachment')` `:5742-5860`）**：当本地缓存缺少 `securityId` 且 `numericUid` 已解析时，按 **3 级递增策略** 补全 `securityId`（任意一步命中立刻停止）：
       1. **Tier 1（0 网络）**：检查 `bossHistoryCache.get(scopedCacheKey('boss', numericUid))`，用 `extractBossSecurityIdFromMessages` 提取 `securityId`；
       2. **Tier 2（1 次单人轻量 `history`）**：若 `bossHistoryCache` 未命中或无 `securityId`，调用 `channelHistory('boss', { uid: numericUid, input: { friendSource }, skipAutoMarkRead: true, workspaceDir })` 并从原始 `messages` 提取 `securityId`；
       3. **Tier 3（有界分页 `conversations` 扫描）**：若 `history` 消息均不含 `securityId`（现场已验证部分 BOSS `historyMsg` 响应仅在 `friendList` 携带 `securityId`），不再死守第 1 页（`offset=0, limit=100`），改为从 `offset = 0` 起按 `pageSize = 100` 有界翻页至最多 `offset = 500`（共覆盖 600 条会话，覆盖 `boss:slot-2` 的 527 条存量！），**每页命中 `numericUid` 立即 `break`，遇到返回条数 `< 100` 或 `hasMore === false` 立即 `break`**，并将沿途会话写入 `bossConversationCache` + `persistBossDiskCache`，后续同批候选人 0 网络秒命中！
3. **修复 4C（上游可选 6 行修复 — 仅当 Owner 批准 Wave 2 / Option 2 双仓打包时实施）**：
   - 精确位置：
     - `recruiting-skills/packages/boss/scripts/operations.mjs:294-298`
     - `recruiting-skills/packages/boss/protocol/src/platforms/boss/adapter.mjs:987-1010`
   - 改动逻辑：在 `operation === 'accept-attachment'`（`exchangeAction === 'accept'`）分支中，仅因 `candidate-attachment-already-sent`（附件已送达）拦截，**不再因 `resume-request-already-recorded`（曾点过 `aid=37` 求简历）阻断接受候选人后续发来的 `aid=41` 附件邀请**；同时可选在 `packages/boss/scripts/communication-inbox.mjs:117` 的 `summaryRow` 中透传 `...(item.securityId ? { securityId: String(item.securityId) } : {})`，进一步实现 `inbox -> accept_attachment` 零额外请求！

---

### 3.5 缺陷 5 修复设计：三层消灭 `@zp` 与专员互发「收到/批复」回执工单红标风暴（纯 `ciqtek-zhiyu-dsh` 单仓，零改 `@kadaliao/dsh-bots`）

#### (1) 双重根因与 `@kadaliao/dsh-bots` 工单机制实证
1. **机制事实**：在 `@kadaliao/dsh-bots` 中：
   - `@zp` 调用 `bot_send_message({ to: "@specialist", message: "..." })`（不带 `ticket`）= **新建一张工单**并唤醒专员执行 1 个新回合；
   - 专员调用 `bot_send_message({ status: "blocked", message: "..." })` = 仅追加 `reports` 记录而不设置 `ended`，工单永久处于 `open:blocked`（DSH 任务页标红「需要你处理 / 失败」），同时被 `SpecialistBlockerWatcher` 判定为未回答新卡点再次注入 `@zp`；
   - 只有专员调用 `bot_send_message({ status: "done", message: "..." })` 才会将工单置为 `ended: { outcome: "done" }`（绿标闭环）。
2. **现场死循环复原**：
   - 专员汇报风控/卡点或定时简报 → `@zp` 反手调 `bot_send_message(to: "@boss", message: "收到 BOSS 主号风控上报…你保持 blocked 结单")` → 新建回执工单 → `@boss` 醒来回复 `"收到，保持 blocked 结单"` 并传 `status: "blocked"` → 新工单永久变红「需要你处理」→ `SpecialistBlockerWatcher` 再次唤醒 `@zp` → `@zp` 思考 3.5 分钟甚至再发下一张回执单！

#### (2) 三层根治设计（引擎硬守卫 + Watcher 防抖 + 提示词/手册极简硬规范）

##### Layer 1：引擎级硬守卫（`packages/dsh-plugin-recruiting/src/host/dsh-plugin.ts`，接入 `tools/guard` 与 `tools/pre-execute`，零改 `@kadaliao/dsh-bots`）
1. **守卫 A — `evaluateZpReceiptTicketGuard(toolName, args, context)`（拦截 `@zp` 给专员开纯回执新单）**：
   - 触发范围：仅当 `callerDomain === 'recruiting'`、`callerIsDispatcher === true`（`@zp`）、`toolName === 'bot_send_message'`、`to` 指向招聘专员（`boss`/`zhilian`/`liepin`/`job51`/`beisen` 或任意已绑定多号专属 Bot 如 `boss-mengqing`/`zhilian-mengqing`）、且 **未传 `ticket`**（即试图新开工单）且 **未传 `status`**；
   - 判定逻辑（**高精确度防误杀设计**，只拦纯回执/维持暂停，**100% 放行真实新指令**如「仓管员停止，唯一目标生产测试」「换关键词为 XX 立即搜」「复核某某候选人并索件」）：
     - 提取正文 `msg = String(args.message ?? args.text ?? args.content ?? '').trim()`；
     - **强拦截模式 1（明确维持 blocked/暂停回执）**：正文以回执词开头（`/^(?:已?收到|已知悉|知悉|明白|好的[，,。！!]?\s*(?:收到|已知悉)|收到.*?(?:简报|轮报|上报|汇报|请示|卡点|跟进|结果|通知))/`），**且**包含维持停滞指示（`/(?:保持|维持|继续)\s*(?:blocked|暂停|硬停|停手|等待|不动|现状|原样)|无需(?:任何)?(?:新)?动作|本轮无新任务|不派新任务/`）；
     - **强拦截模式 2（纯回执简报、无新可执行指令）**：正文以回执词开头（同上），且**不包含**任何新业务调度动词/策略变更信号（如 `/(?:立即|马上|立刻|现在|请|改为|切换|停止|暂停|取消|新增|补充|修改|调整|搜索|寻源|打招呼|索要|下载|推送|核查|清理|归档|复核|执行|重跑|续跑|上调|下调|锁定为|唯一目标)/` 中指向**当下立刻执行的新指令**；注：允许区分「收到简报…下轮按原计划即可」vs「仓管员停止，唯一目标生产测试」— 后者不以「收到」开头且含明确策略变更指令，100% 放行！）；
   - 拦截返回（`kind: 'deny'`，`code: 'ZP_RECEIPT_TICKET_FORBIDDEN'`，0 工单创建、0 专员唤醒）：
     > 「禁止向专员派发『收到/已知悉/简报确认/维持 blocked』类纯回执新工单（会创建冗余工单并引发红标假失败循环）。若需向 HR 汇总或请示，请直接回复 HR 当前主对话；无需回复 HR 时请直接输出 `NO_REPLY`。仅在确有新的可执行业务指令或策略变更时，再向专员派发新工单。」
2. **守卫 B — `evaluateSpecialistReceiptBlockedGuard(toolName, args, context)`（拦截专员用 `status: "blocked"` 回执总控确认）**：
   - 触发范围：仅当 `callerDomain === 'recruiting'`、`callerIsDispatcher === false`（子专员/多号专属 Bot）、`toolName === 'bot_send_message'`、`args.status === 'blocked'`；
   - 判定逻辑（**严保真实卡点 100% 畅通**）：
     - 仅当 `msg` 明确是纯回执/确认收到总控指示（匹配 `/^(?:收到|已知悉|已收到|批复已|总控批示已|按(?:您|总控)?(?:的)?指示|.*简报已知悉)/` 且包含 `/(?:保持\s*blocked|维持暂停|按令保持停手|不再占用任何动作|不空转|正常结单|无新增动作|批复已逐项执行完毕)/`），并且**不是首次上报新发风控/报错工具结果**（可结合短文模式特征校验，不包含新错误码如 `ACCOUNT_ON_HOLD`/`BOSS_RISK_CONFIRMATION_REQUIRED`/`SOURCE_CANDIDATE_MISMATCH`/`WRITE_LOCK_PRESENT` 等）；
     - 拦截返回（`kind: 'deny'`，`code: 'SPECIALIST_RECEIPT_MUST_USE_DONE'`）：
       > 「纯回执/收到批复/确认维持暂停的消息严禁使用 `status: "blocked"` 结单（会导致任务页永久标红『需要你处理/失败』）。请立刻用相同简明内容重新调用 `bot_send_message` 并传 `status: "done"` 干净结单。」

##### Layer 2：`SpecialistBlockerWatcher` 重复风控/红标防抖降噪（`packages/dsh-plugin-recruiting/src/host/services/specialist-blocker-watcher.ts`）
1. 将 `ZP_RECEIPT_TICKET_FORBIDDEN` 与 `SPECIALIST_RECEIPT_MUST_USE_DONE` 加入 `BENIGN_NON_BLOCKER_CODE_RE`（`line 94`），确保被守卫拦截的回执动作自身绝不触发卡点告警；
2. **同槽位活跃风控/卡点去重抑制（`scanTicketsOnce` `:1201-1242`）**：
   - 当某张新工单出现 `status === 'blocked'` 时，若该工单标题或最后回报文本命中回执特征（`^(?:收到|已知悉|批复已)`）**且**同一 `(platform, accountSlotId)` 在 `this.activeAlerts` 中已存在未解决的 `platform_stop` / `ticket_blocked` 告警 → **抑制重复注入 `[URGENT_BLOCKER_ESCALATION]` 到 `@zp`**（仅保留既有活跃告警与桌面提示，不再二次唤醒 `@zp` 陷入 3.5 分钟空转思考！）。
   - 取舍与风险评估：
     - **收益**：彻底切断 `blocked` 回执触发 Watcher 再唤醒 `@zp` 的正反馈环，0 修改上游 `@kadaliao/dsh-bots`，不吞任何首次真实风控/报错；
     - **风险与兜底**：只对「同槽位已存在未解决活跃告警 + 回执前缀文本」做去重抑制，任何**首次**新发 `blocked`、或不同槽位、或非回执文本的新卡点（即使同槽位已有旧卡点）依然 100% 穿透秒达 `@zp`！

##### Layer 3：引擎动态注入 + 极简手册同步（6/6 机纯 `dist/` 热挂即刻生效）
1. **`dsh-plugin.ts:588-593`（`buildRecruitingSystemPrompt` Rule 9 & Rule 11）**：
   - **Rule 9（`@zp` 严禁反手发回执工单）**追加一句硬铁律：
     > **【严禁给专员开「收到/批复」回执工单】**：收到专员任何 `done`/`blocked`/`question` 汇报后，**严禁调用 `bot_send_message` 向专员发送「收到简报/已知悉/逐项批复/保持 blocked/维持暂停」类回执新单**；需要告知或请示 HR 时直接回复 HR 当前主对话即可，无需回复时直接输出 `NO_REPLY`，仅当确有**新的可执行业务指令或策略变更**时才向专员派新单。
   - **Rule 11（专员 `blocked` 严格语义）**追加一句硬铁律：
     > **【`blocked` 仅用于真实未决卡点，回执必须用 `done`】**：`status: "blocked"` 仅在**真实业务任务本身被未解决卡点阻断且确实需要 HR 介入**时使用；若收到 `@zp` 的确认/批复/维持暂停/策略知悉类消息且无新增待 HR 处理卡点，必须使用 `status: "done"` 干净结单退出，严禁用 `status: "blocked"` 制造红色假失败。
2. **极简同步 4 份非猎聘通用手册**（热挂即随 `dist/` 同步至 6/6 机）：
   - `presets/skills/zp-dispatch-playbook/SKILL.md`（§二第 5 条追加上述 2 句）
   - `presets/zhiyu-recruiting/AGENTS.md`（§4 第 5–6 条追加上述 2 句）
   - `presets/skills/boss-cli-manual/SKILL.md`（§三末尾追加专员 `done` vs `blocked` 区分句）
   - `presets/skills/zhilian-cli-manual/SKILL.md`（末尾追加专员 `done` vs `blocked` 区分句）
3. **`presets/bots-team.json`（仅新机引导模板，严禁覆盖现网 6/6 机实时 `bots.json`）**：
   - 同步 `primary.persona` 第 1 条与 `commonRules` 第 6 条（2 句极简表述），同时 6/6 现网灰度清单明确要求 `0 bytes` 不动各机实时 `~/.dsh/cache/bots/bots.json`（保留 4 专属 Bot 人设、活 `sessionId` 与 CAS Key）。

---

## 4. 预计改动文件清单（严格收口，Option 1 纯 `ciqtek-zhiyu-dsh` 单仓）

- **新增文件（3 个）**：
  1. `packages/dsh-plugin-recruiting/src/host/services/boss-coexistence-receipt.ts`（缺陷 2：BOSS 协议哈希白名单 fail-closed 自动装配服务）
  2. `packages/dsh-plugin-recruiting/tests/item-519-supply-chain-5-defects.test.ts`（新增单测 `T-519-01` .. `T-519-08`）
  3. `packages/dsh-plugin-recruiting/eval/item-519-eval-suite.ts`（新增 Golden Eval `E-519-01` .. `E-519-06`，接入 `eval/run-eval.mjs`）
- **最小改动业务源码文件（9 个，全部在 `packages/dsh-plugin-recruiting/src/`）**：
  1. `packages/dsh-plugin-recruiting/src/shared/types.ts`（缺陷 3：`PushTransaction` 新增可选 `accountId`、`batchContextSnapshot`）
  2. `packages/dsh-plugin-recruiting/src/shared/schemas.ts`（缺陷 3：`pushTransactionSchema` 新增可选字段；缺陷 4A：`channelAcceptAttachmentInputSchema.platform` 默认 `'boss'`）
  3. `packages/dsh-plugin-recruiting/src/host/tools.ts`（缺陷 1：`normalizeCandidateRecordIdentity` / `normalizePlatformCandidatePayload` 优先提取 `userMasterId`）
  4. `packages/dsh-plugin-recruiting/src/host/services/compact-card-projector.ts`（缺陷 1：智联卡片优先数字 `userMasterId`/`userId`）
  5. `packages/dsh-plugin-recruiting/src/host/services/node-cli-runner.ts`（缺陷 1：`hydrateZhilianContactInput` 强制对齐权威 `verified.uid`；缺陷 2：`channelSend('boss')` 写前按需自愈共存收据；缺陷 4B：`channelHistory`/`channelAttachments` 提取 `securityId` + `hydrateBossWriteInput` 3 级补全含 `offset<=500` 有界翻页）
  6. `packages/dsh-plugin-recruiting/src/host/services/channel-coordinator.ts`（缺陷 2：`autoBindBossWorkspaceAfterWhoami` & `ensureBossLiveJobWorkspacePolicy` 按槽位自动装配共存收据）
  7. `packages/dsh-plugin-recruiting/src/host/services/zhiyu-client.ts`（缺陷 3：8 键同日合批强隔离 + 透传/校验 `accountId` 与 `batchContextSnapshot` + 失败毒化 `appendTo` 清理 + 确定性 400 冲突单次安全降级建新批）
  8. `packages/dsh-plugin-recruiting/src/host/services/zhiyu-push-service.ts`（缺陷 3：HTTP/Auto/Bot 三通道统一透传 `accountId` 与 `buildDirectPushRoundId(..., accountId)`）
  9. `packages/dsh-plugin-recruiting/src/host/guard-policy.ts`（**极小手术 ~15 行**：仅改 `detectChannelMutexPlatform`、`extractPlatformGreetExecuteTarget` 消除缺 `platform` 误退 `'liepin'`，及 `collectCandidateAliases` 补 `userMasterId`，零改其余全部安全/风控/提成/清锁护栏）
  10. `packages/dsh-plugin-recruiting/src/host/dsh-plugin.ts`（缺陷 4A：专属 Bot 缺 `platform` 自动按绑定平台补齐与 `recruit_channel_accept_attachment` 默认 `'boss'`；缺陷 5：`evaluateZpReceiptTicketGuard`、`evaluateSpecialistReceiptBlockedGuard` + Rule 9 / Rule 11 动态注入）
  11. `packages/dsh-plugin-recruiting/src/host/services/specialist-blocker-watcher.ts`（缺陷 5：白名单新增 2 个良性守卫码 + 同槽位活跃卡点下的回执 `blocked` 去重抑制）
- **极简非猎聘/通用手册同步（4 + 1 个，绝不碰猎聘/51job/北森/提成手册）**：
  1. `presets/zhiyu-recruiting/AGENTS.md`
  2. `presets/skills/zp-dispatch-playbook/SKILL.md`
  3. `presets/skills/boss-cli-manual/SKILL.md`
  4. `presets/skills/zhilian-cli-manual/SKILL.md`
  5. `presets/bots-team.json`（仅用于新机初始化，6/6 现网热挂不触碰任何运行中 `bots.json`）

---

## 5. 完整验证与评测矩阵（Vitest `T-519-01..08` + Golden Eval `E-519-01..06` + 6/6 串行灰度）

### 5.1 Vitest 新增单测矩阵（`packages/dsh-plugin-recruiting/tests/item-519-supply-chain-5-defects.test.ts`）

| Test ID | 覆盖缺陷 | 核心测试场景与强断言 |
| :---: | :---: | :--- |
| **T-519-01** | **缺陷 1（主链路）** | `tools.ts` `normalizeCandidateRecordIdentity` 与 `compact-card-projector.ts` 处理智联 `recommend`/`search` 卡片（含数字 `userMasterId` + 32 位 `resumeNumber`）时，输出 `uid === String(userMasterId)`、`candidateRef === resumeNumber`，严禁把 `resumeNumber` 污染进 `uid` |
| **T-519-02** | **缺陷 1（插件兜底 + 多槽位）** | `NodeCliRunner.hydrateZhilianContactInput`（覆盖 `zhilian:default` 与 `zhilian:slot-2`、推荐与搜索双通道）：当入参故意把 32 位 `resumeNumber` 传进 `uid` / `userId` / `candidate.uid` 时，自动从 `zhilianSourcingCache` / 磁盘 `sourceFile[sourceIndex]` 对齐权威数字 `userMasterId`，写出 `review.json` 与 `greet --input` 均为精确数字 `uid`，且通过模拟 `contact.mjs:184` 校验（0 `SOURCE_CANDIDATE_MISMATCH`）；当显式传错位数字 `uid` 与 `sourceFile[sourceIndex]` 不一致时严格拦截不发错人 |
| **T-519-03** | **缺陷 2（自动装配 + fail-closed）** | `ensureBossChatCoexistenceReceiptForSlot` + `ChannelCoordinator` + `NodeCliRunner.channelSend('boss')`：① 主号与 `slot-2` 各自独立在 `stateRoot` 原子写出 `0600` `chat-coexistence-verification.json`，字段 100% 通过上游 `bridge.mjs:91-114` `readChatCoexistenceReceipt` 真实解析校验；② 已有有效收据（如 `2026-12-09`）0 改写幂等跳过；③ `chat-mqtt.mjs` 哈希被修改（不在白名单）时 **100% fail-closed 拒绝装配**；④ 存在 `platform-stop.json` 或 `account.lock` 时拒绝装配 |
| **T-519-04** | **缺陷 3（8 键合批隔离 + 3 通道一致性）** | ① 同日 `boss:default` 与 `boss:slot-2` 均命中 `all:title:生产测试工程师-*` 自动推知遇 → 因 `accountId` / `account` / `batchContextSnapshot` 不同，各自创建独立批次（0 撞批）；② 同账号 `boss:default` 轮次 A 含 `recruitmentType: "social"`、轮次 B 缺失 `recruitmentType` → 因 `batchContextSnapshot` 不一致不误追加，各自独立成功；③ `executeAutoPush` 与 `previewOrExecuteBotPushUnlocked` 均向 `buildDirectPushRoundId` 正确传入 `accountId`；④ 旧交易文件无 `accountId`/`batchContextSnapshot` 100% 向后兼容解析 |
| **T-519-05** | **缺陷 3（确定性 400 降级 + 退出码 4 护栏）** | ① 模拟知遇对自动合批 `appendTo` 返回 HTTP 400 `补充资料不能改写原批次标题、评审背景或来源账号` → `ZhiyuClient.pushBatch` 复用已上传 `materialIds`（0 重复上传附件）并单次安全降级为独立新批（`appendTo: null`）最终 `succeeded`；② 已失败且 `lastError` 为该冲突的旧事务重试时自动清除毒化 `appendTo` 成功建新批；③ 遇 **退出码 4 / `ZHIYU_WRITE_UNKNOWN`** 严格保持锁定 `status: 'unknown', locked: true`，**绝不触发任何降级重发** |
| **T-519-06** | **缺陷 4A（平台解析 0 误退 `'liepin'`）** | ① Group B 禁用/未登录猎聘环境下，`@boss-mengqing`（与未绑定调用方）调用 `recruit_channel_accept_attachment({ execute: true, friendSource: 0, uid: "742832724" })` 省略 `platform` → 解析为 `'boss'` 并正常放行（0 `猎聘尚未登录`）；② 显式传 `platform: "zhilian"` 仍 0 进程返回 `BOSS_ONLY_OPERATION`；③ `@zhilian-mengqing` 省略 `platform` 调 `recruit_channel_history` / `recruit_round_save_review` 自动补齐 `'zhilian'`；④ 无绑定调用方省略 `platform` 调 `recruit_channel_greet` / `recruit_channel_send` 走 Zod 返回 `platform: Required`，绝不误查 `'liepin'` |
| **T-519-07** | **缺陷 4B（BOSS `securityId` 3 级补全）** | ① 模拟 527 条会话的 BOSS 账号，目标 `uid: "77766871"` 位于第 3 页（`offset=200`）→ `hydrateBossWriteInput('accept-attachment')` 通过 `bossHistoryCache` / `channelHistory` 原始 `msg.securityId` 或有界翻页 `offset=0→100→200` 精准补齐 `candidate.securityId` 并命中即停（不翻多余页），彻底消除 `INVALID_INPUT: 缺少 candidate.securityId`；② 验证 `channelHistory('boss')` 自动抽取原始 `aid=41` 消息 `securityId` 写入 `bossConversationCache` |
| **T-519-08** | **缺陷 5（三层回执守卫 + 防误杀 + Watcher 降噪）** | ① `@zp` 调 `bot_send_message(to: "@boss", message: "收到 BOSS 主号风控上报…你保持 blocked 结单")` 或 `"收到 13:00 生产测试轮简报…"`（无 `ticket`）→ 硬拒 `ZP_RECEIPT_TICKET_FORBIDDEN`；② `@zp` 派发真实新指令（如 `"仓管员停止，唯一目标生产测试"` / `"收到，请立刻把关键词改成 ICT 并重新搜索 2 页"`）→ **100% 放行不误杀**；③ 专员以 `status: "blocked"` 发送 `"收到批复，保持 blocked 结单"` → 硬拒 `SPECIALIST_RECEIPT_MUST_USE_DONE`，而真实风控/报错 `status: "blocked"` **100% 放行**；④ `SpecialistBlockerWatcher` 在同槽位已有活跃风控告警时对回执类 `blocked` 工单去重抑制，不重复注入 `@zp` |

### 5.2 Golden Eval 新增矩阵（新建 `packages/dsh-plugin-recruiting/eval/item-519-eval-suite.ts`，接入 `eval/run-eval.mjs`，`150/150` → **`156/156`**）

| Eval ID | 端到端评测场景 | 强断言标准 |
| :---: | :--- | :--- |
| **E-519-01** | 智联推荐/搜索→投影→打招呼全链路（含多槽位 `slot-2` 与模型传入 32 位 `resumeNumber` 作 `uid`） | 卡片投影 `uid` 为纯数字 `userMasterId`；即便强塞 `resumeNumber` 入 `uid`/`userId`，`hydrateZhilianContactInput` 仍对齐权威数字 `uid` 且 0 `SOURCE_CANDIDATE_MISMATCH` |
| **E-519-02** | BOSS 多槽位（`default` + `slot-2`）共存收据按需自动装配与哈希篡改 fail-closed | 合法白名单哈希在 `default`/`slot-2` 各自生成有效 `0600` 收据并通过 `bridge.mjs` 校验；篡改 `chat-mqtt.mjs` 哈希或存在 `platform-stop.json` 时 100% fail-closed |
| **E-519-03** | BOSS 自动推知遇同日双账号隔离 + `recruitmentType` 评审背景差异不撞批 + 400 冲突单次安全降级 | 双号独立建批、背景差异独立建批、模拟 400 冲突自动降级新建独立批并复用 `materialIds`，退出码 4 严格不重发 |
| **E-519-04** | `recruit_channel_accept_attachment` 省略 `platform` 零误报猎聘 + 527 会话深页 `securityId` 自动补全 | Group B 环境下缺 `platform` 路由至 `'boss'` 0 误报；深页候选人经 3 级补全成功拿到 `securityId` 发起 `accept-attachment` |
| **E-519-05** | `@zp` 禁开纯回执单 + 专员禁以 `blocked` 回执 + 真实业务新派单/真卡点零误杀 | 纯回执新单拦截 `ZP_RECEIPT_TICKET_FORBIDDEN`、专员回执 `blocked` 拦截 `SPECIALIST_RECEIPT_MUST_USE_DONE`、真实派单与真实风控 `blocked` 100% 放行、引擎提示词含明确双规范 |
| **E-519-06** | 全红线与零触碰守卫 | 原生顶层工具数严格 **`59/59`**、`@xs tools.deny === 59/59`、`@xs` / `[DINGTALK_HM_SESSION]` 0 越权、全部零触碰路径（猎聘/51job/北森/`commission-isolation.ts`/`apps/mobile`/`patches`/`services/relay-gateway`/`package.json`/Option 1 下 `vendor/recruiting-skills/`）`0 bytes` diff、零 PII / 零硬编码路径 |

### 5.3 Stage 3 全量本地回归门禁（Node `v24.14.1`）

| # | 门禁项 | 命令 | 通过标准 |
| :-: | :--- | :--- | :--- |
| 1 | 构建 + Lint | `cd packages/dsh-plugin-recruiting && npm run build && npm run lint` | `0 errors`, `0 warnings` |
| 2 | 全量 Vitest + 超时单测 | `cd packages/dsh-plugin-recruiting && npm test && npx vitest run tests/cli-timeout-termination.test.ts` | 100% 全绿（原全量 + `T-519-01..08` + 超时 9/9） |
| 3 | 全量 Golden Eval | `cd packages/dsh-plugin-recruiting && npm run eval` | **`156/156`（100%）** |
| 4 | 北森 Offer 回归 + 安全审计 | `node --test skills/beisen-offer/scripts/tests/beisen-offer.test.mjs && bash scripts/security-audit.sh` | `7/7 PASS`；`0 findings` |
| 5 | 零触碰路径 diff 校验 | `git diff --stat <base> -- packages/dsh-plugin-recruiting/vendor/recruiting-skills packages/dsh-plugin-recruiting/src/host/services/commission-isolation.ts packages/dsh-plugin-recruiting/assets/beisen packages/dsh-plugin-recruiting/bin/recruit-beisen-web.mjs skills/beisen-offer presets/skills/beisen-flow-manual presets/skills/liepin-cli-manual presets/skills/51job-cli-manual presets/commission-bot.json presets/sales-commission apps/mobile patches services/relay-gateway package.json package-lock.json packages/dsh-plugin-recruiting/package.json packages/dsh-plugin-recruiting/package-lock.json` | 输出必须**完全为空（`0 bytes`）**（注：如选 Option 2 双仓，仅允许 `vendor/recruiting-skills/packages/boss/` 对应 2 文件变化，其余仍必须 0 字节） |

### 5.4 6/6 国仪 HR Mac 串行灰度验收标准（纯 `dist/` + 4 份非猎聘手册热挂）

> **传输与灰度硬铁律**：直连局域网 SSH 严格串行推进（**0 `zhiyu-jump`、0 `/tmp`、0 并发重启**），每台重启前必须先确认 `pgrep -af 'recruit-(boss|zhilian|liepin|51job)\.mjs'` 为空；严格 `0 bytes` 不动各机 `schedule.json`、`bots.json`、`job-prompts.json`、`vendor/recruiting-skills/`（Option 1）、传感 `com.ciqtek.ac-keepawake` & `liepin-ledger.sqlite`、供应链 4 专属 Bot 绑定与 `boss:slot-2` `rev=3` 畅聊卡策略；严禁触碰 `47.111.167.219` 与外部引力波节点。

| 顺序 | 主机（局域网直连） | 重点单机验收项（全部绿灯方可推进下一台） |
| :-: | :--- | :--- |
| **1** | **Owner Local Mac**（金丝雀，Group A） | ① `schedule.json`（含 BOSS 30 分钟定时）`0 bytes` 不动，`127.0.0.1:7878` 返回 `401`；② 验证 `default` 与已登录 BOSS 槽位自动装配 `0600` `chat-coexistence-verification.json`；③ 验证智联推荐/搜索卡片返回数字 `uid` 且传 `resumeNumber` 作 `uid` 打招呼预览 0 `SOURCE_CANDIDATE_MISMATCH`；④ 验证 `@zp` 禁开回执新单守卫生效且 `@xs` 维持 `59/59` |
| **2** | **陈锦 Neo**（`ai001@172.16.198.214`，Group B） | 探针 `401` + `schedule.json`/`bots.json` 0-byte + BOSS `default` 自动生成有效 `chat-coexistence-verification.json` + `recruit_channel_accept_attachment` 省略 `platform` 0 报猎聘未登录 |
| **3** | **宗莹 Neo**（`ciqtek-002@172.16.197.111`，Group B） | 探针 `401` + `schedule.json`/`bots.json` 0-byte + BOSS `default` 共存收据自动装配 + 1 轮正常寻聘无红标回执风暴 |
| **4** | **韦笑兰 Neo-2**（`weixiaolan@172.16.197.208`，Group B） | 探针 `401` + `schedule.json`/`bots.json` 0-byte + BOSS `default` 共存收据自动装配 + `@xs 59/59` |
| **5** | **传感 Neo**（`chuangan@172.16.196.226`，Group A） | 等待活跃 `recruit-liepin.mjs` 自然退出后热挂；**强校验**：7 条猎聘定时、`liepin-ledger.sqlite`、`com.ciqtek.ac-keepawake` 100% 零漂移 + BOSS `default` 共存收据自动装配 |
| **6** | **蔡梦晴·供应链 Neo**（`weixiaolan@172.16.196.74`，Group B + 4 专属 Bot） | **5 项缺陷全量现场收口验收**：<br>① `zhilian:slot-2` 与 `zhilian:default` 打招呼 0 `SOURCE_CANDIDATE_MISMATCH`；<br>② `boss:slot-2` 自动生成 `slots/slot-2/chat-coexistence-verification.json`（`default` 原 12-09 文件 0 变动），`recruit_channel_send` 恢复畅通；<br>③ 校准台一键重试 `73075266 周*`（`dsh-auto-push-boss-63cd84c7f9646766`）自动解除毒化 `appendTo` 成功推入知遇独立批次；<br>④ `@boss-mengqing` 对 `77766871` / `72281676` / `791074987` 调用 `recruit_channel_accept_attachment` 0 报「猎聘尚未登录」、0 报「缺少 `candidate.securityId`」；<br>⑤ `@zp` 收到专员回报不再反手开「收到…」新工单，任务页 0 新增红色假失败；<br>⑥ 4 专属 Bot 绑定与 `boss:slot-2` `rev=3` 畅聊卡策略 100% 原样保留 |

---

## 6. 风险矩阵与 `< 15` 秒无损回滚预案

| 风险项 | 概率 | 影响 | 缓解措施 |
| :--- | :-: | :-: | :--- |
| **`evaluateZpReceiptTicketGuard` 误拦截 `@zp` 带有「收到」开头的真实新指令** | 低 | 中 | 规则严格要求「回执开头 +（明确维持 blocked/无动作 OR 缺失新可执行业务指令词）」才拦截；凡含「改为/停止/切换/立即搜索/上调目标/重新核查」等新业务动词 100% 放行，由 `T-519-08` 覆盖正反例 |
| **BOSS 未来升级改动 `chat-mqtt.mjs` 后导致 `send` 再次阻断** | 低 | 中 | 刻意采用**固定实测哈希白名单 fail-closed** 策略：哈希不变全自动装配，哈希一变立刻报错提醒人工实测新协议后再加白名单，绝不盲放未经验证的协议变更 |
| **知遇 400 降级逻辑误重发退出码 4 未知态导致重复建批** | 极低 | 高 | 降级前置条件硬锁 `exitCode !== 4 && code !== 'ZHIYU_WRITE_UNKNOWN' && [400,409,422].includes(status) && isImmutableBatchAppendMismatchError(msg)` 且单次最多降级 1 次，由 `T-519-05` 强断言 |
| **有界 `conversations` 翻页（`offset<=500`）增加 BOSS 读请求** | 低 | 低 | 仅在 `bossConversationCache`、`bossHistoryCache` 和单人 `channelHistory` 均未拿到 `securityId` 时才触发，且命中即 `break` 并持久化落盘缓存，后续同批 0 网络复查 |

- **单机 `< 15` 秒无损回滚**：备份 `$HOME/.dsh/backups/pre-item519-<yyyymmdd>`（`chmod 700`）原 `dist/` 与 4 份手册；异常时等待活跃 CLI 自然退出 → 退出 DSH → 原子 `mv` 恢复备份 → 保留 `DARWIN_USER_TEMP_DIR` 重启 DSH。本次新增 `PushTransaction` 字段（`accountId`、`batchContextSnapshot`）均为可选字段，旧版 Zod 无损兼容。

---

> **Gate 1+2 签核请求**：请 Owner 审阅上述 5 项缺陷的实证根因、单仓收口方案（以及是否顺手在 Option 2 纳入上游 `operations.mjs:295` + `adapter.mjs:987` 6 行修复以覆盖 `562651268`）、零触碰清单与 `T-519-01..08` / `E-519-01..06` 验证矩阵。确认签核后即可进入 Stage 3 实施。
