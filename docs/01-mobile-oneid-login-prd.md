# PRD：移动端 OneID 统一登录门禁（`ciqtek-zhiyu-dsh`）

- **版本**：v0.1
- **日期**：2026-12-08
- **形态**：[x] 可上线产品功能迭代（iOS + Android 移动端 + `services/relay-gateway` OneID BFF）
- **审批状态**：已批准（Gate 1 通过，OneID 应用与 Client 已登记验收，2026-12-08）
- **是否含用户界面（UI Flag）**：**新增轻量「OneID 登录门禁页」与设置页账号卡片（沿用现有 `DSH Bots` 原生 Material/iOS 极简风格，建议跳过 Stage 1.5 三模型比稿；如需比稿请在 Gate 1 提出）**

---

## 1. 背景与目标

- **目标用户**：使用 `DSH Bots` 跨端移动 App（iOS / Android）远程调度知遇招聘团队的国仪量子（CIQTEK）员工。
- **核心痛点**：当前移动 App 打开后直接进入电脑列表/配对流程，缺少公司员工身份准入门禁；离职/停用员工或外部持有安装包的设备无法在入口层统一拦阻。
- **核心定位（已确认）**：
  - **纯登录门禁**：启动 App 必须先通过 OneID 认证为在职国仪员工，才可进入既有的电脑列表、扫码配对与聊天看板界面；**不改动现有配对协议、不改动电脑 `hostId` 路由与既有聊天逻辑**。
  - **独立解耦登记**：在 `https://oneid.ciqtek.com` 注册独立应用 `appCode: ciqtek-zhiyu-dsh` 与独立 confidential client `ciqtek-zhiyu-dsh-mobile`，与现有知遇 Web（`ciqtek-zhiyu`）完全解耦，互不干扰。

---

## 2. 核心用户旅程（Happy Path）

```mermaid
flowchart LR
  A["打开手机 App (iOS / Android)"] --> B{"本地安全存储有有效网关会话?"}
  B -- 有 --> C["调用 /auth/me 校验(过期自动 /auth/refresh)"]
  C -- 有效 --> D["直接进入现有电脑列表 / 聊天看板"]
  C -- 失效/停用 --> E["进入 OneID 登录门禁页"]
  B -- 无 --> F{"本轮尚未静默尝试?"}
  F -- 是 --> G["发起 silent 事务 → 打开系统浏览器静默 SSO"]
  G -- 已登录 OneID --> H["HTTPS 回调验签 → 深链 dshbots://oneid 回 App → 换取会话"]
  H --> D
  G -- login_required --> E
  F -- 否 --> E
  E --> I["用户点击「使用国仪 OneID 登录」→ interactive 钉钉登录"]
  I --> H
```

---

## 3. 功能范围

### P0（必须交付）
1. **OneID 独立应用与 Confidential Client 登记（`oneid.ciqtek.com`）**
   - 清单：`.oneid/mobile-login.json`（`appCode: ciqtek-zhiyu-dsh`、`clientId: ciqtek-zhiyu-dsh-mobile`、`confidential`、`requirePkce: true`、`scopes: [openid, profile]`、`grantTypes: [authorization_code, refresh_token]`、精确回调 `https://zhiyu.ciqtek.com/dshbots-gw/auth/oneid/callback`）。
   - **验收标准**：`oneid_app.py plan` 经主人确认后执行 `apply --yes`，`verify` 通过，secret 仅写入 Git 忽略的 `0600` 本地文件并安全部署到网关环境变量。

