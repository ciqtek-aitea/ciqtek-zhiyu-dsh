# 移动端 OneID 登录门禁 — 验证报告（Stage 4）

- **项目仓库**：`ciqtek-zhiyu-dsh`
- **覆盖范围**：`services/relay-gateway` OneID OAuth2/OIDC BFF + `apps/mobile` Flutter 双端（iOS / Android）OneID 登录门禁与原生 Deep Link 回调桥接
- **验证日期**：2026-12-08

---

## 1. 工程与自动化测试总览

| 模块 | 执行命令 | 实测结果 | 备注 |
| :--- | :--- | :--- | :--- |
| **多 HR 网关 & OneID BFF** | `cd services/relay-gateway && npm test` | **PASS**（2/2 套件通过：G01–G05 + O01–O05） | 含真实 RSA-2048 JWKS Mock OneID 服务器 |
| **招聘插件回归** | `cd packages/dsh-plugin-recruiting && npm test` | **PASS**（19 文件 / 109/109 单测通过） | 无回归 |
| **Flutter 静态分析** | `cd apps/mobile && flutter analyze` | **PASS**（0 issues） | 新增 `lib/auth/`、`lib/ui/oneid_gate_page.dart` 全部零告警 |
| **Flutter 单元/Widget 测试** | `cd apps/mobile && flutter test` | **PASS**（126 passed，5 upstream skipped，0 failed） | 122 条原有测试 + 4 条新增 OneID 门禁测试（F01a–F01d） |
| **Android Release 编译** | `flutter build apk --release --split-per-abi --target-platform android-arm64 --dart-define=AUTH_BASE_URL=https://zhiyu.ciqtek.com/dshbots-gw` | **PASS**（31.5 MB，40.7s） | 验证 `MainActivity.kt`、`AndroidManifest.xml` 与 Dart 打包无误 |
| **iOS Release 编译检查** | `flutter build ios --release --no-codesign --dart-define=AUTH_BASE_URL=https://zhiyu.ciqtek.com/dshbots-gw` | **PASS**（25.3 MB，33.0s） | 验证 `AppDelegate.swift`、`SceneDelegate.swift`、`Info.plist` 编译无误 |
| **安全红线扫描** | `bash scripts/security-audit.sh` | **PASS**（0 findings） | `.secrets/` 已 Git 忽略且未入库 |

---

## 2. 正负向用例验收明细（O01–O05 & F01）

### 2.1 服务端 OneID BFF（`services/relay-gateway/test/oneid.test.mjs`）
- **O01（主流程 + RS256 JWKS + PKCE + Nonce）**：`/auth/oneid/start` 下发独立 `state`、`nonce`、`code_challenge(S256)` 与 `pollToken`；`/auth/oneid/callback` 校验 RS256 签名、`iss`、`aud=ciqtek-zhiyu-dsh`、`token_use=access_token`、`nonce` 与 `/oauth2/userinfo` 在职状态，重定向 `dshbots://oneid?status=ok`；`/auth/oneid/exchange` 一次性换取网关 access/refresh token，二次换取返回 `401 already_exchanged`。
- **O02（1 次静默登录回退）**：`mode=silent` 追加 `prompt=none`，OneID 返回 `error=login_required` 时重定向 `dshbots://oneid?status=login_required`，`/auth/oneid/exchange` 返回 `{ status: 'login_required' }`，不签发会话。
- **O03（安全负向）**：`state` 重放被拒；`nonce` 篡改、签名错误、`aud` 不匹配或 `token_use != access_token` 的伪造 JWT 全部拒绝；Refresh Token 轮换后重放旧 token 触发整会话吊销（`401 refresh_token_replayed`）。
- **O04（停用/离职账号阻断）**：`userinfo.status != active`（或 `active: false`）在登录回调及刷新阶段均被阻断（`403 user_disabled`）并吊销本地会话。
- **O05（本地退出与全局退出）**：`scope=local` 吊销网关会话并撤销 OneID refresh token；`scope=global` 额外调用 OneID `end_session_endpoint`；重复退出幂等返回 `200`。

### 2.2 移动端 Flutter 门禁（`apps/mobile/test/oneid_auth_test.dart`）
- **开源兼容**：未传 `AUTH_BASE_URL` 时门禁处于 `disabled` 状态，原有 122 条 Flutter 测试零修改全绿。
- **F01a（冷启动 1 次静默 + `login_required` 防死循环 + 交互登录）**：冷启动仅触发 1 次 `mode=silent`；收到 `dshbots://oneid?status=login_required` 后立即回落到交互登录按钮且不循环；未登录时严格阻断 `HomeShell`；完成交互登录并通过 `dshbots://oneid?status=ok` 回调换取 token 后进入应用并展示员工身份。
- **F01b（401 自动续期 + 本地退出保留配对电脑）**：`/auth/me` 返回 `401` 时自动调用 `/auth/refresh` 轮换凭据进入主页；在「More → 国仪 OneID 账号」执行「退出登录（仅本机）」仅清理 `oneid.*` 键，**已配对电脑及主机 device token 完好保留**，且退出后不再自动触发静默登录。
- **F01c（离职/停用态阻断）**：`/auth/me` 返回 `403 user_disabled` 时清理 `oneid.*` 凭据并停留在门禁页提示联系管理员。
- **F01d（全局退出）**：执行「全局退出（含 OneID）」发送 `scope=global`，清空 `oneid.*` 凭据并保留已配对电脑。

---

## 3. 尚未验证项（需 Gate 3 上线后真机实测）

- **未验证**：生产网关 `https://zhiyu.ciqtek.com/dshbots-gw/auth/oneid/*` 实网调用（待 Gate 3 批准后注入密钥部署并冒烟）。
- **未验证**：Android / iOS 真机从系统浏览器完成国仪 OneID（钉钉扫码/免登）后通过 `dshbots://oneid` 自动切回 App 的端到端链路（待 Gate 3 部署 BFF 并下发带门禁安装包后由主人实机验收）。
- **未验证**：iOS 真机签名打包与 OTA 安装（待 Gate 3 批准后执行签名编译，若本机签名钥匙串锁定需主人解锁）。
