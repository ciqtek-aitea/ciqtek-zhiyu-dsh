# 移动端内置应用更新机制 · 需求规格文档（PRD v1.0）

- **项目仓库**：`ciqtek-zhiyu-dsh`（工作分支：`feat/mobile-app-update`）
- **关联事项**：Orca Item #121
- **面向用户界面标注**：包含轻量原生增量 UI（复用既有 `apps/mobile/lib/ui/theme.dart` 体系，仅在「更多」Tab 新增「版本与更新」行/红点及更新弹窗与下载进度条，不新增独立全屏页面；按既定约定跳过 Stage 1.5 UI 比稿）。

---

## 1. 背景与核心痛点

目前知遇 DSH 手机端（Android / iOS）每次发版均依赖人工发 APK 文件或临时搭建/销毁 iOS HTTPS OTA 链接，存在三类痛点：
1. **用户升级门槛高**：HR 无法感知是否有新版本，需要人工找链接、开 Safari 或在聊天记录里翻找安装包；
2. **安全与运维成本高**：每次发 iOS OTA 都要手工改 Nginx 配置并在装完后手工清理，容易遗留公网暴露风险；
3. **版本碎片化风险**：后端/网关升级接口或协议后，旧版 App 若无法及时提示或强制升级，易出现业务异常。

**目标**：为 Android 与 iOS 客户端补齐企业级、安全可控、零手工运维的「应用内版本检测 + 一键更新」闭环，同时保持开源社区构建（未配置 `AUTH_BASE_URL`）零侵入、零硬编码。

---

## 2. 目标用户与核心用户旅程

- **目标用户**：使用知遇 DSH 手机端（Android / iOS）的公司 HR 与管理者；负责发版的维护者。

### 旅程 A：启动静默检查 & 可选更新（日常版本迭代）
1. 用户打开 App（企业版完成 OneID 登录态恢复后），后台静默请求网关 `/app/version?platform=<ios|android>`（默认 6 小时节流一次，不阻塞首屏启动）；
2. 若 `latestBuild > currentBuild`：
   - 底部「更多」Tab 图标与「版本与更新」行显示红点/新版本徽标（如 `发现 v1.2.0`）；
   - 若该 `latestBuild` 尚未被用户点过「稍后再说」，在首页弹出轻量原生更新提示弹窗（展示版本号、安装包大小、更新说明）；
3. 用户点击「**立即更新**」：
   - **Android**：App 请求 5 分钟短时签名票据 → 应用内流式下载 APK（实时显示百分比与已下载 MB）→ 本地 **SHA-256 完整性校验** → 自动调起系统安装器覆盖升级（若首次未授「允许安装未知来源应用」，清晰引导跳转系统授权页，返回后继续安装）；
   - **iOS（短时签名 OTA 模式，当前默认）**：App 请求 5 分钟短时签名 OTA 票据 → 一键拉起系统 `itms-services://?action=download-manifest&url=...` 弹窗 → 用户点「安装」即在后台覆盖升级（保留原有已配对电脑与登录数据），并附带兜底「在 Safari 打开安装页」按钮；
   - **iOS（TestFlight 模式，服务端配置随时热切）**：App 直接拉起配置好的 TestFlight 链接进行一键升级，无需发新版 App。

### 旅程 B：手动检查更新
1. 用户进入底部「更多」Tab → 点击「**版本与更新**」（右侧展示当前版本如 `v1.1.0 (6)`）；
2. 跳过 6 小时节流，立即向网关查询最新版本：
   - 已是最新：轻提示「当前已是最新版本 v1.1.0 (6)」；
   - 有新版本：直接打开更新弹窗，可一键触发下载/安装。

