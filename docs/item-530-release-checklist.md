# Item #530 全项目系统性根治 7 台国仪 HR Mac 串行热挂与回滚清单（Gate 3 Release Checklist · Round 8 终局签核）

> **关联文档**：
> - Gate 1+2 合稿方案：[item-530-project-wide-systemic-optimization-spec.md](item-530-project-wide-systemic-optimization-spec.md)
> - Gate 3 验证报告：[item-530-verification-report.md](item-530-verification-report.md)
>
> **双仓终版合流锁定（Round 8 终局闭环（0 P0 · 最后 1 P1 独立工具宽限计时器分键 + CLI 哈希一致性 2 行加固，`vendor` 0B 未改））**：
> - `ciqtek-zhiyu-dsh`：分支 `zhupeng0812-pixel/item-530-systemic-opt`（基于 `6d985a3adea5`，已完整合入 Item #540 Round 1–4（含 `f460f181`/`3227b4d0`/`68711551`/`f366a2ad`/`91d85ab1`）与 Item #530 Round 1–8 全部审查项（0 P0，含 Round 8 最后 1 P1 将独立工具告警 `grace:tool-independent:*` 与文件派生 `grace:tool:*` 计时器分键、CLI 回包 `observedStopHash`/`stopFileFingerprint` 冲突拒 409 及 C02 诚实边界）及 1:1 Track 1 契约对齐）；
> - `recruiting-skills`：分支 `zhupeng0812-pixel/item-530-rs` @ 锁定合流提交 **`7d2bd4a535748d5c4f7aee549140cc8ef35a6340`**（含 Item #530 Round 2–3 + Item #540 Round 2–4 `6ede3426`），已通过离线 `scripts/bundle-recruiting-cli.mjs`（Node `v24.14.1`）刷新 `packages/dsh-plugin-recruiting/vendor/recruiting-skills/`，**`packages/liepin/`（62/62）与 `packages/51job/`（45/45）双向逐文件比对严格 `0 bytes` 差异**，并通过 Node `v24.14.1` 与 DSH 内置 Node `v24.22.3` 4/4 平台 `--help` 及真实双仓 E2E 集成验证！
>
> **发布边界硬红线（全员严格遵守）**：
> - **整树发布产物范围**：每台机同步完整的插件 `dist/` 整树（`426` 文件 / `107` JS / `14,443,490 B`，严禁仅传 4 个入口文件！）、完整的 `packages/boss/` 整树（`100` 文件，其中 `6` 处相对基线变更）与 `packages/zhilian/` 整树（`136` 文件，其中 `10` 处相对基线变更）+ 匹配 `cli-bundle-manifest.json`（`408 B`, `commitSha: 7d2bd4a53574`）（若该机实际 CLI `activePath` 指向 `<hrWorkspace>/.workbench/cli-runtime/recruiting-skills`，则 **必须同步覆盖 `vendor` 与生效的 `cli-runtime` 两个目录**；若指向自定义或环境变量路径则停机确认归属，严禁盲盖！），以及经核验生效路径后的 4 份非猎聘通用手册（`AGENTS.md` 受控合并、`zp-dispatch-playbook/SKILL.md`、`boss-cli-manual/SKILL.md`、`zhilian-cli-manual/SKILL.md`）；
> - **ZERO 猎聘 / 51job 捆绑 CLI 变更**：目标机 `vendor` 及活跃 `cli-runtime` 下的 `packages/liepin/`（`62` 文件）与 `packages/51job/`（`45` 文件）严格 **`0 bytes`** 不触碰（双向整树内容摘要 + 文件数 + 权限前后必完全一致）；
> - **ZERO `schedule.json` / `bots.json` / `job-prompts.json` 变更**：全车队 7/7 机器的 `$HOME/.dsh/storages/schedule.json`（含老板本机 BOSS 30 分钟定时、传感 7 条活跃猎聘定时）、`$HOME/.dsh/cache/bots/bots.json`（含活 `sessionId`、CAS Key、供应链 4 专属 Bot 人设与人工自定义 Bot 名）与 `job-prompts.json` 严格 **`0 bytes`** 不动；
> - **ZERO 传感 / 供应链 / 北森 / 提成策略触碰**：传感 `com.ciqtek.ac-keepawake` & `liepin-ledger.sqlite`、供应链 `boss:slot-2` `rev=3` 畅聊卡策略 & `default` 历史 `2026-12-09` 实测共存收据、`@xs`（`59/59` 且 `commission-isolation.ts` 与 `commission-runtime.ts` 与 `guard-policy.ts` `0` 字节 diff）、提成服 `47.111.167.219` 全部严格 **`0 bytes`** 触碰；
> - **ZERO 引力波节点触碰**：本次灰度**严禁触碰**任何外部引力波节点（`yinlibo-neo` / `yinlibo-air` / `yinlibo-ylb`）；
> - **ZERO 移动端与网关触碰**：`apps/mobile/`、`patches/`、`services/relay-gateway/`、`services/dingtalk-bridge/` 严格 `0 bytes` diff，无需重建 DMG；
> - **ZERO `/tmp`、ZERO `zhiyu-jump`、ZERO `kill -9` 强杀 CLI/宿主**：全程公司直连内网 SSH 串行推进，所有暂存与备份均放在 `$HOME/.dsh/` 私有 `0700` 目录，必须先停止接新任务、等待在途任务与活跃 CLI 自然排空、正常优雅退出 DSH Desktop 并二次确认无残留进程后方可切换。

