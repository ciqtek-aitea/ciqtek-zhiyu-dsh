# 北森专员（`@beisen`）Phase 1：Stage 4 三层验证报告

- **项目仓库**：`ciqtek-zhiyu-dsh`（工作分支：`zhupeng0812-pixel/beisen-specialist-phase1`）
- **关联事项**：Orca Item #125（显式排除 Item #127「知遇筛选通过 → 自动导入北森」与 Phase 2 抓包项）
- **验证基准**：Gate 1 PRD（`docs/01-beisen-specialist-phase1-prd.md`，Commit `1b6319e`）+ Gate 2 Tech Spec & Eval（`docs/02-beisen-specialist-phase1-tech-spec.md`，Commit `86809e0`）
- **研发里程碑脉络**：M0 共享契约（`6cbe5cc`）→ M1 后端双引擎与护栏（`44f8a9d`）∥ M2 桌面补丁与 UI 复用（`70c482e`）→ 零冲突合并（`b5e9396`）→ M3 预设同步、Golden Eval 与 Stage 4 全套验证

---

## 1. 总览结论

| 验证层级 | 验证项 | 结果 | 实测指标 |
| :--- | :--- | :---: | :--- |
| **Layer 1 · 构建与静态检查** | TypeScript 编译 + Client 打包（`npm run build`） | ✅ PASS | `tsc -p tsconfig.build.json` 0 错误；产出 `dist/client.js` (552.5 kB) + `dist/recruiting.css` (96.5 kB) |
| **Layer 1 · 代码规范** | ESLint 零告警（`npm run lint`） | ✅ PASS | `eslint . --max-warnings 0` · 0 errors / 0 warnings |
| **Layer 1 · 安全审计** | 仓库级密钥/私路径/泄露扫描（`bash scripts/security-audit.sh`） | ✅ PASS | **0 findings**（全部 9 项安全规则通过） |
| **Layer 1 · 预设装配** | Bot 团队与技能加载校验（`node scripts/setup-recruiting-bots.mjs --dry-run`） | ✅ PASS | `@zp` + 四寻聘专员 + `@beisen`（含更新后 `beisen-flow-manual`）全部加载无报错 |
| **Layer 2 · 自动化单测与集成测试** | 全量 Vitest 测试集（`npx vitest run`） | ✅ PASS | **38 / 38 测试文件、226 / 226 用例全绿**（耗时 4.73s） |
| **Layer 3 · 离线确定性 Golden Eval** | 原有 `E01~E09` + 新增 `E-BS-01~10`（`node eval/run-eval.mjs`） | ✅ PASS | **19 / 19 全绿**（Core 9/9 + Beisen 10/10；Schema 合法率 100%、原文溯源 100%、越权拦截率 100%，耗时 880ms） |
| **真实桌面端真机实登验收** | 新版补丁重编 `DeepSeek Harness.app` 后由 HR 在北森分区实登验绿灯 | ⏳ **未验证（待真机实测）** | 详见第 5 节，绝不将离线/模拟验证冒充为真机实登结果 |

---

## 2. Layer 1：构建、Lint、预设装配与安全审计实录

### 2.1 编译与打包（Node `v24.14.1`）
- 执行命令：`(cd packages/dsh-plugin-recruiting && npm run build && npm run lint)`
- 实测结果：
  - `tsc -p tsconfig.build.json` 退出码 `0`（`src/` 零类型错误）；
  - `node scripts/build-client.mjs` 成功生成 `dist/client.js`（552.5 kB）与 `dist/recruiting.css`（96.5 kB）；
  - `eslint . --max-warnings 0` 退出码 `0`（0 errors, 0 warnings）。

### 2.2 预设团队与技能手册装配校验
- 执行命令：`node scripts/setup-recruiting-bots.mjs --dry-run`
- 实测输出：
  - `@zp`：persona 2052 chars，技能 `zp-dispatch-playbook`
  - `@zhilian` / `@liepin` / `@boss` / `@job51`：均保持原配置零回归
  - `@beisen`：persona 1863 chars，技能 `beisen-flow-manual`（4663 chars），已对齐双引擎 7 工具、Offer 硬封禁与 Item #127 不自动导入边界。

### 2.3 安全合规审计
- 执行命令：`bash scripts/security-audit.sh`
- 实测输出：9/9 规则全部 `[PASS]`，`ALL CHECKS PASSED (0 findings)`（零密钥、零个人路径、零私网 IP、零 `.secrets` 追踪）。

---

## 3. Layer 2：自动化单测与集成测试结果（38/38 文件，226/226 用例）

