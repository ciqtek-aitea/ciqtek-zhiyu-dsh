# Tech Spec & AI Eval Plan：知遇 AI 招聘全栈整合平台（`ciqtek-zhiyu-dsh`）

- **对应 PRD**：`docs/01-prd.md`（Gate 1 已通过）
- **日期**：2026-12-08
- **审批状态**：已批准（Gate 2 通过，2026-12-08）

---

## 1. 技术栈选型与权衡

| 层级 | 选型 | 选型理由 | 备选方案及放弃原因 |
|---|---|---|---|
| 桌面端底座 & 插件 | DeepSeek Harness 极薄补丁（+169/-6）+ Cordis 插件 `@ciqtek/dsh-plugin-recruiting`（TS/React/Vitest）+ `@kadaliao/dsh-bots`（npm 依赖） | 已通过 109 单测 + 8 Eval + Visual QA 验证；不拷贝上游庞大源码，后续平滑升级 | Fork 整仓 DSH：维护成本过高且易与上游分叉 |
| 四平台协议引擎 | 外部独立仓库 `ciqtek-aitea/recruiting-skills`（引用，不复制） | 避免双份维护与版本漂移，保持单一事实源 | Submodule / Vendor 拷贝：更新繁琐、易串版 |
| 多 HR 公网中继网关 | **Node 24 + `ws` + `node:sqlite`**（`services/relay-gateway/`，含服务端 + 轻量客户端 Tunnel Agent） | 零重型数据库/C++ 编译依赖；单进程支持多 HR WSS 反向复用（REST + 25MB 文件 + SSE 流式），Docker 镜像可复用服务器已缓存的 `node:24`；支持 macOS/Windows/Linux 电脑且**无需向 HR 下发服务器 SSH 私钥** | 每人一条 SSH `-R` 隧道：需下发服务器 SSH 密钥且端口冲突难管理；FRP/NPS：需运维额外二进制且不好与 `dsh-bots` 鉴权/配对协议深度集成 |
| 跨端移动 App | **Flutter 3.50.1 / Dart 3.14**（`apps/mobile/`，MIT 开源 `dsh-bots/mobile` 增强） | 一套代码产出 iOS（`.app`/`.ipa`）与 Android（`.apk`）；已在本机跑通双端工具链与键盘/HTTPS 定制 | React Native / 原生双端重写：工期翻倍，收益低 |
| 部署与反代 | Docker Compose + Nginx 独立 snippet（如 `https://zhiyu.ciqtek.com/dshbots-gw/` 或独立子域名） | 与知遇主站路由完全隔离，一键回滚，复用现有 HTTPS TLS 1.3 证书 | 独立买新 ECS + 证书：增加运维与费用 |

---

## 2. 系统架构图

```mermaid
flowchart TB
  subgraph Mobile["HR 手机端 (iOS / Android · apps/mobile · 免 Tailscale)"]
    APP1["HR-A 手机 App"]
    APP2["HR-B 手机 App"]
  end

  subgraph Server["公司公网服务器 (Nginx + services/relay-gateway)"]
    NGX["Nginx TLS 1.3 反代<br/>/dshbots-gw/ (清 Cookie · 关缓冲 · 25MB)"]
    GW["Relay Gateway (Node 24 + ws + node:sqlite)<br/>路由: /h/:hostId/__dsh_bots/*<br/>WSS 入口: /agent/connect"]
    DB[("SQLite hosts 表<br/>hostId · scrypt(secret) · status")]
    NGX --> GW
    GW --- DB
  end

  subgraph MacA["HR-A 电脑 (DSH 本地构建)"]
    AG1["Tunnel Agent (WSS 出站长连)"]
    DSH1["DSH Desktop + dsh-bots (:7878)<br/>招聘总控 @zp + 四平台专员"]
    REC1["@ciqtek/dsh-plugin-recruiting<br/>27 原生工具 + 审阅台 + 四平台浏览器"]
    AG1 <--> DSH1
    DSH1 --- REC1
  end

  subgraph MacB["HR-B 电脑 (DSH 本地构建)"]
    AG2["Tunnel Agent (WSS 出站长连)"]
    DSH2["DSH Desktop + dsh-bots (:7878)"]
    AG2 <--> DSH2
  end

  APP1 -- "HTTPS + Bearer Token (HR-A)" --> NGX
  APP2 -- "HTTPS + Bearer Token (HR-B)" --> NGX
  AG1 -. "WSS 出站加密隧道 (hostId=hr-a)" .-> NGX
  AG2 -. "WSS 出站加密隧道 (hostId=hr-b)" .-> NGX
  REC1 -. "引用独立仓库" .-> SKILLS["ciqtek-aitea/recruiting-skills"]
```

