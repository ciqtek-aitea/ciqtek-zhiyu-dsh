# Item #358 校准台双升级 — 三层验证与 Visual QA 证据报告

> **工作项**：Item #358（校准台双升级：仅同步在招岗与过往标准库复用 + 知遇筛选结果双端回流对比）  
> **分支**：`zhupeng0812-pixel/feat-calibration-live-zhiyu-358`（线性构建于 `main` `a8802690548b` 之上）  
> **交付里程碑**：
> - M1 Host Core：`33c360a` (`feat(recruiting): M1 host online-only job sync, historical library bind & Zhiyu feedback sync (#358)`)
> - M2 Desktop UI：`f3808d2` (`feat(recruiting): M2 desktop calibration studio live-jobs, historical library & Zhiyu feedback UI (#358)`)
> - M3 Mobile Bridge + Flutter `v1.2.9+16`：`81d556e` (`feat(mobile+recruiting): M3 mobile bridge & Flutter v1.2.9+16 Zhiyu screening feedback (#358)`)
> - M4 3-Layer Verification + Orca Browser E2E + CSS Flex-Shrink Fix + Visual QA Evidence Pack：本报告所在提交

---

## 一、硬红线与零受保护改动核验

| 检查项 | 命令 / 校验方式 | 结果 |
| --- | --- | --- |
| `patches/` 零改动 | `git diff --stat main..HEAD -- patches/` | **PASS**（0 bytes） |
| `services/` 零改动（含 `relay-gateway/src/agent.mjs`） | `git diff --stat main..HEAD -- services/` | **PASS**（0 bytes） |
| `recruiting-skills` 外部仓库零改动 | `git -C <recruiting-skills> status --short` | **PASS**（0 bytes，纯 DSH 端两层 Fail-Closed 过滤） |
| `ciqtek-italent-agent` 零改动 | 仅只读复用既有 `screening_get_batch` / `screening_batch_feedback` | **PASS**（0 bytes） |
| Bot 原生工具清单与 `@xs 58/58` 一致性 | 仅在既有 `recruit_channel_jobs` 内增加非 `RELEASED`/翻页跳过离线核销守卫，新增工具数 = 0 | **PASS**（`+0` 工具） |
| 安全与隐私扫描（密钥 / 个人目录路径 / 手机号 PII） | `bash scripts/security-audit.sh` | **PASS**（0 findings） |
| 平台零写操作 & HITL 强确认 | `RECRUITING_DISALLOW_BOT_JOB_WRITE=1` 保持；历史复用强制 `autoPushConfig: null / enabled: false`；知遇反馈仅预填 Diff 预览不自动保存 | **PASS** |

---

## 二、Layer 1：工程构建、静态检查与全量单测门禁

### 2.1 Node `v24.14.1`（`packages/dsh-plugin-recruiting` & `skills/beisen-offer`）

| 门禁 | 运行环境 | 结果 |
| --- | --- | --- |
| `npm run build` | Node `v24.14.1` | **PASS**（`dist/client.js` 926.1 kB + `dist/recruiting.css` 120.3 kB，0 errors） |
| `npm run lint` (`eslint . --max-warnings 0`) | Node `v24.14.1` | **PASS**（0 errors, 0 warnings） |
| 全量 `npx vitest run` | Node `v24.14.1` | **PASS**：95 个测试文件 / 608 条用例；全并发 93/95 通过（606/608），2 个严格子进程超时门限测试（`tests/cli-timeout-termination.test.ts` 9/9 + `tests/item-293-boss-lock-and-sidebar-dot.test.ts` 9/9）在 `--fileParallelism=false` 独立执行下 **18/18 100% PASS** |
| Item #358 专项套件重跑（含 M4 CSS 修复后） | Node `v24.14.1` | **PASS**：4 文件 / 16 用例全绿（`item-358-calibration-upgrade-eval.test.ts` 5/5、`item-358-desktop-ui.test.tsx` 5/5、`item-358-mobile-bridge.test.ts` 1/1、`recruiting-mobile-bridge.test.ts` 5/5） |
| `beisen-offer` 协议与脚本回归 | Node `v24.14.1` | **PASS**：`tests/beisen-offer-protocol.test.ts` 6/6 + `skills/beisen-offer/scripts/tests/*.test.mjs` 7/7 |