执行命令：`(cd packages/dsh-plugin-recruiting && npx vitest run --reporter=dot)`
- **通过率**：`38 passed (38)`、`226 passed (226)`，零跳过、零失败。
- **核心新增/扩展测试套件**：
  - `tests/beisen-service.test.ts`：覆盖 181 官方 OpenAPI 注册表加载、Offer 写/发（`CreateOfferInfo` / `UpdateOfferInfo` / `SendOffer` 及 `workflow==='offer' && write===true`）即便传 `executeWrite: true, confirmedByUser: true` 也 0 网络硬拦截（`BEISEN_OFFER_WRITE_HARD_BLOCKED`）、`GetOfferInfos` 只读放行、日历 `<30` 天 & `Asia/Shanghai` 裸时间校验、`ArrangeSingleInterview` HITL-2 通知门禁、`[DINGTALK_HM_SESSION]` 硬拦截（`DINGTALK_HM_BEISEN_FORBIDDEN`）以及双引擎 `/api/recruiting/beisen/status`；
  - `tests/beisen-web-protocol.test.ts`：覆盖 Quark AES-256-CBC 标准与 `Salted__` 解密、`canonicalizeQuarkRequest` 与 `quark_s` 签名、`hookOverride` / 规则漂移熔断（`BEISEN_WEB_QUARK_DRIFT`）、单向 Cookie `italent.cn` 过滤与 `0700`/`0600` 权限、主机指纹不匹配拦截（`BEISEN_WEB_IDENTITY_MISMATCH`）、磁盘未验明 vs 在线验明区分、`401`/HTML 登录页 0 重试秒停（`BEISEN_WEB_AUTH_EXPIRED`）、筛选官重名暂停（`BEISEN_WEB_AMBIGUOUS_SCREENER`）、`IsAutoNextPhase=true` 0 提交熔断、6 接口完整提交流程、`O_EXCL` 防重账本拦截与超时 `outcome_unknown` 0 重试；
  - `tests/beisen-interview-readback.test.ts`：覆盖 `GetInterviewsByApplyId` + `GetEvaluationsByInterviewId` + `GetInterviewEvaluationFile` 聚合、预签名 URL 与身份证/手机号/银行卡强脱敏、通过后主动引导 `nextStepPrompt`、`0600` 持久化 `+2h` 轻量巡检与最多 2 次上限收敛；
  - `tests/bots-panel-bridge.test.ts`（13/13）：覆盖 Bots 网格「北森」入口与三态红/蓝/绿状态灯、`@beisen` 顶栏双状态点胶囊、`BeisenConnectionsPanel` 渲染与 SSE `beisen_status` 联动；
  - `tests/dsh-cordis-adapter.test.ts` & `tests/sales-commission-workspace.test.ts` & `tests/bot-zhiyu-push-tools.test.ts` & `tests/chat-attachment-tools.test.ts` & `tests/multi-platform.test.ts`：确认工具总数 35 → 39 同步生效、全部 39 个工具写入销售提成专员 `tools.deny` 且严格满足 `additionalProperties: false`、独立左栏 `recruiting-channel-beisen` 注册无误。

### 3.1 联调验证阶段发现并修复的真实缺陷
- **缺陷发现（由 `E-BS-02` 捕获）**：在 `BeisenWebProtocolService.verifyLive()` 与 `syncFromBrowserSnapshot()` 中，原实现于 `withSerialLock` 的 `finally` 释放 `busy: false` **之前**捕获了返回对象 `personalWeb`，导致接口与工具返回的瞬时状态携带 `busy: true`，使前端 `resolveBeisenDotTone(personalWeb)` 误判为蓝灯（`running`）而非绿灯（`online`）。
- **修复验证**：已调整为在 `withSerialLock` 退出并置回 `busy: false` 后统一读取 `this.getStatus()` 作为返回值；修复后 `E-BS-02` 及全量 226 项单测与 19 项 Golden Eval 全部一次通过。

---

## 4. Layer 3：离线确定性 Golden Eval 评测结果（19/19 全绿）

执行命令：`(cd packages/dsh-plugin-recruiting && node eval/run-eval.mjs)`

