# Item #423 单仓发布与 6/6 HR Mac 顺序纯热挂清单（Gate 3 Runbook）

> **关联文档**：
> - [docs/03-item-423-verification.md](docs/03-item-423-verification.md)
>
> **发布边界声明**：
> - 本次为 **`ciqtek-zhiyu-dsh` 单仓精准缺陷修复**（`packages/dsh-plugin-recruiting` 插件 Host/Shared 逻辑与测试）；
> - **零 `recruiting-skills` 改动**（不更新 `vendor/recruiting-skills/`，不升级外部 CLI）；
> - **零引力波（Gravity Wave）节点触碰**（不触碰任何引力波机器与配置）；
> - **零移动端发布**（`apps/mobile/` 严格 `0 bytes` diff，无需构建或分发 `DSH Bots` App）；
> - **零远端提成服务器触碰**（不触碰 `47.111.167.219` / `commission.ciqtek.com`）；
> - **零 DSH 补丁 / 中继网关 / 工具 Schema 改动**（`patches/`、`services/relay-gateway/`、`package.json`、`package-lock.json`、`guard-policy.ts`、`dsh-plugin.ts`、`channel-coordinator.ts`、`node-cli-runner.ts` 严格 `0 bytes` diff；工具总数与 `@xs tools.deny` 严格维持 `59/59`）；
> - **无需重建 DMG**（6/6 国仪 CIQTEK HR Mac 全程直连局域网顺序纯热挂 `dist/`）。

---

## 1. Gate 3 签核前必查门禁

- [ ] **Owner 明确批准 Gate 3 推送与灰度上线**（未经批准严禁任何 `git push` 或 HR Mac 变更）。
- [ ] **单仓验证全绿（Node `v24.14.1`）**：
  - `npm run build`（0 errors）· `npm run lint`（0 warnings）· 全量 Vitest `110/110`（`706/706`）+ 独立 `cli-timeout-termination` `9/9` · Golden Eval `116/116`（含 `E-340-03`、`E-387 8/8`、`E-404 10/10`）· `beisen-offer 7/7` · `security-audit.sh 0 findings`。
  - 本机工作区严格只读复核通过（`2026-12-18` 推知遇 `19 -> 3`、审阅台新增 `558 -> 93`、读简历 `955 -> 301`，`index.json` 0 字节写入）。
- [ ] **零触碰守卫**：`patches/`、`services/relay-gateway/`、`apps/mobile/`、`package.json`、`package-lock.json`、`guard-policy.ts`、`dsh-plugin.ts`、`vendor/recruiting-skills/`、`channel-coordinator.ts`、`node-cli-runner.ts` 严格 `0 bytes` diff；零个人主目录路径、零密钥/PII。

---

## 2. Step A — `ciqtek-zhiyu-dsh` 双远端推送（Owner 批准后执行）

1. 将本地验证通过的 Item #423 提交线性 rebase 至最新 `main`（无冲突，因已避开 `channel-coordinator.ts` 与 `node-cli-runner.ts`），并以 `--ff-only`（**NO `--force`**）合并至 `main`。
2. 在 Node `v24.14.1` 下执行 `npm run build` 确认构建产物 `dist/` 最新。
3. 双推 **`origin/main`** 与 **`team/main`**（跳过 `recruiting-skills`、引力波、移动端与 `47.111.167.219`）。

---

## 3. Step B — 6/6 国仪 CIQTEK HR Mac 直连局域网严格顺序纯热挂

> **传输与操作硬红线**：
> - 全程严格采用 **公司内网直连 SSH** 逐台串行热挂（**ZERO `zhiyu-jump` 中转、ZERO `/tmp` 暂存、严禁并发重启**），**上一台全部只读验收通过后方可推进下一台**。
> - 每台切换前**必须等待活跃 `recruit-(boss|zhilian|liepin|51job).mjs` 进程自然退出**，严禁强杀写操作进程制造 `account.lock`。
> - 严禁改写 `cordis.patch.yml`、CAS 项目 Key、Electron ASAR、`bots.json`、`account-bot-bindings.json`、任何平台登录 Cookie/Session 或 SQLite 账本；严禁触碰 `47.111.167.219` 与引力波节点。

