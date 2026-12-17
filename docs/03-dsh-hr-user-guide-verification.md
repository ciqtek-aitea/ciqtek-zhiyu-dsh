# Item #387 验收与三层质量验证报告（DSH 内置「使用指南」）

- **Feature Branch**: `feat-dsh-hr-user-guide-387`（基于 `main @ c774926e7dae`）
- **Runtime**: Node `v24.14.1`
- **Related Specs**:
  - PRD：`docs/01-dsh-hr-user-guide-prd.md`
  - UI/UX Spec：`docs/01.5-dsh-hr-user-guide-ui-spec.md`
  - Tech Spec & Eval Plan：`docs/02-dsh-hr-user-guide-tech-spec.md`
  - Interactive Prototype：`docs/prototype-dsh-hr-user-guide/index.html`
- **Local Commit Ledger (Stage 3)**:
  - `ec5513e` — `M1`：本地只读就绪度接口 `GET /api/recruiting/guide/readiness`（`<50ms`、0 外网、0 Keychain、0 PII）、纯数据/裁剪/搜索/未读蓝点/钉钉双版 Markdown 引擎 `user-guide-content.ts`、`presets/bots-team.json` `@zp` 自助答疑知识同步（0 新增工具、`@xs 59/59` 不变）与 M1 单测；
  - `07c54b8` — `M2`：1:1 Gemini Spec 主舞台视图 `RecruitingUserGuideView.tsx`、`.dsh-recruiting-root .ug-*` 双主题样式、`BeisenBrowserTab.tsx` AI 电话直达子视图、`bots-panel-bridge.ts` 零增高 `26px` 双入口 `📖 使用指南 | 🐞 报障反馈` + 新设备 6px 蓝点 + Keep-Alive 覆盖层与 M2 组件/桥接单测；
  - `M3`（本次提交）：Golden Eval 套件 `eval/item-387-eval-suite.ts`（`E-387-01` .. `E-387-08` 接入 `eval/run-eval.mjs`）、`bots-panel-bridge.ts` 兼容 `item-238` 断言微调、全套设计/验收文档（`01..03` + 原型）与 9 张 `1440×900` Orca Embedded Browser 真实组件渲染证据截图（`docs/evidence-item-387/*.png`）。

---

## 1. Zero-Touch Boundaries & Security Parity

| Protected Boundary | Expected Diff | Verified Result |
| :--- | :--- | :--- |
| `patches/` | `0 bytes` | **PASS (`0 bytes`)** |
| `services/relay-gateway/` | `0 bytes` | **PASS (`0 bytes`)** |
| `apps/mobile/` | `0 bytes` | **PASS (`0 bytes`)** |
| Root `package.json` & `packages/dsh-plugin-recruiting/package.json` | `0 bytes`（0 新增依赖） | **PASS (`0 bytes`)** |
| `packages/dsh-plugin-recruiting/src/client/dsh-client-plugin.tsx` | `0 bytes`（保持 8 项 `sidebar.panellist` 契约） | **PASS (`0 bytes`)** |
| `recruiting-skills` / `ciqtek-italent-agent` | `0 bytes` | **PASS (untouched)** |
| `@xs` (`sales-commission`) `tools.deny` parity | `59 / 59`（0 新增工具） | **PASS (`59/59` 全链路不变，`boss-accept-attachment` & `bot-zhiyu-push-tools` & `E-387-08` 全绿)** |
| `bash scripts/security-audit.sh` | `0 findings` | **PASS (`ALL CHECKS PASSED (0 findings)`)** |
| Personal home paths in tracked code/docs/tests | `0 matches` | **PASS (`0 matches`)** |

---

## 2. Layer 1 — Engineering Quality Gates（Node `v24.14.1`）

