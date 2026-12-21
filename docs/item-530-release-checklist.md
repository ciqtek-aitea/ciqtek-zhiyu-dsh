# Item #530 全项目系统性根治 6/6 国仪 HR Mac 串行热挂与回滚清单（Gate 3 Release Checklist）

> **关联文档**：
> - Gate 1+2 合稿方案：[item-530-project-wide-systemic-optimization-spec.md](item-530-project-wide-systemic-optimization-spec.md)
> - Gate 3 验证报告：[item-530-verification-report.md](item-530-verification-report.md)
>
> **发布边界硬红线（全员严格遵守）**：
> - **发布产物范围**：仅替换每台机插件目录下的 `dist/`（4 份构建产物）、`vendor/recruiting-skills/packages/boss/`（6 个变更文件）与 `vendor/recruiting-skills/packages/zhilian/`（6 个变更文件）+ `cli-bundle-manifest.json`，以及 4 份非猎聘通用手册（`AGENTS.md`、`zp-dispatch-playbook/SKILL.md`、`boss-cli-manual/SKILL.md`、`zhilian-cli-manual/SKILL.md`）；
> - **ZERO 猎聘 / 51job 捆绑 CLI 变更**：目标机 `vendor/recruiting-skills/packages/liepin/` 与 `vendor/recruiting-skills/packages/51job/` 严格 **`0 bytes`** 不触碰（热挂前后整目录 SHA-256 校验必一致）；
> - **ZERO `schedule.json` / `bots.json` / `job-prompts.json` 变更**：全车队 6/6 机器的 `$HOME/.dsh/storages/schedule.json`（含老板本机 BOSS 30 分钟定时、传感 7 条活跃猎聘定时）、`$HOME/.dsh/cache/bots/bots.json`（含活 `sessionId`、CAS Key、供应链 4 专属 Bot 人设与人工自定义 Bot 名）与 `job-prompts.json` 严格 **`0 bytes`** 不动；
> - **ZERO 传感 / 供应链 / 北森 / 提成策略触碰**：传感 `com.ciqtek.ac-keepawake` & `liepin-ledger.sqlite`、供应链 `boss:slot-2` `rev=3` 畅聊卡策略 & `default` 历史 `2026-12-09` 实测共存收据、`@xs`（`59/59` 且 `commission-isolation.ts` `0` 字节 diff）、提成服 `47.111.167.219` 全部严格 **`0 bytes`** 触碰；
> - **ZERO 引力波节点触碰**：本次灰度**严禁触碰**任何外部引力波节点（`yinlibo-neo` / `yinlibo-air` / `yinlibo-ylb`）；
> - **ZERO 移动端与网关触碰**：`apps/mobile/`、`patches/`、`services/relay-gateway/`、`services/dingtalk-bridge/` 严格 `0 bytes` diff，无需重建 DMG；
> - **ZERO `/tmp`、ZERO `zhiyu-jump`、ZERO 强杀 CLI**：全程公司直连内网 SSH 串行推进，所有暂存与备份均放在 `$HOME/.dsh/` 私有 `0700` 目录，等待活跃 `recruit-*.mjs` 进程自然退出后方可重启。

---

## 1. Gate 3 签核基线与完整产物指纹（Node `v24.14.1`）

