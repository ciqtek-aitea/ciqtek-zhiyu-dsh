# Tech Spec & Eval：知遇 DSH 手机端「校准台 + 知遇」全套闭环

- **项目仓库**：`ciqtek-zhiyu-dsh`（独立分支 `feat/mobile-calibration`，工作树 `/Users/zhupeng/orca/workspaces/ciqtek-zhiyu-dsh/mobile-calibration`）
- **版本**：v1.0（Stage 2 Tech Spec & Eval — Gate 2 待审批）
- **前置已定稿文档**：
  - PRD：`docs/01-mobile-calibration-prd.md`（v1.1，Gate 1 已批准）
  - UI/UX 正式定稿：`docs/01.5-mobile-calibration-ui-ux-spec.md` & `docs/prototype-mobile-calibration/index.html`（主笔 `bot:UI设计师-Gemini`，主人已拍板）
- **关联追踪项**：Item #116
- **制定日期**：2026-12-09

---

## 1. 系统架构与数据流拓扑

### 1.1 端到端架构图（双工作台 + 四层零越权隔离）

```mermaid
flowchart LR
  subgraph Mobile["知遇 DSH 手机 App (Flutter 3.50 / iOS 16+ & Android API 26+)"]
    M1["底栏 5 Tab: 聊天 · 待处理 · 【校准台】 · 看板 · 更多"]
    M2["顶栏双段切换: 校准台[N] ｜ 知遇"]
    M3["校准台原生页<br/>名单 / 详情+在线简历 / 无外泄 PDF 阅读器 / 校准条 / 推知遇抽屉"]
    M4["内嵌知遇工作台<br/>受控 WebView (域名白名单 · 24x7 独立于电脑在线)"]
    M5["原生 PDF 渲染通道<br/>iOS PDFKit / Android PdfRenderer"]
    M6["沙盒缓存管理器<br/>ETag/304 · 30MB上限 · 退后台5min/401/退登清零"]
  end

  subgraph Public["知遇公网侧 (zhiyu.ciqtek.com)"]
    NGX["Nginx TLS 1.3<br/>proxy_buffering off · 零落盘"]
    GW["services/relay-gateway<br/>gateway.mjs + oneid.mjs<br/>OneID 在职态校验 + 限流 + 帧转发"]
    ZYH5["知遇移动 H5<br/>https://zhiyu.ciqtek.com/m/"]
  end

  subgraph Desktop["HR 电脑本地 (macOS arm64 · 零改 @kadaliao/dsh-bots)"]
    AG["relay-agent (agent.mjs)<br/>校验 dev-* Token + 路径路由 + WSS 背压"]
    BOTS["@kadaliao/dsh-bots :7878<br/>既有聊天/看板/配对 (零改动)"]
    BR["RecruitingMobileBridge<br/>仅绑 127.0.0.1 随机端口 + 0600 256-bit 内部 Token<br/>严格 8 路由白名单 + 审计日志"]
    PLUG["dsh-plugin-recruiting<br/>TalentPoolStore / CaptureBatchStore / ZhiyuClient<br/>(主 webServer 维持 100% owner-only)"]
  end

  M1 --> M2
  M2 -->|左段: 推知遇前| M3
  M2 -->|右段: 推知遇后 24x7| M4
  M3 --> M5
  M3 --> M6
  M4 -->|HTTPS 白名单直连| ZYH5
  M3 -->|HTTPS + Bearer dev-* + X-OneID-Access| NGX --> GW
  GW -->|WSS 反向复用| AG
  AG -->|/__dsh_bots/* 原有路由| BOTS
  AG -->|/__dsh_bots/recruiting/* 验签后换内部 Token| BR --> PLUG
  PLUG -->|策略 2 核验后推知遇| ZYH5
```

### 1.2 核心技术选型与关键权衡（ADR）

