# Item #519 供应链 5 项高发 P0 缺陷单仓根治验证报告（Gate 3 Verification Report）

> **关联文档**：
> - Gate 1+2 合稿方案：[item-519-supply-chain-5-defects-spec.md](item-519-supply-chain-5-defects-spec.md)
> - Gate 3 上线与回滚清单：[item-519-release-checklist.md](item-519-release-checklist.md)
>
> **验证环境**：macOS · Node **`v24.14.1`** · Vitest `v3.2.7` · ESLint `v9.39.5`（`--max-warnings 0`）  
> **验证日期**：`2026-12-21`  
> **实施路线**：**Option 1（纯 `ciqtek-zhiyu-dsh` 单仓修净全部 5 项 P0）**，基于主干 `546fd9788242`（分支 `zhupeng0812-pixel/audit-supply-chain-exposure`）；**未改动 `recruiting-skills` 仓，未改动 `vendor/recruiting-skills/`（`0 bytes`）**  
> **状态**：**全部 Node `v24.14.1` 构建、Lint、全量 Vitest（`116/116`、`751/751`）、超时单测（`9/9`）、Golden Eval（`156/156`）、北森 Offer（`7/7`）、安全审计（`0 findings`）、`59/59` 工具与 `@xs` 守恒及 19 处零触碰守卫 100% 全绿（待 Owner Gate 3 签核后推送与串行热挂）**

---

## 1. 5 项 P0 缺陷落地清单（纯 `ciqtek-zhiyu-dsh` 单仓收口）

