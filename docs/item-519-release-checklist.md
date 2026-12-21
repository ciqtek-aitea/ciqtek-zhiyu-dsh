# Item #519 上线发布与 6/6 国仪 HR Mac 纯 `dist/` 串行热挂清单（Gate 3 Release Checklist）

> **关联文档**：
> - Gate 1+2 合稿方案：[item-519-supply-chain-5-defects-spec.md](item-519-supply-chain-5-defects-spec.md)
> - Gate 3 验证报告：[item-519-verification-report.md](item-519-verification-report.md)
>
> **发布边界硬红线（全员严格遵守）**：
> - **纯 `dist/` + 4 份非猎聘通用手册热挂**：本次升级仅替换 `packages/dsh-plugin-recruiting/dist/`（4 份产物）与 4 份非猎聘/通用手册（`AGENTS.md`、`zp-dispatch-playbook/SKILL.md`、`boss-cli-manual/SKILL.md`、`zhilian-cli-manual/SKILL.md`），合计 **8 份锁定产物**；
> - **ZERO `vendor/recruiting-skills/` 变更**：Option 1 纯 `ciqtek-zhiyu-dsh` 单仓收口，不改 `recruiting-skills` 仓，不替换目标机 `vendor/recruiting-skills/`（`0 bytes`）；
> - **ZERO `schedule.json` / `bots.json` / `job-prompts.json` 变更**：全车队 6/6 机器的 `~/.dsh/storages/schedule.json`（含老板本机 BOSS 30 分钟定时 `schedule-e5bb2fdd-50e8-4d22-8867-6d754a47aeae`、传感 7 条活跃猎聘定时）、`~/.dsh/cache/bots/bots.json`（含活 `sessionId`、CAS Key、供应链 4 专属 Bot 人设）与 `job-prompts.json` 严格 **`0 bytes`** 不动；
> - **ZERO 猎聘 / 51job / 北森 / 提成 / 供应链策略触碰**：传感 `com.ciqtek.ac-keepawake` & `liepin-ledger.sqlite`、供应链 4 专属 Bot 绑定与 `boss:slot-2` `rev=3` 畅聊卡策略、`@xs`（`59/59`）、提成服 `47.111.167.219` 全部严格 **`0 bytes`** 触碰；
> - **ZERO 引力波节点触碰**：本次灰度**严禁触碰**外部引力波节点（`yinlibo-neo` / `yinlibo-air` / `yinlibo-ylb`），待国仪 6/6 HR Mac 稳定后另行排期；
> - **ZERO 移动端与网关触碰**：`apps/mobile/`、`patches/`、`services/relay-gateway/` 严格 `0 bytes` diff，无需重建 DMG。

---

## 1. Gate 3 签核基线与 8 份锁定产物指纹（Node `v24.14.1`）

| 锁定项 | 精确值 |
| :--- | :--- |
| **仓库与分支** | `ciqtek-zhiyu-dsh` · 分支 `zhupeng0812-pixel/audit-supply-chain-exposure`（线性基于 `546fd9788242`，见本分支最新本地 commit） |
| **全量门禁结果** | `npm run build` `0 err` · `npm run lint` `0 warn` · Vitest **`116/116` 文件 `751/751` 用例** + 超时 **`9/9`** · Golden Eval **`156/156`** · `beisen-offer` **`7/7`** · `security-audit.sh` **`0 findings`** · 工具与 `@xs tools.deny` **`59/59`** · 19 处零触碰路径 **`0 bytes` diff** |
| **1. `dist/client.js`** | `d38ebbde7a3f5a0d43866c72ceafaffbdec1555544cccb372e79e3383ff48103`（`1,142,940 B`） |
| **2. `dist/host/dsh-plugin.js`** | `c0de97d73e9da34701f24aeb390af256930fa28bf22734370a8ce321bde3da92`（`605,550 B`） |
| **3. `dist/index.js`** | `06f5853b708a4fad29a1d8d0529f04265c1c7b9d1b2ec705e7250dfde191ad5f`（`161 B`） |
| **4. `dist/recruiting.css`** | `d07ae9dc54029a183ac9ef63a5eb04c6fdddafbc2e6d09c06e7e7ecec1dbd12d`（`154,709 B`） |
| **5. `presets/zhiyu-recruiting/AGENTS.md`** | `2541ec6817e56dda9254096b481adb713aef94a3397b7cc22e4b89e4b4f67e31`（`24,762 B`） |
| **6. `presets/skills/zp-dispatch-playbook/SKILL.md`** | `03d48c218ea433b24534ccb69c370bd09c43d22887c0b2f5c5405d85a6c708b3`（`31,297 B`） |
| **7. `presets/skills/boss-cli-manual/SKILL.md`** | `8bee4ffbc1316119d067f3a2fee7561a4416d00377407a8865fae3c7b8661559`（`22,191 B`） |
| **8. `presets/skills/zhilian-cli-manual/SKILL.md`** | `5b26d0a0ad1d53d373af9c55cfc0cb9d817d0ef99316163b8faf7dbecc54881b`（`24,515 B`） |

