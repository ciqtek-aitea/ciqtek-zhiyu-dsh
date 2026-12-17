# Tech Spec & Eval Design：DSH 内置「使用指南」（面向 HR 的动态上手指引、高频话术与排障速查）

- **追踪项**：Item #387（Stage 2 Read-Only Audit + Tech Spec & Eval Design）
- **输入基线**：
  - PRD：`docs/01-dsh-hr-user-guide-prd.md`（Gate 1 已批准）
  - UI/UX Spec：`docs/01.5-dsh-hr-user-guide-ui-spec.md`（Item #388 已定稿）
  - 高保真原型：`docs/prototype-dsh-hr-user-guide/index.html`
- **目标分支**：`feat-dsh-hr-user-guide-387`（基于 `main @ c774926e7dae`）
- **状态**：Stage 2 Tech Spec（待 Gate 2 审批后进入 M1–M3 实施）

---

## 1. Executive Summary & Confirmed Zero-Touch Boundaries

### 1.1 目标与核心结论

在不改动任何 DSH 桌面壳代码、公网中继网关、移动端 Flutter 代码及第三方依赖的前提下，本版在 `@ciqtek/dsh-plugin-recruiting` 内落地 **「零增高底栏挂载 + 本地秒开动态感知 + 严格设备裁剪 + 一键话术/钉钉导出 + `@zp` 认知同步」** 的内置 HR 使用指南全栈闭环：

1. **左栏底栏零增高并排挂载（`bots-panel-bridge.ts`）**：将原有 `order: 18; min-height: 26px` 的单条 `🐞 报障反馈` 按钮原地升级为严格等高（`height: 26px`）的双入口容器 **`📖 使用指南 | 🐞 报障反馈`**，保留原有 `data-dsh-bots-recruiting-incident-report="true"` 属性与 `IncidentReportModal` 行为 100% 不变；仅在新设备（首次未读 **且** 本地就绪度已加载 **且** `loggedInPlatformCount === 0`）点亮 `6px` 蓝色未读圆点，点开一次即持久化消除，老设备冷启动绝不闪点。
2. **Keep-Alive 零损主舞台视图（`EmbeddedRecruitingSuiteOverlay` + `RecruitingUserGuideView.tsx`）**：向 `EmbeddedRecruitingView` 扩展 `'guide'` 视图层，与招聘四平台、知遇、北森、校准台、提成中台共享同一 `visibility: hidden` + `inert` 保活容器，打开/关闭指南对任何已挂 Electron `<webview>` 零重排、零掉登录、零丢失滚动位置；同时支持从指南一键直达各平台页签、校准台、知遇、北森（及直达 AI 电话子视图）、提成中台（仅可见时）、手机扫码配对设置卡片、`@zp` 对话框与 `IncidentReportModal`。
3. **零外网 `<50ms` 本地就绪度聚合接口（`GET /api/recruiting/guide/readiness`）**：聚合 5 类纯本地内存/磁盘只读状态（开放平台与槽位在线态、知遇 OneID 本地凭证态、北森个人态/OpenAPI 本地态、手机端已配对设备数、`commissionVisible` 提成中台可见性），严格 **0 次招聘平台/公网外网 HTTP 请求**、**0 次 macOS Keychain 弹窗**、**0 敏感路径/Token/PII 暴露**，任一子系统未初始化或异常均独立优雅降级。
4. **数据驱动 5 章内容 + Group A/B 严格零泄漏 + 钉钉双版导出（`user-guide-content.ts`）**：纯函数数据引擎统一驱动 5 大章节视图、跨章节即时搜索索引与「复制发钉钉」双模式 Markdown 生成（`device` 本机精简版 / `full` 四平台完整版）；自动受单元测试守卫，确保 **0 工程黑话**、**Group B 0 处出现猎聘/前程无忧/51job**、**`commissionVisible === false` 0 处出现提成中台**。
5. **`@zp` 自助答疑知识同步（0 新增工具、`@xs 59/59` 不变）**：仅在 `presets/bots-team.json` 的 `primary.persona` 追加精简 HR 大白话自助答疑条目（覆盖内置 `📖 使用指南`、一账号一专属 Bot、校准台过往标准库与知遇反馈回流、北森 AI 电话、华为鸿蒙关闭纯净模式增强防护），`scripts/setup-recruiting-bots.mjs` 既有同步管道自动透传，**0 新增 Bot 工具**（总工具数保持 `59/59`，`@xs` `tools.deny` 保持 `59/59`）。

### 1.2 实码审计确认的零改动边界（Zero-Touch Boundaries）

| 目录 / 文件 / 外部仓库 | 实码审计依据 | 本版改动量 |
| :--- | :--- | :--- |
| `patches/` | 底栏双入口、主舞台覆盖层、手机配对设置跳转均通过 `bots-panel-bridge.ts` 复用 `@kadaliao/dsh-bots` 既有稳定属性（`[data-dsh-bots-nav]`、`[data-dsh-bots-settings]`、`[data-dsh-bots-recruiting-mobile-relay]`），无需桌面壳补丁。 | **0 bytes** |
| `services/relay-gateway/` | 指南纯运行在桌面端本地，不涉及公网中继转发协议变更。 | **0 bytes** |
| `apps/mobile/` | PRD 明确移动端帮助页归入 P1 Backlog，本版无需改动 Flutter 客户端、无需发新版 App。 | **0 bytes** |
| `packages/dsh-plugin-recruiting/package.json`（及根目录 `package.json`） | 仅复用现有 `react`、`lucide-react`、`zod` 及既有 `tokens.css` 语义变量，零新增 npm 依赖与构建脚本。 | **0 bytes** |
| `recruiting-skills` / `ciqtek-italent-agent` | 本版不修改四平台协议 CLI 与北森代理技能库。 | **0 bytes** |
| `packages/dsh-plugin-recruiting/src/client/dsh-client-plugin.tsx` | 审计 `tests/dsh-cordis-adapter.test.ts`（L688–780）发现其严格断言 `sidebar.panellist` 固定 8 项 ID；指南与 `IncidentReportModal` 一致挂载在 `bots-panel-bridge.ts` 内嵌覆盖层中，无需侵入 `sidebar.panellist`。 | **0 bytes** |
| `ALL_RECRUITING_TOOL_NAMES` / `@xs` 隔离墙 | 0 新增 Bot 工具；`commission-isolation.ts`（59 个工具）与 `setup-recruiting-bots.mjs` `FALLBACK_ALL_RECRUITING_TOOL_NAMES`（59 个工具）均保持 59/59 原样不动。 | **0 tool delta** |

### 1.3 本版预计改动范围总览

