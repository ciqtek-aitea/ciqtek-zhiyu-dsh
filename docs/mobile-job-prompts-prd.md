# PRD：知遇 DSH 手机端「校准台岗位筛选条件查看、修改与定稿」（Item #810）

- **关联任务**：Item #810（补齐手机端校准台岗位筛选条件查看、修改与定稿能力）
- **仓库与分支**：`ciqtek-zhiyu-dsh` / `zhupeng0812-pixel/mobile-job-prompts`
- **文档版本**：v1.0（Stage 1 PRD · 待 Gate 1 审批）
- **UI Flag**：**有 UI（单设计师快跑：`UI设计师-Gemini`）** — Gate 1 通过后直接交 `UI设计师-Gemini` 产出 390px 基准视口（兼容 360px~430px）、亮/暗双主题的可交互高保真原型，经主人确认后再进入 Stage 2 技术方案与双端编码。
- **双端联动发布前提**：
  1. **桌面端**：仅通过纯 `dist/` 插件热更（`packages/dsh-plugin-recruiting`）在 `RecruitingMobileBridge` 开放白名单岗位标准接口并广播能力位 `health.features += ['job_prompts']`；**严格零改动 `bin/`（含 `bin/desktop-startup.mjs`）、`services/relay-gateway/`、`vendor/recruiting-skills/`**。
  2. **手机端**：Flutter `apps/mobile`（当前 `pubspec.yaml` 版本 `1.2.11+18`，发版按主仓双端同版本号规范同步构建 Android / iOS），**向下兼容旧版未热更桌面插件**（依据 `health.features` 能力位友好提示，不崩溃、不阻断原有简历审阅与 24×7 知遇工作台）。

---

## 1. 背景与目标

### 1.1 现状痛点
- 手机端「校准台」（`RecruitingBatchesView` + `CandidateResumePage`）已打通批次查看、完整结构化在线简历与无外泄原件预览、候选人「认同 / 不合适 / 捞回」纠偏写回、推知遇与业务反馈回读；
- 但岗位筛选条件（`JobPromptRecord`）的查看、编辑、AI 纠偏 Diff 优化、版本回滚与定稿移交 `@zp` 仍**仅存在于桌面端**（`CalibrationDiffDrawer.tsx` / `JobPromptsModal.tsx`）。这导致两个高频断点：
  1. **纠偏闭环断点**：HR 在外出或通勤途中于手机端审阅并标完一批「不合适 / 捞回」样本，却无法顺手让 AI 优化岗位筛选条件并定稿，必须等回到电脑前才能收口；
  2. **Item #803 门禁应急断点**：Item #803 落地「校准台单一真相门禁（`calibration-truth-gate.ts`）」后，岗位缺标准（`JOB_PROMPT_REQUIRED_BEFORE_SOURCING`）或标准残缺（`JOB_PROMPT_INCOMPLETE_BLOCKED`，少于 200 有效字或缺少核心要求/排除红线）会暂停主动寻源与打招呼；HR 在手机端收到 `@zp` 提醒时，缺少直接打开校准台查看缺项、补齐并定稿放行的原生界面。

### 1.2 首版目标（实用闭环版）
在保持手机端克制减法与既有 `theme.dart` 视觉一致性的前提下，为 HR 补齐手机端岗位筛选条件的完整高频闭环：
1. **随时看清楚**：按开放平台与多账号作用域准确查看每个岗位的筛选标准正文、各平台检索词、校准状态、版本号、在招状态与 Item #803 完整度诊断；
2. **随手改得稳**：支持手动微调正文与检索词、保存草稿、防未保存误退丢失、防短文本误覆盖完整标准、防双端并发静默覆盖；
3. **纠偏一键优**：基于本岗位严格作用域内的纠偏样本（HR 校准 + 知遇业务驳回）触发 AI 生成修订建议与 Diff 对比，经 HITL 人工确认后才落盘；
4. **回滚有兜底**：支持查看历史版本快照、预览正文并经二次确认无损回滚；
5. **定稿即开跑**：一键定稿前执行 Item #803 完整度核查，定稿后可一键跳转 Tab 0 `@zp` 预填寻聘口令（不自动发送），无缝接续常态寻聘。

---

## 2. 用户旅程与核心交互流程

### 2.1 端到端流程图

```mermaid
flowchart TD
  ENTRY["校准台名单页 (RecruitingBatchesView)<br/>点击「岗位筛选条件」入口（支持带入当前已选岗位/账号）"] --> CAP{"检测桌面端能力位<br/>health.features 含 job_prompts?"}
  CAP -- 否 / 404 / 501 --> UPGRADE["友好降级卡：电脑端插件需升级<br/>（不影响看简历与 24×7 知遇）"]
  CAP -- 电脑离线 --> OFFLINE["只读离线快照态（若有同设备同会话缓存）<br/>所有写按钮置灰防脏写"]
  CAP -- 是且在线 --> LIST["屏 A：岗位筛选条件列表<br/>搜索 · 状态/开放平台/多账号筛选<br/>展示：校准态 · 版本号 · 在招态 · 完整度提醒 · 纠偏样本数"]

  LIST --> DETAIL["屏 B：岗位筛选条件详情 / 编辑页<br/>完整度自检条 · 正文编辑 · 开放平台检索词 · 排除公司 · 自动推知遇只读徽章"]

  DETAIL -->|手动修改| DIRTY{"未保存修改离开?"}
  DIRTY -- 返回/切岗 --> LEAVE["防丢弹窗：继续编辑 / 先存草稿 / 放弃修改"]
  DETAIL -->|点击「存草稿」| SAVE_CHECK{"Item #803 防短覆盖<br/>+ 乐观版本校验"}
  SAVE_CHECK -- 命中短覆盖拦截 --> SHRINK_CONFIRM["提示原文完整度保护<br/>引导补齐或显式二次确认精简"]
  SAVE_CHECK -- 409 版本冲突 --> CONFLICT["冲突弹窗：加载电脑最新版 / 强制覆盖生成新版"]
  SAVE_CHECK -- 通过 --> SAVED["落盘成功，版本号 vN+1，刷新列表"]

  DETAIL -->|点击「AI 纠偏优化」| DIFF_SHEET["弹层 C：AI 纠偏优化与 Diff 预览<br/>展示本岗位作用域纠偏样本 + 可选补充说明<br/>调用 calibrate（仅预览，绝不写盘）"]
  DIFF_SHEET --> HITL{"HR 人工审阅修订要点 + 逐行 Diff<br/>（可切换微调终稿正文 & 勾选建议检索词）"}
  HITL -->|放弃| DETAIL
  HITL -->|采纳存草稿| SAVE_CHECK
  HITL -->|采纳并定稿| FINAL_GATE

  DETAIL -->|点击「版本历史」| HIST_SHEET["弹层 D：版本历史（最近 15 版）<br/>点击版本预览完整正文与检索词"]
  HIST_SHEET -->|点击「回滚至此版」| ROLLBACK_CONFIRM["二次确认弹窗：无损生成新版本 vN+1"]
  ROLLBACK_CONFIRM --> SAVED

  DETAIL -->|点击「一键定稿」| FINAL_GATE{"Item #803 定稿完整度门禁<br/>有效字>=200 + 核心要求 + 排除红线"}
  FINAL_GATE -- 不达标 --> INCOMPLETE_TIP["阻断并逐条高亮缺项清单<br/>定位回正文/排除项补齐"]
  FINAL_GATE -- 达标 --> FINALIZED["落盘 calibrationStatus=calibrated<br/>保留既有 autoPushConfig"]
  FINALIZED -->|点击「去 @zp 按新标准寻聘」| HANDOFF["跳转 Tab 0 @zp 聊天框<br/>预填寻聘口令（绝不自动发送）"]
```