### 3.1 准确车队分组与主机红线（6/6 CIQTEK HR Macs）

| 顺序 | 主机标识 / 使用人 | 分组与 `disabledPlatforms` | 公司直连局域网地址 | 单机红线与专项验收重点 |
| :---: | :--- | :--- | :--- | :--- |
| **1** | **Local Owner Mac**（金丝雀） | **Group A**（`[]`） | Local workstation | 首台灰度验证；重启后核验 `@zp` `recruit_local_ledger_summary` 日报当日推知遇/审阅台新增/读简历准确无虚高，且历史 `push-transactions` `pushedAt` 自动回填且不刷新旧 `updatedAt` |
| **2** | **陈锦 Neo** | **Group B**（`["liepin","51job"]`） | `ai001@172.16.198.214` | 严保 Group B `["liepin","51job"]`、CAS Key、手机端配对、`@xs 59/59` 与原 `sessionId` |
| **3** | **宗莹 Neo** | **Group B**（`["liepin","51job"]`） | `ciqtek-002@172.16.197.111` | 严保 Group B `["liepin","51job"]`、CAS Key、手机端配对、`@xs 59/59` 与原 `sessionId` |
| **4** | **韦笑兰 Neo-2** | **Group B**（`["liepin","51job"]`） | `weixiaolan@172.16.197.208` | 严保 Group B `["liepin","51job"]`、CAS Key、手机端配对、`@xs 59/59` 与原 `sessionId` |
| **5** | **传感 Neo** | **Group A**（`[]`） | `chuangan@172.16.196.226` | **传感红线**：严保 **Group A `disabledPlatforms: []`**、`schedule.json`、`liepin-ledger.sqlite`、`platform-stop.json`、`com.ciqtek.ac-keepawake` 完整无损 |
| **6** | **蔡梦晴·供应链 Neo** | **Group B**（`["liepin","51job"]`） | `weixiaolan@172.16.196.74` | **供应链红线**：严保 Group B `["liepin","51job"]`、4 账号专属 Bot 与 `account-bot-bindings.json` 完整无损 |

### 3.2 单机顺序纯热挂操作步骤（每台按序执行）

1. **检查并等待活跃 CLI 进程自然结束**：
   ```sh
   pgrep -af 'recruit-(boss|zhilian|liepin|51job)\.mjs' || true
   ```
2. **建立 `0700` 私有备份快照（严禁 `/tmp`）**：
   ```sh
   umask 077
   BACKUP_DIR="$HOME/.dsh/backups/pre-item423-20261218"
   PLUGIN_DIR="$HOME/.dsh/profiles/desktop/.local-plugins/dsh-plugin-recruiting"
   mkdir -p "$BACKUP_DIR" && chmod 700 "$BACKUP_DIR"
   cp -a "${PLUGIN_DIR}/dist" "${BACKUP_DIR}/dist"
   ```
3. **直连局域网原子热挂 `dist/`**：
   - 将 Node `v24.14.1` 构建的 `packages/dsh-plugin-recruiting/dist/` 经直连内网原子替换至目标机 `${PLUGIN_DIR}/dist`（无需触碰 `vendor/` 或 `cli-runtime/`）；
   - **不修改** `cordis.patch.yml`、`bots.json`、`account-bot-bindings.json`、CAS Key 与任何平台会话文件。
4. **干净重启 DSH Desktop（保留 `DARWIN_USER_TEMP_DIR`）**：
   - 执行 `bash scripts/launch-dsh-clean.sh`（或按主机既定带 `DARWIN_USER_TEMP_DIR` 的重启流程重启）。

