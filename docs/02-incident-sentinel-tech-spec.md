# Stage 2 技术方案与评测计划（Gate 2）：知遇故障哨兵全链路闭环

## 1. 系统架构与数据流（零新增 HR 端密钥、复用现役公网网关）

```text
[HR 电脑 DSH Desktop (`dsh-plugin-recruiting`)]
  ├─ 自动监听 (0 确认): Tool/CLI 报错 | tickets.json 失败 | platform-stop.json | 写锁/未决请求
  ├─ 手动入口: 侧栏底部极简「报障反馈」按钮 + 轻量弹窗 (3 个速选标签 + 可选一句话)
  └─ IncidentReporter: 强脱敏 (≤32KB) + 本地 30 分钟冷却去重 + 离线队列兜底
          │ HTTPS POST /dshbots-gw/incidents/report (复用 dshbots-relay.env 主机凭证)
          ▼
[公网中继网关 `services/relay-gateway` (`zhiyu.ciqtek.com/dshbots-gw`)]
  ├─ 校验 HostStore 凭证 (401/403) + 体积限制 (≤64KB) + 单机限流 (30次/分) + 服务端二次脱敏
  ├─ SQLite `incidents` 表幂等落盘 + 故障指纹 30 分钟冷却去重 (手动报障 0 冷却直通)
  ├─ 在线监测: 托管主机工作时段 (08:30-21:30 Asia/Shanghai) 连续离线 ≥10 分钟触发 `host_offline`
  └─ HTTPS POST → `ORCA_INCIDENT_WEBHOOK_URL` (0600 环境变量，8s 超时 + 1次 5xx 重试)
          │
          ▼
[Orca 专属 Bot `知遇故障哨兵` (`webhook.call`, `subject-from=body.incidentKey`)]
  ├─ 阶段 1 (≤10 秒): 双保险触达主人手机
  │    ├─ Orca 生成/更新高优先级 `Needs you` 待办项
  │    └─ 本机 `dws` 钉钉单聊私发主人 4 行精简告警 (设备/现象/初诊/回 Orca 处置)
  └─ 阶段 2 (保守稳妥 HITL 铁律):
       ├─ 仅允许 100% 只读排查 (已登记 SSH 设备只读 doctor/状态/日志)
       └─ 严禁任何未经主人点击确认的写操作 (清锁/重启/改配置/改代码/发消息)
```

## 2. 核心模块与 API 契约

### 2.1 客户端 `packages/dsh-plugin-recruiting/`

- `src/host/services/incident-reporter.ts`：
  - 统一载荷结构：`{ schemaVersion: 1, source: 'auto' | 'manual', severity: 'p0' | 'p1' | 'info', category: 'bot_task_failed' | 'tool_contract_error' | 'write_lock_stuck' | 'platform_stop' | 'manual_feedback', platform?, errorCode?, summary, userNote?, occurredAt, diagnostics: { appVersion, pluginVersion, platformStops, lockCounts, lockPresence, recentFailedTicketCodes, relayConfigured } }`；
  - **双层强脱敏**：键名黑名单（`cookie/token/secret/password/authorization/wt2/bst/stoken/resumeText/messages/phone/mobile/email/credential`）+ 值正则清洗（手机号/邮箱/JWT/Bearer/Basic/API Token/内联凭据/长 Base64 块），单字段 ≤ 500 字符，总 JSON ≤ 32 KB，0 钥匙串调用、0 招聘平台外网请求；
  - **4 类自动触发接入点**：
    1. `NodeCliRunner` 执行观察者 + `dsh-plugin.ts` 工具 `catch` 旁路（严格排除 `BOT_JOB_WRITE_DISABLED`、`CHANNEL_CONFLICT_ACTIVE_TASK`、正常 `404` 等策略守卫与忙等提示）；
    2. `tickets.json` 轻量增量监听（启动基线屏蔽历史失败，仅上报启动后新增失败任务）；
    3. 四平台 `platform-stop.json` 存在性跃迁检测（`absent -> present`，区分风控 `p0` 与纯会话过期 `p1`）；
    4. CLI `UNRESOLVED_REQUESTS` / `ACCOUNT_LOCK_PRESENT` / `EXTERNAL_ACTION_UNKNOWN` 即时捕获 + 残留死 PID `.lock` 文件（>2 分钟）巡检；
  - **手动报障接口**：`POST /api/recruiting/incidents/report`，0 冷却直通网关，离线或未配置中继时写入 `.workbench/incident-queue/` 脱敏文件并返回温和中文提示。
- 前端轻量组件：`src/client/components/IncidentReportModal.tsx` + `src/client/lib/bots-panel-bridge.ts` 侧栏底部极简「报障反馈」入口（完全沿用现役 CSS 变量，支持深/浅色双主题，不新增任何 Bot 工具）。

### 2.2 网关 `services/relay-gateway/`

- 新增 `src/incidents.mjs` 并挂载到 `src/gateway.mjs`：
  - `POST /incidents/report`：复用 `parseAgentAuth`（兼容 `Basic`）+ `HostStore.verify`，无效凭证返回 `401`，已吊销主机返回 `403`，超 `64 KB` 返回 `413`，超 `30 次/分` 返回 `429`；
  - `GET /incidents/recent`：管理员只读查询，由可选 `INCIDENT_ADMIN_TOKEN` 保护（未配置时返回 `404`，Token 错误返回 `401`）；
  - SQLite `incidents` 表（自动幂等 `CREATE TABLE IF NOT EXISTS`，零破坏存量 `hosts` / `oneid` 表）；
  - 主机离线守护定时器：监听 WS 断开与心跳超时，默认宽限期 `INCIDENT_HOST_OFFLINE_GRACE_MS=600000`（10 分钟），工作时段 `INCIDENT_ACTIVE_HOURS=08:30-21:30`（`Asia/Shanghai`），重连即取消，`gateway.close()` 全量清理定时器；
  - Nginx `/dshbots-gw/` 现役配置已全量透传，**零改 Nginx**。

## 3. 安全护栏、成本与风险权衡

- **隐私零泄露**：客户端 + 网关双层脱敏；永不记录 `ORCA_INCIDENT_WEBHOOK_URL` 或任何主机密钥；
- **零业务干扰**：客户端自动上报全异步非阻塞、5 秒超时静默失败；
- **防告警风暴**：客户端 + 网关双层 30 分钟指纹冷却 + Orca `subject-from` 折叠 + 夜间关机静默窗。

## 4. 三层验证计划

- **工程单测**：客户端 `tests/incident-reporter.test.ts` + 网关 `test/incidents.test.mjs`；
- **安全专项**：15+ 敏感键与正则样本 100% 拦截，`scripts/security-audit.sh` 0 findings，Vitest 沙箱对宿主机真实 `~/.local/state` 零触碰；
- **端到端发布前验收**：按 `docs/04-incident-sentinel-release-checklist.md` 在 Gate 3 审批后逐项验证。