| 模块 | 文件路径（相对仓根） | 变更类型 | 说明 |
| :--- | :--- | :--- | :--- |
| Shared Types | `packages/dsh-plugin-recruiting/src/shared/types.ts` | 修改 | 新增 `RecruitingGuideReadinessResponse` 及子结构类型定义 |
| Host HTTP API | `packages/dsh-plugin-recruiting/src/host/http-api.ts` | 修改 | 新增 `GET /api/recruiting/guide/readiness`（及可选 `isCommissionVisible` 注入钩子） |
| Client API | `packages/dsh-plugin-recruiting/src/client/types.ts` | 修改 | `RecruitingApiClient` 新增 `getGuideReadiness?: () => Promise<RecruitingGuideReadinessResponse>` |
| Guide Content Engine | `packages/dsh-plugin-recruiting/src/client/lib/user-guide-content.ts` | 新增 | 纯数据/过滤/搜索/未读判定/钉钉 Markdown 生成模块 |
| Guide Main View | `packages/dsh-plugin-recruiting/src/client/components/RecruitingUserGuideView.tsx` | 新增 | 1:1 还原 Gemini Spec 与原型的 5 章主舞台组件 |
| Guide Scoped Styles | `packages/dsh-plugin-recruiting/src/client/styles/recruiting.css` | 修改 | 在 `.dsh-recruiting-root` 作用域下补充指南专属样式，100% 复用 `tokens.css` |
| Beisen Direct SubView | `packages/dsh-plugin-recruiting/src/client/components/BeisenBrowserTab.tsx` | 修改（极小） | 新增可选 `targetSubView` + `targetSubViewNonce` 同步 `subView` 切换至 `'phone'` |
| Bots Panel Bridge | `packages/dsh-plugin-recruiting/src/client/lib/bots-panel-bridge.ts` | 修改 | 底栏双入口挂载、未读蓝点持久化、`'guide'` 视图层、各目标直达跳转（含手机配对设置滚动） |
| `@zp` Persona Sync | `presets/bots-team.json` | 修改 | 在 `primary.persona` 追加第 10 条 HR 大白话自助答疑知识（`scripts/setup-recruiting-bots.mjs` 自动同步，可选在 `--dry-run` 校验无破坏） |
| Tests & Eval | `packages/dsh-plugin-recruiting/tests/user-guide-*.test.ts(x)` + `eval/item-387-eval-suite.ts` | 新增 | 覆盖 AC-01~AC-08 的宿主机接口、内容零黑话/Group B 零泄漏、桥接挂载与 UI 交互测试 |

---

## 2. Architecture Diagram & Exact DOM Mount / Navigation Mechanics

### 2.1 端到端系统架构图

```mermaid
flowchart TB
  subgraph RAIL["@kadaliao/dsh-bots Left Rail ([data-dsh-bots-nav])"]
    SPLIT["底栏零增高双入口 (order: 18, height: 26px)<br/>[data-dsh-bots-recruiting-footer-split]"]
    BTN_G["左半: 📖 使用指南<br/>[data-dsh-bots-recruiting-user-guide]<br/>+ 6px 蓝点 (仅新设备未读)"]
    BTN_I["右半: 🐞 报障反馈<br/>[data-dsh-bots-recruiting-incident-report]"]
    SPLIT --> BTN_G
    SPLIT --> BTN_I
  end

  subgraph OVERLAY["EmbeddedRecruitingSuiteOverlay ([data-dsh-bots-recruiting-calibration-pane])"]
    direction LR
    L_GUIDE["Keep-Alive Layer: guide<br/>RecruitingUserGuideView.tsx<br/>(max-w-[860px] 5 章 + 搜索 + 钉钉导出)"]
    L_OTHERS["Keep-Alive Layers (visibility: hidden + inert):<br/>calibration / zhiyu / boss / zhilian / liepin / 51job / beisen / commission"]
  end

  subgraph LIB["Client Pure Engine (user-guide-content.ts)"]
    CONTENT["5 章内容定义 + Group A/B 动态裁剪"]
    SEARCH["跨章实时关键词搜索索引"]
    MD["DingTalk Markdown 双版生成器 (device / full)"]
    SEEN["localStorage 未读态 + 蓝点纯判定函数"]
  end

  subgraph HOST["Recruiting Host (http-api.ts)"]
    API["GET /api/recruiting/guide/readiness<br/>(<50ms · 0 外网 · 0 Keychain · 0 PII)"]
    CC["ChannelCoordinator.getStatus() (内存)"]
    CS["ConfigStore.getDisabledPlatformsSync() / listAllAccountSlotsSync()"]
    ZY["ZhiyuClient.getAuthStatus(false) (本地凭证)"]
    BS["BeisenWorkflowService.getStatus({ verifyWebLive: false })"]
    MR["MobileRelayService.getStatus(false) (dshbots-mobile-devices.json)"]
    CM["BotsDomainResolver.findCommissionBots() (mtime 缓存 bots.json)"]
  end

  BTN_G -->|"toggle guide ↔ prevView · mark seen"| OVERLAY
  BTN_I -->|"renderIncidentModal(true)"| INC["IncidentReportModal"]
  L_GUIDE --> LIB
  L_GUIDE -->|"GET readiness"| API
  API --> CC & CS & ZY & BS & MR & CM
  L_GUIDE -->|"直达平台/校准台/知遇/北森/AI电话/提成"| L_OTHERS
  L_GUIDE -->|"handleOpenBotChat('zp'|'beisen'|'xs')"| BOT["[data-dsh-bots-rail] Bot 行"]
  L_GUIDE -->|"click [data-dsh-bots-settings] + scrollIntoView"| PHONE["设置 → 手机 (MobileRelaySettingsCard)"]
  L_GUIDE -->|"onOpenIncidentReport()"| INC
```

### 2.2 左栏底栏零增高双入口精确 DOM 结构（`bots-panel-bridge.ts`）

实码审计 `packages/dsh-plugin-recruiting/src/client/lib/bots-panel-bridge.ts`（L3189–3238）确认原 `incidentBtn` 以 `gridColumn: '1 / -1'`、`order: '18'`、`minHeight: '26px'` 挂载在 `[data-dsh-bots-nav]`（2 列 CSS Grid）末尾。

升级后的 DOM 结构保持 **严格 `height: 26px; min-height: 26px`**（0px 额外垂直占高）：

```ts
export const BOTS_FOOTER_SPLIT_ATTR = 'data-dsh-bots-recruiting-footer-split'
export const BOTS_USER_GUIDE_ATTR = 'data-dsh-bots-recruiting-user-guide'
export const BOTS_USER_GUIDE_DOT_ATTR = 'data-dsh-bots-recruiting-user-guide-dot'
// 原有常量 100% 保留：
export const BOTS_INCIDENT_REPORT_ATTR = 'data-dsh-bots-recruiting-incident-report'
```

- **外框容器**：`<div data-dsh-bots-recruiting-footer-split="true">`
  - `gridColumn: '1 / -1'`，`order: '18'`，`height: '26px'`，`minHeight: '26px'`，`marginTop: '2px'`
  - `display: 'grid'`，`gridTemplateColumns: '1fr 1px 1fr'`，`alignItems: 'center'`，`overflow: 'hidden'`
  - 边框与背景使用 host 变量降级链：`border: '1px solid var(--dshb-border1, rgba(127, 127, 127, 0.22))'`，`borderRadius: '6px'`，`background: 'transparent'`（自动适配亮/暗双主题）。
