# Item #404 验收与双仓联合验证报告（Stage 3 M3 / Wave 2）

> **关联文档**：
> - [docs/01-inbox-attachment-zero-miss-investigation-and-prd.md](docs/01-inbox-attachment-zero-miss-investigation-and-prd.md)
> - [docs/02-inbox-attachment-zero-miss-tech-spec.md](docs/02-inbox-attachment-zero-miss-tech-spec.md)
> - [docs/04-inbox-attachment-zero-miss-release-checklist.md](docs/04-inbox-attachment-zero-miss-release-checklist.md)
>
> **验证环境**：Node `v24.14.1` · 本地子 Worktree 线性 Rebase 于 `main` (`ed9b1fc934c929c4c61dcf43aad19988961b0dfc`, 含 Item #403) · 零远端写入 / 零 `git push` / 零真实候选人 PII。

---

## 1. 双仓对齐基线与离线 Vendor 打包状态

| 维度 | 实测结果 |
| :--- | :--- |
| **Track 1 (`recruiting-skills`) 提交** | `30a0229ab577ffe12dbc1966fad07ecb2dd2b33d`（`1491/1491 npm test` · `33/33 contract` · `13/13 browser` · `2/2 liepin-browser` · `643 check` · `packages/51job` `0 bytes` diff） |
| **Track 2 (`ciqtek-zhiyu-dsh`) Rebase 基线** | 零冲突线性 Rebase 于 `main` `ed9b1fc934c929c4c61dcf43aad19988961b0dfc`（Item #403 `7/7` 单测全绿） |
| **离线 `vendor/recruiting-skills` 清单** | `commitSha=30a0229ab577` · `version=0.9.0-alpha.1` · `lockHash=18bbeb4ee132e38abc0260b84b5d124f06b0bfd665bc896ecb3d622fc9142836` |
| **4 平台离线 CLI `--help` 冒烟** | `4/4 PASS`（`recruit-liepin` / `recruit-boss` / `recruit-zhilian` / `recruit-51job`） |
| **离线内嵌模块零网络断言** | `PASS`（验证 `PRIORITY_ORIGINS`、智联 `130/150 & 32/40` 与猎聘 `68/80 & 20/25` 预留水位、BOSS `50+30` 公平配额与 `inboxNativeEnabled`、V8 `Date.parse("0")` 防护及猎聘 `OUTBOUND_RESERVE_BUDGET_REACHED` `retry-later` 分类） |

---

## 2. 跨仓逐字段核验与只读实网冒烟捕获的 5 项关键修复

在 Wave 2 跨仓核验与隔离沙箱实网冒烟中，提前发现并根治了 5 项真实生产级边界问题（均已补充确定性单测）：

1. **`INBOX_INCOMPLETE`（`exitCode=2, status="partial"`）快照丢弃根治（BOSS & 智联）**：
   - 实网冒烟暴露出 BOSS 降级 `contact-origin-index`（存在 `unknownUnreadSessions > 0`）与智联 `inbox` 命中 `partialOnPageLimit`（`hasMore: true`）时，Track 1 CLI 均会落盘完整 `items[]` 快照但返回 `exitCode=2, status="partial", error.code="INBOX_INCOMPLETE"`。
   - 已在 `packages/dsh-plugin-recruiting/src/host/services/node-cli-runner.ts`（`channelInbox`）中对 BOSS `outFile` 与智联 `saved` 文件实现统一读取与 `PARTIAL_OK` 正常透出，保留 `complete: false, partialInbox: true, unknownUnreadSessions, hasMore, nextPageByOrigin, nativeUnreadFallbackReason`，彻底杜绝返回空列表。
2. **Track 1 扩展字段 100% 透传（零静默丢失）**：
   - 在 `compact-card-projector.ts` 与 `dsh-plugin.ts:projectRecruitingInboxOutput` 补齐 `nextPageByOrigin`、`newOrChangedSessionIds`、`candidateState`、`latestMessageId` 透传，与 Track 1 `summarizeInbox` / `writeInbox` 契约逐字节一致。
3. **V8 `Date.parse("0") === 946656000000` 同步免疫**：
   - 修复 `compact-card-projector.ts:parseTimestampMs` 与 `inbox-reconciler.ts:parseTimeMs` 对数字 `0` / `"0"` 穿透至 `Date.parse("0")` 的 V8 陷阱，与 Track 1 保持完全一致。
4. **智联 1 请求 `conversations` 零毫秒 `recruiterInitiated` 本地反推**：
   - 实网智联 `im/session/list` 不直接返回 `origin` 字段；现利用 `inspectLocalCandidateLedger`（0ms/0 HTTP 读取本地 SQLite `action_events` + `TalentPoolStore`）自动将已打招呼人选标记为 `recruiterInitiated`，使其在 1 次 HTTP 的统一收件扫描中同样享受 `>=50%` 优先级内联配额。
5. **非破坏性定时任务迁移脚本精准跳过 `ended` 历史单次任务**：
   - 对本机真实 `~/.dsh/storages/schedule.json` 执行 `--dry-run` 时发现 3 条已结束（`status: "ended"`）历史补录/汇总任务；已在 `scripts/migrate-recruiting-schedules.mjs` 中显式跳过 `ended / completed / cancelled`，仅迁移 `active` / `paused` 招聘寻源任务，零历史噪音。

---

## 3. 全量验证门禁汇总（Node `v24.14.1`）

| 门禁项 | 命令 / 范围 | 结果 | 关键指标 |
| :--- | :--- | :--- | :--- |
| **TypeScript 编译 + Client 打包** | `npm run build` | **PASS** | `0 errors`，产出 `dist/client.js` + `dist/recruiting.css` |
| **ESLint 静态检查** | `npm run lint` | **PASS** | `0 warnings`，`0 errors` |
| **全量 Vitest 单元测试** | `npm test` | **PASS** | `108/108` 测试文件、`687/687` 用例全绿（含 Item #403 `7/7` + Item #404 `9/9` + `auto-mark-read`） |
| **独立进程超时终止测试** | `npx vitest run tests/cli-timeout-termination.test.ts` | **PASS** | `1/1` 文件、`9/9` 用例全绿 |
| **全量 Golden Eval** | `npm run eval` | **PASS** | **`116/116`（100%）** — 含 **`E-404-01..10` `10/10` PASS**、`E-274-01..04` `4/4` PASS、`E-387-01..08` `8/8` PASS（`E-387-03` `< 2ms`）、`E-290-02` PASS、`E-306` `4/4` PASS |
| **北森个人 Web Offer 测试** | `node --test skills/beisen-offer/scripts/tests/beisen-offer.test.mjs` | **PASS** | `7/7` 用例全绿 |
| **仓库安全审计** | `bash scripts/security-audit.sh` | **PASS** | `0 findings`（私钥/内网 IP/个人路径/密钥零检出） |
| **零触碰红线核验** | `patches/`, `services/relay-gateway/`, `apps/mobile/`, `package.json`, `guard-policy.ts` | **PASS** | **严格 `0 bytes` diff** |
| **工具数 & `@xs` 隔离漂移** | `ALL_RECRUITING_TOOL_NAMES` vs `buildRecruitingDshToolSpecs` | **PASS** | **严格 `59/59`**（复用了 `recruit_channel_inbox` 的 `mode` 参数，零新增工具名） |
| **路径与 PII 卫生扫描** | 全量改动文件正则扫描 | **PASS** | 零个人主目录路径、零密钥、代码/测试/脚本零真实候选人姓名 |

> **说明（`E-274-02` & `E-387-03` 清零记录）**：
> - `E-274-02`：补齐与单测 `tests/item-274-mark-read-deadlock-prevention.test.ts:350` 对齐的 `req_eval_accept.receipt.json (outcome: "unknown")`，避免 Item #336 零副作用自愈将其误判为预提交缺失回执锁；现 `Item274 4/4 PASS`。
> - `E-387-03`：补齐与单测 `tests/user-guide-readiness-api.test.ts:121` 对齐的 `computerNameResolver` 注入，避免 macOS `scutil` 子进程拖慢 `<50ms` 断言；现实测耗时 `< 2ms`，`Item387 8/8 PASS`。

---

## 4. 严格只读隔离实网冒烟（脱敏统计 · 零写操作 · 零 PII）

所有实网只读验证均在确认无活跃 `recruit-*` 进程后，使用 `0700` 临时隔离目录（`RECRUITING_STATE_ROOT=<tmp>` + 临时 `--workspace` + 临时 `InboxReconcileStore`，**绝不写回本机 `~/.local/state/*`、`~/.local/share/zhiyu-workbench` 或 `~/.dsh`**，且关闭 `autoMarkRead`）完成：

### 4.1 本机 `~/.dsh/storages/schedule.json` 非破坏性迁移 `--dry-run`
- **文件完整性**：执行前后 SHA-256 严格一致（`0 bytes` 写入）。
- **任务分类精度**：
  - 精准命中 `2` 条活跃招聘寻源定时任务（BOSS 日间寻聘 + 智联日间寻聘），保留全部 `id` / `scheduledAt` / `target` / `deliveryHistory` 与岗位/口径规则；
  - 精准跳过 `5` 条任务（`2` 条非招聘任务 + `3` 条 `status: "ended"` 历史单次任务）。

### 4.2 智联只读统一收件冒烟（`mode="reconcile"` · 1 次 HTTP · 0 `mark-read`）
- **结果**：`ok: true`, `exitCode: 0`, `unreadState: "verified"`, `unreadTotal: 50`, `totalReturned: 50`。
- **附件与回复可见性**：从 50 条未读会话中即时识别 **`19` 条待下载附件线索**（自动置顶于前 `10` 条内联卡片，零被老消息挤出）、`50/50` 条保留 `lastMessage` 摘要、`3` 条 72h SQLite 账本兜底候选人（`K=3`），临时 `InboxReconcileStore` 落盘 `50` 条零 PII 线程游标（`storeZeroPii: true`）。

### 4.3 BOSS 只读收件冒烟（`mode="reconcile"` · 降级 `contact-origin-index` · 0 `mark-read`）
- **结果**：`ok: true`（由 `PARTIAL_OK` 无损恢复 `exitCode=2` 快照）, `source: "contact-origin-index"`, `complete: false`。
- **发起方公平配额实测**：总索引 `1655` 联系人中精准水合 `80` 人 = **`recruiterInitiated: 50` + `candidateInitiated: 30`**（彻底根治旧版 30 名额全被 `candidateInitiated` 占满导致 0 条我发起可见的盲区），内联前 `14` 条全部优先透出 `recruiterInitiated`。
- **禁止谎报 0 未读实测**：`unknownUnreadSessions: 80` → **`unreadTotal: null`**, **`unreadState: "unverified_fallback"`**, **`hasUnreadWarningZh: true`**，`dsh-plugin` 最终投影 `dshUnreadTotal: null, dshUnreadState: "unverified_fallback"` 完全保留。

---

## 5. 结论

Item #404 双仓实现（Track 1 `30a0229ab577` + Track 2 Wave 2 + 离线 Vendor 包）已 100% 通过全部构建、Lint、单测、Golden Eval (`116/116`)、安全审计、零触碰守卫与脱敏只读实网冒烟，具备进入 **Gate 3 发布与 6/6 HR Mac 灰度热挂载上线** 的全部条件。
