# Tech Spec & Eval：四平台原生多账号支持（猎聘 / BOSS / 智联 / 51job）

- **文档版本**：v1.0（Gate 2 待审）
- **关联 PRD**：[`docs/01-multi-account-prd.md`](./01-multi-account-prd.md)（Gate 1 已批准，主人指示跳过三模型 UI 比稿直接进入 Gate 2）
- **关联事项**：Orca Item #161
- **涉及仓库**：
  1. `ciqtek-aitea/recruiting-skills`（轻量 opt-in 状态目录环境变量隔离，老模式零改动）
  2. `ciqtek-aitea/ciqtek-zhiyu-dsh`（Electron 多分区补丁 + 招聘插件后端/前端/Presets/Eval）

---

## 1. 深度前置审计发现（为什么要跨双仓做隔离？）

在设计方案前，我们对 `recruiting-skills` 与 `ciqtek-zhiyu-dsh` 做了全量源码核查，发现一个**关键隐藏碰撞点**——如果不处理，即使给不同账号分了不同 `--workspace`，同平台双号依然会互相卡死或串停：

| 平台 | `recruiting-skills` 当前全局共享文件（`~/.local/state/<platform>-operations/`） | 多号并发后果（若不改造） |
|---|---|---|
| **猎聘 / 51job** | `platform-stop.json`、`account.lock`（未绑定时）、`qr-login.lock` | A 号触发暂停或过期，**B 号被连坐停跑** |
| **BOSS** | 硬编码全局 `platform-stop.json`、`chat-coexistence-verification.json`（单 `userId`）、未绑定 `last-request.json` | A 号失效/风控，**B 号全部报错停止** |
| **智联** | 未配 `account-state-bindings.json` 时全局共用 `account.lock`、`last-request.json`、`platform-stop.json`；配了仍检查 `common/platform-stop.json` | **双号无法并行，且互相锁死节流与停止态** |

### 根治策略：双仓极简零损隔离（`RECRUITING_STATE_ROOT`）
- **`default` 主账号槽位**：**不设置** `RECRUITING_STATE_ROOT`，100% 沿用现有 `~/.local/state/<platform>-operations/`、原 Electron 分区与原 `hrWorkspace` —— **老用户升级零重登、零迁移风险、零数据丢失**。
- **新增副账号槽位（如 `slot-2`）**：由 DSH 插件在子进程环境变量自动注入 `RECRUITING_STATE_ROOT=~/.local/state/<platform>-operations/slots/<accountId>`，并配合独立 Electron 分区与独立子工作区目录 —— **实现磁盘、锁、Cookie、节流、停止态、SQLite 台账、浏览器进程 100% 物理隔离**。

---

## 2. 系统架构与隔离拓扑

```mermaid
flowchart LR
  HR["HR 桌面端 (4 平台入口 + 顶栏切号条)"] --> UI_A["Webview 槽位 A\npersist:dsh-recruit-boss"]
  HR --> UI_B["Webview 槽位 B\npersist:dsh-recruit-boss-slot-2"]

  ZP["@zp 总控 / @boss 单专员"] --> Resolver["AccountResolver\n(点名/实名/岗位唯一归属/写操作歧义HITL)"]
  Resolver -->|"boss:default"| CoordA["ChannelCoordinator + NodeCliRunner\n独立队列 / 独立互斥锁 / 独立缓存"]
  Resolver -->|"boss:slot-2"| CoordB["ChannelCoordinator + NodeCliRunner\n独立队列 / 独立互斥锁 / 独立缓存"]

  UI_A -.->|"单向只读 Cookie 同步"| StateA["Default Workspace + Legacy StateRoot\n(老用户 100% 兼容)"]
  CoordA --> StateA

  UI_B -.->|"单向只读 Cookie 同步"| StateB["hrWorkspace/accounts/boss/slot-2\nRECRUITING_STATE_ROOT=.../slots/slot-2"]
  CoordB --> StateB

  StateA --> Pool["校准台 TalentPoolStore & JobPromptStore\n(带 platform + accountId + accountLabel 来源)"]
  StateB --> Pool
```