### Gate 3 签核 Checklist

- [ ] **Owner 正式批准 Gate 3 合并推送与 6/6 国仪 HR Mac 纯 `dist/` 串行热挂**（未获书面批准绝不 `git push`、绝不触碰任何 HR 主机）。
- [ ] **复核 19 处零触碰路径 `git diff --stat 546fd97` 为空**，且 `guard-policy.ts` 仅含授权 3 处微调（`+21/-7` 行）。
- [ ] **复核 Node `v24.14.1` 8 份产物 SHA-256 与上表逐字一致**。

---

## 2. Step A — 主干线性推送（仅获 Owner 批准后执行）

1. 在 `ciqtek-zhiyu-dsh` 确认本次本地 commit 线性基于 `main`（`546fd9788242`），以 `--ff-only` 合并并推送（严禁 `--force`）；
2. `recruiting-skills` 仓库本次零改动，**严禁对其执行任何操作**。

---

## 3. Step B — 6/6 国仪 HR Mac 直连局域网严格串行热挂（纯 `dist/` + 4 份非猎聘手册）

> **传输与操作硬铁律**：
> - 全程使用 **公司直连局域网 SSH** 逐台串行推进（**ZERO `zhiyu-jump` 中转、ZERO `/tmp` 暂存、严禁并发重启**）；
> - **上一台全部只读健康探针与关键验收项全绿后，方可推进下一台**；
> - **全程 `0 bytes` 不动 `vendor/recruiting-skills/`、`schedule.json`、`bots.json`、活 `sessionId`、CAS Key、`job-prompts.json`、`com.ciqtek.ac-keepawake`、`liepin-ledger.sqlite`、`boss:slot-2` `rev=3` 畅聊卡策略**。

### 3.1 串行灰度顺序与单机重点验收项（6/6 国仪 HR Mac；严禁触碰引力波与 `47.111.167.219`）

| 顺序 | 主机标识 / 使用人 | 分组与 `disabledPlatforms` | 公司直连局域网地址 | 单机重点验收项与红线保护 |
| :---: | :--- | :--- | :--- | :--- |
| **1** | **Owner Local Mac**（`hr-zhupeng-mac`，金丝雀） | **Group A**（`[]`） | Local workstation | **绝不改动 BOSS 30 分钟定时**（`schedule.json` 0-byte）；① `127.0.0.1:7878` 返回 `401`；② BOSS 已登录槽位自动生成 `0600` `chat-coexistence-verification.json`；③ 智联卡片返回数字 `uid` 且传 `resumeNumber` 预览 0 `SOURCE_CANDIDATE_MISMATCH`；④ `@zp` 禁开回执新单生效且 `@xs` 维持 `59/59` |
| **2** | **陈锦 Neo** | **Group B**（`["liepin","51job"]`） | `ai001@172.16.198.214` | 探针 `401` + `schedule.json`/`bots.json`/`科技早报` 0-byte + BOSS `default` 自动装配 `0600` 共存收据 + `accept_attachment` 省略 `platform` 0 报猎聘未登录 |
| **3** | **宗莹 Neo** | **Group B**（`["liepin","51job"]`） | `ciqtek-002@172.16.197.111` | 探针 `401` + `schedule.json`/`bots.json` 0-byte + BOSS `default` 共存收据自动装配 + 常规寻聘无红标回执风暴 |
| **4** | **韦笑兰 Neo-2** | **Group B**（`["liepin","51job"]`） | `weixiaolan@172.16.197.208` | 探针 `401` + 活 `sessionId` 与 `schedule.json` 0-byte + BOSS `default` 共存收据自动装配 + `@xs 59/59` |
| **5** | **传感 Neo** | **Group A**（`[]`） | `chuangan@172.16.196.226` | **传感红线**：先记录 `schedule.json`（7 条猎聘定时）与 `com.ciqtek.ac-keepawake` 基线，等待活跃 `recruit-liepin.mjs` 自然退出后再热挂；验证 7 条猎聘定时、`liepin-ledger.sqlite` 与 `com.ciqtek.ac-keepawake` 100% 零漂移 + BOSS `default` 共存收据自动装配 |
| **6** | **蔡梦晴·供应链 Neo** | **Group B**（`["liepin","51job"]`） | `weixiaolan@172.16.196.74` | **5 项缺陷全量现场收口验收**：<br>① `zhilian:slot-2` 与 `zhilian:default` 打招呼 0 `SOURCE_CANDIDATE_MISMATCH`；<br>② `boss:slot-2` 自动生成 `slots/slot-2/chat-coexistence-verification.json`（`default` 原 `2026-12-09` 收据 0 字节不变），`recruit_channel_send` 恢复畅通；<br>③ 校准台重试 `73075266 周*`（`dsh-auto-push-boss-63cd84c7f9646766`）自动清理毒化 `appendTo` 成功建新批入知遇；<br>④ `@boss-mengqing` 对深页候选人（如 `77766871` / `72281676` / `791074987`）调 `recruit_channel_accept_attachment` 0 报「猎聘尚未登录」、0 报「缺少 `candidate.securityId`」；<br>⑤ `@zp` 收到专员回报不再反手开「收到…」新工单，任务页 0 新增红色假失败；<br>⑥ 4 专属 Bot 绑定与 `boss:slot-2` `rev=3` 畅聊卡策略 100% 原样保留 |