| 决策点 | 选型方案 | 放弃方案与取舍原因 |
| :--- | :--- | :--- |
| **ADR-1：桌面招聘移动入口隔离方式** | 在 `dsh-plugin-recruiting` 新增独立 `RecruitingMobileBridge`（仅绑 `127.0.0.1:0`，每次启动生成 256-bit internal token 写入 `0600 .workbench/recruiting-mobile.json`），仅挂载严格 8 路由白名单 | **放弃放宽主 `ctx.webServer` 的 `owner` 门禁**（否则暴露 Cookie 同步、CLI 更新、提成与配对管理）；**放弃魔改 `@kadaliao/dsh-bots`**（坚守零侵入上游原则） |
| **ADR-2：移动端内置 PDF 渲染器** | **零第三方 C++ 依赖的原生 OS 渲染桥接**（自定义 Flutter `MethodChannel('dsh_bots/pdf_renderer')`：iOS 16+ 调系统 `PDFKit`/`CGPDFDocument`，Android API 26+ 调系统 `android.graphics.pdf.PdfRenderer`，Flutter 侧 `InteractiveViewer` + 懒加载页列表渲染 + 45° 斜向轻水印） | **放弃 `pdfrx`/`pdfx`**（内嵌 15–20MB PDFium C++ 二进制，且本项目 iOS 为 **Swift Package Manager 无 Podfile 架构**，第三方 C++ 插件极易引发 SPM/NDK/CMake 打包失败）；**放弃系统 QuickLook/Intent**（自带分享/保存菜单，违背 PII 防外泄红线） |
| **ADR-3：内嵌「知遇」工作台方式** | 引入 Flutter 官方 **`webview_flutter`**（原生支持 iOS 16+ SPM 与 Android API 26+），在「知遇」段直接承载知遇官方移动 H5 `https://zhiyu.ciqtek.com/m/`（已内置 `pdfjs-dist` 与完整批次筛选/意见流），严格白名单域名控制 | **放弃在 Flutter 重写知遇前端**（重复造轮子且与知遇快速迭代脱节；同时原生内嵌官方 H5 天然 **独立于 HR 电脑在线状态，24×7 可用**） |
| **ADR-4：公网网关双重鉴权与开源兼容** | `gateway.mjs` 仅当 `oneidBff` 已启用且路径命中 `/h/:hostId/__dsh_bots/recruiting/*` 时，强制校验请求头 `X-OneID-Access`（查 SQLite `mobile_sessions` 且 `status === 'active'`）并下传经网关清洗后的 `x-ciqtek-oneid-sub` 供本地审计；开源自托管无 OneID 时自动退化为仅校验配对设备 `dev-*` Token | 保证公司生产环境员工离职后 **网关层秒级熔断**，同时 100% 保持开源仓零硬编码与向后兼容 |
| **ADR-5：大 PDF 流式传输与背压保护** | 桌面 `/attachment` 改 `fs.createReadStream` + `ETag: "sha256-..."` / `If-None-Match` (`304`) + `30MB` 硬上限；`agent.mjs` 增加 `ws.bufferedAmount`（高水位 `4MB` `upRes.pause()` / 低水位 `1MB` `upRes.resume()`）+ `32MB` 响应硬熔断 | 彻底消除 `fs.readFile` 整文件进内存与 4G 弱网下中继内存膨胀风险；二次打开同一原件命中 `304` 秒开 |

---

## 2. 四层模块接口契约与详细设计

### 2.1 桌面端 `packages/dsh-plugin-recruiting`