| 锁定项 | 精确值 |
| :--- | :--- |
| **双仓锁定提交** | `ciqtek-zhiyu-dsh`：`zhupeng0812-pixel/item-530-systemic-opt`（基于 `6d985a3adea5`，含 Phase 3A `5777fccf334d` + Phase 3B 本地提交）<br>`recruiting-skills`：`zhupeng0812-pixel/item-530-rs` @ **`f53adcd185954d26c1ce2ac42f5b8409d39fdaf1`**（基于 `82cb44ecd9d3`） |
| **全量门禁汇总** | `ciqtek-zhiyu-dsh`：`build` 0 err · `lint` 0 warn · Vitest **`118/118` 文件 `775/775` 用例** + 超时 **`9/9`** + `beisen-offer` **`7/7`** · Golden Eval **`168/168`** · `security-audit.sh` **`0 findings`** · `@xs` **`59/59`** · 21 处零触碰路径 **`0 bytes`**<br>`recruiting-skills`：`npm test` **`1531/1531`**（含 `T-530-RS-01..12`）· `check` `653` 文件 · `contract` **`33/33`** · `browser` **`13/13`** · `liepin-browser` **`2/2`** · `packages/{liepin,51job}` **`0 bytes`** |
| **1. `dist/client.js`** | `a8ad96aa1cab9fc139141483f57d231fdc7bd0a3bc9046583ae7ca410808501e`（`1,143,431 B`） |
| **2. `dist/host/dsh-plugin.js`** | `bcf4760356235f4724e5bb9e7bece0eb291b04d78950b4efe889ac493058b999`（`627,399 B`） |
| **3. `dist/index.js`** | `06f5853b708a4fad29a1d8d0529f04265c1c7b9d1b2ec705e7250dfde191ad5f`（`161 B`） |
| **4. `dist/recruiting.css`** | `d07ae9dc54029a183ac9ef63a5eb04c6fdddafbc2e6d09c06e7e7ecec1dbd12d`（`154,709 B`） |
| **5. `presets/zhiyu-recruiting/AGENTS.md`** | `d5a40f6c6cc58f520c50466906030c00758fef2dc7551432f2b10da3dd8b3c34`（`25,714 B`） |
| **6. `presets/skills/zp-dispatch-playbook/SKILL.md`** | `158ead1dbe14d20471885b36477a6c3a61aa484121ce29a3dea25cfc6844ba94`（`31,727 B`） |
| **7. `presets/skills/boss-cli-manual/SKILL.md`** | `2bcca64139933396b91486b0ec2a7cdf1c2db66ab0da70729c8e5332414240a1`（`23,460 B`） |
| **8. `presets/skills/zhilian-cli-manual/SKILL.md`** | `1fc018963b02c12662deed3992610a0e828c692f2fadcaf32707e1a73e496fec`（`25,641 B`） |
| **9. `vendor/.../cli-bundle-manifest.json`** | `8b2cf2f1e353573dfa34c2d68252e05d68e745c6cef175c622bdc986ee33ffab`（`commitSha: f53adcd18595`） |
| **10. `vendor/.../packages/boss/`（6 文件）** | `platform.mjs` `ba18b392...` · `chat-events.mjs` `433881db...` · `adapter.mjs` `316d49cb...` · `bridge.mjs` `a4760876...` · `operations.mjs` `a8917cd2...` · `search-cursor.mjs` `fce0aa46...`（完整 64 位见 [item-530-verification-report.md §5.2](item-530-verification-report.md)） |
| **11. `vendor/.../packages/zhilian/`（6 文件）** | `commands.mjs` `7321844b...` · `dispatch.mjs` `faee5335...` · `errors.mjs` `c45453c3...` · `api.mjs` `291109d7...` · `online-export.mjs` `0bdaec81...` · `zhilian.mjs` `678045eb...`（完整 64 位见 [item-530-verification-report.md §5.2](item-530-verification-report.md)） |

### Gate 3 签核前置门禁 Checklist

- [ ] **GPT-6.3-Astra（`effort=max`）独立双仓交叉审核通过**（无 P0/P1 阻断项）。
- [ ] **Owner 正式书面批准 Gate 3 合并推送与 6/6 国仪 HR Mac 串行热挂**（未获书面批准严禁 `git push`、严禁触碰任何 HR 主机）。
- [ ] **复核双仓全部零触碰路径 `0 bytes` diff**（尤其 `packages/liepin/`、`packages/51job/`、`commission-isolation.ts`、`package*.json`、`apps/mobile/`）。
- [ ] **复核 Node `v24.14.1` 全部锁定产物 SHA-256 与上表逐字一致**。

---

## 2. Step A — 双仓线性推送（仅获审核 + Owner 批准后执行）

1. **`recruiting-skills`**：确认 `zhupeng0812-pixel/item-530-rs`（`f53adcd185954d26c1ce2ac42f5b8409d39fdaf1`）线性基于 `cli-dev`（`82cb44ecd9d3`），以 `--ff-only` 合并并推送（严禁 `--force`）；
2. **`ciqtek-zhiyu-dsh`**：确认 `zhupeng0812-pixel/item-530-systemic-opt` 线性基于 `main`（`6d985a3adea5`），以 `--ff-only` 合并并推送（严禁 `--force`）。

---

## 3. Step B — 6/6 国仪 HR Mac 公司直连内网严格串行热挂

> **传输与操作铁律**：
> - 全程 **公司直连局域网 SSH** 严格串行推进（**ZERO `zhiyu-jump`、ZERO `/tmp` 暂存、严禁并发重启、严禁强杀 CLI**）；
> - **上一台全部只读探针与专项验收全绿后，方可推进下一台**；
> - **全程 `0 bytes` 不动目标机 `vendor/recruiting-skills/packages/{liepin,51job}`、`schedule.json`、`bots.json`、活 `sessionId`、CAS Key、`job-prompts.json`、`com.ciqtek.ac-keepawake`、`liepin-ledger.sqlite`、`boss:slot-2` `rev=3` 畅聊卡策略与既有 `live_slot_verified` 实测共存收据**。

