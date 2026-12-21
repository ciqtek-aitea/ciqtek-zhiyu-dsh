# Item #510 上线发布与 6/6 国仪 HR Mac 纯 `dist/` 串行热挂清单（Gate 3 Release Checklist）

> **关联文档**：
> - Gate 1+2 合稿方案：[item-510-calibration-single-source-of-truth-spec.md](item-510-calibration-single-source-of-truth-spec.md)
> - Gate 3 验证报告：[item-510-verification-report.md](item-510-verification-report.md)
>
> **发布边界硬红线（全员严格遵守）**：
> - **纯 `dist/` + 4 份非猎聘通用手册热挂**：本次升级仅替换 `packages/dsh-plugin-recruiting/dist/` 与 4 份非猎聘/通用手册（`AGENTS.md`、`zp-dispatch-playbook/SKILL.md`、`boss-cli-manual/SKILL.md`、`zhilian-cli-manual/SKILL.md`）；
> - **ZERO `vendor/recruiting-skills/` 变更**：不改 `recruiting-skills` 仓，不替换目标机 `vendor/recruiting-skills/`（`0 bytes`）；
> - **ZERO `schedule.json` 变更**：全车队 6/6 机器的 `~/.dsh/storages/schedule.json`（含老板本机 BOSS 30 分钟定时 `schedule-e5bb2fdd-50e8-4d22-8867-6d754a47aeae`、传感 7 条活跃猎聘定时）严格 **`0 bytes`** 不动；
> - **ZERO 猎聘 / 51job / 北森 / 提成 / 供应链配置触碰**：传感 `com.ciqtek.ac-keepawake` & `liepin-ledger.sqlite`、供应链 4 专属 Bot 绑定与 `boss:slot-2` `rev=3` 畅聊卡策略、`bots.json`（含活 `sessionId`、CAS Key）、`@xs`（`59/59`）、提成服 `47.111.167.219` 全部严格 **`0 bytes`** 触碰；
> - **ZERO 引力波节点触碰**：本次灰度**严禁触碰**引力波节点（`yinlibo-neo` / `yinlibo-air` / `yinlibo-ylb`），待国仪 6/6 HR Mac 稳定后另行排期；
> - **ZERO 移动端与网关触碰**：`apps/mobile/`、`patches/`、`services/relay-gateway/` 严格 `0 bytes` diff，无需重建 DMG。

---

## 1. Gate 3 签核基线与构建产物指纹（Node `v24.14.1`）

| 锁定项 | 精确值 |
| :--- | :--- |
| **仓库与分支** | `ciqtek-zhiyu-dsh` · 分支 `zhupeng0812-pixel/audit-calibration-keywords-bot`（基于 `524164c`，见本分支最新本地 commit） |
| **全量门禁结果** | `npm run build` `0 err` · `npm run lint` `0 warn` · Vitest **`115/115` 文件 `743/743` 用例** + 超时 **`9/9`** · Golden Eval **`150/150`** · `beisen-offer` **`7/7`** · `security-audit.sh` **`0 findings`** · 工具与 `@xs tools.deny` **`59/59`** · 15 路径 **`0 bytes` diff** |
| **`dist/client.js` SHA-256** | `d38ebbde7a3f5a0d43866c72ceafaffbdec1555544cccb372e79e3383ff48103`（`1,142,940 B`） |
| **`dist/host/dsh-plugin.js` SHA-256** | `ac1abdf7bd493c4d674607dda8f2f9b7b7593197cd1b8e35c0d364a5cca63805`（`592,529 B`） |
| **`dist/index.js` SHA-256** | `06f5853b708a4fad29a1d8d0529f04265c1c7b9d1b2ec705e7250dfde191ad5f`（`161 B`） |
| **`dist/recruiting.css` SHA-256** | `d07ae9dc54029a183ac9ef63a5eb04c6fdddafbc2e6d09c06e7e7ecec1dbd12d`（`154,709 B`） |
| **`presets/zhiyu-recruiting/AGENTS.md` SHA-256** | `c9ec9deef7f82514627c752b8a7a4535ff02f7257cdfb042edf1a52ea041dc7e` |
| **`presets/skills/zp-dispatch-playbook/SKILL.md` SHA-256** | `4b66a5c9110a9e87c7b3f90ea8728fd0c6f725d68d61b00f8d3290def54a43cb` |
| **`presets/skills/boss-cli-manual/SKILL.md` SHA-256** | `aab7d41ccbe4d5a51507dbf57841e2175ad791c92720ac73bdd26e6c21e90d7d` |
| **`presets/skills/zhilian-cli-manual/SKILL.md` SHA-256** | `d340e72456c49c5361f3a45dede5a4f5b4f37fde13b140bacc1032deb3ea756e` |

