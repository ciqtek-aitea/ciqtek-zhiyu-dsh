# Tech Spec & Eval Plan：移动端 OneID 统一登录门禁（`ciqtek-zhiyu-dsh`）

- **对应 PRD**：`docs/01-mobile-oneid-login-prd.md`（Gate 1 已通过）
- **OneID 登记状态**：已在 `https://oneid.ciqtek.com` 登记并 `verify` 通过（`appCode: ciqtek-zhiyu-dsh`、`clientId: ciqtek-zhiyu-dsh-mobile`、confidential + PKCE S256；secret 仅存于本地 `0600` Git 忽略文件 `.secrets/oneid-mobile.env`，生产通过服务器 `0600` env 文件注入）
- **日期**：2026-12-08
- **审批状态**：已批准（Gate 2 通过，2026-12-08）

---

## 1. 技术选型与权衡

| 层级 | 选型 | 理由 |
|---|---|---|
| OneID BFF 后端 | 复用 `services/relay-gateway/`（Node 24 + 原生 `node:crypto` + `node:sqlite`） | 零新增容器、零新增 Redis、零新增外部 JWT 库（用 Node 原生 `createPublicKey({ key: jwk, format: 'jwk' })` + `crypto.verify('RSA-SHA256', ...)` 验签 OneID JWKS，无供应链风险） |
| 持久化存储 | 复用网关 `node:sqlite`（WAL 模式），新增 `oneid_transactions` 与 `mobile_sessions` 表 | 单机原子事务消费 `state` 与 `refresh_token` 轮换，天然防止并发重放 |
| 移动端深链与浏览器拉起 | `url_launcher`（已有依赖，`LaunchMode.externalApplication`）+ iOS `AppDelegate` / Android `MainActivity` 轻量原生 `MethodChannel`（`dshbots/auth_link`）监听 `dshbots://oneid` | **零新增第三方原生插件**（无需改 Podfile/Gradle 依赖或拉外网包），同时兼容 iOS `Info.plist` URL Types 与 Android `AndroidManifest.xml` `intent-filter`（`singleTop`） |
| 移动端会话存储 | `flutter_secure_storage`（已有依赖：iOS Keychain / Android Keystore） | 仅存网关签发的短期会话 Token 与轮换 Refresh Token，OneID 密钥与原始 Token 永不出后端 |

---

## 2. 后端 OneID BFF 协议与数据模型（`services/relay-gateway/src/oneid.mjs`）

### 2.1 SQLite 数据表
1. **`oneid_transactions`**（一次性授权事务，TTL 5 分钟）：
   - `login_id TEXT PRIMARY KEY`
   - `state_hash TEXT UNIQUE NOT NULL`（`sha256(state)`）
   - `poll_token_hash TEXT NOT NULL`（`sha256(pollToken)`）
   - `nonce TEXT NOT NULL`
   - `pkce_verifier_enc TEXT NOT NULL`（AES-256-GCM 加密，密钥由 `ONEID_SESSION_SECRET` 经 HKDF 派生）
   - `mode TEXT NOT NULL`（`silent` | `interactive`）
   - `status TEXT NOT NULL`（`pending` | `authorized` | `login_required` | `error` | `exchanged`）
   - `error_code TEXT`
   - `session_id TEXT`（授权成功后关联的 `mobile_sessions.session_id`）
   - `expires_at INTEGER NOT NULL`
   - `created_at INTEGER NOT NULL`
2. **`mobile_sessions`**（网关移动会话，与 OneID 72h 滑动窗口对齐）：
   - `session_id TEXT PRIMARY KEY`
   - `oneid_sub TEXT NOT NULL`
   - `oneid_sid TEXT`
   - `display_name TEXT NOT NULL`
   - `user_status TEXT NOT NULL`
   - `access_token_hash TEXT UNIQUE NOT NULL`
   - `access_expires_at INTEGER NOT NULL`（15 分钟短 TTL）
   - `refresh_token_hash TEXT UNIQUE NOT NULL`
   - `previous_refresh_hash TEXT`（用于检测旧 Refresh Token 重放，命中即撤销整条会话链！）
   - `oneid_refresh_enc TEXT`（AES-256-GCM 加密保存 OneID Refresh Token，仅在后端轮换）
   - `oneid_access_enc TEXT`（AES-256-GCM 加密保存最近 OneID Access Token，仅用于后端 `POST /oauth2/logout`）
   - `revoked INTEGER NOT NULL DEFAULT 0`
   - `updated_at INTEGER NOT NULL`