#### A. 附件流式与 ETag 改造（`src/host/http-api.ts` 抽出共用辅助）
- 抽出 `streamVerifiedAttachment(res, req, resolvedAttachment)` 供桌面主 `http-api.ts` 与 `RecruitingMobileBridge` 复用：
  - 硬校验 `stat.size >= 1 && stat.size <= 30 * 1024 * 1024`（超限返回 `413 ATTACHMENT_TOO_LARGE`）；
  - 计算/复用 `ETag: "sha256-${sha256}"`：若 `req.headers['if-none-match']` 命中，立即返回 **`304 Not Modified`**（零字节传输）；
  - 响应头固定包含：`Content-Type`（已魔数嗅探）、`Content-Length`、`Content-Disposition: inline; filename="..."`、`ETag`、`X-Attachment-SHA256`、`Cache-Control: private, no-store`、`X-Content-Type-Options: nosniff`；
  - 使用 `fs.createReadStream(resolved.filePath)` 管道输出，监听 `req.on('close')` 及时销毁流防止 FD 泄漏。

#### B. 新增 `src/host/services/recruiting-mobile-bridge.ts`
- **监听与凭证**：
  - `server.listen(0, '127.0.0.1')`，每次启动生成 `randomBytes(32).toString('hex')`；
  - 原子写入（`0600`）`<workbenchDir>/recruiting-mobile.json`：`{ "version": 1, "port": <port>, "token": "<hex>", "pid": <pid>, "updatedAt": "<iso>" }`；
  - 插件销毁或进程退出时关闭 server 并安全删除自身 `pid` 匹配的 `.workbench/recruiting-mobile.json`。
- **鉴权中间件**：
  - 严格校验 `req.headers['x-recruiting-internal-token']`（`timingSafeEqual`）；失败返回 `401`；
  - 拒绝非 `127.0.0.1` / `::1` 来源。
- **严格 8 路由白名单（其余路径一律 `404`）**：

| Method | Bridge 路径（对应手机 `/__dsh_bots/recruiting/*`） | 能力说明 | 读写与审计 |
| :--- | :--- | :--- | :--- |
| `GET` | `/recruiting-mobile/health` | 探活与能力协商：`{ ok: true, bridgeVersion: 1, features: ['calibration', 'zhiyu_push', 'pdf_stream'] }` | 只读 |
| `GET` | `/recruiting-mobile/batches` | 返回精简批次分组与候选人卡片（不含大段 `rawResumeText`），支持 `?platform=&jobTitle=&sourceChannel=&hasOriginal=&calibration=&q=&limit=`，并附带 `unreviewedCount` 与 `jobs[]` 下拉选项 | 只读 |
| `GET` | `/recruiting-mobile/talent-pool` | 人才库分页/搜索列表 | 只读 |
| `GET` | `/recruiting-mobile/talent-pool/:uid` | 完整候选人详情：`ArchivedOriginalResume` 全结构化原文 + 历次 AI 评估/引文证据 + 附件元信息（含嗅探后扩展名/大小/SHA-256）+ 当前校准与推知遇状态（自动归一化猎聘 `lp_*`↔`user:*`） | 只读 |
| `GET` | `/recruiting-mobile/talent-pool/:uid/attachment` | 流式原件（PDF/图片）下载，支持 `ETag`/`304` 与 `30MB` 守卫 | 只读 |
| `PATCH` | `/recruiting-mobile/talent-pool/:uid/calibration` | 无轮次（`roundId == null` 主动沟通/账本直录）校准写回：`{ humanVerdict, calibrationNote }`，同步 `CaptureBatchStore` 与 SSE `batch_update` | 写 + 审计 |
| `PATCH` | `/recruiting-mobile/rounds/:roundId/candidates/:uid` | 有轮次（`roundId != null`）校准写回：`{ decision?, humanVerdict, calibrationNote }`，同步 `CaptureBatchStore` 与 SSE `batch_update` | 写 + 审计 |
| `GET` | `/recruiting-mobile/zhiyu/reviewers` | 检索知遇真实 OneID 面试官（透传 `ZHIYU_AUTH_REQUIRED` 明确错误码，绝不伪装空列表） | 只读 |
| `POST` | `/recruiting-mobile/zhiyu/push` | 推知遇执行：100% 复用策略 2 逻辑（SHA-256 原件核验、支持 `roundId=null` 自动落盘直推轮次、`confirmedByUser: true` 必填、固定 `requestId` 幂等、退出码 4 `unknown` 永久锁死、**推送成功绝不篡改人工校准状态**） | 写 + 审计 |

