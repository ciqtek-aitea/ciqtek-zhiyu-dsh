# Item #430 双仓上线发布与 6/6 HR Mac 顺序热挂清单（Gate 3 Runbook）

> **关联文档**：
> - [docs/03-item-430-verification.md](docs/03-item-430-verification.md)
>
> **发布边界声明**：
> - 本次为**双仓功能升级（Track 1 `recruiting-skills` 仅 `packages/boss/` + Track 2 `ciqtek-zhiyu-dsh` Host/Plugin、离线 `vendor/recruiting-skills` 与非猎聘精准预设同步）**；
> - **猎聘零触碰红线（「猎聘不用管」）**：严禁触碰 `@liepin`、`@job51`、`presets/skills/liepin-cli-manual/`、`presets/skills/51job-cli-manual/`、猎聘账本/Cookie/风控锁及 `packages/liepin/`；
> - **零移动端发布**（`apps/mobile/` 严格 `0 bytes` diff，无需构建或分发 `DSH Bots` App）；
> - **零远端提成服务器触碰**（严禁触碰 `47.111.167.219` / `commission.ciqtek.com`）；
> - **零中继网关与 DSH 补丁改动**（`patches/`、`services/relay-gateway/`、`guard-policy.ts`、`commission-isolation.ts`、`package.json`、`package-lock.json` 严格 `0 bytes` diff；原生工具总数与 `@xs tools.deny` 维持 `59/59`）；
> - **无需重建 DMG**（国仪 6/6 HR Mac 全程直连局域网顺序纯热挂 + 外科式非猎聘预设同步；引力波在线节点仅做纯 CLI 原子升级，严禁触碰其 CAS/DSH 配置）。

---

## 1. Gate 3 签核前必查门禁

- [ ] **Owner 明确批准 Gate 3 推送与灰度上线**（未经批准严禁任何 `git push`、HR Mac 变更或引力波节点变更）。
- [ ] **双仓基线与全量门禁全绿（Node `v24.14.1`）**：
  - Track 1（`recruiting-skills` `fdc42a03141bb27322140916545fae856c64129e`）：`5/5` 门禁全绿、`packages/liepin/` / `packages/51job/` / `packages/zhilian/` 严格 `0 bytes` diff、`lockHash=18bbeb4ee132e38abc0260b84b5d124f06b0bfd665bc896ecb3d622fc9142836`。
  - Track 2（`ciqtek-zhiyu-dsh` 线性基于 `main` `9b0c0255142d2e6c4de68378b1f1f4896daf1b51`，Wave 1 `629a4aa6db0b9461770214261bd021e16c3b54b9` + Wave 2 文档）：`npm run build`（`0 errors`）· `npm run lint`（`0 warnings`）· Vitest `111/111`（`715/715`）+ 独立 `cli-timeout-termination` `9/9` · Golden Eval `124/124`（含 `E-430-01..08` `8/8`、`E-387` `8/8`、`E-404` `10/10`）· `beisen-offer 7/7` · `security-audit.sh 0 findings`。
  - 离线 `vendor/recruiting-skills`：`commitSha=fdc42a03141b`、`lockHash=18bbeb4ee132e38abc0260b84b5d124f06b0bfd665bc896ecb3d622fc9142836`、`4/4` 平台 CLI `--help` 与 BOSS 零网络运行时断言全绿。
- [ ] **零触碰守卫**：猎聘/51job 全路径、`guard-policy.ts`、`commission-isolation.ts`、`patches/`、`services/relay-gateway/`、`apps/mobile/`、`package.json`、`package-lock.json` 严格 `0 bytes` diff；零个人主目录路径、零密钥、零真实候选人 PII；工具数 `59/59` & `@xs tools.deny = 59/59`。

---

## 2. Step A — Track 1（`recruiting-skills`）合入推送与引力波在线节点纯 CLI 原子升级

