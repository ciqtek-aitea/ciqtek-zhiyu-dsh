# Tech Spec & Eval Design：一账号一专属 Bot（多账号一键创建、账号实名命名与代码级硬隔离）

- **追踪项**：Item #380（Stage 2 Read-Only Audit + Tech Spec & Eval Design）
- **输入基线**：
  - PRD：`docs/01-account-dedicated-bots-prd.md`（Gate 1 已批准）
  - UI/UX Spec：`docs/01.5-account-dedicated-bots-ui-spec.md`（Item #381 已定稿）
  - 高保真原型：`docs/prototype-account-dedicated-bots/index.html`
- **目标分支**：`feat-account-dedicated-bots-380`（基于 `main @ 7433d1a9f84b`）
- **状态**：Stage 2 Tech Spec（待 Gate 2 审批后进入 M1–M3 实施）

---

## 1. Executive Summary & Confirmed Zero-Touch Boundaries

### 1.1 目标与核心结论

在 Item #369（四平台多账号浏览器分区与校准台归属）基础上，本版落地 **「1 账号 = 1 专属 Bot」** 全栈闭环：
1. **一键热建 & 实名自动同步**：新增副账号默认同步克隆平台专员模板，经 `@kadaliao/dsh-bots` 本地 loopback `POST /__dsh_bots/save`（带 `0600` 原子写 `<dshHome>/cache/bots/bots.json` 兜底）1 秒热生效；扫码获取实名后通过订阅 `ChannelCoordinator` 的统一状态跃迁通道自动刷新显示名（手改锁 `customNameLocked` 保护绝不覆盖）。
2. **代码级硬作用域隔离**：在 `ctx.tools.guard`、`tools/pre-execute` 与 `tools.ts` 三层统一接入 `AccountBotRegistry`，专属 Bot 省略 `account` 时自动锁定绑定槽位，显式传入其他 `platform` 或其他 `account` 时 0 网络硬拒 `BOT_ACCOUNT_SCOPE_VIOLATION`；存量未建专属 Bot 的副号在过渡期仍允许同平台主 Bot 显式传 `account` 操作（一旦该副号绑定了专属 Bot，主 Bot 立即失去越权访问权限），兼顾安全与平滑升级。
3. **一次清零 4 处宿主机审计漏洞**：补齐 `tools/pre-execute` 槽位解析一致性（Gap 1）、非绑定会话多号只读回退 `resolvedAccount`/`otherOnlineAccounts` 全链路透传（含修复 `dsh-plugin.ts:formatLosslessCliResult` 静默剥离字段的问题，Gap 2）、`AutoZhiyuPushService` 与 `ZhiyuPushService` 全链路 `accountId` 推送锁隔离（Gap 3）、以及 `Guard C` (`hasVerifiedFullOnlineResume`) 按 `accountId` 与副号 SQLite 账本路径隔离校验（Gap 4）。
4. **移除默认软停放 & 平台禁用联动**：扩展 `parked-bots.json` 至向后兼容 `schemaVersion: 2`，同时支持 `reason: 'disabledPlatforms'` 与 `reason: 'account_removed'`，使移除副号默认无损软停放、同槽位重建原位恢复，并在平台被禁用/恢复时联动全部主/副专属 Bot。
5. **零补丁桌面直达跳转**：复用 `bots-panel-bridge.ts` 已验证的 `[data-dsh-bots-rail]` DOM 导航机制，新增精确句柄匹配 `findBotRowByHandle(rail, handle)` + 瞬时重试，点击槽位胶囊 `@boss-limin` 即可直接切换至对应专属 Bot 会话。

### 1.2 实码核验后的零改动边界（Zero-Touch Boundaries）

| 目录 / 仓库 | 审计结论 | 本版变更量 |
| :--- | :--- | :--- |
| `patches/` | 桌面导航走 `bots-panel-bridge.ts` 现有 DOM 挂载点，Bot 增改删走 `@kadaliao/dsh-bots` 既有 `/__dsh_bots/{state,save,delete}`，无需改动 Electron 壳补丁。 | **0 bytes** |
| `services/relay-gateway/` | 公网中继仅转发 `/__dsh_bots/*` 状态与事件流，不解析或白名单限制特定 Bot handle。 | **0 bytes** |
| `apps/mobile/` | 已全量审计 `apps/mobile/lib/`：`BotsState.parse` 动态渲染所有 `bots.json` 条目，全仓 **0 处**硬编码 `handle == 'boss'\|'zhilian'\|'liepin'\|'job51'`；唯一校验规则为 `app_en.arb:1366` 的 `/^[a-z0-9][a-z0-9-]{0,31}$/`，与本版副号 handle 规范 100% 一致。 | **0 bytes**（仅 Stage 3 做静态/单测兼容验证） |
| `recruiting-skills` / `ciqtek-italent-agent` | CLI 通过既有 `RECRUITING_STATE_ROOT` 与 `runWithAccountSlot` 实现槽位隔离，无需修改外部技能仓或北森代理仓。 | **0 bytes** |
| `yinlibo-*` 引力波外部设备 | 与招聘插件及 `bots.json` 零耦合，严格不触碰。 | **0 bytes** |
| 第三方 npm 依赖（`packages/dsh-plugin-recruiting/package.json`） | 仅保留现有 `lucide-react` 与 `zod`；中文转拼音采用零依赖内置轻量词表模块 `src/shared/pinyin-slug.ts`（~11 KB）。 | **0 new runtime deps** |

### 1.3 本版预计改动范围总览

- **核心插件包**：`packages/dsh-plugin-recruiting/`（`src/shared/*`, `src/host/*`, `src/client/*`, `tests/*`, `eval/*`）
- **初始化脚本与预设**：`scripts/setup-recruiting-bots.mjs`、`presets/bots-team.json`

---

## 2. Architecture Diagram & Data Model

### 2.1 端到端系统架构图

```mermaid
flowchart TB
  subgraph UI["Desktop Client (packages/dsh-plugin-recruiting/src/client)"]
    CBT["ChannelBrowserTab.tsx<br/>34px 槽位条 · Popover · 软停放横幅"]
    BPB["bots-panel-bridge.ts<br/>findBotRowByHandle() 直达对话<br/>GET /__dsh_bots/state 热刷新"]
    CBT -->|"onOpenBotChat(handle)"| BPB
  end

  subgraph HOST["Recruiting Host Runtime (packages/dsh-plugin-recruiting/src/host)"]
    API["http-api.ts<br/>POST/DELETE accounts · POST :accountId/bot · POST provision-bots"]
    ABS["AccountBotService<br/>(AccountBotRegistry + Provisioner + RealNameSync)"]
    BVR["BotVisibilityReconciler<br/>parked-bots.json v2 (disabledPlatforms | account_removed)"]
    CC["ChannelCoordinator<br/>transition() 统一订阅源"]
    DP["dsh-plugin.ts<br/>ctx.tools.guard + tools/pre-execute + formatLosslessCliResult"]
    TOOLS["tools.ts<br/>recruit_account_bot_provision · recruit_channel_accounts<br/>resolveToolAccount + formatAccountCliToolResult"]
    SBW["SpecialistBlockerWatcher & RoundHygieneSupervisor<br/>注册表反查任意 @boss-limin / @zhilian-2"]
    PUSH["AutoZhiyuPushService + ZhiyuPushService<br/>accountId 全链路透传 + 槽位级推送锁"]
    TPS["TalentPoolStore<br/>hasVerifiedFullOnlineResume(..., accountId) + 槽位账本路径"]
  end

  subgraph STORE["Local Private Storage (0600 Atomic JSON)"]
    BIND["<workbenchDir>/account-bot-bindings.json"]
    PARK["<workbenchDir>/parked-bots.json (v2)"]
    BOTS["<dshHome>/cache/bots/bots.json"]
  end

  subgraph DSH["@kadaliao/dsh-bots Local Loopback"]
    LB["127.0.0.1:<port>/__dsh_bots/{state,save,delete}"]
  end

  CBT --> API
  API --> ABS
  CC -->|"subscribe(status) accountName 变更"| ABS
  ABS --> BIND
  ABS --> PARK
  ABS -->|"优先热生效"| LB
  ABS -.->|"离线/单测回退 (version+=1)"| BOTS
  BVR --> BIND
  BVR --> PARK
  BVR --> BOTS
  DP --> ABS
  DP --> TPS
  TOOLS --> ABS
  SBW --> ABS
  PUSH --> TPS
```

### 2.2 `account-bot-bindings.json` Schema（`0600` 原子落盘）

**文件路径**：`<workbenchDir>/account-bot-bindings.json`（与 `config.json`、`parked-bots.json` 同目录，目录 `0700`，文件 `0600`，复用 `tmp + fsync + rename` 原子写入，并保留 `VITEST === 'true'` 下的 `os.tmpdir()` 安全防误写守卫）。