**核心不变量（Invariants）**：
1. **跨账号 0 耦合**：同平台账号 A 与账号 B 的锁键分别为 `boss:default` 与 `boss:slot-2`，共享 0 个互斥锁、0 个内存缓存键、0 个磁盘状态文件、0 个 Electron 分区。A 号跑任务或停机，B 号完全不受影响、可同时独立运行。
2. **单账号内 100% 防风控零回退**：同一 `(platform, accountId)` 内部依然严格单线串行（`CHANNEL_CONFLICT_ACTIVE_TASK`）、禁止 Shell 并发绕过、禁止 Bot 自解风控锁（`BOT_CLEAR_HOLD_FORBIDDEN`）、四平台永久禁岗位写（`BOT_JOB_WRITE_DISABLED`）。
3. **单 Bot 不裂变**：保持 `@liepin` / `@boss` / `@zhilian` / `@job51` + `@zp` 现有架构；`@xs` 销售提成隔离同步升级为 **40/40** 工具全屏蔽。

---

## 3. 详细技术设计

### 3.1 仓库一：`recruiting-skills` 最小化 `RECRUITING_STATE_ROOT` 隔离

仅增加 opt-in 环境变量读取（未设置时 100% 保持现网路径，零行为变化）：
- **安全校验**：若设置了 `RECRUITING_STATE_ROOT`，校验为绝对路径且不含 `..` 越界、非符号链接逃逸，启动时按 `0700` 创建目录。
- **四平台 + Core 接入点**：
  1. `packages/recruiting-core/operations.mjs`：新增 `resolveOperationsStateRoot(platform, explicitRoot)`，优先 `explicitRoot` → `process.env.RECRUITING_STATE_ROOT` → `~/.local/state/${platform}-operations`。
  2. `packages/liepin`（`cli/run.mjs` / `cli/doctor.mjs` / `runtime.mjs` / `scripts/operations.mjs`）：`lockRoot` 与 `platform-stop.json` 统一走 `resolveOperationsStateRoot('liepin')`。
  3. `packages/51job`（`cli/runner.mjs` / `cli/doctor.mjs` / `scripts/operations.mjs`）：统一走 `resolveOperationsStateRoot('51job')`。
  4. `packages/boss`（`scripts/platform-stop.mjs` / `bridge.mjs` / `account-session.mjs` / `request-pacing.mjs` / `journal.mjs` / `cli/platform.mjs`）：`platform-stop.json`、`chat-coexistence-verification.json`、`account-sessions/`、`last-request.json` 与 journal 根目录统一优先取 `RECRUITING_STATE_ROOT`（兼容已有 `BOSS_OPERATIONS_STATE_DIR` / `BOSS_LAST_REQUEST_FILE`）。
  5. `packages/zhilian`（`scripts/account-state.mjs` / `scripts/zhilian.mjs` / `cli/dispatch.mjs`）：当 `RECRUITING_STATE_ROOT` 显式设置时，直接以该目录作为独立 `stateRoot`（`account.lock`、`last-request.json`、`platform-stop.json`），且**不读取**全局 `common/platform-stop.json`；未设置时保持原有 `account-state-bindings.json` + `common` 逻辑不变。
  6. `packages/auth/qr-login.mjs`：`stateRoot` 优先取 `RECRUITING_STATE_ROOT`。

### 3.2 仓库二 A：Electron 桌面端补丁（`patches/dsh-desktop-recruiting-bridge.patch`）

修改 `apps/desktop/src/browser-guests.ts`、`ipc.ts`、`main.ts`、`preload-browser.ts` 及 `packages/client/ui-sidebar-browser/src/types.ts`：
1. **分区白名单放开**：
   ```ts
   const RECRUIT_PERSISTENT_PARTITION =
     /^persist:dsh-recruit-(zhiyu|beisen|(?:liepin|boss|zhilian|51job)(?:-[a-z0-9][a-z0-9-]{0,23})?)$/
   const RECRUIT_REMOVABLE_SLOT_PARTITION =
     /^persist:dsh-recruit-(liepin|boss|zhilian|51job)-[a-z0-9][a-z0-9-]{0,23}$/
   ```