### 3.1 串行灰度顺序与单机专项验收项（6/6 国仪 HR Mac；严禁触碰引力波与 `47.111.167.219`）

| 顺序 | 主机标识 / 使用人 | 分组与 `disabledPlatforms` | 公司直连局域网地址 | 单机重点验收项与红线保护 |
| :---: | :--- | :--- | :--- | :--- |
| **1** | **Owner Local Mac**（金丝雀） | **Group A**（`[]`） | Local workstation | 绝不动 BOSS 30m 定时（`schedule.json` 0-byte）；`127.0.0.1:7878=401`；BOSS 推荐游标脱困推进 `>3` 页；空正文/脏令牌拦截 + 401 恢复 0 幽灵告警；`@xs 59/59`；观察 1–2 个完整定时周期与 24h Token 对比无异常再推进下一台 |
| **2** | **陈锦 Neo** | **Group B**（`["liepin","51job"]`） | `ai001@172.16.198.214` | 探针 `401` + `schedule.json`/`bots.json`/`科技早报` 0-byte + 独立轮次计时 & 卡片三账 + 自定义 `botDisplayName` 与真实 `activeAccountName` 分栏清晰展示 |
| **3** | **宗莹 Neo** | **Group B**（`["liepin","51job"]`） | `ciqtek-002@172.16.197.111` | 探针 `401` + 配置 0-byte + BOSS 微信/联系方式零误判 `pending_accept`（存量误标自动自愈）+ 定时简报 0 原生 `bot_send_message` 拒错 |
| **4** | **韦笑兰 Neo-2** | **Group B**（`["liepin","51job"]`） | `weixiaolan@172.16.197.208` | 探针 `401` + 活 `sessionId` & `schedule.json` 0-byte + 智联下载标已读保留 9 位聊天 UID + 智联 IM PDF 导出 0 纯数字 400 + `@xs 59/59` |
| **5** | **传感 Neo** | **Group A**（`[]`） | `chuangan@172.16.196.226` | **传感最高红线**：先锁基线哈希并等待活跃 `recruit-liepin.mjs` 自然退出；验证 `vendor/.../packages/liepin/`、`liepin-cli-manual`、7 条猎聘定时、`liepin-ledger.sqlite`、`com.ciqtek.ac-keepawake` **100% `0 bytes` 漂移**；`@liepin` 保留全部 `8/8` 兼容工具 |
| **6** | **蔡梦晴·供应链 Neo** | **Group B 多账号**（`["liepin","51job"]`） | `weixiaolan@172.16.196.74` | **多账号全量收口**：`default` 与 `slot-2` 独立游标/轮次计时/令牌缓存 0 串号；4 专属 Bot 人设与 `boss:slot-2` `rev=3` 畅聊卡策略 0-byte；`default` 历史 `2026-12-09` 实测共存收据 0-byte 保留；`slot-2` 使用诚实 `dsh_protocol_baseline_allowlist` 收据无伪造字段 |

### 3.2 单机原子热挂标准步骤（每台严格按序执行，0 `/tmp`）

1. **等待活跃招聘 CLI 进程自然退出（严禁强杀写进程）**：
   ```sh
   pgrep -af 'recruit-(boss|zhilian|liepin|51job)\.mjs' || true
   ```
   输出必须为空方可继续。