- **左半按钮**：`<button type="button" class="dshb-row" data-dsh-bots-recruiting-user-guide="true" aria-label="使用指南">`
  - 居中布局，内含图标容器（内联书本 SVG `13×13` + 条件渲染的 `6px` 未读蓝点 `<span data-dsh-bots-recruiting-user-guide-dot="true">`，背景 `var(--accent-ai, #3b5bdb)`、`border-radius: 999px`、绝对定位在图标右上角 `top: -2px; right: -3px`）与文案 `使用指南`；
  - 激活态（`overlayState.activeView === 'guide'`）：`data-active="true"`、`background: var(--accent-ai-soft, rgba(116, 148, 255, 0.14))`、`color: var(--accent-ai, #7494ff)`、`fontWeight: '600'`；
  - 点击行为：
    - 若当前 `activeView !== 'guide'`：记录 `previousViewBeforeGuide = overlayState.activeView`，立即执行 `markUserGuideSeen()`（消除蓝点并写入 `localStorage`），调用 `setActiveView('guide')`；
    - 若当前 `activeView === 'guide'`：返回 `setActiveView(previousViewBeforeGuide)`（若先前视图对应平台已被禁用则回退 `'none'`）。
- **中间分隔线**：`<span aria-hidden="true">`（`width: '1px'`，`height: '12px'`，`background: 'var(--dshb-border1, rgba(127, 127, 127, 0.24))'`）。
- **右半按钮**：`<button type="button" class="dshb-row" data-dsh-bots-recruiting-incident-report="true" aria-label="报障反馈">`
  - 保留原有救生圈 SVG 图标、`报障反馈` 文案及点击唤起 `renderIncidentModal(true)` 逻辑 100% 不变。

**关键防回归细节（已从实码审计确认）**：
1. **`MutationObserver` 防自激循环（L3414–3425）**：必须将 `[${BOTS_FOOTER_SPLIT_ATTR}]` 与 `[${BOTS_USER_GUIDE_ATTR}]` 加入 `isSelfInjectedTarget()` 的 `.closest(...)` 选择器清单，防止更新蓝点或激活态触发无意义重扫。
2. **`railClickListener` 捕获期放行（L3330–3353）**：必须在 `railClickListener` 中放行 `footerSplitContainer`（覆盖左半指南按钮与右半报障按钮），防止 `target.closest('button.dshb-row')` 拦截点击并错误把刚打开的指南立刻关闭。
3. **`unmountFromPanel()` 完整清理（L2875–2957）**：移除 `footerSplitContainer` 并置空 `footerSplitContainer`、`userGuideButton`、`userGuideDotSpan`、`incidentReportButton` 引用。

### 2.3 主舞台保活机制与 `dsh-client-plugin.tsx` 关系

- **Keep-Alive 保证**：`bots-panel-bridge.ts`（L964–1123）已使用 `applyOverlayHostVisibility(overlay, isOpen)`（`display: flex` + `visibility: visible|hidden` + `inert`）和 `renderKeepAliveLayer(view, child)`（每个已打开视图独占 `position: absolute; inset: 0`，非激活层仅切换 `visibility: hidden; pointerEvents: none; zIndex: 0; inert: true`）。
- 将 `EmbeddedRecruitingView` 扩展为包含 `'guide'`，并向 `OverlayViewState` 增加：
  ```ts
  export interface OverlayViewState {
    activeView: EmbeddedRecruitingView
    zhiyuBatchId: string | null
    zhiyuBatchNonce?: number
    beisenTargetSubView?: 'web' | 'phone'
    beisenSubViewNonce?: number
    disabledPlatforms?: readonly PlatformId[]
  }
  ```
- **全宽专注模式边界**：在 `syncFullWidthDom()`（L2766）与 `setActiveView()`（L2799）中，将 `'guide'` 与 `'none'`、`'calibration'` 同等对待（`allowFullWidth = activeView !== 'none' && activeView !== 'calibration' && activeView !== 'guide'`），确保打开指南时自动退出平台全宽模式、保持左栏可见，方便 HR 对照左栏图标操作。
- **关闭指南恢复**：`RecruitingUserGuideView` 收到 `onClose()` 回调后，调用 `closeUserGuide()` 回到 `previousViewBeforeGuide`（默认 `'none'`，即 `@zp` 对话区），整个过程中已挂载的 BOSS / 智联 / 猎聘 / 51job / 北森 `<webview>` 从未经历 `display: none` 或 React 卸载。

### 2.4 指南内 9 类一键直达目标精确路由表

| 指南动作目标 (`GuideNavigationTarget`) | 执行路径（`bots-panel-bridge.ts`） | 前置守卫与降级行为 |
| :--- | :--- | :--- |
| `{ kind: 'platform', platform: 'boss' \| 'zhilian' \| 'liepin' \| '51job' }` | `setActiveView(platform)` | 若 `disabledPlatformsList.includes(platform)` 静默忽略（UI 层已提前过滤，不会渲染该入口） |
| `{ kind: 'calibration' }` | `setActiveView('calibration')` | 直接切换至 `RecruitingReviewTab` |
| `{ kind: 'zhiyu' }` | `setActiveView('zhiyu')` | 直接切换至 `ZhiyuPlatformTab` |
| `{ kind: 'beisen', subView?: 'web' \| 'phone' }` | `setActiveView('beisen', null, subView)` → `BeisenBrowserTab` 监听 `targetSubViewNonce` 同步 `setSubView(subView)` | 若 `subView === 'phone'` 直接切到「AI 电话」子视图，同时保活北森 Web `<webview>` |
| `{ kind: 'commission' }` | `setActiveView('commission')` | 仅当 `readiness.commissionVisible === true` 时展示入口 |
| `{ kind: 'bot', handle: 'zp' \| 'beisen' \| 'xs', prefillText?: string }` | `handleOpenBotChat(handle, prefillText)`（复用 L2833 既有 `findBotRowByHandle` + 600ms 重试 + `prefillBotsComposer`） | 若未找到目标 handle 且为 `'zp'`，回退 `handleReturnToBotChat(prefillText)` |
| `{ kind: 'incident' }` | `renderIncidentModal(true)` | 直接在当前指南上方唤起 `IncidentReportModal`，关闭弹窗后仍停留在指南原位 |
| `{ kind: 'mobile-pairing' }` | 1. `setActiveView('none')` 露出 Bots 主框架；<br/>2. 查找并点击 `mountedPanel.querySelector<HTMLButtonElement>('[data-dsh-bots-settings]')`（已从 `@kadaliao/dsh-bots` 实码核验的唯一稳定设置按钮属性）；<br/>3. 轮询（最多 15 × 60ms = 900ms）等待 `[data-dsh-bots-recruiting-mobile-relay]` 或 `[data-dsh-bots-setting="phoneTailscale"]` 挂载到 Settings 弹窗 `<section>`；<br/>4. 调用 `el.scrollIntoView({ behavior: 'smooth', block: 'center' })` 精准定位至「知遇公网手机直连」扫码配对卡。 | 若宿主 DOM 缺失 `[data-dsh-bots-settings]`，返回 `handled: false`，由指南顶部弹出 3.5 秒友好提示「请点击左上角 ⚙️ 设置图标，向下滑动至「手机」区域扫码配对」 |
| `{ kind: 'close' }` | `setActiveView(previousViewBeforeGuide)` | 返回打开指南前的原始页签或对话区 |

