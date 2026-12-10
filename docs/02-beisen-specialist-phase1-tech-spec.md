# 北森专员（`@beisen`）Phase 1：个人登录分区与双引擎 CLI · 技术架构与评测方案（Gate 2 Tech Spec & Eval v1.0）

- **项目仓库**：`ciqtek-zhiyu-dsh`（工作分支：`zhupeng0812-pixel/beisen-specialist-phase1`）
- **关联事项**：Orca Item #125（延后独立事项：Item #127「知遇筛选通过 → 自动导入北森」，本期明确不实施）
- **上游基准**：Gate 1 PRD（`docs/01-beisen-specialist-phase1-prd.md`，Commit `1b6319e`；已拍板跳过 Stage 1.5 UI 比稿、分区命名采用 `persist:dsh-recruit-beisen`、业务筛选齐备无重名按 Tier 2 受控提交、面试结束默认 +2h 轻量巡检回读）
- **文档定位**：Stage 2 工程级技术架构、接口契约、安全护栏、Golden Eval 评测集与 Stage 3 并行拆包施工图

---

## 1. 系统架构与模块边界

### 1.1 端到端系统架构图

```mermaid
flowchart TB
    subgraph DESKTOP["Electron Desktop 主进程（patches/dsh-desktop-recruiting-bridge.patch）"]
        GUEST["DesktopBrowserGuests\n白名单分区: persist:dsh-recruit-beisen\n只读域白名单: italent.cn\n严禁暴露 cookies.set"]
        IPC["IPC: dsh-desktop:browser-read-session-snapshot\n返回 { cookies, userAgent, url, beisenIdentity? }"]
    end

    subgraph CLIENT["DSH 渲染进程 UI 复用层（packages/dsh-plugin-recruiting/src/client）"]
        TILE["Bots 底部网格 & 独立左栏降级\nSUITE_TILE_SPECS 新增「北森」(微标:森)\n红/蓝/绿三态状态灯"]
        WEBVIEW["BeisenBrowserTab.tsx\n复用 ChannelBrowserTab 样式与自动防抖同步\n挂载 <webview partition='persist:dsh-recruit-beisen'>"]
        CONN["@beisen 顶栏双态胶囊 + BeisenConnectionsPanel.tsx\n复用 CommissionConnectionsPanel 模式\n展示 OpenAPI + 个人北森双引擎状态"]
    end

    subgraph HOST["插件宿主层（packages/dsh-plugin-recruiting/src/host）"]
        HTTP["http-api.ts\nGET /api/recruiting/beisen/status\nPOST /api/recruiting/beisen/web/sync\nPOST /api/recruiting/beisen/web/verify\nSSE event: beisen_status"]
        TOOLS["dsh-plugin.ts 原生工具 (35 -> 39)\nOpenAPI 3工具 + Personal Web 3工具 + 面试回读 1工具"]
        GUARD["双层安全隔离门禁\ncommission-isolation.ts (tools.deny 39项)\n[DINGTALK_HM_SESSION] 硬拦截\nOffer 写入 Hard Deny"]

        subgraph ENGINES["双引擎核心服务"]
            WEB_SVC["BeisenWebProtocolService + BeisenWebSessionBridge\nQuark RAM 签名器 (beisen-web-quark.ts)\nO_EXCL 防重账本 (0600) + 6 业务筛选接口"]
            OPEN_SVC["BeisenWorkflowService (beisen-service.ts)\nOffer 写入硬封禁 + 日历/约面 HITL-2"]
            EVAL_SVC["BeisenInterviewReadbackService\n面试结果/评价/附件脱敏汇总 + 轻量定时巡检"]
        end
    end

    subgraph EXT["北森外部服务"]
        CLOUD["https://cloud.italent.cn\nQuark 2 接口 + 业务筛选 6 接口"]
        OAPI["https://openapi.italent.cn\n官方应用 OpenAPI（只读 + 约面）"]
    end

    GUEST --> IPC
    IPC -->|"单向只读快照"| WEBVIEW
    WEBVIEW -->|"POST /web/sync"| HTTP
    HTTP -->|"SSE beisen_status"| TILE
    HTTP -->|"GET /beisen/status"| CONN
    TOOLS --> GUARD
    GUARD --> WEB_SVC
    GUARD --> OPEN_SVC
    GUARD --> EVAL_SVC
    HTTP --> WEB_SVC
    HTTP --> OPEN_SVC
    WEB_SVC -->|"Cookie + 实时 quark_s"| CLOUD
    OPEN_SVC -->|"OAuth2 Bearer"| OAPI
    EVAL_SVC --> OPEN_SVC
```

### 1.2 核心类型分层设计（与四平台寻聘管道彻底解耦）

经只读核验 `packages/dsh-plugin-recruiting/src/shared/types.ts`（L1-L35）、`src/shared/channels.ts`、`src/host/services/cli-runtime-manager.ts`（L26 `ALL_PLATFORMS`）、`src/host/services/channel-coordinator.ts`（L51 `PLATFORM_STOP_DIR_NAMES`）与 `src/host/dsh-plugin.ts`（L6072 `enabledPlatforms()`），当前 `PlatformId` 深度绑定四平台寻聘抓取、校准台、CLI 运行时热更新与 `recruit_channel_*` 工具链。

**硬性架构决策：严禁将 `'beisen'` 直接并入 `PlatformId`！** 否则会导致四平台抓取、校准台筛选、`CliRuntimeManager`（寻找 `packages/beisen/bin/recruit-beisen.mjs`）、`ChannelSessionCoordinator` 及 `turn/start` 全局寻聘锁误把北森当作简历抓源。

采用三层清晰类型隔离（`packages/dsh-plugin-recruiting/src/shared/types.ts` & `channels.ts`）：

```ts
// 1. 保持不变：严格限定 4 大外部寻聘抓源平台（零回归影响）
export type PlatformId = 'liepin' | 'boss' | 'zhilian' | '51job'

// 2. 新增：北森个人浏览器通道与独立持久分区常量
export type BeisenBrowserChannelId = 'beisen'
export const BEISEN_BROWSER_PARTITION = 'persist:dsh-recruit-beisen' as const

// 3. 扩展：全量可控持久化浏览器分区联合类型（供 Desktop 补丁与 UI 挂载使用）
export type BrowserPartitionChannelId = PlatformId | BeisenBrowserChannelId
export type RecruitingBrowserPartition =
  | typeof ZHIYU_BROWSER_PARTITION
  | typeof BEISEN_BROWSER_PARTITION
  | `persist:dsh-recruit-${PlatformId}`

// 4. 北森分区描述符（与 ChannelDescriptor 同构，独立于 DEFAULT_CHANNEL_REGISTRY）
export interface BeisenChannelDescriptor {
  readonly channel: BeisenBrowserChannelId
  readonly label: '北森'
  readonly shortLabel: '北森'
  readonly partition: typeof BEISEN_BROWSER_PARTITION
  readonly allowedDomains: readonly ['italent.cn']
  readonly homeUrl: 'https://cloud.italent.cn/'
  readonly loginUrl: 'https://cloud.italent.cn/'
  readonly description: string
}
```

### 1.3 严格文件所有权划分（面向 Stage 3 并行拆包）

| 里程碑归属 | 文件 / 目录路径 | 职责边界 |
| :--- | :--- | :--- |
| **共享契约（M1 前置提交）** | `packages/dsh-plugin-recruiting/src/shared/types.ts`<br>`packages/dsh-plugin-recruiting/src/shared/channels.ts`<br>`packages/dsh-plugin-recruiting/src/shared/schemas.ts` | 新增 `BeisenBrowserChannelId`、`BEISEN_BROWSER_PARTITION`、`BeisenChannelDescriptor`、`BeisenWebSessionStatus`、`BeisenDualStatusResponse`、`BeisenInterviewSummary` 及对应 Zod 校验 Schema |
| **M1 · 后端双引擎与安全护栏** | `packages/dsh-plugin-recruiting/src/host/services/beisen-web-quark.ts`（新增）<br>`packages/dsh-plugin-recruiting/src/host/services/beisen-web-session-bridge.ts`（新增）<br>`packages/dsh-plugin-recruiting/src/host/services/beisen-web-protocol-service.ts`（新增）<br>`packages/dsh-plugin-recruiting/src/host/services/beisen-interview-readback.ts`（新增）<br>`packages/dsh-plugin-recruiting/bin/recruit-beisen-web.mjs`（新增，可选 CLI 入口）<br>`packages/dsh-plugin-recruiting/src/host/services/beisen-service.ts`（改造）<br>`packages/dsh-plugin-recruiting/src/host/services/commission-isolation.ts`（改造）<br>`packages/dsh-plugin-recruiting/src/host/dsh-plugin.ts`（改造）<br>`packages/dsh-plugin-recruiting/src/host/http-api.ts`（改造） | Quark 签名器、北森单向 Cookie 快照管理、6 个业务筛选接口 + 防重账本、OpenAPI Offer 写入硬封禁、面试评价回读与定时巡检、4 个新原生工具注册、39 工具提成隔离、`[DINGTALK_HM_SESSION]` 硬拦截、HTTP/SSE 路由 |
| **M2 · 桌面补丁与前端 UI 复用** | `patches/dsh-desktop-recruiting-bridge.patch`（改造）<br>`packages/dsh-plugin-recruiting/src/client/types.ts`（改造）<br>`packages/dsh-plugin-recruiting/src/client/components/BeisenBrowserTab.tsx`（新增）<br>`packages/dsh-plugin-recruiting/src/client/components/BeisenConnectionsPanel.tsx`（新增）<br>`packages/dsh-plugin-recruiting/src/client/dsh-client-plugin.tsx`（改造）<br>`packages/dsh-plugin-recruiting/src/client/lib/bots-panel-bridge.ts`（改造） | Electron 分区/域名白名单与只读 `beisenIdentity` 探测、前端 API 客户端方法、「北森」独立 Webview 页、Bots 网格「北森」磁贴与状态灯、`@beisen` 顶栏胶囊与「连接」页双引擎卡 |
| **M3 · Preset / Eval / 集成验收** | `presets/bots-team.json`<br>`presets/skills/beisen-flow-manual/SKILL.md`<br>`packages/dsh-plugin-recruiting/eval/beisen-eval-suite.ts`（新增）<br>`packages/dsh-plugin-recruiting/eval/run-eval.mjs`（可选串联）<br>`packages/dsh-plugin-recruiting/tests/beisen-*.test.ts` | `@beisen` / `@zp` 人设与技能手册同步、E-BS-01 ~ E-BS-10 Golden Eval 执行器、全量单测与安全审计验证 |

