# PRD：一账号一专属 Bot（多账号一键创建、账号实名命名与代码级硬隔离）

- **追踪项**：Item #380
- **目标仓库**：`ciqtek-zhiyu-dsh`（`packages/dsh-plugin-recruiting` + `scripts/setup-recruiting-bots.mjs`）
- **是否包含面向用户的界面**：**是**（桌面端招聘平台顶栏多账号槽位条增加「一键创建专属 Bot」「一键批量补建」「`@handle` 直达对话胶囊」、新建账号弹窗默认勾选「同步创建专属 Bot」、移除确认条增加软停放/彻底删除选项；移动端 `DSH Bots` 自动同步 `bots.json` 无需大改界面，仅做动态 handle 兼容性核验）→ **Gate 1 通过后触发 Stage 1.5 UI/UX 规范与高保真原型**。
- **阶段状态**：Stage 1 PRD（Gate 1 已获主人批准，进入 Stage 1.5 独家主笔 UI/UX 设计）

---

## 1. 背景与要解决的核心问题

当前四平台（BOSS直聘、智联招聘、猎聘、前程无忧）已在底层实现多账号浏览器分区、`RECRUITING_STATE_ROOT` 状态目录与校准台多账号区分（Item #369），但在 **Bot 执行层与宿主机细节** 仍存在 5 个真实瓶颈：

1. **1 平台只有 1 个专员 Bot（最大瓶颈）**：同平台多账号只能挤在同一个 `@boss` / `@zhilian` 会话里串行排队，既无法真正并行跑工序，又极易在长上下文里把 A 号的 `jobId`/候选人带串到 B 号。
2. **缺少「一键创建」低门槛路径**：HR 在平台里扫码登录了第 2/3 个账号后，不可能手工填写人设、48 个工具、技能、模型和 `accountId` 去配一个新 Bot。
3. **`tools/pre-execute` 槽位锁与工具解析不同步**：Bot 省略 `account` 时，前置钩子会盲目锁定 `default` 主号浏览器和风控检查，容易误锁主号或误拦副号。
4. **只读工具多号静默回退主号**：未传 `account` 时静默只查主号且缺强提示，容易漏扫副号收件箱与沟通记录。
5. **自动推知遇与简历门禁未全链路透传 `accountId`**：`AutoZhiyuPushService`、`ZhiyuPushService` 推送锁与 `Guard C`（打招呼前必读完整在线简历）在同平台同 `uid` 跨账号场景下仍有串档/互锁风险。

**本版目标**：落地 **「1 账号 = 1 专属 Bot」**——用户新增或已登录任意平台多账号时，**1 键自动克隆/绑定专属 Bot**，用**用户账号真实名字清晰命名**，宿主机在**代码层把每个 Bot 硬锁死到自己绑定的唯一 `(platform, accountId)`**，实现真正互不影响、可并行、0 串号的多账号招聘工序，并一次堵死全部 4 处宿主机漏洞。

---

## 2. 核心设计原则（已与主人对齐）

1. **命名直觉优先（用用户账号的名字）**：
   - **显示名称（`name`）**：直接带用户账号实名（如 `BOSS·陈帆`、`BOSS·李敏`、`智联·宋雨扬`），一眼可辨；扫码登录前先使用用户填写的备注名（如 `BOSS·副号2`），登录拿到真实姓名后自动同步刷新（若 HR 手动改过 Bot 名则尊重手改不覆盖；同平台重名自动追加 `#2`/备注名消歧）。
   - **主号无感兼容**：单账号平台下，主号（`default`）继续沿用原 `@boss` / `@zhilian` / `@liepin` / `@job51` 与现有对话/记忆/定时轮，零破坏；当该平台进入多账号态（≥2 个槽位）时，主号显示名同步带实名（如 `BOSS·陈帆`）以与副号形成清晰对照，handle 保持 `@boss` 不变。
   - **副号 `@handle` 规范**（符合 DSH 与移动端 `[a-z0-9][a-z0-9-]{0,31}` 约束）：优先按账号实名/备注名转拼音或 ASCII slug 生成可读句柄（如 `李敏` → `@boss-limin`、`王强` → `@zhilian-wangqiang`，无可用字母/中文时回退 `@boss-2`；冲突追加 `-2`；**一旦创建且产生消息后保持 handle 稳定**，绝不因改名导致历史会话/定时轮断联）。
