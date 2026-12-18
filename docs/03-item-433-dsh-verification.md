# Item #433 Stage 3 Track B（DSH 招聘插件）实现与 Gate 3 验证报告

> **关联文档**：
> - [docs/04-item-433-dsh-release-checklist.md](docs/04-item-433-dsh-release-checklist.md)
>
> **双仓联动状态**：
> - **Track A — 知遇平台（`ciqtek-italent-agent` `cfebfef79d93`）**：已在 `zhiyu.ciqtek.com` 生产上线（PC + Mobile 冷蓝 `info` 语义色主题已实图验收）。
> - **Track B — DSH 招聘插件（`ciqtek-zhiyu-dsh`）**：线性基于 Item #430 合并后的 `main`（`3031b63791db`）完成端到端实现、单元测试、Golden Eval（`E-433-01..06` → **`130/130`**）与零触碰边界核验。
>
> **核心交付目标**：打通 HR / 寻聘 Bot 在招聘平台站内沟通确认的**简历外关键信息**（实操经历、核心技能、资格证书如叉车证、薪资期望、到岗时间、工作地点、在职状态与交接画像）从 DSH 本地结构化落盘、单调防覆写合并、桌面校准台冷蓝回显，到**校准台手动推 / Bot 推 / 宿主机定稿自动推全部 3 条知遇推送通道**的 `profile + reason` 双轨完整透传。
>
> **验证环境**：Node `v24.14.1` · 严格本地验证 · 零 `git push` / 零远端写入 / 零个人主目录路径 / 零密钥 / 零真实候选人 PII。

---

## 1. Track B 架构与核心实现摘要

