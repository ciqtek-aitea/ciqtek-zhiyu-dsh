# Item #433 Stage 3 Track B（DSH 招聘插件）上线发布与 6/6 HR Mac 顺序热挂清单（Gate 3 Runbook）

> **关联文档**：
> - [docs/03-item-433-dsh-verification.md](docs/03-item-433-dsh-verification.md)
>
> **前置已完成状态**：
> - **Track A — 知遇平台（`ciqtek-italent-agent` `cfebfef79d93`）** 已在 `zhiyu.ciqtek.com` 生产稳定运行（服务端隐私清洗、`people.profile` / `candidate_snapshots.profile` 合并、PC + Mobile 冷蓝 `info` 主题已验）。
>
> **发布边界硬声明**：
> - 本次仅为 **Track B（`ciqtek-zhiyu-dsh`）纯插件 `dist/` + 外科式非猎聘预设热挂**；
> - **ZERO `vendor/` 变更**：`packages/dsh-plugin-recruiting/vendor/recruiting-skills/` 严格 `0 bytes` diff，无需重新打包或刷新各机 `cli-runtime`；
> - **ZERO Gravity Wave 触碰**：严禁触碰引力波节点（`yinlibo-neo` / `yinlibo-air` / `yinlibo-ylb`）任何 CLI、CAS 或 DSH 配置；
> - **ZERO 移动端发布**：`apps/mobile/` 严格 `0 bytes` diff，无需构建或分发 `DSH Bots` App；
> - **ZERO 提成服务器触碰**：严禁触碰 `47.111.167.219`（`commission.ciqtek.com`）；
> - **ZERO 猎聘/51job/北森/守卫改动**：`@liepin`、`@job51`、`@beisen`、`@xs`（维持 `tools.deny = 59/59`）、`liepin-cli-manual`、`51job-cli-manual`、`guard-policy.ts`、`commission-isolation.ts`、`patches/`、`services/relay-gateway/`、`package.json`、`package-lock.json` 全部严格 `0 bytes` diff；
> - **无需重建 DMG**：国仪 6/6 HR Mac 全程直连局域网严格串行热挂 `dist/` + 外科式非猎聘预设同步即可。

---

## 1. Gate 3 签核前必查门禁

- [ ] **Owner 明确批准 Track B Gate 3 推送与 6/6 HR Mac 灰度上线**（未经批准严禁任何 `git push` 或远端 HR Mac 变更）。
- [ ] **本地全量门禁全绿（Node `v24.14.1`）**：
  - 线性基于 `main`（`3031b63791db`），无冲突、无 `vendor/` 变更；
  - `npm run build`（`0 errors`，`dist/client.js` `1108.7 kB` + `dist/recruiting.css` `149.9 kB`）；
  - `npm run lint`（`0 warnings`、`0 errors`）；
  - Vitest `112/112` 文件 / `722/722` 用例全绿 + 独立 `cli-timeout-termination.test.ts` `9/9`；
  - Golden Eval **`130/130`**（含 `E-433-01..06` `6/6`、`E-430-01..08` `8/8`、`E-404` `10/10`、`E-387` `8/8`）；
  - `beisen-offer` `7/7` · `bash scripts/security-audit.sh` `0 findings`。
- [ ] **零触碰守卫**：工具数严格 **`59/59`** & `@xs tools.deny = 59/59`；全部禁止触碰路径 `0 bytes` diff；`presets/bots-team.json` 仅变动 `@zp` / `@zhilian` / `@boss`；零个人主目录路径、零密钥、零真实候选人 PII。

---

## 2. Step A — Track B（`ciqtek-zhiyu-dsh`）双远端推送（Owner 批准后执行）

1. 核对本地提交线性基于 `main`（`3031b63791db`），且在 Node `v24.14.1` 下完成 `cd packages/dsh-plugin-recruiting && npm run build`。
2. 以 strictly `--ff-only`（**严禁 `--force`**）合并至本地 `main`。
3. 双推 **`origin/main`** 与 **`team/main`**（跳过一切移动端构建、引力波节点及 `47.111.167.219` 提成服务器操作）。

---

## 3. Step B — 6/6 国仪 CIQTEK HR Mac 直连局域网严格顺序纯 `dist/` + 外科式非猎聘预设热挂