---

## 3. 核心模块详细设计

### 3.1 一体化 Monorepo 目录契约（`ciqtek-zhiyu-dsh`）
```text
ciqtek-zhiyu-dsh/
├── README.md                          # 10 分钟团队上手与架构总览
├── .gitignore                         # 严防密钥、APK/IPA、SQLite、简历 PII 入库
├── .env.example                       # 全栈脱敏环境变量模板
├── patches/                           # DSH Desktop 极薄补丁 (+169/-6)
├── scripts/                           # apply-dsh-patch.sh / setup-recruiting-bots.mjs / security-audit.sh
├── packages/
│   └── dsh-plugin-recruiting/         # 27 原生工具 + 审阅台 + 109 单测 + 8 Eval
├── presets/
│   ├── zhiyu-recruiting/AGENTS.md     # 知遇招聘工作区规范模板
│   └── bots-team.json                 # 招聘总控 + 四平台专员人设与隔离配置
├── services/
│   └── relay-gateway/                 # 多 HR 统一路由公网网关 + Tunnel Agent + 管理 CLI + 测试
├── apps/
│   └── mobile/                        # Flutter iOS & Android 源码 (MIT, 保留上游 LICENSE)
├── deploy/
│   ├── nginx/dshbots-gateway.conf     # 参数化 Nginx snippet 模板
│   ├── docker/compose.yaml            # 网关容器编排模板
│   └── agent/                         # macOS launchd & Linux systemd 保活模板
└── docs/
    ├── 01-prd.md
    ├── 02-tech-spec.md
    ├── 03-verification-report.md
    ├── 04-release-checklist.md
    └── ...                            # 审阅台设计规范 / 移动端构建与发版手册
```

### 3.2 多 HR 统一路由公网网关协议（`services/relay-gateway/`）

#### 数据模型（`node:sqlite`）
- `hosts` 表：
  - `host_id TEXT PRIMARY KEY`（正则校验 `^[a-z0-9][a-z0-9_-]{1,31}$`，如 `hr-alice`）
  - `label TEXT NOT NULL`（展示名，如 `朱鹏的MacBook Air`）
  - `secret_hash TEXT NOT NULL`（`scrypt` 盐值哈希，不明文存储 `hostSecret`）
  - `disabled INTEGER NOT NULL DEFAULT 0`
  - `created_at INTEGER NOT NULL`
  - `last_seen_at INTEGER NOT NULL DEFAULT 0`

#### 管理员 CLI（零额外 Web 攻击面）
- `node src/cli.mjs issue --host-id hr-alice --label "Alice MacBook"` → 生成 32 字节高熵 `hostSecret`（仅打印一次），写哈希入 SQLite；
- `node src/cli.mjs revoke --host-id hr-alice` → 标记禁用并立即断开在线隧道；
- `node src/cli.mjs list` → 查看已注册 Host 列表与最近在线时间（脱敏无密钥）。

#### WSS 反向多路复用协议（Gateway ⟷ Tunnel Agent）
- **建连**：Agent 连接 `wss://<gateway>/agent/connect`，携带 `Authorization: Bearer <hostId>:<hostSecret>` 与 `X-Agent-Version: 1`；同一 `hostId` 新连接自动顶替旧僵死连接。
- **帧格式**（JSON 控制头 + Base64/二进制数据块，保证 SSE 逐块低延迟透传）：
  - Gateway → Agent：`{ t: "req_start", id, method, path, headers }`、`{ t: "req_chunk", id, b64 }`、`{ t: "req_end", id }`、`{ t: "req_abort", id }`
  - Agent → Gateway：`{ t: "res_start", id, status, headers }`、`{ t: "res_chunk", id, b64 }`、`{ t: "res_end", id }`、`{ t: "res_error", id, status, reason }`
  - 双向心跳：每 20s `ping/pong`，超时 3 次断连并触发 Agent 5s 指数退避自动重连。