2. **建立 `0700` 私有备份快照并锁定零触碰基线 SHA-256**：
   ```sh
   umask 077
   BACKUP_DIR="$HOME/.dsh/backups/pre-item530-20261221"
   PLUGIN_DIR="$HOME/.dsh/profiles/desktop/.local-plugins/dsh-plugin-recruiting"
   VENDOR_DIR="${PLUGIN_DIR}/vendor/recruiting-skills"
   SKILLS_ROOT="$HOME/.dsh/profiles/desktop/skills"
   WORKSPACE_DIR="$HOME/Documents/deepseek-harness/zhiyu-recruiting"
   SCHED_FILE="$HOME/.dsh/storages/schedule.json"
   BOTS_FILE="$HOME/.dsh/cache/bots/bots.json"
   PROMPTS_FILE="$HOME/.local/share/zhiyu-workbench/.workbench/job-prompts.json"
   mkdir -p "${BACKUP_DIR}/skills" "${BACKUP_DIR}/vendor/packages" && chmod 700 "$BACKUP_DIR"

   cp -a "${PLUGIN_DIR}/dist" "${BACKUP_DIR}/dist"
   [ -d "${VENDOR_DIR}/packages/boss" ] && cp -a "${VENDOR_DIR}/packages/boss" "${BACKUP_DIR}/vendor/packages/boss"
   [ -d "${VENDOR_DIR}/packages/zhilian" ] && cp -a "${VENDOR_DIR}/packages/zhilian" "${BACKUP_DIR}/vendor/packages/zhilian"
   [ -f "${VENDOR_DIR}/cli-bundle-manifest.json" ] && cp -a "${VENDOR_DIR}/cli-bundle-manifest.json" "${BACKUP_DIR}/vendor/cli-bundle-manifest.json"
   [ -f "${WORKSPACE_DIR}/AGENTS.md" ] && cp -a "${WORKSPACE_DIR}/AGENTS.md" "${BACKUP_DIR}/AGENTS.md"
   for s in zp-dispatch-playbook boss-cli-manual zhilian-cli-manual; do
     [ -f "${SKILLS_ROOT}/${s}/SKILL.md" ] && cp -a "${SKILLS_ROOT}/${s}/SKILL.md" "${BACKUP_DIR}/skills/${s}.SKILL.md"
   done

   # 锁定零改动基线哈希（热挂后必须 100% 逐字节一致）
   [ -f "${SCHED_FILE}" ] && shasum -a 256 "${SCHED_FILE}" > "${BACKUP_DIR}/schedule.sha256.before"
   [ -f "${BOTS_FILE}" ] && shasum -a 256 "${BOTS_FILE}" > "${BACKUP_DIR}/bots.sha256.before"
   [ -f "${PROMPTS_FILE}" ] && shasum -a 256 "${PROMPTS_FILE}" > "${BACKUP_DIR}/job-prompts.sha256.before"
   (cd "${VENDOR_DIR}/packages/liepin" && find . -type f | sort | xargs shasum -a 256) > "${BACKUP_DIR}/vendor-liepin.sha256.before"
   (cd "${VENDOR_DIR}/packages/51job" && find . -type f | sort | xargs shasum -a 256) > "${BACKUP_DIR}/vendor-51job.sha256.before"
   ```

3. **经直连内网传输至私有 staging 目录（`${PLUGIN_DIR}/.stage_item530`，`0700`），核对全部 SHA-256 与 §1 表逐字一致后原子切换**：
   ```sh
   STAGE="${PLUGIN_DIR}/.stage_item530"
   # 1) 原子切换 dist/
   mv "${PLUGIN_DIR}/dist" "${PLUGIN_DIR}/dist.old_item530" \
     && mv "${STAGE}/dist" "${PLUGIN_DIR}/dist" \
     && rm -rf "${PLUGIN_DIR}/dist.old_item530"

   # 2) 仅替换 vendor/recruiting-skills/packages/{boss,zhilian} 与 manifest（严禁触碰 liepin/ 与 51job/！）
   mv "${VENDOR_DIR}/packages/boss" "${VENDOR_DIR}/packages/boss.old_item530" \
     && mv "${STAGE}/vendor/packages/boss" "${VENDOR_DIR}/packages/boss" \
     && rm -rf "${VENDOR_DIR}/packages/boss.old_item530"
   mv "${VENDOR_DIR}/packages/zhilian" "${VENDOR_DIR}/packages/zhilian.old_item530" \
     && mv "${STAGE}/vendor/packages/zhilian" "${VENDOR_DIR}/packages/zhilian" \
     && rm -rf "${VENDOR_DIR}/packages/zhilian.old_item530"
   cp -f "${STAGE}/vendor/cli-bundle-manifest.json" "${VENDOR_DIR}/cli-bundle-manifest.json"

   # 3) 仅覆盖 4 份非猎聘通用手册
   [ -d "${WORKSPACE_DIR}" ] && cp -f "${STAGE}/AGENTS.md" "${WORKSPACE_DIR}/AGENTS.md"
   for s in zp-dispatch-playbook boss-cli-manual zhilian-cli-manual; do
     [ -d "${SKILLS_ROOT}/${s}" ] && cp -f "${STAGE}/skills/${s}/SKILL.md" "${SKILLS_ROOT}/${s}/SKILL.md"
   done
   rm -rf "${STAGE}"
   ```

4. **保留 `DARWIN_USER_TEMP_DIR` 干净重启 DSH Desktop**（`bash scripts/launch-dsh-clean.sh`）。

### 3.3 单机上线后只读健康探针（全部通过方可推进下一台）

