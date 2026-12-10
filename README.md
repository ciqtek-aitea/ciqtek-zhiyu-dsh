# 知遇 AI 招聘全栈平台（`ciqtek-zhiyu-dsh`）

国仪量子（CIQTEK）AI 原生四平台招聘工作台完整整合仓库，涵盖 **DeepSeek Harness 桌面端极薄二开 + 27 个原生招聘工具与 Resume-First 审阅台 + 四平台 Bot 团队预设 + 多 HR 统一路由公网中继网关 + iOS/Android 跨端移动 App**。

> 底层四平台协议 CLI 引擎独立维护于 [`ciqtek-aitea/recruiting-skills`](https://github.com/ciqtek-aitea/recruiting-skills)；桌面端多 Bot 团队插件通过 npm 安装 [`@kadaliao/dsh-bots`](https://www.npmjs.com/package/@kadaliao/dsh-bots)。

---

## 目录结构

| 目录 | 说明 |
|---|---|
| `patches/` & `scripts/` | DeepSeek Harness Desktop 极薄补丁（+169/-6 行，四平台独立浏览器分区）与一键构建/挂载/安全审计脚本 |
| `packages/dsh-plugin-recruiting/` | `@ciqtek/dsh-plugin-recruiting` 标准 Cordis 插件（27 个原生招聘工具、四平台单向同步互斥、Resume-First 招聘审阅台） |
| `presets/` | 知遇招聘工作区 `AGENTS.md` 模板与「`招聘总控 (@zp)` + 四平台寻聘专员」幂等初始化预设 |
| `services/relay-gateway/` | **多 HR / 多台电脑统一路由公网中继网关**（Node 24 + `ws` + `node:sqlite`，WSS 反向复用隧道 + Tunnel Agent + 管理 CLI） |
| `apps/mobile/` | 跨端移动 App（Flutter iOS + Android，基于 MIT 开源 `kadaliao/dsh-bots/mobile`，增强多 HR HTTPS 网关直连与键盘收起） |
| `deploy/` | 参数化的 Nginx 反代、Docker Compose、macOS `launchd` 与 Linux `systemd` 运维模板 |
| `docs/` | PRD（`01-prd.md`）、Tech Spec & Eval（`02-tech-spec.md`）、验证报告（`03-verification-report.md`）、发布清单（`04-release-checklist.md`）、**HR 新机分发 SOP（[`hr-distribution-sop.md`](docs/hr-distribution-sop.md)）** 与审阅台规范 |

---

## 快速上手（10 分钟）

### 1. 准备外部协议引擎依赖
```bash
git clone https://github.com/ciqtek-aitea/recruiting-skills.git ../recruiting-skills
```

### 2. 安装与验证招聘插件
```bash
cd packages/dsh-plugin-recruiting
npm install
npm test
npm run eval
npm run build
```

### 3. 挂载 `@kadaliao/dsh-bots` 并初始化四平台寻聘团队
1. 在你的 DSH Desktop profile 中安装 `@kadaliao/dsh-bots` 并启动 DSH；
2. 复制 `presets/zhiyu-recruiting/AGENTS.md` 到你的招聘工作区并替换 `${RECRUITING_SKILLS_DIR}`；
3. 一键幂等初始化「招聘总控 + 四平台专员」：
   ```bash
   node scripts/setup-recruiting-bots.mjs --profile desktop
   ```

### 4. 部署多 HR 公网中继网关（手机 4G/5G 免 Tailscale 直连）
```bash
cd services/relay-gateway
npm install
npm test

# 管理员为每位 HR 签发独立接入凭证（仅输出一次密钥）
node src/cli.mjs issue --host-id hr-alice --label "Alice MacBook"

# 启动网关（推荐通过 deploy/docker/compose.yaml + deploy/nginx/dshbots-gateway.conf 部署）
GATEWAY_PUBLIC_BASE_URL=https://your-gateway.example.com/dshbots-gw node src/server.mjs
```

在 HR 电脑端启动轻量 Tunnel Agent 并生成 5 分钟一次性手机配对链接：
```bash
TUNNEL_GATEWAY_WS_URL=wss://your-gateway.example.com/dshbots-gw/agent/connect \
TUNNEL_PUBLIC_BASE_URL=https://your-gateway.example.com/dshbots-gw \
TUNNEL_HOST_ID=hr-alice \
TUNNEL_HOST_SECRET=<管理员下发的密钥> \
node services/relay-gateway/src/agent.mjs
```

### 5. 构建移动端 App（iOS & Android）
```bash
cd apps/mobile
flutter pub get
flutter test

# Android Release APK
flutter build apk --release

# iOS Release (需配置你自己的 Apple Developer Team ID)
flutter build ios --release
```

### 6. HR 新设备标准分发流程（必读）
每次向 HR 新电脑分发或升级知遇 DSH，请严格按照 [**HR 新机分发标准作业规程（`docs/hr-distribution-sop.md`）**](docs/hr-distribution-sop.md) 执行全部 4 项动作（零配置部署与备份 → Bot 团队 1+5 分组核验 → 多 HR 公网手机中继一站式配置 → UI 绿灯与手机扫码验收）。

### 7. 提交前安全自检
```bash
bash scripts/security-audit.sh
```