```ts
export type AccountBotBindingState = 'active' | 'parked' | 'deleted'

export interface AccountBotBindingRecord {
  /** Canonical slot key: `${platform}:${accountId}` (e.g. `boss:default`, `boss:slot-2`). */
  slotKey: ChannelSlotKey
  platform: PlatformId
  accountId: string
  /** `@kadaliao/dsh-bots` stable Bot ID (`bot-...`), retained across park/restore. */
  botId: string
  /** Normalized handle without `@` (e.g. `boss`, `boss-limin`, `boss-2`). Immutable once created. */
  handle: string
  /** Last display name written by Recruiting Host; used to detect HR manual renames in DSH UI. */
  lastSyncedBotName: string | null
  /** Last real account name observed from `ChannelCoordinator` (`status.accountName`). */
  lastKnownAccountName: string | null
  /** True once HR edits the bot display name manually (drift detected) or locks it explicitly. */
  customNameLocked: boolean
  /** `strict`: locked exclusively to `(platform, accountId)`; primary slots inherit compatibility for unbound legacy secondary slots. */
  scopeMode: 'strict' | 'primary_compat'
  state: AccountBotBindingState
  boundAt: string
  updatedAt: string
  parkedAt?: string | null
  deletedAt?: string | null
}

export interface AccountBotBindingsFile {
  schemaVersion: 1
  updatedAt: string
  /** Active + parked bindings indexed by `slotKey`. */
  bindings: Record<string, AccountBotBindingRecord>
  /**
   * Append-only registry of retired/deleted/historical handles (`handle -> { slotKey, platform, accountId, retiredAt }`)
   * so deleted accounts' handles are NEVER reused by a brand-new unrelated account (prevents chat/topic collision).
   */
  retiredHandles: Record<
    string,
    {
      slotKey: ChannelSlotKey
      platform: PlatformId
      accountId: string
      botId: string
      retiredAt: string
    }
  >
}
```

**关键不变量**：
1. **双索引唯一性**：同一时刻不存在两个 `state === 'active'` 的条目共享同一个 `slotKey`、`botId` 或 `handle`。
2. **主号隐式映射兜底**：对于单账号或升级前存量设备，即使 `account-bot-bindings.json` 尚未落盘，内存解析层也会将既有标准句柄 `@boss`/`@zhilian`/`@liepin`/`@job51` 识别为 `(platform, 'default')` 的 `primary_compat` 绑定；当该平台存在 `>=2` 个槽位或执行一键创建/补建时，自动将主号记录显式补齐入 `bindings["${platform}:default"]`。
3. **手动改名零侵入检测（`customNameLocked`）**：HR 在 DSH 原生 Bot 资料页直接修改 Bot 显示名时不会经过招聘插件 API。因此，每次 `AccountBotService` 准备自动同步显示名前，都会读取 `bots.json`（或 `/__dsh_bots/state`）中该 `botId` 的实时 `name`：若 `binding.lastSyncedBotName !== null && liveBot.name.trim() !== binding.lastSyncedBotName.trim()`，则判定 HR 已手工改名，立即持久化 `customNameLocked = true` 并中止覆写。

### 2.3 `parked-bots.json` v2 向后兼容 Schema

现有 `packages/dsh-plugin-recruiting/src/host/services/bot-visibility-reconciler.ts` 的 `schemaVersion: 1` 仅按 `PLATFORM_TO_BOT_HANDLE[platform]` 单句柄索引且写死 `reason: 'disabledPlatforms'`。本版平滑演进至 **v2（完全兼容读取 v1）**：

```ts
export type ParkedBotReason = 'disabledPlatforms' | 'account_removed'

export interface ParkedBotEntry {
  readonly platform: PlatformId
  readonly accountId: string // v1 legacy entries default to 'default'
  readonly slotKey: ChannelSlotKey // `${platform}:${accountId}`
  readonly handle: string // normalized handle without '@' (e.g. 'boss', 'boss-limin')
  readonly parkedAt: string
  readonly reason: ParkedBotReason
  /**
   * Multi-reason bitset/array so disabling a platform that already has an `account_removed` parked bot
   * NEVER accidentally resurrects the removed account's bot when the platform is re-enabled!
   */
  readonly reasons: readonly ParkedBotReason[]
  readonly record: Record<string, unknown>
}

export interface ParkedBotsFile {
  readonly schemaVersion: 1 | 2
  readonly updatedAt: string
  /** Keyed by normalized `handle` (unique across all platforms & accounts). */
  readonly bots: Record<string, ParkedBotEntry>
}
```

**核心防串态不变量（Dual-Reason Safety）**：
- 读取 v1 文件时：自动将旧条目规范化为 `accountId: 'default'`, `slotKey: `${platform}:default``, `handle: PLATFORM_TO_BOT_HANDLE[platform]`, `reasons: ['disabledPlatforms']`。
- 当平台被加入 `disabledPlatforms`（Group B 隐藏猎聘 / 51job）时：`BotVisibilityReconciler` 扫描 `bots.json` 中**全部**属于该平台的活跃专员 Bot（主号 `PLATFORM_TO_BOT_HANDLE[platform]` **以及** `account-bot-bindings.json` 中该平台下所有 `state === 'active'` 的副号专属 Bot），统一写入 `parked-bots.json`（`reasons: ['disabledPlatforms']`）再从 `bots.json` 移除（先写 `parked-bots.json` 再写 `bots.json` `version += 1`，严格保持既有崩溃安全顺序）。
- 当平台从 `disabledPlatforms` 恢复启用时：仅恢复 `reasons` 仅包含 `'disabledPlatforms'`（**不含** `'account_removed'`）的条目，且对应 `slotKey` 仍在当前 `configStore` 配置槽位中存在；因移除副号而被软停放的 Bot **绝不会**因开关平台可见性被误复活。
- 当用户移除副号（`botAction: 'park'`）时：写入 `parked-bots.json`（`reason: 'account_removed'`, `reasons: ['account_removed']`），更新 `account-bot-bindings.json` 为 `state: 'parked'`，再从 `bots.json` 移除（**严禁**对软停放调用 `/__dsh_bots/delete`，因实码核验 `apps/mobile/lib/l10n/app_en.arb:1465` 显示 `/delete` 会删除定时任务并归档不可逆，软停放采用与 `BotVisibilityReconciler` 一致的先写 `parked-bots.json` 再原子写 `bots.json` + 触发前端 `GET /__dsh_bots/state` 刷新的无损机制；仅 `botAction: 'delete'` 才调用 `POST /__dsh_bots/delete { id }` 硬删）。
- 若同一 `slotKey` 未来被重新启用/调用 `provision` 且命中 `state === 'parked'` 的同 `slotKey` 记录，原地无损恢复原 `record`（保留原 `id`、`handle`、`sessionId` 与历史上下文），不生成僵尸重复 Bot。

### 2.4 命名、拼音 Slug 与 `@handle` 不可变规则

新增纯函数模块 `packages/dsh-plugin-recruiting/src/shared/pinyin-slug.ts`（零外部运行时依赖，内置约 3,755 个 GB2312 一级常用汉字的紧凑 `syllable -> chars` 映射表，约 11 KB UTF-8，覆盖 >99.5% 中文人名姓氏与常用字）：

1. **平台短前缀映射**：
   - `boss` → 显示前缀 `BOSS`，handle 前缀 `boss`
   - `zhilian` → 显示前缀 `智联`，handle 前缀 `zhilian`
   - `liepin` → 显示前缀 `猎聘`，handle 前缀 `liepin`
   - `51job` → 显示前缀 `51job`，handle 前缀 `job51`
2. **显示名称（`name`）计算规则**：
   - **单账号主号（`slots.length === 1 && accountId === 'default'`）**：保持历史原名不变（如 `BOSS直聘寻聘专员` / 用户现有名称），零破坏。
   - **多账号态主号（`slots.length >= 2 && accountId === 'default'`）**：若 `customNameLocked !== true`，有登录实名 `accountName` 时刷新为 `${prefix}·${accountName}`（如 `BOSS·陈帆`），无实名但有自定义备注名时为 `${prefix}·${label}`，均无时保持 `${prefix}·主号`。
   - **副号（`accountId !== 'default'`）**：优先级 `accountName`（已登录实名）> `label`（用户备注，排除泛称 `副号`/`账号` 时优先保留 `副号2` 等清晰后缀）> `副号${ordinal}`，格式 `${prefix}·${coreName}`（如 `BOSS·李敏`、`BOSS·副号2`）。
   - **同平台重名消歧**：若同平台已有其他活跃绑定使用了相同显示名（例如两个槽位实名均为 `陈帆`），优先用非默认备注名区分（如 `BOSS·陈帆（华东）`），否则按槽位顺序自动追加 ` #2` / ` #3`（如 `BOSS·陈帆 #2`）。