| # | 验收项 | 验证命令 / 预期结果 |
| :---: | :--- | :--- |
| 1 | 全部锁定产物 SHA-256 | `dist/`（4 份）+ 4 份手册 + `vendor/packages/{boss,zhilian}`（12 文件）+ `manifest` 与 §1 / 验证报告 §5 逐字一致 |
| 2 | DSH Core & Bridge 存活 | `curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:7878` 返回 **`401`** |
| 3 | 4/4 平台 CLI `--help` 冒烟 | 用 DSH 内置 Node 跑 `recruit-{boss,zhilian,liepin,51job}.mjs --help` 4/4 退出码 `0`；`recruit-zhilian whoami --help` 含 `--probe-session-stop` |
| 4 | 零改动基线逐字节复验 | `shasum -a 256 -c` 校验 `schedule.json`、`bots.json`、`job-prompts.json` 全 `OK`；`vendor/packages/{liepin,51job}` 整目录 SHA-256 与 `.before` 100% 相同 |
| 5 | 工具与 `@xs` 隔离墙 | `@xs` 维持 `59/59` `tools.deny`；Group A `@liepin` 保留全部 `8/8` 兼容工具 |

---

## 4. `< 15` 秒单机无损回滚预案

1. **单机原子回滚（`< 15` 秒，0 `/tmp`）**：
   ```sh
   pgrep -af 'recruit-(boss|zhilian|liepin|51job)\.mjs' || true
   # 确认无活跃 CLI 后退出 DSH Desktop，从 0700 私有备份原子恢复
   BACKUP_DIR="$HOME/.dsh/backups/pre-item530-20261221"
   PLUGIN_DIR="$HOME/.dsh/profiles/desktop/.local-plugins/dsh-plugin-recruiting"
   VENDOR_DIR="${PLUGIN_DIR}/vendor/recruiting-skills"
   SKILLS_ROOT="$HOME/.dsh/profiles/desktop/skills"
   WORKSPACE_DIR="$HOME/Documents/deepseek-harness/zhiyu-recruiting"

   mv "${PLUGIN_DIR}/dist" "${PLUGIN_DIR}/dist.failed_item530" \
     && cp -a "${BACKUP_DIR}/dist" "${PLUGIN_DIR}/dist" \
     && rm -rf "${PLUGIN_DIR}/dist.failed_item530"
   mv "${VENDOR_DIR}/packages/boss" "${VENDOR_DIR}/packages/boss.failed_item530" \
     && cp -a "${BACKUP_DIR}/vendor/packages/boss" "${VENDOR_DIR}/packages/boss" \
     && rm -rf "${VENDOR_DIR}/packages/boss.failed_item530"
   mv "${VENDOR_DIR}/packages/zhilian" "${VENDOR_DIR}/packages/zhilian.failed_item530" \
     && cp -a "${BACKUP_DIR}/vendor/packages/zhilian" "${VENDOR_DIR}/packages/zhilian" \
     && rm -rf "${VENDOR_DIR}/packages/zhilian.failed_item530"
   [ -f "${BACKUP_DIR}/vendor/cli-bundle-manifest.json" ] \
     && cp -f "${BACKUP_DIR}/vendor/cli-bundle-manifest.json" "${VENDOR_DIR}/cli-bundle-manifest.json"
   [ -f "${BACKUP_DIR}/AGENTS.md" ] && cp -f "${BACKUP_DIR}/AGENTS.md" "${WORKSPACE_DIR}/AGENTS.md"
   for s in zp-dispatch-playbook boss-cli-manual zhilian-cli-manual; do
     [ -f "${BACKUP_DIR}/skills/${s}.SKILL.md" ] && cp -f "${BACKUP_DIR}/skills/${s}.SKILL.md" "${SKILLS_ROOT}/${s}/SKILL.md"
   done
   ```
   保留 `DARWIN_USER_TEMP_DIR` 重启 DSH 并核验 `127.0.0.1:7878 = 401`。
2. **数据 100% 向前/向后兼容**：
   - `RoundProgressSnapshot.deliveryId`、`ChannelSessionStatus.statusVersion`、`search-cursors.json` 新增 `currentPage`/`highWaterPage`、`inbox-reconcile-store` 自愈状态均为增量可选兼容字段，回滚无需清理任何账本、游标或缓存；
   - 既有 `live_slot_verified` 实测共存收据零改动；回滚旧版 `bridge.mjs` 时如遇新槽位 `dsh_protocol_baseline_allowlist` 收据，可重新同步登录或旧版自愈补齐。
3. **双仓代码回滚**：两仓均保持线性独立 commit，必要时 `git revert` 秒级回退并重跑 `npm run build` + `bundle-recruiting-cli.mjs`。