2. **移除账号默认软停放**：
   - 删除/移除副账号时，对应专属 Bot **默认软停放**（归档至 `parked-bots.json`，从左侧 Bots 栏移出并停止 `@zp` 派单，完整保留历史聊天记录与校准台人才档案），防止误操作不可逆；
   - 移除确认条同时提供非默认勾选项「连同彻底删除该专属 Bot」，满足彻底清理诉求。
3. **零重启热生效 & 零改外部仓**：
   - 复用宿主机已验证的 `/__dsh_bots/save` loopback 通道（带 `0600` 原子 `bots.json` 兜底），点 1 下 1 秒内出现在左侧 Bots 栏与手机端 `DSH Bots`，无需重启 DeepSeek Harness。

---

## 3. 核心用户旅程

### 旅程 A：新增副账号一步到位（0 额外点击）
1. HR 在「BOSS直聘」顶栏点击 **`+ 添加账号`**，输入备注名（如「李敏」或留空），弹窗内**默认勾选「同时一键创建专属 Bot」**。
2. 点击「创建」后，宿主机顺序完成：① 创建独立账号槽位（独立 Electron 浏览器分区与 `RECRUITING_STATE_ROOT`）；② 自动克隆 BOSS 专员标准模板（人设 + 全套 CLI 技能 + 继承主 Bot 模型如 `cas/glm-5.3-flash` + `team='team'` + `autoApprove=true`），写入唯一绑定 `boss:slot-2` 并热注册专属 Bot（如 `BOSS·李敏` / `@boss-limin`）。
3. 左侧 Bots 栏即时出现新专属 Bot，账号胶囊直接显示 `@boss-limin`；HR 扫码登录成功后，若之前未填备注名，宿主机自动用登录实名刷新 Bot 显示名。

### 旅程 B：存量已登录多账号一键补建（单点 + 批量）
1. 升级上线后，某 HR 电脑上 BOSS/智联已有 2~3 个已登录副号，但尚未建专属 Bot。
2. HR 打开对应平台页签，看到未绑 Bot 的副号胶囊右侧显示 **`+ 一键创建 Bot`** 按钮，顶栏同时显示 **`一键为全部已登录副号补建专属 Bot`**。
3. 点击单点或批量按钮，1 秒内原地热创建所有专属 Bot；原按钮变为 `@boss-limin` 跳转胶囊，点一下即可直接与该账号专属 Bot 对话。

### 旅程 C：`@zp` 智能并行派单与代码级零串号
1. HR 对 `@zp` 说：「帮我把硬件岗用陈帆的 BOSS 号跑，工艺岗用李敏的 BOSS 号跑，同时推进」。
2. `@zp` 调 `recruit_channel_accounts` 看到完整花名册（`boss:default → @boss (BOSS·陈帆)`、`boss:slot-2 → @boss-limin (BOSS·李敏)`），分别向 `@boss` 和 `@boss-limin` 并行派发独立工单。
3. 两个专属 Bot 拥有各自独立对话上下文与执行流，真正并行推进；即使 `BOSS·陈帆` 触发风控暂停或被 HR 人工接管，`BOSS·李敏` 全程不受影响继续跑；哪怕某个 Bot 的 LLM 抽风传错对方 `account` 参数，宿主机直接代码级硬拒绝 `BOT_ACCOUNT_SCOPE_VIOLATION`。