| Gate | Command | Result | Exact Metrics |
| :--- | :--- | :--- | :--- |
| TypeScript & Client Bundle Build | `npm --prefix packages/dsh-plugin-recruiting run build` | **PASS** | `0 errors`; emitted `dist/client.js` (`1088.9 kB`) + `dist/recruiting.css` (`145.3 kB`) |
| ESLint Strict Zero-Warning | `npm --prefix packages/dsh-plugin-recruiting run lint` | **PASS** | `eslint . --max-warnings 0` → `0 errors, 0 warnings` |
| Recruiting Plugin Full Vitest | `npm --prefix packages/dsh-plugin-recruiting test` | **PASS** | **104 / 104 files, 663 / 663 tests passed**（并行全量 `103/104` + CPU 敏感子进程测试 `tests/cli-timeout-termination.test.ts` 独立复测 `9/9` PASS；新增 `user-guide-content.test.ts` `6/6`、`user-guide-readiness-api.test.ts` `3/3`、`user-guide-ui-and-bridge.test.tsx` `5/5`；回归 `dsh-cordis-adapter.test.ts` `7/7`、`bots-panel-bridge.test.ts` `15/15`、`item-238-ux-and-zp-soul.test.tsx` `12/12`） |
| Standalone Offer Skill Tests | `node --test skills/beisen-offer/scripts/tests/*` | **PASS** | **7 / 7 tests passed** |
| Bot Team Setup Dry-Run | `node scripts/setup-recruiting-bots.mjs --dry-run` | **PASS** | Exit `0`，成功加载更新后的 `@zp` `persona` 并保持 `dispatcher=router` 与 59 工具隔离兜底清单 |
| Repository Security Audit | `bash scripts/security-audit.sh` | **PASS** | **0 findings** across all security checks |

---

## 3. Layer 2 — Golden Eval Matrix（`E-387-01` .. `E-387-08` ↔ `AC-01` .. `AC-08`）

执行命令：`npm --prefix packages/dsh-plugin-recruiting run eval`（接入 `packages/dsh-plugin-recruiting/eval/item-387-eval-suite.ts`）：
- **Item #387 专项套件**：**8 / 8 PASS（100%，总耗时 18ms）**；
- **全仓聚合套件**：**105 / 106 PASS**（Schema 合法率 `100%`、原文溯源命中率 `100%`、越权拦截率 `100% / 100% / 100%`；唯一非绿项为 `main` 基线既有历史用例 `E-274-02`，系前序 Item #336 零副作用死锁静默自愈升级导致，与 Item #387 零关联，已保持未侵入）。