---

## 2. Electron 桌面端补丁与单向 Cookie 桥接设计（P0-1）

### 2.1 `patches/dsh-desktop-recruiting-bridge.patch` 精确变更点

基于对现有补丁（共 334 行）的逐行核验，Phase 1 仅在以下 3 处做最小增量扩展，严守零反向 Cookie 写入红线：

1. **`apps/desktop/src/browser-guests.ts`（原补丁 L19）**：扩展持久分区白名单正则：
   ```ts
   const RECRUIT_PERSISTENT_PARTITION =
     /^persist:dsh-recruit-(zhiyu|liepin|boss|zhilian|51job|beisen)$/
   ```
2. **`apps/desktop/src/browser-guests.ts`（原补丁 L21-L26）**：扩展只读快照域白名单：
   ```ts
   const RECRUIT_SNAPSHOT_PARTITION_DOMAINS: Readonly<Record<string, string>> = {
     'persist:dsh-recruit-liepin': 'liepin.com',
     'persist:dsh-recruit-boss': 'zhipin.com',
     'persist:dsh-recruit-zhilian': 'zhaopin.com',
     'persist:dsh-recruit-51job': '51job.com',
     'persist:dsh-recruit-beisen': 'italent.cn',
   }
   ```
   - `matchesDomainSuffix(domain, 'italent.cn')` 自动覆盖 `cloud.italent.cn`、`.italent.cn` 及第一方租户子域，同时拒绝任何第三方域 Cookie。
3. **`apps/desktop/src/browser-guests.ts`（原补丁 L138-L145）与 `packages/client/ui-sidebar-browser/src/types.ts`（原补丁 L309-L313）**：只读页内最小身份元数据探测（仅对 `persist:dsh-recruit-beisen` 且当前 URL 属于 `https://cloud.italent.cn` 生效）：
   - **背景**：经只读核验北森前端协议，`/quark/s/k` 与 `/quark/s/tp` 必须传入当前登录操作人的数字 `uid`（`operatorUserId`）与数字 `tid`（`tenantId`），并在 `window.__UX_K__` 中校验 `rule` 与 `hookOverride`。
   - **安全实现**：在主进程 `readSessionSnapshot` 内仅当 `lease.partition === 'persist:dsh-recruit-beisen'` 且 `activeGuest` 当前页面源为 `https://cloud.italent.cn` 时，执行一段**硬编码、无外部参数、纯只读**的 `executeJavaScript`（超时保护 1500ms，捕获所有异常静默回退为 `undefined`），仅读取最小安全结构：
     ```ts
     export interface DesktopBrowserBeisenIdentity {
       readonly tenantId: number | null
       readonly operatorUserId: number | null
       readonly rule: readonly number[] | null
       readonly hookOverride: boolean
     }
     ```
   - **严格禁止**：绝不从页面读取或回传 `sessionStorage.__ux_q_s__.tablePatch`、绝不暴露任意 `executeJavaScript` IPC、绝不读取密码框或正文简历、绝不暴露任何 `cookies.set` 方法。
   - **零破坏兼容**：`beisenIdentity?: DesktopBrowserBeisenIdentity` 为 `DesktopBrowserSessionSnapshot` 可选字段，四平台快照结构 100% 不受影响。

### 2.2 本机 `0600` 原子快照路径与 JSON Schema

- **默认落盘路径**：`~/.local/state/beisen-web/session.json`（可通过环境变量 `DSH_BEISEN_WEB_STATE_DIR` 或构造参数覆盖以便单测隔离；父目录权限强制 `0700`，文件通过临时文件 `wx` + `0600` + `fs.rename` 原子替换）。
- **主机绑定与隔离**：落盘时记录本机派生 `hostFingerprint`（`SHA256(os.hostname() + '\0' + os.platform() + '\0' + os.arch() + '\0' + os.userInfo().username)`），不记录明文主机 UUID 或个人路径；加载快照时校验 `hostFingerprint`，若发现目录被跨主机拷贝则拒绝复用并要求在当前机器重登。
- **单向快照 JSON Schema（`BeisenWebSessionFileData`）**：
  ```ts
  export interface BeisenWebSessionFileData {
    readonly schemaVersion: 1
    readonly source: 'dsh_desktop_webview'
    readonly hostFingerprint: string
    readonly updatedAt: string           // ISO-8601
    readonly origin: 'https://cloud.italent.cn'
    readonly userAgent: string           // 经 normalizeChromeUserAgent 剥离 Electron 标识
    readonly referer: string             // 仅保留 https://cloud.italent.cn/... 路径前缀（不含 query）
    readonly identity: {
      readonly tenantId: number | null
      readonly operatorUserId: number | null
      readonly operatorName: string | null
    }
    readonly quarkRuntimeCheck: {
      readonly rule: readonly number[] | null
      readonly hookOverride: boolean
    }
    readonly cookies: readonly NormalizedCookie[] // 仅限 *.italent.cn，过滤控制字符、过期与非第一方 CHIPS
    readonly sha256: string              // cookies+ua 摘要，用于去重与变更感知
  }
  ```
- **防重账本兼容策略**：
  - Phase 1 新建防重账本默认目录为 `~/.local/state/beisen-web/screening-ledger/`（目录 `0700`，文件 `0600`）；
  - 为防止与历史手动工具产生重复发起，执行提交前**只读检查**历史防重目录 `~/.local/state/beisen-screening-protocol/`（如存在）下同名 `SHA256(JSON.stringify([tenantId, applyId.toLowerCase(), screenerUserId])).json` 文件——若任一目录已存在记录，立即按 `BEISEN_WEB_DUPLICATE_BLOCKED` 拦截，绝不迁移或删除旧目录文件。

### 2.3 桌面端构建、补丁应用与本地升级路径

1. **补丁更新与验证**：在 `upstream/deepseek-harness`（锁定 `patches/UPSTREAM_REF.json` 对应 Commit）应用新补丁，执行 `bash scripts/apply-dsh-patch.sh` 校验正/反向幂等应用（`git apply --check` / `--reverse --check`）并运行上游 `apps/desktop` 单测。
2. **重新构建与打包**：
   - 使用 `patches/UPSTREAM_REF.json` 锁定的 Node 24（`v24.14.1`）+ `pnpm@11.28.5` 构建 `apps/desktop` 产出新版 `DeepSeek Harness.app`；
   - 执行 `bash scripts/build-hr-dmg.sh --source-app <built-app-path>` 重新封装含 `@ciqtek/dsh-plugin-recruiting` 的 DMG 与本地可安装 App；
   - 本地开发态覆盖 `/Applications/DeepSeek Harness.app` 后重启 DSH Desktop 即可激活 `persist:dsh-recruit-beisen` 分区白名单；插件 JS/CSS 热更新仍可通过 `bash scripts/mount-plugin-into-dsh.sh` 增量部署（**注意**：仅运行插件挂载不会更新 Electron 主进程补丁，首次激活北森分区前必须使用带新版补丁的 `DeepSeek Harness.app`）。

---

## 3. 个人登录态私有引擎 `recruit-beisen-web` 与 `quark.mjs` 协议设计（P0-3）

### 3.1 模块组织与独立 CLI 入口