3. **`@handle` 生成与不可变规则**（严格满足 DSH & Flutter 移动端约束 `/^[a-z0-9][a-z0-9-]{0,31}$/`）：
   - 主号（`default`）恒定沿用标准句柄 `boss` / `zhilian` / `liepin` / `job51`，永不变更。
   - 副号优先以 `accountName || label` 转小写 ASCII / 拼音 slug：
     - 连续汉字逐字查表拼合（`李敏` → `limin`、`宋雨扬` → `songyuyang`、`王强` → `wangqiang`）；
     - 保留 ASCII 字母与数字（`Alice 01` → `alice-01`），其余符号折算为单 `-`，去首尾 `-`；
     - 拼接 `${handlePrefix}-${slug}`，截断至 `<= 32` 字符并去除尾部 `-`；
     - 若提取出的 `slug` 为空、仅含无意义泛称（如 `副号`/`副号2`/`slot-2`）或包含未映射生僻字导致有效字符 `< 2`，则确定性回退为 `${handlePrefix}-${slotOrdinal}`（如 `boss-2`、`zhilian-3`）。
   - **全局碰撞与退役防复用校验**：候选 handle 必须同时不在以下集合中：
     1. 当前 `bots.json` 全部活跃 Bot 的 `handle`（含 `@zp`、`@beisen`、`@xs` 及用户自建 Bot）；
     2. `parked-bots.json` 中全部停放 Bot 的 `handle`；
     3. `account-bot-bindings.json` 的 `bindings` 与 `retiredHandles` 中所有历史 handle。
     若碰撞，依次尝试 `${base}-2`, `${base}-3`, ...（保持总长度 `<= 32`）。
   - **创建后严格不可变**：一旦副号 Bot 创建落盘（尤其产生会话/消息/定时任务后），其 `handle` 永久锁定不变；扫码获得实名后仅同步刷新显示名 `name`（例如 `BOSS·副号2` → `BOSS·李敏`），绝不改写已有 `handle` 以防话题、工单与定时轮断联。

---

## 3. Exact Host Service & API Contracts

### 3.1 `AccountBotService`（新建 `packages/dsh-plugin-recruiting/src/host/services/account-bot-service.ts`）

负责统一编排 `account-bot-bindings.json` 读写、Bot 模板克隆与热注册、实名自动同步、软停放/硬删、以及查询投影。

**核心依赖**：
- `configStore: ConfigStore`
- `coordinator: ChannelCoordinator`
- `domainResolver: BotsDomainResolver`
- `botVisibilityReconciler: BotVisibilityReconciler`
- `dshHome: string`、`profile?: string`、`repoRoot?: string`、`fetchImpl?: typeof fetch`、`now?: () => number`

**核心方法契约**：
1. `getBindingBySlot(platform, accountId): AccountBotBindingRecord | null`
2. `getBindingByBot(bot: Pick<DshBotStoreRecord, 'id' | 'handle'> | null): AccountBotBindingRecord | null`
   - 优先匹配 `bindings` 中 `state === 'active'` 的 `botId` / `handle`；
   - 未命中显式绑定时，若 `handle` 为 `boss|zhilian|liepin|job51`，返回虚拟 `primary_compat` 绑定 `(platform, 'default')`。
3. `listSlotBotSummaries(platform?: PlatformId): Promise<Map<ChannelSlotKey, AccountSlotBotSummary>>`
   - 供 `GET /api/recruiting/channels/accounts` 与 `recruit_channel_accounts` 零网络投影每个槽位的 `bot` 字段：
   ```ts
   export interface AccountSlotBotSummary {
     botId: string
     handle: string
     name: string
     status: 'bound' | 'parked' | 'unbound'
     customNameLocked: boolean
     scopeMode: 'strict' | 'primary_compat'
   }
   ```
4. `provisionBotForAccount(input: { platform: PlatformId; accountId: string; forceRestore?: boolean }): Promise<ProvisionAccountBotResult>`
   - **并发幂等互斥**：按 `slotKey` 维护 `inFlightProvision: Map<ChannelSlotKey, Promise<...>>`，并发重复点击或重复工具调用直接复用同一飞行 Promise，绝不生成重复僵尸 Bot。
   - **幂等分支**：
     - 若该 `slotKey` 已有 `state === 'active'` 绑定且该 `botId` 仍在 `bots.json` 存活：直接返回 `{ action: 'existing', bot }`（0 重复创建）；
     - 若该 `slotKey` 处于 `state === 'parked'` 且 `parked-bots.json` 保留原记录：无损恢复原 `record`（同步刷新最新名称与技能）并通过 `POST /__dsh_bots/save` 热注册，返回 `{ action: 'restored', bot }`；
     - 若不存在记录：按 §3.2 模板克隆策略创建全新专属 Bot，先经 `POST /__dsh_bots/save` 热写入（失败或无 `mobile.json` 时原子写 `bots.json` `version += 1`），成功后原子落盘 `account-bot-bindings.json` 并调用 `domainResolver.invalidate()`，返回 `{ action: 'created', bot }`。
   - **多账号态主号联动**：当平台首次创建副号专属 Bot 且 `slots.length >= 2` 时，顺带确保 `bindings["${platform}:default"]` 登记在册，且若主号有登录实名且 `customNameLocked !== true`，同步将主号显示名刷新为 `${prefix}·${accountName}`（handle 保持 `@boss`/`@zhilian`/`@liepin`/`@job51` 不变）。
5. `provisionAllUnboundSecondaryBots(platform?: PlatformId): Promise<BatchProvisionAccountBotsResult>`
   - 串行遍历目标平台（或全部已启用平台）下所有 `accountId !== 'default'` 且无 `active` 绑定的槽位，逐个调用 `provisionBotForAccount`，返回 `{ ok, created, restored, existing, failed }`（单槽失败不阻断其余槽位）。
6. `handleAccountRemoved(platform: PlatformId, accountId: string, botAction: 'park' | 'delete' = 'park'): Promise<RemoveAccountBotResult>`
   - `botAction === 'park'`（默认）：读取 `bots.json` 中该 Bot 完整记录 → 原子写入 `parked-bots.json`（`reason: 'account_removed'`）→ 原子从 `bots.json` 移除（`version += 1`）→ 更新 `account-bot-bindings.json`（`state: 'parked'`, `parkedAt`）→ `domainResolver.invalidate()`。
   - `botAction === 'delete'`：优先调用 `POST /__dsh_bots/delete`（`{ id: binding.botId }`），若 loopback 不可用则原子从 `bots.json` 移除（`version += 1`）；同时清理 `parked-bots.json` 残留条目，将 `handle` 写入 `retiredHandles` 防复用，更新 `bindings[slotKey].state = 'deleted'` → `domainResolver.invalidate()`。
7. `syncAccountRealName(platform: PlatformId, accountId: string, accountName: string | null): Promise<{ updated: boolean; customNameLocked: boolean; previousName?: string; nextName?: string }>`
   - 挂载于 `ChannelCoordinator.subscribe(...)`：仅当 `accountName` 为有效非空实名且与该槽位上次同步的 `lastKnownAccountName` 不同时触发（串行队列防抖，不阻塞协调器状态广播）；
   - 读取实时 `bots.json` 检查 `lastSyncedBotName` 漂移：若用户已手改 Bot 名则立标 `customNameLocked = true` 并跳过；否则重新计算含重名消歧的新显示名，经 `POST /__dsh_bots/save`（带 `bots.json` 回退）热更新 `name` 与专属绑定段人设中的账号实名，不修改 `handle`。

### 3.2 专属 Bot 模板克隆与模型继承策略

克隆来源优先级：
1. **同平台主专员 Bot（优先）**：从当前 `bots.json` 查找 `handle === PLATFORM_TO_BOT_HANDLE[platform]` 的主 Bot，直接继承其：
   - `model`（若主 Bot 未显式设模型或主 Bot 不存在，回退默认 `cas/glm-5.3-flash` —— 若配置环境中已有显式模型对象则原样沿用，绝不硬编码付费高价模型或泄漏 API Key）；
   - `skills`（深拷贝主 Bot 的预设精准 CLI 技能，若主 Bot 不存在则从 `presets/bots-team.json` + `presets/skills/<dir>/SKILL.md` 加载对应平台技能）；
   - `team`（沿用主 Bot 的 `team` 或默认 `'team'`）；
   - `avatar`（沿用平台语义色 `{ kind: 'initials', color: platformColor }`）；
   - `autoApprove: true`；
   - `persona`：基于 `presets/bots-team.json` 中对应平台的 `specificRules + commonRules`（或主 Bot 既有 `persona` 剥离旧绑定段），并在顶部注入**结构化专属绑定段**（带起止标记 `<!-- RECRUITING_ACCOUNT_SCOPE:START -->` … `<!-- RECRUITING_ACCOUNT_SCOPE:END -->` 便于实名同步时无损原地替换）：
     ```markdown
     <!-- RECRUITING_ACCOUNT_SCOPE:START -->
     【账号级硬绑定专属身份（代码级强制隔离，严禁越权）】
     - 你是「{平台名} · {账号显示名}」的唯一专属寻聘专员（@{handle}），代码级永久硬锁定到唯一账号槽位：`platform="{platform}"`、`accountId="{accountId}"`。
     - 调用任意 `recruit_channel_*` 工具时无需猜测账号（省略 `account` 自动路由本账号）；严禁传入其他平台或其他账号参数（宿主机直接硬拒 `BOT_ACCOUNT_SCOPE_VIOLATION`）。
     - 同平台不同账号在本机共享出口 IP，仍须严格遵守本账号单线串行与平台仿人类节拍；遇风控/验证码/掉登录立即 0 重试硬停并上报 `@zp`，绝不连坐同平台其他兄弟账号。
     <!-- RECRUITING_ACCOUNT_SCOPE:END -->
     ```

