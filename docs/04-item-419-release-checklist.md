# Item #419 双仓上线发布与 6/6 HR Mac 顺序热挂清单（Gate 3 Runbook）

> **关联文档**：
> - [docs/03-item-419-verification.md](docs/03-item-419-verification.md)
>
> **发布边界声明**：
> - 本次为**双仓精准缺陷根治（Track 1 `recruiting-skills` CLI + Track 2 `ciqtek-zhiyu-dsh` Host/Plugin 与离线 `vendor/recruiting-skills`）**；
> - **零移动端发布**（`apps/mobile/` 严格 `0 bytes` diff，无需构建或分发 `DSH Bots` App）；
> - **零远端提成服务器触碰**（不触碰 `47.111.167.219` / `commission.ciqtek.com`）；
> - **零中继网关与 DSH 补丁改动**（`patches/`、`services/relay-gateway/`、`package.json`、`guard-policy.ts`、`dsh-plugin.ts` 严格 `0 bytes` diff；工具总数与 `@xs tools.deny` 维持 `59/59`）；
> - **无需重建 DMG**（国仪 6/6 HR Mac 全程直连局域网顺序纯热挂；引力波在线节点仅做纯 CLI 原子升级，严禁触碰其 CAS/DSH 配置）。

---

## 1. Gate 3 签核前必查门禁

- [ ] **Owner 明确批准 Gate 3 推送与灰度上线**（未经批准严禁任何 `git push`、HR Mac 变更或引力波节点变更）。
- [ ] **双仓基线与验证全绿（Node `v24.14.1`）**：
  - Track 1（`recruiting-skills` `444bfe89c645dcc847e9ad8c1def28bd71252b7d`）：`npm test 1505/1505` · `test:contract 33/33` · `test:browser 13/13` · `test:liepin-browser 2/2` · `npm run check 647/647` · `lockHash 18bbeb4ee132e38abc0260b84b5d124f06b0bfd665bc896ecb3d622fc9142836`。
  - Track 2（`ciqtek-zhiyu-dsh` 基于 `main` `65e737e44f9ad4cdf4049a1298d75f660aba2e19`）：`npm run build`（0 errors）· `npm run lint`（0 warnings）· Vitest `109/109`（`700/700`）+ 独立 `cli-timeout-termination` `9/9` · Golden Eval `116/116`（含 `E-387 8/8` & `E-404 10/10`）· `beisen-offer 7/7` · `security-audit.sh 0 findings`。
  - 离线 `vendor/recruiting-skills`：`commitSha=444bfe89c645`、`lockHash=18bbeb4ee132e38abc0260b84b5d124f06b0bfd665bc896ecb3d622fc9142836`、`4/4` 平台 `--help` 与 Tracks A–D 零网络模块校验全绿。
- [ ] **零触碰守卫**：`patches/`、`services/relay-gateway/`、`apps/mobile/`、`package.json`、`package-lock.json`、`guard-policy.ts`、`dsh-plugin.ts` 严格 `0 bytes` diff；零个人主目录路径、零密钥/PII。

---

## 2. Step A — Track 1（`recruiting-skills`）合入推送与引力波在线节点纯 CLI 原子升级

### 2.1 Git 快进合入与双分支推送（Owner 批准后执行）
1. 将本地验证通过的提交 `444bfe89c645dcc847e9ad8c1def28bd71252b7d` 以 strictly `--ff-only`（**NO `--force`**）合并至 `main` 与 `cli-dev`。
2. 推送 `recruiting-skills` 的 `main` 与 `cli-dev`，核对远端 HEAD 与 `444bfe89c645dcc847e9ad8c1def28bd71252b7d` 一致。

### 2.2 引力波（Gravity Wave）在线节点纯 CLI 原子升级（ZERO CAS / ZERO DSH Touch）