### 2.2 六条核心场景动线

1. **场景 1：在校准台快速巡检各岗位标准健康度**
   - HR 打开底部「校准台」Tab，在筛选区醒目轻入口点击「岗位条件」（若当前在招岗存在缺标准或残缺，入口带轻琥珀提醒点；若名单页已筛中单一岗位，支持快捷直达该岗位）。
   - 进入列表页，优先排布在招岗与需关注岗；每张卡片清晰呈现：岗位名称、多账号归属标（单账号收敛岗位不堆叠冗余账号标）、在招态（`在招` / `已下架` / `未知`）、校准态（`未建标` / `草稿` / `校准中` / `已定稿`）、版本号 `vN`、Item #803 完整度状态（完整 / 缺标准 / 残缺原因摘要 / 重名冲突提醒）以及待反哺的纠偏样本数。
2. **场景 2：查看与手动修改岗位筛选标准及各平台检索词**
   - 进入岗位详情页，顶部展示完整度自检条（实时统计有效字数 `N / 200`、核心要求标识、排除红线标识）与只读「自动推知遇已开启 · X位面试官」徽章（若已配置）。
   - HR 可直接编辑通用主筛选标准正文（上限 `20,000` 字）、折叠展开编辑**当前设备开放平台**的补充检索词（顿号/逗号/换行分隔，最多 30 词/平台；若智联处于开放列表，实时按 `inspectZhilianKeywords` 提示多词/泛词并提供一键拆分为单短词），以及可选展开编辑通用「硬排除公司」（最多 50 项）。
   - 存在未保存修改时点击返回或切换目标，强制弹出防丢确认（继续编辑 / 保存草稿 / 放弃修改）。
3. **场景 3：基于本岗位纠偏记录一键 AI 优化（HITL Diff）**
   - 点击底部「AI 纠偏优化」进入优化面板，先诚实展示当前岗位作用域内命中的待反哺样本（区分「HR 校准：误报 / 漏报 / 认同」与「知遇业务驳回」，标注真实总数与送审前 20 条上限），并允许输入可选一句话补充说明（`extraHint`，最多 1,000 字）。
   - 点击生成后调用 `calibrate`（仅返回预览，绝不写盘）。返回后展示模型名、修订要点摘要（`changeSummary`）、`+增 / -删` 行数、移动端可读的逐行 Diff（支持切换「微调终稿正文」）及可选合并的建议检索词（已过滤禁用平台）。
   - HR 人工核对后三选一：**采纳并保存草稿**、**采纳并一键定稿**（需过完整度门禁）、或**放弃本次建议**。
4. **场景 4：查阅版本历史并安全回滚**
   - 点击顶栏「历史 vN」打开版本历史抽屉，倒序展示最多 15 条历史快照（版本号、修订摘要、基于纠偏数、保存时间）。
   - 点击任一版本展开查看完整正文与当时的各开放平台检索词；点击「回滚至此版」经二次确认弹窗后，调用回滚接口无损恢复为新版本 `v(N+1)`（原当前版本仍保留在历史中，可随时再回退）。
5. **场景 5：一键定稿并移交 `@zp` 开启/继续寻聘**
   - 点击「一键定稿」，前后端联合执行 Item #803 完整度核查；若缺字数、缺核心要求或缺排除项，明确逐条展示原因并定位回编辑区，阻断残缺定稿。
   - 达标定稿后将状态更新为 `calibrated`（完整保留桌面端已有 `autoPushConfig`），弹出轻成功回执并提供 **「去 `@zp` 按新标准寻聘」** 按钮：点击后复用 `pendingChatNavigationProvider` 切回 Tab 0 `@zp` 聊天框并预填标准寻聘口令，**绝不自动发送**，交由 HR 核对后手动发送。
6. **场景 6：旧版桌面端 / 离线 / 并发冲突兜底**
   - 桌面端未热更时友好引导升级；电脑离线时可查看同设备同会话只读快照且禁用所有写入；若电脑端或 `@zp` 在手机编辑期间更新了同一岗位，提交时触发 `409` 冲突提示，杜绝静默覆盖。

---

## 3. 功能范围表与桌面端能力边界对比

### 3.1 功能范围表（P0 / P1 / Out-of-Scope）

