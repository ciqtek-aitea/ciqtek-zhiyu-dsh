# Stage 4 验证报告：知遇故障哨兵闭环（Item #182）

## 1. 验证环境与工具链

- **Node.js 运行时**：`v24.14.1`（对齐生产网关 `node:24-alpine` 与 DSH Host 运行时）
- **仓库分支**：`zhupeng0812-pixel/implement-item-182`
- **宿主机隔离证明**：全量测试前后比对真实 `~/.local/state/boss-operations/session.json` 与 `~/.local/state/zhilian-operations/session.json` 的 `mtime`、字节数及 `SHA-256`，100% 一致、零修改。

## 2. 自动化门禁结果汇总

| 门禁项 | 执行命令 | 结果 | 详情 |
| :--- | :--- | :--- | :--- |
| 插件构建 | `npm run build` (`packages/dsh-plugin-recruiting`) | PASS | `tsc` 编译通过；`dist/client.js` (640.1 kB) + `dist/recruiting.css` (104.1 kB) |
| 严格 Lint | `npm run lint` (`eslint . --max-warnings 0`) | PASS | 0 errors, 0 warnings |
| 插件全量单测 | `npx vitest run` (`packages/dsh-plugin-recruiting`) | PASS | **46/46 文件通过，297/297 用例通过**（含新增 `incident-reporter.test.ts` 9 项） |
| 网关全量单测 | `node --test --no-warnings services/relay-gateway/test/*.test.mjs` | PASS | **13/13 用例通过**（含新增 `incidents.test.mjs` I01–I05，0 残留句柄） |
| 仓库安全审计 | `bash scripts/security-audit.sh` | PASS | **0 findings**（全部安全红线通过） |

## 3. 核心需求覆盖矩阵

### M1：公网中继网关（`services/relay-gateway/src/incidents.mjs`）
- **I01 鉴权与防护**：缺失/错误密钥返回 `401`，吊销主机有效凭证返回 `403 (host_revoked)`，>64 KB 返回 `413`，超单机限流返回 `429`。
- **I02 去重与手动直通**：自动故障生成 `auto:<hostId>:<category>:<platform>:<errorCode>`，30 分钟冷却内重复上报仅递增 SQLite `occurrences` 与 `last_seen_at`、不重复触发 Webhook；冷却过期后重新触发；手动报障生成 `manual:<hostId>:<uuid>` 0 冷却即时转发（同时验证 `Bearer` 与 `Basic` 鉴权与 `GET /incidents/recent` 管理员鉴权）。
- **I03 服务端二次脱敏**：深度剥离 `cookie/token/secret/password/authorization/wt2/bst/stoken/resumeText/messages/phone/mobile/email/credential` 等键，正则清洗手机号/邮箱/JWT/Bearer/内联凭据并截断超长字符串 ≤500 字符；未配置 `INCIDENT_ADMIN_TOKEN` 时 `GET /incidents/recent` 返回 `404`。
- **I04 Webhook 韧性与零密钥日志**：5xx 自动单次重试成功；未配置 `ORCA_INCIDENT_WEBHOOK_URL` 时正常落库并返回 `webhookDelivered: false, reason: "webhook_not_configured"`；日志永不输出 `webhookUrl`。
- **I05 主机离线守护**：宽限期内重连自动取消告警；工作时段（`08:30-21:30 Asia/Shanghai`）超时离线触发 `gateway_offline` / `host_offline`；夜间静默窗自动抑制；`gateway.close()` 清理全部定时器无进程挂起。

### M2：DSH 插件自动发现 + 手动报障 API + 嵌入式 UI（`packages/dsh-plugin-recruiting/`）
- **双层强脱敏红线**：验证 15+ 敏感键剥离与手机号/邮箱/JWT/Bearer/Basic/API Key/内联凭据/长 Base64 块 100% 拦截，总载荷强制 ≤32 KB。
- **4 类自动触发器**：
  1. 工具/CLI 契约与执行异常（`ToolArgsError`、`ENOTFOUND`、`CLI_NOT_FOUND`、非零异常退出），并明确排除 `BOT_JOB_WRITE_DISABLED`、`CHANNEL_CONFLICT_ACTIVE_TASK`、`HTTP_404`、`*_FULL_RESUME_REQUIRED_BEFORE_GREET`、`ZHIYU_AUTH_REQUIRED`；
  2. `tickets.json` 增量监听：严格不重放启动前历史失败任务，仅上报启动后新增失败；
  3. 四平台 `platform-stop.json` 存在性跃迁（`absent -> present`）：风控暂停定级 `p0`，纯会话过期定级 `p1`；
  4. 写锁/未决请求卡死：真实 `NodeCliRunner` 触发 `UNRESOLVED_REQUESTS` 即时上报 + 死 PID 残留 `.lock`（>2 分钟）巡检上报（存活 PID 不误报）。
- **本地 30 分钟冷却与非阻塞容错**：同指纹 30 分钟内仅发一次，网络异常静默捕获绝不阻断招聘主流程。
- **手动一键报障与离线兜底**：`POST /api/recruiting/incidents/report` 在线直通携带主机凭证并返回温和中文确认；离线时脱敏写入 `.workbench/incident-queue/`（`0600` 权限）并返回温和提示。
- **嵌入式 UI**：`IncidentReportModal` 渲染 3 个速选标签（`卡顿或无响应`、`登录/发不出消息`、`其他异常`）、可选 1 行文本框、默认勾选脱敏诊断复选框与提交按钮；挂载于 `bots-panel-bridge.ts` 侧栏底部，完全遵循深/浅色 CSS 变量，零新增 Bot 工具（`@xs` 禁用列表无任何影响）。

## 4. 待 Gate 3 审批后执行的线上项（本阶段未触碰生产）

- 未推送至 `origin` / `team` 远端；
- 未部署至公网中继网关服务器；
- 未改动 `/Applications/DeepSeek Harness.app` 或 `~/.dsh/profiles/desktop`。
