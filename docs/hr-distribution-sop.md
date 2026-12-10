# 知遇 DSH 新机分发标准作业规程（HR Distribution SOP）

> **强制规范**：每次向新的 HR 设备（或存量 HR 设备升级重装）分发知遇 AI 招聘 Desktop（DSH）时，**必须完整执行以下全部 4 项标准动作**，缺一不可。
>
> **安全红线**：本文档及所有下发脚本严禁写入真实密钥、内网/公网 IP 或个人本机绝对路径；所有示例均使用 `<gateway-host>`、`hr-<name>`、`<HOST_SECRET>` 与 `$HOME` / `~` 占位符。

---

## 分发清单总览（4 项必做）

| 序号 | 标准动作 | 验收标准 |
|---|---|---|
| 1 | 零配置安装包部署与 `bootstrap-hr-desktop.mjs` 引导 | 旧版 `.app` 与 `cordis.patch.yml` 已备份；未触碰运行中的 Codex / Chrome；插件与 CLI 挂载完成 |
| 2 | Bot 团队分类自动分组核验 | 调度者 1（`@zp`，无 `team`）+ 知遇全流程招聘团队 5（`@liepin`/`@boss`/`@zhilian`/`@job51`/`@beisen`，`team: "team"`）生效 |
| 3 | 知遇多 HR 公网手机中继一站式配置（强制必做） | 独立 `hr-<name>` 凭证写入 `0600 dshbots-relay.env`、`relay-agent` 开机自启、`mobile/hello` 返回 `401` |
| 4 | 收尾验收（DSH UI + 手机扫码） | `Bots → ⚙️ 设置 → 手机` 卡片绿灯显示「公网中继在线 · `hr-<name>`」，手机端 Android / iOS 扫码直连成功 |

---

## 动作 1：零配置安装包部署与 `bootstrap-hr-desktop.mjs` 引导

### 1.1 安全前提与部署前备份
- **严禁触碰目标机上正在运行的 Codex、Chrome 或其他业务工作进程**，部署过程仅操作 DSH Desktop 自身。
- **严禁覆盖或修改 `~/.dsh/profiles/desktop/.credentials.yaml`** 及用户既有会话/凭据。
- 安装新版 `.app` 之前，先备份旧版应用（如存在）与 `cordis.patch.yml`：

```bash
TS="$(date +%Y%m%d-%H%M%S)"
BACKUP_DIR="$HOME/.dsh/backups/hr-upgrade-${TS}"
mkdir -p "$BACKUP_DIR"

# 1) 备份旧版 DeepSeek Harness.app（若已安装）
if [ -d "/Applications/DeepSeek Harness.app" ]; then
  ditto "/Applications/DeepSeek Harness.app" "$BACKUP_DIR/DeepSeek Harness.app"
fi

# 2) 备份 cordis.patch.yml（若已存在）
if [ -f "$HOME/.dsh/profiles/desktop/cordis.patch.yml" ]; then
  cp -p "$HOME/.dsh/profiles/desktop/cordis.patch.yml" "$BACKUP_DIR/cordis.patch.yml"
fi
```

### 1.2 部署零配置安装包并执行引导
1. 退出旧版 DSH Desktop（仅退出 DSH 自身，不影响 Codex / Chrome），挂载新版零配置 DMG 并将 `DeepSeek Harness.app` 拖入 `/Applications/`。
2. 首次启动 DSH 会自动触发内置的 `bootstrap-hr-desktop.mjs`；如需在终端显式执行或强制刷新引导（例如升级覆盖场景），运行：

```bash
BUNDLE_DIR="/Applications/DeepSeek Harness.app/Contents/Resources/bundled-recruiting-suite"
node scripts/bootstrap-hr-desktop.mjs \
  --bundle-dir "$BUNDLE_DIR" \
  --dsh-home "$HOME/.dsh" \
  --profile desktop \
  --home "$HOME" \
  --force
```

引导脚本将自动幂等完成：
- 将 `@ciqtek/dsh-plugin-recruiting`（含内置四平台 CLI 与预设）实体目录落盘至 `~/.dsh/profiles/desktop/.local-plugins/dsh-plugin-recruiting`（位于 profile 目录内部，确保 Node ESM 从真实路径向上一层自然解析 `~/.dsh/profiles/desktop/node_modules/` 下的 `zod` 等依赖），并将 `~/.dsh/profiles/desktop/node_modules/@ciqtek/dsh-plugin-recruiting` 创建为指向该本地目录的符号链接；同时安装/保留 `@kadaliao/dsh-bots`；
- 将 `~/.dsh/profiles/desktop/package.json` 中的 `dependencies["@ciqtek/dsh-plugin-recruiting"]` 统一写入 `"file:./.local-plugins/dsh-plugin-recruiting"`（自动无损升级存量 `"0.1.0"`，彻底杜绝用户在 DSH 插件市场点更新时触发 `pnpm 404` 刷丢 `@kadaliao/dsh-bots`），确认 `dsh.profile.bundles` 同时包含 `@ciqtek/dsh-plugin-recruiting` 与 `@kadaliao/dsh-bots`（`0600` 权限保存），并写入 `cordis.patch.yml`（保留用户已有配置）；
- 初始化招聘工作区 `AGENTS.md`、`~/.local/share/zhiyu-workbench/.workbench/config.json` 与 `~/.local/bin/zhiyu-update-cli`；
- 写入 6 位招聘 Bot 及团队分组元数据。