2. **动态域名解析**：将静态字典 `RECRUIT_SNAPSHOT_PARTITION_DOMAINS[partition]` 替换为 `resolveRecruitSnapshotDomain(partition)`，先校验通过 `RECRUIT_PERSISTENT_PARTITION` 后再按前缀映射到 `liepin.com` / `zhipin.com` / `zhaopin.com` / `51job.com` / `italent.cn`（不放行 `zhiyu` / `commission`）。
3. **新增安全清理 IPC（`browserClearPartition`）**：
   - 仅允许匹配 `RECRUIT_REMOVABLE_SLOT_PARTITION` 的**非默认副号分区**（硬拒 `default`、`beisen`、`zhiyu`、`commission`）；
   - 若该分区仍存在活跃 guest lease，直接拒绝；
   - 执行 `session.fromPartition(partition).clearStorageData()` 并从 `this.partitions` 移除缓存，防止删槽位后残留 Cookie。
4. **单测补齐**：扩展 `apps/desktop/tests/browser-guests.spec.ts` 覆盖多槽位分区、快照域名提取、合法/非法清理拦截。

### 3.3 仓库二 B：槽位注册表与数据模型（`src/shared/*` + `config-store.ts`）

1. **槽位标识与约束**：
   - `DEFAULT_ACCOUNT_SLOT_ID = 'default'`
   - 副号槽位 ID 生成规则：`slot-${n}`（或 `a-${shortHash}`），严格匹配 `/^[a-z0-9][a-z0-9-]{0,23}$/`，禁止保留词（`default|all|auto|common|slots|beisen|zhiyu|commission`），每平台上限 **5 个槽位**。
   - 复合键：`ChannelSlotKey = `${PlatformId}:${string}``。
2. **持久化配置（`RecruitingPluginConfig`）**：
   ```ts
   export interface ChannelAccountSlotConfig {
     accountId: string          // 'default' | 'slot-2' | ...
     label: string              // HR 可编辑备注名（默认 '主账号' / '账号 2'）
     isDefault?: boolean        // 平台默认展示/回退槽位
     createdAt: string
   }
   // config.channelAccounts?: Partial<Record<PlatformId, ChannelAccountSlotConfig[]>>
   ```
3. **零损兼容映射规则**：
   - 任意平台在 `config.channelAccounts` 缺失时自动补齐 `[{ accountId: 'default', label: '主账号', isDefault: true, createdAt }]`；
   - `accountId === 'default'`：
     - `partition`: `persist:dsh-recruit-${platform}`
     - `workspaceDir`: `config.hrWorkspace`
     - `sessionPath`: 原平台默认路径（兼容 `config.liepinSessionPath`）
     - `stateRoot`: `undefined`（不注入 `RECRUITING_STATE_ROOT`）
   - `accountId !== 'default'`：
     - `partition`: `persist:dsh-recruit-${platform}-${accountId}`
     - `workspaceDir`: `<hrWorkspace>/accounts/${platform}/${accountId}`
     - `stateRoot`: `~/.local/state/${platform}-operations/slots/${accountId}`
     - `sessionPath`: `<stateRoot>/session.json`

### 3.4 仓库二 C：Host 核心服务全链路双键化

1. **`ChannelCoordinator` (`channel-coordinator.ts`)**：
   - 内部 10 张状态/锁/快照/客户端 Map 全部由 `PlatformId` 升级为 `ChannelSlotKey`（`${platform}:${accountId}`）；
   - `resolvePlatformStopCandidatePaths(platform, accountId)`：`default` 走旧路径，副号仅读 `${stateRoot}/platform-stop.json`，彻底杜绝跨号连坐；
   - `ChannelSessionStatus` 增加 `accountId: string`、`accountLabel: string`、`slotKey: ChannelSlotKey`、`partition: string`、`isDefault: boolean`；
   - SSE 广播同时推送精准槽位事件，兼容旧监听方。
2. **`NodeCliRunner` (`node-cli-runner.ts`)**：
   - 内部队列/锁/AbortController/节流时间戳 Map 全部改为 `ChannelSlotKey` 索引；
   - 全部 9 张进程内缓存 Map（智联/BOSS 候选人、会话、历史、附件、游标）键名前缀加上 `${slotKey}::`，杜绝同候选人跨账号串缓存；
   - 每次调用按 `(platform, accountId)` 解析 `slot.workspaceDir`、`slot.sessionPath` 与可选 `slot.stateRoot`（注入子进程 `env.RECRUITING_STATE_ROOT`）。