### 3.3 HTTP API 契约（`packages/dsh-plugin-recruiting/src/host/http-api.ts`）

| 路由 | 方法 | 请求体 / 参数 | 响应契约 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| `/api/recruiting/channels/accounts` | `GET` | — | 原 `ChannelAccountSlotStatusView` 扩展可选字段 `bot?: AccountSlotBotSummary` | 零网络投影每个槽位已绑/停放/未绑状态，供 `ChannelBrowserTab` 渲染 `@handle` 或 `+ 一键创建 Bot`。 |
| `/api/recruiting/channels/:platform/accounts` | `POST` | `{ label?: string, accountId?: string, autoCreateBot?: boolean }` | `201 { ok: true, data: view, slot: view, botProvision?: { attempted, ok, action?, bot?, errorCode?, errorMessage? } }` | `autoCreateBot` 为 `true` 时顺序建槽 + 热建专属 Bot；**关键容错**：若 Bot 热建失败，**绝不回滚**已创建的账号槽位，返回 `botProvision: { attempted: true, ok: false, errorCode, errorMessage }` 让前端原地展示「创建失败 · 重试」。 |
| `/api/recruiting/channels/:platform/accounts/:accountId/bot` | `POST` | `{ forceRestore?: boolean }` | `200 { ok: true, action: 'created'\|'restored'\|'existing', bot: AccountSlotBotSummary, slot: view }` | 单槽位一键补建专属 Bot（幂等；禁用平台返回 `403 PLATFORM_DISABLED_ON_DEVICE`；不存在槽位返回 `404 ACCOUNT_NOT_FOUND`）。 |
| `/api/recruiting/channels/:platform/accounts/provision-bots` | `POST` | `{}` | `200 { ok: true, platform, created: [], restored: [], existing: [], failed: [], slots: view[] }` | 批量一键补建该平台下全部未绑副号专属 Bot（幂等，单槽失败不阻断其他槽位）。 |
| `/api/recruiting/channels/:platform/accounts/:accountId` | `DELETE` | Query `?botAction=park\|delete` 或 Body `{ botAction?: 'park'\|'delete' }`（默认 `'park'`） | `200 { ok: true, removed, remaining, botCleanup?: { action: 'park'\|'delete'\|'none', handle?: string, botId?: string } }` | 移除副号前校验非 `default` 且非 `ai_running`；清理槽位后按 `botAction` 执行默认软停放或彻底删除。 |
| `/api/recruiting/channels/:platform/accounts/:accountId` | `PATCH` | `{ label?: string, isDefault?: boolean }`（不变） | 原契约不变（新增：修改副号 `label` 且该副号尚未登录实名、且 `customNameLocked !== true` 时，联动刷新 Bot 显示名） | 保证新建未扫码副号改备注名时 Bots 栏显示名同步直观。 |

### 3.4 新增 & 扩展原生 Bot 工具（`tools.ts` + `dsh-plugin.ts`）

1. **新增工具 #59：`recruit_account_bot_provision`**
   - **权限门禁（代码级强约束，同 Item #340 大管家工具）**：
     - 仅限 **`@zp` 招聘总控（dispatcher）** 调用；
     - 严禁 `@xs` 销售提成（静态 `tools.deny` 59/59 + 运行时 `ctx.tools.guard` 双重硬拒）；
     - 严禁 `[DINGTALK_HM_SESSION]` 外部钉钉会话调用；
     - 严禁普通平台专员 Bot（`@boss`、`@boss-limin`、`@beisen` 等）调用；
     - 严禁定时/后台自动回合调用（仅 HR 直接主对话触发）。
   - **入参 Schema**：
     ```ts
     {
       platform?: 'liepin' | 'boss' | 'zhilian' | '51job', // 省略时在 mode='all_unbound' 下覆盖全部已启用平台
       account?: string, // 指定单个槽位 ID / 备注名 / 实名
       mode?: 'single' | 'all_unbound' // 默认：传了 account 为 'single'，未传为 'all_unbound'
     }
     ```
   - **返回**：`{ ok, created, restored, existing, failed, summary }`，每项含 `{ platform, accountId, slotKey, botId, handle, name, action }`。
2. **扩展既有工具：`recruit_channel_accounts`**
   - `slots[]` 与 `byPlatform[platform][]` 每条记录新增 `bot: { botId, handle, name, status: 'bound'|'parked'|'unbound', customNameLocked } | null`；
   - 让 `@zp` 在 1 次零网络调用内同时掌握全部账号的在线态、AI 就绪态、活动定时轮与专属 Bot `@handle`，精准并行派单。

### 3.5 桌面端点击 `@handle` 直达专属 Bot 对话机制（已实码核验）

实码审计 `packages/dsh-plugin-recruiting/src/client/lib/bots-panel-bridge.ts`（L220–232、L2771–2782、L3198）：
- 当前 `bots-panel-bridge.ts` 持有左侧栏 DOM 引用 `mountedRail`（`[data-dsh-bots-rail]`），现有 `findPrimaryBotRow(rail)` 通过查询 `button.dshb-row:not(.dshb-navtile)` 并调用 `btn.click()` 切换对话，且已将 `onFocusAiChat: handleReturnToBotChat` 传入 `EmbeddedRecruitingSuiteOverlay`。
- **精确扩展设计（0 改动 DSH 壳补丁）**：
  1. 在 `bots-panel-bridge.ts` 新增纯函数 `findBotRowByHandle(rail: ParentNode | null | undefined, targetHandle: string): HTMLButtonElement | null`：
     - 规范化 `needle = '@' + targetHandle.trim().replace(/^@+/, '').toLowerCase()`；
     - 遍历 `rail.querySelectorAll<HTMLButtonElement>('button.dshb-row:not(.dshb-navtile)')`；
     - **防子串误匹配**：优先匹配行内 `.dshb-mono`（或任意独立文本 token）`textContent.trim().toLowerCase() === needle`，避免 `@boss` 误点中 `@boss-limin`；次选按正则 `(?:^|\s)@handle(?:\s|$)` 匹配行文本。
  2. 新增 `handleOpenBotChat(handle: string, prefillText?: string)`：
     - 立即关闭招聘覆盖层 `setActiveView('none')`；
     - 若 `findBotRowByHandle(mountedRail, handle)` 立即命中 → `btn.click()` 并按需 `prefillBotsComposer`；
     - 若刚热创建完 Bot 尚未完成 React DOM 提交 → 主动触发轻量 `fetch('/__dsh_bots/state')` 并以 60ms 步进轮询最多 10 次（600ms 上限）查找 `findBotRowByHandle`，命中即点击；超时仍未找到则不误跳其他账号，安全停留在 Bots 面板。
  3. 将 `onOpenBotChat?: (handle: string, prefillText?: string) => void` 从 `bots-panel-bridge.ts` → `EmbeddedRecruitingSuiteOverlay` → `ChannelBrowserTab.tsx` 透传，供槽位胶囊中的 `@boss-limin` / `@boss` 芯片点击调用。

### 3.6 哨兵与多 Handle 全链路去硬编码

实码审计确认以下 4 处宿主机模块当前硬编码了 4 个固定 handle，本版全部切换为 `AccountBotRegistry` 驱动：

