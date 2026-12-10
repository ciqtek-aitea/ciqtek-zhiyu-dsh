# 移动端内置应用更新机制 · Stage 4 验证报告

- **分支与提交**：`feat/mobile-app-update`（合入 M1 `8136891` + M2 `eee580d` -> `8b5e324`）
- **关联事项**：Orca Item #121

## 1. 工程质量与自动化验证结果

| 验证层 | 执行命令 | 实测结果 |
| :--- | :--- | :--- |
| 网关与短时票据全量集成测试 | `node --test services/relay-gateway/test/{gateway,oneid,recruiting-bridge,app-update}.test.mjs` | **PASS（7/7 通过，394ms）** |
| 发版脚本语法与离线冒烟 | `bash -n scripts/publish-mobile-release.sh` + 3 组 `--dry-run`（Android 增量 / Android+iOS OTA Info.plist 自动提取 / iOS TestFlight） | **PASS（3/3 通过）** |
| Flutter 静态分析 | `flutter analyze` | **PASS（0 issues）** |
| Flutter 全量单测与组件测试 | `flutter test` | **PASS（150 passed, 0 failed, 5 skipped 上游 SSH e2e）** |
| 原生 Swift / Kotlin 编译 | `xcrun swiftc -parse AppDelegate.swift`、`flutter build apk --debug`、`flutter build ios --release --no-codesign` | **PASS（双端原生通道与 FileProvider 0 错编译）** |
| 跨栈字段与鉴权接缝核对 | `app-update.mjs` ↔ `app_update_api.dart` / `app_update_models.dart` 逐字段核验 | **PASS（100% 对齐，0 接缝缺陷）** |
| 全仓安全与零泄露审计 | `bash scripts/security-audit.sh` | **PASS（0 findings）** |

## 2. 评测用例核验矩阵（`E-AU-01` – `E-AU-07`）

- **`E-AU-01`（OneID 鉴权与离职熔断）**：PASS — 无 Token / 伪造 Token / 离职会话调用 `/app/version`、`/app/update-ticket` 均返回 `401 ONEID_SESSION_REQUIRED`；开源未配 OneID 模式正常放行。
- **`E-AU-02`（短时票据安全与防穿越）**：PASS — 签名篡改 `403`、文件名掉包 `403`、过期票据 `410 TICKET_EXPIRED`、路径穿越/软链拦截、高频限流 `429`。
- **`E-AU-03`（Range 流式与 iOS 双模式）**：PASS — Android `200`/`206 Partial Content` 字节完整；iOS `ota` 动态生成含真实 `bundleId` 的 `manifest.plist` 与 `install.html`；`testflight` 热切正常；无目录返回 `200 available:false`。
- **`E-AU-04`（Flutter 版本判断/节流/强升/开源兼容）**：PASS — 6h 节流与手动绕过、「稍后再说」同 build 去重、强制升级不可关闭且保留 OneID 退登逃生口、空 `AUTH_BASE_URL` 完全隐藏无请求。
- **`E-AU-05`（Android 流式 SHA-256 与安装权限）**：PASS — 进度回调正常；篡改 1 字节触发 `AppUpdateChecksumException` 自动删包且绝不调 `installApk`；无安装权限先引导设置页。
- **`E-AU-06`（iOS 双模式拉起）**：PASS — `ota` 调起 `itms-services://` 并保留 Safari 兜底页；`testflight` 调起外部链接。
- **`E-AU-07`（构建与安全基线）**：PASS — 全量单测、双端原生编译与零泄露审计全绿。

## 3. 尚未验证项（需 Gate 3 批准上线后实测）
- **线上网关实网升级与 `publish-mobile-release.sh` 真机端到端升级**：待 Gate 3 批准升级知遇服务器 `dshbots-relay-gateway` 后，打包含更新功能的 `v1.2.0 (build 7)` 装机并发布 `v1.2.0 (build 8)` 完成真机 App 内一键更新实测（或先发 `build 7` 供真机实测「检查更新」与下载安装闭环）。