- **写操作审计日志**：追加至 `0600 <workbenchDir>/mobile-calibration-audit.jsonl`，仅记录 `{ ts, action, deviceId, actorSub, uid, roundId, resultCode, batchId }`，**严禁写入候选人姓名、简历正文、手机号、邮箱或任何 Token**。

---

### 2.2 本机代理与公网中继（`services/relay-gateway`）

#### A. 公网网关 `gateway.mjs` & `oneid.mjs`
1. `oneid.mjs` 暴露 `verifySessionAccessToken(rawToken)`：校验网关签发的移动短期 Access Token 签名、过期时间与 `mobile_sessions` 表未撤销状态，并核验用户 `status === 'active'`（返回 `{ ok: true, sub, name }` 或 `{ ok: false, reason }`）。
2. `gateway.mjs` 路由层（保持既有正则 `^/h/([^/]+)(/__dsh_bots(?:\/.*)?)$` 不扩张）：
   - 无论何种路径，始终先剥离客户端伪造的 `x-ciqtek-oneid-*`、`x-recruiting-internal-*` 头；
   - 当 `upstreamPath.startsWith('/__dsh_bots/recruiting/')`（或等于 `/__dsh_bots/recruiting`）：
     - 若 `oneidBff` 已启用：强制校验 `req.headers['x-oneid-access']`；缺失、过期、已退登或员工已停用 → **网关层直接返回 `401 { ok: false, code: 'ONEID_SESSION_REQUIRED', reason }`**，请求绝不触达 HR 电脑；校验通过后注入只信网关的 `x-ciqtek-oneid-sub`（剥离 `x-oneid-access` 不透传给本机）；
     - 响应流增加总字节上限守卫（`maxResponseBytes = 32 * 1024 * 1024`），防止异常响应撑爆中继内存。

#### B. 本机代理 `agent.mjs`
1. 收到 `req_start` 且 `msg.path` 匹配 `/^\/__dsh_bots\/recruiting(?:\/|\?|$)/` 时：
   - **第一步 · 校验手机 `dev-*` 设备 Token**：
     - 解析 `Authorization: Bearer <token>`；
     - 优先核验本地 `.workbench/dshbots-mobile-devices.json`（SHA-256 常量时间比对，命中即更新内存有效设备 ID）；若该文件不存在或未命中（例如手机通过上游 `dsh-bots` 原生配对），回退向本机 `http://127.0.0.1:7878/__dsh_bots/mobile/hello` 做短超时（`1500ms`）实时探活校验（带同一 `Authorization` 头，仅 `200` 放行，吊销秒级失效）；
     - 鉴权失败直接回 `res_start(401) + res_end`（`{ ok: false, code: 'DEVICE_UNAUTHORIZED' }`）。
   - **第二步 · 读取本机 Loopback Bridge 描述符**：
     - 读取 `<workbenchDir>/recruiting-mobile.json`（默认 `~/.local/share/zhiyu-workbench/.workbench/recruiting-mobile.json`，支持 `RECRUITING_MOBILE_BRIDGE_FILE` 覆盖用于单测）；
     - 文件缺失、端口无效或连接 `ECONNREFUSED` 时，立即返回 `501 { ok: false, code: 'RECRUITING_MOBILE_BRIDGE_UNAVAILABLE' }`（绝不崩溃或断掉 WSS 长连，不影响聊天与传感 Neo 保活！）。
   - **第三步 · 安全重写与背压转发**：
     - 路径重写 `/__dsh_bots/recruiting` → `/recruiting-mobile`，剥离 `authorization`、`x-oneid-access`、`cookie`，注入 `x-recruiting-internal-token` 与 `x-recruiting-device-id`；
     - 转发至 `http://127.0.0.1:<port>`；读取响应流时监控 `ws.bufferedAmount`（超过 `4MB` 调 `upRes.pause()`，每 `25ms` 检测到 `< 1MB` 后 `upRes.resume()`）并设 `32MB` 总字节硬上限。