| 模块 | 当前硬编码点 | 本版改造方案 |
| :--- | :--- | :--- |
| `commission-isolation.ts` | `RECRUITING_BOT_HANDLES` 仅含 6 固定值；`isRecruitingBotRecord` 依赖名称正则，若 HR 将 `@boss-limin` 手动改名为 `华东硬件专线` 会误判为 `unknown` 域！ | `BotsDomainResolver` 注入可选 `accountBotRegistry`（或同目录直读 `account-bot-bindings.json` mtime 缓存）；同时识别任意匹配绑定表或 `^(boss\|zhilian\|liepin\|job51)-` 前缀的 Bot 为 `'recruiting'` 域，确保手改名后对 `@xs` 跨城/跨域隔离 100% 不失效。 |
| `bot-visibility-reconciler.ts` | `isParkableSpecialistRecord` 写死 `handle === PLATFORM_TO_BOT_HANDLE[platform]`；恢复循环仅遍历 4 个 canonical handle。 | 接入 `account-bot-bindings.json` + `parked-bots.json` v2，禁用平台时停放该平台下**所有**主/副专属 Bot；恢复启用时按 `reasons` 精确恢复该平台全部因 `disabledPlatforms` 停放的 Bot，不误触 `account_removed` 条目。 |
| `specialist-blocker-watcher.ts` | `RECRUITING_SPECIALIST_HANDLES`（L50）与 `handleToPlatform`（L297）仅识别固定 5 handle；工单告警 L1146/1192/1229/1265 将 `accountSlotId`/`accountLabel` 写死为 `null`；槽位告警 L1318/1378 将 `specialistHandle` 写死为平台 canonical handle。 | 注入 `accountBotRegistry`：1) `resolveSpecialistContext(bot)` 返回 `{ platform, accountSlotId, accountLabel, specialistHandle }`，所有 `@boss-limin` / `@zhilian-2` 工单均被纳管监控；2) 上报卡片与 `[URGENT_BLOCKER_ESCALATION]` 精准填充 `accountSlotId`、`accountLabel`（优先实名）与真实 `specialistHandle`；3) 槽位级风控/掉线告警反查该槽位绑定专属 Bot handle（未绑副号回退 canonical handle）。 |
| `round-hygiene-supervisor.ts` | `SCHEDULED_SPECIALIST_HANDLE_TO_PLATFORM`、`RECRUITING_TICKET_HANDLES`、`RECRUITING_OPS_HANDLES`（L34–43）仅匹配固定 handle，导致副号专属 Bot 的定时任务与滞留工单不可见于 `recruit_ops_control` 与巡检！ | 注入 `accountBotRegistry`，通过 `resolveHandlePlatform(handle)` 动态解析所有活跃专属 Bot 的 `(platform, accountId)`，并在 `ActiveScheduleSummary` / `OpsOpenTicketSummary` 中附带可选 `accountId`、`accountLabel`，使 `@zp` 一键总览与治理全部主/副专属 Bot 的定时轮和工单。 |

---

## 4. Code-Level Bot-Account Hard Scope Gate & All 4 Host Gap Fixes

### 4.1 代码级 Bot-Account 硬作用域门禁（`BOT_ACCOUNT_SCOPE_VIOLATION`）

**拦截层级**：在 `dsh-plugin.ts` 的 **`ctx.tools.guard`**（同步/快拒层）与 **`tools/pre-execute`**（执行前槽位锁层）以及 **`tools.ts:resolveToolAccount`**（工具实现兜底层）三层一致执行，确保 **0 外部 HTTP 请求、0 CLI 子进程、0 误锁主号**。

**判定矩阵（针对所有 `recruit_channel_*` 与 `recruit_liepin_*` 渠道工具，不含跨平台只读花名册 `recruit_channel_accounts`）**：

| 调用方会话类型 | 省略 `account` | 显式传入与绑定一致的 `platform` + `account` | 显式传入不同 `platform` | 显式传入同平台其他 `account` |
| :--- | :--- | :--- | :--- | :--- |
| **副号专属 Bot**（如 `@boss-limin` → `boss:slot-2`，`scopeMode: 'strict'`） | 自动硬绑定到 `boss:slot-2`（`resolvedBy: 'bot_binding'`） | 允许，路由到 `boss:slot-2` | **硬拒 `BOT_ACCOUNT_SCOPE_VIOLATION`** | **硬拒 `BOT_ACCOUNT_SCOPE_VIOLATION`**（无论传 `default`、`陈帆` 还是 `slot-3`） |
| **主号 Bot**（如 `@boss` → `boss:default`，`scopeMode: 'primary_compat'`） | 自动路由到 `boss:default`（`resolvedBy: 'bot_binding'`） | 允许，路由到 `boss:default` | **硬拒 `BOT_ACCOUNT_SCOPE_VIOLATION`**（例如 `@boss` 调 `zhilian`） | 目标槽位**已有活跃专属 Bot**（如 `slot-2` 已绑 `@boss-limin`）→ **硬拒 `BOT_ACCOUNT_SCOPE_VIOLATION`**（提示改派 `@boss-limin`）；目标槽位为**存量未绑副号** → 兼容放行（保零破坏升级） |
| **总控 `@zp`** / 未绑定会话 | 走既有 `resolveChannelAccount` 多级解析 + Gap 2 漏扫警告 | 允许 | 允许 | 允许 |
| **`@xs` 销售提成** | 已被 `COMMISSION_RECRUITING_TOOL_FORBIDDEN` + `tools.deny`（59/59）硬拒 | 同左 | 同左 | 同左 |

**错误返回契约**：
```ts
{
  kind: 'deny',
  reason: '账号隔离红线：当前专属 Bot @boss-limin 已代码级硬绑定到「BOSS直聘 · 李敏 (boss:slot-2)」，禁止跨号操作「BOSS直聘 · 陈帆 (boss:default)」。请切换到对应专属 Bot @boss 或由 @zp 派单。',
  info: {
    name: 'RecruitingPolicyError',
    code: 'BOT_ACCOUNT_SCOPE_VIOLATION',
    boundPlatform: 'boss',
    boundAccountId: 'slot-2',
    boundHandle: 'boss-limin',
    requestedPlatform: 'boss',
    requestedAccount: 'default'
  }
}
```

**补充细节**：
1. **显式 `account` 匹配判断**：当绑定 Bot 传入 `account` 时，允许其传入自身绑定的 `accountId`（`slot-2`）、`slotKey`（`boss:slot-2`）、自身备注 `label` 或自身实名 `accountName`（经 `resolveChannelAccount` 明确解析命中本槽位即放行；解析到他号、歧义或不存在均直接拒绝 `BOT_ACCOUNT_SCOPE_VIOLATION`）。
2. **`recruit_liepin_*` 工具**：隐含 `requestedPlatform = 'liepin'`，同样纳入硬作用域检查（`@boss-limin` 误调 `recruit_liepin_search` 直接硬拒 `BOT_ACCOUNT_SCOPE_VIOLATION`）。
3. **动态系统提示注入**：在 `dsh-plugin.ts` 的 `agent/created`（L11417）中，若 `resolveBotForSession(sessionId)` 命中活跃账号绑定，追加高优先级系统提示段落告知当前绑定的 `(platform, accountId, accountName, @handle)`，从提示层与代码层双重对齐。

### 4.2 四处宿主机漏洞精确根治方案

#### Gap 1：`dsh-plugin.ts` `tools/pre-execute` 槽位解析与 `resolveChannelAccount` 100% 对齐

- **审计现状**：`dsh-plugin.ts:10176` 的 `resolveTargetSlotForCall(platform, args)` 仅做简单 `rawHint` 匹配，省略 `account` 时盲目回退 `default` 槽位，完全不识别：① 当前会话所属专属 Bot 绑定；② 候选人归属（`candidateOwnerAccountIds`）；③ 岗位归属（`jobId` / `jobTitle` → `syncedJobs`）；④ 单在线槽位（`single_online`）。结果副号专属 Bot 或通过 `jobId`/`candidateRef` 自动归属副号的工具调用，会在 `pre-execute` 阶段误锁 `default` 主号浏览器并误检主号风控锁！
- **精确修复**：
  1. 将 `resolveTargetSlotForCall` 升级为异步统一解析函数 `resolveTargetSlotForExec(platform, toolName, args, sessionId)`，调用同一个核心解析器 `resolveChannelAccount`（在 `account-resolver.ts` 新增最高优先级 **Tier 0：`boundAccountId?: string | null` → `resolvedBy: 'bot_binding'`**）：
     - 第一步：若 `sessionId` 对应活跃绑定 Bot，执行 §4.1 作用域校验；校验通过且锁死本槽位时直接返回 `boundAccountId`；
     - 第二步：未绑定会话（`@zp`）复用与 `tools.ts` 完全一致的 `buildPlatformSlotViews` + `jobPromptStore.listArchivedJobs` + `candidateOwnerAccountIds` 解析链；
     - 第三步：若 `resolveChannelAccount` 返回 `ACCOUNT_DISAMBIGUATION_REQUIRED` / `ACCOUNT_AMBIGUOUS_MATCH` / `ACCOUNT_NOT_FOUND`，直接在 `tools/pre-execute` 提前拒绝且**不获取任何浏览器锁**；
     - 第四步：将最终解析出的 `preTargetSlot`（含 `accountId`、`slotKey`）用于 `activeChannelCalls`、`tryAcquirePlatformTask`、`runWithPlatformMutex`、`evaluatePreExecuteGuard`、`acquireSessionTurnLock` 以及下方 Guard C（Gap 4），彻底消除锁错主号与误拦副号。