### 3.3 单机上线后只读健康探针（全部通过方可推进下一台）

| # | 验收项 | 预期结果 |
| :---: | :--- | :--- |
| 1 | `dist/` 产物校验 | `dist/index.js`、`dist/client.js`、`dist/recruiting.css` SHA-256 与本次构建一致 |
| 2 | DSH Core & Bridge 存活 | `http://127.0.0.1:7878` 返回 **`401`**；`RecruitingMobileBridge` 端口返回 **`401`/`200`** |
| 3 | Group A / B 与 `@xs 59/59` 零漂移 | Group A（Owner Mac、传感 `172.16.196.226`）严格 `disabledPlatforms: []`；Group B 4 机（`172.16.198.214` / `172.16.197.111` / `172.16.197.208` / `172.16.196.74`）严格 `["liepin","51job"]`；`@xs tools.deny = 59/59` |
| 4 | Item #423 专项验收 | 重启后 `talent-pool/index.json` 中历史 `succeeded` 条目具备真实 `pushedAt` 且旧 `updatedAt` 不再被批量刷新至当日；`@zp` 每日总账中当日推知遇/审阅台新增/读简历与当日真实操作一致 |

---

## 4. 秒级无损回滚命令（Instant Rollback）

> 说明：`CandidatePushState.pushedAt`、`PushTransaction.pushedAt` 与 `zhiyuPushedCumulative` 均为向后兼容可选字段，零 SQLite Schema 变更，回滚绝不损坏任何业务数据。

```sh
# 1. 确认无活跃写操作 CLI 后退出 DSH Desktop
pgrep -af 'recruit-(boss|zhilian|liepin|51job)\.mjs' || true

# 2. 从 0700 私有备份原子恢复 dist/
BACKUP_DIR="$HOME/.dsh/backups/pre-item423-20261218"
PLUGIN_DIR="$HOME/.dsh/profiles/desktop/.local-plugins/dsh-plugin-recruiting"
rm -rf "${PLUGIN_DIR}/dist.rollback_tmp" \
  && cp -a "${BACKUP_DIR}/dist" "${PLUGIN_DIR}/dist.rollback_tmp" \
  && mv "${PLUGIN_DIR}/dist" "${PLUGIN_DIR}/dist.failed_item423" \
  && mv "${PLUGIN_DIR}/dist.rollback_tmp" "${PLUGIN_DIR}/dist" \
  && rm -rf "${PLUGIN_DIR}/dist.failed_item423"

# 3. 保留 DARWIN_USER_TEMP_DIR 干净重启 DSH Desktop 并复核 127.0.0.1:7878=401
```

---

## 5. 执行追踪表（Gate 3 批准后逐台勾选）

| 阶段 / 节点 | 分组 | `0700` 备份 | 活跃 CLI 等待 | 原子热挂 `dist/` | 只读健康探针 | 状态 |
| :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| `ciqtek-zhiyu-dsh`（`origin` + `team` `main`） | — | — | — | [ ] | [ ] | 待 Gate 3 批准 |
| 1. Local Owner Mac（金丝雀） | Group A `[]` | [ ] | [ ] | [ ] | [ ] | 待代码推送 |
| 2. 陈锦 Neo（`172.16.198.214`） | Group B | [ ] | [ ] | [ ] | [ ] | 待金丝雀通过 |
| 3. 宗莹 Neo（`172.16.197.111`） | Group B | [ ] | [ ] | [ ] | [ ] | 待前序通过 |
| 4. 韦笑兰 Neo-2（`172.16.197.208`） | Group B | [ ] | [ ] | [ ] | [ ] | 待前序通过 |
| 5. 传感 Neo（`172.16.196.226`） | Group A `[]` | [ ] | [ ] | [ ] | [ ] | 待前序通过 |
| 6. 蔡梦晴·供应链 Neo（`172.16.196.74`） | Group B | [ ] | [ ] | [ ] | [ ] | 待前序通过 |