### 旅程 C：最低版本强制升级（协议不兼容/安全修复）
1. 服务端将 `minSupportedBuild` 调高至高于当前 `currentBuild`；
2. 用户打开 App（或切回前台触发检查）后，弹出**不可关闭的强制升级弹窗**（无「稍后再说」按钮，屏蔽底层点击穿透），展示升级说明与「立即更新」主按钮；
3. 弹窗保留底部「退出 OneID 账号」安全逃生入口，避免极端异常下死锁；升级完成覆盖安装后恢复正常使用。

### 旅程 D：维护者一键发版
1. 维护者执行 `scripts/publish-mobile-release.sh`（支持只发 Android、只发 iOS 或双端齐发，可指定 `--min-build`、`--changelog`、`--ios-mode ota|testflight`）；
2. 脚本自动计算 SHA-256 与文件大小、上传安装包至网关隔离发布目录、原子替换 `version.json`，并自动做线上版本接口冒烟校验（**全程无需改动 Nginx 配置，也不留永久公网安装包 URL**）。

---

## 3. 功能范围（P0 / P1 / Out of Scope）

### P0（本次首版必做闭环）
1. **网关版本与短时票据服务（`services/relay-gateway`）**：
   - `GET /app/version?platform=android|ios`：启用 OneID 时强制校验有效在职 OneID 会话（离职/无效会话返回 `401`），读取发布目录 `version.json` 返回版本元信息；未配置发布目录或无对应平台版本时返回 `200 { ok: true, available: false }` 不报错；
   - `POST /app/update-ticket`：OneID 鉴权后签发 **5 分钟有效、HMAC-SHA256 签名、绑定平台与版本号** 的短时下载票据；
   - `GET /app/download/:ticket/:filename`：校验票据签名与时效后流式下发 APK/IPA（支持 `Range` 续传、`Cache-Control: no-store`、`X-Robots-Tag: noindex, nofollow`），过期或篡改返回 `403/410`；
   - `GET /app/ota/:ticket/manifest.plist` 与 `GET /app/ota/:ticket/install.html`：动态渲染指向同一短时票据 `.ipa` 的苹果 OTA Manifest 与兜底 Safari 安装页，5 分钟自动失效，彻底消除永久公开安装包与手工清 Nginx；
   - 支持服务端热切 `ios.installMode`（`ota` | `testflight`）与 `minSupportedBuild`。
2. **Flutter 原生版本读取与安装通道（零新增第三方 pub 依赖）**：
   - 新增原生 `MethodChannel('dshbots/app_update')`（iOS `AppDelegate.swift` + Android `MainActivity.kt`）：
     - 双端 `getInstalledVersion()` 返回真实 `versionName`、`buildNumber`、`bundleId`、`platform`；
     - Android `installApk(filePath)` + `canRequestPackageInstalls()` + `openInstallPermissionSettings()`，通过 `FileProvider` 安全授予临时只读 URI 权限调起系统安装器（AndroidManifest 声明 `REQUEST_INSTALL_PACKAGES` 与 `FileProvider`）。
3. **Flutter 更新状态管理与 UI 交互**：
   - 启动静默检查（6 小时节流，网络异常静默吞错绝不阻断正常使用）；
   - 「更多」Tab 图标红点 + 「版本与更新」入口行（显示当前版本号与更新状态）；
   - 可选更新弹窗（支持「稍后再说」按 `latestBuild` 去重记忆）与不可关闭强制升级弹窗（`currentBuild < minSupportedBuild`）；
   - Android 应用内下载进度条（支持取消下载、下载后 SHA-256 严格比对，校验失败自动删包并报错重试；安装或重启后自动清理旧 APK 缓存）；
   - iOS 一键调起 `itms-services://`（OTA 模式）或外部链接（TestFlight 模式），并提供「在 Safari 打开」兜底按钮；
   - 开源模式兼容：`AUTH_BASE_URL` 为空时完全隐藏更新入口并跳过检查。
4. **一键发版运维脚本（`scripts/publish-mobile-release.sh`）**：
   - 配置通过环境变量或 Git 忽略的 `.secrets/mobile-release.env` 注入（严禁仓库硬编码 IP/域名/Team ID）；
   - 支持原子上传与更新 `version.json` 及线上健康探活。