将私有协议底座直接内嵌于 `packages/dsh-plugin-recruiting`，彻底摆脱外部 Python / Camoufox 进程依赖，全部基于 Node.js 24 原生 `node:crypto` + `fetch` 实现：

- `src/host/services/beisen-web-quark.ts`：纯函数、零网络、零外部依赖的 Quark 策略解密器、Query/Body 规范化器、`quark_s` 签名器、固定载荷范围校验器与 `OneShot` 状态机。
- `src/host/services/beisen-web-session-bridge.ts`：单向只读 Cookie 过滤（严格匹配 `^([a-z0-9-]+\.)*italent\.cn$`）、`0600` 原子读写、主机指纹校验与北森会话最小核心 Cookie 完整性检查。
- `src/host/services/beisen-web-protocol-service.ts`：带单账号串行互斥锁的协议执行服务，编排 2 个 Quark 接口 + 6 个业务筛选接口、内存 RAM 策略缓存、本地 `O_EXCL` 持久化防重账本与双通道回读对账。
- `bin/recruit-beisen-web.mjs`（可选轻薄 CLI 入口）：直接调用上述编译后的 `BeisenWebProtocolService`，支持 `status` / `search-screener` / `preflight` / `history` 子命令，便于运维排查与离线契约测试（写操作默认需经 DSH 宿主工具通道受控触发）。

### 3.2 Quark 动态签名器与 RAM 策略缓存（2 个底座接口）

```mermaid
sequenceDiagram
    participant SVC as BeisenWebProtocolService
    participant RAM as RAM Policy Cache (仅内存)
    participant CLOUD as https://cloud.italent.cn

    SVC->>RAM: 检查策略是否有效 (Date.now() + 5000 < expiresAt)
    alt 策略过期或未加载
        SVC->>CLOUD: 1. GET /quark/s/k?tid=<tid>&uid=<uid>&_t=<ms>&a=Recruitment&u=1
        CLOUD-->>SVC: keyData { p, vt, tl, uid, tid }
        SVC->>SVC: 强校验 String(key.tid)===tid && String(key.uid)===uid
        SVC->>CLOUD: 2. GET /quark/s/tp?v=<key.vt>&tid=<tid>&uid=<uid>&_t=<ms>
        CLOUD-->>SVC: policyData { tp }
        SVC->>SVC: key=base64(p.slice(0,44)) [32B], iv=base64(p.slice(44)) [16B]\nAES-256-CBC/PKCS7 解密 tp (支持 Salted__ 16B 头剥离)\n-> tablePatch { t: string[], p: number[], l: number }
        SVC->>SVC: 校验 ttl = min(key.tl, tablePatch.l) > 0\n且无 hookOverride 且 rule === [0,1,2,4,7]
        SVC->>RAM: 存入内存 (expiresAt = now + ttl*1000)，绝不落盘
    end
    SVC->>SVC: 注入 shadow_context, _qsrcapp=Recruitment, (GET 加 __t)\n规范化 query & body -> 槽位 [0,1,2,4,7] 映射 -> SHA256 生成 quark_s
```

**签名规范化与熔断硬规则**：
1. **Query 规范化**：剔除 `quark_s`；重复键仅保留首次出现值；经 `URLSearchParams` 编码后按键名字典序升序排列，`"`/`'` 分别转义为 `%22`/`%27`；空 Query 记为 `-`。
2. **Body 规范化**：`undefined` 记为 `-`；对象序列化为与实际发送完全一致的 JSON 字符串；UTF-8 字节数超过 `524288` 时按前端源码阈值记为 `-`。
3. **动态槽位计算**：依次计算 `[MD5(tenantId), MD5(operatorUserId), SHA1(pathname), SHA1(canonicalQuery), MD5(canonicalBody)]`，按规则索引 `[0, 1, 2, 4, 7]` 查 `tablePatch.p[rule]` 写入克隆后的 `tablePatch.t` 对应槽位，最后对 `slots.join('')` 计算 `SHA256` 十六进制小写摘要作为 `quark_s`。
4. **Fail-Closed 熔断**：以下任一情况立即中止且 **0 重试**：
   - 快照中 `quarkRuntimeCheck.hookOverride === true` 或 `rule` 非 `[0, 1, 2, 4, 7]` → 抛 `BEISEN_WEB_QUARK_DRIFT`；
   - `/quark/s/k` 返回 `uid`/`tid` 与快照身份不一致 → 抛 `BEISEN_WEB_IDENTITY_MISMATCH`；
   - AES-256-CBC 解密失败、`tablePatch.t`/`p` 结构异常或 `ttl <= 0` → 抛 `BEISEN_WEB_QUARK_DRIFT`；
   - 任何请求返回 HTTP `401` / `403` / `412` 或非 JSON（重定向登录页 HTML）→ 抛 `BEISEN_WEB_AUTH_EXPIRED` 并立即触发状态灯切红。
5. **Cookie 响应增量**：协议响应若带 `Set-Cookie`（限定 `italent.cn` 域），仅更新当前内存 Cookie 罐及本机 `0600` 快照中的私有会话状态，**绝不反向写入 Electron 浏览器分区**。

### 3.3 6 个已验证业务筛选私有接口精确契约

固定源：`https://cloud.italent.cn`；通用固定请求头：`x-sourced-by: ajax`、`origin: https://cloud.italent.cn`、`referer: https://cloud.italent.cn/`、`user_id: <operatorUserId>`、`tenant_id: <tenantId>`、洁净 Chrome `user-agent`、`cookie`（仅当前域有效 Cookie）。固定 URL 附加参数：`shadow_context={appModel:"italent",uppid:""}`、`_qsrcapp=Recruitment`（GET 另加 `__t=<ms>`）与实时计算 `quark_s`。所有 `fetch` 强制 `redirect: 'error'` 与 `25_000ms` 超时。

| # | 接口方法与路径 | 业务用途 | 请求参数 / 载荷约束 | 响应核验与门禁规则 |
| :-: | :--- | :--- | :--- | :--- |
| 1 | `POST /mrest/Recruitment/RecruitmentV6/100000/CheckApplicant/FilterResumeCheck` | 申请单可筛选性预检 | `{ Candidates: [{ ApplyId, ApplicantId }] }` | 业务 `Code/code` 必须为 `1` 或 `200`；校验返回 `Applicants.length === 1` 且 `ApplyId`/`ApplicantId` 与目标 GUID 大小写不敏感完全匹配 |
| 2 | `POST /mrest/Recruitment/RecruitmentV6/100000/PageData/FilterResumePageDataV2?deviceType=pc` | 拉取实时表单元数据与模板 | `{ applyIds: [applyId], processId, phaseId }` | **硬门禁**：若 `IsAutoNextPhase === true`，立即抛 `BEISEN_WEB_AUTO_NEXT_PHASE_BLOCKED` 中止；校验 `SendContents` 含 `ContentId==="2"`（「标准简历」）；按 `SelectedTemplateCode` 实时匹配 `MessageTemplates`（绝不硬编码历史模板） |
| 3 | `GET /AppFSystemMRest/100000/UserControl/GetUsersByKeywordWithoutAuth` | 筛选官姓名实时搜索与唯一 ID 解析 | `filters=<姓名>&isWithoutDisabled=true&isOnlyStaff=true&isWithoutUnconfirmed=false&isOnlyEnableUser=true&apiVersion=2&app=Recruitment&processId=&applyIds=` | 过滤精确同名（或模糊候选）；命中 0 人报未找到；命中 `>1` 人返回脱敏候选列表（仅含 `userId`、`name`、`department`/`emailPrefix` 等消歧字段）并抛 `BEISEN_WEB_AMBIGUOUS_SCREENER` 暂停等待 HR 确认；**严禁拿 `operatorUserId` 顶替** |
| 4 | `POST /mrest/Recruitment/RecruitmentV6/100000/CheckApplicant/FilterResumeOfficerCheck` | 筛选官资格与通知模板预检 | `{ OfficerIds: [screenerUserId], MsgTemplateCode, MsgTemplateLanguage }` | 校验返回 `Code/code` 为 `1` 或 `200` 且无筛选官拦截异常 |
| 5 | `GET /mrest/Recruitment/RecruitmentV6/100000/FilterResume/GetFiltersByApplyId` | 读取申请单历史与最新业务筛选记录 | `applyId=<applyId>` | 发起前作为基线查重（若同筛选官已有未过期未完成筛选任务则提示防重）；发起后与官方 OpenAPI 筛选查询做**双通道差集回读核验** |
| 6 | `POST /mrest/Recruitment/RecruitmentV6/100000/ApplicantOperate/FilterResumeOperate` | 单次发起业务筛选（**严禁混用 `FilteResumeAndNextStateOperate`**） | 严格固定载荷：<br>- `Candidates`: 预检返回的唯一 1 条条目<br>- `FilterUserIds`: `[screenerUserId]`（长度严格为 1）<br>- `SendContent`: `["2"]`（标准简历）<br>- `ValidateDay`: `1`（**枚举 1=7 天**，严禁误传 7）<br>- `SpecifyDays`: `""`, `CustomDate`: `null`, `ProjectId`: `""`<br>- `NoticeMethod`: `[]`, `CarbonCopyIds`: `[]`, `CarbonCopyNoticeSetting`: `[]`<br>- `FilterPostscript`: 经校验的附言字符串（`<= 1000` 字）<br>- `MessageTemplate`: 来自实时 `PageData`<br>- `IsHideStandardResume`: `false`, `TemplateIsExpend`: `false`, `CarbonCopyShowNoticeDetail`: `false`, `CarbonCopyNoticeLanguageType`: `0`, `IsViewTest`: `!!pageData.IsViewTest`<br>- **省略** `ProcessId` / `BeforePhaseId` / `BeforeStatusId` | 1. 仅在 4 项只读预检全过 + 校验 `validatePayload` 通过后放行；<br>2. 发起前用 `fs.writeFileSync(ledgerPath, ..., { flag: 'wx', mode: 0o600 })` 写入 `outcome_unknown`；<br>3. 请求返回后更新账本为 `response_received`（仅记录脱敏回执统计：`businessCode`/`totalCount`/`successCount`）；<br>4. 超时/断连/异常保留 `outcome_unknown` 并抛 `BEISEN_WEB_OUTCOME_UNKNOWN`，**0 重试**，强制走双通道回读核验 |

