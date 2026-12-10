# 移动端内置应用更新机制 · 技术架构与评测方案（Tech Spec & Eval v1.0）

- **项目仓库**：`ciqtek-zhiyu-dsh`（工作分支：`feat/mobile-app-update`）
- **关联文档**：[01-mobile-app-update-prd.md](./01-mobile-app-update-prd.md)（Gate 1 已通过）
- **关联事项**：Orca Item #121

---

## 1. 架构总览与技术栈权衡

复用既有 `services/relay-gateway`（Node 24 原生 `crypto`/`fs`/`http`，零新增 npm 依赖）与 `apps/mobile`（Flutter 3.50 + 原生 Swift/Kotlin `MethodChannel`，零新增 pub 依赖，复用既有 `http`、`pointycastle` SHA-256、`path_provider`、`shared_preferences`、`url_launcher`），避免额外容器、额外 Nginx 维护或第三方原生插件兼容风险。

```mermaid
flowchart LR
  subgraph Mobile["Flutter 手机端 (Android / iOS)"]
    UI["MoreTab 红点/版本行 + AppUpdateDialog"]
    ST["AppUpdateController (Riverpod)"]
    CH["MethodChannel: dshbots/app_update\n(Swift Bundle / Kotlin PackageInfo + FileProvider)"]
    DL["Android 流式下载 + SHA-256 校验"]
    IOS["iOS launchUrl (itms-services:// 或 TestFlight)"]
  end

  subgraph Gateway["services/relay-gateway (Docker)"]
    AUTH["OneID BFF verifySessionAccessToken"]
    UPD["app-update.mjs\n(/app/version, /app/update-ticket,\n/app/download/:ticket/:file,\n/app/ota/:ticket/*)"]
    REL["APP_RELEASES_DIR (/state/releases)\nversion.json + android/*.apk + ios/*.ipa"]
  end

  PUB["scripts/publish-mobile-release.sh"] -->|"SSH 原子上传 + 校验"| REL
  ST -->|"1. GET /app/version?platform=... (OneID)"| AUTH --> UPD --> REL
  ST -->|"2. POST /app/update-ticket (OneID)"| AUTH
  UPD -->|"3. 5分钟 HMAC 签名票据"| ST
  DL -->|"4a. GET /app/download/<ticket>/<apk> (Range/SHA-256)"| UPD
  DL --> CH
  IOS -->|"4b. GET /app/ota/<ticket>/manifest.plist -> .ipa"| UPD
```

### 关键技术权衡
1. **零新增第三方 Flutter 插件**：不用 `package_info_plus` / `open_filex` / `dio` / `ota_update`，通过 50 行原生 `MethodChannel('dshbots/app_update')` 读取真实 `versionName`/`buildNumber`/`bundleId` 并调起 Android `FileProvider` 安装器，保持 iOS SPM 与 Android Gradle 零新依赖冲突。
2. **复用网关既有持久化卷 `/state/releases`**：默认 `APP_RELEASES_DIR = join(dirname(GATEWAY_DB_PATH), 'releases')`（支持环境变量覆盖），上线升级无需改 Docker 卷挂载、无需改 Nginx 配置。
3. **5 分钟 HMAC-SHA256 短时票据（非单次消费）**：iOS `itunesstored` 安装 OTA 会依次拉取 `manifest.plist` 并对 `.ipa` 发起多次 `Range` 请求；5 分钟过期且强绑定 `(platform, build, filename, sub)` 的无状态 HMAC 票据兼顾 iOS/Android 断点续传稳定性与零长期暴露安全边界。

---

## 2. 数据模型与存储结构

