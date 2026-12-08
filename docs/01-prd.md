# PRD：知遇 AI 招聘全栈整合平台（`ciqtek-zhiyu-dsh`）

- **版本**：v0.1
- **日期**：2026-12-08
- **形态**：[x] 可上线产品 Production MVP（团队化整仓整合 + 多 HR 公网中继网关 + 跨端移动 App）
- **审批状态**：已批准（Gate 1 通过，2026-12-08）
- **是否含用户界面（UI Flag）**：**复用既有定稿 UI，默认跳过 Stage 1.5**（桌面端沿用已完成三模型比稿与 Visual QA 的 Resume-First 招聘审阅台；移动端沿用 MIT 开源 `DSH Bots` 原生 Flutter 界面，仅在配对/连接页增加网关地址与自动路由支持，无新增页面视觉重设计；如主人希望重做移动端视觉，可在 Gate 1 提出以触发 Stage 1.5）

---

## 1. 背景与核心问题

- **目标用户**：国仪量子（CIQTEK）招聘团队（HRBP / 招聘专员 / 招聘负责人），每人一台个人工作电脑（macOS / Windows）+ 个人手机（iPhone / Android）。
- **核心痛点**：
  1. **仓库割裂、无法团队复用**：目前成果分散在本地 `dsh-recruiting-suite`（桌面端补丁与招聘插件）、`dsh-bots`（本地改过的 iOS/Android Flutter 工程）、知遇服务器手动部署的 Nginx snippet 与本机 `launchd` 隧道脚本中，团队成员无法一键拉库复现、协作维护或发版；
  2. **远程穿透仅支持单人单机**：当前知遇公网穿透（`https://zhiyu.ciqtek.com/__dsh_bots/` → `127.0.0.1:18788`）写死了单台 Mac 的端口与个人 IP，无法支持多位 HR 同时把各自电脑接入同一个公司网关；
  3. **移动端含个人硬编码 & 缺双端发版流程**：现有 Flutter 源码里硬编码了个人 Tailscale IP、个人 Bundle ID，尚未参数化与补齐 Android APK 标准化构建与团队发版链路。
- **为什么需要 AI（AI 杠杆点）**：
  - 以 DeepSeek Harness（DSH）为统一执行底座，通过 `@ciqtek/dsh-plugin-recruiting`（27 个原生招聘工具）与 `@kadaliao/dsh-bots`（1 个「招聘总控」+ 4 个分平台寻聘专员 Bot），实现跨猎聘/BOSS/智联/前程无忧的并行寻聘、简历全文自动归档、结构化初筛与手机端 4G/5G 随时调度。
- **成功标准（MVP 验收总览）**：
  1. 新仓库 `ciqtek-zhiyu-dsh` 结构清晰、零敏感信息泄露，先推送至主人个人私有仓库 `zhupeng0812-pixel/ciqtek-zhiyu-dsh`，通过全部构建/测试/安全审计后，经 Gate 3 批准再同步至团队仓库 `ciqtek-aitea`；
  2. 多 HR 公网中继网关（`services/relay-gateway/`）支持至少 N 台 HR 电脑同时注册接入、按 `hostId` 严格隔离路由、断线自动重连、单 HR 数据绝不越权互通；
  3. 同一套 Flutter 源码（`apps/mobile/`）可干净构建 **iOS（`.app`/`.ipa`）** 与 **Android（`.apk`）** 双端安装包，支持公司多 HR 网关 HTTPS 直连与键盘交互修复，且无个人硬编码；
  4. 新同事按 `README.md` 即可在 10 分钟内完成桌面端补丁挂载、`@kadaliao/dsh-bots` 安装、四平台专员初始化、连接 `ciqtek-aitea/recruiting-skills` 与手机扫码接入。

---

## 2. 核心用户旅程（Happy Path）

```mermaid
flowchart LR
  A["HR 电脑启动 DSH 本地构建"] --> B["本机 Tunnel Agent 自动连接公司网关"]
  B --> C["网关分配/校验专属 hostId 隧道"]
  C --> D["HR 打开 Bots → 生成带网关地址的一次性配对码"]
  D --> E["HR 手机 App (iOS / Android) 4G/5G 扫码配对"]
  E --> F{"通过网关 /h/:hostId/__dsh_bots/ 校验设备 Bearer Token"}
  F -- 通过 --> G["直达该 HR 本机 DSH 招聘总控 + 四平台专员"]
  F -- 拒绝 --> H["返回 401/403，零跨 HR 访问"]
```

---

## 3. 功能范围

### P0（MVP 必须交付）

