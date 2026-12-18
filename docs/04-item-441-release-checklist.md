# Item #441 Stage 3 上线发布与 6/6 HR Mac 顺序热挂 + 8 条非猎聘定时任务无损升级清单（Gate 3 Runbook）

> **关联文档**：
> - [docs/03-item-441-verification.md](docs/03-item-441-verification.md)
>
> **发布边界硬声明（严格零越界、零触碰猎聘）**：
> - 本次仅为 **`ciqtek-zhiyu-dsh` 纯插件 `dist/` + 外科式非猎聘预设（仅 `@zp`/`@boss`/`@zhilian` + `AGENTS.md`）顺序热挂（6/6 HR Macs）**，并仅对**3 台存在非猎聘存量招聘定时任务的机器（合计 8 条非猎聘任务：供应链 5 条活跃 + Owner 本机 2 条活跃 + 传感 1 条智联+BOSS 暂停）**按「先 Dry-Run 核对、后 `--apply` 原子落盘」升级 `schedule.json` 至 SOP V3；
> - **ZERO 猎聘定时任务与猎聘配置触碰**：传感 7 条猎聘定时任务、陈锦/宗莹 `科技早报生成与存档`、`@liepin`、`@job51`、`@beisen`、`@xs`（维持 `tools.deny = 59/59`）、`liepin-cli-manual`、`51job-cli-manual`、`liepin-ledger.sqlite`、`platform-stop.json` 全部严格 `0 bytes` 变更；
> - **ZERO `vendor/` 变更**：`packages/dsh-plugin-recruiting/vendor/` 严格 `0 bytes` diff，无需重新打包或刷新各机 `cli-runtime`；
> - **ZERO Gravity Wave 触碰**：严禁触碰引力波节点（`yinlibo-neo` / `yinlibo-air` / `yinlibo-ylb`）任何 CLI、CAS 或 DSH 配置；
> - **ZERO 移动端发布**：`apps/mobile/` 严格 `0 bytes` diff，无需构建或分发 `DSH Bots` App；
> - **ZERO 提成服务器触碰**：严禁触碰 `47.111.167.219`（`commission.ciqtek.com`）；
> - **ZERO 底层守卫/补丁/网关改动**：`guard-policy.ts`、`commission-isolation.ts`、`patches/`、`services/relay-gateway/`、`package.json`、`package-lock.json` 严格 `0 bytes` diff，原生工具数严格维持 `59/59`；
> - **无需重建 DMG**：国仪 6/6 HR Mac 全程直连局域网严格串行热挂即可。

---

## 1. Gate 3 签核前必查门禁

- [ ] **Owner 明确批准 Item #441 Gate 3 推送与 6/6 HR Mac 灰度上线 + 3 机 8 条非猎聘定时任务迁移**（未经批准严禁任何 `git push`、本机 `~/.dsh/storages/schedule.json` 变更或远端 HR Mac 变更）。
- [ ] **本地全量门禁全绿（Node `v24.14.1`）**：
  - 线性基于 `main`（`5bbf6d29559f88663f884cf0137d27a63cf995f6`），无冲突、无 `vendor/` 变更；
  - `npm run build`（`0 errors`，`dist/client.js` `1108.7 kB` + `dist/recruiting.css` `149.9 kB`）；
  - `npm run lint`（`0 warnings`、`0 errors`）；
  - Vitest `113/113` 文件 / `729/729` 用例全绿（含 BOSS 老岗 `roles[].paidSearchAllowed` 解锁/撤销同步用例）+ 独立 `cli-timeout-termination.test.ts` `9/9`；
  - Golden Eval **`136/136`**（含 `E-441-01..06` `6/6`、`E-433-01..06` `6/6`、`E-430-01..08` `8/8`、`E-404` `10/10`、`E-387` `8/8`）；
  - `beisen-offer` `7/7` · `bash scripts/security-audit.sh` `0 findings`。
- [ ] **零触碰守卫**：工具数严格 **`59/59`** & `@xs tools.deny = 59/59`；全部 `15` 处禁止触碰路径 `0 bytes` diff；`presets/bots-team.json` 仅变动 `@zp` / `@zhilian` / `@boss`；零个人主目录路径、零密钥、零真实候选人 PII。

---

## 2. Step A — `ciqtek-zhiyu-dsh` 双远端推送（Owner 批准后执行）