---

## 3. Local Readiness API Contract & Zero-Network / Zero-PII Guarantees

### 3.1 接口定义：`GET /api/recruiting/guide/readiness`

- **注册位置**：`packages/dsh-plugin-recruiting/src/host/http-api.ts`（位于 `createRecruitingHttpRouter` 内，与 `/api/recruiting/preferences` 同级，仅本地 loopback 访问）。
- **性能与网络 SLA**：目标响应时间 **`< 50ms`**（典型 `< 5ms`）；**严格 0 次外部网络请求**（0 招聘平台请求、0 知遇远程验证请求、0 北森远程探测、0 公网中继健康检查、0 macOS Keychain 系统命令调用）。

### 3.2 精确响应 Schema（`src/shared/types.ts`）

```ts
export interface GuidePlatformReadinessItem {
  platform: PlatformId
  label: string
  totalSlots: number
  onlineSlots: number
  /** True when at least one slot on this platform is verified online or AI running. */
  loggedIn: boolean
  /** True when any slot has an active risk hold / intervention warning. */
  needsAttention: boolean
}

export interface RecruitingGuideReadinessResponse {
  /** Platforms enabled on this machine in HR-friendly display order (BOSS -> 智联 -> 猎聘 -> 51job, filtered). */
  enabledPlatforms: PlatformId[]
  /** Platforms disabled on this machine (e.g. ['liepin', '51job'] for Group B). */
  disabledPlatforms: PlatformId[]
  platforms: {
    ready: boolean
    loggedInPlatformCount: number
    enabledPlatformCount: number
    totalOnlineAccounts: number
    totalConfiguredAccounts: number
    items: GuidePlatformReadinessItem[]
  }
  zhiyu: {
    ready: boolean
    expired: boolean
  }
  beisen: {
    /** True when personal workbench session is locally online (primary unlock for AI phone & Offer). */
    ready: boolean
    personalWebReady: boolean
    personalWebState: BeisenPersonalWebState
    openApiReady: boolean
  }
  mobile: {
    ready: boolean
    pairedDeviceCount: number
    relayConfigured: boolean
  }
  /** True ONLY when Sales Commission Specialist (@xs / @commission) is provisioned on this device. */
  commissionVisible: boolean
  /** Non-empty only when one or more local subsystems threw/were uninitialized; never fails HTTP 200. */
  degradedSubsystems: Array<'channels' | 'zhiyu' | 'beisen' | 'mobile' | 'commission'>
  checkedAt: string
}
```

> **响应包装**：遵循 `http-api.ts` 统一契约 `jsonOk({ ok: true, data: payload, ...payload })`，便于前端 `RecruitingApiClient.getGuideReadiness()` 兼容 `res.data ?? res` 解析。

### 3.3 五大本地数据源核验与零外网/零隐私守卫

| 字段域 | 宿主机实码调用（零网络验证） | 在线/就绪判定规则 | 隐私剥离（Zero-PII / Zero-Secret） |
| :--- | :--- | :--- | :--- |
| **`enabledPlatforms` / `disabledPlatforms`** | `configStore.getDisabledPlatformsSync()` & `configStore.getEnabledPlatformsSync()`（`config-store.ts:191-196`，纯同步内存缓存） | 按 `['boss', 'zhilian', 'liepin', '51job']` 展示序过滤禁用平台，确保 Group A/B 首选引导平台均为 `boss` | 仅返回平台枚举 ID，不返回文件路径 |
| **`platforms`** | `configStore.listAllAccountSlotsSync()` + `coordinator.getStatus(platform, slot.accountId)`（`channel-coordinator.ts:3295`，纯内存 Map 查询，**不触发** `refreshResidualLockWarnings` 以外的任何外部探测、**不 spawn** CLI） | 严格与左栏绿点 `resolvePlatformDotTone()`（`bots-panel-bridge.ts:519-540`）对齐：`state` 为 `ai_running`/`syncing_to_ai`/`pausing_ai`，或 `state === 'human_gui'` 且 `(accountId \|\| accountName \|\| protocolAllowed === true)` 才记为 `online`（避免未验盘缓存误判绿灯）；`loggedInPlatformCount` = `items.filter(i => i.loggedIn).length` | **绝不返回** `accountName`、`companyName`、`partition`、`sessionPath`、`workspaceDir`、`stateRoot` |
| **`zhiyu`** | `await zhiyuClient.getAuthStatus(false)`（`zhiyu-client.ts:593-637`，`verifyRemote = false` 仅读本地 `secretStore` + 本地 `expiresAt` 比对，0 HTTP 请求） | `ready = Boolean(st.authenticated)`；`expired = Boolean(!st.authenticated && st.error)` | **剥离** `tokenPreview`、`userId`、`userName`、`agentId`、`origin` |
| **`beisen`** | `deps.beisenService ? await deps.beisenService.getStatus({ verifyWebLive: false }) : null`（`beisen-service.ts:703-735`，`verifyWebLive: false` 同步调用 `this.webProtocol.getStatus()`，0 HTTP 请求） | `personalWebReady = st.personalWeb?.state === 'online'`；`openApiReady = Boolean(st.configured)`；`ready = personalWebReady`（UI 卡片若 `openApiReady && !personalWebReady` 可提示「官方接口已通，待扫码登个人工作台」） | **剥离** `envFilePath`、`baseUrl`、`operatorName`、`tenantId`、任何 AppKey/Secret/Cookie |
| **`mobile`** | `await mobileRelayService.getStatus(false)`（`mobile-relay-service.ts:250-295`，`verify = false` 仅同步读本地 `dshbots-relay.env` 与 `dshbots-mobile-devices.json`，跳过 `probeHostOnline`，0 HTTP 请求） | `pairedDeviceCount = status.devices.length`；`ready = pairedDeviceCount > 0`；`relayConfigured = Boolean(status.configured)` | **仅输出整数计数** `pairedDeviceCount` 与布尔值；**绝不输出** `hostId`、`publicBaseUrl`、`gatewayEndpoint`、`computerName`、`devices[].id`、`devices[].name` |
| **`commissionVisible`** | 优先调用可选注入 `deps.isCommissionVisible?.()`；否则检查 `Boolean(deps.commissionRuntimeManager && deps.commissionRuntimeManager.getDomainResolver().findCommissionBots().length > 0)`（`commission-isolation.ts:227-252`，基于 `statSync().mtimeMs` 微秒级读本地 `bots.json`，**严禁**调用 `commissionRuntimeManager.getStatus()` 避免触发 macOS Keychain 授权框或 `uv/python` 子进程！） | 本机存在 `@xs` / `@commission` Bot 即为 `true`，纯招聘/Group B 电脑无提成 Bot 即为 `false` | 仅返回布尔值，不泄露提成工作区路径或凭证态 |

### 3.4 分域容错与前端降级策略