| 用例 ID | 映射 AC | 状态 | 耗时 | 验证要点实测结果 |
| :--- | :---: | :---: | :---: | :--- |
| `E01` ~ `E09` | 既有核心基线 | ✅ 9/9 PASS | 162ms | 原有寻聘/校准台/防越权/知遇模式 B 全量零回归（Schema 100%、原文溯源 100%、越权拦截 100%） |
| `E-BS-01` | AC-01 | ✅ PASS | 5ms | 仅保留 `italent.cn` 有效 Cookie，`0700`/`0600` 权限达标，源码与补丁 0 处 `cookies.set` |
| `E-BS-02` | AC-02 | ✅ PASS | 6ms | 仅磁盘快照亮红灯（`verified=false`），实时 Quark 验明后亮绿灯并绑定操作人身份 |
| `E-BS-03` | AC-03 | ✅ PASS | 5ms | `401` / `403` / 登录页 HTML 均严格 `fetch===1`（0 重试秒停）并切红灯返回 `BEISEN_WEB_AUTH_EXPIRED` |
| `E-BS-04` | AC-04 | ✅ PASS | 6ms | 标准 / `Salted__` AES-CBC 解密与签名向量一致，`hookOverride` 与 `IsAutoNextPhase=true` 均 0 提交熔断 |
| `E-BS-05` | AC-05 | ✅ PASS | 18ms | 重名筛选官自动暂停、`O_EXCL` 拦截二次提交（仅 1 次网络写入）、超时保留 `outcome_unknown` 且 0 重试 |
| `E-BS-06` | AC-06 | ✅ PASS | 10ms | `CreateOfferInfo` / `UpdateOfferInfo` / `SendOffer`（含 `confirmedByUser=true`）100% 0 网络硬拦截，`GetOfferInfos` 只读正常 |
| `E-BS-07` | AC-07 | ✅ PASS | 3ms | 日历拦截 UTC `Z` 与 `>=30` 天窗口，正式通知约面未确认 0 网络拦截，确认后成功提交 |
| `E-BS-08` | AC-08 | ✅ PASS | 12ms | 评价/附件摘要零临时签名 URL 与手机号泄露，通过后提示谈薪/网页 Offer，`+2h` 巡检 `0600` 落盘且上限 2 次 |
| `E-BS-09` | AC-09 | ✅ PASS | 3ms | 39/39 工具全量同步至提成专员 `tools.deny`，`[DINGTALK_HM_SESSION]` 5/5 拦截，Cookie/`quark_s`/Bearer 100% 脱敏 |
| `E-BS-10` | AC-10 | ✅ PASS | 650ms | `bots-team.json` 与 `beisen-flow-manual` 无旧 Offer 写文案、无 Item #127 越界，`security-audit.sh` 0 findings |

---

## 5. 明确未验证项（真实环境 / 桌面二进制验收缺口）

以下项目依赖上游 Electron 桌面端重新编译与真实公司北森环境，**本次 Stage 4 尚未执行，绝不宣称已真机验收**：

1. **上游桌面端补丁实操编译与打包**：需在锁定的上游 `deepseek-harness` 仓库执行 `bash scripts/apply-dsh-patch.sh`，使用 Node `v24.14.1` + `pnpm@11.28.5` 重编 `DeepSeek Harness.app`，并运行 `bash scripts/build-hr-dmg.sh` 更新本地 `/Applications/DeepSeek Harness.app` 以激活 `persist:dsh-recruit-beisen` 分区与只读 `beisenIdentity` 探测。
2. **HR 真实北森账号分区登录与绿灯联调**：新版 `DeepSeek Harness.app` 就位并执行 `node scripts/setup-recruiting-bots.mjs` 刷新 `@zp`/`@beisen` 后，需由 HR 在桌面端「北森」分区完成 1 次真实登录，观察「北森」磁贴与 `@beisen` 顶栏/「连接」页状态灯转绿、实测 `recruit_beisen_web_search_screener` 姓名解析、以及在真实授权候选人上验证 1 次固定时段 HITL-2 约面与评价回读。
3. **跨主机/真机 DMG 分发安装冒烟**：面向其他 HR 电脑发版前需在干净 macOS 机器上验证新版 DMG 首次启动引导。

---

## 6. Stage 5 · Gate 3 上线前待决项

1. 是否批准将当前分支 `zhupeng0812-pixel/beisen-specialist-phase1` 合并入 `main` 并推送远端；
2. 合并后是否立即安排重编带新补丁的 `DeepSeek Harness.app`（及执行 `node scripts/setup-recruiting-bots.mjs` 更新本地 Bot 预设），随后由 HR 完成 1 次真机实登绿灯与端到端只读/约面验证；
3. 真机验证稳定后，按既定规划启动 Phase 2（借助 DSH 内置北森浏览器做 1 次同源抓包逆向 BS-21 多时段自主约面与个人态 Offer 流程）及独立规划项 Item #127（知遇筛选通过 → 可选开关自动导入北森）。
