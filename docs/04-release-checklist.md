# 发布准备与上线清单（Stage 5 Release Checklist — Gate 3）：`ciqtek-zhiyu-dsh`

- **日期**：2026-12-08
- **审批状态**：待审批（Gate 3）

---

## 1. 本次待审批的 2 项生产/对外发布动作

### 动作 A：推送至团队 GitHub 仓库（`github.com/ciqtek-aitea/ciqtek-zhiyu-dsh`）
- **前置核验（已完成）**：
  - `scripts/security-audit.sh` 全仓 0 告警；
  - 个人私有仓 `zhupeng0812-pixel/ciqtek-zhiyu-dsh` 已推送并可供主人先复核代码、Commit 历史与目录；
  - 外部依赖 `ciqtek-aitea/recruiting-skills` 保持独立引用，未拷贝任何私有业务数据、Cookie 或候选人简历；
  - 保留上游 MIT 开源声明（`apps/mobile/UPSTREAM_LICENSE`）。
- **待确认可见性**：团队仓库设为 **`Private`（仅 `ciqtek-aitea` 成员可见，推荐）** 还是 **`Public`（全网公开）**？

### 动作 B（可选）：上线多 HR 公网中继网关到公司服务器（`<ZHIYU_SERVER_HOST>`）
- **部署目标**：公司知遇服务器（SSH 凭据由运维本地管理，不入库），容器目录 `/data/dshbots-gateway/`，独立 Nginx snippet `/etc/nginx/snippets/zhiyu-dsh-locations-bots-gw.conf`
- **对外地址**：`https://<gateway-domain>/dshbots-gw`（默认复用现有知遇 HTTPS 域名）
- **生产环境变量键名（无明文）**：
  - 服务端：`GATEWAY_HOST`, `GATEWAY_PORT`, `GATEWAY_DB_PATH`, `GATEWAY_MAX_BODY_BYTES`, `GATEWAY_RATE_LIMIT_PER_MIN`, `GATEWAY_MAX_STREAMS_PER_HOST`
  - HR 客户端：`TUNNEL_GATEWAY_WS_URL`, `TUNNEL_PUBLIC_BASE_URL`, `TUNNEL_HOST_ID`, `TUNNEL_HOST_SECRET`, `TUNNEL_LOCAL_DSH_PORT`
- **鉴权与护栏**：`scrypt` + `timingSafeEqual` 校验 `hostSecret`、强清 `Cookie`、拒绝 `Origin`/`Sec-Fetch-Site` 跨站请求、IP 限流 300 req/min、单 Host 并发流上限 32、单请求体上限 25 MB。
- **平滑过渡与回滚**：
  - 上线新多 HR 网关 `/dshbots-gw/` 与现有单机 `/__dsh_bots/` **完全隔离互不影响**（旧通道保持可用，待主人手机切到新网关验证通过后再下线旧单机隧道）；
  - 一键回滚：`rm -f /etc/nginx/snippets/zhiyu-dsh-locations-bots-gw.conf && nginx -t && systemctl reload nginx && docker compose -f /data/dshbots-gateway/compose.yaml down`。

---

## 2. Gate 3 审批确认项
1. 审阅个人私有仓 `zhupeng0812-pixel/ciqtek-zhiyu-dsh` 后，是否批准推送到 **`ciqtek-aitea/ciqtek-zhiyu-dsh`**（并明确选择 `Private` 还是 `Public`）？
2. 是否同步批准将多 HR 公网中继网关部署到 `https://zhiyu.ciqtek.com/dshbots-gw` 并为你的 Mac 签发首个 `hostId`？