| 层次 | 精确改动文件 | 关键契约与防线 |
| :--- | :--- | :--- |
| **共享契约、脱敏清洗与 Schema** | `src/shared/communication-confirmations.ts`（新增，零外部运行时依赖，确保 `dist/client.js` 不引入 `zod`）、`src/shared/index.ts`、`src/shared/types.ts`、`src/shared/schemas.ts` | - 对齐知遇线上 `apps/screening/shared/communication-confirmations.mjs`：`CommunicationConfirmationTopic`（8 枚举）、`CommunicationConfirmation`、`CandidateHandoffProfile`、`MAX_COMMUNICATION_CONFIRMATIONS = 12`。<br>- Zod 严格校验：`label`（1–40）、`conclusion`（1–200）、`candidateQuote`（2–300，严禁脑补或留空）。<br>- 确定性隐私清洗 `sanitizeCommunicationText` / `sanitizeCommunicationConfirmations` / `sanitizeCandidateHandoffProfile`：剔除控制字符，自动脱敏中国大陆 11 位手机号、邮箱、18 位身份证号与显式微信号（`[已脱敏手机号]` / `[已脱敏邮箱]` / `[已脱敏证件号]` / `[已脱敏微信号]`）；脱敏后 `conclusion` 或 `candidateQuote` 剩余有效字符 `< 2` 即剔除；按 `(topic, normalizedLabel)` 去重并限 ≤12 条。<br>- 单调合并 `mergeCommunicationConfirmations` & `mergeCandidateHandoffProfile`：入参省略或传占位词（如 `'未确认'`）绝不覆写既有确认值。 |
| **宿主机防幻觉、留痕存储与工具（0 新增顶层工具）** | `src/host/grounding.ts`、`src/host/services/talent-pool-store.ts`、`src/host/services/capture-batch-store.ts`、`src/host/services/calibration-manage-service.ts`、`src/host/tools.ts`、`src/host/dsh-plugin.ts` | - **`grounding.ts`**：简历 `evidence[].sourceQuote` 逐字核验与硬门槛降级逻辑 100% 原封不动（绝不将沟通补证注入简历语料）；独立清洗沟通补证，剔除缺失原话/纯联系方式伪造项并写入 `gaps` 提示，单调合并已有补证与交接画像。<br>- **`TalentPoolStore`**：覆盖 `recordRoundEvaluationsUnlocked`、`mergeStubProfileIntoCanonicalUnlocked`、`updateCandidateCalibration`、`enrichRoundCandidates`、`buildIndexEntryFromProfile`（且 `archiveOriginalResumeUnlocked` & `archiveVerifiedOriginalAttachment` 无损继承）；`index.json` 仅投影脱敏非 PII 数据，严守零明文手机号/邮箱/证件号/微信号。<br>- **双写入口 + 回显**：`recruit_round_save_review` 扩展可选 `communicationConfirmations` & `handoffProfile`；`recruit_calibration_manage` 扩展 `action: 'record_communication_confirmations'` 与 `set_verdict` 可选补证字段（天然命中未改动 `guard-policy.ts` 的 `@zp` 独占写门禁）；`recruit_calibration_get` 透出已沉淀补证避免重复追问；`CaptureBatchStore` 即时同步至桌面校准台。 |
| **知遇全部 3 条推送通道（`profile + reason`）** | `src/host/services/zhiyu-push-service.ts`、`src/host/services/zhiyu-client.ts` | - **`materializeRoundForPush`**：同时覆盖 `existingIdx >= 0` 与 `existingIdx < 0`，统一物化 `communicationConfirmations`、`handoffProfile`、`salary/education/city/experienceYears/currentTitle/company`、`latestEval?.gaps`、`latestEval?.evidence` 与 `resumeBlocks`（由 `originalResume.structured.workExperiences` 映射），使 **HTTP 手动推（`executePushForHttp`）、Bot 推（`previewOrExecuteBotPush`）、宿主机定稿自动推（`executeAutoPush`）** 100% 同构。<br>- **`buildZhiyuCandidateProfile`**：构造标准脱敏 `profile`（`education`/`city`/`experience`/`headline`/`employment`/`salary`/`availability`/`contactStatus`/`tags`/`unknowns`/`timeline`/`communicationConfirmations`，自动补全 `platform`，保留 `FORBIDDEN_CHAT_CONTACTS` 硬门禁）。<br>- **`composeFinalReasonWithConfirmations`**：幂等在 `crossJobSuffix` 与 `ZHILIAN_OFFICIAL_EXPORT_REASON_TAG` **之前**追加紧凑 `【站内沟通补充确认（非简历原文）】`（≤6 条、≤1200 字），仅截断 `baseReason` 保证总长 `≤10,000` 且三段后缀 100% 零截断；`buildDefaultReportMarkdown` 附紧凑 `（含 N 项站内沟通补证）` 标注。 |
| **桌面校准台冷蓝 UI 与 5 处非猎聘提示词** | `src/client/styles/{tokens,recruiting}.css`、`src/client/types.ts`、`src/client/components/{RecruitingReviewTab,ReviewWorkbench}.tsx`、`src/host/dsh-plugin.ts`、`presets/bots-team.json`、`presets/zhiyu-recruiting/AGENTS.md`、`presets/skills/{boss,zhilian}-cli-manual/SKILL.md` | - 在 `AiCompanionStrip` 新增冷蓝 `info` 语义色（`--status-info*`，亮/暗双主题适配，与 Owner `e5185` 决策及知遇端一致）只读区块「站内沟通补充确认（非简历原文）」，仅 `communicationConfirmations.length > 0` 时渲染，严格纯 JSX 文本节点（零 `dangerouslySetInnerHTML`），零触碰 `apps/mobile/`。<br>- 仅更新 5 处非猎聘提示/手册：`RECRUITING_SYSTEM_PROMPT_BASE`、`presets/bots-team.json`（仅 `@zp`/`@boss`/`@zhilian`）、`AGENTS.md`、`boss-cli-manual/SKILL.md`、`zhilian-cli-manual/SKILL.md`。 |

---

## 2. 全量门禁实测矩阵（Node `v24.14.1`）

| 门禁项 | 命令 / 范围 | 结果 | 关键实测指标 |
| :--- | :--- | :---: | :--- |
| **TypeScript 编译 + Client 打包** | `npm run build` | **PASS** | `0 errors`；产出 `dist/client.js`（`1108.7 kB`，零 `require("zod")` 外部泄露）+ `dist/recruiting.css`（`149.9 kB`） |
| **ESLint 静态检查** | `npm run lint` | **PASS** | `0 warnings`、`0 errors`（`--max-warnings 0`） |
| **全量 Vitest 单元测试** | `npm test`（`vitest run`） | **PASS** | **`112/112` 测试文件、`722/722` 用例全绿**（含新增 `tests/communication-confirmations.test.ts` `7/7` 与 `tests/dsh-cordis-adapter.test.ts` `7/7`） |
| **独立进程超时终止测试** | `npx vitest run tests/cli-timeout-termination.test.ts` | **PASS** | **`1/1` 文件、`9/9` 用例全绿** |
| **全量 Golden Eval** | `npm run eval` | **PASS** | **`130/130`（100%）** — 含 **`E-433-01..06` `6/6` PASS**、**`E-430-01..08` `8/8` PASS**、**`E-404` `10/10` PASS**、**`E-387` `8/8` PASS**；Schema 合法率 `100%`、原文溯源 `100%`、越权拦截 `100% / 100% / 100%` |
| **北森个人 Web Offer 测试** | `node --test skills/beisen-offer/scripts/tests/beisen-offer.test.mjs` | **PASS** | **`7/7` 用例全绿** |
| **仓库安全审计** | `bash scripts/security-audit.sh` | **PASS** | **`0 findings`**（私钥/Tailscale IP/个人主目录路径/`root@IP`/令牌/提成原件零检出） |
| **工具数 & `@xs` 隔离守恒** | `ALL_RECRUITING_TOOL_NAMES` + `E-BS-09` / `E-430-08` / `E-433-06` | **PASS** | **严格 `59/59` 原生工具 & `@xs tools.deny = 59/59`**（`0` 新增顶层工具） |
| **路径、密钥与 PII 卫生检查** | 全量新增/修改代码、单测、Eval 与文档 | **PASS** | 零个人主目录路径、零密钥/凭据、零真实候选人 PII |