---

## 1. Gate 3 签核基线与整树产物指纹（Node `v24.14.1` + DSH Node `v24.22.3`）

> 整树目录内容摘要口径（与独立审核复核口径 1:1 一致）：递归遍历目录内全部条目，按相对路径 UTF-8 Unicode 码位升序排列，逐项拼接 `UTF-8(relPath) + 0x00 + raw32(SHA-256(fileBytes | symlinkTarget))` 后取整体 SHA-256；另核对文件总数与执行权限位，双向覆盖新增、删除与符号链接。

### 1.1 整树目录签核摘要（Round 8 终版制品）

| 目录（相对仓库根） | 文件总数 | JS/MJS 数 | 总字节数 | 相对基线变更文件数 | 整树目录内容摘要（SHA-256） | 签核状态 |
| :--- | ---: | ---: | ---: | ---: | :--- | :---: |
| `packages/dsh-plugin-recruiting/dist/` | `426` | `107` | `14,443,490` | 整树构建 | `f2064f41c8c6c5adf4a50c9d601572f839c5ac54a3e9728b4eee502a6c1a3309` | **Round 8 终版锁定** |
| `packages/dsh-plugin-recruiting/vendor/recruiting-skills/packages/boss/` | `100` | `79` | `3,402,247` | `6` | `fb8f6b8d43a5ad57cc6ee61f34d53c2f6f83cd5a689f4c9e19db02c03cd69e6f` | **Round 3 终版锁定（`@7d2bd4a53574`）** |
| `packages/dsh-plugin-recruiting/vendor/recruiting-skills/packages/zhilian/` | `136` | `64` | `1,582,788` | `10` | `908518b80adac7ddfe2cdc7d056dc66d4ed7cd505c738f276717a6eb8a2f512e` | **Round 3 终版锁定（`@7d2bd4a53574`）** |
| `packages/dsh-plugin-recruiting/vendor/recruiting-skills/packages/liepin/` | `62` | `42` | `584,578` | **`0`** | `84b9acbaa849b98d33dfebbddf9bcb019072ac6afb02dba953a274c4782be2bf` | **红线锁定（0 bytes 不可变）** |
| `packages/dsh-plugin-recruiting/vendor/recruiting-skills/packages/51job/` | `45` | `29` | `401,253` | **`0`** | `882aac4332c1b83f19d0f5380677938bd7a69142523505a270c0ffaade99ddf8` | **红线锁定（0 bytes 不可变）** |
| `packages/dsh-plugin-recruiting/vendor/recruiting-skills/packages/recruiting-core/` | `20` | `18` | `226,036` | `0` | `8bcf73cbbb6df3213a666efc28e964a714824af2dc7d0c356d5cea4049e98fec` | 0 bytes 变化 |
| `packages/dsh-plugin-recruiting/vendor/recruiting-skills/packages/auth/` | `15` | `14` | `122,796` | `0` | `9fd21bf732bf498f8f7010a0339b8ca71a4c894382c21cde2331a6d087ff3ac6` | 0 bytes 变化 |
| `packages/dsh-plugin-recruiting/vendor/recruiting-skills/packages/zhiyu/` | `6` | `4` | `31,916` | `0` | `e20893649e7f710b70b6fc3096251ef6fb81dcc7d7d1ae7dc4dc4c8bfe4a09e7` | 0 bytes 变化 |

### 1.2 核心入口、Manifest 与 4 份非猎聘通用手册 SHA-256（由最终构建输出脚本实测生成）