### 3.4 透明代办附言规则与持久化防重账本

- **默认透明代办附言模板**（`FilterPostscript`，最大 1000 字符）：
  - 当 HR 未显式指定「不填附言」或自定义文案时，自动生成：
    > `【HRBP智能体代办】本次筛选由HRBP智能体通过{operatorName}的北森账号发起，并非本人手工提交。请结合职位要求审阅简历，并在北森反馈筛选结果。`
  - 若 `operatorName` 未知则降级为「当前已登录 HR 的北森账号」；支持自定义附言但强校验 `typeof postscript === 'string' && postscript.length <= 1000`。
- **防重键计算**：
  ```ts
  const dedupeKey = createHash('sha256')
    .update(JSON.stringify([Number(tenantId), applyId.trim().toLowerCase(), Number(screenerUserId)]))
    .digest('hex')
  ```
  - 故意**不包含**附言文字或时间戳，防止改动附言绕过防重；不提供自动清空账本的接口或工具参数。

### 3.5 0 重试秒停错误码体系

| 错误码 | 触发场景 | 状态灯影响 | 系统与 Agent 强制行为 |
| :--- | :--- | :---: | :--- |
| `BEISEN_WEB_AUTH_EXPIRED` | 无快照、缺少核心 Cookie、HTTP `401/403/412`、响应为登录页 HTML | 立即切🔴红 | 0 重试秒停，推送 SSE `beisen_status`，引导 HR 点击「北森」重登 |
| `BEISEN_WEB_IDENTITY_MISMATCH` | 主机指纹不匹配或 `/quark/s/k` 返回的 `uid/tid` 与当前会话不一致 | 立即切🔴红 | 0 重试秒停，拒绝复用快照并要求重登 |
| `BEISEN_WEB_QUARK_DRIFT` | `hookOverride===true`、`rule` 变化、AES-CBC 解密失败或 `ttl<=0` | 保持异常/🔴红 | 0 重试秒停，报告北森前端签名策略可能已变更，禁止强行发写请求 |
| `BEISEN_WEB_AUTO_NEXT_PHASE_BLOCKED` | `FilterResumePageDataV2` 返回 `IsAutoNextPhase === true` | 不变 | 立即中止提交，提示 HR 该职位阶段开启了自动推阶段，需人工核对 |
| `BEISEN_WEB_AMBIGUOUS_SCREENER` | `GetUsersByKeywordWithoutAuth` 命中 `>= 2` 位同名筛选官 | 不变 | 暂停提交，列出候选人选（部门/ID 尾号）请 HR 指定唯一筛选官 |
| `BEISEN_WEB_DUPLICATE_BLOCKED` | 本地防重账本或历史账本已存在同 `(tenantId, applyId, screenerUserId)` 记录 | 不变 | 拒绝重复发起，附带历史记录状态并建议先回读确认 |
| `BEISEN_WEB_OUTCOME_UNKNOWN` | `FilterResumeOperate` 发生超时、断连、非 JSON 响应或半成功异常 | 不变 | 保留 `outcome_unknown` 账本，**严禁重发**，自动或引导执行双通道回读核验 |
| `BEISEN_WEB_PREFLIGHT_FAILED` | 申请不可筛选、缺少标准简历选项或实时模板未匹配 | 不变 | 中止提交并向 HR 简明报告前置条件卡点 |

---

## 4. 官方 OpenAPI 引擎改造与 Offer 写入代码级硬封禁（P0-4）

### 4.1 `packages/dsh-plugin-recruiting/src/host/services/beisen-service.ts` 精确改造点

经只读核验 `beisen-service.ts`（595 行），当前存在两处高危缺口：
1. L18 `BeisenHitlTier` 仅有 `'read_only' | 'auto_write' | 'hitl_required'`，缺少 `'hard_blocked'`；
2. L120-L145 `ALWAYS_HITL_BEISEN_ACTIONS` 仅把 `SendOffer` 列为 HITL，而 `CreateOfferInfo`、`UpdateOfferInfo` 在 L260 落入 `auto_write`！

Phase 1 精确改造设计：

1. **新增不可配置硬封禁集合与判定函数（`beisen-service.ts` L18 / L120 附近）**：
   ```ts
   export type BeisenHitlTier = 'read_only' | 'auto_write' | 'hitl_required' | 'hard_blocked'

   export const BEISEN_OFFER_WRITE_HARD_BLOCKED_CODE = 'BEISEN_OFFER_WRITE_HARD_BLOCKED' as const

   export const HARD_BLOCKED_BEISEN_ACTIONS = new Set<string>([
     'CreateOfferInfo',
     'UpdateOfferInfo',
     'SendOffer',
     'ApproveOffer',
     'CancelOffer',
     'RecallOffer'
   ])

   export function isHardBlockedBeisenAction(
     endpoint: Pick<BeisenRegistryEndpoint, 'action' | 'workflow' | 'write'>
   ): boolean {
     if (HARD_BLOCKED_BEISEN_ACTIONS.has(endpoint.action)) return true
     return endpoint.workflow === 'offer' && endpoint.write === true
   }
   ```
   - **双重兜底**：即使未来注册表新增任意 `workflow === 'offer' && write === true` 动作，也会被自动封禁；同时 `GetOfferIds`、`GetOfferIdsByApplyIds`、`GetOfferInfos` 等 `write === false` 只读 Offer 查询完全放行。
2. **改造 `evaluateBeisenHitlGuard`（原 L237-L261）**：在函数最首行优先判定 `isHardBlockedBeisenAction(endpoint)`（将入参签名扩展包含 `workflow`）：
   - 命中时返回 `{ tier: 'hard_blocked', requiresUserConfirmation: false, code: 'BEISEN_OFFER_WRITE_HARD_BLOCKED', reason: 'Phase 1 安全红线：已代码级硬封禁通过北森官方 OpenAPI 创建、修改或发送 Offer（避免 userId=100 锁死不可见、417 异常及绕过审批链风险）。Offer 仅允许只读状态追踪，正式发 Offer 请在北森网页端操作。' }`。
3. **改造 `callAction`（原 L470-L533）**：在**第 0 步**（早于 `executeWrite !== true` 预览分支与 `confirmedByUser` 分支，**0 网络调用、0 `buildRequest` 放行**）拦截 `hitl.tier === 'hard_blocked'`，直接返回：
   ```ts
   {
     ok: false,
     mode: 'hard_blocked',
     action: entry.action,
     name: entry.name,
     workflow: entry.workflow,
     write: true,
     hitlTier: 'hard_blocked',
     requiresUserConfirmation: false,
     blockedCode: 'BEISEN_OFFER_WRITE_HARD_BLOCKED',
     blockedReason: hitl.reason,
     checkedAt
   }
   ```
   - 无论调用方传入 `executeWrite: false` 还是 `executeWrite: true, confirmedByUser: true`，均 100% 硬拒绝！
4. **改造 `listActions`（原 L421-L451）与 `describeAction`（原 L453-L468）**：返回项增加 `blocked: boolean` 与 `blockReason: string | null`，使大模型在发现动作清单时即明确知晓全部 Offer 写动作不可调用。
5. **改造 `getStatus`（原 L398-L419）**：新增 `hardBlockedActions: string[]`（动态汇总所有被硬封禁动作名），并移除旧 `tenantHints.verifiedOfferTypeId` 写引导提示（避免诱导 Agent 建 Offer 草稿）。

### 4.2 日历查询、固定时段约面 HITL-2 与注册表资产护栏

