# Item #501 上线发布与 6/6 HR Mac 串行热挂清单（Gate 3 Release Checklist）

> **关联文档**：
> - Gate 1+2 根因与方案定稿：[item-501-boss-inbox-and-zhilian-false-pending-spec.md](item-501-boss-inbox-and-zhilian-false-pending-spec.md)
> - Gate 3 验证报告：[item-501-verification-report.md](item-501-verification-report.md)
>
> **发布边界硬红线（全员严格遵守）**：
> - **严禁改动老板本机 BOSS 30 分钟定时频次**（`schedule-e5bb2fdd-50e8-4d22-8867-6d754a47aeae` 等一切 `schedule.json` 严格 `0 bytes` 不动）；
> - **本次热挂范围严格收口**：仅同步 `packages/dsh-plugin-recruiting/dist/` + 离线打包的 `packages/dsh-plugin-recruiting/vendor/recruiting-skills/` + **仅 2 个 Skill 文件**（`presets/skills/boss-cli-manual/SKILL.md`、`presets/skills/zhilian-cli-manual/SKILL.md`）；
> - **ZERO 猎聘/51job/北森/提成触碰**：传感 7 条猎聘定时任务、`liepin-ledger.sqlite`、`platform-stop.json`、`@liepin` / `@job51` / `@beisen` / `@xs`（维持 `59/59`）、`vendor/recruiting-skills/packages/{liepin,51job}`、`liepin-cli-manual`、`51job-cli-manual`、`beisen-flow-manual`、`guard-policy.ts`、`commission-isolation.ts`、`bots.json`（含活 `sessionId`、CAS Key `sha12=2a6a79ec852a`）、`schedule.json` 全部严格 **`0 bytes`** 变更；
> - **ZERO 引力波节点触碰**：本次灰度**严禁触碰**引力波节点（`yinlibo-neo` / `yinlibo-air` / `yinlibo-ylb`）的任何 CLI、CAS 或 DSH 运行态配置；待国仪 6/6 HR Mac 稳定后另行排期评估；
> - **ZERO 移动端与提成中台触碰**：`apps/mobile/`、`patches/`、`services/relay-gateway/` 严格 `0 bytes` diff；严禁触碰 `47.111.167.219`（`commission.ciqtek.com`）；无需重建 DMG。

---

## 1. Gate 3 签核前双仓基线与必查门禁

| 项目 | 锁定值 |
| :--- | :--- |
| **Track 1 (`recruiting-skills`)** | 分支 `zhupeng0812-pixel/item-501-boss-inbox` · Commit **`82cb44ecd9d32195b96e6080cdad7c61912d6843`**（`1519/1519` PASS） |
| **Track 2 (`ciqtek-zhiyu-dsh`)** | 基于 `main` @ `3489b1b368c3846920d3da62276301c18724461b` · 分支 `zhupeng0812-pixel/execute-orca-chat-scratch`（本工作树本地 commit，见 `git log -1`） |
| **`dist/host/dsh-plugin.js` SHA-256** | `cfc7110e0ebb6d0351adc861c433290550235c275ac4bf162878237e5de5fc3f` |
| **`dist/index.js` SHA-256** | `06f5853b708a4fad29a1d8d0529f04265c1c7b9d1b2ec705e7250dfde191ad5f` |
| **`dist/client.js` SHA-256** | `21e2598c345e918e0804c93426c0eb8b110ea3cf47434ba6dc50e003b5f5b748` |
| **`dist/recruiting.css` SHA-256** | `08bb30b250297e9797c3466c268cc4d6c7d31d19399bdf23fbd137c788bfc2a6` |
| **`boss-cli-manual/SKILL.md` SHA-256** | `a5668ee45e1f496594aad20417fad6dfa1f4958d2b760535cb323e5d807fea0f` |
| **`zhilian-cli-manual/SKILL.md` SHA-256** | `02eabbdc1a1a76b51b832ea0e72d1a8ab1d4f9b3a66886225644eaa191561c75` |

### 签核 Checklist