- 宿主机 5 个只读采集块各自独立 `try { ... } catch { degradedSubsystems.push(name); ... }`；即使 `beisenService` 未注入、`dshbots-mobile-devices.json` 损坏、或 `secretStore` 抛错，接口仍返回 HTTP `200` 与安全默认值。
- 前端若 `GET /api/recruiting/guide/readiness` 本身因本地服务重启暂时不可达，使用基于已知 `disabledPlatforms` 构造的客户端本地降级对象（4 张卡平滑展示「待配置 · 点击查看」而非白屏报错），并在指南下次打开（`isActive` 从 `false → true`）或收到 SSE `status`/`channel_status`/`beisen_status` 时静默刷新。

---

## 4. Data-Driven Content Model, Group A/B Filtering, Search Index, Unread Blue-Dot & DingTalk Export

### 4.1 模块拆分：`src/client/lib/user-guide-content.ts`

纯 TypeScript 逻辑模块（零 DOM / 零 React / 零网络依赖），供 `RecruitingUserGuideView.tsx`、`bots-panel-bridge.ts` 及 Vitest 自动化门禁直接复用：

```ts
export type GuideChapterId = 'start' | 'sourcing' | 'multi' | 'beisen' | 'faq'
export type GuideExportMode = 'device' | 'full'

export type GuideNavigationTarget =
  | { kind: 'platform'; platform: PlatformId }
  | { kind: 'calibration' }
  | { kind: 'zhiyu' }
  | { kind: 'beisen'; subView?: 'web' | 'phone' }
  | { kind: 'commission' }
  | { kind: 'bot'; handle: 'zp' | 'beisen' | 'xs'; prefillText?: string }
  | { kind: 'mobile-pairing' }
  | { kind: 'incident' }

export interface GuidePromptItem {
  id: string
  text: string
  /** Target bot handle displayed/routed for this prompt (defaults to 'zp'). */
  botHandle?: 'zp' | 'beisen' | 'xs'
  /** Optional platform tags; if ALL listed platforms are disabled, prompt is excluded. */
  requiredPlatforms?: readonly PlatformId[]
  /** Optional search tags in pure HR business wording. */
  tags?: readonly string[]
}

export interface GuideStepCard {
  id: string
  num: string
  title: string
  /** Structured inline segments so UI renders <strong> safely without dangerouslySetInnerHTML. */
  segments: ReadonlyArray<{ text: string; strong?: boolean }>
  action?: { label: string; target: GuideNavigationTarget }
  variant?: 'default' | 'commission'
  tags?: readonly string[]
}

export interface GuideReadinessCard {
  id: 'ready-platforms' | 'ready-zhiyu' | 'ready-beisen' | 'ready-mobile'
  title: string
  done: boolean
  degraded?: boolean
  statusText: string
  desc: string
  ctaLabel: string
  target: GuideNavigationTarget
}

export interface GuideChapterViewModel {
  id: GuideChapterId
  shortLabel: string
  title: string
  subtitle: string
  steps: GuideStepCard[]
  prompts: GuidePromptItem[]
}
```

> **安全编码细节**：所有步骤卡片正文中需要加粗的按钮/术语采用结构化 `segments: Array<{ text: string; strong?: boolean }>` 渲染为 React `<strong>` 节点，**0 处 `dangerouslySetInnerHTML`**，同时提供 `flattenSegments(segments)` 供搜索索引、钉钉导出及自动化黑话/零泄漏正则审计复用。

### 4.2 五大章节与动态裁剪规则（1:1 对齐 UI Spec §4.3）

1. **严格设备平台裁剪（`buildGuideViewModel(readiness)`）**：
   - 计算 `enabledPlatforms`（按 `['boss', 'zhilian', 'liepin', '51job']` 过滤 `disabledPlatforms`），生成 HR 友好名称列表 `enabledLabels`（BOSS、智联、猎聘、51job），Group B 下仅为 `['BOSS', '智联']`。
   - **主首选登录平台**：取 `enabledPlatforms[0] ?? 'boss'`，保证第 ① 章主按钮始终指向本机已开放平台（Group A / Group B 均默认「去登录 BOSS →」；即使未来某设备禁用了 BOSS，也自动回退首个开放平台）。
   - **动态文案插值**：
     - 顶栏本机适配胶囊：Group A（4 平台全开）展示 `已按本机自动适配：4 平台全开放`；存在禁用平台时动态展示 `已按本机自动适配：${enabledLabels.join(' · ')}`。
     - 第 ① 章就绪卡、第 ② 章步骤 1、第 ③ 章步骤 1 与全部话术胶囊均动态注入 `enabledLabels`；任何声明了 `requiredPlatforms` 且在 `disabledPlatforms` 中被禁用的话术/例句自动剔除，替换为已开放平台对应话术。
   - **Group B 零泄漏硬保证**：当 `disabledPlatforms` 包含 `['liepin', '51job']` 时，经 `buildGuideViewModel(readiness)` 生成的全部 5 章标题、副标题、4 张就绪卡、步骤卡、`tags`、话术胶囊及默认 `device`（本机精简版）钉钉导出文本，通过正则 `/(猎聘|前程无忧|51job|liepin|job51)/i` 扫描命中数必须严格等于 **`0`**！
2. **提成中台条件卡片**：
   - 仅当 `readiness.commissionVisible === true` 时，在第 ④ 章（北森与 AI 电话）末尾追加 1 张紧凑 `variant: 'commission'` 速查卡（标题「提成中台速查（仅本机已开放）」，附直达按钮「进入提成中台 →」），说明提成核算请找 `@xs（销售提成专员）`、与招聘数据物理隔离。
   - 当 `readiness.commissionVisible === false` 时，不生成该卡片、不进入搜索索引、不出现在本机精简版钉钉导出中。
3. **每章卡片密度红线（1:1 遵循 UI Spec §1 & §4.3）**：
   - ① `start`：2×2 四宫格实时就绪卡（4 张）+ 底部 3 条开箱 `@zp` 话术；
   - ② `sourcing`：3 张编号步骤卡（在招岗同步与过往标准库复用 → 小批量试抓纠偏与定稿自动推知遇 → 知遇 4 态回流反修画像与定时轮）+ 3 条话术；
   - ③ `multi`：3 张编号步骤卡（`+ 添加账号` 一步建 Bot 与扫码实名同步 → 存量副号单点/批量补建与 `🔒 @handle` 直达 → 多号并行零连坐与删号默认归档停放）+ 3 条话术；
   - ④ `beisen`：3 张编号步骤卡（顶栏切 AI 电话两段确认外呼 → 5 分钟自动回读与推流程/Offer → 手机端同步查看；步骤 1 附直达按钮「打开 AI 电话 →」直通 `beisen` `subView: 'phone'`）+ 条件 1 张提成中台速查卡 + 3 条话术；
   - ⑤ `faq`：3 张排障速查卡（验证码/过期/残锁自愈与 `@zp` 清锁 → 手机端扫码配对与「检查更新」自动升级 → 华为/鸿蒙关闭「纯净模式 → 增强防护」分步指引）+ 底部「还没解决？`🐞 打开报障反馈 →`」引导条 + 2 条排障话术。

### 4.3 跨章节即时关键词搜索索引