3. **`dsh-plugin.ts` & `guard-policy.ts`（真正无阻塞并行 + 精准锁）**：
   - `activeChannelCalls` 改为按 `ChannelSlotKey` 追踪；
   - `tools/pre-execute` 按解析出的目标 `ChannelSlotKey` 校验并发与获取锁：同平台不同账号（如 `boss:default` vs `boss:slot-2`）**零冲突直接并行放行**；同一账号并发依然硬拒 `CHANNEL_CONFLICT_ACTIVE_TASK`；
   - **修复 `turn/start` 全局全锁问题**：不再在 `turn/start` 盲锁全部 4 个平台的所有槽位；改为在工具实际命中某 `(platform, accountId)` 时，仅锁定该槽位对应的 `<webview>`（`ai_running` / `sessionTurnActive`），并在该槽位调用/轮次结束后释放，**彻底保证账号 A 跑 AI 时账号 B 的浏览器 100% 自由可用**。
4. **单 Bot 智能路由（`AccountResolver`）与工具契约（`tools.ts` / `commission-isolation.ts`）**：
   - 新增 1 个只读工具 **`recruit_channel_accounts`**（返回 4 平台全部槽位的 `accountId`、`label`、`accountName`、`isDefault`、`state`、`isAiRunning`、`hasHold`、`syncedJobCount`）；
   - **`ALL_RECRUITING_TOOL_NAMES`（`commission-isolation.ts`）同步从 39 升级至 40**，保持 `@xs` 100% 全量屏蔽；
   - 全部 `recruit_channel_*` 与 `recruit_liepin_*` 工具增加可选参数 `account?: string`；
   - `AccountResolver` 严格执行 PRD 5.1 四档规则：
     1. 传入 `account`：依次精确匹配 `accountId` → 忽略大小写匹配 `label` / `accountName`（若命中多个返回候选列表要求澄清）；
     2. 未传 `account` 且平台仅 1 个槽位：自动走 `default`；
     3. 未传 `account`、平台多槽位且传入 `jobId`/`jobTitle`：若在 `JobPromptStore` 已同步在招岗中唯一命中某在线账号，自动路由并在结果附 `resolvedAccount`（`resolvedBy: 'job_owner'`）；
     4. 未传 `account`、平台多槽位且无唯一归属：
        - **写操作**（`greet` / `send` / `request_attachment` / `mark_read` / 任何外发动作）：**0 网络硬拒并返回 `ACCOUNT_DISAMBIGUATION_REQUIRED` + 在线账号列表**，强制 Bot 先向 HR 确认；
        - **只读汇总**（如 `status` / `jobs`）：未指定时明确告知可用账号或按需汇总各在线账号结果。
5. **数据存储与移动端向后兼容**：
   - **`TalentPoolStore`**：`TalentPoolIndexEntry` 新增可选 `accountId?: string`、`accountLabel?: string`；`default` 槽位主键保持 `${platform}:${uid}`（100% 兼容存量数据），副号槽位主键采用 `${platform}:${accountId}:${uid}`（防 account-scoped UID 碰撞）；`hydrateFromLiepinLedgerAndRounds` 遍历主工作区 + 全部活跃副号工作区的 SQLite 账本。
   - **`CaptureBatchStore`**：`activeSessionByPlatform` / `ticketBatchIdByPlatform` / `candidateContextCache` 升级为 `ChannelSlotKey` 维度，批次与候选人记录 `accountId` + `accountLabel`。
   - **`JobPromptStore`**：`LiveJobDiscoveryItem` 与岗位来源记录新增 `accountId`、`accountLabel`、`accountName`；`runLiveJobsSync` 遍历全部在线 `(platform, accountId)` 合并同步，不再覆盖同平台其他账号的在招岗。
   - **`RecruitingMobileBridge`**：候选人与批次 DTO 仅做增量可选字段 `accountId` / `accountLabel` 透传，100% 兼容现网移动端 v1.2.4。

### 3.5 HTTP API 契约（`http-api.ts`）