### 2.1 服务端 `APP_RELEASES_DIR/version.json`
```json
{
  "schemaVersion": 1,
  "updatedAt": "2026-12-10T08:00:00.000Z",
  "android": {
    "version": "1.2.0",
    "build": 7,
    "minSupportedBuild": 5,
    "changelog": "1. 新增应用内一键更新与 SHA-256 校验\n2. 优化校准台与知遇体验",
    "publishedAt": "2026-12-10T08:00:00.000Z",
    "filename": "ciqtek-zhiyu-dsh-mobile-v1.2.0-b7-arm64.apk",
    "sha256": "<64-hex>",
    "sizeBytes": 41666105
  },
  "ios": {
    "version": "1.2.0",
    "build": 7,
    "minSupportedBuild": 5,
    "changelog": "1. 新增应用内一键更新\n2. 修复知遇钉钉授权跳转",
    "publishedAt": "2026-12-10T08:00:00.000Z",
    "installMode": "ota",
    "bundleId": "com.zhupeng.dshbots",
    "title": "DSH Bots",
    "filename": "ciqtek-zhiyu-dsh-mobile-v1.2.0-b7-ios-signed.ipa",
    "sha256": "<64-hex>",
    "sizeBytes": 10888131,
    "testflightUrl": ""
  }
}
```
- **安全文件校验**：`filename` 强制匹配 `^[A-Za-z0-9._-]{1,128}\.(apk|ipa)$`，并由 `path.resolve(releasesDir, platform, filename)` 二次校验位于 `releasesDir/<platform>/` 目录内，彻底杜绝路径穿越。
- **原子替换**：发布脚本先上传 `.apk`/`.ipa` 至 `<releasesDir>/<platform>/`，再写入 `version.json.tmp` 后 `mv` 原子替换 `version.json`。

### 2.2 客户端持久化键（`SharedPreferences`）
- `app_update.last_check_ms`：上次静默检查时间戳（用于 6 小时节流）；
- `app_update.dismissed_build`：用户点击「稍后再说」对应的 `latestBuild`（仅抑制同 build 弹窗，不影响红点与手动检查，也不抑制强制升级）。

---

## 3. HTTP API 与原生 Channel 契约

### 3.1 网关路由（`services/relay-gateway/src/app-update.mjs`，挂载于 `gateway.mjs` `/app/*`）

| 方法与路径 | 鉴权 | 请求 / 响应契约 |
| :--- | :--- | :--- |
| `GET /app/version?platform=android\|ios` | 启用 OneID 时必验 `Authorization: Bearer <access>` 或 `X-OneID-Access`（未登录/离职返回 `401 ONEID_SESSION_REQUIRED`）；开源模式放行 | `200`: `{ ok: true, available: true, platform, latestVersion, latestBuild, minSupportedBuild, changelog, publishedAt, sizeBytes, sha256, iosInstallMode, hasDownload }`；无对应平台配置返回 `200 { ok: true, available: false, platform }` |
| `POST /app/update-ticket` | 同上 OneID 鉴权 + 独立限流（每 IP 30 次/分） | Body: `{ platform: "android"\|"ios" }`。<br>- Android: `200 { ok: true, mode: "apk", downloadUrl, filename, sha256, sizeBytes, build, version, expiresAt }`<br>- iOS (`ota`): `200 { ok: true, mode: "ota", manifestUrl, itmsUrl, fallbackPageUrl, build, version, expiresAt }`<br>- iOS (`testflight`): `200 { ok: true, mode: "testflight", externalUrl, build, version }` |
| `GET /app/download/:ticket/:filename` | HMAC-SHA256 票据验签 + `exp` 未过期（`410 TICKET_EXPIRED` / `403 INVALID_TICKET`）+ 文件名与票据一致 | 流式下发安装包，支持 `HEAD` 与单段 `Range: bytes=start-end` (`206 Partial Content`)；响应头必带 `Cache-Control: no-store`、`X-Robots-Tag: noindex, nofollow`、`X-Content-Type-Options: nosniff` |
| `GET /app/ota/:ticket/manifest.plist` | 同上 HMAC 票据校验（限 `p === "ios"`） | `200 application/xml`，动态生成指向同票据 `<publicBase>/app/download/<ticket>/<filename>` 的 Apple OTA Manifest（含 `bundle-identifier`、`bundle-version`、`title`），`Cache-Control: no-store` |
| `GET /app/ota/:ticket/install.html` | 同上 HMAC 票据校验（限 `p === "ios"`） | `200 text/html`，极简 Safari 兜底一键安装页（`itms-services://?action=download-manifest&url=...`） |

