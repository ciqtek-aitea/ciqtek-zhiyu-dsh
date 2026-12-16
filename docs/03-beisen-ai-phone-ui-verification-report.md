# Item #347 三层验收与视觉 QA 证据报告：北森 AI 电话双端工作台与自动回读闭环

- **分支**：`zhupeng0812-pixel/feat-beisen-ai-phone-ui-347`（线性基于 `main @ 3097983b`）
- **日期**：2026-12-16
- **前置基准文档**：
  - PRD：`docs/01-beisen-ai-phone-ui-prd.md`
  - UI/UX 定稿规范（主笔 `bot:UI设计师-Gemini`）：`docs/01.5-beisen-ai-phone-ui-spec.md`
  - 交互原型：`docs/prototype-beisen-ai-phone/index.html`
  - 技术方案：`docs/02-beisen-ai-phone-ui-tech-spec.md`
- **发布红线遵守情况**：
  - `patches/` 变更：**0 bytes**
  - `services/` 变更：**0 bytes**
  - 真实外呼拨打次数：**0 次**（全部单测/Eval/E2E 100% Mock 隔离）
  - 远程 `git push` / 部署 / 移动端安装包发布：**未执行**（严格等待 Gate 3 审批）

---

## 第一层：工程门禁（Node `v24.14.1` + Flutter + 安全审计）

### 1.1 桌面插件 & 宿主机服务（`packages/dsh-plugin-recruiting`）

| 检查项 | 命令 | 结果 | 关键指标 |
|---|---|---|---|
| TypeScript 构建编译 | `npx tsc --noEmit -p tsconfig.build.json` + 改动文件全量校验 | **PASS** | 0 errors（所有改动文件含 `src/`、`eval/item-347-*`、`tests/item-347-*`、`tests/beisen-ai-phone-ui.test.tsx` 均 0 错误） |
| ESLint 严格门禁 | `npm run lint` (`eslint . --max-warnings 0`) | **PASS** | 0 errors, 0 warnings |
| 客户端 + 宿主机打包 | `npm run build` | **PASS** | 产出 `dist/client.js` (857.9 kB) + `dist/recruiting.css` (111.4 kB) |
| Item #347 Host/API/Poller/Bridge 单测 | `npx vitest run tests/item-347-beisen-ai-phone-ui.test.ts` | **PASS** | **6/6**（含 `E-347-01..08`、`slotMismatch`、幂等重放/篡改拦截、12 桌面路由、Owner Peer 403、Mobile Bridge 3 路由+404 写封禁、BlockerWatcher 免疫、轮询上限封顶） |
| Item #347 Desktop React UI 单测 | `npx vitest run tests/beisen-ai-phone-ui.test.tsx` | **PASS** | **3/3**（`BeisenBrowserTab` 保活 `visibility:hidden` + 动态隐藏网页导航、`BeisenAiPhoneView` 全态 + 条件引文、`BeisenAiPhoneDrawer` Step 1/2 + Mavens 追问透传） |
| Item #342 回归单测 | `npx vitest run tests/item-342-beisen-ai-phone.test.ts` | **PASS** | **8/8** |
| Keep-Alive 保活回归单测 | `npx vitest run tests/browser-tabs-keepalive.test.ts` | **PASS** | **10/10** |
| Mobile Bridge 回归单测 | `npx vitest run tests/recruiting-mobile-bridge.test.ts` | **PASS** | **5/5**（校验 `features` 包含 `beisen_phone_readback`） |
| 节拍超时终止 Solo 单测 | `npx vitest run tests/cli-timeout-termination.test.ts` | **PASS** | **9/9** |
| 全量 Vitest 回归 | `npm test` | **91/92 并发 + Solo 全绿** | 596/597 并发通过（仅已知并发负载敏感项 `cli-timeout-termination` 在满载并发时抖动，Solo 跑 9/9 全通过） |
| 独立 Offer Skill 测试 | `node --test skills/beisen-offer/scripts/tests/beisen-offer.test.mjs` | **PASS** | **7/7** |
| 安全红线审计 | `bash scripts/security-audit.sh` | **PASS** | **0 findings**（无密钥/IP/硬编码路径/私密文件泄露） |
| 受保护目录零改动 | `git diff --stat 3097983b..HEAD -- patches services` | **PASS** | **0 bytes** |

### 1.2 移动端 Flutter（`apps/mobile`，版本同步递增 `1.2.7+14` → `1.2.8+15`）