- [ ] **Owner 正式批准 Gate 3 双仓推送与 6/6 国仪 HR Mac 串行热挂**（未获批准绝不 `git push`、绝不触碰任何目标主机）。
- [ ] **双仓门禁全绿（Node `v24.14.1`）**：Track 1 `1519/1519` · Track 2 `npm run build`（`0 errors`）· `npm run lint`（`0 warnings`）· Vitest `114/114` 文件 `736/736` 用例 + 超时单测 `9/9` · Golden Eval **`144/144`** · `beisen-offer` `7/7` · `security-audit.sh` `0 findings`。
- [ ] **零触碰守卫确认**：原生工具 `59/59`、`@xs tools.deny` `59/59`、全部 15 处零触碰路径 `0 bytes` diff、`vendor/recruiting-skills/packages/{liepin,51job}` 逐字节无变化。

---

## 2. Step A — 双仓线性推送（仅在 Owner 批准后执行）

1. **`recruiting-skills`**：确认 `82cb44ecd9d32195b96e6080cdad7c61912d6843` 线性基于远端主干，strictly `--ff-only` 合并并推送（严禁 `--force`）。
2. **`ciqtek-zhiyu-dsh`**：确认本地提交线性基于 `main`（`3489b1b368c3`），Node `v24.14.1` 下重新校验 `bundle-recruiting-cli.mjs` 与 `npm run build` 哈希一致后，strictly `--ff-only` 合并并推送至 `origin/main` 与 `team/main`（严禁 `--force`）。

---

## 3. Step B — 6/6 国仪 HR Mac 直连局域网严格串行热挂（`dist/` + `vendor/` + 仅 2 个 Skill）

> **传输与操作硬铁律**：
> - 全程使用 **公司直连局域网 SSH** 逐台串行推进（**ZERO `zhiyu-jump` 中转、ZERO `/tmp` 暂存、严禁并发重启**）；
> - **上一台全部只读健康探针与首轮收件验证通过后，方可推进下一台**；
> - **每台绝不触碰 `schedule.json`、`bots.json`、活 `sessionId`、CAS Key、`cordis.patch.yml`、`relay-agent`、传感 `com.ciqtek.ac-keepawake`**。

### 3.1 串行灰度车队顺序与单机红线（6/6 CIQTEK HR Macs；不含引力波节点）

| 顺序 | 主机标识 / 使用人 | 分组与 `disabledPlatforms` | 公司直连局域网地址 | 单机重点验收项与保护红线 |
| :---: | :--- | :--- | :--- | :--- |
| **1** | **Owner Local Mac**（`hr-zhupeng-mac`，金丝雀） | **Group A**（`[]`） | Local workstation | **绝不改动 BOSS 30 分钟定时频次**（`schedule.json` 0-byte 不动）；首轮验证 BOSS 原生 8 页回放/`partial_unread` 非假绿灯 + 智联 53 条脏 `pending_download` 自愈归零 |
| **2** | **陈锦 Neo** | **Group B**（`["liepin","51job"]`） | `ai001@172.16.198.214` | 验证小号（152 水位）`live-platform-jobs` + `roles: []` 消除 `UNREAD_JOB_SCOPE_MISMATCH` 降级与假绿灯 + 12 条智联脏态自愈；保 Group B 与 `科技早报` 0-byte |
| **3** | **宗莹 Neo** | **Group B**（`["liepin","51job"]`） | `ciqtek-002@172.16.197.111` | 验证 28 条智联「当前沟通职位」假 `pending_download` 自愈归零 + BOSS 非盲态；保 Group B 与 `科技早报` 0-byte |
| **4** | **韦笑兰 Neo-2** | **Group B**（`["liepin","51job"]`） | `weixiaolan@172.16.197.208` | 验证 BOSS/智联收件对账与降级护栏生效；保 Group B、活 `sessionId` 与 `@xs 59/59` |
| **5** | **传感 Neo** | **Group A**（`[]`） | `chuangan@172.16.196.226` | **传感红线**：先记录 `schedule.json`（含 7 条猎聘定时）与 `vendor/recruiting-skills/packages/liepin` 的切换前后 SHA-256 严格逐字节一致；保 Group A `[]`、`liepin-ledger.sqlite`、`platform-stop.json`、`com.ciqtek.ac-keepawake` 0 漂移 |
| **6** | **蔡梦晴·供应链 Neo** | **Group B**（`["liepin","51job"]`） | `weixiaolan@172.16.196.74` | 验证 Pillar 4 `boss:slot-2` / `zhilian:slot-2` 附件下载严格落入各自槽位工作区（0 次 `LEDGER_REPLAY_REQUIRED`）；保 4 专属 Bot 与 `account-bot-bindings.json` 零漂移 |