> **Public Base URL 推导**：优先读 `APP_UPDATE_PUBLIC_BASE_URL`（如 `https://zhiyu.ciqtek.com/dshbots-gw`），其次自动从 `ONEID_REDIRECT_URI` 去掉 `/auth/oneid/callback` 后缀推导，最后回退 `X-Forwarded-Proto` + `Host`，确保反向代理前缀不丢失。

### 3.2 原生 MethodChannel：`dshbots/app_update`

| 方法 | 参数 | 返回值 | 平台实现 |
| :--- | :--- | :--- | :--- |
| `getInstalledVersion` | 无 | `{ versionName: String, buildNumber: int, bundleId: String, platform: "ios"\|"android" }` | iOS：`Bundle.main.infoDictionary`；Android：`PackageManager.getPackageInfo`（兼容 API 28+ `longVersionCode`） |
| `canRequestPackageInstalls` | 无 | `bool` | Android：`packageManager.canRequestPackageInstalls()`；iOS：返回 `true` |
| `openInstallPermissionSettings` | 无 | `void` | Android：`Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES` (`package:$packageName`) |
| `installApk` | `{ path: String }` | `bool` | Android：校验路径位于 `<cacheDir>/app_updates/` 内，通过 `FileProvider.getUriForFile(this, "$packageName.fileprovider", file)` 发起 `ACTION_VIEW` (`application/vnd.android.package-archive`, `FLAG_GRANT_READ_URI_PERMISSION \| FLAG_ACTIVITY_NEW_TASK`) |

---

## 4. Flutter 客户端设计与状态机

1. **模块划分（`apps/mobile/lib/update/`）**：
   - `app_update_models.dart`：`InstalledAppVersion`、`AppReleaseInfo`、`AppUpdateTicket`、`AppUpdatePhase`（`idle`/`checking`/`upToDate`/`available`/`downloading`/`verifying`/`readyToInstall`/`launching`/`error`）。
   - `app_update_channel.dart`：封装 `MethodChannel('dshbots/app_update')`，支持单测注入 fake 实现。
   - `app_update_api.dart`：对接 `/app/version`、`/app/update-ticket` 及 Android 流式 APK 下载器（携带 `X-OneID-Access`，遇 `401` 尝试一次 `OneIdAuthController.refreshSession()` 后重试；支持取消令牌与下载进度回调；流式同步喂入 `pointycastle` `SHA256Digest` 校验，不把 40MB 整包读入内存）。
   - `app_update_state.dart`：`AppUpdateController`（Riverpod Notifier）：
     - 启动时清理 `<cacheDir>/app_updates/` 下过旧 `.apk`（释放空间）；
     - 开源模式（`kAuthBaseUrl.isEmpty`）直接 `disabled = true`，不显示入口、不发请求；
     - 静默检查 6 小时节流；手动检查无节流；
     - 版本判断：`isForceUpdate = minSupportedBuild > currentBuild`、`hasUpdate = latestBuild > currentBuild`；
     - 可选更新弹窗去重：仅当 `latestBuild > dismissedBuild` 时自动弹出。
   - `app_update_dialog.dart`：延续 `theme.dart` 风格的原生弹窗（可选更新 / 强制更新双态），展示版本对比、包体积、更新说明、Android 下载进度条与取消/重试、未知来源权限引导、iOS 一键安装与「在 Safari 打开」兜底按钮。
2. **宿主接入点**：
   - `apps/mobile/lib/ui/home.dart`：
     - `HomeShell` 监听 `appUpdateProvider`：在 OneID 登录可用后触发一次静默检查，发现强制更新或未忽略可选更新时自动弹 `AppUpdateDialog`；
     - 底部「更多」Tab 图标在 `hasUpdate == true` 时显示红点徽标；
     - `MoreTab` 新增「版本与更新」`MoreRow`（显示当前版本号与新版本徽标，点击触发手动检查并弹更新框）。
   - `apps/mobile/android/app/src/main/AndroidManifest.xml`：新增 `REQUEST_INSTALL_PACKAGES` 权限与受限 `FileProvider`（`res/xml/app_update_file_paths.xml` 仅暴露 `cache-path` `app_updates/`）。
   - `apps/mobile/lib/l10n/app_{zh,en}.arb`：补齐全部中英文更新文案。

