# 校准台同平台多账号全链路区分（桌面端全入口 + 移动端 Tab 2 `v1.2.10+17`）— 三层验证与视觉复检报告（Item #369）

- **项目仓库**：`ciqtek-zhiyu-dsh`（模块：`packages/dsh-plugin-recruiting` · `apps/mobile`）
- **关联文档**：
  - PRD：[docs/01-calibration-multi-account-prd.md](./01-calibration-multi-account-prd.md)
  - UI 规范：[docs/01.5-calibration-multi-account-ui-spec.md](./01.5-calibration-multi-account-ui-spec.md)
  - 交互原型：[docs/prototype-calibration-multi-account/index.html](./prototype-calibration-multi-account/index.html)
  - 技术设计：[docs/02-calibration-multi-account-tech-spec.md](./02-calibration-multi-account-tech-spec.md)
  - Stage 4 Visual QA 首轮走查：[docs/03.5-calibration-multi-account-visual-qa.md](./03.5-calibration-multi-account-visual-qa.md)
  - 发布与回滚清单：[docs/04-calibration-multi-account-release-checklist.md](./04-calibration-multi-account-release-checklist.md)
- **分支与线性提交基线**：`zhupeng0812-pixel/feat-calibration-multi-account-369` 严格线性变基至最新 `main @ 9204e18`（含 Item #372）之上（M1 `7513d3c` · M2 `e5cf4fa` · M3 `9ebcf66` · M4 `f982c93` · Stage 4 Visual QA 收口提交）
- **验证日期**：2026-12-17
- **验证环境**：Node `v24.14.1` · Flutter SDK（`apps/mobile` `1.2.10+17`）· Orca 内置浏览器（1440×900）

---

## 1. Layer 1 — 工程与红线门禁总览（变基 Item #372 + Visual QA 收口后）

| 门禁项 | 执行命令（仓库相对路径） | 实测结果 | 备注 |
| :--- | :--- | :--- | :--- |
| **桌面插件构建** | `cd packages/dsh-plugin-recruiting && npm run build` | **PASS** | `dist/client.js` (963.9 kB) + `dist/recruiting.css` (128.6 kB)，`tokens.css` 0 改动 |
| **ESLint 严苛检查** | `cd packages/dsh-plugin-recruiting && npm run lint` | **PASS**（0 errors, 0 warnings） | `--max-warnings 0` 全绿 |
| **Item #369 专项单测** | `cd packages/dsh-plugin-recruiting && npx vitest run tests/item-369-multi-account-core.test.ts tests/item-369-desktop-ui.test.tsx` | **PASS**（2 文件 / **16/16**） | Core 9/9 + Desktop UI 7/7（含 P0-1/P1-1/P1-2/P2-2 回归断言） |
| **Item #372 & #339 回归** | `cd packages/dsh-plugin-recruiting && npx vitest run tests/item-372-*.test.ts tests/item-339-*.test.ts` | **PASS** | 变基至 `9204e18` 后 Item #372 与 #339 100% 零回归 |
| **CLI 超时隔离专项** | `cd packages/dsh-plugin-recruiting && npx vitest run tests/cli-timeout-termination.test.ts` | **PASS**（**9/9**） | 串行防封锁与信号终止零回归 |
| **Offer Skill 单测** | `node --test skills/beisen-offer/scripts/tests/beisen-offer.test.mjs` | **PASS**（**7/7**） | Offer 协议零回归 |
| **移动端静态分析** | `cd apps/mobile && flutter analyze` | **PASS**（0 issues） | `1.2.10+17`（Android + iOS 统一继承 `pubspec.yaml`） |
| **移动端招聘全套测试** | `cd apps/mobile && flutter test test/item_369_multi_account_test.dart test/recruiting_calibration_test.dart test/item_358_zhiyu_feedback_test.dart test/zhiyu_embed_test.dart test/beisen_ai_phone_test.dart test/resume_attachment_viewer_test.dart test/push_sheet_test.dart` | **PASS**（7 文件 / **47/47**） | 含 `item_369_multi_account_test.dart` 5/5；360×800 `1.0x` & `1.15x` **0 RenderFlex overflow** |
| **安全与隐私红线审计** | `bash scripts/security-audit.sh` | **PASS**（0 findings） | 0 密钥、0 个人路径、0 PII 泄露 |
| **变更边界与 Bot 工具红线** | `git diff --stat main...HEAD -- patches services` + `ALL_RECRUITING_TOOL_NAMES` | **PASS** | `patches/`、`services/relay-gateway/` 均为 **0-byte diff**；`@xs` 工具数严格保持 **58/58**（0 新增 Bot 工具） |

### 移动端版本同步核验（Android + iOS）
- `apps/mobile/pubspec.yaml`：`version: 1.2.9+16` → **`version: 1.2.10+17`**。
- Android `apps/mobile/android/app/build.gradle.kts`：`versionCode = flutter.versionCode`（`17`）、`versionName = flutter.versionName`（`1.2.10`）。
- iOS `apps/mobile/ios/Runner/Info.plist`、`apps/mobile/ios/NotificationService/Info.plist` 及 `apps/mobile/ios/Runner.xcodeproj/project.pbxproj`：统一读取 `$(FLUTTER_BUILD_NAME)`（`1.2.10`）与 `$(FLUTTER_BUILD_NUMBER)`（`17`），双端 100% 同步一致。