| 优先级 | 模块 | 具体能力 | 备注 / 约束 |
| :--- | :--- | :--- | :--- |
| **P0** | 能力协商与降级 | `health.features` 校验 `'job_prompts'`；旧版桌面插件降级卡片；离线只读快照与写禁用 | 零崩溃，不影响已有看简历与 24×7 知遇 |
| **P0** | 岗位筛选条件列表 | 查看各岗位筛选状态（`未建标/草稿/校准中/已定稿`）、版本号 `vN`、在招态、Item #803 完整度/缺标准/残缺/重名冲突提醒、待反哺纠偏数；搜索 + 状态/开放平台/多账号筛选 | 遵循 Item #611 单账号主画像收敛与多账号 Plan A 独立行 |
| **P0** | 查看、手动修改与存草稿 | 查看/编辑主筛选标准正文（<= 20,000 字）、开放平台检索词（<= 30 词/平台，智联单短词校验与一键拆分）、通用排除公司（<= 50 项）；只读展示自动推知遇开启徽章；未保存离开防丢提示 | 100% 对齐 Item #803 完整度检查与防短覆盖长门禁；保存不破坏已有 `autoPushConfig` |
| **P0** | 一键定稿与移交 `@zp` | 定稿前完整度强门禁（>= 200 有效字 + 核心要求 + 排除红线）；定稿落盘 `calibrationStatus = 'calibrated'`；定稿后可选一键跳转 Tab 0 `@zp` 预填寻聘口令（不自动发送） | 若已定稿岗位被手动切回非定稿，提示将自动暂停自动推知遇 |
| **P0** | 一键 AI 纠偏优化（HITL Diff） | 基于严格作用域 `(platform, accountId, realJobId)` 收集本岗位纠偏样本 + 可选 `extraHint`，调用 `calibrate` 预览修订摘要 + 前后 Diff + 建议检索词；HR 选采纳草稿 / 采纳并定稿 / 放弃 | 绝不静默落盘；无样本/超时/失败均保留草稿友好降级 |
| **P0** | 版本历史与安全回滚 | 查看最近最多 15 版历史快照、展开预览历史正文与检索词、二次确认一键无损回滚生成 `v(N+1)` | 保留审计与完整回溯链 |
| **P0** | 并发乐观锁与租户/平台隔离 | `expectedVersion` 乐观并发保护（409 冲突引导）；按 `disabledPlatforms` 隐藏禁用平台及对应检索词；外部租户中性化；亮/暗双主题 + 中/英双语 + 360px 触控与键盘避让 | 审计日志严格零 PII |
| **P1** | 体验增强（首版后置） | 版本历史任意两版 Diff 对比、语音转文字快速补充纠偏说明、离线本地草稿草纸暂存、岗位详情页内直接联动查看该岗位下候选人名单 | 不阻塞首版发版 |
| **Out-of-Scope** | 明确不做（首版做减法） | 删除岗位标准（`DELETE`）、过往标准库复用（`bind-from-history`）、从零 AI 空白生成 JD（`generate`）、手动「同步在招岗」按钮（`sync-jobs`）、修改自动推知遇配置（选面试官/开关/推荐目标岗） | 复杂低频配置统一留桌面端，手机端桥接白名单亦不开放删除/同步/空白生成路由 |
| **Out-of-Scope** | 架构零触碰红线 | **不改 `services/relay-gateway/`、`bin/desktop-startup.mjs`、`vendor/recruiting-skills/`** | `relay-gateway` 已透明透传 `/__dsh_bots/recruiting/*` 全部 HTTP 方法至 `RecruitingMobileBridge` |

### 3.2 手机端 vs 桌面端能力边界对比

| 能力项 | 桌面端校准台（`CalibrationDiffDrawer`） | 手机端首版（Item #810） | 差异原因与边界约定 |
| :--- | :--- | :--- | :--- |
| 查看岗位列表、状态、版本、完整度 | 支持（含在招 / 过往标准库双分区） | **支持**（聚焦在招与已建标岗位，突出完整度与缺项提醒） | 手机端不展示「过往标准库复用」分区，降低信息密度 |
| 编辑主筛选标准 & 检索词 & 排除公司 | 支持 | **支持**（仅显示开放平台检索词，支持智联单短词一键拆分） | 与桌面端共用同一份 `job-prompts.json` 与校验规则 |
| 一键 AI 纠偏优化（`calibrate`）+ Diff | 支持（左右/单列 Diff + 微调终稿） | **支持**（移动端单列逐行 Diff + 修订摘要 + 微调终稿 + HITL 三选一） | 同样 100% 预览不落盘，严格作用域防串岗 |
| 版本历史查看与无损回滚 | 支持（最多 15 版） | **支持**（预览正文 + 二次确认回滚） | 1:1 能力对齐 |
| 一键定稿 & 移交 `@zp` | 支持（弹窗可顺便配自动推知遇，切换聊天框预填） | **支持**（直接定稿并保留原自动推知遇配置；一键跳 Tab 0 `@zp` 预填不自动发） | 自动推知遇复杂配置留电脑端，手机端仅只读徽章展示 |
| 修改自动推知遇配置 | 支持（绑定面试官、目标岗、水位线） | **不做**（仅只读展示已开启徽章，提示去电脑端修改） | 防手机误配批量自动推知遇 |
| 同步在招岗 / 历史库复用 / 从零生成 / 删除 | 支持 | **不做**（手机端桥接白名单物理不暴露对应写路由） | 手机做减法，降低误删与重交互风险 |

---

## 4. 核心业务规则与防回归契约

### 4.1 对齐 Item #803 校准台单一真相与完整度门禁（`calibration-truth-gate.ts`）
手机端前后端必须 100% 复用 `packages/dsh-plugin-recruiting/src/host/services/calibration-truth-gate.ts` 规则，禁止另起一套宽松口径：
1. **完整度基线（`assessJobPromptQuality`）**：同时满足以下 3 项才判定 `isComplete = true`：
   - 有效字数（去除所有空白字符 `countEffectivePromptChars`） **`>= 200` 字**（`MIN_COMPLETE_JOB_PROMPT_CHARS = 200`）；
   - 命中核心岗位要求标识（`hasCoreRequirements`）；
   - 命中明确排除项或硬红线（`hasExclusionCriteria`：正文含排除/红线表达，**或** `excludedCompanies` 含至少 1 条长度 `>= 2` 的有效排除公司）。
2. **四态校准标签 + 完整度异常叠加**：
   - 基础校准态：`未建标`（`!hasPrompt` 或正文为空）、`草稿`（`draft`）、`校准中`（`calibrating`）、`已定稿`（`calibrated`）；
   - 当正文为空时标记「缺标准（主动寻源已暂停）」；当非空但 `!isComplete` 时（包括历史被误标为 `calibrated` 的短文本）显式标记「残缺」并展示 `missingReasons`；当 `inspectDuplicateJobPrompts` 检出同作用域内容冲突的重名完整画像（`hasBlockingConflict = true`）时展示冲突警示，引导至电脑端合并清理。
3. **防短文本误覆盖长完整版（`checkShortOverwriteOfCompletePrompt`）**：
   - 当已有盘面标准有效字数 `>= 200` 字时，若本次提交正文有效字数 `< 200` 字，**或**不足原有效字数的 `35%`（`SHORT_OVERWRITE_MAX_RATIO = 0.35`）且丢失核心要求或排除项，服务端必须拦截并返回 **`JOB_PROMPT_SHORT_OVERWRITE_BLOCKED`**（结构化 409/422）；
   - 手机端收到该错误后向 HR 清晰说明原版字数与新稿字数差异，主操作引导「继续补充」，次操作仅在 HR 显式二次确认「确认精简重写」后才携带 `confirmShrink: true` 重新提交。