### 旅程 D：移除副号（默认软停放）与平台隐藏联动
1. HR 在平台顶栏点击某个副号胶囊的移除图标，确认条清晰说明：「确认移除账号『李敏』？其专属 Bot `@boss-limin` 将默认归档停放（保留历史记录）；可选勾选『连同彻底删除该 Bot』」。
2. 确认后清理该账号浏览器登录态、解除活跃绑定，并把专属 Bot 移入 `parked-bots.json`（左侧 Bots 栏即时隐藏，不再接收派单）；若勾选彻底删除则从 `bots.json` 与 `parked-bots.json` 移除。
3. 若某台设备按 Group B 隐藏了猎聘或 51job，`BotVisibilityReconciler` 自动停放/恢复该平台下**全部**主/副账号专属 Bot。

---

## 4. 需求范围（P0 / P1 / Out-of-Scope）

### P0（本版必做）
1. **账号-Bot 绑定持久化与热生命周期服务（`AccountBotRegistry` / `AccountBotProvisioner`）**：
   - 在 `<workbenchDir>/account-bot-bindings.json`（`0600` 原子写入）维护 `(platform, accountId) ↔ { botId, handle, boundAt, customNameLocked, state }` 双向映射；
   - 新增/补建专属 Bot 时幂等校验（同一槽位绝不重复生成多个僵尸 Bot），优先调用 `/__dsh_bots/save` 实时刷新桌面端与手机端，不可用时安全回退原子更新 `~/.dsh/cache/bots/bots.json`（`version += 1`）；
   - 新建 Bot 自动继承同平台主 Bot 的 `model`（无主 Bot 时回退默认 `cas/glm-5.3-flash`）、全套精准 CLI 技能、`team: 'team'`、`autoApprove: true`，并自动注入专属绑定段人设（明确声明自身只负责该 `(platform, accountId)` 与账号实名）。
2. **账号实名命名与自动同步**：
   - 依据 `accountName`（优先）→ 用户备注 `label` → 槽位序号生成清晰显示名（如 `BOSS·李敏`、`智联·宋雨扬`），同平台重名自动消歧；
   - 扫码登录首次拿到实名或实名变更时，若 `customNameLocked !== true`，自动无感更新显示名（并同步更新绑定表）；若用户手动改过 Bot 名称，标记 `customNameLocked = true` 不再覆盖；
   - 副号 `@handle` 优先采用实名/备注名拼音或 ASCII slug（最长 32 字符、`[a-z0-9-]`、碰撞追加 `-2`、删号记录保留防复用串历史）。
3. **3 处一键创建入口 + 桌面端 UI 落位**：
   - `POST /api/recruiting/channels/:platform/accounts` 支持 `autoCreateBot?: boolean`（前端默认 `true`）；
   - 新增 `POST /api/recruiting/channels/:platform/accounts/:accountId/bot`（单槽位一键补建）与 `POST /api/recruiting/channels/:platform/accounts/provision-bots`（批量一键补建全部未绑副号）；
   - `DELETE /api/recruiting/channels/:platform/accounts/:accountId` 支持 `botAction?: 'park' | 'delete'`（默认 `'park'`）；
   - 新增 `@zp` 原生工具 `recruit_account_bot_provision`，并扩展 `recruit_channel_accounts` 返回每槽位 `bot: { botId, handle, name, status }`；
   - 桌面端 `ChannelBrowserTab` 账号条展示每个槽位绑定状态：`@handle` 点击直达专属 Bot 对话、未绑副号显示 `+ 一键创建 Bot`、存在未绑副号时顶栏显示批量补建入口。