### 2.1 Item #433 Golden Eval (`E-433-01..06`) 逐项实测明细

| Eval ID | 验证场景 | 实测结果 | 耗时 | 实测摘要 |
| :---: | :--- | :---: | :---: | :--- |
| **E-433-01** | 结构化沉淀与无损持久合并 | **PASS** | `405ms` | 重同步简历 + 隔天附件归档 + 无补证二次评审后，2 条补证与交接画像 100% 保留，且零混入 `evidence` |
| **E-433-02** | 防幻觉与隐私脱敏双护栏 | **PASS** | `30ms` | 空原话 Zod 硬拒 + `grounding.ts` 剔除并记 `gaps`；手机/邮箱/身份证/微信 4 类全脱敏；`index.json` 与 `profile.json` 零明文 PII |
| **E-433-03** | 三通道推送全携带 `profile + reason` | **PASS** | `309ms` | HTTP 手动推 / Bot `recruit_zhiyu_push` / 宿主机定稿自动推 3 通道载荷均含完整 `profile` 与 `reason` 补证块且零 `chatContacts` |
| **E-433-04** | 10,000 字极限预算与标签零截断 | **PASS** | `110ms` | 9,800 字正文 + 6 条补证 + 跨岗 + 智联官方导出 PDF 合成后 `10000 <= 10000`，三段后缀 100% 零截断 |
| **E-433-05** | `@zp` 对话补录与隔离零退化 | **PASS** | `52ms` | `@zp` 主会话 `record_communication_confirmations` 合并落盘；`@boss`/`@xs`/外部钉钉/定时/汇报 5 类越权被未改动 `guard-policy.ts` 100% 硬拒 |
| **E-433-06** | 红线与零漂移总检 | **PASS** | `4ms` | 59/59 工具与 `@xs deny` 守恒，`@liepin`/`@job51`/`@beisen` 零触碰，桌面校准台冷蓝纯文本渲染零 XSS |

---

## 3. 严格 0-Byte 零触碰核验实证（`git diff 3031b63791db`）

经 `git diff 3031b63791db -- <paths> | wc -c` 逐项验证，以下路径全部严格 **`0 bytes` diff**：
- `packages/dsh-plugin-recruiting/src/host/guard-policy.ts`
- `packages/dsh-plugin-recruiting/src/host/services/commission-isolation.ts`
- `presets/skills/liepin-cli-manual/`、`presets/skills/51job-cli-manual/`、`presets/commission-bot.json`、`presets/sales-commission/`
- `packages/dsh-plugin-recruiting/vendor/recruiting-skills/`（本次零 CLI 协议改动，无需重建离线 `vendor/`）
- `patches/`、`services/relay-gateway/`、`apps/mobile/`
- `package.json`、`package-lock.json`、`packages/dsh-plugin-recruiting/package.json`、`packages/dsh-plugin-recruiting/package-lock.json`

`presets/bots-team.json` JSON 结构比对实证：
- `teamMetaUnchanged = true`
- `commonRulesUnchanged = true`
- `changedHandles = ["zp", "zhilian", "boss"]`
- `unchangedHandles = ["liepin", "job51", "beisen"]`

---

## 4. 结论

Item #433 Stage 3 Track B（`ciqtek-zhiyu-dsh`）已完成全部共享契约、宿主机防幻觉与留痕合并、3 条知遇推送通道、桌面校准台冷蓝回显 UI、5 处非猎聘提示词与手册更新、单测（`112/112` 文件 / `722/722` 用例 + 独立超时 `9/9`）及全量 Golden Eval（`130/130`）验证，全部门禁在 Node `v24.14.1` 下 100% 通过且零触碰边界严格达标，具备提交 **Gate 3 发布审批** 的全部条件。