### 2.2 Flutter `3.50.1`（`apps/mobile` `v1.2.9+16`）

| 门禁 | 运行环境 | 结果 |
| --- | --- | --- |
| `flutter gen-l10n` | Flutter `3.50.1` | **PASS**（中英文 `app_zh.arb` / `app_en.arb` 零缺失键） |
| `flutter analyze` | Flutter `3.50.1` | **PASS**（**0 issues found**） |
| `flutter test test/item_358_zhiyu_feedback_test.dart` | Flutter `3.50.1` | **PASS**（3/3，覆盖 `360×800` 下 `1.0x` 与 `1.15x` 字号零 `RenderFlex overflow`、4 态徽章、筛选芯片、离线缓存展开、切换电脑/OneID `sessionEpoch` 立即清空） |
| 全量 `flutter test` | Flutter `3.50.1` | **180 passed, 5 skipped**（所有 recruiting、calibration、Beisen AI phone、Zhiyu embed、OneID、push、chat、manage、demo 测试 100% 通过）。注：未改动的 `test/board_test.dart` 存在 2 条历史基线失败（`RenderFlex overflowed by 12 pixels`），已在干净 `main` 工作树复现一致（`+9 -2`），与 Item #358 无关，未修改无关页面。 |

---

## 三、Layer 2：Golden Eval（`E-358-01`..`E-358-08`）与 AC-1..AC-12 对照矩阵

| Eval ID | 覆盖范围 | 测试文件（相对路径） | 结果 |
| --- | --- | --- | --- |
| `E-358-01` | 四平台（BOSS/猎聘/智联多页 `RELEASED`/51job）Fail-Closed 仅同步在招岗 + 智联截断防误下架 | `packages/dsh-plugin-recruiting/tests/item-358-calibration-upgrade-eval.test.ts` | **PASS** |
| `E-358-02` | `activeJobs` 与 `historicalStandardLibrary` 严格分流（未配标准已下架壳岗与孤立人才库岗双排除） | `packages/dsh-plugin-recruiting/tests/item-358-calibration-upgrade-eval.test.ts` | **PASS** |
| `E-358-03` | 0-Token `<5ms` 本地标题相似度推荐 Top 3、跨平台深拷贝绑定、二次确认覆盖+版本快照、强制关闭自动推、多账号隔离 | `packages/dsh-plugin-recruiting/tests/item-358-calibration-upgrade-eval.test.ts` | **PASS** |
| `E-358-04` | `ZhiyuFeedbackSyncService` 原子 `0o600` 缓存、4 级严格匹配防同名串单、多面试官优先级聚合（`interview > hold > reject > pending`）、PII 脱敏、5 分钟 TTL 去重 | `packages/dsh-plugin-recruiting/tests/item-358-calibration-upgrade-eval.test.ts` | **PASS** |
| `E-358-05` | 401/403/断网优雅降级（保留磁盘缓存 + 返回引导 `degradedError`，HTTP 200 封装不阻塞 UI） | `packages/dsh-plugin-recruiting/tests/item-358-calibration-upgrade-eval.test.ts` | **PASS** |
| `E-358-06` | 岗位转化率统计 + Top 3 本地拒因提取 + `calibrateFromFeedback()` 显式标注 `[知遇业务筛选·面试官]`（严守 HITL 不自动落库） | `packages/dsh-plugin-recruiting/tests/item-358-calibration-upgrade-eval.test.ts` | **PASS** |
| `E-358-07` | 桌面端 UI：底部折叠「已下架岗位历史」+ 搜索穿透标「已下架岗位」、4 态徽章与筛选、对比卡多面试官展开、转化率条、业务拒因带入 HITL Diff（0 自动 PUT）、抽屉双分区 + 推荐绑定 + 覆盖二次确认 | `packages/dsh-plugin-recruiting/tests/item-358-desktop-ui.test.tsx` | **PASS**（5/5） |
| `E-358-08` | Mobile Bridge (`zhiyu_feedback` + 401-in-200 安全封装 + 0-PII 审计) & Flutter `v1.2.9+16` (`360×800` `1.0x`/`1.15x` 零溢出 + 详情结果卡 + 同电脑/同 `sessionEpoch` 离线快照隔离) | `packages/dsh-plugin-recruiting/tests/item-358-mobile-bridge.test.ts` & `apps/mobile/test/item_358_zhiyu_feedback_test.dart` | **PASS**（1/1 + 3/3） |