---

## 2. Stage 4 Visual QA 问题逐项收口明细（P0 + P1 + P2 + 夹具卫生）

| 编号 | 严重度 | 改动文件 | 收口方案与实测结果 |
| :---: | :---: | :--- | :--- |
| **P0-1** | **P0** | `packages/dsh-plugin-recruiting/src/client/components/ReviewWorkbench.tsx`、`src/client/styles/recruiting.css` | 将 `.er-batch-scope-btn`（`只看此批`）改为 hover / `focus-within` / 激活态右侧带底衬浮现（平时释放 ~62px），并精简左栏当日时间文案（去掉冗余 `今天 `，完整时间保留在 `title`），同时保障 `.er-batch-job` 自适应与 `.er-batch-count` `flex-shrink: 0`。1440×900 实测批次 `#3` 组头完整显示 `v #3 最新 14:30 ○ BOSS·副号2 硬件工程师 (1)`（`p0_job3W = 75px`、`p0_cnt3FitsInsideHdr = true`），零孤括号截断。 |
| **P1-1** | **P1** | `packages/dsh-plugin-recruiting/src/client/components/CalibrationDiffDrawer.tsx`、`tests/item-369-desktop-ui.test.tsx` | 过往标准库 `history-bind-target-select` 在目标平台处于多账号模式时统一附加 `[平台·账号]` 前缀，实测输出 `["[BOSS·副号2] 硬件工程师（已有条件）", "算法工程师（已有条件）", "[BOSS·陈帆] 硬件工程师（已有条件）"]`，彻底杜绝同名岗绑定错号风险，并补齐 Vitest 断言。 |
| **P1-2** | **P1** | `packages/dsh-plugin-recruiting/src/client/styles/recruiting.css`、`tests/item-369-desktop-ui.test.tsx` | 左栏 `.er-account-filter-row` 由隐藏滚动条横滑改为紧凑 `flex-wrap: wrap`，实测 6 个账号胶囊（含 `○ BOSS·副号3 未登录` 与 `智联` 0 人槽位）全部位于左栏边界内（`p1_2_allPillsFitInsideRow = true`），第一眼全可见、零右缘直切。 |
| **P2-1** | P2 | `packages/dsh-plugin-recruiting/src/client/components/ReviewWorkbench.tsx`、`src/client/styles/recruiting.css` | `.er-select-pill-compact` 最大宽度扩至 `158px`，全选文案精简为 `全部批次 (3批·3人)`，1440px 下无省略号截断。 |
| **P2-2** | P2 | `packages/dsh-plugin-recruiting/src/client/components/JobPromptsModal.tsx`、`tests/item-369-desktop-ui.test.tsx` | `modal-section-active` 补充在招岗位计数，实测呈现 `在招岗位 (3)` 与 `过往标准库 (2)` 左右对称。 |
| **P2-3** | P2 | `packages/dsh-plugin-recruiting/src/client/styles/recruiting.css` | `.er-search-input` 右内边距由 `28px` 增至 `34px`，占位文案与 `/` 快捷键提示间距舒适不拥挤。 |
| **夹具卫生** | 备注 | 临时预览脚本（仅本地 scratch，不入库） | 修正预览数据为整数百分比与完整字段（`本轮已校准 18 人 · 一致率 83%`、`历史知遇约面率 50% (6/12)`），并为单账号对照图补充匹配 `林远航` 简历正文，消除错名干扰。 |

---

## 3. Layer 2 — Golden Eval 验收矩阵（`E-369-01` .. `E-369-08`）