快速核验本地 `file:` 协议与符号链接（防止插件市场更新 404 回归）：

```bash
ls -ld "$HOME/.dsh/profiles/desktop/.local-plugins/dsh-plugin-recruiting" \
       "$HOME/.dsh/profiles/desktop/node_modules/@ciqtek/dsh-plugin-recruiting"
node -e '
const fs = require("node:fs");
const pkg = JSON.parse(fs.readFileSync(process.env.HOME + "/.dsh/profiles/desktop/package.json", "utf8"));
console.log("recruiting dep:", pkg.dependencies?.["@ciqtek/dsh-plugin-recruiting"]);
console.log("bots dep:", pkg.dependencies?.["@kadaliao/dsh-bots"]);
console.log("bundles ok:", ["@ciqtek/dsh-plugin-recruiting", "@kadaliao/dsh-bots"].every((b) => (pkg.dsh?.profile?.bundles || []).includes(b)));
'
```

---

## 动作 2：Bot 团队分类自动分组核验

引导完成后，确认「**调度者 1 + 知遇全流程招聘团队 5**」分组已在 `~/.dsh/cache/bots/bots.json` 与 `~/.dsh/cache/bots/settings.json` 中正确落盘：

1. **`bots.json` 核验要点**：
   - `@zp`（招聘总控）：`role === "primary"` 且**不带 `team` 字段**；
   - `@zhilian`、`@liepin`、`@boss`、`@job51`、`@beisen`（5 位专员）：`role === "bot"` 且默认归入 `team: "team"`（若用户此前已显式将某专员移入其他自定义 `teamId`，保留其自定义归属不覆盖）。
2. **`settings.json` 核验要点**（无损合并，保留既有 `memory` / `tickets` / `topics` / 其他自定义团队）：
   - `dispatcher` 为 `"router"`；
   - `teams.team` 存在且包含：
     - `name`: `"知遇全流程招聘团队"`
     - `tagline`: `"猎聘、BOSS直聘、智联招聘、前程无忧四平台专职寻聘 + 北森全流程推动（入库/转阶段/约面/Offer）团队，由 @zp 招聘总控统一调度。"`
     - `color`: `"#24473c"`
     - `custom`: `true`
     - `at`: 保留已有时间戳（新建时为当前毫秒时间戳）。

快速命令行核验：

```bash
node -e '
const fs = require("node:fs");
const path = require("node:path");
const base = path.join(process.env.HOME, ".dsh", "cache", "bots");
const bots = JSON.parse(fs.readFileSync(path.join(base, "bots.json"), "utf8")).bots || [];
const settings = JSON.parse(fs.readFileSync(path.join(base, "settings.json"), "utf8"));
console.log("dispatcher:", settings.dispatcher);
console.log("teams.team:", settings.teams?.team);
for (const h of ["zp", "zhilian", "liepin", "boss", "job51", "beisen"]) {
  const b = bots.find((x) => x.handle === h);
  console.log(`@${h}:`, b ? { role: b.role, team: b.team ?? null } : "MISSING");
}
'
```

如 DSH 已启动且需同步刷新 6 位 Bot 的人设、技能与团队分组，可先干跑再写入：

```bash
node scripts/setup-recruiting-bots.mjs --dry-run
node scripts/setup-recruiting-bots.mjs --profile desktop
```

---

## 动作 3：知遇多 HR 公网手机中继一站式配置（强制必做）

> 每台 HR 电脑都必须接入知遇多 HR 公网中继，确保 HR 手机在 4G/5G 环境下**免 Tailscale** 一键扫码直连本机 DSH。

### 3.1 在公网中继网关签发该机独立凭证
登录中继网关管理环境，为该设备签发唯一的 `hr-<name>` 凭证（`hostSecret` 仅在签发时展示一次，请立即安全写入目标机并勿留存于聊天记录或代码仓）：

```bash
# 在中继网关服务目录下执行（使用管理员维护的 SQLite 路径）
node services/relay-gateway/src/cli.mjs issue \
  --host-id hr-<name> \
  --label "<HR 姓名 / 设备简称>"
```