#### Gap 2：非绑定会话多号只读 `default_fallback` 强制回显 `resolvedAccount` 与 `otherOnlineAccounts`

- **审计现状（双层断裂，已全量定位）**：
  1. `account-resolver.ts:392` 虽然已返回 `otherOnlineAccounts`，但 `tools.ts:2353` 的 `resolveToolAccount` 直接丢弃了 `resolution.otherOnlineAccounts`，只返回 `resolution.resolved`；
  2. `tools.ts:2391–2398` 的 `formatAccountCliToolResult` 条件排除了 `resolvedBy === 'default_fallback'` 且 `accountId === 'default'` 的情况，导致省略 `account` 回退主号时连 `resolvedAccount` 都不返回；
  3. **隐藏关键断点**：`dsh-plugin.ts:1208` 的 `formatLosslessCliResult(res)` 仅返回 `{ ok, exitCode, category, data, errorCode, errorMessage, signal, durationMs, errorMeta? }`，**把 `tools.ts` 挂在顶层的 `resolvedAccount` 完全剥离掉了**！且 6 个 `projectRecruiting*Output` 精简投影函数也未透传该字段！
- **精确修复（端到端全链路打通）**：
  1. `tools.ts`：`resolveToolAccount` 接收可选 `sessionId`（由 `invokeCliTool` 的 `invokeOpts?.sessionId` 传入，先应用 Tier 0 `bot_binding`），返回 `{ resolved: ResolvedAccountInfo; otherOnlineAccounts?: AccountResolverCandidateSummary[] }`；
  2. `tools.ts:formatAccountCliToolResult`：
     - 只要平台存在多槽位或 `resolvedBy` 为 `bot_binding` / `default_fallback` / `explicit_*` / `job_owner` / `candidate_owner` / `single_online`，均输出 `formatted.resolvedAccount`；
     - 当 `resolved.resolvedBy === 'default_fallback'` 且 `otherOnlineAccounts?.length > 0` 时，强制附加：
       - `formatted.otherOnlineAccounts`（含每个未扫描在线账号的 `accountId`、`slotKey`、`label`、`accountName`、`botHandle`）；
       - `formatted.multiAccountWarning`: `"⚠️ 当前平台另有 N 个在线账号未扫描（李敏 @boss-limin 等）；本次仅查询了「陈帆 (default)」，如需全量覆盖请分别指定 account 或派单对应专属 Bot。"`
  3. `dsh-plugin.ts:formatLosslessCliResult`：显式透传 `resolvedAccount`、`otherOnlineAccounts`、`multiAccountWarning`；
  4. `dsh-plugin.ts` 的 6 个 `projectRecruiting*Output` 与 `renderChannel*Compact`：保留顶层 `resolvedAccount` / `otherOnlineAccounts` / `multiAccountWarning`，且当存在 `multiAccountWarning` 时在返回文本块顶部前置 1 行显眼提示条，确保 LLM 绝不漏看。

#### Gap 3：`AutoZhiyuPushService` & `ZhiyuPushService` 全链路 `accountId` 透传与槽位级推送锁

- **审计现状**：
  1. `auto-zhiyu-push-service.ts:110` 调用 `this.talentPoolStore.getTalentPoolCandidate(input.uid, input.platform)` 未传 `input.accountId`；
  2. `auto-zhiyu-push-service.ts:267` 调用 `this.zhiyuPushService.isUidPushInFlight(input.platform, canonicalUid)` 未传 `effectiveAccountId`；
  3. `zhiyu-push-service.ts:435–455` 的 `resolveLockKeys(platform, rawUids)` 未接 `accountId`，既在查 `getTalentPoolCandidate(bareUid, platform)` 时缺 `accountId`，又将单飞锁键拼为无槽位前缀的 `${platform}:${canonicalUid}`；导致同平台 A/B 两账号遇到同一 `uid` 时互相读串档案或误锁对方；
  4. `zhiyu-push-service.ts:1536` (`executeAutoPush`)、`1557/1621` (`inspectCandidates`)、`1385` (`executeHttpPush`)、`1707` (`previewOrExecuteBotPush`) 未将 `accountId` 传入 `resolveLockKeys` 与 `inspectCandidates`。
- **精确修复**：
  1. `auto-zhiyu-push-service.ts`：
     - L110：`getTalentPoolCandidate(input.uid, input.platform, input.accountId)`；
     - L267：`isUidPushInFlight(input.platform, canonicalUid, effectiveAccountId)`；
     - 同平台跨账号去重边界说明：G6b 跨平台防重循环（L334）仍保持 `peer.platform === input.platform` 跳过，避免跨平台冲突的同时，同平台不同槽位由独立 `accountId` 档案与推送锁隔离（若同平台同人已在另一账号完成推送，仍通过 `accountId` 精准归属而不串写档案状态）。
  2. `zhiyu-push-service.ts`：
     - `resolveLockKeys(platform, rawUids, accountId?: string | null)`：将 `accountId` 透传给 `getTalentPoolCandidate(bareUid, platform, accountId)`，解析 `scopedAcc = accountId?.trim() || detail?.profile.accountId?.trim() || DEFAULT_ACCOUNT_SLOT_ID`，锁键升级为 `${platform}:${scopedAcc}:${canonicalUid}`；
     - `isUidPushInFlight(platform, canonicalUid, accountId?: string | null)`：传入 `accountId` 时精确检查 `${platform}:${scopedAcc}:${canonicalUid}`；省略 `accountId`（兼容旧调用方）时检查 `${platform}:default:${uid}` 及任意 `${platform}:*:${uid}`；
     - `executeAutoPush`（L1536/1557/1621）：向 `resolveLockKeys` 与 `inspectCandidates` 透传 `input.accountId`；
     - `executeHttpPush`（L1385）与 `previewOrExecuteBotPush`（L1707/1725/1747）：当入参携带 `accountId`（或从 `existingRound` 槽位推导 `accountId`）时同步透传给 `resolveLockKeys` 与 `inspectCandidates`。

#### Gap 4：`Guard C`（`hasVerifiedFullOnlineResume`）按 `accountId` 与槽位 SQLite 账本隔离校验

- **审计现状**：
  1. `dsh-plugin.ts:10618` 调用 `host.talentPoolStore.hasVerifiedFullOnlineResume(targetPlat, ref)` 未传 `preTargetSlot?.accountId`；
  2. `talent-pool-store.ts:5928` 的 `hasVerifiedFullOnlineResume` 仅接收 2 个参数，内部 `findVerifiedFullResumeInIndex`（L5761）、`checkPlatformLedgerFullResume`（L5864）、`resolveLedgerUidForRef`（L5831）均忽略 `accountId`，且 SQLite 账本路径固定读取 `default` 主工作区的 `getLedgerFilePath(platform)`！导致 `boss:default` 读过某候选人简历后，`boss:slot-2` 跳过读简历也能绕过 Guard C 直接打招呼，反之 `boss:slot-2` 在自己副号账本里读过的简历还可能查不到！
- **精确修复**：
  1. `talent-pool-store.ts`：
     - 扩展签名 `hasVerifiedFullOnlineResume(platformOrRef, maybeCandidateRefOrUid?, accountId?: string | null)`（100% 向后兼容旧 1/2 参调用）；
     - 新增 `getLedgerFilePathForSlot(platform: PlatformId, accountId?: string | null): Promise<string>`：当 `accountId` 非空且不等于 `'default'` 时，从 `configStore.listPlatformAccountSlots(platform)` 定位对应 `slot.workspaceDir`，返回 `path.join(slot.workspaceDir, '招聘档案', platform, `${platform}-ledger.sqlite`)`（与 `hydrateFromLiepinLedgerAndRounds` L5015 路径规范完全一致）；`default` 保持 `getLedgerFilePath(platform)`；
     - `findVerifiedFullResumeInIndex(index, target, platform, accountId?)`：当 `cleanAccId` 非空时，校验 `entryAccountId = entry.accountId?.trim() || 'default'`：
       - `cleanAccId !== 'default'` 时**严格要求** `entryAccountId === cleanAccId`（绝不允许副号借用主号或其他副号的已读简历绕过 Guard C）；
       - `cleanAccId === 'default'` 时匹配 `entryAccountId === 'default'`（兼容历史无 `accountId` 字段的旧记录）；
     - `resolveLedgerUidForRef(target, platform, accountId?)` 与 `checkPlatformLedgerFullResume(platform, target, accountId?)` 改读 `getLedgerFilePathForSlot(platform, accountId)`；
  2. `dsh-plugin.ts:10618`：传入 `preTargetSlot?.accountId`（`hasVerifiedFullOnlineResume(targetPlat, ref, preTargetSlot?.accountId)`）。