---

## 5. 一键发版脚本设计（`scripts/publish-mobile-release.sh`）

- 支持从 `.secrets/mobile-release.env`（已 Git 忽略）或环境变量读取 `RELEASE_SSH_HOST`、`RELEASE_SSH_KEY`、`RELEASE_REMOTE_DIR`（默认 `/data/dshbots-gateway/state/releases`）、`RELEASE_PUBLIC_BASE_URL`；
- 参数：`--version <1.2.0> --build <7> [--min-build <5>] [--changelog "..."] [--android-apk <path>] [--ios-ipa <path>] [--ios-mode ota|testflight] [--testflight-url <url>]`；
- 自动计算 SHA-256 与文件大小、从 `.ipa` `Info.plist` 自动提取 `CFBundleIdentifier` 与 `CFBundleDisplayName`、保留另一端既有 `version.json` 字段支持单端增量发版、原子替换 `version.json` 并执行远程 `healthz` 与未鉴权 `401` 冒烟校验。

---

## 6. 评测集与验证计划（Eval & Verification Matrix）

| 用例 ID | 验证维度 | 验收判定 |
| :--- | :--- | :--- |
| `E-AU-01` | 网关 OneID 鉴权与离职熔断 | 无 Token / 伪造 Token / 离职会话调用 `/app/version`、`/app/update-ticket` 必返 `401 ONEID_SESSION_REQUIRED` |
| `E-AU-02` | 短时 HMAC 票据安全与过期失效 | 篡改票据返 `403`、篡改文件名返 `403`、过期票据返 `410`、路径穿越文件名在读取 `version.json` 时被拒绝 |
| `E-AU-03` | Android Range 下载与 iOS OTA 动态渲染 | 有效 Android 票据支持 `200` 与 `206 Range` 流式下载；有效 iOS 票据正确渲染含真实 `bundleId`/同票据 `.ipa` URL 的 `manifest.plist` (`application/xml`) 与 `install.html`；切 `testflight` 模式返回 `mode=testflight` |
| `E-AU-04` | Flutter 版本比较、节流与强升门禁 | `latestBuild > currentBuild` 标红点并弹窗；点「稍后再说」同 build 不再弹；`minSupportedBuild > currentBuild` 触发不可关闭强制升级弹窗且保留退登出口；`AUTH_BASE_URL=""` 完全隐藏不发请求 |
| `E-AU-05` | Android 下载进度、SHA-256 篡改拦截与安装调起 | 正常包流式校验通过并调用 `installApk`；篡改 1 字节包必触发 SHA-256 报错并删除临时文件、绝不调用 `installApk`；无安装权限时先引导授权设置页 |
| `E-AU-06` | iOS 双模式启动与兜底 | `ota` 模式调用 `launchUrl(itms-services://...)` 并保留 Safari 兜底；`testflight` 模式调用 `launchUrl(testflightUrl)` |
| `E-AU-07` | 工程构建与零泄露审计 | `services/relay-gateway` 全量单测全绿、`flutter analyze` 0 issues、`flutter test` 全绿、Android APK & iOS Release 编译通过、`scripts/security-audit.sh` 0 findings |

---

## 7. 里程碑拆分（并行无冲突）

- **M1（后端网关与发版脚本 Worker）**：实现 `services/relay-gateway/src/app-update.mjs`、接入 `gateway.mjs`/`server.mjs`、编写 `test/app-update.test.mjs`（覆盖 `E-AU-01`–`E-AU-03`）、更新 `.env.example` 与 `scripts/publish-mobile-release.sh`。
- **M2（Flutter 与双端原生 Worker）**：实现 iOS/Android 原生 `dshbots/app_update` 通道、`FileProvider` 配置、Dart 更新服务/状态/弹窗/`MoreTab` 接入、中英文 l10n 与 `test/app_update_test.dart`（覆盖 `E-AU-04`–`E-AU-06`）。
- **M3（集成验证与 Gate 3 上线）**：合并双 Worker 产物 → 跑全量回归 + 双端编译 + `security-audit.sh` → 提交 Gate 3 审批 → 升级知遇网关并发布新版实测一键覆盖升级。