纯函数 `searchGuideContent(viewModel, rawQuery)`：
- 输入源为已经过 Group A/B 与 `commissionVisible` 裁剪后的 `GuideViewModel`（天然保证 Group B 搜索「猎聘 / 51job」或无提成设备搜索「提成」返回 0 结果空态，绝不越权泄露隐藏内容！）。
- 支持多词空格分词（AND 匹配）与大小写不敏感匹配，扫描范围覆盖：
  - 第 ① 章 4 张实时就绪卡（`title`、`statusText`、`desc`）；
  - 第 ②–⑤ 章所有步骤卡（`title`、`flattenSegments(segments)`、`tags`）；
  - 全部 5 章话术胶囊（`text`、`tags`）。
- 命中结构返回 `{ totalHits, cards, prompts }`，每张命中卡片附所属章节徽章（如 `⑤ 常见排障 & 手机端`）及原卡直达按钮；`totalHits === 0` 时渲染温和空态卡，提供 `💬 直接去问 @zp` 与 `清空搜索`。

### 4.4 新设备未读蓝点持久化契约

```ts
export const USER_GUIDE_SEEN_STORAGE_KEY = 'dsh.recruiting.userGuideSeen.v1'

export function readUserGuideSeen(storage?: Pick<Storage, 'getItem'> | null): boolean
export function writeUserGuideSeen(seen: boolean, storage?: Pick<Storage, 'setItem' | 'removeItem'> | null): void

export function shouldShowUserGuideUnreadDot(input: {
  seen: boolean
  readinessLoaded: boolean
  loggedInPlatformCount: number
}): boolean {
  return input.readinessLoaded && !input.seen && input.loggedInPlatformCount === 0
}
```

- **触发时机**：`bots-panel-bridge.ts` 首次刷新 `getGuideReadiness()` 或 `getChannels()` 完成后将 `guideReadinessLoaded = true`，据此调用 `updateUserGuideDot()`；
- **消除时机**：点击底栏 `📖 使用指南`（或外部触发 `setActiveView('guide')`）时立刻调用 `writeUserGuideSeen(true)` 并隐藏蓝点，此后跨刷新、跨重启永久不复现；
- **老设备零打扰**：只要本机已有 `>= 1` 个开放招聘平台处于已登录态，`loggedInPlatformCount >= 1`，即使从未打开过指南也绝不亮蓝点。

### 4.5 钉钉 Markdown 双版本生成器（`buildDingTalkGuideMarkdown`）

```ts
export function buildDingTalkGuideMarkdown(options: {
  mode: GuideExportMode // 'device' | 'full'
  enabledPlatforms: readonly PlatformId[]
  commissionVisible?: boolean
}): string
```

- **`mode: 'device'`（默认推荐「本机精简版」）**：
  - 适用范围行动态输出 `${enabledLabels.join('、')}（本机精简版）`；
  - 严禁出现任何已禁用平台名称（如 Group B 下严格 0 次出现 `猎聘`/`前程无忧`/`51job`）；
  - 仅在 `commissionVisible === true` 时于末尾附 1 行提成中台隔离提示。
- **`mode: 'full'`（「四平台完整版」）**：
  - 适用范围行固定输出 `BOSS直聘、智联招聘、猎聘、前程无忧（四平台完整版）`，方便管理员或老 HR 一键通发全员新同事。