### 3.2 单机原子热挂标准步骤（每台按序执行）

1. **等待活跃招聘 CLI 进程自然退出（严禁强杀写进程）**：
   ```sh
   pgrep -af 'recruit-(boss|zhilian|liepin|51job)\.mjs' || true
   ```
   若存在活跃 CLI，耐心等待其自然退出并再次确认 `pgrep` 输出为空后再继续（严禁 `kill -9` 制造 `account.lock`）。

2. **建立 `0700` 私有全量备份快照（严禁 `/tmp`）**：
   ```sh
   umask 077
   BACKUP_DIR="$HOME/.dsh/backups/pre-item501-20261220"
   PLUGIN_DIR="$HOME/.dsh/profiles/desktop/.local-plugins/dsh-plugin-recruiting"
   SKILLS_ROOT="$HOME/.dsh/profiles/desktop/skills"
   SCHED_FILE="$HOME/.dsh/storages/schedule.json"
   mkdir -p "${BACKUP_DIR}/skills" && chmod 700 "$BACKUP_DIR"

   cp -a "${PLUGIN_DIR}/dist" "${BACKUP_DIR}/dist"
   [ -d "${PLUGIN_DIR}/vendor/recruiting-skills" ] && cp -a "${PLUGIN_DIR}/vendor/recruiting-skills" "${BACKUP_DIR}/vendor-recruiting-skills"
   [ -f "${SKILLS_ROOT}/boss-cli-manual/SKILL.md" ] && cp -a "${SKILLS_ROOT}/boss-cli-manual/SKILL.md" "${BACKUP_DIR}/skills/boss-cli-manual.SKILL.md"
   [ -f "${SKILLS_ROOT}/zhilian-cli-manual/SKILL.md" ] && cp -a "${SKILLS_ROOT}/zhilian-cli-manual/SKILL.md" "${BACKUP_DIR}/skills/zhilian-cli-manual.SKILL.md"

   # 记录 schedule.json 只读基线哈希（全程严禁修改 schedule.json）
   [ -f "${SCHED_FILE}" ] && shasum -a 256 "${SCHED_FILE}" > "${BACKUP_DIR}/schedule.sha256.before"
   ```
   > **传感机额外红线基线**：同步记录 `find "${PLUGIN_DIR}/vendor/recruiting-skills/packages/liepin" -type f | sort | xargs shasum -a 256 > "${BACKUP_DIR}/vendor-liepin.sha256.before"`，热挂后必须逐字节一致。