| 锁定项 | 精确字节数 | 完整 SHA-256 |
| :--- | ---: | :--- |
| `packages/dsh-plugin-recruiting/dist/client.js` | `1,154,377` | `5b5578c1fba114218a892c84fe0af4791782fbebd9127fb0fa9407637a074ec3` |
| `packages/dsh-plugin-recruiting/dist/host/dsh-plugin.js` | `662,132` | `d690f3b4a103b13b8f88552d3cc9017dbfffd1e09bf09c31852ae34d63515105` |
| `packages/dsh-plugin-recruiting/dist/index.js` | `161` | `06f5853b708a4fad29a1d8d0529f04265c1c7b9d1b2ec705e7250dfde191ad5f` |
| `packages/dsh-plugin-recruiting/dist/recruiting.css` | `155,160` | `a6fc4bb6f0a7e5c54c149eb7b8dd28fb31c1ad65302ea52899ef0ab32655c60b` |
| `presets/zhiyu-recruiting/AGENTS.md`（模板源） | `26,419` | `5b2412b325909473da2f38e03ff99c06b468a8d98894e79e526210b52967c901` |
| `presets/skills/zp-dispatch-playbook/SKILL.md` | `31,727` | `158ead1dbe14d20471885b36477a6c3a61aa484121ce29a3dea25cfc6844ba94` |
| `presets/skills/boss-cli-manual/SKILL.md` | `23,664` | `33b6ac21bd6a39cd2cab4b69ccca886ca7373df4f7757bfb97b3df0cc88c2813` |
| `presets/skills/zhilian-cli-manual/SKILL.md` | `26,036` | `740e5cb70bce03dd3b223ea424ebb1eabb304a96d07312c731e53978ffc7422f` |
| `packages/dsh-plugin-recruiting/vendor/recruiting-skills/cli-bundle-manifest.json` | **`408`** | `9faf58bf4e389364c06cd541a45de8a23933d4c85ecb448b02dcf36b37732e78`（`commitSha: 7d2bd4a53574`） |

> 完整 `16` 个上游差异运行文件（`boss` 6 个 + `zhilian` 10 个）64 位 SHA-256 明细见 [item-530-verification-report.md §5.2](item-530-verification-report.md)；打包阶段另需由可信发布脚本导出全部 `dist/` 426 文件与 `boss`/`zhilian` 全文件逐行 `SHA256SUMS` 供目标机双向校验（严禁只校验 4 个入口文件或 16 个差异文件）。

### 1.3 Gate 3 签核前置门禁 Checklist

- [x] **Round 8 终局全量门禁 100% 全绿（`vendor@7d2bd4a53574` 0B 未改）**：`recruiting-skills@7d2bd4a53574`（`1560/1560` + DSH Node `49/49`）保持 0B 锁定；`ciqtek-zhiyu-dsh` 构建 `0 err` · Lint `0 warn` · `tsc --noEmit` `283`（较基线 `286` 净增 `-3`，`src/` 与 Round 4–8 新增测试 `0 err`）· Vitest **`125/125` 文件 `865/865` 用例**（含 `T-530-01..24`、`R2-01..20`、`R3-A01..C02` `19/19`、`R4-A01..B11` `10/10`、`R5-P0-1..P2` `5/5`、`R6-P0/P1-A07` `2/2`、`R7-P0/P1-A07` `2/2` [真随包 CLI 子进程 + `observedStopHash`/`stopFileFingerprint` 冲突拒 409 + `ZHILIAN_PLATFORM_PAUSED`→`CAPTCHA_REQUIRED` 分键 `3→1→0` 组合回归] + 含空格目录双 Node `v24.14.1`/`v24.22.3` R6+R7 `4/4` PASS、`T-540-01..33` `33/33`）· 超时 **`9/9`** · `beisen-offer` **`7/7`** · 裸跑 `eval` **`168/168`**（无空格路径 `168/168`，宿主机 4 平台 `session.json` 0 变动，`--json` 管道输出完整 `68,428 B`；含空格路径 `167/168` 唯一失败 `E-OFFER-11` 源于零触碰受保护文件 `skills/beisen-offer/scripts/beisen-offer.mjs:370-373`）· Homebrew Bash `5.3.15` `security-audit` **`0 findings`** · 21 主仓 + 4 上游零触碰 **`0 bytes`** · 全新 Round 8 终版 `dist/` 4/4 离线切换与回滚演练 **PASS**（静止后文件切回 `96.8 ms`）。
- [ ] **GPT-6.3-Astra（`effort=ultra`）Round 8 终局复审通过**（0 P0 / 0 P1 / 0 P2 阻断项，最后 1 P1 独立工具计时器分键与 CLI 哈希一致性加固已全部闭环）。
- [ ] **Owner 正式书面批准 Gate 3 双仓线性推送与 7/7 国仪 HR Mac 串行热挂**（未获书面批准严禁 `git push`、严禁触碰任何 HR 主机）。
- [ ] **确认本机历史污染会话（P0-11 修复前遗留）已由授权流程单独恢复**（严禁用上线新版本替代登录态恢复）。

