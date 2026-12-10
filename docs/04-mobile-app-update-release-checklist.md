# 移动端内置应用更新机制 · Stage 5 上线与回滚清单

- **分支**：`feat/mobile-app-update`
- **关联事项**：Orca Item #121

## 1. 上线变更范围（零 Nginx 改动、零 Docker 卷改动、零停机破坏）
1. **代码合入与推仓**：将 `feat/mobile-app-update` 合入 `main`，同步推送私仓 `origin/main` 与团队公开仓 `team/main`（`ciqtek-aitea/ciqtek-zhiyu-dsh`）；
2. **知遇公网网关升级（`/data/dshbots-gateway/`）**：
   - 先备份现有 `/data/dshbots-gateway/app` 到 `/data/dshbots-gateway/backup-app-update-<ts>.tar.gz`；
   - 同步 `services/relay-gateway/src/{app-update,gateway,server}.mjs` 至 `/data/dshbots-gateway/app/src/`；
   - 创建 `/data/dshbots-gateway/state/releases/{android,ios}`（复用既有 `/state` 挂载，无需修改 `compose.yaml` 卷挂载或 Nginx 配置）；
   - 重启容器 `docker compose -f /data/dshbots-gateway/compose.yaml restart`（约 2 秒重连，既有 `hosts.sqlite` 与 `oneid.env` 零修改）。
3. **线上健康与安全冒烟**：
   - `GET https://zhiyu.ciqtek.com/dshbots-gw/healthz` -> `200 {"ok":true,"oneidEnabled":true,...}`；
   - 未鉴权 `GET https://zhiyu.ciqtek.com/dshbots-gw/app/version?platform=ios` -> `401 ONEID_SESSION_REQUIRED`；
   - 伪造票据 `GET https://zhiyu.ciqtek.com/dshbots-gw/app/download/bad.sig/a.apk` -> `403 INVALID_TICKET`。
4. **新版安装包与首次发版**：
   - 打包带应用内更新能力的 `v1.2.0 (build 7)`（Android arm64 APK + 签名 iOS IPA），通过 `scripts/publish-mobile-release.sh` 发布到 `/data/dshbots-gateway/state/releases/`，供真机验证「以后一键更新」体验（同时清理 Item #116 的临时 OTA）。

## 2. 环境变量清单（仅键名，不含任何密钥）
- `APP_RELEASES_DIR`（可选，默认 `<dirname(GATEWAY_DB_PATH)>/releases`，Docker 内自动为 `/state/releases`）
- `APP_UPDATE_TICKET_SECRET`（可选，默认基于 `ONEID_SESSION_SECRET` 做域隔离 HMAC 派生）
- `APP_UPDATE_PUBLIC_BASE_URL`（可选，默认由 `ONEID_REDIRECT_URI` 自动推导为 `https://zhiyu.ciqtek.com/dshbots-gw`）

## 3. 一键回滚方案
```bash
# 在知遇服务器执行：恢复旧版 app 源码并重启容器（不影响既有 hosts.sqlite / oneid.env）
rm -rf /data/dshbots-gateway/app
tar -xzf /data/dshbots-gateway/backup-app-update-<ts>.tar.gz -C /data/dshbots-gateway
docker compose -f /data/dshbots-gateway/compose.yaml restart
```
