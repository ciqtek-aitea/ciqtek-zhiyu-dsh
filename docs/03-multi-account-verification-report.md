# 四平台原生多账号支持（Item #161）— Stage 4 三层验证报告

- **日期**：2026-12-10
- **仓库与分支**：`ciqtek-zhiyu-dsh` (`zhupeng0812-pixel/feat-multi-account-dsh`)
- **关联仓库（M1）**：`recruiting-skills` (`feat-multi-account-state-root`, commit `63de94d56b36b193875f276d550be8ea60b0b0be`)
- **上游 Electron 基准**：`deepseek-harness` (`da0d9842537f4ce472691d53ad9467eaa5a0b0a8`)
- **运行环境**：macOS arm64 / Node `v24.14.1`

---

## 1. 验证总览（结论：PASS）

| 验证维度 | 执行命令 / 环境 | 结果 | 关键指标 |
| :--- | :--- | :--- | :--- |
| **第一层：工程构建与静态检查** | `npm run build` & `npm run lint`（`--max-warnings 0`） | **PASS** | `dist/client.js` 629.1 kB + `dist/recruiting.css` 104.0 kB；0 error / 0 warning |
| **第一层：插件全量单元测试** | `npx vitest run` | **PASS** | **42/42 文件、272/272 用例全绿**（含新增 `multi-account.test.ts` 与 `browser-tabs-keepalive.test.ts` 多槽位 DOM 互动测试） |
| **第一层：安全与密钥审计** | `bash scripts/security-audit.sh` | **PASS** | **0 findings**（9/9 项审计全过，无密钥、无越界路径、无反向 Cookie 写入） |
| **第二层：离线 Golden Eval** | `node eval/run-eval.mjs` | **PASS** | **27/27 PASS**（Core 9/9 + Beisen 10/10 + MultiAccount `E-MA-01`~`E-MA-08` 8/8；Schema 100% / 原文溯源 100% / 越权拦截 100%） |
| **第三层 A：跨仓 M1 + M3 真实 CLI 联调** | 临时 `/tmp` `HOME` 沙箱 + 真实 `NodeCliRunner` 驱动 M1 四平台 CLI | **PASS** | 4 平台（`liepin`/`boss`/`zhilian`/`51job`）双向 `platform-stop.json` 隔离 100% 生效，`default` 零注入且沿用原路径 |
| **第三层 B：上游 Electron 桌面补丁实测** | 独立临时 detached worktree (`da0d9842`) + Vitest `v4.1.11` | **PASS** | `apps/desktop/tests/browser-guests.spec.ts` **7/7 PASS**，补丁正反 `git apply --check` 零冲突 |
| **第三层 C：真实 Chrome E2E 与双主题走查** | Headless Chrome + CDP（`1440×900`）+ 真实 `dist/recruiting.css` | **PASS** | **0 console error / 0 page exception**，浅色/深色双主题高对比度、0 溢出，全交互链路通过 |

---

## 2. 第一层与第二层：工程质量、全量单测与 27/27 Golden Eval

### 2.1 工程构建与安全底线
- TypeScript 编译与前端 Tailwind v4 打包零错误（`npm run build` 产出 `dist/client.js` 与 `dist/recruiting.css`）。
- ESLint `--max-warnings 0` 严格零警告（验证期间清理了 `src/host/guard-policy.ts` 1 处未使用的 `makeChannelSlotKey` 导入）。
- `scripts/security-audit.sh` 9 项扫描 0 findings。
- `@commission` / `@xs` 提成隔离同步：`ALL_RECRUITING_TOOL_NAMES` 已升级为 **40/40**（新增只读工具 `recruit_channel_accounts`），并全量同步至 `presets/bots-team.json` 与 `E-BS-09` / `E-MA-08`。