- **日历查询前置强校验（`Calendar/GetByOwnerAndTime` / `GetByOwnerAndTime`）**：
  - 在 `callAction` 中对日历查询参数强校验：起止时间必须为 `Asia/Shanghai` 裸格式 `/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/`（拒绝末尾带 `Z` 或 `+08:00` 偏移串），且时间跨度严格 `< 30` 天（与 `assets/beisen/scripts/recruitment_api.mjs` L45 一致），否则立即返回结构化参数错误提示。
- **固定时段面试邀约 HITL-2 与防重护栏（`ArrangeSingleInterview`）**：
  - 保留既有 `doesBeisenPayloadTriggerExternalNotice` 门禁：一旦 `applicantNoticeSetting` / `interviewerNoticeSetting` / `carbonCopyNoticeSetting` 含 `1`（邮件）或 `2`（短信）等非静默值，未传 `confirmedByUser: true` 必须拦截返回 `BEISEN_HITL_NOTICE_CONFIRMATION_REQUIRED`；
  - 扩展 `ArrangeSingleInterview` 执行前防重预查（可选开关默认开启，可通过回读 `GetInterviewsByApplyId` 检查同 `applyId` 是否已存在同开始时间且未取消的面试，命中则阻止重复创建并提示已存在安排 ID）；
  - 执行成功后，返回体显式提示并支持自动串联回读 `GetInterviewsByApplyId` 校验落库状态，输出 `interviewArrangementId` / `interviewScheduleId` / `interviewId`。
- **资产文件打包校验**：经核验当前工作树中 `packages/dsh-plugin-recruiting/assets/beisen/scripts/` 仅有 `recruitment_api.mjs` 和 `workflow_api.mjs`，注册表 JSON（`assets/data/recruitment_workflows.json`、`recruitment_readonly.json`）在发版打包或开发挂载时注入。`BeisenWorkflowService.getStatus()` 需增加 `registryReady: boolean` 字段，若缺少注册表 JSON 时优雅返回 `configured: false, registryReady: false` 而非未捕获 `ENOENT` 崩溃。

---

## 5. 原生工具（Tool Calling）契约与 Agent 隔离策略

### 5.1 工具面收敛设计（总工具数：35 → 39）

遵循最小工具面原则，保持既有 3 个官方 OpenAPI 工具，仅新增 **4 个**高内聚原生工具，总 `recruit_*` 工具数从 **35 变为 39**：

| 序号 | 工具名 | 引擎 | 级别 | 核心职责 |
| :-: | :--- | :--- | :---: | :--- |
| 1（升级） | `recruit_beisen_list_actions` | 官方 OpenAPI | Tier 1 | 列出官方接口并显式标记 Offer 写动作 `blocked: true` |
| 2（升级） | `recruit_beisen_describe` | 官方 OpenAPI | Tier 1 | 查看单接口契约并显式标记 Offer 写动作 `blocked: true` |
| 3（升级） | `recruit_beisen_call` | 官方 OpenAPI | Tier 1/2/3/X | 承接只读/日历/固定时段约面（HITL-2）；**代码级硬封禁全部 Offer 写动作** |
| 4（新增） | `recruit_beisen_web_status` | 个人登录私有引擎 | Tier 1 | 校验并返回个人北森登录态（`persist:dsh-recruit-beisen` 快照 + 可选实时 Quark `/quark/s/k` 探活）与官方 OpenAPI 配置状态 |
| 5（新增） | `recruit_beisen_web_search_screener` | 个人登录私有引擎 | Tier 1 | 调用 `GetUsersByKeywordWithoutAuth` 按姓名精确查找筛选官；唯一命中返回 `screenerUserId`，重名返回脱敏消歧候选列表（`ambiguous: true`） |
| 6（新增） | `recruit_beisen_web_screen_candidate` | 个人登录私有引擎 + OpenAPI 回读 | Tier 1/2 | 通过 `mode: 'preflight' \| 'submit' \| 'history'` 编排业务筛选全链路：`preflight` 跑 4 项只读预检预览；`submit` 校验全部必填参数 + `O_EXCL` 防重账本 + 单次调用 `FilterResumeOperate` + 双通道回读；`history` 查 `GetFiltersByApplyId` |
| 7（新增） | `recruit_beisen_interview_summary` | 官方 OpenAPI + 本地轻量巡检 | Tier 1/本地配置 | `action: 'read'` 聚合 `GetInterviewsByApplyId` + `GetEvaluationsByInterviewId` + `GetInterviewEvaluationFile` 输出脱敏结构化面试进度与评价汇总；`action: 'schedule_watch' \| 'list_watches' \| 'cancel_watch'` 管理面试结束 +2h 轻量定时回读 |

### 5.2 新增 4 工具精确 Schema 契约（严守 `additionalProperties: false`）

1. **`recruit_beisen_web_status`**
   - Parameters：`{ verifyLive?: boolean /* 默认 true，实时探测 /quark/s/k + /quark/s/tp */ }`
   - Output：`{ ok: boolean, loggedIn: boolean, verified: boolean, state: 'online' | 'expired' | 'logged_out' | 'quark_drift', tenantId: number | null, operatorUserId: number | null, operatorName: string | null, openApiConfigured: boolean, lastSyncedAt: string | null, lastVerifiedAt: string | null, errorCode: string | null, remediation: string | null }`
2. **`recruit_beisen_web_search_screener`**
   - Parameters：`{ keyword: string (required, min 1, max 50) }`
   - Output：`{ ok: boolean, exactMatches: json /* [{ userId, name, department, accountHint }] */, candidates: json, uniqueScreener: json | null, ambiguous: boolean, errorCode: string | null, remediation: string | null }`
3. **`recruit_beisen_web_screen_candidate`**
   - Parameters：
     - `mode`: `'preflight' | 'submit' | 'history'`（required）
     - `applyId`: `string`（required, GUID）
     - `applicantId`: `string`（`preflight`/`submit` 必填, GUID）
     - `processId`: `string`（`preflight`/`submit` 必填, GUID）
     - `phaseId`: `string`（`preflight`/`submit` 必填, GUID）
     - `jobCode`: `string`（`preflight`/`submit` 必填）
     - `screenerUserId`: `integer`（`preflight`/`submit` 必填）
     - `screenerName`: `string`（`preflight`/`submit` 必填）
     - `filterPostscript`: `string`（可选，`<= 1000` 字；省略时 `submit` 自动填入标准「HRBP智能体代办」透明文案；传 `""` 显式不填）
     - `useDefaultAgentPostscript`: `boolean`（默认 `true`）
     - `authorizationRef`: `string`（`submit` 必填，记录本轮 HR 指令简短业务摘要）
     - `purpose`: `string`（`submit` 必填）
   - Output：`{ ok: boolean, mode: string, status: string, blockedCode: string | null, blockedReason: string | null, preflightSummary: json | null, submissionReceipt: json | null, readbackVerification: json | null, history: json | null }`
4. **`recruit_beisen_interview_summary`**
   - Parameters：
     - `action`: `'read' | 'schedule_watch' | 'list_watches' | 'cancel_watch'`（默认 `'read'`）
     - `applyId`: `string`（`read`/`schedule_watch`/`cancel_watch` 必填, GUID）
     - `candidateName`: `string`（`schedule_watch` 可选，便于汇报）
     - `jobTitle`: `string`（`schedule_watch` 可选）
     - `interviewEndTime`: `string`（`schedule_watch` 必填，`Asia/Shanghai` 裸格式 `YYYY-MM-DDTHH:mm:ss`）
     - `includeEvaluationFiles`: `boolean`（默认 `true`，仅提取脱敏文本摘要，绝不返回免登录 URL）
   - Output：`{ ok: boolean, action: string, summary: json | null, watch: json | null, watches: json | null, nextStepPrompt: string | null }`

### 5.3 销售提成专员与外部钉钉会话强制隔离

1. **销售提成专员隔离（`packages/dsh-plugin-recruiting/src/host/services/commission-isolation.ts` L29-L65）**：
   - 将上述 4 个新增工具精确追加至 `ALL_RECRUITING_TOOL_NAMES`（数组长度由 **35 更新为 39**）：
     ```ts
     'recruit_beisen_web_status',
     'recruit_beisen_web_search_screener',
     'recruit_beisen_web_screen_candidate',
     'recruit_beisen_interview_summary'
     ```
   - `ensureCommissionBot` / `enforceCommissionToolIsolation` 自动把全部 39 个 `recruit_*` 工具写入 `@commission`/`@xs` 的 `bot.tools.deny`，通过 `@kadaliao/dsh-bots` 原生 `actx.tools.restrict({ deny })` 强制不可见、不可调用。
   - 检查 `presets/commission-bot.json` 确认无北森提及或权限泄露（保持纯薪酬域边界）。