### 3.2 单机原子热挂标准步骤（每台严格按序执行）

1. **等待活跃招聘 CLI 进程自然退出（严禁强杀写进程）**：
   ```sh
   pgrep -af 'recruit-(boss|zhilian|liepin|51job)\.mjs' || true
   ```
   若存在活跃 CLI，等待其自然退出并再次确认输出为空后继续。

2. **建立 `0700` 私有备份快照与零改动基线校验（严禁 `/tmp`）**：
   ```sh
   umask 077
   BACKUP_DIR="$HOME/.dsh/backups/pre-item519-20261221"
   PLUGIN_DIR="$HOME/.dsh/profiles/desktop/.local-plugins/dsh-plugin-recruiting"
   SKILLS_ROOT="$HOME/.dsh/profiles/desktop/skills"
   WORKSPACE_DIR="$HOME/Documents/deepseek-harness/zhiyu-recruiting"
   SCHED_FILE="$HOME/.dsh/storages/schedule.json"
   BOTS_FILE="$HOME/.dsh/cache/bots/bots.json"
   PROMPTS_FILE="$HOME/.local/share/zhiyu-workbench/.workbench/job-prompts.json"
   mkdir -p "${BACKUP_DIR}/skills" && chmod 700 "$BACKUP_DIR"

   cp -a "${PLUGIN_DIR}/dist" "${BACKUP_DIR}/dist"
   [ -f "${WORKSPACE_DIR}/AGENTS.md" ] && cp -a "${WORKSPACE_DIR}/AGENTS.md" "${BACKUP_DIR}/AGENTS.md"
   for s in zp-dispatch-playbook boss-cli-manual zhilian-cli-manual; do
     [ -f "${SKILLS_ROOT}/${s}/SKILL.md" ] && cp -a "${SKILLS_ROOT}/${s}/SKILL.md" "${BACKUP_DIR}/skills/${s}.SKILL.md"
   done

   # 只读基线哈希：热挂前后 schedule.json / bots.json / job-prompts.json 必须 100% 逐字节一致
   [ -f "${SCHED_FILE}" ] && shasum -a 256 "${SCHED_FILE}" > "${BACKUP_DIR}/schedule.sha256.before"
   [ -f "${BOTS_FILE}" ] && shasum -a 256 "${BOTS_FILE}" > "${BACKUP_DIR}/bots.sha256.before"
   [ -f "${PROMPTS_FILE}" ] && shasum -a 256 "${PROMPTS_FILE}" > "${BACKUP_DIR}/job-prompts.sha256.before"
   ```