---

## 2. Step A — 双仓线性推送（仅获复审 + Owner 书面批准后执行）

1. **`recruiting-skills`**：确认 `zhupeng0812-pixel/item-530-rs`（`7d2bd4a535748d5c4f7aee549140cc8ef35a6340`）线性基于目标基线，以 `--ff-only` 合并并推送（严禁 `--force`）；
2. **`ciqtek-zhiyu-dsh`**：确认 `zhupeng0812-pixel/item-530-systemic-opt` 线性基于 `main`（`6d985a3adea5`），以 `--ff-only` 合并并推送（严禁 `--force`）；
3. **注意**：`.gitignore` 排除 `dist/` 与 `vendor/`，Git 推送**不会**携带构建产物与离线 CLI 包；热挂必须使用经 §1 整树签核后的同一份离线构建制品包（重打若改变 `manifest.json` 时间戳，须重新签核整树摘要后再发车）。

---

## 3. Step B — 7/7 国仪 HR Mac（含新增无锡 `wuxi-mac`）直连内网严格串行热挂

> **传输与操作铁律**：
> - 全程 **公司直连局域网 SSH** 严格串行推进（**ZERO `zhiyu-jump`、ZERO `/tmp` 暂存、严禁并发重启、严禁 `kill -9` 强杀 CLI/宿主**）；
> - **上一台全部静止前移、切换、重启与上线后 8 项全维度验活全绿后，方可推进下一台**；任一渠道异常、零触碰漂移、主副号错配或真实告警丢失立即停在当前机并按 §4 回滚；
> - **绝不触碰引力波节点与提成服 `47.111.167.219`**。

### 3.1 串行灰度顺序与单机专项验收项（6+1 = 7 台国仪 HR Mac）

| 顺序 | 主机标识 / 使用人 | 分组与 `disabledPlatforms` | 公司直连局域网地址 | 单机重点验收项与红线保护 |
| :---: | :--- | :--- | :--- | :--- |
| **1** | **Owner Local Mac**（金丝雀） | **Group A**（`[]`） | Local workstation | 先确认历史本机智联会话已按授权恢复；锁定实际 CLI `activePath` 与整树摘要；BOSS 30m 定时（`schedule.json` 0-byte）不变；观察旧游标跨过第 3 页、无重复投递/假结轮、正常登录恢复 0 幽灵告警、智联 401 碰撞去重与零网络消警正常、真实模型工具声明与 `@xs 59/59`；观察 1–2 个完整定时周期及 24h 同口径工作量对照无异常再推进下一台 |
| **2** | **陈锦 Neo** | **Group B**（`["liepin","51job"]`） | `ai001@172.16.198.214` | 确认 `["liepin","51job"]` 生效；`schedule.json`/`bots.json`/`科技早报` 与自定义 Bot 名 0-byte 保留；面板实测同时清晰展示 Bot 名与当前真实账号（含窄窗布局）；独立轮次计时 & 卡片三账 + `localOffset` 续取 |
| **3** | **宗莹 Neo** | **Group B**（`["liepin","51job"]`） | `ciqtek-002@172.16.197.111` | 配置 0-byte；离线脱敏夹具验证 BOSS 微信/联系方式零误判 `pending_accept`（6 条件齐备方自愈，真实附件与 `hyperLinkType=1` 100% 保护）；定时简报与真实受阻工单通道互不吞没 |
| **4** | **韦笑兰 Neo-2** | **Group B**（`["liepin","51job"]`） | `weixiaolan@172.16.197.208` | 活 `sessionId` & `schedule.json` 0-byte；智联标已读严格使用可靠数字聊天 UID（无可靠身份跳过并记 `missing_reliable_chat_uid`）；IM PDF 导出优先 32 位 `resumeNumber` 与确定性 `requestId` + `--task-id` 防重；`@xs 59/59` |
| **5** | **传感 Neo** | **Group A**（`[]`） | `chuangan@172.16.196.226` | **传感最高红线**：纳入 `vendor` 与活跃 `cli-runtime` 下 `packages/liepin/`、`liepin-cli-manual`、7 条猎聘定时与目标会话、`liepin-ledger.sqlite`、`com.ciqtek.ac-keepawake` 前后静止窗口基线；验证 `@liepin` 保留全部 `8/8` 猎聘旧工具、`30/59` 总集，兼容旧手册上报与自动切题 0 误伤（不向生产发模拟消息） |
| **6** | **蔡梦晴·供应链 Neo** | **Group B 多账号**（`["liepin","51job"]`） | `weixiaolan@172.16.196.74` | **多账号全量收口**：逐一核对 `@boss`/`@zhilian`/`@boss-mengqing`/`@zhilian-mengqing` 与 `default`/`slot-2` 实际绑定（绝不靠前缀推定）；主副号并发计时/游标/告警代次/PDF 导出/已读完全隔离；4 专属 Bot 人设、`boss:slot-2` `rev=3` 策略与 `default` 历史 `2026-12-09` 实测共存收据 0-byte 保留（绝不以基线收据覆写实测收据） |
| **7** | **无锡 `wuxi-mac`**（新增） | **Group B**（`["liepin","51job"]`） | 内网直连地址与账号于上线前只读盘点锁定 | **新增节点全基线建档**：先执行 §3.2 只读盘点记录真实 profile 路径、CLI `activePath`/`source`/realpath、Bot 列表、工作区 `AGENTS.md` 与 `disabledPlatforms: ["liepin","51job"]`；确认 `@xs 59/59`、`liepin`/`51job` 0-byte 禁用及 4 平台离线 `--help` 与实际工具声明后验收结案 |