| 缺陷编号 | 核心改动文件 | 落地根治摘要 |
| :---: | :--- | :--- |
| **D1**<br>智联 `SOURCE_CANDIDATE_MISMATCH` | `src/host/tools.ts`<br>`src/host/services/compact-card-projector.ts`<br>`src/host/services/node-cli-runner.ts`<br>`src/host/guard-policy.ts` | ① **源头投影层**：`normalizeCandidateRecordIdentity` 与 `buildCompactCard` 对智联卡片优先提取纯数字 `userMasterId` / `userId` 作为 `uid`，`resumeNumber` 仅作 `candidateRef`，彻底防止 32 位 `resumeNumber` 污染 `uid`。<br>② **写前权威回正层**：`extractZhilianSourcingCandidateIds` 与 `hydrateZhilianContactInput` 去除 `!explicitUid` 阻断，对非数字 `uid`/`userId` 强制对齐权威数字 `userMasterId || userId`（与上游 `contact.mjs:184` 100% 一致），并加固显式 `sourceFile + sourceIndex` 交叉校验，遇到显式错位数字 `uid` 严格拒绝防打错人。<br>③ **Guard C 别名覆盖**：`guard-policy.ts` `collectCandidateAliases` 补齐 `userMasterId`，确保已读完整在线简历 100% 命中 Guard C。 |
| **D2**<br>BOSS `BOSS_CHAT_SESSION_COEXISTENCE_UNVERIFIED` | `src/host/services/boss-coexistence-receipt.ts`（新增）<br>`src/host/services/channel-coordinator.ts`<br>`src/host/services/node-cli-runner.ts`<br>`src/host/index.ts` | ① **固定实测哈希白名单 Fail-Closed 自动装配**：校验捆绑 `chat-mqtt.mjs` SHA-256 严格命中白名单 `8c664ac7a55d01c5c95e1ed2b1e87c574945bf2c697a89cfc0d552dd4027e918`（哈希漂移即 fail-closed 拒签），拒绝覆盖 symlink、保护已有有效收据幂等不改写、存在 `platform-stop.json` 或 `account.lock` 拒绝装配，采用 `0700`/`0600` 原子落盘，且实测通过真实上游 `bridge.mjs` `readChatCoexistenceReceipt` 解析校验。<br>② **双触发点按槽位自愈**：接入 `ChannelSessionCoordinator.ensureBossLiveJobWorkspacePolicy`（含 `autoBindBossWorkspaceAfterWhoami` 绑定期）与 `NodeCliRunner.runControlledChatWrite('boss', 'send')`（首次站内发消息按需自愈），全车队 6/6 HR 机与多槽位副号免重扫即愈。 |
| **D3**<br>BOSS 自动推知遇同日撞批次 | `src/shared/types.ts`<br>`src/shared/schemas.ts`<br>`src/host/services/zhiyu-client.ts`<br>`src/host/services/zhiyu-push-service.ts` | ① **8 键合批强隔离 + 三通道透传**：`PushTransaction` 新增向后兼容可选字段 `accountId` 与 `batchContextSnapshot`（`key`/`title`/`recruitmentType`）；HTTP 手动推、宿主机自动推、`recruit_zhiyu_push` Bot 推全部透传 `accountId` 并在 `buildDirectPushRoundId` 中隔离槽位。<br>② **毒化重试自愈 + 确定性 400 单次安全降级**：失败重试自动清理已被该冲突毒化的 `existingTx.appendTo`；隐式自动合批遇知遇确定性 HTTP 400/409/422「补充资料不能改写原批次标题、评审背景或来源账号」时，复用已上传 `materialIds`（0 重复上传附件）单次安全降级新建独立批次；**严守退出码 4（`ZHIYU_WRITE_UNKNOWN`）永不降级、永不重发并保持锁定**。 |
| **D4**<br>`accept_attachment` 误报猎聘 + 深页 `securityId` 缺失 | `src/host/guard-policy.ts`<br>`src/shared/schemas.ts`<br>`src/host/tools.ts`<br>`src/host/dsh-plugin.ts`<br>`src/host/services/node-cli-runner.ts` | ① **消除缺省 `platform` 硬退 `'liepin'`（D4A）**：`guard-policy.ts` `detectChannelMutexPlatform` 对 `recruit_channel_accept_attachment` 缺省返回 `'boss'`、对其余 `recruit_channel_*` 优先 `boundPlatform` 否则 `null`（绝不硬退 `'liepin'`）；`extractPlatformGreetExecuteTarget` 同步消除 `'liepin'` 硬退；`channelAcceptAttachmentInputSchema.platform` 默认 `'boss'`，`saveReviewInputSchema.platform` 去除不安全 `'liepin'` 默认；`dsh-plugin.ts` 编译包装器、`tools/pre-execute` 与 `tools/result` 按专属 Bot 绑定平台自动补齐缺省 `platform`。<br>② **超 100 会话 4 级 `securityId` 补全（D4B）**：`extractBossSecurityIdFromMessages` 优先抽取 `body.dialog.type === 2`（`aid=41`）附件邀请消息 `securityId` 并接入 `channelHistory`/`channelAttachments`/`channelInbox`；`hydrateBossWriteInput` 按 `bossHistoryCache`（0 网络）→ 只读 `boss-ledger.sqlite`（0 网络）→ 单人 `channelHistory`（1 次轻调用）→ 有界分页 `channelConversations`（`offset=0..500`，命中或 `<100` 行即停）4 级回填。 |
| **D5**<br>`@zp` 与专员互发回执工单红标风暴 | `src/host/dsh-plugin.ts`<br>`src/host/services/specialist-blocker-watcher.ts`<br>4 份非猎聘通用手册 | ① **双代码硬守卫（零改 `@kadaliao/dsh-bots`）**：`evaluateZpReceiptTicketGuard` 拦截 `@zp` 对专员新开「收到/已知悉/批复/维持暂停/保持 blocked」纯回执工单（`ZP_RECEIPT_TICKET_FORBIDDEN`），100% 放行含明确新执行动作或策略变更的真实派单；`evaluateSpecialistReceiptBlockedGuard` 拦截专员将纯回执标为 `status: "blocked"`（`SPECIALIST_RECEIPT_MUST_USE_DONE`），100% 放行真实业务卡点与 `status: "done"`。<br>② **Watcher 同槽位去重降噪**：两项守卫码纳入 `BENIGN_NON_BLOCKER_CODE_RE`，且同槽位已存在活跃未决卡点时抑制回执类 `blocked` 重复注入 `@zp`。<br>③ **动态提示词 + 4 份非猎聘手册极简同步**：更新 `buildRecruitingSystemPrompt` 第 9/11 条，以及 `AGENTS.md`、`zp-dispatch-playbook/SKILL.md`、`boss-cli-manual/SKILL.md`、`zhilian-cli-manual/SKILL.md`。 |

---

## 2. 全量门禁实测矩阵（Node `v24.14.1`）