4. **定稿强制完整度门禁（`CALIBRATED_PROMPT_INCOMPLETE`）**：
   - 手机端提交 `calibrationStatus: 'calibrated'` 时，桥接层必须以 `enforceCalibratedCompleteness: true` 调用 `jobPromptStore.upsert`；不达标则服务端强制拦截并返回 **`CALIBRATED_PROMPT_INCOMPLETE`** 与 `missingReasons`，禁止任何绕过前端校验的残缺定稿落盘。

### 4.2 对齐 Item #573 多账号/多平台作用域隔离与防跨岗污染（`calibration-scope.ts`）
1. **规范 `jobKey` 与 Plan A 多账号独立口径**：
   - 当某平台配置了 `>= 2` 个账号槽位或存在非 `default` 账号（`isMultiAccountPlatform`），每个 `(platform, accountId, normTitle)` 独立成行（`platform@accountId:<jobId>` 或 `platform@accountId:title:<slug>-<8hex>`），同名岗位在不同账号间**绝不合并、绝不串改**；
   - 同 `(platform, accountId, normTitle)` 下若存在 `>= 2` 个非下架的独立真实 `jobId`（如社招与校招双轨），同样独立成行并展示真实 `jobId` 短后缀消歧，保存与校准请求提交前再次校验入口真实 `jobId` 与目标 `jobKey` 一致。
2. **前后端统一 Fail-Closed 校验**：
   - AI 纠偏优化前后端均执行 `resolveTargetCalibrationScope`、`validateCalibrationSampleAgainstScope` 与 `checkAccountlessSinglePlatformAmbiguity`；任何 `(jobKey, jobTitle, platform, accountId, comparableRealJobId)` 不匹配或跨账号混样本情况均直接拒绝（`400 FEEDBACK_JOB_MISMATCH`）。
3. **异步竞态快照防护（`CalibrationTargetSnapshot`）**：
   - 发起保存、AI 优化或回滚请求时捕获当前目标快照 `(targetJobKey, normalizedTitle, effectivePlatform, effectiveAccountId, baseVersion)` 及请求代际号；若在请求飞行中用户切换岗位、切换电脑或关闭页面，丢弃过期回包，绝不串写新页面。

### 4.3 对齐 Item #611 单账号主画像无损收敛（`job-prompt-store.ts` & `calibration-utils.ts`）
- 在单账号平台（仅 `default` 槽位且非双轨多真实 ID）下，跨平台同名在招岗位统一聚合为单一共享主画像（`all:title:<slug>-<8hex>`），列表行合并展示该岗位所关联的开放平台在招状态；
- 手机端对该收敛岗位保存时，`jobPromptStore.upsert` 自动无损收敛旧单平台记录、归档历史快照（`ensureLegacyArchivedSnapshots`）、继承各平台检索词与最高版本号，已下架旧岗位不会错误拆裂当前在招主画像。

### 4.4 禁用平台过滤与智联单短词校验（`disabledPlatforms` & `zhilian-keywords.ts`）
1. **严格遵循设备 `disabledPlatforms`（含 Group B 场景）**：
   - 桌面桥接层在 `GET /recruiting-mobile/health` 与岗位列表接口中统一透出 `disabledPlatforms` 与 `enabledPlatforms`（读取 `configStore.getDisabledPlatformsSync()` / `getEnabledPlatformsSync()`）；
   - 服务端列表与归档先过滤禁用平台；手机端在岗位列表平台筛选栏、详情/编辑页「各平台检索词」区域、AI 优化建议检索词勾选区、历史版本检索词预览区**严格仅渲染 `enabledPlatforms`**（例如设备禁用 `liepin` 与 `51job` 时，手机端界面完全隐藏猎聘与前程无忧，且文案使用「各平台」而非硬编码「四平台」）。
2. **智联单短词规则（仅 `zhilian` 开放时生效）**：
   - 复用 `zhilian-keywords.ts` 口径：智联搜索仅接受单个独立经验/技术短词；当用户输入含空格/斜杠多词（保留 `C/C++`、`UI/UX`、`AC/DC`、`I/O`、`TCP/IP` 等合法复合词）或学历/届别/城市/泛词噪音（如 `硕士`、`27届`、`985`、`工程师`）时，给出克制琥珀提示并提供「一键拆分为 N 个单短词」按钮；BOSS/其他平台允许多词短语，不误拆。

### 4.5 外部租户中性化与数据保密红线（`tenant.ts`）
1. **租户能力与品牌透出**：桥接层 `health` 同步透出 `isExternalTenant`、`tenantBrandName`（外部默认 `知遇 AI 招聘`）、`enableBeisen`；
2. **文案中性化**：手机端岗位标准全链路所有中文/英文 UI 文案、空态提示、错误引导及定稿后预填给 `@zp` 的寻聘口令，**严禁出现内部公司专名、内部测试域名、北森或销售提成专有词汇**；
3. **PII 零落盘审计**：手机端对岗位标准的每一次写操作（保存草稿、定稿、AI 优化预览请求、回滚）均追加写入 `0600` 权限的 `mobile-calibration-audit.jsonl`，仅记录 `ts / action / deviceId / actorSub / jobKey / version / resultCode`，**严禁记录筛选标准正文、排除公司明文、候选人姓名或联系方式**。

### 4.6 旧版桌面插件向下兼容与离线只读保护
1. **旧版插件能力位探测**：
   - 手机端调用 `GET /__dsh_bots/recruiting/health` 检查 `features` 是否包含 `'job_prompts'`（若直接请求岗位接口收到 `404 ROUTE_NOT_FOUND` 或 `501 RECRUITING_MOBILE_BRIDGE_UNAVAILABLE` 亦走同一降级分支）；
   - 不支持时展示清晰降级卡片（提示「当前电脑的知遇 DSH 插件尚未支持手机端编辑岗位筛选条件，请升级电脑端插件后重试」），保留「返回名单」「去『知遇』」「重试」按钮，**不影响手机端既有简历审阅、校准打标与 24×7 知遇功能**。
