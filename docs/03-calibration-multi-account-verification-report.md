# 校准台同平台多账号全链路区分（桌面端全入口 + 移动端 Tab 2 v1.2.10+17）— 三层验证与视觉验收报告（Item #369）

- **项目仓库**：`ciqtek-zhiyu-dsh`（模块：`packages/dsh-plugin-recruiting` · `apps/mobile`）
- **关联文档**：
  - PRD：[docs/01-calibration-multi-account-prd.md](./01-calibration-multi-account-prd.md)
  - UI 规范：[docs/01.5-calibration-multi-account-ui-spec.md](./01.5-calibration-multi-account-ui-spec.md)
  - 交互原型：[docs/prototype-calibration-multi-account/index.html](./prototype-calibration-multi-account/index.html)
  - 技术设计：[docs/02-calibration-multi-account-tech-spec.md](./02-calibration-multi-account-tech-spec.md)
- **分支与本地提交**：`zhupeng0812-pixel/feat-calibration-multi-account-369`（M1 `7b1d666` · M2 `68d7ae3` · M3 `19284b2` · M4 本报告与证据）
- **验证日期**：2026-12-17
- **验证环境**：Node `v24.14.1` · Flutter SDK（`apps/mobile` `1.2.10+17`）· Orca 内置浏览器（1440×900）

---

## 1. Layer 1 — 工程与红线门禁总览

| 门禁项 | 执行命令（仓库相对路径） | 实测结果 | 备注 |
| :--- | :--- | :--- | :--- |
| **桌面插件构建** | `cd packages/dsh-plugin-recruiting && npm run build` | **PASS** | `dist/client.js` (962.5 kB) + `dist/recruiting.css` (128.0 kB)，`tokens.css` 0 改动 |
| **ESLint 严苛检查** | `cd packages/dsh-plugin-recruiting && npm run lint` | **PASS**（0 errors, 0 warnings） | `--max-warnings 0` 全绿 |
| **Item #369 专项单测** | `cd packages/dsh-plugin-recruiting && npx vitest run tests/item-369-multi-account-core.test.ts tests/item-369-desktop-ui.test.tsx` | **PASS**（2 文件 / **16/16**） | Core 9/9 + Desktop UI 7/7 |
| **CLI 超时隔离专项** | `cd packages/dsh-plugin-recruiting && npx vitest run tests/cli-timeout-termination.test.ts` | **PASS**（**9/9**） | 串行防封锁与信号终止零回归 |
| **全量桌面单测说明** | `cd packages/dsh-plugin-recruiting && npm test` | **95/98 非私有资产文件全绿** | 并行 92/98（618/631）通过；3 个子进程时序用例独跑 21/21 全绿；另 3 个北森 OpenAPI 用例因独立 worktree 刻意不提交 `.gitignore` 私有租户资产 `assets/beisen/assets/data/recruitment_workflows.json`（见 `docs/02-beisen-specialist-phase1-tech-spec.md` §333） |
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

## 2. Layer 2 — Golden Eval 验收矩阵（`E-369-01` .. `E-369-08`）

| Eval ID | 验收目标 | 覆盖测试文件 | 状态 |
| :--- | :--- | :--- | :--- |
| **E-369-01** | 同平台多账号跨槽位同 `uid` 不互相吞并（`CaptureBatchStore`、`TalentPoolStore`、`ZhiyuPushService` 严格 `platform:accountId:uid` 隔离），校准/推送互不串改 | `packages/dsh-plugin-recruiting/tests/item-369-multi-account-core.test.ts` | **PASS** |
| **E-369-02** | `configuredAccounts` 实名投影（`accountName > accountLabel > 主账号/accountId`）、占位名过滤、同平台重名自动消歧、`disabledPlatforms` 过滤、移动端 `RecruitingMobileBridge` 注入同步与单槽位 `logged_out` 中文扫码引导 | `packages/dsh-plugin-recruiting/tests/item-369-multi-account-core.test.ts` | **PASS** |
| **E-369-03** | `review-utils` 与 `calibration-utils` 全链路多账号去重/计数/轮次分组、配置驱动多账号判定（含 0 候选人/未登录槽位持续可见）、同名岗位按账号拆分与旧数据无 `accountId` 回退 `default` | `packages/dsh-plugin-recruiting/tests/item-369-multi-account-core.test.ts` | **PASS** |
| **E-369-04** | 桌面端 `ReviewWorkbench` 4 大触点（顶部岗位下拉拆分、批次下拉带账号、左栏 `all`+单平台配置驱动账号条、候选人卡片+右侧舞台头部 `●`/`○` 徽章），单账号 0px 彻底隐藏 | `packages/dsh-plugin-recruiting/tests/item-369-desktop-ui.test.tsx` | **PASS** |
| **E-369-05** | `CalibrationDiffDrawer`（`在招岗位` + `过往标准库` 双分区）与 `JobPromptsModal` 配置驱动账号条、卡片/头部徽章、动态按账号同步按钮（`同步 BOSS·副号2`）、跨账号复用历史标准强制保持 `autoPushConfig.enabled = false` 安全阀 | `packages/dsh-plugin-recruiting/tests/item-369-desktop-ui.test.tsx` | **PASS** |
| **E-369-06** | 同平台多账号串行同步防封锁不变量保持，单槽位同步隔离且不误触发其他槽位 | `packages/dsh-plugin-recruiting/tests/item-369-multi-account-core.test.ts` | **PASS** |
| **E-369-07** | 移动端 `RecruitingBatchesResponse` 容错解析、占位名过滤与重名消歧、旧版桌面端无 `configuredAccounts` 优雅降级、跨账号同 `uid` 校准/推送/草稿 `platform:accountId:uid` 隔离、`1.2.10+17` 版本校验 | `apps/mobile/test/item_369_multi_account_test.dart` | **PASS** |
| **E-369-08** | 移动端 360×800 `1.0x` 与 `1.15x` 字体缩放下：40px 三段胶囊零破坏、30px 单行横向账号条（含 0 人/未登录槽位）、`●`/`○` 徽章（批次头/3 行卡片/详情副标题）、单账号 0px 隐藏、离线快照同会话保留与 OneID 登出立即清空、**0 RenderFlex overflow** | `apps/mobile/test/item_369_multi_account_test.dart` | **PASS** |