- **Agent 上游转发目标**：优先读取本机 `dsh-bots` 的 `mobile.json` / Tailscale 监听器地址（默认 `http://100.x.y.z:7878` 或 `http://127.0.0.1:7878`，**并自动重写上游 `Host` 头以通过 `dsh-bots` 防 DNS 重绑定检查**）；同时支持 Agent 一键命令 `node src/agent.mjs pair` 直接生成面向该 HR 专属网关路径的 5 分钟一次性配对链接与终端二维码！

#### 网关 HTTP 接口契约
| Method & Path | 用途 | 响应模式 | 鉴权 |
|---|---|---|---|
| `GET /healthz` | 网关存活与在线 Host 计数（不暴露 hostId 列表） | JSON | 无 |
| `WS /agent/connect` | HR 电脑 Tunnel Agent 建连注册 | WebSocket | `Bearer <hostId>:<hostSecret>` |
| `ANY /h/:hostId/__dsh_bots/*` | 转发至对应 HR 电脑的 `dsh-bots`（REST / 文件上传 / SSE） | JSON / Stream / SSE | 透传 `dsh-bots` 原生一次性配对码或每手机 256-bit `Bearer Token` |

### 3.3 移动端多网关适配与去硬编码（`apps/mobile/`）
1. **通用网关配对协议（`core/pair_link.dart`）**：
   - 新增标准 URL 参数格式：`dshbots://pair?u=<url-encoded-base-url>&c=<code>&n=<name>`（例如 `u=https://your-gateway.example.com/dshbots-gw/h/hr-alice`）；
   - 向下 100% 兼容原版 `dshbots://pair?h=<ip-or-host>&p=<port>&c=<code>&n=<name>`；
   - **彻底移除所有个人硬编码**（移除个人 Tailscale IP 与个人域名硬编码重写），改由可选 `--dart-define=DEFAULT_GATEWAY_URL=...` 注入。
2. **子路径安全 URL 拼接（`core/api.dart` & `core/computer.dart`）**：
   - `Computer` 新增可选 `baseUrl` 字段（持久化存储）；
   - 修复 `Uri.resolve('/__dsh_bots/...')` 会吞掉 `/dshbots-gw/h/<hostId>` 子路径的问题：统一基于规范化 `baseUrl`（去末尾 `/`）拼接 `${baseUrl}/__dsh_bots/${path}`，所有头像/附件相对路径 `/__dsh_bots/...` 也自动挂到 `${baseUrl}` 下！
3. **双端打包标识参数化**：
   - iOS `PRODUCT_BUNDLE_IDENTIFIER` 与 Android `applicationId` 改为公司通用标识（默认 `cn.com.ciqtek.dshbots`，支持构建期覆盖，不留个人 Bundle ID 硬编码）。
4. **保留已验证的键盘收起修复**：`composer.dart` + `chat_page.dart` + `thread_page.dart` + `task_page.dart`。

### 3.4 AI 编排、模型路由与成本预估
- **编排模式**：`招聘总控 (@zp)`（主调度器，只做需求拆解、任务分发、汇总汇报）+ 4 个独立分平台专员（`@liepin` / `@boss` / `@zhilian` / `@job51`），每个派发任务在 `dsh-bots` 中开独立 `ticket-*` 会话，隔离上下文防膨胀。
- **模型路由**：沿用公司既有 CAS DeepSeek 模型配置（`deepseek-v4.1-flash` 等，1M 上下文窗口，无新增第三方 API 费用）。
- **新增基础设施成本**：**0 元/月**（多 HR 网关容器内存占用 ~40–60 MB，直接复用知遇服务器或公司现有 Docker 宿主机）。

---

## 4. 安全、限流与可观测性
- **双层隔离鉴权**：网关验 `hostSecret`（`scrypt` + `timingSafeEqual`）；业务接口由 HR 本机 `dsh-bots` 验 256-bit 每设备 Token，跨 `hostId` 零互通；
- **防滥用与防跨站**：Nginx 强清 `Cookie`，网关拒绝 `Origin` / `Sec-Fetch-Site` 浏览器跨站请求；单 IP 每分钟限流（300 req/min）、单 Host 最大并发流数（32）、单请求体上限 25 MB；
- **脱敏日志**：仅记录 `traceId`、`hostId`、HTTP 状态码与耗时，**绝不记录 Authorization、Cookie、配对码、消息正文或候选人数据**；
- **全仓提交前安全闸门（`scripts/security-audit.sh`）**：自动扫描禁止出现私钥头（`BEGIN .* PRIVATE KEY`）、Token、`.p8`、个人硬编码 IP/邮箱/真实候选人 PII。