> **传输与操作硬红线**：
> - 全程严格采用 **公司内网直连 SSH** 逐台串行推进（**ZERO `zhiyu-jump` 中转、ZERO `/tmp` 暂存、严禁并发重启**），**上一台全部只读验收通过后方可推进下一台**。
> - 每台切换前**必须等待活跃 `recruit-(boss|zhilian|liepin|51job).mjs` 进程自然退出**，严禁强杀写操作进程制造 `account.lock`。
> - **本次热挂范围（最小精准）**：仅原子替换 `${PLUGIN_DIR}/dist` + 外科式补丁同步运行态中 `@zp`（`persona`）、`@boss`（`specificRules`）、`@zhilian`（`specificRules`）及 3 份非猎聘文档（`AGENTS.md`、`boss-cli-manual/SKILL.md`、`zhilian-cli-manual/SKILL.md`）。**不碰 `vendor/` 与 `cli-runtime/`**。
> - **绝对禁止触碰清单**：
>   - `vendor/recruiting-skills/`、`cli-runtime/`、`cordis.patch.yml`、Electron ASAR、`relay-agent`；
>   - `@liepin`、`@job51`、`@beisen`、`liepin-cli-manual`、`51job-cli-manual`、`@xs`（维持 `tools.deny = 59/59`）；
>   - 供应链 4 账号专属 Bot（`@boss` / `@boss-mengqing` / `@zhilian` / `@zhilian-mengqing`）与 `account-bot-bindings.json`；
>   - 所有 Bot 运行态活 `sessionId`、用户自定义绑定与历史会话；
>   - CAS 项目 Key（`sha12=2a6a79ec852a`）；
>   - 传感机 `disabledPlatforms: []`、`schedule.json`、`liepin-ledger.sqlite`、`platform-stop.json`、`com.ciqtek.ac-keepawake`；
>   - 引力波节点、`apps/mobile/`、`47.111.167.219`。

### 3.1 准确车队分组与主机红线（6/6 CIQTEK HR Macs）

| 顺序 | 主机标识 / 使用人 | 分组与 `disabledPlatforms` | 公司直连局域网地址 | 单机红线与专项验收重点 |
| :---: | :--- | :--- | :--- | :--- |
| **1** | **Owner Local Mac**（`hr-zhupeng-mac`，金丝雀） | **Group A**（`[]`） | Local workstation | 首台灰度验证；核验校准台冷蓝「站内沟通补充确认」渲染、`recruit_calibration_get` 回显、推送知遇携带 `profile + reason` 及 Group A `[]` 无损 |
| **2** | **陈锦 Neo** | **Group B**（`["liepin","51job"]`） | `ai001@172.16.198.214` | 严保 Group B `["liepin","51job"]`、CAS Key（`sha12=2a6a79ec852a`）、`cordis.patch.yml`、`relay-agent`、活 `sessionId`、`@xs 59/59` |
| **3** | **宗莹 Neo** | **Group B**（`["liepin","51job"]`） | `ciqtek-002@172.16.197.111` | 严保 Group B `["liepin","51job"]`、CAS Key（`sha12=2a6a79ec852a`）、`cordis.patch.yml`、`relay-agent`、活 `sessionId`、`@xs 59/59` |
| **4** | **韦笑兰 Neo-2** | **Group B**（`["liepin","51job"]`） | `weixiaolan@172.16.197.208` | 严保 Group B `["liepin","51job"]`、CAS Key（`sha12=2a6a79ec852a`）、`cordis.patch.yml`、`relay-agent`、活 `sessionId`、`@xs 59/59` |
| **5** | **传感 Neo** | **Group A**（`[]`） | `chuangan@172.16.196.226` | **传感红线**：严保 **Group A `disabledPlatforms: []`**、`@liepin` / `@job51` 零改动、`schedule.json`、`liepin-ledger.sqlite`、`platform-stop.json`、`com.ciqtek.ac-keepawake`、CAS Key（`sha12=2a6a79ec852a`）与活 `sessionId` |
| **6** | **蔡梦晴·供应链 Neo** | **Group B**（`["liepin","51job"]`） | `weixiaolan@172.16.196.74` | **供应链红线**：严保 Group B `["liepin","51job"]`、4 账号专属 Bot（`@boss`/`@boss-mengqing`/`@zhilian`/`@zhilian-mengqing`）与 `account-bot-bindings.json`、CAS Key（`sha12=2a6a79ec852a`）、活 `sessionId` 与 `@xs 59/59` |