| Eval ID | 验收目标 | 覆盖测试文件 | 状态 |
| :--- | :--- | :--- | :--- |
| **E-369-01** | 同平台多账号跨槽位同 `uid` 不互相吞并（`CaptureBatchStore`、`TalentPoolStore`、`ZhiyuPushService` 严格 `platform:accountId:uid` 隔离），校准/推送互不串改 | `packages/dsh-plugin-recruiting/tests/item-369-multi-account-core.test.ts` | **PASS** |
| **E-369-02** | `configuredAccounts` 实名投影（`accountName > accountLabel > 主账号/accountId`）、占位名过滤、同平台重名自动消歧、`disabledPlatforms` 过滤、移动端 `RecruitingMobileBridge` 注入同步与单槽位 `logged_out` 中文扫码引导 | `packages/dsh-plugin-recruiting/tests/item-369-multi-account-core.test.ts` | **PASS** |
| **E-369-03** | `review-utils` 与 `calibration-utils` 全链路多账号去重/计数/轮次分组、配置驱动多账号判定（含 0 候选人/未登录槽位持续可见）、同名岗位按账号拆分与旧数据无 `accountId` 回退 `default` | `packages/dsh-plugin-recruiting/tests/item-369-multi-account-core.test.ts` | **PASS** |
| **E-369-04** | 桌面端 `ReviewWorkbench` 4 大触点（顶部岗位下拉拆分、批次下拉带账号、左栏 `all`+单平台配置驱动多行账号条、320px 批次头零截断 + 候选人卡片/右侧舞台头部 `●`/`○` 徽章），单账号 0px 彻底隐藏 | `packages/dsh-plugin-recruiting/tests/item-369-desktop-ui.test.tsx` | **PASS** |
| **E-369-05** | `CalibrationDiffDrawer`（`在招岗位` + `过往标准库` 双分区、历史绑定目标多账号前缀消歧）与 `JobPromptsModal`（对称计数 + 多账号条 + 卡片/头部徽章 + 动态按账号同步按钮），跨账号复用历史标准强制保持 `autoPushConfig.enabled = false` 安全阀 | `packages/dsh-plugin-recruiting/tests/item-369-desktop-ui.test.tsx` | **PASS** |
| **E-369-06** | 同平台多账号串行同步防封锁不变量保持，单槽位同步隔离且不误触发其他槽位 | `packages/dsh-plugin-recruiting/tests/item-369-multi-account-core.test.ts` | **PASS** |
| **E-369-07** | 移动端 `RecruitingBatchesResponse` 容错解析、占位名过滤与重名消歧、旧版桌面端无 `configuredAccounts` 优雅降级、跨账号同 `uid` 校准/推送/草稿 `platform:accountId:uid` 隔离、`1.2.10+17` 版本校验 | `apps/mobile/test/item_369_multi_account_test.dart` | **PASS** |
| **E-369-08** | 移动端 360×800 `1.0x` 与 `1.15x` 字体缩放下：40px 三段胶囊零破坏、30px 单行横向账号条（含 0 人/未登录槽位）、`●`/`○` 徽章（批次头/3 行卡片/详情副标题）、单账号 0px 隐藏、离线快照同会话保留与 OneID 登出立即清空、**0 RenderFlex overflow** | `apps/mobile/test/item_369_multi_account_test.dart` | **PASS** |

---

## 4. Layer 3 — Orca 内置浏览器真实组件 E2E 与复检截图清单

通过重新打包的真实编译产物（`dist/recruiting.css` + `ReviewWorkbench.tsx` / `CalibrationDiffDrawer.tsx` / `JobPromptsModal.tsx`）在 **Orca 内置浏览器（1440×900）** 全量重拍 6 张实拍图并完成关闭清理：

- **Console 错误**：**0**（`{"total":0,"errors":0}`）
- **Network 错误**：**0**（`{"total":22,"errors":0}`）
- **简历舞台视口占比**：`.er-stage` 为 **`1120px × 856px`**（高度占工作区 **95.11%**、宽度占工作区 **77.78%**，与单账号模式 **0.00% 偏差**；纸面阅读区占视口 >81%）。

| # | 刷新后实拍图 | 复检确认项 |
| :---: | :--- | :--- |
| 1 | [docs/evidence-item-369/desktop-multi-dark-workbench.png](./evidence-item-369/desktop-multi-dark-workbench.png) | **P0-1 / P1-2 / P2-1 / P2-3 全闭环**：批次 `#3` 完整展示 `v #3 最新 14:30 ○ BOSS·副号2 硬件工程师 (1)`；左栏账号条清晰换行全可见；顶栏 `全部批次 (3批·3人)` 零截断 |
| 2 | [docs/evidence-item-369/desktop-multi-light-workbench.png](./evidence-item-369/desktop-multi-light-workbench.png) | 浅色主题同步验证 P0-1 / P1-2 / P2-1 / P2-3 与 4 平台语义色对比度 |
| 3 | [docs/evidence-item-369/desktop-single-account-workbench.png](./evidence-item-369/desktop-single-account-workbench.png) | 单账号基线：账号条 **0px 隐藏**，左卡与纸面正文均为 `林远航`，批次 `#2` 组头完整清爽 |
| 4 | [docs/evidence-item-369/desktop-drawer-active-multi.png](./evidence-item-369/desktop-drawer-active-multi.png) | 在招岗位多账号条、动态 `同步 BOSS·副号2` 按钮及规范整数指标 `本轮已校准 18 人 · 一致率 83%` |
| 5 | [docs/evidence-item-369/desktop-drawer-historical-multi.png](./evidence-item-369/desktop-drawer-historical-multi.png) | **P1-1 闭环**：历史绑定下拉清晰带 `[BOSS·副号2]` / `[BOSS·陈帆]` 前缀，约面率规范显示 `50% (6/12)` |
| 6 | [docs/evidence-item-369/desktop-job-prompts-modal-multi.png](./evidence-item-369/desktop-job-prompts-modal-multi.png) | **P2-2 闭环**：左右 Tab 对称显示 `在招岗位 (3)` 与 `过往标准库 (2)`，多账号条与双卡片清晰归属 |