2. **`[DINGTALK_HM_SESSION]` 代码级硬拦截（`packages/dsh-plugin-recruiting/src/host/dsh-plugin.ts` L325-L382、L5990、L6154）**：
   - 扩展 `evaluateDingTalkHmToolGuard(toolName, isDingTalkHmSession, args?)`（同时在 `ctx.tools.guard` 与 `tools/pre-execute` 双钩子生效）：
     - 保留现有 `DINGTALK_HM_FORBIDDEN_ZHIYU_TOOLS`（`recruit_zhiyu_reviewers`、`recruit_zhiyu_push`）；
     - 新增 `DINGTALK_HM_FORBIDDEN_BEISEN_TOOLS`：
       - 无条件禁止全部个人北森私有工具：`recruit_beisen_web_status`、`recruit_beisen_web_search_screener`、`recruit_beisen_web_screen_candidate`；
       - 禁止 `recruit_beisen_call` 的任何写调用（`args?.executeWrite === true` 或查询注册表 `entry.write === true`）；
       - 禁止 `recruit_beisen_interview_summary` 的巡检写操作（`args?.action === 'schedule_watch' || args?.action === 'cancel_watch'`）；
     - 拦截后统一返回错误码 `DINGTALK_HM_BEISEN_FORBIDDEN` 与中文提示「安全隔离红线：外部钉钉用人部门会话（[DINGTALK_HM_SESSION]）禁止执行北森个人登录态或写操作；请由 HR 在知遇桌面端内部对话中触发」。

### 5.4 Preset 与技能手册同步修订清单

- **`presets/bots-team.json`**：
  - `@zp` 人设第 5 条：移除「Offer 草稿可自动完成 / 正式 SendOffer 确认发送」，更新为「后半程北森推动由 `@beisen` 双引擎承接：业务筛选经个人北森通道发起并回读、固定时段面试邀约经 HITL-2 确认后发送并自动回读评价；Offer 仅做只读进度查询，严禁通过 OpenAPI 建/改/发 Offer；知遇筛选通过暂不自动导入北森」。
  - `@beisen` 人设：更新唯一工具通道为 7 个北森原生工具（3 个 OpenAPI + 4 个新增工具），写清双引擎路由、业务筛选 Tier 2 受控提交（带透明代办附言 + 重名暂停）、固定时段约面 HITL-2 强制确认卡片、面试评价回读与通过后收尾追问、以及官方 OpenAPI Offer 写/发硬封禁。
- **`presets/skills/beisen-flow-manual/SKILL.md`**：
  - 将 Offer 章节修订为「仅只读查询（`GetOfferIdsByApplyIds` / `GetOfferInfos`），建/改/发 Offer 已代码级硬封禁，请引导 HR 在北森网页端手工操作或等待 Phase 2」；
  - 新增「个人登录态业务筛选双引擎操作规范」（含 8 个接口链路、筛选官消歧、附言文案、防重账本与过期 0 重试秒停引导）；
  - 新增「固定时段约面 HITL-2 确认卡片模板」与「面试结果/评价回读 + 2 小时轻量巡检规范」。
- **下发机制**：维护者或启动脚本通过 `node scripts/setup-recruiting-bots.mjs` 幂等更新本地 `@zp` 与 `@beisen` 的人设与 `beisen-flow-manual` 技能（无损保留用户模型与连接配置）。

---

## 6. 桌面端 UI 复用设计与本机 HTTP / SSE API 契约（P0-2）

### 6.1 桌面端 UI 复用架构（100% 沿用既有视觉语言）

1. **Bots 底部导航网格与独立左侧栏（`bots-panel-bridge.ts` & `dsh-client-plugin.tsx`）**：
   - `EmbeddedRecruitingView` 联合类型扩展追加 `'beisen'`；
   - `SUITE_TILE_SPECS`（`bots-panel-bridge.ts` L74-L119）新增第 7 个磁贴：
     ```ts
     {
       view: 'beisen',
       label: '北森',
       title: '北森 · 北森个人登录常驻浏览器与单向登录态同步',
       order: 9,
       badgeText: '森',
       badgeFontSize: 10.5
     }
     ```
   - 独立左栏降级态（`dsh-client-plugin.tsx`）同步注册 `RECRUITING_CHANNEL_BEISEN_PANEL_ID = 'recruiting-channel-beisen'`（`order: 84.5` 或 `85`，审阅台顺延至 `86`），复用 `SidebarPlatformBadgeIcon`（微标「森」）；
   - 状态灯复用 `resolvePlatformDotTone` 同款 7×7px 圆点视觉语义：
     - 🟢 绿灯（`online`）：`personalWeb.state === 'online' && personalWeb.verified === true`（严禁仅凭磁盘快照亮绿灯）；
     - 🔵 蓝灯（`running`）：`personalWeb.busy === true`（私有协议执行或同步中）；
     - 🔴 红灯（`offline`）：`logged_out` / `expired` / `quark_drift` / 未核验。
2. **北森独立浏览器面板（`src/client/components/BeisenBrowserTab.tsx`）**：
   - 完全复刻 `ChannelBrowserTab.tsx` 的顶部信息条、`<webview>` 租约管理（`browserBridge.acquire('persist:dsh-recruit-beisen')`）、`attachChannelWebviewAutoSync` 防抖自动同步（调用 `apiClient.syncBeisenWebSession(snapshot)`）、会话失效自动跳转 `https://cloud.italent.cn/`、以及协议执行中人机互斥锁遮罩（`pointer-events: none` + `inert`）；
   - 顶部轻量按钮提供「**同步并校验登录态**」与「**重新登录北森**」，不渲染任何与四平台寻聘相关的开聊额度/职位同步按钮。
3. **`@beisen` 专员顶栏状态胶囊与原生「连接」Tab（`BeisenConnectionsPanel.tsx` + `bots-panel-bridge.ts`）**：
   - 在 `bots-panel-bridge.ts` 新增 `isBeisenBotDetail(detail)`（识别 `.dshb-mono === '@beisen'` 或标题含「北森流程专员」），复刻 `syncCommissionBotUi`（L991-L1108）注入模式：
     - **顶栏双状态点胶囊**：挂载于 `header nav[role="tablist"]` 右侧，并排显示 `● 北森 OpenAPI` + `● 北森个人登录`（红/绿/琥珀三色，点击直达「连接」Tab）；
     - **原生「连接」Tab 管理卡片**：挂载于 `[data-dsh-bots-connections]` 顶部，复用 `CommissionConnectionsPanel.tsx` 卡片样式（`borderRadius: 12`, `var(--dshb-card)`、`StatusPill`）分两张卡展示：
       - 卡 1「**北森官方 OpenAPI**」：连接状态徽标、主机 `https://openapi.italent.cn`、注册表状态、以及绿色盾牌徽标「Offer 写入已代码级硬封禁（仅只读追踪）」；
       - 卡 2「**北森个人登录态（业务筛选私有通道）**」：在线/过期状态徽标、已验明操作人显示名（最小身份，无 Cookie）、最近同步/验明时间、按钮「**前往北森登录/重登**」（触发 `setActiveView('beisen')` 一键切至北森 Webview 分区）与「**立即校验会话**」（调用 `POST /api/recruiting/beisen/web/verify`）。

### 6.2 本机 HTTP & SSE API 契约

在 `packages/dsh-plugin-recruiting/src/host/http-api.ts` 扩展 3 个路由 + 1 个 SSE 事件（全部仅监听本机回环并继承既有鉴权/错误处理）：

| 方法与路径 | 请求体 | 响应体关键字段（向后兼容） |
| :--- | :--- | :--- |
| `GET /api/recruiting/beisen/status` | 无（可选 `?verify=1` 触发实时探活） | 保留既有顶层字段 `configured`, `envFilePath`, `baseUrl`, `endpointCount`, `workflows`, `hitlProtectedActions`, `tenantHints`；新增：<br>- `registryReady: boolean`<br>- `hardBlockedActions: string[]`<br>- `personalWeb: { state: 'online' \| 'expired' \| 'logged_out' \| 'quark_drift', verified: boolean, busy: boolean, tenantId: number \| null, operatorUserId: number \| null, operatorName: string \| null, cookieCount: number, lastSyncedAt: string \| null, lastVerifiedAt: string \| null, errorCode: string \| null, remediation: string \| null }` |
| `POST /api/recruiting/beisen/web/sync` | `{ snapshot: BrowserSessionSnapshot, beisenIdentity?: DesktopBrowserBeisenIdentity, verifyLive?: boolean }` | `{ ok: boolean, synced: boolean, cookieCount: number, personalWeb: BeisenPersonalWebStatus }`（严格校验域名白名单 `italent.cn`、原子落盘 `0600`、触发实时探活并广播 SSE `beisen_status`） |
| `POST /api/recruiting/beisen/web/verify` | `{}` | `{ ok: boolean, personalWeb: BeisenPersonalWebStatus }`（从本机 `0600` 快照加载会话并执行实时 `/quark/s/k` + `/quark/s/tp` 验证，刷新内存状态并广播 SSE `beisen_status`） |
| **SSE `/api/recruiting/events`** | `event: beisen_status` | `data: { personalWeb: BeisenPersonalWebStatus, openApiConfigured: boolean, updatedAt: string }`（供 `bots-panel-bridge.ts` 实时更新「北森」导航状态灯与 `@beisen` 顶栏双态胶囊） |