3. **经直连内网传输至私有 staging 目录（`${PLUGIN_DIR}/.stage_item519`，`0700`）并校验 8 份 SHA-256 与 §1 表逐字一致后原子切换**：
   ```sh
   mv "${PLUGIN_DIR}/dist" "${PLUGIN_DIR}/dist.old_item519" \
     && mv "${PLUGIN_DIR}/.stage_item519/dist" "${PLUGIN_DIR}/dist" \
     && rm -rf "${PLUGIN_DIR}/dist.old_item519"

   # 仅覆盖 4 份非猎聘/通用手册（严禁触碰 vendor/、liepin/51job/beisen Skill、bots.json、schedule.json）
   [ -d "${WORKSPACE_DIR}" ] && cp -f "${PLUGIN_DIR}/.stage_item519/AGENTS.md" "${WORKSPACE_DIR}/AGENTS.md"
   for s in zp-dispatch-playbook boss-cli-manual zhilian-cli-manual; do
     [ -d "${SKILLS_ROOT}/${s}" ] && cp -f "${PLUGIN_DIR}/.stage_item519/skills/${s}/SKILL.md" "${SKILLS_ROOT}/${s}/SKILL.md"
   done
   rm -rf "${PLUGIN_DIR}/.stage_item519"
   ```

4. **保留 `DARWIN_USER_TEMP_DIR` 干净重启 DSH Desktop**（如 `bash scripts/launch-dsh-clean.sh`）。

### 3.3 单机上线后只读健康探针（全部通过方可推进下一台）

| # | 验收项 | 预期结果 |
| :---: | :--- | :--- |
| 1 | 8 份发布产物 SHA-256 | 与 §1 锁定指纹表逐字一致 |
| 2 | DSH Core & Bridge 存活 | `curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:7878` 返回 **`401`**；`relay-agent` 正常存活 |
| 3 | `schedule.json` / `bots.json` / `job-prompts.json` 零改动 | `shasum -a 256 -c` 全部返回 **`OK`**（`0 bytes` 变动） |
| 4 | `vendor/recruiting-skills/` 零改动 | 未触碰目录，时间戳与哈希保持不变 |
| 5 | BOSS 共存收据自动装配 | 主号及已登录副号 `chat-coexistence-verification.json` 为 `0600` 常规文件（已有有效收据未被覆盖） |
| 6 | 工具与 `@xs` 隔离 | `@xs` 维持 `59/59` `tools.deny`；`@zp` 禁用回执新单守卫生效 |

---

## 4. `< 15` 秒单机无损回滚预案

1. **单机回滚（`< 15` 秒）**：
   ```sh
   pgrep -af 'recruit-(boss|zhilian|liepin|51job)\.mjs' || true
   # 确认无活跃 CLI 后退出 DSH Desktop，从备份原子恢复
   BACKUP_DIR="$HOME/.dsh/backups/pre-item519-20261221"
   PLUGIN_DIR="$HOME/.dsh/profiles/desktop/.local-plugins/dsh-plugin-recruiting"
   SKILLS_ROOT="$HOME/.dsh/profiles/desktop/skills"
   WORKSPACE_DIR="$HOME/Documents/deepseek-harness/zhiyu-recruiting"

   mv "${PLUGIN_DIR}/dist" "${PLUGIN_DIR}/dist.failed_item519" \
     && cp -a "${BACKUP_DIR}/dist" "${PLUGIN_DIR}/dist" \
     && rm -rf "${PLUGIN_DIR}/dist.failed_item519"
   [ -f "${BACKUP_DIR}/AGENTS.md" ] && cp -f "${BACKUP_DIR}/AGENTS.md" "${WORKSPACE_DIR}/AGENTS.md"
   for s in zp-dispatch-playbook boss-cli-manual zhilian-cli-manual; do
     [ -f "${BACKUP_DIR}/skills/${s}.SKILL.md" ] && cp -f "${BACKUP_DIR}/skills/${s}.SKILL.md" "${SKILLS_ROOT}/${s}/SKILL.md"
   done
   ```
   保留 `DARWIN_USER_TEMP_DIR` 重启 DSH 并核验 `127.0.0.1:7878 = 401`。
2. **数据零破坏性保障**：
   - `PushTransaction` 新增的 `accountId` 与 `batchContextSnapshot` 均为可选字段，旧版 Zod 无损兼容，无需清理或回滚交易账本；
   - 自动装配生成的 `0600` `chat-coexistence-verification.json` 100% 遵循上游 `bridge.mjs` 契约且绝不覆写既有有效收据，回滚插件后依然完全兼容。
3. **代码仓回滚**：`git revert <item-519-commit>` 后在 Node `v24.14.1` 下重新 `npm run build` 即可。