| 节点 | 当前状态 | 本次动作 | 硬性红线 |
| :--- | :--- | :--- | :--- |
| **`yinlibo-neo`** | 在线 | 执行纯 CLI 原子升级至 `444bfe89c645` | **严禁触碰任何 CAS 配置、DSH 插件/桌面端、`bots.json`、工作区账号态或业务台账** |
| **`yinlibo-air`** | 在线 | 执行纯 CLI 原子升级至 `444bfe89c645` | 同上（**ZERO CAS / ZERO DSH touch**） |
| **`yinlibo-ylb`** | 离线 | **跳过（记录待下次上线补升）** | 不阻塞本次发布；下次节点上线后按同流程补升 |

**单节点纯 CLI 原子升级步骤（`yinlibo-neo` → 验收通过 → `yinlibo-air`）**：
1. **等待活跃 CLI 进程自然结束**：执行 `pgrep -af 'recruit-(boss|zhilian|liepin|51job)\.mjs'`，确认无正在运行的写操作后再切换（严禁 `kill -9`）。
2. **建立 `0700` 前置备份（严禁 `/tmp`）**：
   ```sh
   umask 077
   BACKUP_DIR="$HOME/.local/share/recruiting-cli-backups/pre-item419-20261218"
   mkdir -p "$BACKUP_DIR" && chmod 700 "$BACKUP_DIR"
   ```
   备份当前 `recruiting-skills` 运行目录与 `cli-bundle-manifest.json`（如存在）至 `$BACKUP_DIR`。
3. **纯 CLI 原子切换与校验**：
   - 将 CLI 运行目录原子升级至 `444bfe89c645dcc847e9ad8c1def28bd71252b7d`（`git pull --ff-only` 或原子替换目录，确保 `lockHash` 仍为 `18bbeb4ee132e38abc0260b84b5d124f06b0bfd665bc896ecb3d622fc9142836`）。
   - 使用 Node `v24.14.1` 执行 4 平台 `--help` 冒烟，确认全部返回 `exit 0` 且零业务工作区/CAS/DSH 变更。

---

## 3. Step B — Track 2（`ciqtek-zhiyu-dsh`）双远端推送（零移动端发布）

1. 核对分支已线性基于 `main`（`65e737e44f9ad4cdf4049a1298d75f660aba2e19`），`git diff --stat 65e737e` 零触碰 `patches/`、`services/relay-gateway/`、`apps/mobile/`、`package.json`、`guard-policy.ts`、`dsh-plugin.ts`。
2. 确认已在 Node `v24.14.1` 下完成 `npm run build` 且 `packages/dsh-plugin-recruiting/vendor/recruiting-skills/cli-bundle-manifest.json` 指向 `commitSha=444bfe89c645`、`lockHash=18bbeb4ee132e38abc0260b84b5d124f06b0bfd665bc896ecb3d622fc9142836`。
3. Fast-forward 合并至 `main`（strictly `--ff-only`, **NO `--force`**），随后双推 **`origin/main`** 与 **`team/main`**（跳过一切移动端与远端提成服务器步骤）。

---

## 4. Step C — 6/6 国仪 CIQTEK HR Mac 直连局域网严格顺序纯热挂

> **传输与操作硬红线**：
> - 全程严格采用 **公司内网直连 SSH** 逐台串行热挂（**ZERO `zhiyu-jump` 中转、ZERO `/tmp` 暂存、严禁并发重启**），**上一台全部只读验收通过后方可推进下一台**。
> - 每台切换前**必须等待活跃 `recruit-(boss|zhilian|liepin|51job).mjs` 进程自然退出**，严禁强杀写操作进程制造 `account.lock`。
> - 严禁改写 `cordis.patch.yml`、CAS 项目 Key、Electron ASAR、`bots.json`、`account-bot-bindings.json`、任何平台登录 Cookie/Session 或 SQLite 账本；严禁触碰 `47.111.167.219`。

### 4.1 准确车队分组与主机红线（6/6 CIQTEK HR Macs）