### 3.2 单机顺序热挂操作手册（每台按序执行）

1. **检查并等待活跃 CLI 进程自然结束**：
   ```sh
   pgrep -af 'recruit-(boss|zhilian|liepin|51job)\.mjs' || true
   ```
   若存在活跃招聘 CLI 进程，耐心等待当前轮自然结束后再继续（严禁 `kill -9`）。
2. **建立 `0700` 私有备份快照（严禁 `/tmp`）**：
   ```sh
   umask 077
   BACKUP_DIR="$HOME/.dsh/backups/pre-item433-20261218"
   PLUGIN_DIR="$HOME/.dsh/profiles/desktop/.local-plugins/dsh-plugin-recruiting"
   BOTS_CONFIG_DIR="$HOME/.dsh/profiles/desktop"
   mkdir -p "${BACKUP_DIR}/presets-before" && chmod 700 "$BACKUP_DIR"
   cp -a "${PLUGIN_DIR}/dist" "${BACKUP_DIR}/dist"
   [ -f "${BOTS_CONFIG_DIR}/bots.json" ] && cp -a "${BOTS_CONFIG_DIR}/bots.json" "${BACKUP_DIR}/bots.json"
   ```
   同步将目标机当前工作区受外科式同步影响的 3 份非猎聘文档副本（`AGENTS.md`、`boss-cli-manual/SKILL.md`、`zhilian-cli-manual/SKILL.md`）备份至 `${BACKUP_DIR}/presets-before/`。
3. **直连局域网原子热挂纯 `dist/`（零 `vendor/` 触碰）**：
   - 将 Node `v24.14.1` 构建的 `packages/dsh-plugin-recruiting/dist/` 经公司直连内网传输并原子替换至 `${PLUGIN_DIR}/dist`（先写入 `${PLUGIN_DIR}/dist.item433_tmp`，校验 SHA-256 后原子 `mv` 切换）。
4. **外科式非猎聘预设同步（严禁整文件覆盖 `bots.json`）**：
   - 仅就地补丁更新运行态 Bot 中 `@zp`（`persona`）、`@boss`（`specificRules`）、`@zhilian`（`specificRules`）对应的新增站内沟通补证指引，以及 3 份非猎聘文档（`AGENTS.md`、`boss-cli-manual/SKILL.md`、`zhilian-cli-manual/SKILL.md`）；
   - **逐字段断言未改动**：所有活 `sessionId`、供应链 4 专属 Bot、`@liepin`、`@job51`、`@beisen`、`@xs`（`tools.deny = 59/59`）、`cordis.patch.yml`、CAS Key（`sha12=2a6a79ec852a`）、`vendor/`、`relay-agent`、传感机 `com.ciqtek.ac-keepawake`。
5. **干净重启 DSH Desktop（严格保留 `DARWIN_USER_TEMP_DIR`）**：
   - 执行主机既定保留 `DARWIN_USER_TEMP_DIR` 的干净重启流程（如 `bash scripts/launch-dsh-clean.sh`）。

### 3.3 单机上线后只读健康探针（全部通过方可推进下一台）

| # | 验收项 | 预期结果 |
| :---: | :--- | :--- |
| 1 | 纯 `dist/` SHA-256 与零 `vendor/` 漂移 | `dist/index.js`、`dist/client.js`、`dist/recruiting.css` SHA-256 与本次构建完全一致；`vendor/` 与 `cli-runtime/` 修改时间与哈希零变化 |
| 2 | DSH Core & Bridge 存活 | `http://127.0.0.1:7878` 返回 **`401`**；`RecruitingMobileBridge` 端口返回 **`401`/`200`**；`relay-agent` 运行正常 |
| 3 | Group A/B、CAS Key、`@xs` 与猎聘零漂移 | Group A（Owner Mac、传感 `172.16.196.226`）严格 `disabledPlatforms: []`；Group B 4 机（`172.16.198.214` / `172.16.197.111` / `172.16.197.208` / `172.16.196.74`）严格 `["liepin","51job"]`；CAS Key `sha12=2a6a79ec852a`、`cordis.patch.yml`、活 `sessionId`、`@xs tools.deny = 59/59`、`@liepin` / `@job51` / `@beisen` / 供应链 4 专属 Bot / 传感 `com.ciqtek.ac-keepawake` 全部零漂移 |
| 4 | Item #433 只读能力探针 | `recruit_calibration_get` 正常返回 `communicationConfirmations` 与 `handoffProfile` 字段；桌面校准台无补证候选人零视觉变化，有补证候选人以冷蓝 `info` 样式只读展示；历史 `index.json` 零明文手机号/邮箱/证件号/微信号 |

