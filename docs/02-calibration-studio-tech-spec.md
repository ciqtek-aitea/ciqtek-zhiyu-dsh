# 招聘审阅台重构：JD 画像校准台（Calibration Studio）技术方案与评测方案（Stage 2）

- **对应 PRD**：[01-calibration-studio-prd.md](./01-calibration-studio-prd.md)
- **目标包**：`packages/dsh-plugin-recruiting`（零新外部依赖、零新密钥、零新常驻进程、100% 向下兼容现有 27 个 Bot 工具与历史数据）
- **版本**：v1.0（Stage 2 Tech Spec & Eval — Gate 2 待审批）

---

## 1. 系统架构与核心数据流

```mermaid
flowchart LR
  HR["HR（校准台 UI）"] -->|"1. 标认同/误报/漏报 + 一句话理由"| API["Recruiting HTTP API"]
  API -->|"持久化 aiDecision/humanVerdict/calibrationNote"| STORE["Rounds / Batches / TalentPool"]
  HR -->|"2. 点击「基于本轮纠偏优化画像」"| CAL["POST /api/recruiting/job-prompts/calibrate"]
  CAL -->|"脱敏纠偏样本 + 当前主画像"| LLM["DSH 原生 DshLlmServiceLike"]
  LLM -->|"结构化 revisedPrompt + changeSummary + 检索词建议"| DIFF["前端逐行 Diff 预览（HITL 闸门）"]
  DIFF -->|"3. HR 确认生效（vN -> vN+1）"| JPS["JobPromptStore (job-prompts.json)"]
  HR -->|"4. 定稿并移交 @zp"| BOT["DSH Bots (@zp + 四平台专员)"]
  BOT -->|"recruit_job_prompt_get(platform, jobTitle)"| JPS
  JPS -->|"自动装配：主画像 + 目标平台极简检索词 + 校准状态"| BOT
```

---

## 2. 数据模型设计与零破坏兼容策略

### 2.1 统一岗位主画像（扩展 `JobPromptRecord`，复用 `job-prompts.json`）
保持 `job-prompts.json` 的 `version: 1` 外层结构不变，仅在 `JobPromptRecord` 上追加可选扩展字段（旧文件读取零报错、零数据丢失）：

```ts
export type JobCalibrationStatus = 'draft' | 'calibrating' | 'calibrated'

export interface JobPromptRevision {
  version: number
  prompt: string
  platformKeywords?: Partial<Record<PlatformId, string[]>>
  summary: string
  feedbackCount: number
  createdAt: string
}

// 追加到既有 JobPromptRecord 的可选字段：
export interface JobPromptRecord {
  // ...既有字段：jobKey, platform, jobId, jobTitle, prompt, updatedAt, jobStatus, lastSeenOnlineAt
  platformKeywords?: Partial<Record<PlatformId, string[]>>
  calibrationStatus?: JobCalibrationStatus   // 默认：有 prompt 为 'calibrating'，空为 'draft'
  version?: number                           // 单调递增版本号，默认 1
  revisions?: JobPromptRevision[]            // 保留最近 15 个快照，支持一键回滚
  calibratedAt?: string | null               // 最近定稿时间
}
```

- **统一主画像约定**：新建或编辑岗位主画像统一落盘为 `platform: 'all'`（`jobKey: 'all:title:<slug>-<hash>'`），四平台差异仅保存在 `platformKeywords: { liepin?: string[], boss?: string[], zhilian?: string[], '51job'?: string[] }`。
- **历史旧数据自动兼容与合并**：
  - `JobPromptStore.resolveForJob({ platform, jobId, jobTitle })` 优先命中 `platform: 'all'` 的统一主画像，并在 `platform` 为具体平台且存在 `platformKeywords[platform]` 时自动装配返回 `assembledPrompt`（同步赋值到 Bot 消费的 `matched.prompt`）：
    ```text
    <主画像 prompt>

    【<平台名> 平台补充检索关键词】
    关键词1、关键词2、关键词3
    ```
  - 若某岗位目前仅有旧版按平台保存的记录（如旧 `liepin:*`），仍正常命中返回；在前端打开该岗位并保存时自动归并为主画像（保留旧提示词内容不丢失）。

### 2.2 候选人人工校准反馈字段（扩展 `ReviewCandidate` / `CaptureBatchMember` / `TalentPoolIndexEntry`）