### 3.2 单机前置只读盘点（P0-12 & P1-12 强制门禁，未盘点完禁止写任何文件）

在每台机上先执行只读盘点并落盘至唯一时间戳目录 `$BACKUP_DIR/preflight-inventory.json`：

1. **解析真实生效的 CLI 根目录（P0-12 / B04，严格对齐 `cli-runtime-manager.ts:43` 实际枚举）**：
   - 调用插件同源逻辑核对 `resolveActiveRecruitingSkillsPathSync` 与只读状态接口（`/api/recruiting/cli/status`）返回的 `activePath`、`source` 与 `manifest` 对象（`source` 严格枚举为 **`env` / `user_updated` / `custom` / `bundled` / `fallback`**），并**在目标机生效目录本地补做只读 `realpath "$ACTIVE_PATH"` 与原始文件字节摘要 `shasum -a 256 "$ACTIVE_PATH/cli-bundle-manifest.json"`**（严禁用解析后的 `manifest` JSON 重序列化代替原始文件字节！）及 `node_modules`/`package-lock.json` 基线：
     - 若 `source === "bundled"`（指向内置 `vendor/recruiting-skills`）：仅更新 `vendor` 下的 `packages/boss`、`packages/zhilian` 与 `cli-bundle-manifest.json`；
     - 若 `source === "user_updated"`（指向 `<hrWorkspace>/.workbench/cli-runtime/recruiting-skills`）：**本次同步、备份、前后校验与回滚必须同时原子覆盖 `vendor` 与该活跃 `user_updated` 两个目录**（且两处目录内的 `packages/liepin`、`packages/51job`、`node_modules` 均保持 `0 bytes` 不动！）；
     - 若 `source` 为 **`env` / `custom` / `fallback`** 或任何未知/非常规路径：**立即暂停该机，核实目录归属与授权边界前严禁覆盖**；严禁未获授权擅自“恢复内置”或写改用户配置。
2. **分目录盘点真实生效的手册加载源与工作区 `AGENTS.md` 定制（P1-12 / B12，严格区分 4 类目录）**：
   - 必须**分开盘点**目标机全部 4 类目录（依据 `scripts/bootstrap-hr-desktop.mjs:112-127,637-638,713-714,776-785,909-921` 与 `config-store.ts:147`）：
     1. **Profile 工作目录 `recruitingWorkdir`**（默认 `~/Documents/deepseek-harness/zhiyu-recruiting/`）：`bootstrap-hr-desktop.mjs` 实际写入渲染态 `AGENTS.md` 的生效目录；
     2. **业务数据目录 `hrWorkspace`**（默认 `~/.local/share/zhiyu-workbench/`）：存 `.workbench/config.json`、`cli-runtime` 与人才库数据，如存在独立定制文件一并只读建档；
     3. **插件包目录**（`<plugin>/vendor/presets/` 与 `presets/skills/`）：通用规则模板与技能包发布源；
     4. **Bot 自有技能正文与 profile 技能目录**（`$HOME/.dsh/cache/bots/bots.json` 中各 Bot 的 `skills[].content`（`source: "own"`）以及 `$HOME/.dsh/profiles/desktop/skills/`）；
   - **严禁未获书面授权修改 `bots.json`**！若某机 Bot 实际读取内嵌的 `skills[].content` 且插件运行时提示不足以覆盖旧手册差异，或无法明确确认实际生效加载源，**暂停该机确认方案，严禁用模板文件哈希冒充已生效证据**；
   - **仅在实际加载的 `AGENTS.md` 生效路径（优先 `recruitingWorkdir/AGENTS.md`）对受管区块做受控合并并执行读回校验**，保留本地 HR 定制段与已展开的 CLI 绝对路径，**严禁将带 `${RECRUITING_SKILLS_DIR}` 占位符的原始模板直接覆写已渲染文件**；分别记录“模板 SHA-256”与“该机生效 `AGENTS.md` 读回 SHA-256”。