### 2.1 Git 快进合入与双分支推送（Owner 批准后执行）
1. 将本地验证通过的提交 `fdc42a03141bb27322140916545fae856c64129e`（`fdc42a03141b`）以 strictly `--ff-only`（**严禁 `--force`**）快进合并至 `main` 与 `cli-dev`。
2. 推送 `recruiting-skills` 的 `main` 与 `cli-dev`，核对远端 HEAD 均精确等于 `fdc42a03141bb27322140916545fae856c64129e`。

### 2.2 引力波（Gravity Wave）在线节点纯 CLI 原子升级（ZERO CAS / ZERO DSH Touch）

| 节点 | 当前状态 | 发布目录与目标版本 | 硬性红线 |
| :--- | :--- | :--- | :--- |
| **`yinlibo-neo`** | 在线 | `releases/20261218-fdc42a03`（`fdc42a03141b`，纯 CLI） | **严禁触碰任何 CAS 配置、DSH 插件/桌面端、`bots.json`、工作区账号态或业务台账** |
| **`yinlibo-air`** | 在线 | `releases/20261218-fdc42a03`（`fdc42a03141b`，纯 CLI） | 同上（**ZERO CAS / ZERO DSH touch**） |
| **`yinlibo-ylb`** | 离线 | **跳过（记录待下次上线补升）** | 不阻塞本次发布；下次节点上线后按同流程补升 |

**单节点纯 CLI 原子升级步骤（`yinlibo-neo` → 验收通过 → `yinlibo-air`）**：
1. **等待活跃 CLI 进程自然结束**：执行 `pgrep -af 'recruit-(boss|zhilian|liepin|51job)\.mjs' || true`，确认无活跃写操作后再切换（严禁 `kill -9`）。
2. **建立 `0700` 备份与原子发布目录（严禁 `/tmp`）**：
   ```sh
   umask 077
   BACKUP_DIR="$HOME/.local/share/recruiting-cli-backups/pre-item430-20261218"
   mkdir -p "$BACKUP_DIR" && chmod 700 "$BACKUP_DIR"
   ```
   记录当前 `current` 软链指向与清单快照至 `$BACKUP_DIR`；在节点版本根目录准备独立只读目录 `releases/20261218-fdc42a03`（核验 `commitSha=fdc42a03141b` 且 `lockHash=18bbeb4ee132e38abc0260b84b5d124f06b0bfd665bc896ecb3d622fc9142836`，复用依赖无新增外网安装）。
3. **原子切换软链并冒烟校验**：
   - 使用 `ln -sfn` 原子切换 `current` 指向 `releases/20261218-fdc42a03`。
   - 在 Node `v24.14.1` 下执行 4 平台 CLI `--help` 冒烟，确认全部返回 `exit 0` 且零 CAS / 零 DSH / 零工作区改动。

---

## 3. Step B — Track 2（`ciqtek-zhiyu-dsh`）双远端推送（零移动端发布）

1. 核对分支线性基于 `main`（`9b0c0255142d2e6c4de68378b1f1f4896daf1b51`），`git diff --stat 9b0c0255142d` 零触碰猎聘/51job、`guard-policy.ts`、`commission-isolation.ts`、`patches/`、`services/relay-gateway/`、`apps/mobile/`、`package.json`、`package-lock.json`。
2. 确认 Node `v24.14.1` 下已完成 `npm run build` 且 `packages/dsh-plugin-recruiting/vendor/recruiting-skills/cli-bundle-manifest.json` 指向 `commitSha=fdc42a03141b`、`lockHash=18bbeb4ee132e38abc0260b84b5d124f06b0bfd665bc896ecb3d622fc9142836`。
3. 以 strictly `--ff-only`（**严禁 `--force`**）合并至 `main`，随后双推 **`origin/main`** 与 **`team/main`**（跳过一切移动端构建与 `47.111.167.219` 提成服务器操作）。

---

## 4. Step C — 6/6 国仪 CIQTEK HR Mac 直连局域网严格顺序纯热挂 + 外科式非猎聘预设同步