2. **网关 OneID BFF 认证模块（复用 `services/relay-gateway/` + 既有 SQLite）**
   - 无需新增 Redis 或独立容器，直接复用网关现有 `node:sqlite` 增加 `oneid_transactions` 与 `mobile_sessions` 表；
   - 提供标准接口：
     - `POST /auth/oneid/start`（支持 `mode: silent | interactive`，服务端生成并加密存储 PKCE verifier、哈希 `state`、哈希 `pollToken`、`nonce`，返回 OneID 授权 URL）；
     - `GET /auth/oneid/callback`（一次性消费 `state`，换取 OneID Token，本地 JWKS RS256 严格验签 `iss`/`aud=ciqtek-zhiyu-dsh`/`token_use=access_token`/`nonce` 与用户 `active` 状态；成功或 `login_required` 均重定向回固定深链 `dshbots://oneid`，绝不接受外部指定 redirect）；
     - `POST /auth/oneid/exchange`（校验 `loginId + pollToken` 一次性换取网关签发的短期 Access Token + 轮换 Refresh Token，OneID 原始 Token 与 `clientSecret` 永不出后端）；
     - `GET /auth/me` / `POST /auth/refresh`（串行化刷新、防旧 Refresh Token 重放、同步刷新 OneID 72 小时滑动会话）；
     - `POST /auth/logout`（支持本地退出清理当前设备会话与撤销 Refresh Token；支持全局退出调用 OneID `POST /oauth2/logout` 撤销统一 `sid`）。
   - **验收标准**：Given 全套正负向单测（静默成功、Refresh 轮换、旧 Refresh 重放拦截、错误/过期/重放 state、`login_required`、错误 nonce/PKCE、停用用户拦截、本地与全局退出），When 运行 `npm test`，Then 100% 通过。

3. **Flutter 跨端移动 App OneID 登录门禁（`apps/mobile/` — iOS & Android）**
   - iOS (`Info.plist`) 与 Android (`AndroidManifest.xml`) 登记深链 scheme `dshbots://oneid`（同时兼容配对链接 `dshbots://pair`）；
   - 启动时恢复 `flutter_secure_storage` 会话 → 无会话先自动尝试 1 次静默登录（遇 `login_required` 立刻回落登录页绝不死循环）→ 展示简洁的国仪 OneID 登录门禁页（支持「加载中 / 等待浏览器完成登录 / 需交互登录 / 可恢复报错重试」4 态）；
   - 在现有「设置 / 更多」页展示当前登录的国仪员工姓名与账号状态，提供「退出登录（仅本设备）」与「全局退出（退出 OneID 统一会话）」，**本地退出不删除已配对的电脑列表**；
   - **验收标准**：Given 未登录打开 App，When 未完成 OneID 登录，Then 无法绕过门禁进入电脑列表/聊天页；When 完成 OneID 登录，Then 进入既有配对与聊天界面，重启 App 自动恢复登录态；退出后回到门禁页且不丢失已配对电脑；`flutter analyze`、`flutter test` 与 iOS/Android Release 打包全绿。

### Out of Scope（本阶段明确不做）
- 不改造多 HR 网关 `/h/:hostId/__dsh_bots/*` 的 `hostId` 归属绑定（纯登录门禁，保持解耦）；
- 不接入 OneID 通讯录目录、工作通知或同步触发；
- 不新增独立 Login Bridge 容器或 Redis。

---

## 4. 安全边界与红线
- `clientSecret`、PKCE `code_verifier`、OneID `access_token`/`refresh_token`/`id_token` **绝不进入** IPA/APK、Git、日志、URL 或聊天输出；
- 回调重定向目标写死为 `dshbots://oneid`，杜绝开放重定向漏洞；
- 停用员工（`status != active`）在登录、刷新、`/auth/me` 环节一律拒绝；
- 网关公网地址通过 `--dart-define=AUTH_BASE_URL=...` 参数化配置，保持开源/团队仓库零敏感硬编码。

---

## 5. 待主人确认事项（Gate 1 + OneID Plan 预览确认）
1. 确认本 PRD 范围（纯登录门禁、独立 `appCode: ciqtek-zhiyu-dsh`、复用 `relay-gateway` 做 BFF、跳过 Stage 1.5）；
2. 审阅下方 `oneid_app.py plan` 预览结果后，明确授权执行 `oneid_app.py apply --yes` 在 `https://oneid.ciqtek.com` 创建应用与 client。