1. 核对本地提交线性基于 `main`（`5bbf6d29559f88663f884cf0137d27a63cf995f6`），且在 Node `v24.14.1` 下完成 `cd packages/dsh-plugin-recruiting && npm run build`。
2. 以 strictly `--ff-only`（**严禁 `--force`**）合并至本地 `main`。
3. 双推 **`origin/main`** 与 **`team/main`**（跳过一切移动端构建、引力波节点及 `47.111.167.219` 提成服务器操作）。

---

## 3. Step B — 6/6 国仪 CIQTEK HR Mac 直连局域网严格顺序纯 `dist/` + 外科式非猎聘预设热挂 & 3 机 8 条定时任务 V3 迁移

> **传输与操作硬红线**：
> - 全程严格采用 **公司内网直连 SSH** 逐台串行推进（**ZERO `zhiyu-jump` 中转、ZERO `/tmp` 暂存、严禁并发重启**），**上一台全部只读验收通过后方可推进下一台**。
> - 每台切换前**必须等待活跃 `recruit-(boss|zhilian|liepin|51job).mjs` 进程自然退出**，严禁强杀写操作进程制造 `account.lock`。
> - **纯 `dist/` + 最小预设范围**：仅原子替换 `${PLUGIN_DIR}/dist` + 外科式就地补丁更新运行态 `@zp`（`persona`）、`@boss`（`specificRules`）、`@zhilian`（`specificRules`）及工作区 `AGENTS.md`；**绝不触碰 `vendor/`、`cli-runtime/`、`@liepin`、`@job51`、`@beisen`、`@xs`（`59/59`）、供应链 4 专属 Bot、`account-bot-bindings.json`、任何活 `sessionId`、CAS Key（`sha12=2a6a79ec852a`）、`cordis.patch.yml`、`relay-agent`、传感 `com.ciqtek.ac-keepawake`**。
> - **定时任务迁移范围（仅 3 机共 8 条非猎聘任务，先 `--dry-run` 核对精确清单再 `--apply`）**：
>   - **Owner Local Mac**：`2` 条活跃 V2 寻聘任务（原地 V2 → V3 零双头升级）；
>   - **传感 Neo（`172.16.196.226`）**：**仅 `1` 条** `日间每小时一轮寻聘（智联+BOSS，猎聘不碰）`（保持 `status: "paused"` 绝不解暂停；**7 条猎聘定时任务 0-byte 跳过**）；
>   - **蔡梦晴·供应链 Neo（`172.16.196.74`）**：`5` 条活跃任务（4 条 BOSS/智联寻聘 → SOP V3 + 1 条 `每小时向HR反馈推荐简历进展` → Hourly Report SOP V3）；
>   - **陈锦 Neo / 宗莹 Neo / 韦笑兰 Neo-2**：**无需迁移 `schedule.json`**（陈锦/宗莹 `科技早报生成与存档` 0-byte 零触碰）。

### 3.1 准确车队分组、主机红线与定时迁移映射（6/6 CIQTEK HR Macs）