### AC-1 ~ AC-12 验收矩阵

| AC | 验收要求摘要 | 验证支撑 | 状态 |
| --- | --- | --- | --- |
| AC-1 | 四平台仅同步在招岗（过滤关闭/暂停/草稿/审核锁定/未发布，智联多页 `RELEASED`） | `E-358-01` | **PASS** |
| AC-2 | 主列表在招优先，已下架候选人折叠至底部「已下架岗位历史」，全库搜索穿透并标「已下架岗位」 | `E-358-07` + 截图 01/03 | **PASS** |
| AC-3 | 「过往标准库」仅收容曾配标准的已下架岗；未配标准下架壳岗与孤立岗双排除 | `E-358-02` + 截图 04/05 | **PASS** |
| AC-4 | 待配在招岗 0-Token 本地推荐 Top 3 相似历史标准（无真实知遇数据时诚实显示「知遇暂无数据」） | `E-358-03` + `E-358-07` + 截图 04 | **PASS** |
| AC-5 | 跨平台深拷贝独立副本 + 来源溯源 `↳ 复用自《xxx》` + 覆盖二次确认与版本快照 + 强制关闭自动推 | `E-358-03` + `E-358-07` + 截图 05 | **PASS** |
| AC-6 | 严格 `(platform, accountId)` 多账号隔离 & 遵守 `disabledPlatforms` | `E-358-03` + `E-358-07` | **PASS** |
| AC-7 | 只读同步知遇批次结果（5 分钟 TTL 自动静默刷新 + 手动强刷 + 并发单飞 + `0o600` 持久化缓存） | `E-358-04` | **PASS** |
| AC-8 | 4 级防同名串单匹配 + 多面试官优先级聚合（`约面 > 待定 > 不合适 > 待筛`）+ 展开完整面试官列表 | `E-358-04` + `E-358-07` + 截图 01 | **PASS** |
| AC-9 | 桌面端 4 态徽章 + 单行快筛 + 约 38px 岗位转化条 + 约 82–98px 紧致对比卡（正文阅读区保持 ≥80%） | `E-358-07` + Orca E2E 实测 `86%` + 截图 01/02 | **PASS** |
| AC-10 | 一键「将业务不合适反馈带入优化画像」预填 `[知遇业务筛选·面试官]` 样本，仅展示 Diff 预览待人工确认 | `E-358-06` + `E-358-07` + 截图 06 | **PASS** |
| AC-11 | 401/403/断网优雅降级（不清空缓存、不阻塞 UI、不误触发手机配对解绑） | `E-358-05` + `E-358-08` + 截图 03 | **PASS** |
| AC-12 | Mobile `v1.2.9+16` 4 态徽章/筛选/详情结果卡（无 JD 编辑）、离线保留 24×7 知遇入口及同电脑同 OneID 快照、`360×800` `1.0x`/`1.15x` 零溢出 | `E-358-08` | **PASS** |

---

## 四、Layer 3：真实组件 Orca Browser E2E 与 Visual QA 证据包