### Gate 3 签核 Checklist

- [ ] **Owner 正式批准 Gate 3 合并推送与 6/6 国仪 HR Mac 纯 `dist/` 串行热挂**（未获书面批准绝不 `git push`、绝不触碰任何 HR 主机）。
- [ ] **复核 15 处零触碰路径 `git diff --stat` 为空**，且 `vendor/recruiting-skills/` 严格 `0 bytes` 变化。
- [ ] **复核 Node `v24.14.1` 产物哈希与上表逐字一致**。

---

## 2. Step A — 主干线性推送（仅获 Owner 批准后执行）

1. 在 `ciqtek-zhiyu-dsh` 确认本次本地 commit 线性基于 `main`（`524164c`），以 `--ff-only` 合并并推送（严禁 `--force`）；
2. `recruiting-skills` 仓库本次无任何改动，**严禁对其执行任何操作**。

---

## 3. Step B — 6/6 国仪 HR Mac 直连局域网严格串行热挂（纯 `dist/` + 4 份非猎聘手册）

> **传输与操作硬铁律**：
> - 全程使用 **公司直连局域网 SSH** 逐台串行推进（**ZERO `zhiyu-jump` 中转、ZERO `/tmp` 暂存、严禁并发重启**）；
> - **上一台全部只读健康探针与校准台真源冒烟通过后，方可推进下一台**；
> - **全程 `0 bytes` 不动 `vendor/recruiting-skills/`、`schedule.json`、`bots.json`、活 `sessionId`、CAS Key、`job-prompts.json`、`com.ciqtek.ac-keepawake`、`boss:slot-2` `rev=3` 畅聊卡策略**。

### 3.1 串行灰度顺序与单机验收红线（6/6 国仪 HR Mac；严禁触碰引力波与 `47.111.167.219`）

| 顺序 | 主机标识 / 使用人 | 分组与 `disabledPlatforms` | 公司直连局域网地址 | 单机重点验收项与红线保护 |
| :---: | :--- | :--- | :--- | :--- |
| **1** | **Owner Local Mac**（`hr-zhupeng-mac`，金丝雀） | **Group A**（`[]`） | Local workstation | **绝不改动 BOSS 30 分钟定时**（`schedule.json` 0-byte 不动）；① 首轮智联/BOSS 回合搜前已注入 `recruiting:calibration-truth` 且智联历史 12-11 多词自动展开为单短词；② 校准台抽屉智联词条展示内联警示与一键拆词按钮；③ 单账号修改 1 条旧 `boss:jobId` 岗保存主画像后 `recruit_job_prompt_get` 立即命中新版 `v2` 与 `platformKeywords`；④ 新评审轮次落盘含 `jobPromptVersion`；⑤ `@xs` 会话 0 注入 |
| **2** | **陈锦 Neo** | **Group B**（`["liepin","51job"]`） | `ai001@172.16.198.214` | 验证 `recruiting:calibration-truth` 仅含 BOSS/智联（0 猎聘/51job），`schedule.json` 与 `科技早报` 0-byte |
| **3** | **宗莹 Neo** | **Group B**（`["liepin","51job"]`） | `ciqtek-002@172.16.197.111` | 验证校准台抽屉智联校验、搜前真源注入与 `schedule.json` 0-byte |
| **4** | **韦笑兰 Neo-2** | **Group B**（`["liepin","51job"]`） | `weixiaolan@172.16.197.208` | 验证探针 `401`、活 `sessionId` 保留、`@xs 59/59` 与 `schedule.json` 0-byte |
| **5** | **传感 Neo** | **Group A**（`[]`） | `chuangan@172.16.196.226` | **传感红线**：先记录 `schedule.json`（7 条猎聘定时）与 `com.ciqtek.ac-keepawake` 状态基线，等待活跃 `recruit-liepin.mjs` 自然退出后再热挂纯 `dist/`，验证 7 条猎聘定时、`liepin-ledger.sqlite` 与 `com.ciqtek.ac-keepawake` 100% 零漂移 |
| **6** | **蔡梦晴·供应链 Neo** | **Group B**（`["liepin","51job"]`） | `weixiaolan@172.16.196.74` | **供应链红线**：验证 `@boss-mengqing`（`slot-2`）调用 `recruit_job_prompt_get` 省略 `account` 自动锁定 `slot-2` 零串读主号；验证 4 专属 Bot 绑定与 `boss:slot-2` `rev=3` 畅聊卡策略 100% 原样保留 |