| 顺序 | 主机标识 / 使用人 | 分组与 `disabledPlatforms` | 公司直连局域网地址 | `schedule.json` 迁移计划 | 单机红线与专项验收重点 |
| :---: | :--- | :--- | :--- | :--- | :--- |
| **1** | **Owner Local Mac**（`hr-zhupeng-mac`，金丝雀） | **Group A**（`[]`） | Local workstation | **Dry-Run → `--apply`**：**2 条活跃 V2 任务**原地升 V3（零双头） | 首台金丝雀；核验 `recruiting:scheduled-sop-v3`（`order: 110`）生效、`0600` 备份、2 条任务 V2 标记清空且二次 Dry-Run `changed: false`、Group A `[]` 无损 |
| **2** | **陈锦 Neo** | **Group B**（`["liepin","51job"]`） | `ai001@172.16.198.214` | **不修改 `schedule.json`**（0 条迁移；`科技早报生成与存档` 0-byte 不动） | 严保 Group B `["liepin","51job"]`、CAS Key（`sha12=2a6a79ec852a`）、`cordis.patch.yml`、`relay-agent`、活 `sessionId`、`@xs 59/59` |
| **3** | **宗莹 Neo** | **Group B**（`["liepin","51job"]`） | `ciqtek-002@172.16.197.111` | **不修改 `schedule.json`**（0 条迁移；`科技早报生成与存档` 0-byte 不动） | 严保 Group B `["liepin","51job"]`、CAS Key（`sha12=2a6a79ec852a`）、`cordis.patch.yml`、`relay-agent`、活 `sessionId`、`@xs 59/59` |
| **4** | **韦笑兰 Neo-2** | **Group B**（`["liepin","51job"]`） | `weixiaolan@172.16.197.208` | **不修改 `schedule.json`**（0 条迁移） | 严保 Group B `["liepin","51job"]`、CAS Key（`sha12=2a6a79ec852a`）、`cordis.patch.yml`、`relay-agent`、活 `sessionId`、`@xs 59/59` |
| **5** | **传感 Neo** | **Group A**（`[]`） | `chuangan@172.16.196.226` | **Dry-Run → `--apply`**：**仅 1 条** `日间每小时一轮寻聘（智联+BOSS，猎聘不碰）`（保持 `paused`）；**7 条猎聘任务 0-byte 跳过** | **传感红线**：严保 **Group A `disabledPlatforms: []`**、`@liepin`/`@job51` 零改动、7 条猎聘任务逐字节零变更、`liepin-ledger.sqlite`、`platform-stop.json`、`com.ciqtek.ac-keepawake`、CAS Key（`sha12=2a6a79ec852a`）与活 `sessionId` |
| **6** | **蔡梦晴·供应链 Neo** | **Group B**（`["liepin","51job"]`） | `weixiaolan@172.16.196.74` | **Dry-Run → `--apply`**：**5 条活跃任务**（4 条 BOSS/智联寻聘 → SOP V3 + 1 条 `每小时向HR反馈推荐简历进展` → Hourly Report V3） | **供应链红线**：严保 Group B `["liepin","51job"]`、4 账号专属 Bot（`@boss`/`@boss-mengqing`/`@zhilian`/`@zhilian-mengqing`）与 `account-bot-bindings.json`、CAS Key（`sha12=2a6a79ec852a`）、活 `sessionId` 与 `@xs 59/59` |

### 3.2 单机顺序热挂操作手册（每台按序执行）

1. **检查并等待活跃 CLI 进程自然结束**：
   ```sh
   pgrep -af 'recruit-(boss|zhilian|liepin|51job)\.mjs' || true
   ```
   若存在活跃招聘 CLI 进程，耐心等待当前轮自然结束后再继续（严禁 `kill -9`）。
2. **建立 `0700` 私有备份快照（严禁 `/tmp`）**：
   ```sh
   umask 077
   BACKUP_DIR="$HOME/.dsh/backups/pre-item441-20261218"
   PLUGIN_DIR="$HOME/.dsh/profiles/desktop/.local-plugins/dsh-plugin-recruiting"
   BOTS_CONFIG_DIR="$HOME/.dsh/profiles/desktop"
   SCHED_FILE="$HOME/.dsh/storages/schedule.json"
   mkdir -p "${BACKUP_DIR}/presets-before" && chmod 700 "$BACKUP_DIR"
   cp -a "${PLUGIN_DIR}/dist" "${BACKUP_DIR}/dist"
   [ -f "${BOTS_CONFIG_DIR}/bots.json" ] && cp -a "${BOTS_CONFIG_DIR}/bots.json" "${BACKUP_DIR}/bots.json"
   [ -f "${SCHED_FILE}" ] && cp -a "${SCHED_FILE}" "${BACKUP_DIR}/schedule.json"
   ```
   同步将目标机当前工作区受外科式同步影响的 `AGENTS.md` 副本备份至 `${BACKUP_DIR}/presets-before/`。
3. **直连局域网原子热挂纯 `dist/`（零 `vendor/` 触碰）**：
   - 将 Node `v24.14.1` 构建的 `packages/dsh-plugin-recruiting/dist/` 经公司直连内网传输并原子替换至 `${PLUGIN_DIR}/dist`（先写入 `${PLUGIN_DIR}/dist.item441_tmp`，校验 SHA-256 后原子 `mv` 切换）。