---

### 2.3 Flutter 手机端（`apps/mobile`，1:1 遵循 Gemini 定稿规范）

#### A. 构建参数与向后兼容
- 新增 `--dart-define=ZHIYU_WEB_URL=https://zhiyu.ciqtek.com/m/`（默认空串；若未显式传入但传入了 `AUTH_BASE_URL`，允许推导出同源 `https://<host>/m/`；两者皆空时「知遇」段显示优雅未配置提示，保证开源单测与无配置构建 100% 通过）。
- 新增依赖（均支持 iOS 16+ SPM 与 Android API 26+）：
  - `webview_flutter: ^4.10.0`（内嵌「知遇」移动工作台，受控封装为 `ZhiyuWebHost` 便于单测注入 Mock）。

#### B. 扩展 API 客户端与双鉴权透传（`lib/core/api.dart` & `lib/core/recruiting_api.dart`）
- `BotsApi` 新增 `patch(String path, Map<String, Object?> body, {Duration? timeout})` 与可选 `extraHeaders` 支持；
- `RecruitingApi`（封装 8 个接口与强类型模型 `recruiting_models.dart`）：
  - 调用 `/__dsh_bots/recruiting/*` 时自动附加当前 `oneIdAuthProvider` 的网关 `accessToken` 到 `X-OneID-Access`；
  - 若网关返回 `401 ONEID_SESSION_REQUIRED`，自动触发一次 `oneIdAuthProvider.refreshIfNeeded()` 重试；若刷新仍失败（如离职停用），立刻清空本地 PDF 临时缓存并回退至 OneID 登录门禁页；
  - 若设备被吊销返回 `401 DEVICE_UNAUTHORIZED` 或 `403`，立刻清空本地 PDF 临时缓存并触发配对失效提示。

#### C. 导航壳与 24×7 离线韧性（`lib/ui/home.dart` & `lib/ui/recruiting_hub_tab.dart`）
- `HomeShell` 底栏扩为 5 Tab：`聊天(0) · 待处理(1) · 校准台(2) · 看板(3) · 更多(4)`（同步更新 `PushTarget` 路由索引映射，保持 0 回归）；
- **`RecruitingHubTab` 严禁包裹在 `ConnectedTab` 内**！
  - 顶部统一 54px 顶栏：左侧 iOS 分段控制器 **`校准台 [N] | 知遇`**；右侧在「校准台」段展示 `ComputerPill`（含连线状态点与电脑切换），在「知遇」段切换为 `24×7 直连` 绿标胶囊；
  - 内部 `IndexedStack` 保活「校准台」名单滚动位与「知遇」WebView 实例；
  - 切换当前电脑（`computersProvider.activeId` 变化）时，取消进行中的下载请求、重置筛选并加载新电脑校准台，**同时保留「知遇」段不受影响**。

#### D. 5 屏 + 2 浮层组件拆解（严格对齐 `01.5-mobile-calibration-ui-ux-spec.md`）
1. `lib/ui/recruiting_batches_view.dart`（屏 1 · 校准台段）：
   - 紧凑搜索栏 + 岗位下拉 + 单行横向直筛芯片（`待校准` / `仅看有原件` / `已认同` / `不合适` / 四渠道 / 三来源）；
   - 倒序可折叠抓取批次卡，3 行克制信息卡片（未评不显示假分数）；下拉刷新；
   - 完整覆盖 4 种异常态：电脑离线（主 CTA **「去『知遇』看已推简历（24×7 可用）」** + 重连）、旧版 DSH 501 升级引导、401/403 吊销拦截、筛选/列表空态。