3. **经公司直连内网原子替换 `dist/`、`vendor/recruiting-skills/` 与仅 2 个 Skill 文件**：
   - 将构建产物传输至目标机临时 staging 目录（放在 `${PLUGIN_DIR}/.stage_item501` 内、`0700` 权限，严禁 `/tmp`）；
   - 校验 staging 内 `dist/host/dsh-plugin.js`、`dist/client.js`、`boss-cli-manual/SKILL.md`、`zhilian-cli-manual/SKILL.md` 的 SHA-256 与 §1 表逐字一致；
   - 原子 `mv` 切换：
     ```sh
     mv "${PLUGIN_DIR}/dist" "${PLUGIN_DIR}/dist.old_item501" \
       && mv "${PLUGIN_DIR}/.stage_item501/dist" "${PLUGIN_DIR}/dist" \
       && rm -rf "${PLUGIN_DIR}/dist.old_item501"

     mkdir -p "${PLUGIN_DIR}/vendor"
     if [ -d "${PLUGIN_DIR}/vendor/recruiting-skills" ]; then
       mv "${PLUGIN_DIR}/vendor/recruiting-skills" "${PLUGIN_DIR}/vendor/recruiting-skills.old_item501"
     fi
     mv "${PLUGIN_DIR}/.stage_item501/vendor-recruiting-skills" "${PLUGIN_DIR}/vendor/recruiting-skills" \
       && rm -rf "${PLUGIN_DIR}/vendor/recruiting-skills.old_item501"

     # 仅覆盖 boss-cli-manual 与 zhilian-cli-manual 2 个 Skill 文件（严禁触碰 liepin/51job/beisen Skill）
     cp -f "${PLUGIN_DIR}/.stage_item501/skills/boss-cli-manual/SKILL.md" "${SKILLS_ROOT}/boss-cli-manual/SKILL.md"
     cp -f "${PLUGIN_DIR}/.stage_item501/skills/zhilian-cli-manual/SKILL.md" "${SKILLS_ROOT}/zhilian-cli-manual/SKILL.md"
     rm -rf "${PLUGIN_DIR}/.stage_item501"
     ```

4. **干净重启 DSH Desktop（严格保留 `DARWIN_USER_TEMP_DIR`）**：
   - 执行本机既定保留 `DARWIN_USER_TEMP_DIR` 的启动脚本（如 `bash scripts/launch-dsh-clean.sh`），避免 Electron 临时目录偏移引发 WebView/Keychain 异常。

### 3.3 单机上线后只读健康探针（全部通过方可推进下一台）

| # | 验收项 | 命令 / 预期结果 |
| :---: | :--- | :--- |
| 1 | 产物 SHA-256 精确一致 | `dist/host/dsh-plugin.js`、`dist/client.js`、`boss-cli-manual/SKILL.md`、`zhilian-cli-manual/SKILL.md` SHA-256 与 §1 完全一致 |
| 2 | DSH Core & Bridge 存活 | `curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:7878` 返回 **`401`**；`relay-agent` 存活 |
| 3 | `schedule.json` 零改动校验（含老板 30m 定时 & 传感 7 条猎聘定时） | `shasum -a 256 -c "${BACKUP_DIR}/schedule.sha256.before"` 返回 **`OK`**（逐字节 0 变更） |
| 4 | 传感机猎聘 `vendor/` 零漂移校验 | 切换后 `vendor/recruiting-skills/packages/liepin` 全部文件 SHA-256 与 `vendor-liepin.sha256.before` 逐字节一致 |
| 5 | 分组、CAS Key 与 `@xs` 守卫 | Group A（Owner Mac、传感）`disabledPlatforms: []`；Group B 4 机 `["liepin","51job"]`；CAS Key `sha12=2a6a79ec852a`、`cordis.patch.yml`、活 `sessionId`、`@xs 59/59`、传感 `com.ciqtek.ac-keepawake` 全部零漂移 |
| 6 | 业务实效观测（首轮自然触发或只读对账） | BOSS `recruit_channel_inbox` 恢复真实未读或显式 `partial_unread` 且绝不出现假「收件已清」；智联存量假 `pending_download` 在 `history` 后自动归零；供应链副号下载无 `LEDGER_REPLAY_REQUIRED` |

---

## 4. 秒级无损回滚预案（< 15 秒）

> **数据结构兼容性**：`InboxReconcileStore` 新增字段（`lastCheckedMsgTimeMs`、`historyVerifiedNoAttachmentMsgTimeMs`）均为可选纯数值字段，旧版 `sanitizeLoadedState` 自动安全忽略未知字段，**零 SQLite/JSON Schema 破坏**，回滚无需改动账本或状态文件。

### 4.1 单机秒级回滚（从 `$HOME/.dsh/backups/pre-item501-20261220` 原地恢复）

