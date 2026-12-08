# 移动端 OneID 登录门禁 — 发布检查单（Stage 5 / Gate 3）

> 本检查单用于 **Gate 3 生产发布审批**。未经主人明确批准，不执行线上 BFF 部署、密钥注入、公开仓推送或对外下发安装包。

---

## 1. 发布内容与目标

1. **OneID 应用登记（已完成并验证）**
   - 声明文件：`.oneid/mobile-login.json`（`appCode: ciqtek-zhiyu-dsh`、`clientId: ciqtek-zhiyu-dsh-mobile`、Confidential + PKCE）。
   - 校验结果：`oneid_app.py verify` 已通过（`ok: true`）。
   - 密钥存放：仅保存在本机 `0600` 忽略文件 `.secrets/oneid-mobile.env`（未进入 Git、未入文档）。
2. **公网网关 OneID BFF 上线目标**
   - 目标服务：`dshbots-relay-gateway`（反代路径 `https://zhiyu.ciqtek.com/dshbots-gw`，端口隔离于既有单机隧道与知遇 Web 业务）。
   - 上线变更：更新 `services/relay-gateway/src/{oneid.mjs,gateway.mjs,server.mjs}`；在宿主机以 `chmod 600` 独立 env 文件注入 `ONEID_*` 环境变量并重建网关容器。
   - **零影响保证**：不改动既有单机 `/__dsh_bots/` 隧道，不改动知遇 Web `/` 与 `/m/`，不改动 `/h/:hostId/__dsh_bots/*` 配对路由协议。
3. **代码仓库同步**
   - 个人私仓（`origin`: `zhupeng0812-pixel/ciqtek-zhiyu-dsh`）：提交前已推入待审。
   - 团队公开仓（`team`: `ciqtek-aitea/ciqtek-zhiyu-dsh`）：**待 Gate 3 批准后推送**。
4. **移动端安装包下发**
   - **Android**：已使用 `--dart-define=AUTH_BASE_URL=https://zhiyu.ciqtek.com/dshbots-gw` 编译 arm64 Release APK（`31.5 MB`，SHA-256 `fc75adf057f618d10a317d9aea62d962e8950c12b2dcc843b1ebdf81ff5b4b1e`）；待 BFF 线上就绪后通过钉钉发送给主人。
   - **iOS**：使用相同 `--dart-define=AUTH_BASE_URL=https://zhiyu.ciqtek.com/dshbots-gw` 进行真机签名编译并通过临时 OTA / 数据线安装（若本机签名钥匙串处于锁定状态，将提示主人解锁；OTA 验收完成后立即下线清理）。

---

## 2. 生产环境变量键名清单（严禁写入真实值）

| 键名 | 说明 |
| :--- | :--- |
| `ONEID_ISSUER` | OneID 发行方地址（`https://oneid.ciqtek.com`） |
| `ONEID_APP_CODE` | 独立应用编码（`ciqtek-zhiyu-dsh`） |
| `ONEID_CLIENT_ID` | Confidential Client ID（`ciqtek-zhiyu-dsh-mobile`） |
| `ONEID_CLIENT_SECRET` | 来自 `0600` 密钥文件的客户端密钥 |
| `ONEID_REDIRECT_URI` | `https://zhiyu.ciqtek.com/dshbots-gw/auth/oneid/callback` |
| `ONEID_SESSION_SECRET` | 独立生成的 32 字节随机密钥（用于 AES-256-GCM 加密服务端托管的 OneID 凭据） |

---

## 3. 上线后冒烟验收项

1. `GET https://zhiyu.ciqtek.com/dshbots-gw/healthz` 返回 `200` 且 `{"ok":true,"onlineHosts":...,"oneidEnabled":true}`。
2. `POST https://zhiyu.ciqtek.com/dshbots-gw/auth/oneid/start`（`{"mode":"interactive"}`）返回 `200` 且 `authorizeUrl` 指向 `https://oneid.ciqtek.com/...` 并包含 `client_id=ciqtek-zhiyu-dsh-mobile`、`code_challenge_method=S256`、`nonce`、`state`。
3. 回归验证既有知遇 Web 与单机隧道接口状态码无变化。
4. 真机安装带 OneID 门禁的 Android APK / iOS App：验证未登录阻断、钉钉 OneID 登录自动回调进入 App、More 页展示当前员工姓名、本地退出保留已配对电脑。

---

## 4. 回滚方案

1. **快速关闭服务端 OneID BFF**：移除容器 `ONEID_CLIENT_SECRET` 环境变量并 `docker compose up -d --force-recreate`，网关立即回退为 `oneidEnabled: false`（原有 `/h/:hostId/__dsh_bots/*` 通道不受任何影响）。
2. **代码与镜像回滚**：回退网关容器源码目录到前一提交 SHA 并重启容器；SQLite 新增表（`oneid_transactions`、`mobile_sessions`）与 `hosts` 表完全隔离，回滚无需破坏数据迁移。
3. **移动端回滚**：重装不带 `AUTH_BASE_URL` 构建参数的版本（如 v1.0.1 原包）即可恢复无门禁形态，且用户本机已配对电脑数据完全兼容。
