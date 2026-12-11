# Gate 3 发布与回滚清单：知遇故障哨兵闭环（Item #182）

> **安全红线**：本清单严禁写入任何真实 Webhook URL、Admin Token、主机密钥或 SSH 密码。所有敏感变量仅在目标宿主机通过 `chmod 600` 独立 `.env` 文件注入。

## 1. 发布前前置条件

- [ ] Gate 1 PRD（`docs/01-incident-sentinel-prd.md`）与 Gate 2 Tech Spec（`docs/02-incident-sentinel-tech-spec.md`）已获批准；
- [ ] Stage 4 验证报告（`docs/03-incident-sentinel-verification-report.md`）全部 5 项门禁为 PASS；
- [ ] 已在 Orca 创建专属 Bot **`知遇故障哨兵`** 并配置 `webhook.call` 自动化（`subject-from=body.incidentKey`），从 Orca UI 复制 Webhook URL 备用（切勿粘入 Git 或明文聊天日志）。

## 2. 公网中继网关环境变量说明（`services/relay-gateway`）

在网关宿主机现有 `chmod 600` 环境变量文件（如 `/etc/dshbots-gateway/gateway.env`）中追加以下变量：

| 环境变量 | 必填 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `ORCA_INCIDENT_WEBHOOK_URL` | 推荐 | 空（优雅降级仅落库） | Orca `知遇故障哨兵` `webhook.call` 回调地址（含签名 Token，严格保密） |
| `INCIDENT_HOST_OFFLINE_GRACE_MS` | 否 | `600000`（10 分钟） | 托管 HR 主机断连宽限毫秒数，超时仍离线则触发 `host_offline` |
| `INCIDENT_ACTIVE_HOURS` | 否 | `08:30-21:30` | `Asia/Shanghai` 工作时段窗口，窗口外自动抑制关机离线告警 |
| `INCIDENT_ADMIN_TOKEN` | 否 | 空（接口返回 404） | 管理员查询 `GET /incidents/recent` 的 Bearer Token（≥32 位随机串） |

> **Nginx 零改动**：现役 `deploy/nginx/dshbots-gateway.conf` 中 `location ^~ /dshbots-gw/` 已透传所有子路径，`/dshbots-gw/incidents/report` 无需修改 Nginx 配置。

## 3. 公网中继网关部署步骤（需 Gate 3 批准）

1. 记录当前网关代码 Commit SHA 与数据库备份：
   ```bash
   cd /opt/ciqtek-zhiyu-dsh
   git rev-parse HEAD > /tmp/dshbots-gw.prev.sha
   cp /data/dshbots-gateway/hosts.sqlite /data/dshbots-gateway/hosts.sqlite.bak.$(date +%Y%m%d%H%M%S)
   ```
2. 拉取合并后的目标分支并在容器侧运行网关单测自检：
   ```bash
   git pull --ff-only origin main
   docker run --rm -v "$PWD/services/relay-gateway:/app:ro" -w /app node:24-alpine \
     node --test --no-warnings test/*.test.mjs
   ```
3. 确认宿主机 `0600` env 文件已写入 `ORCA_INCIDENT_WEBHOOK_URL` 等变量后，重启网关容器：
   ```bash
   docker compose -f deploy/docker/compose.yaml --env-file /etc/dshbots-gateway/gateway.env up -d --force-recreate relay-gateway
   ```
4. 部署后冒烟验证：
   ```bash
   curl -fsS http://127.0.0.1:18788/healthz
   # 验证无鉴权报障被 401 拦截（预期 HTTP 401）
   curl -s -o /dev/null -w "%{http_code}\n" -X POST http://127.0.0.1:18788/incidents/report \
     -H 'Content-Type: application/json' -d '{"source":"auto","category":"smoke"}'
   ```
   检查容器启动日志包含 `incidentsWebhook=true` 且无任何 Webhook URL 明文泄漏。

## 4. DSH 桌面端插件热挂发布步骤（需 Gate 3 批准）

1. 本地构建 `packages/dsh-plugin-recruiting`（Node v24）：
   ```bash
   cd packages/dsh-plugin-recruiting && npm run build
   ```
2. 先在主力机执行现有热挂脚本 `scripts/mount-plugin-into-dsh.sh` 验证侧栏底部出现「报障反馈」入口并实测一键提交，确认 `知遇故障哨兵` 10 秒内触达 Orca `Needs you` 与钉钉私聊双保险；
3. 灰度验证无误后，再推广至其余已纳管 HR 电脑（无需修改各台 HR 机 `dshbots-relay.env`）。

## 5. 回滚预案

### 网关秒级回滚
1. 若需仅临时关闭 Webhook 转发（保留本地 SQLite 审计与中继主业务）：
   清空 `/etc/dshbots-gateway/gateway.env` 中 `ORCA_INCIDENT_WEBHOOK_URL` 并重建容器即可，中继主业务 0 中断。
2. 若需完整代码回滚：
   ```bash
   cd /opt/ciqtek-zhiyu-dsh
   git checkout "$(cat /tmp/dshbots-gw.prev.sha)"
   docker compose -f deploy/docker/compose.yaml --env-file /etc/dshbots-gateway/gateway.env up -d --force-recreate relay-gateway
   ```
   > `incidents` 表为独立增量表，零改动 `hosts` 与 `oneid` 表结构，回滚旧版镜像可直接兼容既有 SQLite 数据库。

### 桌面端插件回滚
- 切回上一已验证发布 Commit 重新执行 `npm run build` 与 `scripts/mount-plugin-into-dsh.sh` 覆盖挂载即可；`.workbench/incident-queue/` 为可选本地脱敏目录，不影响旧版插件运行。