```sh
# 1. 等待活跃 CLI 自然退出，随后退出 DSH Desktop
pgrep -af 'recruit-(boss|zhilian|liepin|51job)\.mjs' || true

# 2. 原子恢复 dist/、vendor/recruiting-skills/ 与 2 个 Skill 文件
BACKUP_DIR="$HOME/.dsh/backups/pre-item501-20261220"
PLUGIN_DIR="$HOME/.dsh/profiles/desktop/.local-plugins/dsh-plugin-recruiting"
SKILLS_ROOT="$HOME/.dsh/profiles/desktop/skills"

rm -rf "${PLUGIN_DIR}/dist.rollback_tmp" \
  && cp -a "${BACKUP_DIR}/dist" "${PLUGIN_DIR}/dist.rollback_tmp" \
  && mv "${PLUGIN_DIR}/dist" "${PLUGIN_DIR}/dist.failed_item501" \
  && mv "${PLUGIN_DIR}/dist.rollback_tmp" "${PLUGIN_DIR}/dist" \
  && rm -rf "${PLUGIN_DIR}/dist.failed_item501"

if [ -d "${BACKUP_DIR}/vendor-recruiting-skills" ]; then
  rm -rf "${PLUGIN_DIR}/vendor/recruiting-skills.rollback_tmp" \
    && cp -a "${BACKUP_DIR}/vendor-recruiting-skills" "${PLUGIN_DIR}/vendor/recruiting-skills.rollback_tmp" \
    && mv "${PLUGIN_DIR}/vendor/recruiting-skills" "${PLUGIN_DIR}/vendor/recruiting-skills.failed_item501" \
    && mv "${PLUGIN_DIR}/vendor/recruiting-skills.rollback_tmp" "${PLUGIN_DIR}/vendor/recruiting-skills" \
    && rm -rf "${PLUGIN_DIR}/vendor/recruiting-skills.failed_item501"
fi

[ -f "${BACKUP_DIR}/skills/boss-cli-manual.SKILL.md" ] && cp -f "${BACKUP_DIR}/skills/boss-cli-manual.SKILL.md" "${SKILLS_ROOT}/boss-cli-manual/SKILL.md"
[ -f "${BACKUP_DIR}/skills/zhilian-cli-manual.SKILL.md" ] && cp -f "${BACKUP_DIR}/skills/zhilian-cli-manual.SKILL.md" "${SKILLS_ROOT}/zhilian-cli-manual/SKILL.md"

# 3. 保留 DARWIN_USER_TEMP_DIR 干净重启 DSH Desktop 并复核 http://127.0.0.1:7878 返回 401
```

### 4.2 代码仓库回滚

- `recruiting-skills`：`git revert 82cb44ecd9d32195b96e6080cdad7c61912d6843`
- `ciqtek-zhiyu-dsh`：`git revert <item-501-dsh-commit>` 并在 Node `v24.14.1` 下重新执行 `bundle-recruiting-cli.mjs` 与 `cd packages/dsh-plugin-recruiting && npm run build`。

---

## 5. 执行追踪表（Gate 3 获批后逐台勾选）

| 序号 | 节点 | `pgrep` 退出 | `0700` 备份 | 热挂 + SHA-256 | 保留 `DARWIN_USER_TEMP_DIR` 重启 | `7878=401` & 零漂移 | 首轮业务观测 |
| :---: | :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| 1 | Owner Local Mac（金丝雀，不改 30m 定时） | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] |
| 2 | 陈锦 Neo (`172.16.198.214`) | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] |
| 3 | 宗莹 Neo (`172.16.197.111`) | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] |
| 4 | 韦笑兰 Neo-2 (`172.16.197.208`) | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] |
| 5 | 传感 Neo (`172.16.196.226`，7 条猎聘 0-byte) | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] |
| 6 | 蔡梦晴·供应链 Neo (`172.16.196.74`，4 账号) | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] |
| — | **引力波节点（本次严禁触碰）** | N/A | N/A | N/A | N/A | N/A | 暂缓独立评估 |