> **传输与操作硬红线**：
> - 全程严格采用 **公司内网直连 SSH** 逐台串行推进（**ZERO `zhiyu-jump` 中转、ZERO `/tmp` 暂存、严禁并发重启**），**上一台全部只读验收通过后方可推进下一台**。
> - 每台切换前**必须等待活跃 `recruit-(boss|zhilian|liepin|51job).mjs` 进程自然退出**，严禁强杀写操作进程制造 `account.lock`。
> - **外科式预设同步范围（严格限定非猎聘）**：仅同步 `dist/` + `vendor/recruiting-skills/` + **仅更新 `@zp`（`persona`）、`@boss`（`specificRules`）、`@zhilian`（`specificRules`）与非猎聘手册（`AGENTS.md` / `zp-dispatch-playbook` / `boss-cli-manual` / `zhilian-cli-manual`）**。
> - **绝对禁止触碰清单**：
>   - `@liepin`、`@job51`、`@beisen`、`presets/skills/liepin-cli-manual/`、`presets/skills/51job-cli-manual/`；
>   - 供应链 4 账号专属 Bot（`@boss` / `@boss-mengqing` / `@zhilian` / `@zhilian-mengqing`）与 `account-bot-bindings.json`；
>   - 所有 Bot 运行态 `sessionId`、用户自定义绑定与历史会话；
>   - CAS 项目 Key（`sha12=2a6a79ec852a`）、`cordis.patch.yml`、Electron ASAR、`relay-agent`；
>   - 传感机 `com.ciqtek.ac-keepawake`、`schedule.json`、`liepin-ledger.sqlite`、`platform-stop.json`；
>   - `@xs` 提成专员（维持 `tools.deny = 59/59`）与远端提成服务器 `47.111.167.219`。

### 4.1 准确车队分组与主机红线（6/6 CIQTEK HR Macs）

| 顺序 | 主机标识 / 使用人 | 分组与 `disabledPlatforms` | 公司直连局域网地址 | 单机红线与专项验收重点 |
| :---: | :--- | :--- | :--- | :--- |
| **1** | **Owner Local Mac**（`hr-zhupeng-mac`，金丝雀） | **Group A**（`[]`） | Local workstation | 首台灰度验证；核验 BOSS `quota.channels[]`、0 翻页拦截、智联 `STAFF` 自愈、`crossJobBacklogNotice` 与 Group A `[]` 完整无损 |
| **2** | **陈锦 Neo** | **Group B**（`["liepin","51job"]`） | `ai001@172.16.198.214` | 严保 Group B `["liepin","51job"]`、CAS Key（`sha12=2a6a79ec852a`）、`cordis.patch.yml`、`relay-agent`、活 `sessionId`、`@xs 59/59` |
| **3** | **宗莹 Neo** | **Group B**（`["liepin","51job"]`） | `ciqtek-002@172.16.197.111` | 严保 Group B `["liepin","51job"]`、CAS Key（`sha12=2a6a79ec852a`）、`cordis.patch.yml`、`relay-agent`、活 `sessionId`、`@xs 59/59` |
| **4** | **韦笑兰 Neo-2** | **Group B**（`["liepin","51job"]`） | `weixiaolan@172.16.197.208` | 严保 Group B `["liepin","51job"]`、CAS Key（`sha12=2a6a79ec852a`）、`cordis.patch.yml`、`relay-agent`、活 `sessionId`、`@xs 59/59` |
| **5** | **传感 Neo** | **Group A**（`[]`） | `chuangan@172.16.196.226` | **传感红线**：严保 **Group A `disabledPlatforms: []`**、`@liepin` / `@job51` 零改动、`schedule.json`、`liepin-ledger.sqlite`、`platform-stop.json`、`com.ciqtek.ac-keepawake`、CAS Key（`sha12=2a6a79ec852a`）与活 `sessionId` |
| **6** | **蔡梦晴·供应链 Neo** | **Group B**（`["liepin","51job"]`） | `weixiaolan@172.16.196.74` | **供应链红线**：严保 Group B `["liepin","51job"]`、4 账号专属 Bot（`@boss`/`@boss-mengqing`/`@zhilian`/`@zhilian-mengqing`）与 `account-bot-bindings.json`、CAS Key（`sha12=2a6a79ec852a`）、活 `sessionId` 与 `@xs 59/59` |