4. **外科式非猎聘预设同步（严禁整文件覆盖 `bots.json`）**：
   - 仅就地补丁更新运行态 Bot 中 `@zp`（`persona`）、`@boss`（`specificRules`）、`@zhilian`（`specificRules`）的新增动态 SOP V3 与精简定时任务指引，以及工作区 `AGENTS.md`；
   - **逐字段断言未改动**：所有活 `sessionId`、供应链 4 专属 Bot、`@liepin`、`@job51`、`@beisen`、`@xs`（`tools.deny = 59/59`）、`cordis.patch.yml`、CAS Key（`sha12=2a6a79ec852a`）、`vendor/`、`relay-agent`、传感机 `com.ciqtek.ac-keepawake`。
5. **仅对 3 台目标机（Owner Local / 传感 / 供应链）执行定时任务 SOP V3 迁移（先 Dry-Run 核对、后 `--apply`）**：
   ```sh
   # Step 5a: 严格先执行 Dry-Run，人工核对 migratedTaskIds 与 skippedLiepinTaskIds 精确匹配预期数量
   #   - Owner Local: migrated=2 (v2->v3=2, hourly=0), liepin=0
   #   - Chuangan:    migrated=1 (paused Zhilian+BOSS ONLY), liepin=7 (0-byte skipped!)
   #   - Supply Chain: migrated=5 (4 sourcing + 1 hourly report), liepin=0
   node scripts/migrate-recruiting-schedules.mjs --dry-run --schedule-file "$HOME/.dsh/storages/schedule.json" --json

   # Step 5b: Dry-Run 100% 匹配后，执行 --apply（自动创建 0600 时间戳备份并原子落盘）
   node scripts/migrate-recruiting-schedules.mjs --apply --schedule-file "$HOME/.dsh/storages/schedule.json" --json

   # Step 5c: 再次 Dry-Run 复核严格幂等（必须返回 changed: false）
   node scripts/migrate-recruiting-schedules.mjs --dry-run --schedule-file "$HOME/.dsh/storages/schedule.json" --json
   ```
   > **硬约束**：若传感机 Step 5a Dry-Run 中 `migratedTaskIds` 长度 `!= 1` 或出现任意含「猎聘」专属任务，**立即中止，严禁执行 `--apply`**！
6. **干净重启 DSH Desktop（严格保留 `DARWIN_USER_TEMP_DIR`）**：
   - 执行主机既定保留 `DARWIN_USER_TEMP_DIR` 的干净重启流程（如 `bash scripts/launch-dsh-clean.sh`）。

### 3.3 单机上线后只读健康探针（全部通过方可推进下一台）

| # | 验收项 | 预期结果 |
| :---: | :--- | :--- |
| 1 | 纯 `dist/` SHA-256 与零 `vendor/` 漂移 | `dist/index.js`、`dist/client.js`、`dist/recruiting.css` SHA-256 与本次构建完全一致；`vendor/` 与 `cli-runtime/` 修改时间与哈希零变化 |
| 2 | DSH Core & Bridge 存活 | `http://127.0.0.1:7878` 返回 **`401`**；`RecruitingMobileBridge` 端口返回 **`401`/`200`**；`relay-agent` 运行正常 |
| 3 | Group A/B、CAS Key、`@xs` 与猎聘零漂移 | Group A（Owner Mac、传感 `172.16.196.226`）严格 `disabledPlatforms: []`；Group B 4 机（`172.16.198.214` / `172.16.197.111` / `172.16.197.208` / `172.16.196.74`）严格 `["liepin","51job"]`；CAS Key `sha12=2a6a79ec852a`、`cordis.patch.yml`、活 `sessionId`、`@xs tools.deny = 59/59`、`@liepin` / `@job51` / `@beisen` / 供应链 4 专属 Bot / 传感 `com.ciqtek.ac-keepawake` 全部零漂移 |
| 4 | `schedule.json` 迁移只读核验（3 机） | Owner `2/2` V3 零 V2 残留；传感 `1` 条智联+BOSS 为 V3 且仍为 `paused`，`7` 条猎聘任务与备份逐字节一致；供应链 `4` 寻聘 V3 + `1` 每小时汇报 V3；陈锦/宗莹 `schedule.json` 修改时间与哈希零变化；二次 Dry-Run 全部 `changed: false` |

---

## 4. 秒级无损回滚命令（Instant Rollback）