### P1（后续迭代 / Backlog）
- 差分补丁热更新（Android bsdiff）；
- 多通道灰度发布（按员工白名单/比例推送 `beta` 通道）；
- 历史版本归档自动保留最近 N 版并清理过旧文件（可在脚本内做基础保留策略）；
- TestFlight CI 自动上传（接入 App Store Connect API Key）。

### Out of Scope（明确不做）
- 不绕过 Apple 沙盒机制（不引入私有 API 或非法企业签名）；
- 不支持 Dart/JS 逻辑热更新绕过审核；
- 不在公开 Git 仓库提交任何安装包二进制、签名证书、服务器 IP 或发布密钥；
- 不在未登录 OneID 的情况下对公网开放企业安装包下载。

---

## 4. 安全边界与兜底策略

| 风险点 | 防护措施 |
| :--- | :--- |
| 公网扫描抓取企业安装包 | 版本查询与票据签发强制校验 OneID 在职态；下载链接绑定 5 分钟 HMAC 过期票据，过期自动 410，严禁开放目录浏览 |
| APK 下载被篡改/半包安装 | 客户端强制流式计算 SHA-256 与服务端清单比对，不一致立刻删除临时文件并拒绝调起安装 |
| 路径穿越 / 任意文件读取 | 网关严格校验 `version.json` 中声明的文件名（仅允许安全基名，禁止 `..` 与绝对路径），并限定在 `APP_RELEASES_DIR` 根目录内 |
| 弱网/网关未部署更新目录 | 静默检查失败 100% 降级忽略，绝不影响聊天、校准台、知遇等主功能 |
| 强制升级死锁 | `minSupportedBuild` 仅在明确配置且大于当前 build 时生效；弹窗保留退出登录/重试出口 |
| 开源仓零泄露 | 公开代码零 CIQTEK 域名/IP/Team ID/Bundle ID 硬编码；`scripts/security-audit.sh` 保持 0 findings |

---

## 5. 可验证验收标准（Acceptance Criteria）

1. **AC-1（网关鉴权与票据安全）**：无 OneID Token 或离职会话调 `/app/version`、`/app/update-ticket` 返回 `401`；篡改或过期票据访问 `/app/download/:ticket/...` 与 `/app/ota/:ticket/manifest.plist` 返回 `403/410`；有效票据返回 `200` 且 Header 含 `Cache-Control: no-store`、`X-Robots-Tag: noindex, nofollow`。
2. **AC-2（版本比较与强升规则）**：`currentBuild < latestBuild` 触发可选更新提示；`currentBuild < minSupportedBuild` 触发不可关闭强制更新弹窗；`currentBuild >= latestBuild` 手动检查提示已是最新；用户点「稍后再说」后同 `latestBuild` 不再重复弹窗，直到发布更高 build。
3. **AC-3（Android 下载校验与调起安装）**：Android 应用内下载展示实时进度，SHA-256 篡改单测必拦截删包，SHA-256 一致后通过 `FileProvider` 调起系统安装器（含未知来源安装权限检查与引导）。
4. **AC-4（iOS 双模式一键更新）**：`iosInstallMode = ota` 时点击「立即更新」获取 5 分钟短时票据并调起 `itms-services://`（同时提供 Safari 兜底页）；服务端将 `version.json` 切换为 `testflight` 后，无需发新版 App 即可自动改为打开 TestFlight 链接。
5. **AC-5（开源模式零副作用 & 零泄露）**：未配置 `AUTH_BASE_URL` 时「版本与更新」不显示、不发起网络请求；`scripts/security-audit.sh` 0 findings；网关/Flutter 全量单测与 `flutter analyze` 全绿。
6. **AC-6（真机升级实测）**：在真机上安装带更新能力的旧版 Build 后，发布更高 Build 版本，实测在 App 内检测到更新并一键完成覆盖升级验证。