---

## 3. Layer 3 — Orca 内置浏览器真实组件 E2E 与视觉 QA 证据

通过临时真实组件预览入口（打包真实编译产出的 `ReviewWorkbench.tsx`、`CalibrationDiffDrawer.tsx`、`JobPromptsModal.tsx` 与 `packages/dsh-plugin-recruiting/dist/recruiting.css`，验收完成后已彻底关闭并清理临时进程）在 **Orca 内置浏览器（1440×900）** 实测全部 6 个桌面场景：

### 3.1 运行态健康度与视口占比实测（1440×900）
- **Console 错误**：**0**（`{"total":0,"errors":0}`）
- **Network 错误**：**0**（全部资源 200 OK，0 失败请求）
- **简历舞台视口占比与零侵占实测**：
  - 顶部统一工具栏 `topbarH = 44px`
  - 右侧简历阅读主舞台 `.er-stage`：`1120px × 856px`（纵向占工作区高度 **95.11%**，横向占工作区宽度 **77.78%**，与单账号模式 `singleStageWidthRatio = 77.78%` **0.00% 偏差**）
  - 左栏多账号筛选条 `[data-testid="review-account-filter"]`：高度 `37px`（仅位于 320px 左栏内部，对右侧简历阅读区零侵占）；单账号模式下 DOM 中完全不渲染（**0px**）
- **实测关键 DOM 断言**：
  - 顶部岗位下拉选项：`["全部岗位 (3)", "[BOSS·陈帆] 硬件工程师 (1)", "[BOSS·副号2] 硬件工程师 (1)", "算法工程师 (1)"]`
  - 顶部批次下拉选项：`["全部抓取批次 (3 批 · 3 人)", "#3 · 最新 · 今天 14:30 · BOSS·副号2 · 硬件工程师 (1人)", "#2 · 今天 14:16 · BOSS·陈帆 · 硬件工程师 (1人)", "#1 · 今天 13:42 · 猎聘 · 算法工程师 (1人)"]`
  - 抽屉在招岗位动态同步按钮：`同步 BOSS·副号2`
  - 抽屉过往标准库头部徽章：`BOSS·副号2`（带账号筛选条）
  - 岗位提示词弹窗头部徽章：`BOSS·陈帆`（带账号筛选条）

### 3.2 真实组件截图清单（`docs/evidence-item-369/`，供 Stage 4 视觉 QA 审阅）

| # | 截图文件 | 场景与验收要点 |
| :---: | :--- | :--- |
| 1 | [docs/evidence-item-369/desktop-multi-dark-workbench.png](./evidence-item-369/desktop-multi-dark-workbench.png) | 1440×900 暖黑主题：多账号岗位/批次下拉拆分、左栏配置驱动账号条（含 0 候选人 `智联·华东副号` 与琥珀色 `BOSS·副号3 未登录`）、同 `uid` 跨账号双卡片（`●` 实线主号 vs `○` 虚线副号）、右侧舞台头部 `BOSS·副号2` 徽章 |
| 2 | [docs/evidence-item-369/desktop-multi-light-workbench.png](./evidence-item-369/desktop-multi-light-workbench.png) | 1440×900 浅色主题：4 平台语义 Token 浅色对比度、虚线副号边界与主舞台可读性 |
| 3 | [docs/evidence-item-369/desktop-single-account-workbench.png](./evidence-item-369/desktop-single-account-workbench.png) | 1440×900 单账号基线：左栏账号筛选条 **0px 彻底隐藏**，岗位下拉/徽章保持纯净无冗余前缀 |
| 4 | [docs/evidence-item-369/desktop-drawer-active-multi.png](./evidence-item-369/desktop-drawer-active-multi.png) | 1440×900 `CalibrationDiffDrawer`（在招岗位）：BOSS 多账号条（含 `副号3 未登录`）、卡片/头部徽章、顶部动态 `同步 BOSS·副号2` 按钮 |
| 5 | [docs/evidence-item-369/desktop-drawer-historical-multi.png](./evidence-item-369/desktop-drawer-historical-multi.png) | 1440×900 `CalibrationDiffDrawer`（过往标准库）：历史分区同样展示账号筛选条、卡片徽章与右侧头部 `BOSS·副号2` 徽章 |
| 6 | [docs/evidence-item-369/desktop-job-prompts-modal-multi.png](./evidence-item-369/desktop-job-prompts-modal-multi.png) | 1440×900 `JobPromptsModal`：多账号筛选条、卡片与头部徽章、按账号同步入口与抽屉 100% 视觉一致 |

---

## 4. Stage 4 视觉 QA 交接清单

- 工作区保持开启（零 `git push`、零合并 `main`、零本机热挂载、零公开发版），可直接邀请 `bot:UI设计师-Gemini` 审阅上述 6 张 `docs/evidence-item-369/*.png` 真实组件截图与 `apps/mobile` 360×800 测试结果。
- 尚未执行项（待 Stage 4 视觉 QA 与 Gate 3 老板批准后执行）：同步合并至主干、本机 DSH 热挂载实盘联调与移动端 `v1.2.10+17` 正式发版构建。