### 3.2 在 HR 目标机写入 `0600` 权限的环境文件
创建 `~/.local/share/zhiyu-workbench/.workbench/dshbots-relay.env` 并锁定 `0600` 权限：

```bash
mkdir -p "$HOME/.local/share/zhiyu-workbench/.workbench"
chmod 700 "$HOME/.local/share/zhiyu-workbench/.workbench"

cat > "$HOME/.local/share/zhiyu-workbench/.workbench/dshbots-relay.env" <<'EOF'
TUNNEL_GATEWAY_WS_URL=wss://<gateway-host>/dshbots-gw/agent/connect
TUNNEL_PUBLIC_BASE_URL=https://<gateway-host>/dshbots-gw
TUNNEL_HOST_ID=hr-<name>
TUNNEL_HOST_SECRET=<HOST_SECRET>
EOF

chmod 600 "$HOME/.local/share/zhiyu-workbench/.workbench/dshbots-relay.env"
```

> **重要提醒**：`TUNNEL_PUBLIC_BASE_URL` **必须填写网关根地址 `https://<gateway-host>/dshbots-gw`，不要在末尾拼接 `/h/<hostId>`**。插件在 `readRelayEnv()` 中虽已内置防御性剥离清洗（防止拼出双层 `/h/<hostId>/h/<hostId>`），仍请严格按根地址规范填写。

### 3.3 部署 `relay-agent` 与开机自启 LaunchAgent（macOS）
1. 将 `services/relay-gateway`（含 `src/agent.mjs`、`src/protocol.mjs` 及运行依赖 `ws`）部署到目标机固定目录（例如 `$HOME/.local/share/zhiyu-workbench/relay-agent/`）。
2. 参考仓库模板 [`deploy/agent/com.ciqtek.dshbots-agent.plist.example`](../deploy/agent/com.ciqtek.dshbots-agent.plist.example) 生成用户级 LaunchAgent（如 `$HOME/Library/LaunchAgents/com.ciqtek.dshbots-relay-agent.plist`），确保：
   - `RunAtLoad` = `true`、`KeepAlive` = `true`；
   - 启动时读取 `$HOME/.local/share/zhiyu-workbench/.workbench/dshbots-relay.env`（不要把明文密钥硬编码进共享模板或提交到任何仓库）；
   - 标准输出/错误日志重定向至 `$HOME/.local/share/zhiyu-workbench/.workbench/relay-agent.log` 便于排障。
3. 加载并启动 LaunchAgent：

```bash
PLIST="$HOME/Library/LaunchAgents/com.ciqtek.dshbots-relay-agent.plist"
launchctl bootout "gui/$(id -u)" "$PLIST" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
launchctl kickstart -k "gui/$(id -u)/com.ciqtek.dshbots-relay-agent"
```

### 3.4 端到端链路核验
先确保目标机 DSH Desktop 已启动且 Bots 本地手机服务在线，随后执行以下两项探测：

```bash
# 1) 探测该机公网路由：预期返回 HTTP 401（unauthorized）
#    - 401/200：反向 WSS 隧道已端到端打通至本机 dsh-bots 手机端口
#    - 503：网关可达，但本机 relay-agent 当前离线（请检查 LaunchAgent 与日志）
curl -i "https://<gateway-host>/dshbots-gw/h/hr-<name>/__dsh_bots/mobile/hello"

# 2) 核验网关健康状态与当前在线主机数
curl -sS "https://<gateway-host>/dshbots-gw/health"
```

---

## 动作 4：收尾验收（DSH UI + 手机端扫码直连）

在 HR 目标机上完成以下最终核对后，方可交付使用：

1. **Bots 分组验收**：打开 DSH Desktop 左侧 `Bots` 面板，确认顶部为调度者 `@zp`（招聘总控），下方折叠/分组展示「**知遇全流程招聘团队**」（含 `@liepin`、`@boss`、`@zhilian`、`@job51`、`@beisen` 共 5 位专员）。
2. **公网手机直连卡片验收**：进入 `Bots → ⚙️ 设置 → 手机`，确认：
   - 「**知遇公网手机直连（免 Tailscale）**」卡片在浅色与深色主题下文字、状态徽标与按钮均清晰可读；
   - 状态徽标绿灯显示 **`公网中继在线 · hr-<name>`**。
3. **手机端扫码直连验收**：
   - 点击「**生成手机配对二维码**」，展示 5 分钟单次有效二维码与配对链接（链接中的 `u=` 参数仅含单层 `https://<gateway-host>/dshbots-gw/h/hr-<name>`）；
   - 使用 HR 手机（Android / iOS）打开知遇 / DSH Bots App，在 4G/5G 网络下直接扫码完成配对；
   - 确认桌面端「已配对手机」列表实时新增该手机设备，且手机端能正常打开对话与校准台（重启电脑端 DSH 后保持自动重连）。