2. `lib/ui/zhiyu_embed_view.dart`（屏 2 · 知遇段）：
   - 38px 轻容器栏（返回 / 刷新 / 回到首页 / 白名单安全锁提示）+ 受控 `WebViewWidget`；
   - 严格导航白名单：`zhiyu.ciqtek.com`、`oneid.ciqtek.com` 与钉钉 OAuth 登录必需域（`login.dingtalk.com`、`oapi.dingtalk.com`、`open.dingtalk.com`），其他域名或非 `https` 链接一律 `NavigationDecision.prevent` 并轻提示；
   - 监听 `zhiyuTargetBatchProvider`：当校准台推知遇成功后点「在知遇查看此批次」，自动切至「知遇」段并导航到 `<ZHIYU_WEB_URL>?batch=<batchId>`；
   - 挂钩 `OneIdAuthController.logout()`：本地退出与全局退出时同步调用 `clearZhiyuWebViewSession()`（清空 Cookie 与 LocalStorage）。
3. `lib/ui/candidate_resume_page.dart`（屏 3 · 候选人详情页）：
   - 独立路由页（自然隐藏底栏释放竖屏空间），返回后名单自动保持原滚动位；
   - 50px 顶栏（返回 + `N/M` + 上/下一位切人）；身份与来源条；**原件入口卡**（有原件展示格式/大小/SHA-256 缩略摘要；无原件 1 行克制说明）；**可折叠 AI 结论与引文依据卡**（点击 `[1]` `[2]` 滚动高亮简历对应段落）；**完整结构化在线简历分组卡**（纯文本/摘要平滑降级）；
   - 吸底极速操作栏：`认同` / `不合适`（AI 淘汰态自动切换为 `认同 AI` / `捞回`）+ `推知遇`（无原件灰锁轻提示；已推转为 `知遇批次 ↗` 直跳知遇段；未知态锁定 `待核实`）。
4. `lib/ui/resume_attachment_viewer_page.dart` + 原生通道（屏 4 · 内置无外泄原件预览页）：
   - iOS `ios/Runner/PdfRendererPlugin.swift`（`PDFKit` / `CGPDFDocument`）+ Android `android/app/src/main/kotlin/.../PdfRendererPlugin.kt`（`android.graphics.pdf.PdfRenderer`）实现 `open` / `renderPage` / `close`；
   - `lib/core/resume_cache_manager.dart`：沙盒私有目录 `getTemporaryDirectory()/recruiting_secure_cache/`，按 `sha256(actorSub|computerId|uid|fileSha256)` 存 `.bin` + `.etag`；监听 `AppLifecycleState`（切后台记录时间戳，超 5 分钟返回或切后台清理；401/403 或退登立即 `purgeAll()`），`paused/inactive` 时盖上隐私遮罩层防止系统任务切换器截留简历画面；
   - 深色沉浸阅读器：顶栏仅保留关闭 + 页码 + `- / 100% / +` 缩放（**零分享/保存/外开按钮**）；流式加载进度条 + 取消 + 弱网重试；45° 斜向低干扰轻水印（`${userName} · YYYY-MM-DD`）；图片原件复用手势缩放 + 水印；Word 原件提示不支持原生排版并提供一键返回「在线简历」。
5. `lib/ui/calibration_reason_sheet.dart`（浮层 1 · 一句话理由抽屉）：
   - `22px` 圆角 BottomSheet，不合适/捞回各自预设快捷理由芯片 + 一句话自定义输入，按 `(uid, action)` 保留未提交草稿，提交防连点、失败不丢草稿，同时路由 `roundId != null` 与 `roundId == null` 写回接口。