| 序号 | 门禁项 | 执行命令（均锁定 Node `v24.14.1`） | 实测结果 | 状态 |
| :---: | :--- | :--- | :--- | :---: |
| 1 | TypeScript 构建 + Client 打包 | `cd packages/dsh-plugin-recruiting && npm run build` | **`0 errors`**；产出 `dist/client.js`（`1,142,940 B`）、`dist/host/dsh-plugin.js`（`605,550 B`）、`dist/index.js`（`161 B`）、`dist/recruiting.css`（`154,709 B`） | PASS |
| 2 | ESLint 严格零警告 | `cd packages/dsh-plugin-recruiting && npm run lint` | **`0 errors`, `0 warnings`**（`eslint . --max-warnings 0`） | PASS |
| 3 | 全量 Vitest 单元测试 | `cd packages/dsh-plugin-recruiting && npm test` | **`116/116` 文件 PASS · `751/751` 用例 PASS**（含新增 `tests/item-519-supply-chain-5-defects.test.ts` **`8/8`**，耗时 `18.47s`） | PASS |
| 4 | 独立 CLI 超时终止单测 | `cd packages/dsh-plugin-recruiting && npx vitest run tests/cli-timeout-termination.test.ts` | **`1/1` 文件 PASS · `9/9` 用例 PASS**（耗时 `2.57s`） | PASS |
| 5 | 全量 Golden Eval Suite | `cd packages/dsh-plugin-recruiting && npm run eval` | **`156/156`（100%）PASS**（原 `150/150` + 新增 `E-519-01..06` **`6/6`**；Schema 合法率 `100%` · 原文溯源命中率 `100%` · 越权拦截率 `100% / 100% / 100%`，耗时 `9.38s`） | PASS |
| 6 | 北森 Offer 独立技能单测 | `node --test skills/beisen-offer/scripts/tests/beisen-offer.test.mjs` | **`7/7` PASS**（耗时 `76.1ms`） | PASS |
| 7 | 仓库安全审计 | `bash scripts/security-audit.sh` | **`0 findings`**（私密密钥 / Tailscale IP / 个人主目录路径 / SSH / Token / 提成原件全 PASS） | PASS |
| 8 | 工具总数与 `@xs` 隔离守恒 | `E-519-06` + `E-510-06` + `E-BS-09` + `E-342-02` | 原生顶层工具严格 **`59/59`**（`0` 新增工具）；`@xs tools.deny` 严格 **`59/59`** | PASS |
| 9 | `guard-policy.ts` 最小手术审计 | `git diff --stat 546fd97 -- packages/dsh-plugin-recruiting/src/host/guard-policy.ts` | 仅 **`+21 / -7` 行（3 处授权微调）**，零触碰任何安全/风控/提成/清锁/禁发岗/外部钉钉护栏 | PASS |
| 10 | 19 处零触碰路径 diff 强断言 | `git diff --stat 546fd97 -- <19 forbidden paths>` | 输出完全为空（**`0 bytes` diff**，含 `vendor/recruiting-skills/`、`presets/bots-team.json`、猎聘/51job/北森/提成/移动端/依赖锁文件） | PASS |
| 11 | 本机宿主防污染核验 | 对比 `~/.local/share/zhiyu-workbench/.workbench/config.json`、`~/.local/state/boss-operations/session.json` 及测试残留扫描 | `config.json`（mtime=`1797068178`, `613 B`）与 `session.json`（mtime=`1797771039`, `843 B`）严格不变；`chat-coexistence-verification.json` 未被测试写入；`~/.local/` 下测试残留 **`0` 个文件（`0 bytes` 污染）** | PASS |

---

## 3. 新增用例覆盖明细（`T-519-01..08` & `E-519-01..06`）

### 3.1 新增 Vitest 单测（`packages/dsh-plugin-recruiting/tests/item-519-supply-chain-5-defects.test.ts` — `8/8 PASS`）