4. **代码级 Bot-Account 硬作用域门禁 + 根治 4 处宿主机漏洞**：
   - 扩展 `domainResolver` / `specialist-blocker-watcher` / `round-hygiene-supervisor` / `bot-visibility-reconciler`，全面从绑定表解析任意专属 Bot 的 `(platform, accountId)`，彻底解除对固定 4 handle（`boss`/`zhilian`/`liepin`/`job51`）的硬编码假设；
   - **代码级硬锁**：专属 Bot 会话调用任何 `recruit_channel_*` 工具时，宿主机自动绑定并锁定其唯一 `(platform, accountId)`；若 LLM 显式传入不同 `platform` 或其他 `account`，直接硬拒 **`BOT_ACCOUNT_SCOPE_VIOLATION`**；
   - **修补漏洞 1**：`dsh-plugin.ts` `tools/pre-execute` 的 `resolveTargetSlotForCall` 接入统一槽位解析（专属 Bot 绑定 → 显式 `account` → 候选人/岗位归属），杜绝锁错 `default` 主号；
   - **修补漏洞 2**：非绑定会话（如 `@zp`）多账号只读未传 `account` 时，工具结果强制回显 `resolvedAccount` 与 `otherOnlineAccounts` 漏扫警示；
   - **修补漏洞 3**：`AutoZhiyuPushService.maybeAutoPushCandidate`（`getTalentPoolCandidate`）与 `ZhiyuPushService`（`resolveLockKeys` / `isUidPushInFlight`）全面透传 `accountId`；
   - **修补漏洞 4**：`Guard C`（`hasVerifiedFullOnlineResume`）按 `accountId` 隔离校验。
5. **平滑升级与全员兼容性**：
   - 存量单账号/多账号设备升级后 0 强制破坏：主号保留 `@boss` / `@zhilian` / `@liepin` / `@job51`；已存在副号不会在升级瞬间擅自弹窗或强改配置，HR 随时可点 1 下「一键补建」启用；
   - 严守 `@xs` 销售提成隔离（`tools.deny` 保持全同步，新增原生工具同步纳入 `@xs` deny 清单，确保 `@xs` 零越权）。

### P1（后续迭代 / Backlog）
- 同平台多专属 Bot 并发运行时的可选「同 IP 轻微错峰」策略开关；
- 专属 Bot 自动配色头像与首字徽标差异化；
- UI 侧一键迁移定时巡检任务（`schedule.json`）到指定专属 Bot。

### Out-of-Scope（本版不做）
- 不修改 DSH 桌面壳代码（`patches/` 0 字节）、不修改公网中继网关（`services/relay-gateway/` 0 字节）、不修改 `recruiting-skills` 与 `ciqtek-italent-agent`；
- 不改移动端 Flutter 页面布局（仅核验动态 `bots.json` handle 零硬编码兼容）；
- 不触碰外部引力波设备（`yinlibo-*`）。

---

## 5. AI 行为契约与安全护栏

| 维度 | 硬性契约 |
| :--- | :--- |
| **Bot 跨号越权防护** | 专属 Bot 会话调工具时，若 `platform` 或 `account` 与其绑定 `(platform, accountId)` 冲突，宿主机在 `pre-execute` 阶段直接返回 `BOT_ACCOUNT_SCOPE_VIOLATION`，0 外部 HTTP 请求发出。 |
| **幂等防僵尸 Bot** | 重复点击「一键创建 Bot」或并发调用 `provision`，严格按 `(platform, accountId)` 幂等返回既有活跃 Bot（若原 Bot 处于软停放态则原地无损恢复而非新建重复 Bot）。 |
| **`@zp` 多号派单** | `@zp` 派单前读取 `recruit_channel_accounts` 返回的 `bot.handle`，明确将各账号负责岗位并行派发给各自专属 Bot；对尚未创建专属 Bot 的副号，提示 HR 可一键补建或按原规则显式传 `account`。 |
| **防误删历史** | 移除副号默认 `park`（软停放），绝不删除聊天记录、校准台批次、人才库与附件原件；仅当用户显式勾选「连同彻底删除」才从 `bots.json` 移除 Bot 定义。 |
| **同 IP 风控提醒** | 专属 Bot 人设与 `@zp` 提示中明示：同机多账号共享出口 IP，各号仍严格遵守单账号单线串行与平台仿人类节拍，遇风控锁 0 重试硬停、绝不连坐他号。 |
| **`@xs` 隔离红线** | 新增工具 `recruit_account_bot_provision` 必须同步加入 `@xs` 的 `tools.deny` 全量同步清单（同步更新 `setup-recruiting-bots.mjs` 与运行时防线）。 |