- **硬性安全/零黑话约束**：
  - 仅含纯中文业务 Markdown（标题、有序/无序列表、引用块），无 HTML 标签、无乱码；
  - 零本机路径（无 `/Users/`、`~/`、`C:\`）、零 Token/API Key/Cookie、零 IP/URL/主机名、零工程术语。
- **剪贴板写入兜底**：优先 `navigator.clipboard.writeText(text)`，在 Electron/无焦点上下文失败时优雅回退至临时 `textarea + document.execCommand('copy')`，成功触发 3 秒轻量 Toast 反馈。

### 4.6 自动化零黑话与零隐私违禁词表（单测与 Eval 共享）

在单测与 Eval 中对 `buildGuideViewModel()`（Group A & Group B）与 `buildDingTalkGuideMarkdown()`（`device` & `full`）的**全部可见文本**执行全量扫描：

- **禁止工程术语正则（`FORBIDDEN_JARGON_RE`）**：
  `/\b(JSON|SQLite|SHA-256|cordis|CLI|RECRUITING_STATE_ROOT|UUID|requestId|jobId|applyId|localStorage|EventSource|SSE|API Key|OpenAPI|HTTP|webview|Electron|DOM|MutationObserver)\b/i`
- **禁止路径与密钥正则（`FORBIDDEN_SECRET_OR_PATH_RE`）**：
  `/(\/Users\/|\/home\/|C:\\|~\.dsh|\.env|Bearer\s+[A-Za-z0-9._-]+|sk-[A-Za-z0-9]+|dshbots:\/\/pair|\b\d{1,3}(?:\.\d{1,3}){3}\b)/i`
- **Group B 禁用平台零泄漏正则（`GROUP_B_FORBIDDEN_RE`）**：
  `/(猎聘|前程无忧|51job|liepin|job51)/i`

---

## 5. `@zp` Persona Knowledge Sync（0 Tool Delta & `@xs 59/59` Preserved）

### 5.1 实码审计结论

- `presets/bots-team.json` 是 `@zp` 人设的唯一权威源；`scripts/setup-recruiting-bots.mjs`（L339、L413）与 `scripts/bootstrap-hr-desktop.mjs` 均直接读取 `presets/bots-team.json` 中的 `primary.persona` 并同步至 `@kadaliao/dsh-bots`。
- `presets/bots-team.json` `primary.persona` 末尾已维护 `【产品功能与审阅台规则认知（HR 咨询系统怎么用/怎么配时用纯业务大白话答清楚，平时汇报仍严守 ≤5 行极简风格）】`（第 1–9 条）。
- `packages/dsh-plugin-recruiting/src/host/dsh-plugin.ts`（L383–396）在运行时会自动根据本机 `disabledPlatforms` 注入禁用平台话术边界。

### 5.2 增量同步内容（追加第 10 条至 `presets/bots-team.json` `primary.persona`）

在 `primary.persona` 的产品认知段落末尾追加第 **10 条**（采用平台无关的大白话写法，天然兼容 Group A 与 Group B）：

> `10. 内置「📖 使用指南」与高频自助答疑（HR 问上手/多账号/校准库/AI 电话/手机安装排障时，用纯业务大白话直答，并可引导查看左下角「📖 使用指南」）：① **随时翻内置指南**：点左下角与「🐞 报障反馈」并排的「📖 使用指南」，可看 3 分钟开箱进度、一键复制高频话术，或点右上角「复制发钉钉」发给新同事；② **一账号一专属 Bot**：在已开放招聘平台页签顶栏点「+ 添加账号」（默认勾选同时一键创建专属 Bot），扫码后自动同步真实姓名；老副号点「一键补建全部副号 Bot」，点「@名字」直达专属助手，多号并行零串号、单号风控零连坐、删号默认归档停放保留历史；③ **过往标准库与知遇回流**：在「校准台 → 岗位校准与标准库 → 同步在招岗」拉回在招职位，新岗可一键借用过往标准库副本（默认关闭自动推知遇不改坏老标准）；知遇面试官标的「约面/不合适/待定」自动回流，可一键把业务拒因带入优化画像；④ **北森 AI 电话外呼**：在左下角「北森」顶栏切「AI 电话」，拨打前必经确认卡核对候选人与时段（绝不私自拨打），挂机约 5 分钟自动回读纪要与意向，手机端也能同步查看；⑤ **手机端与华为安装排障**：电脑端左上角「⚙️ 设置 → 手机」扫码配对，App 内「我的 → 设置 → 检查更新」自动升级；华为/鸿蒙手机若提示拦截安装，在手机「设置 → 系统和更新 → 纯净模式 → 关闭增强防护」后即可顺利安装；遇偶发卡死可直接对我说「帮我安全清一下死锁」，仍未解决点左下角「🐞 报障反馈」一键上报。`

### 5.3 零工具增量与 `@xs` 隔离回归断言

- **0 新增工具**：`ALL_RECRUITING_TOOL_NAMES`（`src/host/services/commission-isolation.ts`）保持 **59** 个；`FALLBACK_ALL_RECRUITING_TOOL_NAMES`（`scripts/setup-recruiting-bots.mjs`）保持 **59** 个；`presets/bots-team.json` 中 `commonRules` 的 `共 59 个` 文本原样保留；
- **`@xs` 隔离壁垒 100% 不变**：`@xs` / `@commission` 的 `tools.deny` 保持 **59/59**，既有 `tests/beisen-offer-protocol.test.ts`、`tests/boss-accept-attachment.test.ts`、`tests/bot-zhiyu-push-tools.test.ts` 全量绿灯。
- **脚本零破坏**：`node scripts/setup-recruiting-bots.mjs --dry-run` 正常通过并输出更新后的 `@zp` persona 字符长度。

---

## 6. Golden Eval & Test Plan（`E-387-01` .. `E-387-08` ↔ `AC-01` .. `AC-08`）

| Eval ID | 对应 AC | 验证层级 | 核心场景与断言 | 失败门禁（硬阻断） |
| :--- | :--- | :--- | :--- | :--- |
| **`E-387-01`** | **AC-01**（左栏零增高挂载与开关） | Vitest（jsdom 桥接单测）+ Orca Browser 实测 | 安装 `installBotsPanelCalibrationBridge` 后，校验 `[data-dsh-bots-recruiting-footer-split]` 满足 `order === '18'`、`height <= 26px`、内含 `[data-dsh-bots-recruiting-user-guide]` 与原 `[data-dsh-bots-recruiting-incident-report]`；点击打开指南时已挂 WebView 宿主容器保持 `display: flex` + `visibility: hidden`（非 `display: none`），再次点击或点 `✕` 返回原视图；点击报障正常打开 `IncidentReportModal`；`patches/` 0 diff。 | 高度超 26px、原报障属性丢失、或导致 WebView 卸载/折叠 |
| **`E-387-02`** | **AC-02**（新设备温和蓝点） | Vitest（单测 + 桥接集成）+ Orca Browser 实测 | 1. 新设备（`loggedInPlatformCount === 0` 且未读）：在 `readinessLoaded === false` 前不亮点，加载完成后点亮 `[data-dsh-bots-recruiting-user-guide-dot]`；<br/>2. 点击打开指南后立即消失并持久化 `dsh.recruiting.userGuideSeen.v1 = '1'`，重新挂载 bridge 不复现；<br/>3. 老设备（`loggedInPlatformCount >= 1` 且从未读过）：全程不亮蓝点。 | 误亮老设备蓝点、冷启动闪烁、或点开后蓝点未持久消除 |
| **`E-387-03`** | **AC-03**（动态状态、零外网与直达导航） | Vitest（Host HTTP API + Client Bridge 单测） | 1. 调用 `GET /api/recruiting/guide/readiness` 时注入网络 Spy（拦截 `globalThis.fetch` / 平台 CLI runner / `zhiyuClient.getIdentity` / `webProtocol.verifyLive` / `mobileRelayService.probeHostOnline` / `commissionRuntimeManager.getStatus`），断言 **外网与 Keychain 调用次数严格为 `0`**、单次耗时 `< 50ms`、响应体无任何路径/Token/PII；<br/>2. 任一子系统抛错时仍返回 HTTP `200` 且 `degradedSubsystems` 正确标注，UI 优雅降级；<br/>3. 点击各直达按钮准确触发 `setActiveView(platform/calibration/zhiyu/beisen/commission)`、`beisen` AI Phone `subView: 'phone'`、`handleOpenBotChat('zp')`、点击 `[data-dsh-bots-settings]` 滚动定位至 `[data-dsh-bots-recruiting-mobile-relay]`、及打开 `IncidentReportModal`。 | 发生任何 1 次外网请求、Keychain 调用、响应含敏感字段、或直达目标错位 |
| **`E-387-04`** | **AC-04**（Group A / Group B 自动裁剪与零泄漏） | Vitest（内容引擎 + React 渲染单测）+ Orca Browser 实测 | 1. 构造 Group B（`disabledPlatforms: ['liepin', '51job']`, `commissionVisible: false`）：渲染全部 5 章 + 搜索「猎聘 / 51job / 前程无忧 / 提成」+ 生成默认 `device` 钉钉 Markdown，断言 `GROUP_B_FORBIDDEN_RE` 命中 **`0` 次**、提成速查卡不渲染、搜索返回空态；<br/>2. 构造 Group A（`disabledPlatforms: []`, `commissionVisible: true`）：4 平台完整展示、第 ④ 章渲染提成中台速查卡。 | Group B 任一可见区域、搜索结果或精简版导出中出现哪怕 1 次猎聘/51job/前程无忧 |
| **`E-387-05`** | **AC-05**（5 章零黑话 + 跨章搜索 + 话术一键复制） | Vitest（内容引擎 + UI 单测）+ Orca Browser 实测 | 1. 对 Group A & Group B 全 5 章文本运行 `FORBIDDEN_JARGON_RE` 与 `FORBIDDEN_SECRET_OR_PATH_RE`，断言命中 **`0` 次**；<br/>2. 每章主步骤卡数严格 `<= 3`（不含条件提成卡；第 ① 章为 2×2 四宫格就绪卡）；<br/>3. 输入关键词（如 `华为` / `死锁` / `副号`）跨章聚合匹配卡片与话术；输入无匹配词展示空态卡并可点 `去问 @zp` / `清空搜索`；<br/>4. 点击任意话术胶囊调用剪贴板写入原文并呈现 `✓ 已复制` 状态与 Toast。 | 命中任何工程黑话/路径、空态崩溃、或剪贴板未写入 |
| **`E-387-06`** | **AC-06**（一键复制钉钉 Markdown 双版本） | Vitest（纯函数 + UI Popover 单测） | 点击顶栏 `📋 复制发钉钉 ▾` 打开 2 选 1 浮层：默认选中「本机精简版（`device`）」，切到「四平台完整版（`full`）」实时更新预览；点击复制写入无乱码、无 HTML 标签、无路径/密钥/黑话的 Markdown，并触发确认 Toast。 | 精简版带出禁用平台、含隐私路径或工程词 |
| **`E-387-07`** | **AC-07**（双主题视觉还原与 Stage 4 Visual QA） | Orca Browser `1440×900` 截图套件 + Gemini Stage 4 Visual QA | 产出至少 **6 张** `1440×900` 真实渲染截图（① Group A 暗暖·第 ① 章新设备带蓝点；② Group A 浅色·第 ① 章老设备 4/4 就绪；③ Group B 暗暖·零猎聘/51job/提成裁剪；④ 第 ③ 章一账号一专属 Bot 或第 ④ 章含提成中台卡；⑤ 跨章搜索结果 & 无结果空态；⑥ 顶栏「复制发钉钉」双版浮层展开），校验 0 水平溢出、0 文本截断、WCAG AA 对比度达标、0 Console 报错，并获 Gemini Stage 4 Visual QA **0 P0** 通过。 | 出现 P0 视觉缺陷、水平溢出、或 Console 报错 |
| **`E-387-08`** | **AC-08**（工程、安全与零改动边界） | CI / 本地 3 层校验脚本 | Node `v24.14.1` 下：`npm run typecheck`、`npm run build` 0 错、`npm run lint`（`--max-warnings 0`）0 告警、全量 `npm test`（Vitest）+ `npm run eval`（含 `item-387-eval-suite.ts`）全绿、`bash scripts/security-audit.sh` 0 告警、`node scripts/setup-recruiting-bots.mjs --dry-run` 通过；`git diff --stat` 确认 `patches/`、`services/`、`apps/mobile/`、`package.json` 均 **0 bytes** 改动，`ALL_RECRUITING_TOOL_NAMES` 与 `@xs` `tools.deny` 保持 **59/59**。 | 任一构建/Lint/测试/安全审计失败或越界改动零改动目录 |

---

## 7. Implementation Milestones（M1 → M2 → M3）

### Milestone 1（M1）：Host 本地就绪度接口 + 指南内容/过滤/搜索/导出引擎 + `@zp` 认知同步
1. 在 `packages/dsh-plugin-recruiting/src/shared/types.ts` 新增 `RecruitingGuideReadinessResponse` 与 `GuidePlatformReadinessItem`。
2. 在 `packages/dsh-plugin-recruiting/src/host/http-api.ts` 实现 `GET /api/recruiting/guide/readiness`（纯本地 `<50ms`、0 外网、0 Keychain、0 PII、分域容错降级）。
3. 在 `packages/dsh-plugin-recruiting/src/client/types.ts` 为 `RecruitingApiClient` 与 `createFetchRecruitingApiClient` 补充 `getGuideReadiness()`。
4. 新建 `packages/dsh-plugin-recruiting/src/client/lib/user-guide-content.ts`：实现 5 章结构化内容（纯 HR 业务大白话）、Group A/B 动态裁剪、提成中台条件卡片、跨章实时搜索、未读蓝点持久化助手与 `buildDingTalkGuideMarkdown`（`device` / `full`）。
5. 更新 `presets/bots-team.json` 中 `primary.persona` 追加第 10 条 HR 自助答疑知识，确保 0 新增工具、`@xs 59/59` 不变。
6. 编写 M1 单元测试：`tests/user-guide-readiness-api.test.ts`（零外网 Spy + 降级 + 零 PII + Group A/B + commissionVisible）与 `tests/user-guide-content.test.ts`（零黑话 + 零路径 + Group B 零泄漏 + 搜索 + 钉钉双版导出 + 蓝点判定）。

### Milestone 2（M2）：Desktop UI 1:1 还原 Gemini Spec + 左栏零增高挂载 + 组件/桥接测试
1. 新建 `packages/dsh-plugin-recruiting/src/client/components/RecruitingUserGuideView.tsx`，1:1 对齐 `docs/01.5-dsh-hr-user-guide-ui-spec.md` 与 `docs/prototype-dsh-hr-user-guide/index.html`：
   - 52px Sticky 顶栏（标题、本机适配微标、248px 即时搜索框、`📋 复制发钉钉 ▾` 双版预览浮层、`💬 去问 @zp`、`✕` 关闭）；
   - 40px 5 章单行分段导航（第 ① 章附 `待完成 N` / `✓` 徽章）；
   - `max-w-[860px]` 居中阅读画布、2×2 就绪卡、编号步骤卡、条件提成中台速查卡、第 ⑤ 章报障引导条、底部 2 列高频话术胶囊（一键复制 + 1.8s `✓ 已复制` + Toast）；
   - 严格使用 `tokens.css` 语义变量（`light` & `dark-warm` 双主题自动同步），样式隔离在 `.dsh-recruiting-root`。
2. 轻量增强 `BeisenBrowserTab.tsx` 支持 `targetSubView` / `targetSubViewNonce` 直达「AI 电话」子视图而不卸载北森 WebView。
3. 升级 `packages/dsh-plugin-recruiting/src/client/lib/bots-panel-bridge.ts`：
   - 将原 `order: 18` 单按钮无损升级为 `height: 26px` 双入口 `📖 使用指南 | 🐞 报障反馈` + 精准未读蓝点；
   - 将 `'guide'` 接入 `EmbeddedRecruitingSuiteOverlay` 保活层与全 9 类直达导航（含点击 `[data-dsh-bots-settings]` 自动滚动定位 `MobileRelaySettingsCard`）；
   - 同步维护 `isSelfInjectedTarget`、`railClickListener` 与 `unmountFromPanel`。
4. 编写 M2 单元测试：`tests/user-guide-ui-and-bridge.test.tsx`（左栏零增高 DOM 校验、WebView `visibility: hidden` 保活、蓝点全生命周期、Group A/B UI 渲染、搜索空态、话术复制、钉钉双版复制、手机配对设置定位跳转）。

### Milestone 3（M3）：三层验证 + `1440×900` 实屏截图 + Gemini Stage 4 Visual QA
1. 新增 `packages/dsh-plugin-recruiting/eval/item-387-eval-suite.ts` 并接入 `eval/run-eval.mjs`，自动化跑通 `E-387-01` .. `E-387-08`。
2. 执行完整工程门禁（Node `v24.14.1`）：`typecheck`、`build`、`lint --max-warnings 0`、全量 `vitest run`、`npm run eval`、`bash scripts/security-audit.sh`、`node scripts/setup-recruiting-bots.mjs --dry-run`，确认零改动边界 `0 bytes` diff。
3. 在 Orca Embedded Browser `1440×900` 视口加载真实打包客户端（挂载真实 `RecruitingUserGuideView` + `bots-panel-bridge`），覆盖亮/暗双主题、Group A/B、新设备蓝点/老设备 4/4 就绪、跨章搜索（命中 + 空态）、钉钉导出浮层与报障联动，采集 **6+ 张**证据截图至 `docs/evidence-item-387/` 并提交 Gemini Stage 4 Visual QA，清零全部 P0 视觉问题后出具 M3 验收报告。