---

## 5. Security, Privacy, Model Policy & `@xs` Deny Parity

### 5.1 模型继承与零密钥策略

- 新建副号专属 Bot 自动继承同平台主专员 Bot 的 `model` 字段；若主 Bot 未配置或暂不存在，统一回退默认轻快高性价比模型 `cas/glm-5.3-flash`（不擅自升配高成本模型）。
- `account-bot-bindings.json` 与 `parked-bots.json` 严格只存 Bot 元数据、槽位键与句柄映射，**0 密钥、0 Cookie、0 Token、0 个人绝对路径**，文件权限强制 `0600`（目录 `0700`）。
- 并发安全：单槽位 `provision` 使用内存 `inFlightProvision` Map 合并并发请求；所有 JSON 落盘走单飞串行队列 + `tmp + fsync + rename` 原子写。

### 5.2 `@xs` 销售提成隔离与 58 → 59 工具全量同步清单

新增 `recruit_account_bot_provision` 后，插件暴露的原生招聘工具总数由 **58 → 59**。以下全部位置必须在 M1/M2 同步更新并由 Vitest + Eval 强校验（**任何一处漏改即单测红灯**）：

| 类别 | 文件路径 | 同步项 |
| :--- | :--- | :--- |
| 运行时常量（SSOT） | `packages/dsh-plugin-recruiting/src/host/services/commission-isolation.ts` | `ALL_RECRUITING_TOOL_NAMES`（58 → 59，加入 `'recruit_account_bot_provision'`），注释同步更新 |
| 运行时 `@xs` 同步 | `packages/dsh-plugin-recruiting/src/host/services/commission-runtime.ts` | 自动引用 `ALL_RECRUITING_TOOL_NAMES`（自动达 59/59） |
| 插件注册与门禁 | `packages/dsh-plugin-recruiting/src/host/dsh-plugin.ts` | 新增 `recruit_account_bot_provision` `defineTool` 规范（共 59 个）、更新 L319 `共 58 个工具` → `共 59 个工具`、在 `ctx.tools.guard` 与 `tools/pre-execute` 增加仅限 `@zp` 直接对话门禁（自动覆盖 `@xs` 与 `[DINGTALK_HM_SESSION]` 硬禁） |
| 初始化脚本 | `scripts/setup-recruiting-bots.mjs` | `FALLBACK_ALL_RECRUITING_TOOL_NAMES`（58 → 59，加入 `'recruit_account_bot_provision'`）；同步支持保留已存在的副号专属 Bot 且 `disabledPlatforms` 停放联动 |
| 预设人设 | `presets/bots-team.json` | `commonRules` 中 `共 58 个` → `共 59 个`；`@zp` `persona` 补充专属 Bot 派单与 `recruit_account_bot_provision` 能力说明 |
| Eval Suites（8 处） | `packages/dsh-plugin-recruiting/eval/{beisen-eval-suite,beisen-offer-eval-suite,item-332-eval-suite,item-339-eval-suite,item-340-eval-suite,item-342-eval-suite,item-347-eval-suite,multi-account-eval-suite}.ts` | 工具数断言 `58` → `59` |
| Unit / Integration Tests（16 处） | `packages/dsh-plugin-recruiting/tests/{beisen-offer-protocol,boss-accept-attachment,bot-zhiyu-push-tools,chat-attachment-tools,dsh-cordis-adapter,item-223-calibration-bot-loop,item-238-ux-and-zp-soul,item-242-download-and-liepin-contact,item-244-four-platform-hydration,item-332-zhilian-antiban-and-tmpdir,item-339-zp-clear-dead-lock,item-340-chief-of-staff.eval,item-369-desktop-ui,item-372-selfheal-and-zp-full-sweep,multi-platform,sales-commission-workspace}.test.ts(x)` | 核对并更新所有硬编码 `58` 的数量断言至 `59`（或优先改为引用 `ALL_RECRUITING_TOOL_NAMES.length`） |

### 5.3 生产安全与外部零影响

- Vitest 防误写护栏：`AccountBotService` 所有对 `bots.json` 的读写均沿用 `BotVisibilityReconciler` 的 `VITEST === 'true' && !isInsideDirSync(botsJsonPath, os.tmpdir())` 拦截护栏，杜绝单测污染本机真实 `~/.dsh`。
- 0 Gravity Wave 影响：不读取、不修改、不发请求至任何 `yinlibo-*` 设备或配置。

---

## 6. Golden Eval Plan（`E-380-01` .. `E-380-10` ↔ `AC-01` .. `AC-10`）

新建独立评测套件 `packages/dsh-plugin-recruiting/eval/account-dedicated-bots-eval-suite.ts`（并接入 `eval/run-eval.mjs` 及对应 Vitest 单测 `tests/item-380-account-dedicated-bots.test.ts`、`tests/item-380-desktop-ui.test.tsx`），1:1 映射 PRD 全部 10 条验收标准：

| Eval ID | 对应 AC | 覆盖场景与确定性断言 |
| :--- | :--- | :--- |
| **`E-380-01`** | AC-01 | **新建账号一步到位 + 扫码实名自动同步 + 手改锁定**：`POST /api/recruiting/channels/boss/accounts` 携带 `autoCreateBot: true`，断言 1 秒内同时生成 `boss:slot-2` 与热注册专属 Bot（mock `/__dsh_bots/save` 收到正确 `team='team'`、`autoApprove=true`、继承主 Bot `model` 与技能），绑定文件权限 `0600`；模拟 `ChannelCoordinator` 收到 `accountName: "李敏"`，断言显示名自动刷新为 `BOSS·李敏` 且 `handle` 保持稳定；模拟同平台重名自动追加 `#2`；模拟 HR 在 `bots.json` 手动改为 `BOSS·华东硬件专线` 后再次触发 `accountName` 变更，断言立标 `customNameLocked = true` 且手改名 0 覆写。 |
| **`E-380-02`** | AC-02 | **存量未绑副号单点/批量一键补建 + 幂等防重 + 桌面直达跳转**：预置 2 个存量未绑副号（`slot-2`、`slot-3`），验证单点 `POST :accountId/bot` 与批量 `POST provision-bots` 均 100% 成功；连续并发调用 5 次 `provision` 仅生成 1 个 Bot、0 僵尸重复；单测验证 `findBotRowByHandle(rail, 'boss')` 精确命中 `@boss` 而绝不误点 `@boss-limin`，点击 `@boss-limin` 准确关闭覆盖层并触发对应行点击。 |
| **`E-380-03`** | AC-03 | **主号零破坏 & 单账号零噪点**：单账号平台升级后主号保持 `@boss`/`@zhilian`/`@liepin`/`@job51` 与历史会话不变；UI 单测验证 `slots.length === 1` 时不渲染批量补建按钮与多余槽位计数；进入多账号态（`>=2` 槽位）后主号显示名同步带实名且 handle 不变。 |
| **`E-380-04`** | AC-04 | **代码级硬作用域隔离（`BOT_ACCOUNT_SCOPE_VIOLATION`）**：在 `@boss-limin`（绑定 `boss:slot-2`）会话中执行只读与写工具省略 `account` → 断言自动路由到 `boss:slot-2`；故意传 `account: "default"` 或 `platform: "zhilian"` 或调用 `recruit_liepin_search` → 断言在 `ctx.tools.guard` / `tools/pre-execute` 硬拒 `BOT_ACCOUNT_SCOPE_VIOLATION` 且 CLI/网络调用次数严格为 `0`；主号 `@boss` 尝试传已绑专属 Bot 的 `account: "slot-2"` 同样硬拒 `BOT_ACCOUNT_SCOPE_VIOLATION`，传未绑存量 `slot-3` 兼容放行。 |
| **`E-380-05`** | AC-05 | **真并行互不影响与风控/接管单号隔离**：模拟 `@boss` 与 `@boss-limin` 同时运行两路独立工具调用，断言分别持有 `boss:default` 与 `boss:slot-2` 独立互斥锁可并发推进；在 `boss:default` 写入 `platform-stop.json` 风控锁与人工接管锁，断言 `@boss` 立即阻断，而 `@boss-limin` 全程正常执行读写 0 阻断。 |
| **`E-380-06`** | AC-06 | **4 处宿主机漏洞全清零回归**：① Gap 1：副号专属 Bot 或按 `jobId`/`candidateRef` 归属 `slot-2` 的工具调用在 `pre-execute` 精确锁定 `boss:slot-2`（`boss:default` 锁计数为 `0`）；② Gap 2：`@zp` 在双在线账号下省略 `account` 调只读工具，断言经 `formatLosslessCliResult` 与 `render` 后的最终 LLM 输出仍完整包含 `resolvedAccount`、`otherOnlineAccounts` 与漏扫警告；③ Gap 3：同平台同 `uid` 在 `boss:default` 与 `boss:slot-2` 分别归档原件，断言 `AutoZhiyuPushService` 与 `ZhiyuPushService` 按 `accountId` 独立取档与加锁、互不误锁；④ Gap 4：仅在 `boss:default` 读取完整在线简历后，`boss:slot-2` 尝试对同 `uid` 打招呼被 Guard C 硬拒，仅在 `boss:slot-2` 读完完整简历后方放行。 |
| **`E-380-07`** | AC-07 | **移除副号默认软停放、彻底删除与平台隐藏联动**：默认 `DELETE` 副号后断言 Bot 完整移入 `parked-bots.json`（`reason: 'account_removed'`）并从 `bots.json` 隐藏，同槽位重建时无损恢复原 `id`/`handle`/`sessionId`；勾选 `botAction=delete` 后断言调用 `/__dsh_bots/delete`（或离线移除）并将 handle 记入 `retiredHandles` 永不复用；Group B 禁用 `boss` 平台时 `BotVisibilityReconciler` 同步停放 `@boss` + `@boss-limin`，重新启用后两者全数恢复且先前因 `account_removed` 停放的 `@boss-old` **绝不被误复活**。 |
| **`E-380-08`** | AC-08 | **`@zp` 工具、哨兵、巡检与 `@xs` 59/59 隔离**：`@zp` 调用 `recruit_account_bot_provision` 成功补建并返回结构化清单；`recruit_channel_accounts` 正确返回每槽位 `bot` 摘要；`specialist-blocker-watcher` 对 `@boss-limin` 工单报错/卡点上报含 `李敏` 与 `@boss-limin` 的精准提醒卡片；`round-hygiene-supervisor` 纳管 `@boss-limin` 定时轮与工单；`@xs` 对 `recruit_account_bot_provision`（含静态 `tools.deny` 59/59 与运行时 `ctx.tools.guard`）100% 硬拒，外部 `[DINGTALK_HM_SESSION]` 与普通专员 Bot 同样 100% 硬拒；手改名 `@boss-limin` 为 `华东硬件专线` 后依然维持 `recruiting` 域跨城隔离。 |
| **`E-380-09`** | AC-09 | **桌面 1440×900 亮/暗双主题视觉与移动端零硬编码核验**：在真实 Orca Browser 捕获 `1440×900` 亮/暗主题全路径截图（单号简洁态、多号已绑/未绑混排、`+ 添加账号` 浮层 0px 推挤、一键创建成功原地变形、移除默认软停放 vs 勾选硬删确认横幅、5 槽上限、单号风控暂停隔离态），通过 Gemini Stage 4 Visual QA（0 P0 缺陷）；静态/单测断言 `apps/mobile/lib/` 0 硬编码 4 handle 且全部生成 handle 匹配 `/^[a-z0-9][a-z0-9-]{0,31}$/`。 |
| **`E-380-10`** | AC-10 | **工程与安全门禁**：Node v24 `npm run build` 0 错、`npm run lint`（`--max-warnings 0`）0 告警、全量 `vitest run` 绿、`npm run eval` 全绿、`security-audit.sh` 0 告警、`git diff --stat patches/ services/ apps/mobile/` 严格 0 bytes。 |