2. **电脑离线只读快照与会话隔离**：
   - 复用 `RecruitingBatchesNotifier` 同款内存快照绑定键 `(computerId, oneIdSub, sessionEpoch)`；电脑离线时，若有当前设备同会话快照，允许只读查看岗位列表与筛选条件详情，顶部展示「电脑未在线 · 只读快照（上次同步 MM-DD HH:mm）」，所有写按钮（保存、AI 优化、回滚、定稿）禁用并附原因说明；
   - 切换配对电脑、OneID 登出或收到 `401 / 403` 鉴权失效时，立即清空全部内存快照，杜绝跨电脑或跨账号数据残留。

### 4.7 双端并发乐观锁与字段安全保留
1. **乐观版本冲突防护（`expectedVersion`）**：
   - 手机端执行保存草稿、一键定稿或版本回滚时，请求体携带加载时的 `expectedVersion`（已有记录传 `record.version`，新建未建标岗位传 `0`）；
   - 服务端在 `jobPromptStore.runSerialized` 串行锁内比对磁盘最新版本：若不匹配且客户端未显式确认覆盖，返回 **`409 JOB_PROMPT_VERSION_CONFLICT`**（附服务端最新版本号与更新时间）；
   - 手机端弹出冲突处理框，提供「加载电脑端最新版（可先复制本地草稿）」与「仍以手机端内容覆盖（将生成更新版本，电脑版留存历史可回滚）」二选一，杜绝双端并发静默丢改。
2. **桌面端专属配置无损保留**：
   - 手机端保存/定稿不传 `autoPushConfig`（保持 `undefined`），服务端自动保留桌面端已配置的面试官与自动推知遇设置；
   - 若已定稿且开启自动推知遇的岗位在手机端被手动改回 `calibrating` 或 `draft`，操作前明确提示「改为非定稿将自动暂停该岗位的自动推知遇（保留原面试官绑定）」，与 `job-prompt-store.ts` 现行行为 100% 一致。
3. **桥接写同步与缓存失效**：
   - `RecruitingMobileBridge` 收到 `PUT` / `POST` 岗位写操作成功后，必须递增 `batchesMutationEpoch`（覆盖原仅监听 `PATCH`/`POST` 的逻辑），确保 `batches` 的 `recommendedJobOptions` 与桌面端界面实时感知更新。

---

## 5. AI 能力契约（一键纠偏优化 `calibrate`）

### 5.1 接口定位与调用路径
- 桌面桥接新增白名单接口：`POST /recruiting-mobile/job-prompts/calibrate`（手机端经 `/__dsh_bots/recruiting/job-prompts/calibrate` 访问，经现有 `relay-gateway` 透明转发，复用宿主机 `JobPromptGenerator.calibrateFromFeedback` 与 `http-api.ts` L3011+ 同款 Fail-Closed 存储归属核验逻辑）。
- **核心铁律**：该接口为**纯只读 HITL 预览接口，任何情况下绝不修改 `job-prompts.json`**。

### 5.2 入参作用域与样本组装契约
- **必填/核心字段**：
  - `jobTitle`（非空，<= 200 字）、`currentPrompt`（<= 20,000 字）；
  - 作用域标识：`jobKey`（非空优先）、`platform`（`'all'` 或单一开放平台）、`accountId`（多账号独立岗必传，严禁省略导致串账号）；
  - `currentPlatformKeywords`（仅含当前开放平台检索词）；
  - `feedbackItems`（0~20 条，每条携带 `uid / jobTitle / jobKey / platform / accountId / aiDecision / humanVerdict / calibrationNote / noteOrigin / aiReason / source / reviewerName / summarySnippet`）；
  - `extraHint`（可选补充纠偏说明，<= 1,000 字）。
- **样本收集与诚实披露（对齐 `calibration-utils.ts`）**：
  - 仅收集严格命中当前岗位 `(platform, accountId, realJobId, normTitle)` 的样本；剔除无归属跨账号样本并在 UI 提示剔除数量；
  - 排序优先级：**知遇业务驳回（`zhiyu_business_reject`） > HR 误报（`false_positive`） / 漏报（`false_negative`） > HR 认同（`aligned`）**，最多送审前 20 条；UI 诚实展示「全量共 X 条（分歧 Y 条），本次送审前 Z 条」；
  - 对 `noteOrigin === 'legacy_copied_ai'` 样本诚实标注为 AI 原初筛依据，绝不伪装成 HR 手写纠偏理由；
  - 服务端在拼装 Prompt 前统一调用 `sanitizePii` 脱敏手机号/邮箱等敏感信息。

### 5.3 输出结构契约
返回 `JobPromptCalibrateResponse`（并建议桥接层附加 `revisedQuality: JobPromptQualityAssessment` 便于移动端即时判断定稿资格）：
- `revisedPrompt`：修订后的完整纯文本主筛选标准（<= 20,000 字）；
- `changeSummary`：1~8 条中文修订要点摘要；
- `suggestedPlatformKeywords`：可选建议补充检索词（桥接层自动剔除 `disabledPlatforms` 对应键；智联词遵守单短词要求）；
- `usedFeedbackCount`：实际送审样本数；
- `provider` / `model`：本次生成所用模型信息；
- `jobKey` / `jobTitle`：回显目标身份，供移动端二次比对防异步错位。

### 5.4 HITL 人工确认红线
1. **必看 Diff 才能落盘**：AI 返回后必须展示修订要点摘要 + 新增/删减行数 + 逐行 Diff（支持切换手动微调终稿正文），并提供「同步合并建议的平台检索词」复选开关（仅当有开放平台建议词时出现）；
2. **明确三选一动作**：
   - **采纳并保存草稿**：保持原有校准态（原已定稿维持 `calibrated`，否则 `calibrating`），以 `revisionSummary = changeSummary 前 2 条`、`feedbackCount = usedFeedbackCount` 携带 `expectedVersion` 落盘；
   - **采纳并一键定稿**：同时执行 Item #803 完整度门禁，通过后以 `calibrationStatus = 'calibrated'` 落盘并弹出可选移交 `@zp` 引导；
   - **放弃本次建议**：关闭/清空 Diff 预览，原正文与检索词零改动。
3. **保存前再次校对目标快照**：点击采纳时重新比对当前目标快照 `(targetJobKey, normalizedTitle, effectivePlatform, effectiveAccountId, baseVersion)` 与响应 `jobKey / jobTitle`，若不一致则阻断落盘并提示重新生成。

### 5.5 异常与降级策略矩阵