3. **静止窗口前锁基线（严防将运行期业务写入误判为发布漂移）**：
   - 仅在 §3.3 宿主机**已完全停止接新任务、排空在途任务并优雅退出 DSH Desktop** 后，再计算全部零触碰基线的双向整树摘要（`schedule.json`、`bots.json`、`job-prompts.json`、`vendor` 与活跃 `cli-runtime` 下的 `packages/liepin` & `packages/51job`、以及传感机 `liepin-ledger.sqlite` & `com.ciqtek.ac-keepawake`、供应链 `boss:slot-2` `rev=3` 与 `default` 历史共存收据）。

### 3.3 单机静止、原子切换与失败自动反向恢复（P0-13，0 `/tmp`，0 `kill -9`）

1. **排空并优雅退出宿主（绝不仅仅检查一次 `pgrep`！）**：
   - 第一步：通过本地管理面停止接收新定时与人工触发任务，确认 `/__dsh_bots/activity` 全部招聘 Bot 为 `idle` 且无活跃写锁；
   - 第二步：轮询等待全部活跃 `recruit-(boss|zhilian|liepin|51job).mjs` 子进程自然退出（**严禁 `kill -9`**）；
   - 第三步：正常优雅退出 DSH Desktop（`osascript -e 'tell application "DeepSeek Harness" to quit'`），等待进程退出并二次确认 `pgrep -f 'DeepSeek Harness|dsh-core|recruit-.*\.mjs'` 返回为空，**绝不靠 `launch-dsh-clean.sh` 覆盖运行中的旧内存实例**。
2. **创建唯一时间戳 `0700` 备份目录并写入回滚清单（记录原文件存在性）**：
   - 使用唯一目录 `BACKUP_DIR="$HOME/.dsh/backups/pre-item530-$(date -u +%Y%m%dT%H%M%SZ)-$$"`（绝不复用固定日期目录，杜绝重复执行导致嵌套 `dist/dist` 或覆盖首个健康基线）；
   - 备份前为每个目标项写入 `rollback-manifest.json`（含 `dest`、`kind: dir|file`、`existed: true|false`、`backupPath`、`beforeDigest`），对原先不存在的文件显式记 `existed: false`，确保回滚时能精准删除新引入文件而不残留脏状态。
3. **私有 staging 完整校验 + 原子目录替换 + 任一步失败反向自动恢复**：
   - 私有 staging 目录 `${PLUGIN_DIR}/.stage_item530_$$`（`0700`）必须包含：完整 `dist/`（`426` 文件）、完整 `packages/boss/`（`100` 文件）、完整 `packages/zhilian/`（`136` 文件）、匹配 `cli-bundle-manifest.json`（`408 B`）、受控合并后的 `AGENTS.md` 与已核验目标路径的非猎聘技能文件；
   - **所有整树摘要校验 + 备份落盘全部成功后**，才进入逐项原子切换（目录先复制到同文件系统 `*.new_stage` 再 `rename` 互换，旧目录重命名为 `*.old_stage` 保留至整轮校验通过再清理）；
   - **任一步骤失败立即中止**，按 `rollback-manifest.json` 已提交栈**逆序自动恢复**（`existed: true` 项用原备份原子切回，`existed: false` 项删除并清理空父目录），确认回切后所有整树摘要恢复到切换前基线。
4. **干净启动 DSH Desktop**：
   - 保留 `DARWIN_USER_TEMP_DIR` 执行 `bash scripts/launch-dsh-clean.sh`，确认拉起的是全新宿主 PID 与全新 `serverInstanceId`。