### 4.2 单机顺序热挂操作手册（每台按序执行）

1. **检查并等待活跃 CLI 进程自然结束**：
   ```sh
   pgrep -af 'recruit-(boss|zhilian|liepin|51job)\.mjs' || true
   ```
   若存在活跃招聘 CLI 进程，耐心等待当前轮自然结束后再继续（绝不强杀）。
2. **建立 `0700` 私有备份快照（严禁 `/tmp`）**：
   ```sh
   umask 077
   BACKUP_DIR="$HOME/.dsh/backups/pre-item430-20261218"
   PLUGIN_DIR="$HOME/.dsh/profiles/desktop/.local-plugins/dsh-plugin-recruiting"
   CLI_RUNTIME_DIR="$HOME/.local/share/zhiyu-workbench/.workbench/cli-runtime"
   BOTS_CONFIG_DIR="$HOME/.dsh/profiles/desktop"
   mkdir -p "$BACKUP_DIR" && chmod 700 "$BACKUP_DIR"
   cp -a "${PLUGIN_DIR}/dist" "${BACKUP_DIR}/dist"
   [ -d "${PLUGIN_DIR}/vendor" ] && cp -a "${PLUGIN_DIR}/vendor" "${BACKUP_DIR}/vendor"
   [ -d "${CLI_RUNTIME_DIR}" ] && cp -a "${CLI_RUNTIME_DIR}" "${BACKUP_DIR}/cli-runtime"
   [ -f "${BOTS_CONFIG_DIR}/bots.json" ] && cp -a "${BOTS_CONFIG_DIR}/bots.json" "${BACKUP_DIR}/bots.json"
   ```
   同时备份目标机受外科式同步影响的 4 个非猎聘技能/Agent 手册副本至 `${BACKUP_DIR}/presets-before/`。
3. **直连局域网原子热挂 `dist/` + `vendor/recruiting-skills/` + `cli-runtime/`**：
   - 将 Node `v24.14.1` 构建的 `packages/dsh-plugin-recruiting/dist/` 与离线打包的 `packages/dsh-plugin-recruiting/vendor/recruiting-skills/` 经直连内网原子替换至目标机 `${PLUGIN_DIR}/dist` 与 `${PLUGIN_DIR}/vendor/recruiting-skills`；
   - 同步刷新运行态 `${CLI_RUNTIME_DIR}`（或保留由 DSH 插件按 `commitSha=fdc42a03141b + lockHash` 自动校验刷新）。
4. **外科式非猎聘预设同步（仅限 `@zp`/`@boss`/`@zhilian`，严禁整文件覆盖 `bots.json`）**：
   - 仅就地补丁更新运行态 Bot 中 `@zp`、`@boss`、`@zhilian` 对应的新增提示词片段，以及 4 份非猎聘文档（`AGENTS.md`、`zp-dispatch-playbook/SKILL.md`、`boss-cli-manual/SKILL.md`、`zhilian-cli-manual/SKILL.md`）；
   - **逐字段断言未改动**：活 `sessionId`、Supply Chain 4 专属 Bot、`@liepin`、`@job51`、`@beisen`、`@xs`（`tools.deny = 59/59`）、`cordis.patch.yml`、CAS Key（`sha12=2a6a79ec852a`）、`relay-agent`、传感机 `com.ciqtek.ac-keepawake`。
5. **干净重启 DSH Desktop（严格保留 `DARWIN_USER_TEMP_DIR`）**：
   - 执行主机既定保留 `DARWIN_USER_TEMP_DIR` 的干净重启流程（如 `bash scripts/launch-dsh-clean.sh`）。

### 4.3 单机上线后只读健康探针（全部通过方可推进下一台）