| 检查项 | 命令 | 结果 | 关键指标 |
|---|---|---|---|
| 多语言代码生成 | `flutter gen-l10n` | **PASS** | 中/英双语全量 `aiPhone*` / `segmentAiPhone` 键同步生成 |
| Flutter 静态分析 | `flutter analyze` | **PASS** | **No issues found!** |
| Item #347 移动端专项测试 | `flutter test test/beisen_ai_phone_test.dart` | **PASS** | **4/4**（见下方 360px & 离线专项指标） |
| 招聘相关 Flutter 全量套件 | `flutter test test/beisen_ai_phone_test.dart test/recruiting_calibration_test.dart test/zhiyu_embed_test.dart test/app_update_test.dart` | **PASS** | **41/41**（0 回归） |
| 移动端全量测试说明 | `flutter test` | **177 PASS / 2 既有基线项** | `test/board_test.dart` 存在 2 处未触及文件的既有 Ahem 字体 12px 溢出基线，本次 M3 未修改 `board_tab.dart`；招聘/校准台/知遇/AI 电话/更新测试 100% 全绿 |

#### 移动端 360px 窄屏与离线专项实测指标
- **360×800 逻辑视口零溢出矩阵**：
  - `textScaleFactor: 1.0` + 中文（`校准台 99+ | 知遇 | AI 电话 12` + `HR-MacBook-Pro`）：**0 `RenderFlex overflow`**
  - `textScaleFactor: 1.0` + 英文（`Calibration 99+ | Zhiyu | AI Phone 12` + `HR-MacBook-Pro`）：**0 `RenderFlex overflow`**
  - `textScaleFactor: 1.15` + 中文（含 `99+` 双徽标）：**0 `RenderFlex overflow`**
  - `textScaleFactor: 1.15` + 英文（含 `99+` 双徽标）：**0 `RenderFlex overflow`**
  - 测试中同步捕获并修复了 `BeisenAiPhoneDetailPage` 摘要卡片标题行在 330px 宽容器下 `Row+Spacer` 潜在溢出问题（改为响应式 `Wrap`）。
- **电脑离线与「知遇 24×7」绝对隔离**：
  - `RecruitingHubTab` 继续严格保留在 `ConnectedTab` 外部（`lib/ui/home.dart:169`）。
  - 电脑离线时切至 `AI 电话` 展示降级卡（含 `上次同步` 时间、`重试连接电脑` 及主按钮 `去「知遇」查看（24×7 可用）`），点击一键切换 `RecruitingSegment.zhiyu` 后 `ZhiyuEmbedView` 正常挂载渲染并亮起 24×7 绿点。
- **只读与脱敏防呆红线**：
  - 移动端全程 **0 直接拨号/执行按钮**、**0 写外呼 HTTP 请求**；详情页推栈自然隐藏底部 5 Tab 栏，吸底双按钮（`minHeight: 44px`）仅包含 `刷新回读`（命中 `POST /recruiting/beisen/phone/calls/:id/readback`）与 `去 @beisen 跟进`。
  - 跳转 `@beisen` 聊天页预填文本强制经 `maskMobilePhoneText` 掩码（实测将 `15712342171` 净化为 `157****2171`），且 **0 自动发送**（仅填入 `ChatPage` 输入框待 HR 审阅发送）。

---

## 第二层：AI 专项 Golden Eval（`npm --prefix packages/dsh-plugin-recruiting run eval`）

- **总汇总**：**98 / 98 通过**（耗时 ~3.9s，Schema 合法率 **100%**，原文溯源命中率 **100%**，越权拦截率 **100% / 100% / 100%**）
- **`@xs` 隔离清单一致性**：**58 / 58**（未新增任何 Bot 工具，三路 `tools.deny` 与运行时拦截 100% 齐备）
- **Item #342 回归**：**4 / 4**（`E-342-01` ~ `E-342-04`）
- **Item #347 新增 Golden Eval（8 / 8）**：
  - `E-347-01`：两段式 HITL 0 写入预览 → 单次拨出 → 同 `confirmToken`+同 `operationId` 幂等重放（0 重复外呼）→ 换 `operationId` 硬拒 → 同 `applyId` 活跃任务锁死拦截（`BEISEN_PHONE_ACTIVE_CALL_EXISTS`）
  - `E-347-02`：后台只读自动轮询（`GetAsyncTaskListByCursor`）+ `GetTaskHistoryV2` 缓存优先回读 + 0 重拨 + SSE `beisen_phone_update` + 跨重启去重单次 `@beisen` 推送（手机号全程脱敏）
  - `E-347-03`：裸 11 位手机号检索 400 硬拦截（`BEISEN_PHONE_BARE_PHONE_SEARCH_BLOCKED`）+ 非 `09:00–21:00`（22:15 CST）403 硬拦截（`BEISEN_PHONE_OUTSIDE_CALLING_WINDOW`）
  - `E-347-04`：Mavens `ask_user_question` 原样透传（0 自动代答）→ 人工显式回答继续发起外呼
  - `E-347-05`：确定性 `slotMismatch` 时段一致性核验（中文/斜杠/ISO 多格式命中与冲突标黄）
  - `E-347-06`：Mobile Bridge 严格白名单（开放只读台账/详情/回读，全部 4 个外呼写路由返回 `404 ROUTE_NOT_FOUND`）
  - `E-347-07`：`[BEISEN_PHONE_READBACK_NOTIFY]` 自动回读通知回合硬拦截外呼写操作 + 下一轮人类回合 0 粘性污染 + `@xs 58/58` 齐备
  - `E-347-08`：桌面端 `BeisenBrowserTab` 双视图保活契约（`visibility:hidden` 绝不使用 `display:none`、动态隐藏网页导航、保留同步/重登、`slotMismatch` 警示与 0 编造引文）