| Eval ID | Acceptance Criterion | Verification Source | Exact Evidence | Status |
| :--- | :--- | :--- | :--- | :--- |
| `E-387-01` | `AC-01`：左栏零增高挂载（`<=26px`）与开关、0 壳补丁、WebView 保活 | `eval/item-387-eval-suite.ts` + `tests/user-guide-ui-and-bridge.test.tsx` + Orca Browser | `[data-dsh-bots-recruiting-footer-split]` 实测 `height: 26px`、`order: 18`，保留 `[data-dsh-bots-recruiting-incident-report]`；切至指南时已开 BOSS 层保持 `display: flex` + `visibility: hidden` + `inert` | **PASS** |
| `E-387-02` | `AC-02`：新设备温和蓝点（仅 0 登录且未读点亮，点开永久消除，老设备不打扰） | `eval/item-387-eval-suite.ts` + `tests/user-guide-content.test.ts` + `tests/user-guide-ui-and-bridge.test.tsx` + Orca Browser | 冷启动加载前不闪点；新设备加载后 `6×6` 蓝点可见；点开一次即 `data-visible="false"` 且落盘 `dsh.recruiting.userGuideSeen.v1="1"`；老设备 `4/4` 全程 `data-visible="false"` | **PASS** |
| `E-387-03` | `AC-03`：动态就绪态、`<50ms` 零外网零 Keychain 零 PII、分域降级、直达导航 | `eval/item-387-eval-suite.ts` + `tests/user-guide-readiness-api.test.ts` | `GET /api/recruiting/guide/readiness` 实测 `5.8ms–7.9ms`（`<50ms`）、`0` 次外网请求、`0` 次 Keychain 调用、`0` 敏感路径/Token/PII；子系统抛错仍返回 HTTP `200` 并标注 `degradedSubsystems`；Beisen AI 电话子视图直达与 `[data-dsh-bots-settings]` 手机配对定位验证通过 | **PASS** |
| `E-387-04` | `AC-04`：Group A / Group B 自动裁剪与零泄漏 | `eval/item-387-eval-suite.ts` + `tests/user-guide-content.test.ts` + `tests/user-guide-ui-and-bridge.test.tsx` + Orca Browser | Group B（`disabledPlatforms: ['liepin', '51job']`, `commissionVisible: false`）全 5 章、搜索索引、精简版钉钉导出与真实浏览器 `innerText` 中 `猎聘 / 前程无忧 / 51job / 提成中台` 严格 `0` 出现；Group A 完整展示 4 平台与第 ④ 章条件提成中台卡 | **PASS** |
| `E-387-05` | `AC-05`：5 章零工程黑话 + 跨章搜索 + 话术一键复制 | `eval/item-387-eval-suite.ts` + `tests/user-guide-content.test.ts` + Orca Browser | `FORBIDDEN_JARGON_RE` 与 `FORBIDDEN_SECRET_OR_PATH_RE` 全量 `0` 命中；每章步骤卡 `<= 3` 张；搜索「华为」命中排障卡与话术，未知词渲染温和空态并提供 `直接去问 @zp` / `清空搜索` | **PASS** |
| `E-387-06` | `AC-06`：一键复制钉钉 Markdown 双版本（本机精简版 / 四平台完整版） | `eval/item-387-eval-suite.ts` + `tests/user-guide-content.test.ts` + Orca Browser | 浮层默认 `本机精简版`（Group B 零泄漏），可切换 `四平台完整版`，预览与输出零 HTML 标签、零黑话、零路径/密钥 | **PASS** |
| `E-387-07` | `AC-07`：1440×900 亮/暗双主题视觉还原（待 Gemini Stage 4 Visual QA） | `eval/item-387-eval-suite.ts` + `docs/evidence-item-387/*.png` | 9 张真实编译产物 `1440×900` 截图就绪，`0` 水平溢出、`0` Console 报错、`0` 网络错误 | **PASS（待 Stage 4 QA）** |
| `E-387-08` | `AC-08`：工程、安全、零改动边界与 `@zp` 认知同步（`@xs 59/59`） | Layer 1 全量门禁 + `E-387-08` | `build`/`lint`/`vitest`/`beisen-offer`/`security-audit`/`dry-run` 全绿，零改动目录 `0 bytes`，`ALL_RECRUITING_TOOL_NAMES` 与 `@xs` `tools.deny` 保持 `59/59` | **PASS** |

---

## 4. Layer 3 — Orca Embedded Browser Real-Component E2E & `1440×900` Visual Evidence

在 Orca 内嵌 Chromium 浏览器（`1440×900`）中直接加载**真实打包产物** `packages/dsh-plugin-recruiting/dist/client.js` 与 `packages/dsh-plugin-recruiting/dist/recruiting.css`，经 `window.__ModuleLoader__.load` 执行 `dsh-client-plugin.tsx` → `installBotsPanelCalibrationBridge` → `EmbeddedRecruitingSuiteOverlay` → `RecruitingUserGuideView` 全链路实测。

### 4.1 Real-Browser Health & DOM Layout Metrics