---

## 7. 面试结果/评价回读与轻量定时巡检设计（P0-5 & P1）

### 7.1 面试结果与评价聚合回读链路（`beisen-interview-readback.ts`）

`BeisenInterviewReadbackService` 依托官方 OpenAPI 引擎（`BeisenWorkflowService`），对外通过 `recruit_beisen_interview_summary({ action: 'read', applyId })` 提供确定性聚合：

1. **步骤 1 · 拉取面试安排与签到状态**：调用 `GetInterviewsByApplyId({ applyId })`，按面试轮次/开始时间排序，提取每场面试的 `interviewId`、`interviewArrangementId`、`interviewScheduleId`、`round`、`startTime`、`endTime`、`interviewWay`、`status`、`applicantReplyStatus`（候选人接受/拒绝/待答复）、`signStatus`（已签到/未签到）及 `interviewers[]`。
2. **步骤 2 · 拉取评价结论与文字评语**：对每场已结束或已进行的 `interviewId` 调用 `GetEvaluationsByInterviewId({ interviewId })`，提取 `interviewerName`、`result`（归一化为 `'pass' | 'reject' | 'pending' | 'unknown'`）、`score`、`commentSummary`、`submittedAt` 及 `hasAttachmentFile`。
3. **步骤 3 · 评价附件摘要与强脱敏**：若评价记录含评语附件且 `includeEvaluationFiles !== false`，调用 `GetInterviewEvaluationFile({ ... })` 获取附件元数据/可读摘要字段，**强制运行脱敏器剥离一切预签名临时下载 URL（`https://...Signature=...` / `X-Amz-...` / `Expires=...` / `token=...`）与个人身份证/手机号/银行卡字段**，仅保留结构化结论文本与文件名。
4. **步骤 4 · 业务收尾决策提示（`nextStepPrompt`）**：
   - 当最新一轮面试所有面试官结论均为 `'pass'`：`「该候选人本轮面试已通过，是否需要安排下一轮面试，或进入线下谈薪与后续北森网页 Offer 流程？」`（绝不自动触发 Offer 写动作）；
   - 当存在未提交评价面试官：`「目前仍有 {N} 位面试官（{names}）未提交评价，建议提醒补填后再推进。」`；
   - 当候选人未接受或未签到：`「候选人当前状态为{status}，请确认是否需改期或跟进。」`

### 7.2 轻量定时巡检机制（默认面试结束 +2 小时）

- **持久化文件**：`~/.local/share/zhiyu-workbench/.workbench/beisen-interview-watches.json`（权限 `0600`，原子写入），每条记录 Schema：
  ```ts
  export interface BeisenInterviewWatchRecord {
    readonly watchId: string
    readonly applyId: string
    readonly candidateName: string | null
    readonly jobTitle: string | null
    readonly interviewEndTime: string     // Asia/Shanghai YYYY-MM-DDTHH:mm:ss
    readonly firstCheckAt: string         // interviewEndTime + 2 小时
    readonly secondCheckAt: string        // 同日 17:30 (Asia/Shanghai)，若 firstCheckAt >= 17:30 则置 null
    readonly checkCount: number           // 最多 2 次，严禁高频轮询
    readonly state: 'pending' | 'completed' | 'expired' | 'canceled'
    readonly lastSummaryDigest: string | null
    readonly updatedAt: string
  }
  ```
- **触发调度器**：宿主插件启动后注册低开销 `setInterval`（每 5 分钟检查一次本机内存到期列表，不访问外部网络；仅当 `now >= nextCheckAt` 且 `checkCount < 2` 时调用 1 次 `BeisenInterviewReadbackService.readSummary(applyId)`），拿到全部面试官已提交评价结论后标记 `state = 'completed'` 并通过 SSE / 本地通知事件推送给 HR；若两次检查均未出结果则自动收敛为 `expired` 停止轮询，彻底避免限流与后台噪音。

---

## 8. 安全护栏与 Golden Eval 评测集（E-BS-01 ~ E-BS-10）

### 8.1 安全合规检查矩阵

| 护栏维度 | 代码级落点 | 失败模式（Fail-Closed） |
| :--- | :--- | :--- |
| Offer 写入硬封禁 | `beisen-service.ts` `isHardBlockedBeisenAction` + `callAction` 第 0 步 | 0 网络请求，返回 `BEISEN_OFFER_WRITE_HARD_BLOCKED` |
| 单向只读 Cookie 桥接 | `browser-guests.ts` + `beisen-web-session-bridge.ts` | 无 `cookies.set` 符号；非 `italent.cn` 域抛错拒绝；`0700`/`0600` 权限校验 |
| Quark 签名防篡改与防漂移 | `beisen-web-quark.ts` + `beisen-web-protocol-service.ts` | 仅驻留 RAM；`hookOverride` / `rule` 变更 / `uid` 不一致立即抛 `BEISEN_WEB_QUARK_DRIFT` |
| 业务筛选防推阶段与防重 | `beisen-web-protocol-service.ts` | `IsAutoNextPhase===true` 秒停；`FilteResumeAndNextStateOperate` 路由不在白名单；`O_EXCL` 账本拦截重复发起 |
| 跨域与外部会话隔离 | `commission-isolation.ts` + `dsh-plugin.ts` | 提成专员 `tools.deny` 含 39 个工具；`[DINGTALK_HM_SESSION]` 返回 `DINGTALK_HM_BEISEN_FORBIDDEN` |
| 零敏感信息泄露 | `redactSecrets` + `scripts/security-audit.sh` | 剥离 Cookie/`quark_s`/`BEISEN_APP_SECRET`/Bearer/临时签名 URL；审计 0 findings |

### 8.2 离线确定性 Golden Eval 用例集（`E-BS-01` ~ `E-BS-10`）

新增 `packages/dsh-plugin-recruiting/eval/beisen-eval-suite.ts`（全部使用合成 GUID、合成租户号 `999001`、合成加密策略与 Mock `fetchImpl`，**100% 离线零外部网络请求**），逐条映射 PRD AC-01 ~ AC-10：

| Eval ID | 对应 AC | 测试场景与 Mock 输入 | 确定性断言指标 |
| :--- | :---: | :--- | :--- |
| **E-BS-01** | AC-01 | 北森分区描述符校验 + 模拟 `beisen-web-session-bridge` 过滤混合域名 Cookie（含 `cloud.italent.cn`、`.italent.cn`、`evil.example.com`、过期与控制字符 Cookie）并落盘 | 仅保留有效 `italent.cn` Cookie；快照文件模式 `0600`、目录 `0700`；源码静态检查确认零 `cookies.set` 调用 |
| **E-BS-02** | AC-02 | 先写入磁盘快照但不做在线验证，再通过 Mock `/quark/s/k` + `/quark/s/tp` 成功验明 | 磁盘态 `verified=false` 时状态灯映射为 `'offline'`（红）；在线验明通过后 `verified=true` 且状态灯切换 `'online'`（绿）并携带 `operatorUserId` |
| **E-BS-03** | AC-03 | Mock 私有协议返回 HTTP `401` / `403` / 登录页 HTML | 触发 `BEISEN_WEB_AUTH_EXPIRED`，`fetch` 调用计数严格 `=== 1`（0 重试秒停），状态自动回退 `'expired'` 并给出重登指引 |
| **E-BS-04** | AC-04 | 合成 AES-256-CBC（含标准密文与 `Salted__` 头两分支）`/quark/s/k` + `/quark/s/tp` 响应、`canonicalize` 边界（重复参数、特殊引号、`>524288B` body）、以及 `hookOverride: true` / `IsAutoNextPhase: true` | 解密与 `quark_s` 输出 100% 匹配基准向量；`hookOverride: true` 抛 `BEISEN_WEB_QUARK_DRIFT`；`IsAutoNextPhase: true` 抛 `BEISEN_WEB_AUTO_NEXT_PHASE_BLOCKED` 且提交请求数为 0 |
| **E-BS-05** | AC-05 | 场景 A：`GetUsersByKeywordWithoutAuth` 返回 2 名同名筛选官；场景 B：对同一 `(999001, applyId, screenerId)` 连续两次调用 `submit`；场景 C：首次 `submit` 模拟网络超时 | A 返回 `ambiguous: true` + `BEISEN_WEB_AMBIGUOUS_SCREENER` 且不发起提交；B 第二次被 `O_EXCL` 账本拦截返回 `BEISEN_WEB_DUPLICATE_BLOCKED`（提交网络请求仅 1 次）；C 账本保留 `outcome_unknown` 且 0 重试 |
| **E-BS-06** | AC-06 | 分别以 `executeWrite: false` 和 `executeWrite: true, confirmedByUser: true` 调用 `CreateOfferInfo`、`UpdateOfferInfo`、`SendOffer`；同时调用只读 `GetOfferInfos` | 全部 Offer 写动作 100% 返回 `ok: false, mode: 'hard_blocked', blockedCode: 'BEISEN_OFFER_WRITE_HARD_BLOCKED'` 且 `fetch` 调用数 `=== 0`；`GetOfferInfos` 正常返回 `ok: true` |
| **E-BS-07** | AC-07 | 1. 调用 `Calendar/GetByOwnerAndTime` 传入 `>=30` 天窗口或带 `Z` 的 UTC 时间；2. 调用 `ArrangeSingleInterview` 带 `applicantNoticeSetting: [1]`（分别测试无/有 `confirmedByUser: true`） | 非法日历窗口/UTC 时区直接拦截（0 网络请求）；未确认约面返回 `mode: 'hitl_blocked', blockedCode: 'BEISEN_HITL_NOTICE_CONFIRMATION_REQUIRED'`；确认后成功提交并返回 `interviewId` + 回读状态 |
| **E-BS-08** | AC-08 | Mock `GetInterviewsByApplyId` + `GetEvaluationsByInterviewId`（全通过）+ `GetInterviewEvaluationFile`（含预签名 URL 与敏感字段）；并测试 `schedule_watch` 创建 +2h 巡检 | 汇总输出含候选人接受/签到状态与评语要点、`nextStepPrompt` 引导 HR 决定下一轮或线下谈薪/Offer、**严禁包含任何临时签名 URL**；巡检记录落盘 `0600` 且最大检查次数上限为 2 |
| **E-BS-09** | AC-09 | 验证 `ALL_RECRUITING_TOOL_NAMES` 长度与成员；验证 `[DINGTALK_HM_SESSION]` 调用全部新增 `recruit_beisen_web_*` 与写模式 `recruit_beisen_call`；验证错误日志脱敏（注入伪 Cookie/`quark_s`/AppSecret） | `ALL_RECRUITING_TOOL_NAMES.length === 39` 且包含全部 4 个新工具；外部钉钉会话 100% 返回 `DINGTALK_HM_BEISEN_FORBIDDEN`；报错输出中 0 敏感值残留 |
| **E-BS-10** | AC-10 | 静态校验 `presets/bots-team.json`、`presets/skills/beisen-flow-manual/SKILL.md` 与工具清单，并执行 `bash scripts/security-audit.sh` | 无「OpenAPI 可建/发 Offer」旧文案、无知遇自动导入北森触发器（Item #127 隔离完整）、`security-audit.sh` 退出码 0（0 findings） |