| 异常场景 | 服务端错误码 / 状态 | 手机端交互处理 |
| :--- | :--- | :--- |
| 无纠偏样本且未填 `extraHint` | 客户端前置拦阻 | 提示「请先在校准台审阅至少 1 位候选人，或输入一句补充优化方向」，聚焦 `extraHint` 输入框 |
| 旧单平台记录下存在多账号混合样本 | `400 FEEDBACK_JOB_MISMATCH`（或前置检出） | 阻断自动汇总，提示「请先按具体账号筛选该岗位后再生成优化建议」 |
| 跨岗/跨平台/跨账号样本冲突 | `400 FEEDBACK_JOB_MISMATCH` | 明确拦截报错，不调用 LLM，提示刷新列表后重试 |
| 电脑端未配置/未挂载模型服务 | `503 LLM_UNAVAILABLE` | 提示「电脑端暂未挂载 AI 模型服务，您仍可手动修改并保存筛选条件」 |
| 模型生成超时（手机端请求超时 >= 75s） | `504 LLM_TIMEOUT` | 提示「AI 优化超时，原筛选条件未受影响」，保留 `extraHint` 支持一键重试 |
| 模型输出空/非合法 JSON/上游失败 | `502 LLM_EMPTY_RESPONSE / LLM_OUTPUT_INVALID / LLM_REQUEST_FAILED` | 提示失败原因，原草稿与输入说明零丢失，提供「重试」与「返回手动编辑」 |
| 电脑断线 / 切岗 / 关闭弹层 | 网络错误 / 本地代际号失效 | 中断等待或静默丢弃过期结果，绝不误弹窗、绝不覆盖其他岗位 |

---

## 6. 现有手机端视觉规范摘要（专供 `UI设计师-Gemini` 输入）

以下规范 100% 实查自 `apps/mobile/lib/ui/theme.dart`、`recruiting_hub_tab.dart`、`recruiting_batches_view.dart`、`candidate_resume_page.dart`、`calibration_reason_sheet.dart`、`beisen_ai_phone_detail_page.dart` 与 `docs/01.5-mobile-calibration-ui-ux-spec.md`，请保持「随身阅卷 · Pocket Calibration Studio」克制一致的 iOS 分组卡片美学。

### 6.1 亮 / 暗双主题 Color Tokens（1:1 对齐 `theme.dart`）

| Token 角色 | Light（亮色） | Dark（暗色） | 典型用途 |
| :--- | :--- | :--- | :--- |
| `surface` | `#F3F4F7` | `#0F1013` | 页面底层灰/近黑背景 |
| `surfaceContainerLowest` | `#FFFFFF` | `#1A1C21` | 分组卡片、BottomSheet、吸底栏、输入框底 |
| `surfaceContainerLow` | `#F9FAFB` | `#16171B` | 次级输入区、提示底块 |
| `surfaceContainer` | `#EEF0F3` | `#1F2126` | 轻标签、未激活次按钮 |
| `surfaceContainerHigh` | `#EAECF0` | `#262930` | 分段器轨道、禁用态背景 |
| `outlineVariant` | `#E3E5EA` | `#2B2E35` | 1px / 0.5px 发丝分割线与描边 |
| `onSurface` | `#1A1C21` | `#ECEDEF` | 主标题、正文 |
| `onSurfaceVariant` | `#5E6470` | `#A2A7B1` | 副标题、辅助说明、元信息 |
| `outline` | `#8A909B` | `#6E7480` | 占位提示文字、弱图标 |
| `primary` / `onPrimary` | `#4D6BFE` / `#FFFFFF` | `#6E86FF` / `#FFFFFF` | 主 CTA（一键定稿、AI 优化、选中芯片） |
| `primaryContainer` / `onPrimaryContainer` | `#E9EDFF` / `#2440C8` | `#222C5C` / `#D6DDFF` | 选中浅底、徽标底色 |
| 语义成功（已定稿 / 完整 / Diff 新增 `+`） | 底 `#E7F7EE` / 字 `#15733D` | 底 `rgba(52,211,153,0.14)` / 字 `#6EE7B7` | `calibrated` 徽章、完整度达标、Diff `+` 行 |
| 语义警示（校准中 / 残缺 / 智联多词 / 离线） | 底 `#FEF4E2` / 字 `#9A5B06`（图标 `#C97A0A`） | 底 `rgba(245,165,36,0.15)` / 字 `#FCD34D`（图标 `#F5A524`） | `calibrating` 徽章、残缺/缺项提醒、离线态 |
| 语义错误（缺标准阻断 / Diff 删除 `-` / 冲突） | 底 `#FDECEC` / 字 `#B4232A`（边 `#E5484D`） | 底 `#3B1719` / 字 `#FFB4B6`（边 `#FF6369`） | 缺标准告警、重名冲突、Diff `-` 行 |
| 平台语义色（`recruitingPlatformAccountColors`） | BOSS `#0F766E` · 智联 `#1D4ED8` · 猎聘 `#C2410C` · 51job `#6D28D9` | BOSS `#2DD4BF` · 智联 `#60A5FA` · 猎聘 `#FB923C` · 51job `#A78BFA` | 平台标签与多账号 `MobileAccountBadge` |

### 6.2 排版、几何与组件约定
- **字号层级（Tight iOS Scale，`letterSpacing: 0`）**：
  - 页面大标题 `headlineSmall` `24px / w700`；AppBar / 抽屉标题 `titleMedium` `17px / w600`；卡片/区块标题 `titleSmall` `15px / w600`；正文 `bodyMedium` `15px / w400 / lh 1.4`（长筛选标准正文建议 `14px / lh 1.6` 提升阅读舒适度）；辅助文字 `bodySmall` `13px / w400`；按钮文字 `labelLarge` `15px / w600`；胶囊标签 `11px~12px / w600`；版本号/字数/统计数字启用 `tabularFigures`。
- **圆角与高度规范**：
  - 卡片、输入框、主次按钮统一 **`kRadius = 14px`**，`elevation = 0`，无阴影堆砌，依靠 `surface` 与 `surfaceContainerLowest` 层次及 `0.5px~1px outlineVariant` 分隔；
  - Modal BottomSheet / Dialog 统一 **`22px`** 圆角，BottomSheet 带顶部拖拽把手（`showDragHandle: true`）且底部必做 `MediaQuery.viewInsets.bottom` 键盘避让；
  - 所有核心按钮与吸底 Dock 按钮最小高度 **`44px`**，保证单手拇指热区；
  - 列表筛选芯片统一 `StadiumBorder` 高度 `30px~31px`，单行横向滚动（`360px` 小屏严格零折行）；
  - 多账号归属统一复用 `MobileAccountBadge`（主账号实心圆点 `●` + 实线边，副账号空心圆点 `○` + 虚线边，未登录态琥珀虚线边）。