---

## 7. Implementation Milestones（M1 → M2 → M3）

### Milestone 1（M1）：Host Core、代码级硬隔离与 4 处宿主机漏洞根治

1. 新增 `packages/dsh-plugin-recruiting/src/shared/pinyin-slug.ts`（零依赖 GB2312 一级字表拼音 slug 生成与 handle 规范校验）并扩展 `src/shared/types.ts`（`AccountSlotBotSummary`、`ChannelAccountSlotStatusView.bot`、`AccountBotBindingRecord` 等）。
2. 新建 `packages/dsh-plugin-recruiting/src/host/services/account-bot-service.ts`（`AccountBotRegistry` 持久化 `0600`、模板克隆与模型继承、loopback `/save`/`/delete` + 离线原子写兜底、单槽幂等锁、`ChannelCoordinator.subscribe` 实名自动同步与 `lastSyncedBotName` 手改漂移锁定）。
3. 升级 `bot-visibility-reconciler.ts` 至 `parked-bots.json` v2（支持多 handle 与 `disabledPlatforms` / `account_removed` 双原因隔离）。
4. 升级 `commission-isolation.ts`（`ALL_RECRUITING_TOOL_NAMES` 58 → 59 + 注册表感知 `isRecruitingBotRecord`）、`specialist-blocker-watcher.ts`、`round-hygiene-supervisor.ts`。
5. 落地 §4.1 代码级硬作用域门禁（`BOT_ACCOUNT_SCOPE_VIOLATION`）与 §4.2 全部 4 处宿主机漏洞修复（`account-resolver.ts` Tier 0 `bot_binding`、`dsh-plugin.ts` `resolveTargetSlotForExec` + `formatLosslessCliResult` + Guard C `accountId`、`tools.ts` `recruit_account_bot_provision` + `recruit_channel_accounts.bot` + `formatAccountCliToolResult`、`auto-zhiyu-push-service.ts` + `zhiyu-push-service.ts`、`talent-pool-store.ts` 槽位级 `hasVerifiedFullOnlineResume` 与 SQLite 路径）。
6. 扩展 `http-api.ts` 新增/增强 5 条多账号 Bot 生命周期路由，并在 `dsh-plugin.ts` 接入 `AccountBotService`。
7. 同步更新 `scripts/setup-recruiting-bots.mjs`（59 工具兜底 + 兼容副号专属 Bot 停放/保留）与 `presets/bots-team.json`（59 工具文案 + `@zp` 专属 Bot 调度规则）。

### Milestone 2（M2）：Desktop UI 1:1 对齐 Gemini Spec 与零补丁直达跳转

1. 升级 `packages/dsh-plugin-recruiting/src/client/lib/bots-panel-bridge.ts`：新增精确 `findBotRowByHandle` + `handleOpenBotChat`（带 600ms 瞬时重试与 `/__dsh_bots/state` 触发），透传 `onOpenBotChat` 至 `EmbeddedRecruitingSuiteOverlay`。
2. 升级 `packages/dsh-plugin-recruiting/src/client/lib/api-client.ts`：新增 `provisionAccountBot`、`provisionAllAccountBots` 并扩展 `createChannelAccount({ autoCreateBot })` 与 `removeChannelAccount({ botAction })`。
3. 严格按 `docs/01.5-account-dedicated-bots-ui-spec.md` 与 `docs/prototype-account-dedicated-bots/index.html` 改造 `ChannelBrowserTab.tsx`：
   - 维持 `34px` 紧凑槽位条与单账号零噪点；
   - 多账号态沿用 `●` 实线主号 / `○` 虚线副号语义色，胶囊内嵌 `@handle` 直达芯片或 `+ 一键创建 Bot`（含 loading 禁重、失败重试）；
   - 右侧条件展示 `✦ 一键补建全部副号 Bot (N)`（全部绑定后自动消失）与 `N/5 账号 · 代码级硬隔离`；
   - `+ 添加账号` 改为锚定悬浮 Popover（`0px` WebView 推挤），默认勾选「同时一键创建专属 Bot」并实时预览 `BOSS·{备注} (@boss-{slug})`；
   - 移除副号确认横幅默认软停放，提供非默认勾选项「连同彻底删除该专属 Bot 定义」联动危险按钮文案；
   - 5 槽上限禁用提示、单号风控暂停隔离横幅与实名自动同步轻提示。

### Milestone 3（M3）：三层验证、Orca Browser 实拍与 Gemini Stage 4 Visual QA

1. **L1/L2 自动化测试与 Eval**：
   - 新增 `tests/item-380-account-dedicated-bots.test.ts`、`tests/item-380-desktop-ui.test.tsx` 与 `eval/account-dedicated-bots-eval-suite.ts`（完整覆盖 `E-380-01` .. `E-380-10`）；
   - 同步更新 24 处历史测试/Eval 文件中的 `58 → 59` 工具数断言；
   - 执行 Node v24 `build`、`lint --max-warnings 0`、全量 `vitest run`、`eval` 与 `security-audit.sh`。
2. **L3 真实桌面渲染与视觉门禁**：
   - 在 Orca Browser 中以 `1440×900` 亮/暗双主题渲染核心状态并截图存档至 `docs/evidence-item-380/`；
   - 提交 `bot:UI设计师-Gemini` 执行 Stage 4 Visual QA（须达成 0 P0 缺陷、WebView 高度 `>= 90%`、Popover `0px` 偏移、0 Console/Network 报错）。
3. **发布前零触碰核验**：确认 `patches/`、`services/relay-gateway/`、`apps/mobile/` 严格 `0 bytes` 变更，归档 Stage 3 验证报告与 Stage 4 放行清单。