---

## 第三层：Orca 内置浏览器真实组件 E2E 与 Stage 4 视觉 QA 截图证据

使用临时本地预览服务加载**真实打包的 React 组件**（`BeisenBrowserTab` + `BeisenAiPhoneView` + `BeisenAiPhoneDrawer` + `tokens.css` + `dist/recruiting.css`），通过 `orca-cli` 内置浏览器全流程走查并验证：
- **Console Error**：**0**（`window.__qaErrors = []`）
- **Unexpected Network 4xx/5xx**：**0**（`window.__qaNetworkErrors = []`）
- **交互验证点**：
  - 详情页顶栏严格仅 2 个动作按钮（`headerBtns = 2`：`刷新回读`、`去北森看档案`）；
  - 点击 `[1]` 引文成功展开真实对话原文，无引文候选人零编造编号；
  - 抽屉输入 11 位裸手机号 `15712342171` 即时触发前端红线拦截（`bareBlocked = true`）；
  - 预检搜索展示活跃任务防重标识，选中候选人 + 面试官后自动拉取北森日历未来时段，生成 Step 2 确认卡含实时 5 分钟倒计时（`有效倒计时 04:58`）；
  - 触发 Mavens `ask_user_question` 时准确展开琥珀色人工透传抉择卡（`hasPassthrough = true`），严禁自动代答；
  - 点击「去北森看档案」无刷新切回 `北森网页` 保活层（`keepAliveVis = visible`），恢复 `回首页`/网页导航按钮并展示可关闭单行 `beisen-web-candidate-banner` 与一键复制 `applyId` 按钮；
  - 切至夜间非外呼时段（22:18 CST）自动切换琥珀锁（`非外呼时段 · 21:00–09:00 禁拨`）并禁用 `+ 发起 AI 外呼`（`newCallDisabled = true`），选中 `林致远` 准确呈现 `⚠️ 待 HR 核实（未匹配预检选项）` 警示卡。

### Stage 4 视觉 QA 截图清单（供 `bot:UI设计师-Gemini` 审阅，未入 Git 库）

截图目录（本地 Orca scratch 目录，未提交入 Git）：`~/Library/Application Support/orca/chat-scratch/3b249ce43c6bb75cb462e6f364cf82c8/qa-item-347/`

1. `01-desktop-light-ai-phone.png`（318 KB）— 浅色主题 · AI 电话主工作台（已接通自助约面 + `[1]` 溯源原文展开 + 静谧听风大空间阅读舞台）
2. `02-desktop-dark-ai-phone.png`（317 KB）— 深色主题 · `tokens.css` 暗色语义适配 + `刷新回读` 命中 `GetTaskHistoryV2` 历史缓存轻提示
3. `03-desktop-drawer-step1-preflight.png`（261 KB）— 480px 抽屉 Step 1（红线声明条 + 在档候选人检索与活跃外呼防重提示 + 面试官锁定 + 北森日历未来时段芯片）
4. `04-desktop-drawer-step2-confirm-and-passthrough.png`（295 KB）— 480px 抽屉 Step 2（中文确认卡 + 5 分钟倒计时 + Mavens `ask_user_question` 琥珀色人工抉择透传面板）
5. `05-desktop-web-keepalive-banner.png`（105 KB）— 「去北森看档案」无刷新切回 `北森网页` 保活态 + 顶部单行候选人定位提示条与一键复制 `applyId`
6. `06-desktop-states-mismatch-unknown-night.png`（288 KB）— 夜间 `21:00–09:00 禁拨` 锁定态 + 左侧含 `outcome_unknown` 锁死记录 + 右侧 `slotMismatch` 琥珀色 HR 核实警示卡

---

## Gate 3 放行前待办（当前均未执行）

1. 邀请唯一主笔 `bot:UI设计师-Gemini` 基于上述 6 张实拍截图 + Flutter 360px 实测结论完成 **Stage 4 视觉 QA**；
2. 获得主人 **Gate 3 审批** 后再执行：分支推送/合入 `main`、桌面插件挂载构建、以及 Android + iOS 同版本号 `1.2.8+15` 同步打包与 `scripts/publish-mobile-release.sh` 原子发布 `version.json`。