- **`T-519-01`**：验证 `normalizeCandidateRecordIdentity` 与 `recruit_channel_recommend`/`recruit_channel_search` 紧凑投影对智联卡片始终输出纯数字 `userMasterId` 为 `uid`、`resumeNumber` 为 `candidateRef`，即使上游携带被污染的 `uid=resumeNumber` 亦自动纠正。
- **`T-519-02`**：在 `zhilian:default` 与 `zhilian:slot-2` 双槽位及推荐/搜索双通道下，经真实 `defaultCommandExecutor` 跑过镜像上游 `contact.mjs:184` 校验的 stub CLI：强制传入 32 位 `resumeNumber` 作为 `uid`/`userId`/`candidate.uid` 均自动回正为权威数字 `userMasterId`（0 `SOURCE_CANDIDATE_MISMATCH`）；显式错位数字 `uid` 严格拦截不打错人；`extractPlatformGreetExecuteTarget` 正确收录 `userMasterId`。
- **`T-519-03`**：验证 `ensureBossChatCoexistenceReceiptForSlot` 与 `NodeCliRunner.channelSend('boss')` 为 `default` 与 `slot-2` 各自原子写出 `0600` `chat-coexistence-verification.json`，并经**真实上游 `vendor/recruiting-skills/packages/boss/scripts/bridge.mjs` `readChatCoexistenceReceipt`** 校验返回 `{ userId, sendVerified: true, markReadVerified: true }`；验证已有有效收据幂等不改写、篡改 `chat-mqtt.mjs` 哈希 100% fail-closed、存在 `platform-stop.json` / `account.lock` / symlink 全部拒绝装配。
- **`T-519-04`**：验证同日 `boss:default` 与 `boss:slot-2` 自动推知遇同岗独立建批（0 撞批）、同账号 `recruitmentType` 差异因 `batchContextSnapshot` 独立建批、`buildDirectPushRoundId` 多槽位隔离，以及旧版无 `accountId`/`batchContextSnapshot` 交易记录 100% 向后兼容。
- **`T-519-05`**：验证模拟知遇对隐式自动合批返回 HTTP 400 `补充资料不能改写原批次标题、评审背景或来源账号` 时，单次安全降级为独立新批并复用 `materialIds`（0 重复上传）；重试旧毒化失败交易自动清 `appendTo` 成功建批；遇退出码 4 `ZHIYU_WRITE_UNKNOWN` 严禁降级重发并保持 `status: "unknown", locked: true`。
- **`T-519-06`**：验证禁用/未登录猎聘环境下，省略 `platform` 调用 `recruit_channel_accept_attachment` 自动路由至 `'boss'`（0 报「猎聘尚未登录」）；显式传 `platform: "zhilian"` 仍 0 进程返回 `BOSS_ONLY_OPERATION`；`detectChannelMutexPlatform` / `extractPlatformGreetExecuteTarget` / `saveReviewInputSchema` 彻底消除不安全 `'liepin'` 硬回退。
- **`T-519-07`**：验证 `extractBossSecurityIdFromMessages` 优先抽取 `dialog.type === 2`（`aid=41`）邀请消息 `securityId`；验证只读 `boss-ledger.sqlite` 0 网络回填；验证 527 会话账号目标 `uid: "77766871"` 位于第 3 页（`offset=200`）时，有界分页 `0→100→200` 命中即停（不翻多余页）并成功补全 `candidate.securityId`。
- **`T-519-08`**：验证 `evaluateZpReceiptTicketGuard` 硬拒纯回执新工单（`ZP_RECEIPT_TICKET_FORBIDDEN`）且 100% 放行真实指令与带「收到」开头的新调度；验证 `evaluateSpecialistReceiptBlockedGuard` 硬拒专员回执 `blocked`（`SPECIALIST_RECEIPT_MUST_USE_DONE`）且 100% 放行真实风控 `blocked` 与 `done`；验证 `SpecialistBlockerWatcher` 在同槽位已有活跃卡点时去重抑制回执类 `blocked` 重复注入 `@zp`。

### 3.2 新增 Golden Eval（`packages/dsh-plugin-recruiting/eval/item-519-eval-suite.ts` — `6/6 PASS`）

| Eval ID | 端到端评测场景 | 实测结果 |
| :---: | :--- | :---: |
| **E-519-01** | 智联推荐/搜索投影数字 `userMasterId` + `slot-2` 强塞 `resumeNumber` 回正（0 `SOURCE_CANDIDATE_MISMATCH`） | PASS（`184ms`） |
| **E-519-02** | BOSS 多槽位共存收据自动装配 + 真实上游 `bridge.mjs` 校验 + 哈希篡改 fail-closed | PASS（`33ms`） |
| **E-519-03** | BOSS 自动推知遇同日双账号强隔离 + 400 冲突单次安全降级复用 `materialIds` + 退出码 4 锁定 | PASS（`86ms`） |
| **E-519-04** | `accept_attachment` 省略 `platform` 零误报猎聘 + 527 会话深页 `offset=200` 自动补全 `securityId` | PASS（`144ms`） |
| **E-519-05** | `@zp` / 专员回执双硬守卫 + 0 误杀验证 + 引擎动态提示词第 9/11 条规范核验 | PASS（`2ms`） |
| **E-519-06** | 全红线守卫：`59/59` 原生工具与 `@xs tools.deny 59/59` 守恒 + 19 处零触碰路径 `0 bytes` diff | PASS（`151ms`） |