```ts
export type HumanCalibrationVerdict =
  | 'unreviewed'
  | 'aligned'
  | 'false_positive'
  | 'false_negative'

// 追加到 ReviewCandidate 的可选字段：
aiDecision?: CandidateDecision              // 首次人工覆盖时冻结 AI 原始判定
humanVerdict?: HumanCalibrationVerdict      // 默认 'unreviewed'
calibrationNote?: string                    // 一句话纠偏理由（同步兼容 draftReason）
```

- **纯函数校准指标计算**（`computeCalibrationMetrics(candidates)`）：
  - `calibratedCount` = `humanVerdict !== 'unreviewed'` 数量
  - `alignedCount` / `falsePositiveCount` / `falseNegativeCount`
  - `agreementRate` = `calibratedCount > 0 ? Math.round((alignedCount / calibratedCount) * 100) : null`

---

## 3. API 契约与 Bot 工具装配

| 接口 / 工具 | 变更方式 | 请求 / 响应契约 |
| :--- | :--- | :--- |
| `PATCH /api/recruiting/rounds/:id/candidates/:uid` | 扩展可选字段 | 新增 `humanVerdict`、`calibrationNote`、`aiDecision`；同步更新 round、captureBatch 与 talentPool |
| `PUT /api/recruiting/job-prompts/:jobKey` | 扩展可选字段 | 新增 `platformKeywords`、`calibrationStatus`、`revisionSummary`、`feedbackCount`；当正文或检索词变更时自动递增 `version` 并归档旧快照到 `revisions` |
| `POST /api/recruiting/job-prompts/calibrate` | **新增** | 输入 `{ jobTitle, jobKey?, currentPrompt, currentPlatformKeywords?, feedbackItems (≤20), extraHint? }` → 返回 `{ revisedPrompt, changeSummary[], suggestedPlatformKeywords?, usedFeedbackCount, provider, model }`（**绝不自动落盘**，仅返回预览） |
| `POST /api/recruiting/job-prompts/:jobKey/rollback` | **新增** | 输入 `{ version }` → 将指定历史版本恢复为最新 `version + 1` 并追加回滚快照（历史只增不删） |
| `recruit_job_prompt_get`（Bot 工具） | 向下兼容增强 | 保持原有输入/输出结构不变；`matched.prompt` 返回自动装配后的「主画像 + 目标平台检索词」，并附带 `calibrationStatus`、`version`、`platformKeywords`、`masterPrompt` |

---

## 4. AI 修订引擎、安全护栏与成本预估

- **模型路由**：完全复用 DSH 当前配置的 `DshLlmServiceLike`（与现有 `JobPromptGenerator` 一致，零新 API Key，自动选取轻量推理档位控制耗时）。
- **单次成本与延迟预估**：
  - 输入规模：主画像（~1k tokens）+ 最多 20 条脱敏纠偏摘要（~1.5k tokens）≈ **2.5k input tokens**；
  - 输出规模：修订后主画像 + 3～6 条改动摘要 ≈ **1.2k output tokens**；
  - 典型耗时：**5～15 秒**（硬超时 90 秒），单次调用成本约 **¥0.01～¥0.05**（取决于用户所选 DSH 模型）。
- **防幻觉与隐私护栏**：
  1. 传给 LLM 的每条样本强制脱敏裁剪：仅含 `currentTitle / company / experienceYears / aiDecision / humanVerdict / calibrationNote / summary(≤240字)`，**严禁传入手机号、邮箱或原始附件二进制**；
  2. System Prompt 明确约束“仅依据 HR 原有口径与本轮纠偏理由做增改，严禁无中生有编造学历/年龄/薪资硬门槛”；
  3. 严格 JSON 解析 + Zod 校验（自动剥离意外 Markdown 代码围栏），校验失败返回 `502 LLM_OUTPUT_INVALID`，**绝不破坏现有已保存画像与已标注纠偏**；
  4. **HITL 硬闸门**：必须经 HR 在 Diff 面板确认后才调用 `PUT /api/recruiting/job-prompts/:jobKey` 落盘。

---

## 5. 前端精简重构与组件拆分

把原先臃肿的 `ReviewWorkbench.tsx`（3200+ 行）重构收敛为职责清晰的校准台模块，突出「四步主干」：

1. **`src/client/lib/calibration-utils.ts`**（纯函数，全单测覆盖）：
   - `computeLineDiff(before, after)`：轻量 LCS 逐行 Diff（零第三方包），输出 `{ type: 'same' | 'add' | 'remove', text }[]`；
   - `computeCalibrationMetrics(candidates)`：实时统计已校准数、一致率、误报/漏报数；
   - `buildBotHandoffCommand(record, metrics)`：生成一键移交 `@zp` 的标准常态寻聘指令。