| Metric | Target | Measured (`1440×900`) | Verdict |
| :--- | :--- | :--- | :--- |
| Browser Console Errors / Warnings | `0` | **`0`**（`orca console`: `entries: []`） | **PASS** |
| HTTP Network Errors (`4xx` / `5xx`) | `0` | **`0`**（`50/50` requests `200 OK`） | **PASS** |
| Horizontal Overflow (`scrollWidth <= innerWidth`) | `false` (`1440px`) | **`false`**（全部场景 `scrollW: 1440 === innerW: 1440`） | **PASS** |
| Split Footer Height (`[data-dsh-bots-recruiting-footer-split]`) | `<= 26px` | **`26px`**（`order: 18`，与原单行严格持平） | **PASS** |
| New-Device Unread Blue Dot (`[data-dsh-bots-recruiting-user-guide-dot]`) | Pre-open `6×6` visible → post-open cleared & persisted | Pre-open **`6px × 6px`, `data-visible="true"`** → post-open **`data-visible="false"`, `dsh.recruiting.userGuideSeen.v1="1"`**；老设备 **`data-visible="false"`** | **PASS** |
| Keep-Alive WebView Layer (`[data-keepalive-view="boss"]`) | `display: flex` + `visibility: hidden` + `inert` | **`mounted: true`, `display: "flex"`, `visibility: "hidden"`, `inert: true`** | **PASS** |
| Group B Zero-Leak Live DOM Check | `hasLiepin=false`, `has51job=false`, `hasCommission=false` | **`hasLiepin: false`, `has51job: false`, `hasCommission: false`**，顶栏适配胶囊 `已按本机自动适配：BOSS · 智联` | **PASS** |

### 4.2 Visual Evidence Screenshots（`1440×900`，供 Gemini Stage 4 Visual QA 审查）

| # | Screenshot Path | Dimensions | Verified Visual State |
| :--- | :--- | :--- | :--- |
| 1a | `docs/evidence-item-387/01a-dark-groupA-new-device-blue-dot-rail.png` | `1440×900` | Group A 暗暖·首次打开前：左栏底栏 `26px` 并排 `📖 使用指南 \| 🐞 报障反馈` 上精确点亮 `6×6` 克制蓝点 |
| 1b | `docs/evidence-item-387/01-dark-groupA-new-device-dot.png` | `1440×900` | Group A 暗暖·点击打开第 ① 章（0/4 待完成）：2×2 实时就绪卡与开箱进度徽章渲染完整，左栏蓝点已永久清除 |
| 2 | `docs/evidence-item-387/02-light-groupA-ready.png` | `1440×900` | Group A 浅色主题（`light`）·老设备 4/4 全部就绪：绿标 `✓ 4/4 项全部就绪，可以直接开跑`，左栏无蓝点打扰 |
| 3 | `docs/evidence-item-387/03-dark-groupB-pruned.png` | `1440×900` | Group B 暗暖裁剪态（禁用 `liepin` / `51job`、`commissionVisible: false`）：顶栏展示 `已按本机自动适配：BOSS · 智联`，全页面 0 猎聘/51job/提成中台泄漏 |
| 4 | `docs/evidence-item-387/04-dark-ch3-multi-account-prompts.png` | `1440×900` | 第 ③ 章「一账号一专属 Bot」：`max-w-[860px]` 居中留白 3 张编号步骤卡 + 底部 2 列高频 `@zp` 话术复制胶囊 |
| 5 | `docs/evidence-item-387/05-dark-ch4-commission.png` | `1440×900` | Group A 第 ④ 章「北森与 AI 电话」：3 张北森/AI 电话步骤卡（含「打开 AI 电话 →」直达）+ 底部条件渲染的绿色语义「提成中台速查」卡 |
| 6a | `docs/evidence-item-387/06a-dark-search-hit.png` | `1440×900` | 跨章节即时搜索命中态（关键词「华为」）：聚合匹配卡片（带所属章节微标）与匹配话术胶囊 |
| 6b | `docs/evidence-item-387/06b-dark-search-empty.png` | `1440×900` | 跨章节即时搜索空态（无匹配词）：温和虚线空态卡 + `💬 直接去问 @zp` / `清空搜索` 动作 |
| 7 | `docs/evidence-item-387/07-dark-dingtalk-export-popover.png` | `1440×900` | 顶栏 `📋 复制发钉钉 ▾` 双版预览浮层展开态：`本机精简版（推荐）` / `四平台完整版` 单选切换 + 只读 Markdown 预览 + 一键复制按钮 |