| # | 验收项 | 预期结果 |
| :---: | :--- | :--- |
| 1 | `dist/` & `vendor/recruiting-skills` 校验 | `dist/index.js`、`dist/client.js`、`dist/recruiting.css` SHA-256 与本次构建一致；`cli-bundle-manifest.json` 显示 `commitSha=fdc42a03141b` 且 `lockHash=18bbeb4ee132e38abc0260b84b5d124f06b0bfd665bc896ecb3d622fc9142836`；4 平台 CLI `--help` 返回 `exit 0` |
| 2 | DSH Core & Bridge 存活 | `http://127.0.0.1:7878` 返回 **`401`**；`RecruitingMobileBridge` 端口返回 **`401`/`200`**；`relay-agent` 运行正常 |
| 3 | Group A/B、CAS Key、`@xs` 与猎聘零漂移 | Group A（Owner Mac、传感 `172.16.196.226`）严格 `disabledPlatforms: []`；Group B 4 机（`172.16.198.214` / `172.16.197.111` / `172.16.197.208` / `172.16.196.74`）严格 `["liepin","51job"]`；CAS Key `sha12=2a6a79ec852a`、`cordis.patch.yml`、活 `sessionId`、`@xs tools.deny = 59/59`、`@liepin` / `@job51` / 供应链 4 专属 Bot / 传感 `com.ciqtek.ac-keepawake` 全部零漂移 |
| 4 | Pillar 1 BOSS 搜索畅聊卡只读探针 | `recruit_channel_quota({ platform: "boss" })` 返回完整 `channels[]`（`communication` + `search-chat`）与 `bossSearchChatSummary`；未授权状态下 BOSS 默认 `当前配置.json` 仍保持保守锁定（`paidSearchMaxCardsPerRound: 0`），绝不自动放开付费搜人 |
| 5 | Pillar 2 & 3 只读探针 | `recruit_local_ledger_summary` 离线 `<100ms` 正常返回（含 `crossJobBacklogNotices` 与 `neverReconciledSlots` 字段）；无新增 `platform-stop.json`；后续智联 `inbox(reconcile)` 触发存量 `STAFF` 假阳性静默自愈，不触碰猎聘任何目录 |

---

## 5. 秒级无损回滚命令（Instant Rollback）

> 说明：本次新增的 `inbox-reconcile-store.json` 可选字段（`lastSenderType`、`attachmentEvidence`、`jobTitle`、`offlineJobs`）、`slotSyncMeta` 与 BOSS `当前配置.json` 可选字段均 100% 向后兼容旧版，零 SQLite Schema 变更，回滚绝不损坏任何业务账本、会话或校准数据。

### 5.1 CIQTEK HR Mac 单机秒级回滚（从 `$HOME/.dsh/backups/pre-item430-20261218` 恢复）
```sh
# 1. 确认无活跃写操作 CLI 后退出 DSH Desktop
pgrep -af 'recruit-(boss|zhilian|liepin|51job)\.mjs' || true

# 2. 原子恢复 dist/、vendor/、cli-runtime/ 与外科式同步前的 bots.json / 非猎聘手册
BACKUP_DIR="$HOME/.dsh/backups/pre-item430-20261218"
PLUGIN_DIR="$HOME/.dsh/profiles/desktop/.local-plugins/dsh-plugin-recruiting"
CLI_RUNTIME_DIR="$HOME/.local/share/zhiyu-workbench/.workbench/cli-runtime"
BOTS_CONFIG_DIR="$HOME/.dsh/profiles/desktop"

rm -rf "${PLUGIN_DIR}/dist.rollback_tmp" \
  && cp -a "${BACKUP_DIR}/dist" "${PLUGIN_DIR}/dist.rollback_tmp" \
  && mv "${PLUGIN_DIR}/dist" "${PLUGIN_DIR}/dist.failed_item430" \
  && mv "${PLUGIN_DIR}/dist.rollback_tmp" "${PLUGIN_DIR}/dist" \
  && rm -rf "${PLUGIN_DIR}/dist.failed_item430"

if [ -d "${BACKUP_DIR}/vendor" ]; then
  rm -rf "${PLUGIN_DIR}/vendor.rollback_tmp" \
    && cp -a "${BACKUP_DIR}/vendor" "${PLUGIN_DIR}/vendor.rollback_tmp" \
    && mv "${PLUGIN_DIR}/vendor" "${PLUGIN_DIR}/vendor.failed_item430" \
    && mv "${PLUGIN_DIR}/vendor.rollback_tmp" "${PLUGIN_DIR}/vendor" \
    && rm -rf "${PLUGIN_DIR}/vendor.failed_item430"
fi

if [ -d "${BACKUP_DIR}/cli-runtime" ]; then
  rm -rf "${CLI_RUNTIME_DIR}.rollback_tmp" \
    && cp -a "${BACKUP_DIR}/cli-runtime" "${CLI_RUNTIME_DIR}.rollback_tmp" \
    && mv "${CLI_RUNTIME_DIR}" "${CLI_RUNTIME_DIR}.failed_item430" \
    && mv "${CLI_RUNTIME_DIR}.rollback_tmp" "${CLI_RUNTIME_DIR}" \
    && rm -rf "${CLI_RUNTIME_DIR}.failed_item430"
fi

if [ -f "${BACKUP_DIR}/bots.json" ]; then
  cp -a "${BACKUP_DIR}/bots.json" "${BOTS_CONFIG_DIR}/bots.json"
fi

# 3. 保留 DARWIN_USER_TEMP_DIR 干净重启 DSH Desktop 并复核 127.0.0.1:7878=401
```