| 顺序 | 主机标识 / 使用人 | 分组与 `disabledPlatforms` | 公司直连局域网地址 | 单机红线与专项验收重点 |
| :---: | :--- | :--- | :--- | :--- |
| **1** | **Local Owner Mac**（`hr-zhupeng-mac`，金丝雀） | **Group A**（`[]`） | Local workstation | 首台灰度验证；核验本地智联 Track D 历史分页耗尽与 Track B 缓存一致性 |
| **2** | **陈锦 Neo** | **Group B**（`["liepin","51job"]`） | `ai001@172.16.198.214` | 严保 Group B `disabledPlatforms`、CAS Key、手机端配对、`@xs 59/59` 与原 `sessionId` |
| **3** | **宗莹 Neo** | **Group B**（`["liepin","51job"]`） | `ciqtek-002@172.16.197.111` | 严保 Group B `disabledPlatforms`、CAS Key、手机端配对、`@xs 59/59` 与原 `sessionId` |
| **4** | **韦笑兰 Neo-2** | **Group B**（`["liepin","51job"]`） | `weixiaolan@172.16.197.208` | 严保 Group B `disabledPlatforms`、CAS Key、手机端配对、`@xs 59/59` 与原 `sessionId` |
| **5** | **传感 Neo** | **Group A**（`[]`） | `chuangan@172.16.196.226` | **传感红线**：严保 **Group A `disabledPlatforms: []`**、`schedule.json`、`liepin-ledger.sqlite`、`platform-stop.json`、`com.ciqtek.ac-keepawake` 完整无损 |
| **6** | **蔡梦晴·供应链 Neo** | **Group B**（`["liepin","51job"]`） | `weixiaolan@172.16.196.74` | **供应链红线**：严保 Group B `["liepin","51job"]`、4 账号专属 Bot（`@boss`/`@boss-mengqing`/`@zhilian`/`@zhilian-mengqing`）与 `account-bot-bindings.json`；重点核验 `boss:default` & `boss:slot-2` 自动自愈 `policy.jobScopeMode="live-platform-jobs"` 及 `zhilian:default`/`slot-2` 零误报 |

### 4.2 单机顺序热挂操作手册（每台按序执行）

1. **检查并等待活跃 CLI 进程自然结束**：
   ```sh
   pgrep -af 'recruit-(boss|zhilian|liepin|51job)\.mjs' || true
   ```
   若存在活跃招聘 CLI 进程，耐心等待当前轮自然结束后再继续。
2. **建立 `0700` 私有备份快照（严禁 `/tmp`）**：
   ```sh
   umask 077
   BACKUP_DIR="$HOME/.dsh/backups/pre-item419-20261218"
   PLUGIN_DIR="$HOME/.dsh/profiles/desktop/.local-plugins/dsh-plugin-recruiting"
   CLI_RUNTIME_DIR="$HOME/.local/share/zhiyu-workbench/.workbench/cli-runtime"
   mkdir -p "$BACKUP_DIR" && chmod 700 "$BACKUP_DIR"
   cp -a "${PLUGIN_DIR}/dist" "${BACKUP_DIR}/dist"
   [ -d "${PLUGIN_DIR}/vendor" ] && cp -a "${PLUGIN_DIR}/vendor" "${BACKUP_DIR}/vendor"
   [ -d "${CLI_RUNTIME_DIR}" ] && cp -a "${CLI_RUNTIME_DIR}" "${BACKUP_DIR}/cli-runtime"
   ```
3. **直连局域网原子热挂 `dist/` + `vendor/recruiting-skills/` + `cli-runtime/`**：
   - 将 Node `v24.14.1` 构建的 `packages/dsh-plugin-recruiting/dist/` 与离线打包的 `packages/dsh-plugin-recruiting/vendor/recruiting-skills/` 经直连内网原子替换至目标机 `${PLUGIN_DIR}/dist` 与 `${PLUGIN_DIR}/vendor/recruiting-skills`；
   - 同步刷新运行态 `${CLI_RUNTIME_DIR}`（或保留由 DSH 插件按 `commitSha=444bfe89c645 + lockHash` 自动校验刷新）；
   - **不修改** `cordis.patch.yml`、`bots.json`、`account-bot-bindings.json`、CAS Key 与任何平台会话文件。