---

## 6. 可验证的验收标准（AC）

- **AC-01（新建账号一步到位）**：在 BOSS/智联顶栏点击 `+ 添加账号`（默认勾选同步建 Bot），1 秒内完成槽位创建 + 专属 Bot 热创建并出现在左侧 Bots 栏，零重启；扫码登录后显示名自动更新为账号实名（如 `BOSS·李敏`），手动改名后不再被覆盖。
- **AC-02（存量副号单点与批量一键补建）**：已有 2 个未绑 Bot 副号时，胶囊显示 `+ 一键创建 Bot`，顶栏显示批量补建按钮；点击后 1 秒内全部生成，重复点击幂等不重复生成，点 `@handle` 胶囊可直达对应 Bot 对话。
- **AC-03（主号零破坏与单账号零噪点）**：单账号平台下主号保持原 `@boss`/`@zhilian`/`@liepin`/`@job51` 与历史会话，顶栏不出现多余批量补建按钮；多账号态主号显示名带实名区分、handle 不变。
- **AC-04（代码级硬锁零串号）**：用 `@boss-limin`（绑定 `boss:slot-2`）执行只读/写工具省略 `account` 时，自动路由到 `boss:slot-2`；若故意传 `account: "default"` 或 `platform: "zhilian"`，宿主机直接硬拒 `BOT_ACCOUNT_SCOPE_VIOLATION` 且 0 外部调用。
- **AC-05（真并行互不影响）**：`@zp` 同时向 `@boss` 与 `@boss-limin` 派单，两者独立会话并行执行不排队；人为在 `boss:default` 写入 `platform-stop.json` 或人工接管锁，`@boss-limin` 全程正常读写不受阻断。
- **AC-06（4 处宿主机漏洞全清零）**：单测与集成测试验证 ① `pre-execute` 槽位锁与 `resolveChannelAccount` 100% 一致；② 非绑定会话多号只读回退强回显 `resolvedAccount` 与 `otherOnlineAccounts`；③ 同平台跨号同 `uid` 在 `AutoZhiyuPushService` 与 `ZhiyuPushService` 推送锁完全隔离；④ `Guard C` 按 `accountId` 隔离校验。
- **AC-07（移除副号默认软停放 & 平台隐藏联动）**：移除副号默认将专属 Bot 移入 `parked-bots.json`（历史保留）；勾选彻底删除则硬删；禁用平台（Group B）时 `BotVisibilityReconciler` 同步停放并可完整恢复该平台全部主/副专属 Bot。
- **AC-08（`@zp` 工具与哨兵联动）**：`recruit_account_bot_provision` 可由 `@zp` 调用完成一键补建；`specialist-blocker-watcher` 对任意副号专属 Bot 触发卡点/风控均精准上报带账号名与 `@handle` 的卡片；`@xs` 对新工具 100% 拒绝访问。
- **AC-09（桌面视觉与移动端兼容）**：桌面端 1440×900 亮/暗主题通过 Gemini Stage 4 Visual QA（0 P0 缺陷）；移动端静态/单测验证动态 `@boss-limin` / `@boss-2` handle 零硬编码阻塞。
- **AC-10（工程与安全门禁）**：Node v24 `build` 0 错、`eslint --max-warnings 0` 0 告警、全量 Vitest 绿、`security-audit.sh` 0 告警、`patches/` 与 `services/` 0 字节改动。