### 3.4 单机上线后全维度验活清单（全部 PASS 方可推进下一台）

> **注意**：`HTTP 401` 仅证明监听端口需认证，**不能**单独作为上线验收依据！以下 8 项必须全部实测通过：

| # | 验收项 | 精确验证口径与通过标准 |
| :---: | :--- | :--- |
| 1 | 新宿主实例与插件可导入 | 确认新 DSH Desktop PID 与新 `serverInstanceId`；用 DSH 内置 Node 执行 `import('<plugin>/dist/index.js')` 返回导出 `createRecruitingHostPlugin` 且退出码 `0` |
| 2 | 整树双向校验（含 `cli-runtime`） | 插件 `dist/`（`426` 文件）及 `vendor`（+ 活跃 `cli-runtime`）下的 `packages/boss`、`packages/zhilian`、`cli-bundle-manifest.json` 与 §1 整树摘要 100% 一致；无残留 `*.old_stage` / 嵌套 `dist/dist` |
| 3 | 零触碰基线逐字节复验 | 双向整树摘要核对 `packages/liepin`（`62` 文件）、`packages/51job`（`45` 文件）、`schedule.json`、`bots.json`、`job-prompts.json`、传感/供应链专项基线 100% 与静止窗口 `.before` 摘要一致 |
| 4 | 实际生效 CLI 路径与 4/4 `--help` | 经宿主只读诊断接口读取 `activePath`、`source`（`env`/`user_updated`/`custom`/`bundled`/`fallback`）与 `manifest` 对象后，在目标机生效目录**本地执行只读 `realpath` 与原始文件字节 `shasum -a 256 cli-bundle-manifest.json`**（禁用重序列化 JSON 代替原文件字节）；直接对**实际 `activePath`** 跑 4/4 平台 `--help`（退出码 `0`），确认 `recruit-zhilian whoami --help` 含 `--probe-session-stop`、`export-online-resume --help` 含 `--task-id`、`workspace clear-stop --help` 含 `--expected-stop-hash` / `--account-id` / `--disallow-risk-upgrade` |
| 5 | 真实模型可见工具声明与 `@xs` 隔离 | 回读宿主真实工具注册结果：`@xs` 严格 `59/59` `tools.deny`、`@boss` `23/59`、`@zhilian` `22/59`、Group A `@liepin` `30/59`（含 `8/8` 猎聘旧工具）、`@zp` `51/59` |
| 6 | 面板账号/Bot 分栏与受控手册读回 | 核验面板展示 `botDisplayName` 与 `activeAccountName` 独立分栏（离线显示「未确认」）；读回实际生效 `recruitingWorkdir/AGENTS.md`（及若存在其他生效加载源）确认受管块生效、保留本地定制与已展开 CLI 路径，且 `bots.json` `0 bytes` 未改 |
| 7 | DSH Core & Bridge 存活 | `curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:7878` 返回 `401` 且诊断接口 `GET /api/recruiting/health` 正常响应 |
| 8 | 业务回读验证（金丝雀 + 各机专项） | 只读核验登录态、账号映射、卡片三账、多账号绑定与告警状态正常；任一项失败立即停止推进下一台并触发 §4 回滚 |

---

## 4. 离线切换与回滚演练实测及生产回滚预案（P0-13，撤销未实测 `<15 秒无损` 承诺）

### 4.1 离线全流程切换与回滚实测结果（Node `v24.14.1`，基于本轮全新 Round 8 终版 `dist/` [`426` 文件 / `14,443,490 B` / `f2064f41c8c6...`] + `vendor@7d2bd4a53574`，可控非 `/tmp` 隔离暂存目录，演练毕已彻底清理）

在独立模拟 HR 宿主目录（预置旧版 `dist/` 含独有文件 `old-only.js`、同时存在 `vendor` 与活跃 `.workbench/cli-runtime/recruiting-skills`、含自定义规则与已展开 `CLI_ROOT` 的渲染态 `AGENTS.md`、升级前不存在的 `zhilian-cli-manual` 目录以及 `default` 历史 `2026-12-09` `live_slot_verified` 共存收据）上实测 4 组完整场景：