---

## 4. 19 处零触碰路径核验与 8 份发布产物 SHA-256

### 4.1 19 处零触碰路径（`git diff --stat 546fd97` 实测全部 `0 bytes`）

1. `packages/dsh-plugin-recruiting/vendor/recruiting-skills/`（且未改动 `recruiting-skills` 仓）
2. `packages/dsh-plugin-recruiting/src/host/services/commission-isolation.ts`
3. `packages/dsh-plugin-recruiting/assets/beisen/`
4. `packages/dsh-plugin-recruiting/bin/recruit-beisen-web.mjs`
5. `skills/beisen-offer/`
6. `presets/skills/beisen-flow-manual/`
7. `presets/skills/liepin-cli-manual/`
8. `presets/skills/51job-cli-manual/`
9. `presets/commission-bot.json`
10. `presets/sales-commission/`
11. `presets/bots-team.json`
12. `apps/mobile/`
13. `patches/`
14. `services/relay-gateway/`
15. `package.json`
16. `package-lock.json`
17. `packages/dsh-plugin-recruiting/package.json`
18. `packages/dsh-plugin-recruiting/package-lock.json`
19. `scripts/migrate-recruiting-schedules.mjs`

### 4.2 锁定发布产物 SHA-256（Node `v24.14.1`，共 8 份）

| 产物路径 | 字节数 | SHA-256 |
| :--- | ---: | :--- |
| `packages/dsh-plugin-recruiting/dist/client.js` | `1,142,940` | `d38ebbde7a3f5a0d43866c72ceafaffbdec1555544cccb372e79e3383ff48103` |
| `packages/dsh-plugin-recruiting/dist/host/dsh-plugin.js` | `605,550` | `c0de97d73e9da34701f24aeb390af256930fa28bf22734370a8ce321bde3da92` |
| `packages/dsh-plugin-recruiting/dist/index.js` | `161` | `06f5853b708a4fad29a1d8d0529f04265c1c7b9d1b2ec705e7250dfde191ad5f` |
| `packages/dsh-plugin-recruiting/dist/recruiting.css` | `154,709` | `d07ae9dc54029a183ac9ef63a5eb04c6fdddafbc2e6d09c06e7e7ecec1dbd12d` |
| `presets/zhiyu-recruiting/AGENTS.md` | `24,762` | `2541ec6817e56dda9254096b481adb713aef94a3397b7cc22e4b89e4b4f67e31` |
| `presets/skills/zp-dispatch-playbook/SKILL.md` | `31,297` | `03d48c218ea433b24534ccb69c370bd09c43d22887c0b2f5c5405d85a6c708b3` |
| `presets/skills/boss-cli-manual/SKILL.md` | `22,191` | `8bee4ffbc1316119d067f3a2fee7561a4416d00377407a8865fae3c7b8661559` |
| `presets/skills/zhilian-cli-manual/SKILL.md` | `24,515` | `5b26d0a0ad1d53d373af9c55cfc0cb9d817d0ef99316163b8faf7dbecc54881b` |

---

## 5. 诚实边界与兼容性说明

- 本阶段严格遵守 Gate 3 前红线：**未执行 `git push`**、**未重启或热挂本机或任何远端 HR Mac DSH Desktop**、**未对真实线上 BOSS/智联/知遇平台发起网络写入**、**未触碰外部引力波节点或提成服 `47.111.167.219`**。
- 历史 `eval/item-510-eval-suite.ts` 中 `E-510-06` 原对开放工作树运行 `git diff --stat 524164c -- ... guard-policy.ts`，本次仅将其收紧为 Item #510 自身提交区间 `524164c..546fd97`，在永久保留 Item #510 历史审计的同时允许经 Owner 批准的 Item #519 `guard-policy.ts` 最小微调通过全量回归。
- 供应链 Neo（`172.16.196.74`）现场的 5 项闭环实测（`zhilian:slot-2` 打招呼、`boss:slot-2` 自动生成共存收据并发消息、`73075266 周*` 毒化自动推重试恢复、`@boss-mengqing` 附件接受免误报与深页补全、`@zp` 零回执红标风暴）将在 Owner 批准 Gate 3 并完成串行热挂后立即逐项验收。