### 2.2 离线 Golden Eval（27/27 PASS）
新增 `packages/dsh-plugin-recruiting/eval/multi-account-eval-suite.ts` 覆盖 Tech Spec 第 4 节全部 8 条多账号黄金评测：
- `E-MA-01`（PASS）：空 `channelAccounts` 自动合成 4 平台 `default` 槽位，沿用旧分区/旧工作区/旧会话路径，且不注入 `RECRUITING_STATE_ROOT`。
- `E-MA-02`（PASS）：多分区正则、动态域名解析、`browserClearPartition` 守卫与只读补丁 100% 校验通过，硬拒 `default`/`beisen`/`zhiyu`/`commission`。
- `E-MA-03`（PASS）：BOSS 双账号并发 `maxConcurrent=2`（零 `CHANNEL_CONFLICT_ACTIVE_TASK`），主号 `ai_running` 精准锁态下副号 100% 保持 `human_gui` 可交互。
- `E-MA-04`（PASS）：`boss:default` 进入 `intervention_required` 时，`boss:slot-2` 保持 `human_gui` 并正常执行工具，`platform-stop.json` 路径严格隔离。
- `E-MA-05`（PASS）：副号同号并发拦截 `CHANNEL_CONFLICT_ACTIVE_TASK`、发岗硬拦截 `BOT_JOB_WRITE_DISABLED`、Bot 自解风控硬拦截 `FORBIDDEN_BOT_CLEAR_HOLD`。
- `E-MA-06`（PASS）：显式实名/备注名匹配、`job_owner` 自动归属、`candidate_owner` 自动原号回聊及无归属写操作 0 网络硬拒 `ACCOUNT_DISAMBIGUATION_REQUIRED`。
- `E-MA-07`（PASS）：4 平台主号零注入 `RECRUITING_STATE_ROOT`，4 平台副号均精确透传独立 `stateRoot` 与独立 `workspaceDir`。
- `E-MA-08`（PASS）：`ALL_RECRUITING_TOOL_NAMES` 40/40 同步注册并全量写入 `@commission`/`@xs` `tools.deny`。

---

## 3. 第三层 A：跨仓 M1 + M3 真实 CLI 隔离实测

在零外网、隔离临时 `HOME`（`/tmp/.../dsh-m1-m3-real-cli-*`，测后立即删除，未触碰 `~/.local/state` 与 `~/.dsh`）下，使用编译后的真实 `ConfigStore` + `NodeCliRunner` 直接调用 M1 分支 `recruiting-skills/feat-multi-account-state-root`（commit `63de94d5`）的 4 平台真实 CLI 可执行文件执行 `doctor` 与双向 `platform-stop.json` 隔离实测：

| 平台 | `default` 零注入与原路径兼容 | 仅 `slot-2` 写 `platform-stop.json` | 仅 `default` 写 `platform-stop.json` | 结果 |
| :--- | :--- | :--- | :--- | :--- |
| `liepin` | `stateRoot=undefined`，`sessionPath` 沿用 `.local/share/recruiting-skills/sessions/liepin.json`，`platformStop` 指向 `.local/state/liepin-operations/platform-stop.json` | `slot-2` 检出停机，`default` 无感健康 | `default` 检出停机，`slot-2` 无感健康 | **PASS** |
| `boss` | `stateRoot=undefined`，`session` 与 `platformStop` 均沿用 `.local/state/boss-operations/` | `slot-2` 检出停机，`default` 无感健康 | `default` 检出停机，`slot-2` 无感健康 | **PASS** |
| `zhilian` | `stateRoot=undefined`，`session` 与 `platformStop` 均沿用 `.local/state/zhilian-operations/` | `slot-2` 检出停机，`default` 无感健康 | `default` 检出停机，`slot-2` 无感健康 | **PASS** |
| `51job` | `stateRoot=undefined`，`platformStop` 沿用 `.local/state/51job-operations/platform-stop.json` | `slot-2` 检出停机，`default` 无感健康 | `default` 检出停机，`slot-2` 无感健康 | **PASS** |