6. `lib/ui/zhiyu_push_sheet.dart`（浮层 2 · 推知遇人工预览与面试官检索抽屉）：
   - `22px` 圆角 BottomSheet：SHA-256 原件核验卡 + `ZHIYU_AUTH_REQUIRED` 电脑未授权引导卡 + 可编辑批次标题与推荐理由 + 实时 OneID 面试官检索多选（展示姓名/部门/职位/工号区分同名）；
   - **策略 2 强校验 & 与校准状态严格解耦**：每次打开生成新固定 `requestId`（仅本次失败重试复用）；推送成功后展示独立批次 ID 回执与 **「在『知遇』查看此批次 →」** 快捷跳转按钮，绝不篡改候选人原有人工校准结论；退出码 4 未知态永久锁死防重发。

---

## 3. 安全护栏与隐私基线（红线清单）

| 安全域 | 强制实现机制 | 验证方式 |
| :--- | :--- | :--- |
| **桌面主服务零放宽** | `ctx.webServer` `/api/recruiting/*` 维持 100% `owner`-only；`@kadaliao/dsh-bots` 0 行改动 | 回归测试 + `git diff` 核查 |
| **桌面移动子服务白名单** | 仅绑 `127.0.0.1` + 每次启动随机 256-bit `0600` token + 严格 8 路由白名单；Cookie/CLI/提成/配对等接口物理不可达 | 越权路径遍历单测（全 404/401） |
| **双层实时吊销熔断** | 网关校验 OneID `mobile_sessions` 在职态（离职秒断）+ `agent.mjs` 校验本地配对设备 `dev-*`（删设备秒断） | Gateway + Agent 联调单测 |
| **简历 PII 防外泄** | 公网网关与 Nginx 零落盘/零缓存；App 私有沙盒缓存、禁分享/保存/外开、45° 员工轻水印、退后台遮罩与 5min/401/退登清零 | Flutter Widget + Cache 单测 + 真机核查 |
| **策略 2 推知遇底线** | 无 SHA-256 已核原件 422 零网络阻断；`confirmedByUser: true` 必填；独立 `requestId` 幂等；退出码 4 `unknown` 锁死；推知遇不篡改人工校准 | 桌面 + 移动端全链路单测 |
| **WebView 白名单隔离** | 仅放行知遇与国仪 OneID/钉钉登录域，拦截外链与文件下载；退登同步清 WebView Cookie & Storage | Flutter 白名单导航单测 |
| **零敏感信息入仓** | `ZHIYU_WEB_URL` / `AUTH_BASE_URL` 全部 `--dart-define` 注入；`scripts/security-audit.sh` 0 findings | 安全审计脚本必过 |

---

## 4. 验证与 Golden Eval 评测矩阵（Stage 4 必过门槛）

本项目不引入新的 LLM 提示词/模型调用（零新增模型费用），核心验证聚焦 **协议安全、流式大文件、策略 2 门禁、离线韧性与视觉 1:1 还原**：

| 用例 ID | 评测维度 | 核心断言与通过阈值 |
| :--- | :--- | :--- |
| **E-MC-01** | 桌面子服务白名单与 Token 隔离 | 错误/缺失内部 Token 返回 401；访问 `/channels/liepin/sync-snapshot`、`/cli/update`、`/commission/status`、`/mobile-relay/pair` 全部返回 404 |
| **E-MC-02** | 流式大附件 + ETag/304 + 30MB 上限 | 10MB 合成 PDF 流式下载后 SHA-256 100% 一致；带 `If-None-Match` 二次请求返回 304 空体；>30MB 文件返回 413 |
| **E-MC-03** | 网关 OneID + 本机设备双重熔断 | 停用/退登 OneID 会话在网关层即返 401（`agent.mjs` 收到 0 次请求）；吊销 `dev-*` 设备 Token 在 `agent.mjs` 返 401；旧版无 bridge 文件返 501 |
| **E-MC-04** | 双通道校准写回（有轮次 + 无轮次） | `roundId != null` 与主动沟通 `roundId == null` 均成功写回并反映在桌面批次/人才库；审计日志含 `actorSub/deviceId` 且不含姓名/简历正文 |
| **E-MC-05** | 策略 2 推知遇门禁与业务解耦 | 无原件返回 422 零网络；`ZHIYU_AUTH_REQUIRED` 精确透传；推送成功返回独立 `batchId` 且**不修改既有 `humanVerdict`**；退出码 4 锁死防重发 |
| **E-MC-06** | 手机端「知遇」24×7 离线韧性 | 模拟 `connectionProvider` 断连/电脑关机时，切至「知遇」段仍可正常渲染 WebView 并拦截非法外链；「校准台」段主 CTA 可一键切入「知遇」 |
| **E-MC-07** | 手机端无外泄 PDF 预览与缓存清零 | 预览页树中不存在任何 Share/Export 按钮；存在水印与缩放/翻页控件；Word 原件显示返回在线简历引导；模拟退后台 >5min / 401 / 退出登录时沙盒缓存文件数归 0 |
| **E-MC-08** | 既有全量回归 + 安全审计 + Visual QA | 桌面插件单测 + Golden Eval 全绿；`relay-gateway` 集成测试全绿；Flutter `analyze` 0 issues + 全量单测（含原有 122 条与新增）全绿；`scripts/security-audit.sh` 0 findings；`bot:UI设计师-Gemini` Stage 4 Visual QA 0 P0 缺陷 |