---

## 4. 秒级无损回滚命令（Instant Rollback）

> 说明：本次新增的 `communicationConfirmations` 与 `handoffProfile` 均为向后兼容可选字段，零 SQLite Schema 变更、零 `vendor/` 变更，回滚绝不损坏任何现有留痕人才库、审阅批次或会话数据。

### 4.1 CIQTEK HR Mac 单机秒级回滚（从 `$HOME/.dsh/backups/pre-item433-20261218` 恢复）

```sh
# 1. 确认无活跃写操作 CLI 后退出 DSH Desktop
pgrep -af 'recruit-(boss|zhilian|liepin|51job)\.mjs' || true

# 2. 原子恢复 dist/ 与外科式同步前的 bots.json / 非猎聘文档
BACKUP_DIR="$HOME/.dsh/backups/pre-item433-20261218"
PLUGIN_DIR="$HOME/.dsh/profiles/desktop/.local-plugins/dsh-plugin-recruiting"
BOTS_CONFIG_DIR="$HOME/.dsh/profiles/desktop"

rm -rf "${PLUGIN_DIR}/dist.rollback_tmp" \
  && cp -a "${BACKUP_DIR}/dist" "${PLUGIN_DIR}/dist.rollback_tmp" \
  && mv "${PLUGIN_DIR}/dist" "${PLUGIN_DIR}/dist.failed_item433" \
  && mv "${PLUGIN_DIR}/dist.rollback_tmp" "${PLUGIN_DIR}/dist" \
  && rm -rf "${PLUGIN_DIR}/dist.failed_item433"

if [ -f "${BACKUP_DIR}/bots.json" ]; then
  cp -a "${BACKUP_DIR}/bots.json" "${BOTS_CONFIG_DIR}/bots.json"
fi

# 3. 如有需要，从 ${BACKUP_DIR}/presets-before/ 恢复 3 份非猎聘文档，
#    保留 DARWIN_USER_TEMP_DIR 干净重启 DSH Desktop 并复核 127.0.0.1:7878=401
```

### 4.2 代码仓库回滚

- `ciqtek-zhiyu-dsh`：`git revert <item-433-track-b-commit>` 并在 Node `v24.14.1` 下重新执行 `cd packages/dsh-plugin-recruiting && npm run build`。

---

## 5. 执行追踪表（Gate 3 批准后逐台勾选）

| 阶段 / 节点 | 分组 | `0700` 备份 | 活跃 CLI 等待 | 纯 `dist/` + 预设热挂 | 只读健康探针 | 状态 |
| :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| Track B `ciqtek-zhiyu-dsh`（`origin` + `team` `main`） | — | — | — | [ ] | [ ] | 待 Gate 3 批准 |
| 1. Owner Local Mac（金丝雀） | Group A `[]` | [ ] | [ ] | [ ] | [ ] | 待主干推送 |
| 2. 陈锦 Neo（`172.16.198.214`） | Group B | [ ] | [ ] | [ ] | [ ] | 待金丝雀通过 |
| 3. 宗莹 Neo（`172.16.197.111`） | Group B | [ ] | [ ] | [ ] | [ ] | 待前序通过 |
| 4. 韦笑兰 Neo-2（`172.16.197.208`） | Group B | [ ] | [ ] | [ ] | [ ] | 待前序通过 |
| 5. 传感 Neo（`172.16.196.226`） | Group A `[]` | [ ] | [ ] | [ ] | [ ] | 待前序通过 |
| 6. 蔡梦晴·供应链 Neo（`172.16.196.74`） | Group B | [ ] | [ ] | [ ] | [ ] | 待前序通过 |