- **导航结构约束**：
  - 底部 `HomeShell` 保持现有 5 Tab 不变；`RecruitingHubTab` 保持顶部 `40px` 紧凑三段胶囊（外部租户无北森场景下按租户策略适配）与右侧 `ComputerPill` 不挤爆；
  - 岗位筛选条件列表页、详情编辑页均通过 `Navigator.push` 进入，**自然隐藏底栏**释放最大竖屏阅读与编辑空间。

### 6.3 建议页面信息架构（供原型设计）
1. **入口位（嵌入 `RecruitingBatchesView` 校准台名单页）**：
   - 在现有搜索框 + 岗位下拉栏旁或筛选区顶部增加轻量、高辨识度的 **「岗位条件」** 入口胶囊/入口条（如显示 `岗位条件` + 若存在缺标准/残缺在招岗则显示琥珀小计数点；当岗位下拉已选中具体岗位时，可直达该岗位或一键切全列表），绝不挤占 40px 顶部三段栏。
2. **屏 A：岗位筛选条件列表页**
   - 顶栏（`48px`）：返回 + 标题「岗位筛选条件」+ 右侧刷新按钮；
   - 紧凑筛选区：搜索框 + 单行横向状态芯片（`全部` / `需补齐` / `校准中` / `已定稿` / `已下架`）+ 开放平台芯片（仅显示 `enabledPlatforms`）+ 多账号芯片行（仅多账号平台存在时展示，单账号 0px 隐藏）；
   - iOS `Group` 卡片列表（每项 3 行克制信息）：
     - 第 1 行：岗位名称 + 校准状态徽章（`已定稿` 绿 / `校准中` 琥珀 / `草稿` 灰 / `未建标` 红）+ 版本号 `vN`；
     - 第 2 行：Item #803 完整度状态（`已达标 · 486字` 或 `残缺 · 差62字 / 缺排除红线` 或 `重名冲突`）；
     - 第 3 行：多账号/开放平台标签 + 在招态标签（`在招`/`已下架`）+ 只读 `自动推知遇` 徽章（仅开启时）+ 待反哺纠偏样本角标（如 `3条纠偏可优化`）。
3. **屏 B：岗位筛选条件详情与编辑页**
   - 顶栏（`48px`）：返回（有脏改触发防丢弹窗）+ 岗位名 + 右侧「历史 vN」入口；
   - 身份元信息条：多账号/平台归属徽章 + 在招态 + 校准态 + 上次保存时间 + 只读「自动推知遇已开启（电脑端可改）」轻提示条（若开启）；
   - **Item #803 完整度自检卡**（置顶紧凑可折叠）：左侧进度状态（绿勾达标 / 琥珀缺项 / 红叉缺标准），右侧三枚微型检查项（`字数 486/200` · `核心要求` · `排除红线`）；若存在重名冲突，叠加紧凑警示条；
   - **筛选标准正文卡片**：主编辑区（默认展示清晰多行文本，支持流畅滚动与字数计数 `N / 20,000`，获焦弹出键盘时自动滚至可见，支持快捷收起键盘）；
   - **各开放平台补充检索词折叠卡**：标题动态显示 `已配置 X/Y 开放平台`，展开后按开放平台逐一展示输入框（仅含 `enabledPlatforms`）与平台在招态标；若 `zhilian` 开放且检出多词/泛词，就地显示琥珀提醒条 + 「一键拆分为 N 个单短词」按钮；
   - **通用排除公司折叠卡（可选）**：轻量 Tag 芯片展示与增删（最多 50 项）；
   - **底部吸底操作栏（高度 >= 44px + SafeArea）**：左侧次按钮「AI 优化（带纠偏数）」，中间次按钮「存草稿」（无修改时置灰或柔和弱化），右侧主按钮「一键定稿」（若当前已定稿且无未保存修改，切为主按钮「移交 `@zp` 寻聘」）。
4. **弹层 C：AI 纠偏优化与 Diff 确认（建议全高 `22px` BottomSheet 或独立 Push 页，确保 390px/360px 屏充分展示 Diff）**
   - 生成前：展示本岗位待反哺样本摘要（含知遇业务驳回 / HR 误报 / 漏报 / 认同计数 + 可展开单条样本卡片，清晰标出来源与 AI 原依据分离）+ 可选一句补充方向输入框 + 主按钮「生成修订建议与 Diff」；
   - 生成后：顶部 AI 修订要点摘要卡（模型名 + `+N / -M 行` + 要点列表）→ 可选「同步合并建议的平台检索词」开关卡（已剔除禁用平台）→ 切换栏「逐行 Diff 对比 / 微调终稿正文」→ 单列高亮逐行 Diff 视图（等宽或清晰正文，绿底 `+`、红底删除线 `-`）→ 吸底三选一 HITL 栏：「放弃」/「采纳存草稿」/「采纳并定稿」。
5. **弹层 D：版本历史与安全回滚（`22px` BottomSheet）**
   - 倒序版本列表（`vN` 标、修订摘要、基于 X 条纠偏、保存时间、当前版本标记）；点击任意条目原地展开正文与各开放平台检索词预览，底部提供「回滚至此版本」按钮 → 点击弹出 `22px` 圆角二次确认弹窗。

> **给 `UI设计师-Gemini` 的验收重点**：请以 `390×844` 为主画布，同时检验 `360×780` 小屏零横向溢出、亮/暗双主题完整对比、中/英双语文案不截断、软键盘弹起态不遮挡正文与主 CTA、以及「缺标准 / 残缺阻断 / AI Diff 确认 / 旧版降级 / 离线只读」全部关键状态页。

---

## 7. 可测试验收标准（Given / When / Then）

### AC-1：岗位列表查看、多账号隔离与禁用平台过滤
- **Given** 桌面端已热更并配置了多账号（如 BOSS 两个账号存在同名岗位）且设备禁用了部分平台（如 `disabledPlatforms = ['liepin', '51job']`）；
- **When** HR 在手机端「校准台」打开「岗位筛选条件」列表并切换不同账号/开放平台筛选；
- **Then** 同名跨账号岗位独立展示且各自带有正确的实心/虚线账号归属徽章，单账号平台同名岗位保持收敛；列表中与编辑页内**完全不出现**被禁用平台的岗位、筛选芯片或检索词输入框；每项准确显示校准状态、版本号、在招状态、完整度提醒与待反哺纠偏数。