4. **干净重启 DSH Desktop（保留 `DARWIN_USER_TEMP_DIR`）**：
   - 执行 `bash scripts/launch-dsh-clean.sh`（或按主机既定带 `DARWIN_USER_TEMP_DIR` 的重启流程重启）。

### 4.3 单机上线后只读健康探针（全部通过方可推进下一台）

| # | 验收项 | 预期结果 |
| :---: | :--- | :--- |
| 1 | `dist/` & `vendor/recruiting-skills` 校验 | `dist/index.js`、`dist/client.js`、`dist/recruiting.css` SHA-256 与本次构建一致；`cli-bundle-manifest.json` 显示 `commitSha=444bfe89c645` 且 `lockHash=18bbeb4ee132e38abc0260b84b5d124f06b0bfd665bc896ecb3d622fc9142836`；4 平台 CLI `--help` 返回 `exit 0` |
| 2 | DSH Core & Bridge 存活 | `http://127.0.0.1:7878` 返回 **`401`**；`RecruitingMobileBridge` 端口返回 **`401`/`200`** |
| 3 | Group A / B 与 `@xs 59/59` 零漂移 | Group A（Owner Mac、传感 `172.16.196.226`）严格 `disabledPlatforms: []`；Group B 4 机（`172.16.198.214` / `172.16.197.111` / `172.16.197.208` / `172.16.196.74`）严格 `["liepin","51job"]`；`@xs tools.deny = 59/59`；`cordis.patch.yml` 与 CAS Key 零改动 |
| 4 | Track A BOSS 自愈验收 | 启动/同步后检查 `当前配置.json`（含副号 `accounts/boss/slot-2`）：`policy.jobScopeMode === "live-platform-jobs"`、`paidSearchMaxCardsPerRound === 0`、既有 `roles` 与 `expectedUserId` 完整无损；`recruit-boss doctor` 不再报 `organization.name` / `roles` 缺失 |
| 5 | Track B/C/D 智联零副作用观察 | 无新增 `platform-stop.json`；后续智联打招呼 `budget-*.json` 的 `baselineAt` 与 `quota.fetchedAt` 对齐；IM 在线简历读取不再向 RD6 传入 10 位纯数字 UID；传感机与供应链 4 账号绑定完整无损 |

---

## 5. 秒级无损回滚命令（Instant Rollback）

> 说明：`policy.jobScopeMode: "live-platform-jobs"` 与 `.quota-cache.json` 均对旧版 CLI 100% 向后兼容；本次零 SQLite Schema 变更，回滚绝不损坏任何业务账本、会话或校准数据。

### 5.1 CIQTEK HR Mac 单机秒级回滚（从 `$HOME/.dsh/backups/pre-item419-20261218` 恢复）
```sh
# 1. 确认无活跃写操作 CLI 后退出 DSH Desktop
pgrep -af 'recruit-(boss|zhilian|liepin|51job)\.mjs' || true

# 2. 原子恢复 dist/、vendor/ 与 cli-runtime/
BACKUP_DIR="$HOME/.dsh/backups/pre-item419-20261218"
PLUGIN_DIR="$HOME/.dsh/profiles/desktop/.local-plugins/dsh-plugin-recruiting"
CLI_RUNTIME_DIR="$HOME/.local/share/zhiyu-workbench/.workbench/cli-runtime"

rm -rf "${PLUGIN_DIR}/dist.rollback_tmp" \
  && cp -a "${BACKUP_DIR}/dist" "${PLUGIN_DIR}/dist.rollback_tmp" \
  && mv "${PLUGIN_DIR}/dist" "${PLUGIN_DIR}/dist.failed_item419" \
  && mv "${PLUGIN_DIR}/dist.rollback_tmp" "${PLUGIN_DIR}/dist" \
  && rm -rf "${PLUGIN_DIR}/dist.failed_item419"

if [ -d "${BACKUP_DIR}/vendor" ]; then
  rm -rf "${PLUGIN_DIR}/vendor.rollback_tmp" \
    && cp -a "${BACKUP_DIR}/vendor" "${PLUGIN_DIR}/vendor.rollback_tmp" \
    && mv "${PLUGIN_DIR}/vendor" "${PLUGIN_DIR}/vendor.failed_item419" \
    && mv "${PLUGIN_DIR}/vendor.rollback_tmp" "${PLUGIN_DIR}/vendor" \
    && rm -rf "${PLUGIN_DIR}/vendor.failed_item419"
fi

if [ -d "${BACKUP_DIR}/cli-runtime" ]; then
  rm -rf "${CLI_RUNTIME_DIR}.rollback_tmp" \
    && cp -a "${BACKUP_DIR}/cli-runtime" "${CLI_RUNTIME_DIR}.rollback_tmp" \
    && mv "${CLI_RUNTIME_DIR}" "${CLI_RUNTIME_DIR}.failed_item419" \
    && mv "${CLI_RUNTIME_DIR}.rollback_tmp" "${CLI_RUNTIME_DIR}" \
    && rm -rf "${CLI_RUNTIME_DIR}.failed_item419"
fi

# 3. 保留 DARWIN_USER_TEMP_DIR 干净重启 DSH Desktop 并复核 127.0.0.1:7878=401
```