### 5.2 引力波（Gravity Wave）节点纯 CLI 秒级回滚
```sh
# 确认无活跃 CLI 进程后，将 current 软链原子切回升级前基线 release（零触碰 CAS / DSH）：
pgrep -af 'recruit-(boss|zhilian|liepin|51job)\.mjs' || true
# ln -sfn "<previous-release-dir>" "<cli-root>/current"
```

### 5.3 代码仓库回滚
- `recruiting-skills`：`git revert fdc42a03141bb27322140916545fae856c64129e`
- `ciqtek-zhiyu-dsh`：`git revert <item-430-wave2-commit> 629a4aa6db0b9461770214261bd021e16c3b54b9` 并重新执行 `bundle-recruiting-cli.mjs` 与 `npm run build`。

---

## 6. 执行追踪表（Gate 3 批准后逐台勾选）

| 阶段 / 节点 | 分组 | `0700` 备份 | 活跃 CLI 等待 | 原子升级 / 热挂 | 只读健康探针 | 状态 |
| :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| Track 1 `recruiting-skills`（`main` + `cli-dev` `fdc42a03141b`） | — | — | — | [ ] | [ ] | 待 Gate 3 批准 |
| Gravity Wave `yinlibo-neo`（`releases/20261218-fdc42a03` 纯 CLI） | CLI-only | [ ] | [ ] | [ ] | [ ] | 待 Track 1 推送 |
| Gravity Wave `yinlibo-air`（`releases/20261218-fdc42a03` 纯 CLI） | CLI-only | [ ] | [ ] | [ ] | [ ] | 待 `yinlibo-neo` 通过 |
| Gravity Wave `yinlibo-ylb`（纯 CLI） | 离线 | — | — | — | — | 离线跳过（下次上线补升） |
| Track 2 `ciqtek-zhiyu-dsh`（`origin` + `team` `main`） | — | — | — | [ ] | [ ] | 待 Gate 3 批准 |
| 1. Owner Local Mac（金丝雀） | Group A `[]` | [ ] | [ ] | [ ] | [ ] | 待 Track 2 推送 |
| 2. 陈锦 Neo（`172.16.198.214`） | Group B | [ ] | [ ] | [ ] | [ ] | 待金丝雀通过 |
| 3. 宗莹 Neo（`172.16.197.111`） | Group B | [ ] | [ ] | [ ] | [ ] | 待前序通过 |
| 4. 韦笑兰 Neo-2（`172.16.197.208`） | Group B | [ ] | [ ] | [ ] | [ ] | 待前序通过 |
| 5. 传感 Neo（`172.16.196.226`） | Group A `[]` | [ ] | [ ] | [ ] | [ ] | 待前序通过 |
| 6. 蔡梦晴·供应链 Neo（`172.16.196.74`） | Group B | [ ] | [ ] | [ ] | [ ] | 待前序通过 |