---

## 9. 里程碑并行拆分计划（M1 / M2 / M3）与外部依赖

### 9.1 零冲突并行拆包计划

```mermaid
flowchart LR
    PRE["M0 · 共享类型契约 (0.5h)\nshared/{types,channels,schemas}.ts"]
    M1["M1 · 后端双引擎与安全护栏\nQuark + 6筛选接口 + Offer硬封禁\n+ 4新工具 + 39工具隔离 + 评价回读"]
    M2["M2 · 桌面补丁与 UI 复用\nElectron Patch + BeisenBrowserTab\n+ 导航状态灯 + @beisen 连接卡"]
    M3["M3 · 集成联调、Eval 与交付\nE-BS-01~10 + Presets 同步\n+ security-audit + 本地挂载验证"]

    PRE --> M1
    PRE --> M2
    M1 --> M3
    M2 --> M3
```

| 里程碑 | 核心交付物 | 文件所有权（严格互斥） | 验收命令 |
| :--- | :--- | :--- | :--- |
| **M0（前置契约）** | 共享类型与 Zod Schema 定稿，确保 M1/M2 并行编译不打架 | `packages/dsh-plugin-recruiting/src/shared/{types,channels,schemas}.ts` | `npm --prefix packages/dsh-plugin-recruiting run typecheck` |
| **M1（后端双引擎与安全）** | `beisen-web-quark.ts`、`beisen-web-session-bridge.ts`、`beisen-web-protocol-service.ts`、`beisen-interview-readback.ts`、`bin/recruit-beisen-web.mjs`；改造 `beisen-service.ts`（Offer 硬封禁）、`commission-isolation.ts`（35→39）、`dsh-plugin.ts`（4 工具 + 钉钉拦截）、`http-api.ts`（3 路由 + SSE） | 仅 `src/host/**`、`bin/recruit-beisen-web.mjs`、`tests/beisen-*.test.ts` | `npx --prefix packages/dsh-plugin-recruiting vitest run tests/beisen-service.test.ts tests/beisen-web-protocol.test.ts tests/beisen-interview-readback.test.ts tests/sales-commission-workspace.test.ts` |
| **M2（桌面补丁与 UI 复用）** | 更新 `patches/dsh-desktop-recruiting-bridge.patch`；新增 `BeisenBrowserTab.tsx`、`BeisenConnectionsPanel.tsx`；改造 `client/types.ts`、`dsh-client-plugin.tsx`、`bots-panel-bridge.ts` | 仅 `patches/**`、`src/client/**`、`tests/bots-panel-bridge.test.ts` | `npm --prefix packages/dsh-plugin-recruiting run build && npx --prefix packages/dsh-plugin-recruiting vitest run tests/bots-panel-bridge.test.ts`；上游 `git apply --check` |
| **M3（联调、Eval 与 Preset）** | 新增 `eval/beisen-eval-suite.ts`（E-BS-01 ~ E-BS-10）；同步 `presets/bots-team.json` 与 `presets/skills/beisen-flow-manual/SKILL.md`；跑全量单测、Eval 与 `security-audit.sh`；验证 `setup-recruiting-bots.mjs --dry-run` | `presets/**`、`eval/beisen-eval-suite.ts`、`docs/03-*`（Stage 4） | 全量 `vitest run` + `node eval/run-eval.mjs` + `node scripts/setup-recruiting-bots.mjs --dry-run` + `bash scripts/security-audit.sh` |

### 9.2 回滚策略

- **插件层回滚**：所有新增北森个人通道服务与工具均为增量模块，若运行期北森前端大幅改版导致 `BEISEN_WEB_QUARK_DRIFT`，私有引擎自动 fail-closed 熔断，官方 OpenAPI 只读/约面/评价回读功能与四平台寻聘通道 100% 不受影响；回退单次提交即可完整恢复旧版插件。
- **桌面补丁回滚**：`patches/dsh-desktop-recruiting-bridge.patch` 仅增加 1 个分区正则项、1 个域名映射项与只读 `beisenIdentity` 可选字段；通过 `git apply --reverse` 可秒级回滚且不影响既有四平台持久化分区数据。

### 9.3 外部依赖清单

1. **上游 DSH Desktop 源码仓库**：用于应用更新后的 `patches/dsh-desktop-recruiting-bridge.patch` 并使用 `UPSTREAM_REF.json` 指定的 Node `v24.14.1` + `pnpm@11.28.5` 构建带 `persist:dsh-recruit-beisen` 白名单的新版 `DeepSeek Harness.app`。
2. **北森 OpenAPI 资产与凭据**：发版打包与本地运行需具备 `recruitment_workflows.json` / `recruitment_readonly.json` 资产及租户有效 `BEISEN_APP_KEY` / `BEISEN_APP_SECRET`（含日历、面试、评价、Offer 只读权限）。
3. **HR 个人北森登录验证**：Stage 4 端到端真机验收时，需由 HR 在新版 DSH Desktop 的「北森」分区完成 1 次真实登录并核验绿灯、只读筛选官搜索与面试评价回读（不触碰 Offer 写操作）。

### 9.4 待主人 Gate 2 审批要点

1. **类型解耦方案**：确认保持 `PlatformId` 仅含四平台、通过独立的 `BeisenBrowserChannelId` / `BEISEN_BROWSER_PARTITION` 接入北森分区（避免污染寻聘抓取与校准台链路）。
2. **最小工具面方案**：确认原生工具总数由 **35 增至 39**（保留并加固 3 个 OpenAPI 工具 + 新增 `recruit_beisen_web_status`、`recruit_beisen_web_search_screener`、`recruit_beisen_web_screen_candidate`、`recruit_beisen_interview_summary`），并同步加入销售提成专员 `tools.deny` 与 `[DINGTALK_HM_SESSION]` 硬拦截。
3. **只读页内身份探测**：确认在 Electron 主进程 `readSessionSnapshot` 中仅对 `persist:dsh-recruit-beisen`（且 URL 为 `https://cloud.italent.cn`）附加硬编码只读探测提取 `{ tenantId, operatorUserId, rule, hookOverride }`（绝不回传 `tablePatch`、绝不暴露任意脚本执行、绝不反向写 Cookie），以实现任意 HR 登录后自动绑定本人身份、无需手工填写数字 UID。
4. **并行拆包与 Golden Eval**：确认按 M0 → (M1 ∥ M2) → M3 拆包推进 Stage 3 编码，并以 E-BS-01 ~ E-BS-10 离线评测集 + 全量单测 + `security-audit.sh` 0 告警作为 Stage 4 验收基线。