> 说明：引擎动态 SOP V3 为纯内存 `systemPrompt.section` 挂载，零数据库/账本 Schema 变更、零 `vendor/` 变更；`schedule.json` 既有 `$HOME/.dsh/backups/pre-item441-20261218/schedule.json` 整包备份，又有迁移脚本自带的 `0600` `.bak.<timestamp>` 备份，可 10 秒内 100% 原样回滚。

### 4.1 CIQTEK HR Mac 单机秒级回滚（从 `$HOME/.dsh/backups/pre-item441-20261218` 恢复）

```sh
# 1. 确认无活跃写操作 CLI 后退出 DSH Desktop
pgrep -af 'recruit-(boss|zhilian|liepin|51job)\.mjs' || true

# 2. 原子恢复 dist/、bots.json、AGENTS.md 与（如该机执行了迁移）schedule.json
BACKUP_DIR="$HOME/.dsh/backups/pre-item441-20261218"
PLUGIN_DIR="$HOME/.dsh/profiles/desktop/.local-plugins/dsh-plugin-recruiting"
BOTS_CONFIG_DIR="$HOME/.dsh/profiles/desktop"
SCHED_FILE="$HOME/.dsh/storages/schedule.json"

rm -rf "${PLUGIN_DIR}/dist.rollback_tmp" \
  && cp -a "${BACKUP_DIR}/dist" "${PLUGIN_DIR}/dist.rollback_tmp" \
  && mv "${PLUGIN_DIR}/dist" "${PLUGIN_DIR}/dist.failed_item441" \
  && mv "${PLUGIN_DIR}/dist.rollback_tmp" "${PLUGIN_DIR}/dist" \
  && rm -rf "${PLUGIN_DIR}/dist.failed_item441"

if [ -f "${BACKUP_DIR}/bots.json" ]; then
  cp -a "${BACKUP_DIR}/bots.json" "${BOTS_CONFIG_DIR}/bots.json"
fi

if [ -f "${BACKUP_DIR}/schedule.json" ]; then
  cp -a "${BACKUP_DIR}/schedule.json" "${SCHED_FILE}.rollback_tmp" \
    && chmod 600 "${SCHED_FILE}.rollback_tmp" \
    && mv "${SCHED_FILE}.rollback_tmp" "${SCHED_FILE}"
fi

# 3. 如有需要，从 ${BACKUP_DIR}/presets-before/ 恢复 AGENTS.md，
#    保留 DARWIN_USER_TEMP_DIR 干净重启 DSH Desktop 并复核 127.0.0.1:7878=401
```

### 4.2 代码仓库回滚

- `ciqtek-zhiyu-dsh`：`git revert <item-441-commit>` 并在 Node `v24.14.1` 下重新执行 `cd packages/dsh-plugin-recruiting && npm run build`。

---

## 5. 执行追踪表（Gate 3 批准后逐台勾选）

| 阶段 / 节点 | 分组 | `0700` 备份 | 活跃 CLI 等待 | 纯 `dist/` + 预设热挂 | `schedule.json` 迁移 | 只读健康探针 | 状态 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| `ciqtek-zhiyu-dsh`（`origin` + `team` `main`） | — | — | — | [ ] | — | [ ] | 待 Gate 3 批准 |
| 1. Owner Local Mac（金丝雀） | Group A `[]` | [ ] | [ ] | [ ] | [ ]（2 活跃 V2→V3） | [ ] | 待主干推送 |
| 2. 陈锦 Neo（`172.16.198.214`） | Group B | [ ] | [ ] | [ ] | —（0 迁移/不动早报） | [ ] | 待金丝雀通过 |
| 3. 宗莹 Neo（`172.16.197.111`） | Group B | [ ] | [ ] | [ ] | —（0 迁移/不动早报） | [ ] | 待前序通过 |
| 4. 韦笑兰 Neo-2（`172.16.197.208`） | Group B | [ ] | [ ] | [ ] | —（0 迁移） | [ ] | 待前序通过 |
| 5. 传感 Neo（`172.16.196.226`） | Group A `[]` | [ ] | [ ] | [ ] | [ ]（仅 1 智联+BOSS 暂停；7 猎聘 0 触碰） | [ ] | 待前序通过 |
| 6. 蔡梦晴·供应链 Neo（`172.16.196.74`） | Group B | [ ] | [ ] | [ ] | [ ]（5 活跃：4 寻聘 + 1 汇报） | [ ] | 待前序通过 |