### 5.2 引力波（Gravity Wave）节点纯 CLI 秒级回滚
```sh
# 确认无活跃 CLI 进程后，从 $HOME/.local/share/recruiting-cli-backups/pre-item419-20261218 原子恢复原 CLI 目录，
# 或直接检出升级前基线提交（零触碰 CAS / DSH）：
pgrep -af 'recruit-(boss|zhilian|liepin|51job)\.mjs' || true
```

### 5.3 代码仓库回滚
- `recruiting-skills`：`git revert 444bfe89c645dcc847e9ad8c1def28bd71252b7d`
- `ciqtek-zhiyu-dsh`：`git revert <item-419-wave2-commit> <item-419-wave1-commit>` 并重新执行 `bundle-recruiting-cli.mjs` 与 `npm run build`。

---

## 6. 执行追踪表（Gate 3 批准后逐台勾选）

| 阶段 / 节点 | 分组 | `0700` 备份 | 活跃 CLI 等待 | 原子升级 / 热挂 | 只读健康探针 | 状态 |
| :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| Track 1 `recruiting-skills`（`main` + `cli-dev`） | — | — | — | [ ] | [ ] | 待 Gate 3 批准 |
| Gravity Wave `yinlibo-neo`（纯 CLI） | CLI-only | [ ] | [ ] | [ ] | [ ] | 待 Track 1 推送 |
| Gravity Wave `yinlibo-air`（纯 CLI） | CLI-only | [ ] | [ ] | [ ] | [ ] | 待 `yinlibo-neo` 通过 |
| Gravity Wave `yinlibo-ylb`（纯 CLI） | 离线 | — | — | — | — | 离线跳过（下次上线补升） |
| Track 2 `ciqtek-zhiyu-dsh`（`origin` + `team` `main`） | — | — | — | [ ] | [ ] | 待 Gate 3 批准 |
| 1. Local Owner Mac（金丝雀） | Group A `[]` | [ ] | [ ] | [ ] | [ ] | 待 Track 2 推送 |
| 2. 陈锦 Neo（`172.16.198.214`） | Group B | [ ] | [ ] | [ ] | [ ] | 待金丝雀通过 |
| 3. 宗莹 Neo（`172.16.197.111`） | Group B | [ ] | [ ] | [ ] | [ ] | 待前序通过 |
| 4. 韦笑兰 Neo-2（`172.16.197.208`） | Group B | [ ] | [ ] | [ ] | [ ] | 待前序通过 |
| 5. 传感 Neo（`172.16.196.226`） | Group A `[]` | [ ] | [ ] | [ ] | [ ] | 待前序通过 |
| 6. 蔡梦晴·供应链 Neo（`172.16.196.74`） | Group B | [ ] | [ ] | [ ] | [ ] | 待前序通过 |