- 副号 `slot-2` 的 `workspace.path` 均精准落在 `<hrWorkspace>/accounts/<platform>/slot-2`，`platformStop.file` 均精准落在 `<HOME>/.local/state/<platform>-operations/slots/slot-2/platform-stop.json`，彻底消除同平台跨号连坐。

---

## 4. 第三层 B：上游 Electron `browser-guests.spec.ts` 实测

在不改动本地 `upstream/deepseek-harness` 主工作树的前提下，从其锁定 HEAD (`da0d9842537f4ce472691d53ad9467eaa5a0b0a8`) 创建临时 detached worktree，套用 `patches/dsh-desktop-recruiting-bridge.patch`，补齐多账号分区/动态域名解析/`browserClearPartition` 单测并折叠回补丁：

- **Vitest 执行结果**（`vitest v4.1.11`, Node `v24.14.1`）：**1/1 文件、7/7 用例全部通过（124ms）**
  - 白名单固定持久化分区（含四平台基础分区、四平台多账号副号分区与 `beisen`，拒绝 `beisen-slot-2` / `zhiyu-slot-2` / 大小写 / 路径穿越）
  - `cleanRecruitUserAgent` 剥离 `Electron/`、`DingTalk` 标识且不污染普通分区
  - 单向只读 Cookie 快照（含 `HttpOnly` 与 CHIPS `partitionKey`）与跨平台域拦截
  - `resolveRecruitSnapshotDomain` 动态映射 4 平台基础/副号分区与 `beisen`，绝不放行 `zhiyu` 与 `commission`
  - `browserClearPartition`：空闲副号分区调用 `session.clearStorageData()` 成功清理；存在活跃 guest lease 硬拒（`active guest lease`）；硬拒 `default` / `beisen` / `zhiyu` / `commission` / 非法分区（`not removable`）
  - Bridge、IPC 与源码零反向 Cookie 写入（`clearPartition` 已纳入 Preload Bridge 校验）
  - `persist:dsh-commission` 独立隔离与下载白名单零回退
- **补丁适用性验证**：针对干净上游 HEAD `da0d9842` 执行 `git apply --check`（正向）与 `git apply --reverse --check`（反向）均零冲突通过，临时 worktree 已彻底删除。

---

## 5. 第三层 C：真实浏览器渲染 E2E 与浅色/深色双主题走查

使用 Headless Google Chrome（`1440×900`）+ CDP 渲染真实 React 19 组件与编译后的 `dist/recruiting.css`，全程监听 `Runtime.consoleAPICalled` 与 `Runtime.exceptionThrown`：

### 5.1 实测结果摘要
- **Console / Runtime 异常**：`consoleErrors: []`（0 条），`pageExceptions: []`（0 条）。
- **浅色 / 深色双主题高对比度与零溢出**：
  - 深色主题（`data-er-theme="dark"`）：切号条高 **34px**，背景 `rgb(23, 27, 36)`，主文字 `#eef0f5`，`hasOverflow: false`。
  - 浅色主题（`data-er-theme="light"`）：背景 `rgb(255, 255, 255)`，主文字 `#14161b`，`hasOverflow: false`。
- **`ChannelBrowserTab`**：
  - 单账号（猎聘）极简展示 `[● 朱鹏] [+ 添加账号]`（自动展示实名，未自定义别名时不显示呆板占位符）。
  - 多账号（BOSS）展示 `[● 陈锦 默认] [● 陈帆] [+ 添加账号]`；实测新建「深圳副号」、重命名 `slot-2` 为「陈帆-华南」、`boss:default` 进入 `ai_running` 锁定后 `boss:slot-2` 保持解锁且可交互、移除 `slot-2` 弹出二次确认框并依次触发 `deleteChannelAccount('boss', 'slot-2')` 与 `browserBridge.clearPartition('persist:dsh-recruit-boss-slot-2')`。