### 2.2 BFF 接口契约（挂在网关 `/auth/oneid/*` 与 `/auth/*`）

| Method & Path | 用途 | 关键安全校验 |
|---|---|---|
| `POST /auth/oneid/start` | 启动 `silent` 或 `interactive` 事务，返回 `{ loginId, pollToken, authorizeUrl }` | 服务端生成高熵 `state` / `nonce` / `pollToken` / PKCE S256；通过 Discovery 动态读取 `authorization_endpoint`；`silent` 携带 `prompt=none`，`interactive` 省略 `prompt` |
| `GET /auth/oneid/callback` | OneID HTTPS 回调 | 原子校验并一次性消费 `state`（即使 OAuth error 也消费）；若 `error=login_required` 标记事务为 `login_required` 并 302 到固定 `dshbots://oneid?status=login_required`；正常 code 用 Basic/secret + `code_verifier` 换 OneID Token，本地 JWKS RS256 严格验签 `iss`、`aud=ciqtek-zhiyu-dsh`、`token_use=access_token`、`exp`/`nbf`、ID Token `nonce`，调用 `/oauth2/userinfo` 核验在职/active 状态，创建 `mobile_sessions` 后 302 跳固定 `dshbots://oneid?status=ok`（绝不接受调用方自定义跳转） |
| `GET /auth/oneid/done` | 浏览器兜底落地页（若系统未自动唤起深链） | 渲染极简中英文提示页 + 「返回 DSH Bots App」按钮（`dshbots://oneid`） |
| `POST /auth/oneid/exchange` | App 凭 `{ loginId, pollToken }` 轮询/一次性换取会话 | 仅 `authorized` 状态原子更新为 `exchanged` 并返回 `{ status: "authorized", accessToken, refreshToken, expiresAt, user }`；`pending` 返回 `pending`；`login_required` 返回 `login_required`；重复调用或错误 `pollToken` 返回 `401` |
| `GET /auth/me` | 校验当前移动会话 | `Authorization: Bearer <gatewayAccessToken>`，检查未撤销且未过期，返回 `{ ok: true, user: { sub, name, status } }` |
| `POST /auth/refresh` | 刷新网关会话并同步轮换 OneID Refresh Token | 串行事务轮换：若命中 `previous_refresh_hash` 判定重放攻击并立即撤销该 `session_id`；同步用 `oneid_refresh_enc` 调 OneID `/oauth2/token` 刷新（延续 OneID 72h 窗口并复核用户未停用），返回全新 `{ accessToken, refreshToken, expiresAt, user }` |
| `POST /auth/logout` | 退出登录（`scope: "local" | "global"`） | `local`：撤销本网关 `mobile_sessions` 并调用 OneID `/oauth2/revoke` 撤销该设备 OneID Refresh Token；`global`：额外携 OneID Access Token 调用 OneID `POST /oauth2/logout` 撤销统一 `sid`；重复退出幂等返回 `200` |

---

## 3. Flutter 移动端设计（`apps/mobile/`）

1. **配置参数（零硬编码）**：
   - `const String kOneIdAuthBaseUrl = String.fromEnvironment('AUTH_BASE_URL', defaultValue: '');`
   - 当 `AUTH_BASE_URL` 为空（开源仓库默认/离线单测模式）时，允许直接进入既有界面，保证上游 122 个单测与外部开源用户零破坏；
   - 公司正式构建（iOS & Android）传入 `--dart-define=AUTH_BASE_URL=https://zhiyu.ciqtek.com/dshbots-gw`，**强制开启 OneID 登录门禁**（无法跳过）。