| 演练场景 | 实测耗时 | 关键校验项（全部 100% PASS） |
| :--- | ---: | :--- |
| **场景 1 · 中途第 9 步失败自动反向回滚** | 自动回滚 **`98.4 ms`** | `dist/`、`vendor/boss`、`cli-runtime/boss`、`AGENTS.md` 逐字节恢复到升级前摘要；原缺失的 `zhilian-cli-manual` 保持不存在；`liepin`/`51job`/历史实测收据 `0 bytes` 变化 |
| **场景 2 · 静止态完整原子切换 + 上线后验活** | 原子切换 **`138.3 ms`**<br>验活 **`337.1 ms`** | `dist/` `426` 文件整树摘要精确匹配；`old-only.js` 干净移除且无嵌套 `dist/dist`；`vendor` 与 `cli-runtime` 两处 `boss`/`zhilian` 同步一致；`liepin`/`51job` `0 bytes` 不动；`AGENTS.md` 保留本地定制与已展开 `CLI_ROOT`；真实 `dist/index.js` ESM 导入成功 + 4/4 平台离线 `--help` 全过 |
| **场景 3 · 重复执行幂等性（第 2 次切换）** | 原子切换 **`142.7 ms`** | 生成独立时间戳备份目录（3 份互不覆盖）；无嵌套 `dist/dist`；`dist/` 整树摘要保持精确一致 |
| **场景 4 · 静止态全量文件回滚 + 回滚后验活** | **静止后文件切回 `96.8 ms`**<br>回滚后导入验活 **`28.8 ms`** | `dist/`（含 `old-only.js`）、`vendor`、`cli-runtime`、`AGENTS.md` 全部精确恢复；原缺失的 `zhilian-cli-manual` 目录被彻底删净；`liepin`/`51job`/实测收据 `0 bytes` 不动；旧版 `dist/index.js` 导入恢复成功 |

### 4.2 严格分口径耗时说明（正式撤销旧版未实测的 `< 15 秒无损` 承诺）

- **口径 A · 静止后纯文件切回耗时**：本轮针对终版 Round 8 `dist/` 离线实测为 **`96.8 ms`**（覆盖 `dist/` 426 文件 + `vendor` + 活跃 `cli-runtime` + `AGENTS.md` + 技能目录，本地同盘操作 `< 1 秒`）。
- **口径 B · 生产端到端全量恢复耗时（停接新任务 + 等在途任务自然排空 + 优雅退出宿主 + 文件切回 + 干净重启 DSH Desktop + 上线后 8 项验活）**：受当时是否有活跃寻聘 CLI（`0–60s` 自然排空）及 Electron 宿主冷启（`10–25s`）主导，典型合计 **`20–90 秒`**，**绝不对外承诺 `< 15 秒无损`**！
- **业务状态不可盲回滚原则**：
  - 增量兼容数据结构（`deliveryId`、`statusVersion`、`serverInstanceId`、`currentPage`/`highWaterPage`、`post-clear-cooldown`、`account-diagnostics.json`）回滚旧版 JS 无需清库；
  - 但上线期间**已经发生真实变更的业务状态**（如已自愈清除的待办、已写入的新收据、已执行的外发动作或仍在途的导出任务）**不能靠替换 JS 文件自动回退**，须按审计日志与状态文件单独核对并做定向恢复，严禁整库覆盖或盲目重发。
  - 若需回滚至旧版 `bridge.mjs` 且副号仅存在 `dsh_protocol_baseline_allowlist` 收据（不含伪造的 `liveSlotVerified`），回滚后需重新完成一次副号人工同步/验活，切勿覆盖主号既有 `live_slot_verified` 历史实测收据。

### 4.3 单机标准回滚操作步骤（0 `/tmp`，0 `kill -9`）

1. 停接新任务 → 等待活跃 `recruit-*.mjs` 自然排空 → 优雅退出 DSH Desktop 并二次确认无残留进程；
2. 定位本次升级生成的唯一备份目录 `BACKUP_DIR="$HOME/.dsh/backups/pre-item530-<TIMESTAMP>-<PID>"` 并校验 `rollback-manifest.json` 完整；
3. 按 `rollback-manifest.json` `applied` 逆序执行：
   - `existed === true`：将现行失败版本移至 `*.failed_item530_<TS>` 隔离留证（待事后排障再清理），再将备份目录/文件原子切回目标路径并复核 `beforeDigest`；
   - `existed === false`：删除本次新增的目标文件并清理空父目录；
4. 保留 `DARWIN_USER_TEMP_DIR` 执行 `bash scripts/launch-dsh-clean.sh` 启动回滚后的 DSH Desktop，复验旧版插件可导入、4 平台 `--help`、`127.0.0.1:7878 = 401`、账号映射与零触碰基线摘要；
5. 若涉及代码层回退，双仓均为独立线性提交，经 Owner 批准后按标准 `git revert` 回退并重新全树构建打包。