### 4.1 真实组件浏览器 E2E 发现并修复的真实布局缺陷
在 Orca 内置浏览器（`1440×900`）首次加载真实编译后的 `RecruitingReviewTab` + `dist/recruiting.css` 时，DOM 几何测量捕获到一处 jsdom 单测无法发现的真实 CSS 缺陷：
- **缺陷**：`.er-zy-compare-card` 位于 `display: flex; flex-direction: column; overflow: auto` 的 `.er-desk-mat` 内，因缺少 `flex-shrink: 0`，被下方长简历纸面压缩至 `2px` 高度（`.er-zy-accuracy-strip` 亦缺少 `flex-shrink: 0`）。
- **修复**：在 `packages/dsh-plugin-recruiting/src/client/styles/recruiting.css` 中为 `.er-zy-accuracy-strip` 和 `.er-zy-compare-card` 显式补充 `flex-shrink: 0;` 并重新编译 `dist/recruiting.css`。
- **复测结果**：修复后实测 `.er-zy-accuracy-strip` 高度 `36px`、未展开态 `.er-zy-compare-card` 高度 `98px`、简历舞台 `.er-desk-mat` 高度 `704px`，**常规阅读态简历正文可视区占比 `86.0%`（超过 `≥80%` 指标）**。

### 4.2 浏览器运行期健康指标
- **Console Errors**：`0`（`consoleTotal: 0`, `consoleErrors: []`）
- **Failed Network Requests**：`0`（`networkTotal: 36`, `failedNetwork: []`，全部 200 OK）
- **Viewport**：`1440 × 900`（标准桌面高清渲染）

### 4.3 Visual QA 截图清单（全部位于 `docs/evidence-item-358/`）

| 序号 | 截图文件（相对路径） | 尺寸 / 大小 | 验证场景与核心断言 |
| --- | --- | --- | --- |
| 01 | `docs/evidence-item-358/desktop-01-main-dark-warm.png` | `1440×900` / 448 KB | `dark-warm` 主题主工作台：在招岗优先、`ZhiyuAccuracyStrip`（36px 转化率 + 高频拒因 + 优化 CTA）、4 态徽章与快筛、`ZhiyuCompareCard` 展开 2 位面试官评语、左侧底部折叠「已下架岗位历史（1 岗 · 1 人）」、常规阅读态简历区占比 `86%` |
| 02 | `docs/evidence-item-358/desktop-02-main-light.png` | `1440×900` / 441 KB | `light` 浅色主题主工作台：四态语义徽章（`--zy-int/rej/hold/pend-*`）、转化条、对比卡及简历纸面对比度核验 |
| 03 | `docs/evidence-item-358/desktop-03-main-degraded-search.png` | `1440×900` / 303 KB | 知遇 401 过期降级态（琥珀提示「知遇登录态已过期，已保留上次缓存」+「去知遇页」按钮，已缓存徽章保持展示）+ 搜索「王历史」穿透折叠历史桶并标记「已下架岗位」徽章 |
| 04 | `docs/evidence-item-358/desktop-04-drawer-live-recommend.png` | `1440×900` / 419 KB | `CalibrationDiffDrawer`「在招岗位」分区：选中待配置在招岗「高速数字硬件工程师（合肥急聘）」，展示本地相似推荐横幅（`相似度 100%` + 诚实展示「知遇暂无数据」+「一键绑定」与「浏览全部过往标准 (3)」） |
| 05 | `docs/evidence-item-358/desktop-05-drawer-history-overwrite.png` | `1440×900` / 403 KB | `CalibrationDiffDrawer`「过往标准库」预览（展示真实约面率 `64%`）+ 绑定至已有标准在招岗时触发覆盖二次确认弹窗；确认后已实测生成 `已复用自《高级嵌入式软件工程师》（BOSS · v3 · 独立副本，修改不影响原件）` 溯源横幅 |
| 06 | `docs/evidence-item-358/desktop-06-drawer-zhiyu-diff-hitl.png` | `1440×900` / 500 KB | 点击「将业务不合适反馈带入优化画像 (2)」进入 AI Diff 标签页：展示 2 条 `[知遇业务筛选·面试官]` 样本与逐行修订 Diff 预览，停在「确认生效」HITL 人工确认前（零自动保存） |

---

## 五、遗留说明与下一步
- 本次全部改动均保留在本地分支 `zhupeng0812-pixel/feat-calibration-live-zhiyu-358`，**未推送远端、未合并 `main`、未打包发布 APK/IPA、未热挂载任何 HR Mac**。
- 可直接交付 `bot:UI设计师-Gemini` 审阅 `docs/evidence-item-358/desktop-01..06.png` 开展 Visual QA，随后进入 Gate 3 发布审批与灰度上线。