| 端点 | 方法 | 用途与兼容性 |
|---|---|---|
| `/api/recruiting/channels/accounts` | `GET` | 返回 4 平台全部槽位配置与实时状态（按平台分组 + 扁平列表） |
| `/api/recruiting/channels/:platform/accounts` | `POST` | 新增槽位（Body: `{ label? }`，上限 5 个；自动初始化子工作区与独立目录） |
| `/api/recruiting/channels/:platform/accounts/:accountId` | `PATCH` | 修改备注名 `label` 或设为默认 `isDefault: true` |
| `/api/recruiting/channels/:platform/accounts/:accountId` | `DELETE` | 移除非默认空闲槽位（运行中返回 409，默认槽位返回 400；返回 `{ removed, partition }` 供桌面端清理分区；不删校准台历史） |
| `/api/recruiting/channels/:platform/sync-snapshot` | `POST` | 兼容扩展：支持 Body/Query 传入可选 `accountId`（缺省 `'default'`） |
| `/api/recruiting/channels/:platform/mode` | `POST` | 兼容扩展：支持可选 `accountId` |
| `/api/recruiting/channels/:platform/clear-stop` | `POST` | 兼容扩展：支持可选 `accountId`（仅清指定槽位的停止锁） |
| `/api/recruiting/job-prompts/sync-jobs` | `POST` | 兼容扩展：默认同步目标平台（或全平台）下**全部在线账号**的在招岗，支持可选 `accountId` 定点同步 |

### 3.6 前端极简 UI 方案（直接落标现有视觉系统，浅色/深色双主题适配）

1. **`ChannelBrowserTab.tsx`（顶栏紧凑切号条 + 槽位级保活）**：
   - 顶栏增加紧凑单行账号切换条（仅占 34px 高度，与现有「回首页 / 同步登录态 / 接管」并排或紧贴）：
     - 1 个槽位时：`[● 主账号(实名)]  [+ 添加账号]`（几乎不增加任何视觉噪音）；
     - ≥ 2 个槽位时：`[● 陈锦] [● 陈帆]  [+ 添加账号]`，每个胶囊显示独立状态点（绿/蓝/黄/红）、备注名/实名，提供「重命名 / 设为默认 / 移除」轻量操作菜单（移除需二次确认弹窗，AI 运行中禁点并提示先停止）；
   - `<PersistentChannelWebviewPane>` 按 `slotKey`（`${platform}:${accountId}`）独立懒加载与非塌陷保活：
     - `browser-tab-url-memory.ts`：`default` 继续用 `zhiyu.recruiting.lastUrl.${platform}`（无缝兼容），副号用 `zhiyu.recruiting.lastUrl.${platform}.${accountId}`；
     - 「AI 控制中」遮罩仅绑定当前 `slotKey` 的 `isAiLocked`，切到同平台另一个空闲账号立刻可人工操作，零闪烁零互锁。
2. **`bots-panel-bridge.ts`（左下角 4 格聚合状态灯）**：
   - 左侧入口数严格保持不变；
   - 新增 `resolveAggregatedPlatformDotTone(slotStatuses[])`：任一槽位 `ai_running` → 蓝灯；否则任一槽位 `paused_risk` → 黄/橙灯；否则任一在线 → 绿灯；全离线 → 红灯；
   - 多账号平台在悬浮 `title` 列出逐号状态（如 `BOSS直聘：陈锦(在线)、陈帆(AI执行中)`），并在多账号时可选呈现紧凑在线计数微标（如 `2`）。
3. **校准台与 JD 主画像校准台**：
   - `ReviewWorkbench.tsx` / `RecruitingReviewTab.tsx`：候选人卡片与详情在存在多账号或非默认账号时显示 `BOSS · 陈帆` 标识，当某平台存在 ≥ 2 个账号时提供二级账号筛选；
   - `CalibrationDiffDrawer.tsx`：左侧岗位列表与右上角「同步在招岗」透传并展示账号归属徽标（多账号时显示 `BOSS·陈帆`，单账号保持现有简洁 `BOSS` 不变）。
4. **Bot 预设与手册同步（`presets/`）**：
   - 更新 `presets/bots-team.json`、`presets/zhiyu-recruiting/AGENTS.md`、`presets/skills/{liepin,boss,zhilian,51job}-cli-manual/SKILL.md`、`presets/skills/zp-dispatch-playbook/SKILL.md`：
     - 把「同平台一次只能跑 1 条线」精准升级为「**同一账号单线串行、同平台不同账号完全独立可并行**」，补充 `recruit_channel_accounts` 用法、`account` 参数路由与写操作歧义确认铁律。

---

## 4. Golden Eval 评测集（新增 8 条，总计 19 → 27 条）

新增 `packages/dsh-plugin-recruiting/eval/multi-account-eval-suite.ts` 并接入 `eval/run-eval.mjs`（全部离线确定性执行，0 真实外网请求，通过阈值 **27/27 = 100%**）：