- **`CalibrationDiffDrawer`（方案 A 独立 JD）**：
  - 老单账号猎聘岗位无损展示「高级硬件工程师 v1 猎」，不出现多余账号后缀。
  - BOSS 平台两账号同名「销售经理」独立拆为 2 行（`BOSS·陈锦` 与 `BOSS·陈帆`），二级账号筛选条精确显示 `全部 BOSS 2 | 陈锦 1 | 陈帆 1`，点击「陈帆」精准过滤为 1 行。
- **`RecruitingReviewTab` / `ReviewWorkbench`**：
  - 候选人卡片与详情均清晰显示 `BOSS · 陈帆` / `BOSS · 陈锦` 来源徽标；选中 BOSS 后显示 `账号：全部 | 陈锦 | 陈帆` 筛选条。
  - 实测完整「推知遇」弹窗流程（检索并勾选 OneID 面试官张伟 → 确认推送），实际提交 payload 为 `account: "BOSS直聘 · 陈帆"`，不再出现硬编码 `liepin-account`。
- **`bots-panel-bridge`**：
  - 左下角严格维持 4 格平台入口（`liepin` / `boss` / `zhilian` / `51job`），聚合状态灯严格按 `running > paused_risk > online > offline` 判定（实测 4 态分别精确命中），多账号悬浮提示展示 `1/2 在线 · 陈锦(AI执行中)、陈帆(待验证)`。

### 5.2 本次实测中发现并已当场修复的缺陷
- **P1（已修复并复验）**：`RecruitingReviewTab.tsx` 推送知遇批次时，原先 `accountName?.trim()` 优先级高于候选人自带的 `accountLabel`/`accountId`；若父级传入了顶层默认 `accountName`（如主号实名「朱鹏」），会导致推送副号候选人（如 `BOSS · 陈帆`）时被顶层 `accountName` 覆盖。已调整为候选人专属 `平台 · 账号` 优先、顶层 `accountName` 兜底，并在 Chrome E2E 中传入 `accountName="朱鹏"` 复验确认提交仍精准为 `"BOSS直聘 · 陈帆"`。
- **安全加固（已修复并复验）**：`src/shared/channels.ts` 的 `isRemovableSlotPartition` 补充对保留槽位名（`default`/`all`/`auto`/`common`/`slots`/`beisen`/`zhiyu`/`commission`）的后缀校验，进一步收紧清理边界。

---

## 6. 已知局限与待真机扫码项（Gate 3 后现场核验）

1. **待 M1 合流至内置 vendor CLI**：当前工作树 `vendor/` 内置 CLI 尚未更新至 M1（`recruiting-skills` commit `63de94d5`）；本次已通过跨仓临时沙箱直接驱动 M1 新版 CLI 完成 4 平台联调，待 Gate 3 按序合流并同步 vendor CLI 后再重新执行一次打包前验收。
2. **真机双账号扫码实测（无法在无外网沙箱替代）**：需在重新编译 unsigned macOS arm64 `DeepSeek Harness.app` 并启动后，由 HR 现场在 BOSS/猎聘实际扫描两个不同真号二维码，目视确认：① 双号同时在线互不踢号；② 同真号误扫两槽位触发 `409 DUPLICATE_PLATFORM_ACCOUNT` 横幅拦截；③ 单号跑 AI 期间副号网页自由滑动/打字无遮罩；④ 掉线单号提示「不影响同平台其他账号运行」。
3. **已有本地 upstream 目录套用补丁提示**：若开发机本地 `upstream/deepseek-harness` 曾留存未跟踪文件 `apps/desktop/tests/browser-guests.spec.ts`，因本次补丁已将该单测纳入版本跟踪，套用新补丁前需先 `git checkout -- . && rm -f apps/desktop/tests/browser-guests.spec.ts` 恢复干净工作树，再执行 `bash scripts/apply-dsh-patch.sh`。