### 3.2 单机原子热挂标准步骤（每台严格按序执行）

1. **等待活跃招聘 CLI 进程自然退出（严禁强杀写进程）**：
   ```sh
   pgrep -af 'recruit-(boss|zhilian|liepin|51job)\.mjs' || true
   ```
   若存在活跃 CLI，等待其自然退出并再次确认输出为空后继续。

2. **建立 `0700` 私有备份快照与零改动基线校验（严禁 `/tmp`）**：
   ```sh
   umask 077
   BACKUP_DIR="$HOME/.dsh/backups/pre-item510-20261221"
   PLUGIN_DIR="$HOME/.dsh/profiles/desktop/.local-plugins/dsh-plugin-recruiting"
   SKILLS_ROOT="$HOME/.dsh/profiles/desktop/skills"
   WORKSPACE_DIR="$HOME/Documents/deepseek-harness/zhiyu-recruiting"
   SCHED_FILE="$HOME/.dsh/storages/schedule.json"
   PROMPTS_FILE="$HOME/.local/share/zhiyu-workbench/.workbench/job-prompts.json"
   mkdir -p "${BACKUP_DIR}/skills" && chmod 700 "$BACKUP_DIR"

   cp -a "${PLUGIN_DIR}/dist" "${BACKUP_DIR}/dist"
   [ -f "${WORKSPACE_DIR}/AGENTS.md" ] && cp -a "${WORKSPACE_DIR}/AGENTS.md" "${BACKUP_DIR}/AGENTS.md"
   for s in zp-dispatch-playbook boss-cli-manual zhilian-cli-manual; do
     [ -f "${SKILLS_ROOT}/${s}/SKILL.md" ] && cp -a "${SKILLS_ROOT}/${s}/SKILL.md" "${BACKUP_DIR}/skills/${s}.SKILL.md"
   done

   # 只读基线哈希：热挂前后 schedule.json 与 job-prompts.json 必须 100% 逐字节一致
   [ -f "${SCHED_FILE}" ] && shasum -a 256 "${SCHED_FILE}" > "${BACKUP_DIR}/schedule.sha256.before"
   [ -f "${PROMPTS_FILE}" ] && shasum -a 256 "${PROMPTS_FILE}" > "${BACKUP_DIR}/job-prompts.sha256.before"
   ```

3. **经直连内网传输至私有 staging 目录（`${PLUGIN_DIR}/.stage_item510`，`0700`）并校验 SHA-256 与 §1 表逐字一致后原子切换**：
   ```sh
   mv "${PLUGIN_DIR}/dist" "${PLUGIN_DIR}/dist.old_item510" \
     && mv "${PLUGIN_DIR}/.stage_item510/dist" "${PLUGIN_DIR}/dist" \
     && rm -rf "${PLUGIN_DIR}/dist.old_item510"

   # 仅覆盖 4 份非猎聘/通用手册（严禁触碰 vendor/、liepin/51job/beisen Skill、bots.json、schedule.json）
   [ -d "${WORKSPACE_DIR}" ] && cp -f "${PLUGIN_DIR}/.stage_item510/AGENTS.md" "${WORKSPACE_DIR}/AGENTS.md"
   for s in zp-dispatch-playbook boss-cli-manual zhilian-cli-manual; do
     [ -d "${SKILLS_ROOT}/${s}" ] && cp -f "${PLUGIN_DIR}/.stage_item510/skills/${s}/SKILL.md" "${SKILLS_ROOT}/${s}/SKILL.md"
   done
   rm -rf "${PLUGIN_DIR}/.stage_item510"
   ```