1. **全新一体化 Monorepo 整仓整合（`ciqtek-zhiyu-dsh`）**
   - 统一目录结构：
     - `patches/` & `scripts/`：DSH Desktop 极薄补丁（+169/-6）与一键打补丁/构建/挂载脚本
     - `packages/dsh-plugin-recruiting/`：27 个原生招聘工具、四平台浏览器隔离互斥与 Resume-First 招聘审阅台
     - `presets/`：一键初始化「`招聘总控` + 四平台寻聘专员（猎聘/BOSS/智联/前程无忧）」脚本与知遇工作区 `AGENTS.md` 模板
     - `services/relay-gateway/`：多 HR / 多台电脑统一路由公网中继网关（服务端 + 客户端轻量 Tunnel Agent）
     - `apps/mobile/`：MIT 开源 Flutter 跨端 App 源码（完整 `ios/` + `android/`，保留上游 `LICENSE`）
     - `deploy/`：脱敏参数化的 Nginx / Docker Compose / `launchd` / `systemd` 部署模板
     - `docs/`：PRD、Tech Spec & Eval、验证报告、审阅台设计规范、团队上手与发布手册
   - 明确外部依赖边界：`recruiting-skills` 保留独立仓库（`ciqtek-aitea/recruiting-skills`）不复制源码；`@kadaliao/dsh-bots` 桌面插件通过 npm 依赖安装，不 vendor 其桌面源码。
   - **验收标准**：Given 全新克隆 `ciqtek-zhiyu-dsh`，When 执行目录核查与敏感信息扫描（零密钥/Token/Cookie/简历 PII/个人硬编码），Then 桌面端单测、插件构建、网关测试与 Flutter 静态分析全部通过。

2. **多 HR / 多台电脑统一路由公网网关（方案 B：`services/relay-gateway/`）**
   - 支持多位 HR 的电脑（macOS / Windows / Linux）通过客户端轻量 Agent 建立加密出站长连接（WSS 反向复用隧道）到同一个公司公网网关，无需在公司内网开入站端口、无需为每人手写 Nginx 规则、无需在手机装 Tailscale；
   - 按 `https://<gateway-domain>/h/<hostId>/__dsh_bots/...` 隔离路由每个 HR 的电脑，支持 HTTP REST、文件上传（<=25 MB）与 SSE 实时流式推送；
   - 严格双层鉴权：
     - **Host 接入层**：每台 HR 电脑使用独立 `hostId` + 高熵 `hostSecret`（或 OneID / 管理员签发的接入凭证）注册隧道，严禁冒充他人 `hostId`；
     - **手机访问层**：复用 `@kadaliao/dsh-bots` 原生一次性 5 分钟配对码与每手机 256-bit `Bearer Token`，网关仅透传对应 `hostId` 的流量，绝不缓存或串台；
   - 支持优雅重连（休眠唤醒自动恢复）、心跳检测、IP/Host 级速率限制、健康检查（`/healthz`）与在线 Host 状态查询（脱敏）。
   - **验收标准**：Given 网关同时接入 2 个模拟/真实 Host（`host-a` 与 `host-b`），When 客户端携带 `host-a` 有效 Token 请求 `/h/host-a/__dsh_bots/mobile/hello`，Then 仅转发至 `host-a` 返回 200；When 用 `host-a` Token 请求 `/h/host-b/...` 或无 Token 请求，Then 返回 401/403，且 `host-b` 断线时返回明确 502/503 不影响 `host-a`。

3. **iOS & Android 跨端移动 App 去硬编码与多网关适配（`apps/mobile/`）**
   - 清除所有个人硬编码（移除写死的个人 Tailscale IP、个人 Bundle ID 与硬编码域名），改为支持：
     - **通用 HTTPS 网关配对链接**（支持带子路径的完整网关 URL，如 `dshbots://pair?u=https://zhiyu.ciqtek.com/h/<hostId>&c=<code>&n=<name>`，同时向下兼容原版 Tailscale IP 与 SSH 连接）；
     - **编译期 `--dart-define` / 配置文件**控制应用 Bundle ID / Application ID 与默认网关模板；
   - 保留并回归验证 **iOS & Android 键盘收起修复**（点击空白、滑动列表、发送后自动收起）；
   - 验证 **iOS（`flutter build ios --release`）与 Android（`flutter build apk --release`）双端构建通过**，并在本阶段先打出一版可用 Android APK 发至主人钉钉实测。
   - **验收标准**：Given 执行 `flutter analyze`、`flutter test`、`flutter build apk --release` 与 `flutter build ios --release`，Then 0 报错且生成可安装 APK 与 iOS `.app`，单元测试覆盖网关子路径配对链接解析、原版 IP 链接兼容与键盘交互不回归。