---

## 5. Golden Eval & 自动化测试矩阵

| 用例 ID | 模块 | 类别 | 输入 / 场景 | 期望行为 / 通过标准 |
|---|---|---|---|---|
| G01 | Relay Gateway | 多租户正向 | `host-a` 与 `host-b` 同时连入，分别发 REST 请求 | 各自 100% 路由到对应上游，返回 200，互不干扰 |
| G02 | Relay Gateway | SSE 流式与取消 | 通过 `/h/host-a/__dsh_bots/events` 建立 SSE 长连并推送多条事件后客户端断开 | 逐帧实时到达（延迟 <100ms），断开后上游收到 `req_abort` 释放连接 |
| G03 | Relay Gateway | 二进制文件上传 | 通过网关 POST 2MB 图片载荷 | 字节 SHA-256 端到端完全一致 |
| G04 | Relay Gateway | 跨租户与越权隔离 | 无 Token / 错误 `hostSecret` / 跨 `hostId` / 带 `Origin` 头 | 全部返回 401/403，被吊销 `hostId` 立即断连拒绝 |
| G05 | Relay Gateway | 离线与重连降级 | `host-b` 断开后手机请求 `/h/host-b/...`，随后重连 | 离线期间返回 `503 host_offline`（不影响 `host-a`），重连后自动恢复 200 |
| M01 | Mobile Flutter | 网关子路径解析 | 解析 `dshbots://pair?u=https://zhiyu.ciqtek.com/dshbots-gw/h/hr-a&c=abc&n=Mac` | 正确保留 `/dshbots-gw/h/hr-a`，拼出 `.../h/hr-a/__dsh_bots/...` 且兼容旧 IP 格式 |
| M02 | Mobile Flutter | 键盘与双端构建 | `flutter analyze` + `flutter test` + `flutter build apk --release` + `flutter build ios --release` | 0 warning/error，双端 Release 包生成成功 |
| R01 | Recruiting Plugin | 既有全量回归 | Vitest 19 文件 109 单测 + 8 Golden Eval + Lint | 109/109 + 8/8 + 0 lint warning 全绿 |
| S01 | Repo Security | 敏感信息审计 | `scripts/security-audit.sh` 扫描全仓 | 0 密钥、0 个人硬编码、0 真实简历 PII、0 Cookie |

---

## 6. 里程碑拆分（Gate 2 通过后自主推进）

- **M1（骨架与已有资产整合）**：初始化 `ciqtek-zhiyu-dsh` Git 仓、迁移 `dsh-recruiting-suite`（补丁/插件/文档）、迁移去硬编码的 `apps/mobile`（MIT LICENSE）、编写 `presets/setup-recruiting-bots.mjs` 与 `README.md`。
- **M2（多 HR 公网中继网关研发）**：完成 `services/relay-gateway/`（服务端 + Tunnel Agent + 管理 CLI + 配对辅助 + 完整自动化测试 G01–G05 + `deploy/` 模板）。
- **M3（移动端多网关适配与双端构建）**：完成 `apps/mobile` 子路径 HTTPS 网关支持、单测 M01–M02、验证 `flutter build apk --release` 与 `flutter build ios --release`。
- **M4（全量三层验证 + 推送个人私仓）**：跑通插件 109 单测 + 8 Eval + 网关测试 + Flutter 测试 + 安全审计 `S01`，输出 `docs/03-verification-report.md`，推送到 `github.com/zhupeng0812-pixel/ciqtek-zhiyu-dsh`（Private）供主人验收；再输出 `docs/04-release-checklist.md` 等待 **Gate 3** 审批后发布团队仓与上线多 HR 网关！

---

## 7. 外部依赖与 Gate 2 确认项

- **需要主人准备的外部依赖**：
  - 开发与个人私仓阶段：**无需新增任何密钥或费用**（本机 `gh`、Node 24、Flutter 3.50、Xcode 26.6、Android SDK 36.1 均已就绪）；
  - 后续 Gate 3 上线多 HR 网关时：确认复用 `https://zhiyu.ciqtek.com/dshbots-gw` 还是分配独立子域名即可。
- **Gate 2 确认**：请确认以上多 HR 网关 WSS 反向复用架构、移动端去硬编码方案、评测矩阵与 M1~M4 里程碑；批准后我立刻进入 **Stage 3 自主全栈开发与验证**！