4. **保留 `DARWIN_USER_TEMP_DIR` 干净重启 DSH Desktop**（如 `bash scripts/launch-dsh-clean.sh`）。

### 3.3 单机上线后只读健康探针（全部通过方可推进下一台）

| # | 验收项 | 预期结果 |
| :---: | :--- | :--- |
| 1 | `dist/` 与 4 份手册 SHA-256 | 与 §1 指纹表逐字一致 |
| 2 | DSH Core & Bridge 存活 | `curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:7878` 返回 **`401`**；`relay-agent` 正常存活 |
| 3 | `schedule.json` & `job-prompts.json` 零改动 | `shasum -a 256 -c "${BACKUP_DIR}/schedule.sha256.before"` 与 `job-prompts.sha256.before` 均 **`OK`**（0 字节变动） |
| 4 | `vendor/recruiting-skills/` 零改动 | 未触碰目录，时间戳与哈希保持不变 |
| 5 | 工具与 `@xs` 隔离 | `@xs` 维持 `59/59` `tools.deny` 且 `0 bytes` 校准台注入；对应平台 Bot 搜前生效 |

---

## 4. `< 15` 秒单机无损回滚预案

1. **单机回滚（`< 15` 秒）**：
   ```sh
   pgrep -af 'recruit-(boss|zhilian|liepin|51job)\.mjs' || true
   # 确认无活跃 CLI 后退出 DSH Desktop，从备份原子恢复
   BACKUP_DIR="$HOME/.dsh/backups/pre-item510-20261221"
   PLUGIN_DIR="$HOME/.dsh/profiles/desktop/.local-plugins/dsh-plugin-recruiting"
   SKILLS_ROOT="$HOME/.dsh/profiles/desktop/skills"
   WORKSPACE_DIR="$HOME/Documents/deepseek-harness/zhiyu-recruiting"

   mv "${PLUGIN_DIR}/dist" "${PLUGIN_DIR}/dist.failed_item510" \
     && cp -a "${BACKUP_DIR}/dist" "${PLUGIN_DIR}/dist" \
     && rm -rf "${PLUGIN_DIR}/dist.failed_item510"
   [ -f "${BACKUP_DIR}/AGENTS.md" ] && cp -f "${BACKUP_DIR}/AGENTS.md" "${WORKSPACE_DIR}/AGENTS.md"
   for s in zp-dispatch-playbook boss-cli-manual zhilian-cli-manual; do
     [ -f "${BACKUP_DIR}/skills/${s}.SKILL.md" ] && cp -f "${BACKUP_DIR}/skills/${s}.SKILL.md" "${SKILLS_ROOT}/${s}/SKILL.md"
   done
   ```
   保留 `DARWIN_USER_TEMP_DIR` 重启 DSH 并核验 `127.0.0.1:7878 = 401`。
2. **数据零破坏性保障**：
   - `review-candidates.json` 新增的 `jobPromptKey` / `jobPromptVersion` / `jobPromptUpdatedAt` / `jobPromptCalibrationStatus` 均为可选字段，旧版 Zod 自动忽略，无需回滚轮次或人才库；
   - `job-prompts.json` 中升级后的 `all:title:*` 保留完整 `prompt`、`platformKeywords`、`revisions`、`autoPushConfig` 及对应 `archivedJobs`，旧版插件完全可读无损。
3. **代码仓回滚**：`git revert <item-510-commit>` 后在 Node `v24.14.1` 下重新 `npm run build` 即可。