2. **原生深链桥接（`dshbots/auth_link`）**：
   - iOS `Info.plist` 注册 `CFBundleURLTypes` (`dshbots`)，`AppDelegate.swift` 截获 `dshbots://oneid` 并通过 `MethodChannel` 通知 Dart；
   - Android `AndroidManifest.xml` 注册 `<intent-filter>`（`scheme="dshbots"`, `host="oneid"`），`MainActivity.kt` 覆盖 `onCreate`/`onNewIntent` 通知 Dart；
   - 同步配合前台恢复监听（`WidgetsBindingObserver.resumed`）：即使用户手动切回 App 没点深链按钮，也会自动用 `loginId + pollToken` 调一次 `POST /auth/oneid/exchange` 收口！
3. **状态机（`OneIdAuthNotifier`）**：
   - `checking` → 读 `flutter_secure_storage` → `/auth/me`（401 自动尝试 `/auth/refresh`）→ 成功进 `authenticated`；
   - 无会话且本轮 `silentAttempted == false` → 标记 `silentAttempted = true` → 发起 `silent` 事务拉起系统浏览器 → 收到 `login_required` 立即进 `unauthenticated`（**绝不死循环**）；
   - 用户点击「使用国仪 OneID（钉钉）登录」→ 发起 `interactive` 事务 → 完成后进 `authenticated`；
   - 「更多 / 设置」页顶部展示当前国仪账号卡片（姓名 + 「退出登录」与「全局退出」按钮），退出时**只清 `oneid.*` 密钥，保留所有已配对电脑与设备 Token**。

---

## 4. 完整验证与负向测试矩阵

| 用例 ID | 层级 | 场景 | 期望结果 |
|---|---|---|---|
| O01 | Backend | 完整 `silent` & `interactive` 登录闭环 + `exchange` + `/auth/me` | JWKS RS256 验签通过、nonce 校验通过、一次性换取会话成功 |
| O02 | Backend | Refresh Token 轮换 + **旧 Refresh Token 重放攻击** | 首次轮换成功；重放旧 Token 返回 401 且自动撤销整个会话链 |
| O03 | Backend | 负向安全：错误/过期/重放 `state`、错误 `nonce`、错误 PKCE、错误 `pollToken`、二次 `exchange` | 全部返回 400/401，`state` 即使在 OAuth 错误回调也被一次性消费 |
| O04 | Backend | `login_required` 静默无会话回落 + 停用用户（`status=disabled`）拦截 | `login_required` 跳 `dshbots://oneid?status=login_required`；停用用户登录/刷新一律 403/401 |
| O05 | Backend | 本地退出（`/oauth2/revoke`）与全局退出（`POST /oauth2/logout`）+ 重复退出幂等 | 退出后原 Access/Refresh 立即失效，重复退出返回 200 |
| F01 | Flutter | 状态机单测：恢复登录、静默成功、静默 `login_required` 防循环、交互登录、退出不删已配对电脑 | `flutter analyze` 0 issues + 全量 `flutter test`（含新增 OneID 单测）100% 通过 |
| F02 | Build | 携带 `--dart-define=AUTH_BASE_URL=https://zhiyu.ciqtek.com/dshbots-gw` 编译 Android APK & iOS Release | 双端编译通过，全仓 `security-audit.sh` 0 告警 |

---

## 5. 里程碑与外部依赖（Gate 2 确认项）

- **M1**：实现 `services/relay-gateway/src/oneid.mjs` 并在 `gateway.mjs` 挂载 `/auth/oneid/*` 与 `/auth/*` + 跑通 O01–O05 全部正负向测试；
- **M2**：实现 Flutter 移动端 `lib/auth/` + 登录门禁页 + 设置页账号卡片 + iOS/Android 深链桥接 + 跑通 F01 全部单测；
- **M3**：跑通全仓测试与安全审计，提交代码至个人私仓与团队公开仓；
- **M4（需 Gate 3 审批后再上线）**：将 OneID secret 安全部署到知遇服务器 `/data/dshbots-gateway/` 并重启多 HR 网关，随后重编带 OneID 门禁的 **Android APK（发你钉钉）** 与 **iOS 安装包（供你实机验收真实 OneID 登录）**！

**需准备的外部依赖**：OneID 线上应用与 `clientSecret` 已在 `.secrets/oneid-mobile.env` 就绪，**无需你额外准备任何密钥或费用**。请确认是否批准 **Gate 2** 进入全栈编码？