4. **四平台寻聘团队预设自动化（`presets/`）**
   - 将当前已调通的「`招聘总控 (@zp)` + 四平台寻聘专员（`@liepin` / `@boss` / `@zhilian` / `@job51`）」整理为幂等初始化脚本（`scripts/setup-recruiting-bots.mjs`）+ `AGENTS.md` 模板，新 HR 安装后 1 条命令即可拥有完整团队。
   - **验收标准**：Given 一份全新 DSH Bots 实例，When 运行 `setup-recruiting-bots.mjs`，Then 自动创建/更新 1 个总控 + 4 个分平台专员及「四平台寻聘团队」，二次执行保持幂等不重复建 Bot。

5. **分阶段安全提交仓库（个人私有仓 → 团队仓）**
   - 阶段 A（开发验收）：推送到主人个人私有仓库 `github.com/zhupeng0812-pixel/ciqtek-zhiyu-dsh`（Private），完成全量代码、构建与安全自检；
   - 阶段 B（团队交付，需 Gate 3 再次明确确认）：经主人验收个人仓与全仓秘密扫描通过后，再推送/公开至团队组织仓库 `github.com/ciqtek-aitea/<repo>`。

### P1（上线后第一批迭代）
- 移动端锁屏推送中继（APNs / FCM 私有化部署与公司正式 Bundle ID 签名）
- 网关接入公司 OneID 自助签发 `hostSecret`（HR 扫码登录即可自助领取电脑接入凭证，无需管理员手动发凭证）
- GitHub Actions 自动化 CI（单测 + Android APK 自动构建归档）

### Out of Scope（本阶段明确不做）
- 不把上游 DeepSeek Harness 完整源码或 `ciqtek-aitea/recruiting-skills` 源码拷贝进新仓库；
- 不重做桌面端「招聘审阅台」或移动端 `DSH Bots` 视觉风格；
- 不在本阶段直接改动线上 `zhiyu.ciqtek.com` 生产网关（需等到 Stage 5 Gate 3 单独审批上线），也不在未经确认前把仓库设为 Public。

---

## 4. AI 能力契约与安全护栏（AI-Native & Security Spec）

- **AI 能力契约**：
  - **调度层（`招聘总控`）**：按平台拆分任务给 4 个独立专员会话（隔离上下文，防 Token 膨胀），汇总跨平台候选人对比与待拍板项；
  - **执行层（四平台专员）**：强制走 27 个原生工具，遵循「卡片宽召回 → 读完整在线简历全文 → 逐字 `sourceQuote` 证据溯源 → 每批 3~5 人分批落盘审阅台」。
- **人工介入边界（HITL）**：
  - AI 可自动执行：四平台只读核验、推荐/搜索翻页、读在线简历全文（前程无忧严格逐人串行；猎聘读全文前先查额度）、下载附件原件入审阅台、结构化初筛落盘；
  - 必须经人确认：大额商业扣点、下架正式岗位、知遇平台上传推送（策略 2 审阅台人工确认门禁）、风控/掉线重新扫码、网关上线与团队仓库公开（Gate 3）。
- **网关与仓库安全红线**：
  - **严禁提交任何敏感信息**：仓库零 `.p8`、零 SSH 私钥、零 `hostSecret`、零浏览器 Cookie、零真实候选人简历/联系方式；
  - **多 HR 严密隔离**：网关按 `hostId` 路由，单台电脑断线/异常不影响其他 HR；强制剥离知遇主站 `Cookie`，禁止浏览器 `Origin`/`Sec-Fetch-Site` 跨域请求。
- **异常与降级策略**：
  - HR 电脑休眠/断网时，网关立即返回结构化 `503 Host Offline`，手机端明确提示「电脑离线或已休眠」并在电脑恢复后 5 秒内自动重连；
  - 保留 Tailscale 直连与局域网 SSH 两种原生模式作为离线降级备份。

---

## 5. 待主人确认事项（Gate 1）

1. **新仓库命名**：先建在你个人账号下的私有仓名用 **`zhupeng0812-pixel/ciqtek-zhiyu-dsh`**（后续推团队仓用 `ciqtek-aitea/ciqtek-zhiyu-dsh`），这个名字是否满意？
2. **UI 流程确认**：本次复用既有定稿 UI（仅微调移动端配对链接解析以支持多 HR 网关路径），是否确认**跳过 Stage 1.5（三模型 UI 比稿）**，Gate 1 通过后直接进入 Stage 2（多 HR 网关技术架构与评测方案）？
3. **多 HR 网关接入方式偏好**：首版每台 HR 电脑的 `hostId` + `hostSecret` 凭证，采用 **「管理员脚本生成发给 HR（轻量零依赖，1 天可落地）」** 是否可以（OneID 自助签发放在 P1）？
4. **范围与边界**：以上 P0 / P1 / Out of Scope（含「先推个人私仓、经 Gate 3 终审再推团队公开仓」）是否认可？