2. **`src/client/components/CalibrationHeaderBar.tsx`**：
   - 单行清晰顶栏：岗位切换器（含 `待校准 / 校准中 / 已定稿` 徽章）+ 校准指标胶囊（`已校准 X/Y · 一致率 NN% · 误报 A · 漏报 B`）+ 主按钮 **「优化 JD 画像（N 条纠偏）」** + **「定稿并移交 `@zp`」** + 折叠工具菜单（同步在招职位、主题切换、Demo）。
3. **`src/client/components/CalibrationDiffDrawer.tsx`**：
   - 三标签精简抽屉（无须离开当前页面）：
     - **当前主画像**：1 份通用核心 JD 画像编辑区 + 折叠的「四平台极简检索关键词」标签输入；
     - **AI 纠偏修订（Diff）**：改动要点摘要 + 逐行红/绿 Diff 视图 + 建议检索词合并勾选 + 可微调终稿 + **「确认生效（保存为 vN+1）」**；
     - **版本历史**：按时间倒序列出 `v1..vN` 及触发纠偏数，支持一键回滚。
4. **精简 `ReviewWorkbench.tsx` / `RecruitingReviewTab.tsx`**：
   - 砍掉重型 ATS 多排筛选与杂乱运营按钮，保留「极简状态过滤（全部 / 待校准 / 误报 / 漏报）+ 左侧精简候选人流 + 右侧无损原文速览与固定底部极速纠偏条（`认同 AI` / `AI 误报` / `AI 漏报` + 快捷原因标签 + 一句话输入框 + 次要按钮 `顺手推知遇`）」；
   - 完整保留既有原始附件预览模态框、知遇直推校验模态框（原始附件硬校验 + 幂等事务）与演示模式。

---

## 6. 评测集与验证计划（Golden Eval & Tests）

| 用例编号 | 验证点 | 断言标准 |
| :--- | :--- | :--- |
| **C01** | 统一主画像 + 四平台检索词自动装配 | `recruit_job_prompt_get(platform='liepin'|'boss'|'zhilian'|'51job')` 均命中同一主画像并仅追加对应平台检索词 |
| **C02** | 历史旧版 `job-prompts.json` 零破坏兼容 | 读取旧按平台分条数据不丢失、解析成功，且升级保存为主画像后保留历史内容 |
| **C03** | 版本递增与一键回滚 | 保存修订 `v1 -> v2 -> v3` 均留快照；回滚至 `v1` 生成 `v4` 且正文等于 `v1`，历史不丢失 |
| **C04** | 纠偏标注与指标闭环 | `PATCH` 写入 `humanVerdict` + `calibrationNote` 后冻结 `aiDecision`，跨 round/batch/talentPool 持久一致，一致率/误报/漏报精确 |
| **C05** | `POST /job-prompts/calibrate` 正负向 | 正向：脱敏传参、返回合法结构且**不自动改写磁盘**；负向：超时/畸形输出返回 `502`，磁盘旧画像原封不动 |
| **C06** | 逐行 Diff 与 Bot 移交指令 | `computeLineDiff` 准确标注增删行；`buildBotHandoffCommand` 包含岗位名、版本号与 `recruit_job_prompt_get` 指示 |
| **回归** | 既有工程 & Eval & 安全审计 | `npm run build`、`npm run lint`（0 warning）、`npm test`（既有 109 + 新增全绿）、`npm run eval`（既有 8 + 校准 Eval 全绿）、`scripts/security-audit.sh`（0 findings） |

---

## 7. 里程碑拆分（Gate 2 通过后自主推进）

- **M1（后端数据模型、修订引擎与 API）**：扩展 `shared/types.ts` & `schemas.ts`，升级 `JobPromptStore`、`JobPromptGenerator.calibrateFromFeedback`、`http-api.ts`、`tools.ts` 及后端单测 C01–C05。
- **M2（前端精简重构与 Diff 面板）**：实现 `calibration-utils.ts`、`CalibrationHeaderBar.tsx`、`CalibrationDiffDrawer.tsx`，重构精简 `ReviewWorkbench.tsx` 与 `RecruitingReviewTab.tsx`，接入定稿移交 `@zp`。
- **M3（全量验证、Eval 与交付）**：运行构建/Lint/单测/Eval/浏览器实测走查/安全审计，输出 `docs/03-calibration-studio-verification-report.md` 与 `docs/04-calibration-studio-release-checklist.md`，推个人私仓并提交 **Gate 3**。