### AC-2：手动修改、智联单短词校验与未保存防丢保护
- **Given** HR 在手机端打开某开放了 `zhilian` 的岗位详情并修改了正文，同时在智联检索词输入含空格/学历泛词的多词短语（如 `低温 超导 硕士`）；
- **When** HR 点击智联提示条中的「一键拆分」按钮，随后在未保存状态下点击左上角返回；
- **Then** 智联检索词正确拆分为独立单短词（如 `低温、超导`，剔除 `硕士` 噪音词）且不影响其他平台词条；点击返回时弹出未保存防丢确认框（继续编辑 / 保存草稿 / 放弃修改），选择「保存草稿」后成功落盘并递增版本号，且该岗位原有的桌面端 `autoPushConfig` 保持字节不变。

### AC-3：Item #803 防短文本误覆盖长完整版
- **Given** 某岗位在校准台已有 `>= 200` 有效字的完整筛选标准（含核心要求与排除项）；
- **When** HR 在手机端将正文删改至 `< 200` 有效字（或不足原字数 `35%` 且删去排除项）并尝试保存草稿；
- **Then** 服务端拦截并返回 `JOB_PROMPT_SHORT_OVERWRITE_BLOCKED`，原盘面完整标准零改动；手机端清晰提示原字数与当前字数差异，引导继续补齐，仅在 HR 显式二次确认「精简重写」（`confirmShrink: true`）后才允许写入。

### AC-4：一键定稿完整度门禁与移交 `@zp`（不自动发送）
- **Given** 某岗位当前为「校准中」，有效字数 `150` 字且缺少排除项；
- **When** HR 点击「一键定稿」；
- **Then** 客户端与服务端双重阻断（服务端返回 `CALIBRATED_PROMPT_INCOMPLETE`），明确列出缺项原因并留在编辑页。
- **When** HR 补齐至 `>= 200` 有效字且同时包含核心要求与排除红线后再次点击「一键定稿」，并在成功弹窗点击「去 `@zp` 按新标准寻聘」；
- **Then** 岗位状态更新为 `calibrated`（版本号递增，保留既有 `autoPushConfig`），App 自动切回 Tab 0 并打开 `@zp` 聊天页，输入框预填中性化的常态寻聘口令，**绝不自动发出消息**。

### AC-5：一键 AI 纠偏优化（HITL Diff 与防跨岗串样本）
- **Given** 某多账号岗位 A 下存在 2 条 HR 误报/漏报纠偏样本及 1 条知遇业务驳回，同名的另一账号岗位 B 下存在 3 条纠偏样本；
- **When** HR 在岗位 A 详情页点击「AI 纠偏优化」并生成建议；
- **Then** 请求仅携带岗位 A 作用域 `(platform, accountId, realJobId)` 的 3 条样本（绝不混入岗位 B 样本），`calibrate` 返回后磁盘 `job-prompts.json` 仍保持原版本未改；手机端展示修订摘要、增删行数、逐行 Diff 与开放平台建议检索词；
- **When** HR 选择「放弃」时原标准零变化；选择「采纳并保存草稿」或「采纳并定稿」时，校验目标快照未漂移后落盘生成新版本并记录 `feedbackCount` 与修订摘要。

### AC-6：AI 优化无样本与异常降级
- **Given** 某岗位暂无纠偏样本且未输入 `extraHint`，或电脑端 LLM 服务超时/不可用；
- **When** HR 触发 AI 纠偏优化；
- **Then** 无样本时给出清晰操作引导而不发送空请求；发生 `503 LLM_UNAVAILABLE` / `504 LLM_TIMEOUT` / `502` 时，明确提示「现有筛选条件未受影响」，保留当前草稿与 `extraHint` 不丢失，支持一键重试或返回手动编辑。

### AC-7：版本历史预览与二次确认无损回滚
- **Given** 某岗位已存在 `v1`、`v2`、`v3`（当前为 `v3`）历史快照；
- **When** HR 打开「版本历史」，点开 `v1` 预览完整正文与检索词，点击「回滚至此版」并在二次确认弹窗点确认；
- **Then** 服务端无损生成新版本 `v4`（正文与检索词恢复为 `v1` 内容，`v3` 仍保留于历史列表中），详情页即时刷新至 `v4`。

### AC-8：旧版桌面插件向下兼容降级
- **Given** 手机 App 已升级至支持岗位筛选条件的新版，但配对的电脑端仍运行旧版插件（`health.features` 不含 `'job_prompts'` 或接口返回 404/501）；
- **When** HR 点击校准台中的「岗位筛选条件」入口；
- **Then** 页面展示友好的「电脑端插件需升级」降级卡片（不报原始技术栈错误、不崩溃），且校准台候选人审阅、打标与 24×7 知遇工作台仍 100% 正常工作。

### AC-9：电脑离线只读快照与鉴权失效清零
- **Given** HR 在手机端已加载过岗位筛选条件列表，随后电脑休眠/断网；
- **When** HR 再次打开岗位筛选条件页面；
- **Then** 展示同设备同 OneID 会话的内存只读快照与「电脑未在线 · 上次同步时间」提示，全部编辑/保存/AI 优化/回滚/定稿按钮置灰禁用；一旦切换配对电脑、登出或收到 `401 / 403`，内存快照立即清零。

### AC-10：双端并发乐观版本冲突防护
- **Given** 手机端打开了岗位 X 的 `v2` 并编辑草稿，期间桌面端或 `@zp` 将岗位 X 更新保存为 `v3`；
- **When** 手机端提交保存草稿或定稿（携带 `expectedVersion: 2`）；
- **Then** 服务端返回 `409 JOB_PROMPT_VERSION_CONFLICT` 拒绝静默覆盖；手机端弹出冲突提示，支持「加载电脑端最新版 `v3`」或「强制用手机版覆盖（写入 `v4` 且 `v3` 留存历史）」。

### AC-11：外部租户中性化、多主题、双语与小屏适配
- **Given** 电脑端配置为外部租户 `zhiyuOrigin`（`isExternalTenant = true`），手机端分别切换亮/暗主题、中/英双语并在 `360×780` 与 `390×844` 视口操作；
- **Then** 岗位筛选条件全链路及 `@zp` 预填口令中零出现内部公司专名、北森或销售提成词汇；亮/暗主题与 `theme.dart` 色板完全一致；中/英双语无溢出错位；主按钮高度 `>= 44px`；弹出软键盘时正文与操作按钮自动避让不遮挡。