| 用例 | 验证目标 | 通过标准 |
|---|---|---|
| **E-MA-01** | 老用户零损迁移 | 空 `channelAccounts` 自动生成 4 平台 `default` 槽位，分区/工作区/Session 路径与旧版完全一致，且不注入 `RECRUITING_STATE_ROOT` |
| **E-MA-02** | Electron 多分区与安全清理守卫 | `persist:dsh-recruit-boss-slot-2` 允许建分区与读 `zhipin.com` 快照；`clearPartition` 仅放行空闲非默认槽位，硬拒 `default` / `beisen` / `commission` / 活跃 lease |
| **E-MA-03** | 同平台双账号真正独立并行 | 同平台 `slot-1` 与 `slot-2` 并发调用工具全部成功无 `CHANNEL_CONFLICT_ACTIVE_TASK`；`slot-1` 进入 `ai_running` 锁 GUI 时 `slot-2` 保持 `human_gui` 未锁 |
| **E-MA-04** | 风控/过期故障彻底隔离 | `slot-1` 写入 `platform-stop.json` 或 auth 失效变 `paused_risk`/`not_logged_in`，`slot-2` 状态仍为 `human_gui` 且正常执行不受阻 |
| **E-MA-05** | 单账号安全底线零回退 | 同一 `slot-2` 并发调用硬拒 `CHANNEL_CONFLICT_ACTIVE_TASK`；副号触发岗位写操作硬拒 `BOT_JOB_WRITE_DISABLED`（0 网络）；副号 Bot 清锁硬拒 `BOT_CLEAR_HOLD_FORBIDDEN` |
| **E-MA-06** | 单 Bot `AccountResolver` 路由与歧义 HITL | 点名别名/实名精准命中；仅提岗位且唯一在线归属时自动路由；双号在线未指明账号执行写操作返回 `ACCOUNT_DISAMBIGUATION_REQUIRED` |
| **E-MA-07** | `recruiting-skills` 4 平台 `RECRUITING_STATE_ROOT` 隔离 | 猎聘/BOSS/智联/51job 在独立 `RECRUITING_STATE_ROOT` 下各自读写独立 `platform-stop.json` / `account.lock` / `last-request.json`，与默认全局目录零碰撞 |
| **E-MA-08** | `@xs` 提成隔离全量同步 | `ALL_RECRUITING_TOOL_NAMES` 达 40 项含 `recruit_channel_accounts`，`@xs` 屏蔽 40/40 工具，0 泄漏 |

---

## 5. 里程碑拆分与依赖说明

- **外部依赖**：无新增外部服务、无新增 API Key、无新增第三方 npm 依赖；无模型调用成本增加（仍沿用现有 Bot 模型配置，单次增加 1 次极轻本地 `recruit_channel_accounts` 读调用可忽略不计）。
- **上线影响提示（Gate 3 说明）**：因涉及 Electron `browser-guests.ts` 补丁升级，上线时需重新打包 `DeepSeek Harness.app`（与此前北森/提成中台升级同套流程，保留旧版备份，老用户零重登）。

| 里程碑 | 内容与交付物 | 预计并行方式 |
|---|---|---|
| **M1** | `recruiting-skills` 4 平台 + core + auth 接入 `RECRUITING_STATE_ROOT` + 单元隔离测试（1310+ 全绿） | 独立 Worker（`recruiting-skills` 仓） |
| **M2** | Electron 补丁多分区 + `browserClearPartition` + `browser-guests.spec.ts` 单测 | 与 M1 并行（`ciqtek-zhiyu-dsh` 仓） |
| **M3** | DSH 插件 Host 全链路双键化（Config/Coordinator/CliRunner/Guard/Tools/Resolver/Stores/HTTP/Presets）+ 单元测 | 承接 M2 |
| **M4** | DSH 前端极简切号 UI（`ChannelBrowserTab` / `bots-panel-bridge` / 校准台 / JD 校准台 / 双主题样式）+ 组件单测 | 与 M3 API 契约对齐推进 |
| **M5** | Stage 4 三层验证（双仓单测 + ESLint 0 warning + Golden Eval 27/27 + 安全扫描 0 告警 + 浏览器 E2E）+ 验证报告 | 统一收口验收 |