---

## 5. 里程碑拆分与并行研发计划（Gate 2 通过后自主推进）

预计总研发与验证节奏（可并行加速）：
- **Milestone 1（桌面插件 + 网关/代理后端闭环）**：
  - `packages/dsh-plugin-recruiting`：`http-api.ts` 流式/ETag 抽取 + `recruiting-mobile-bridge.ts` 8 路由白名单子服务 + 审计日志 + 生命周期集成 + 完整单测；
  - `services/relay-gateway`：`oneid.mjs` 会话校验接口 + `gateway.mjs` 双重鉴权与 32MB 响应守卫 + `agent.mjs` `dev-*` 验签、loopback 路由、501 降级与 WSS 背压 + 端到端集成测试。
- **Milestone 2（Flutter 手机端 5 屏 + 2 浮层 + 原生 PDF 通道 + 内嵌知遇 WebView）**：
  - `apps/mobile`：`api.dart` `patch` 扩展 + `recruiting_api.dart` / `recruiting_models.dart` + `resume_cache_manager.dart` + iOS `PdfRendererPlugin.swift` / Android `PdfRendererPlugin.kt` + `HomeShell` 5 Tab + `RecruitingHubTab`（校准台 | 知遇）+ 5 屏 + 2 浮层 + 中英文 `l10n` + 全量 Flutter 单测与 Widget 测试。
- **Milestone 3（三层验证 + Gemini 主笔 Visual QA + 真机打包验证）**：
  - 全量 `build`/`lint`/`test`/`eval`/`flutter analyze`/`flutter test`/`security-audit.sh`；
  - 构建 Android Release APK 与 iOS 校验，向 `bot:UI设计师-Gemini` 发起 Stage 4 Visual QA 走查并修复全部 P0 缺陷，输出 `docs/03-mobile-calibration-verification-report.md` 交付主人试玩。

---

## 6. 外部依赖与 Gate 2 确认前提

- **无新增外部密钥或数据库**：完全复用现有国仪 OneID BFF（`services/relay-gateway`）、知遇平台（`https://zhiyu.ciqtek.com/m/`）与本机 DSH 配对体系。
- **线上/发版范围确认（留到 Gate 3 再审批执行）**：
  - Stage 3–4 仅在独立工作树 `feat/mobile-calibration` 开发与本地/测试验证，**绝不改动线上知遇服务器 `dshbots-relay-gateway` 或传感 Neo**；
  - 待 Stage 4 验收通过进入 Gate 3 并获主人批准后，再同步部署公网网关（开启双重鉴权）、本机/传感 Neo 桌面端（保活 `relay-agent` 不掉线）与新版 iOS/Android 手机安装包。
