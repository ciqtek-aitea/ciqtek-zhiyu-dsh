# JD 画像校准台（Calibration Studio）— 验证报告（Stage 4）

- **项目仓库**：`ciqtek-zhiyu-dsh`（模块：`packages/dsh-plugin-recruiting`）
- **对应文档**：[01-calibration-studio-prd.md](./01-calibration-studio-prd.md) · [02-calibration-studio-tech-spec.md](./02-calibration-studio-tech-spec.md)
- **验证日期**：2026-12-08

---

## 1. 工程与自动化验证总览

| 验证项 | 执行命令 | 实测结果 | 备注 |
| :--- | :--- | :--- | :--- |
| **TypeScript + 前端构建** | `cd packages/dsh-plugin-recruiting && npm run build` | **PASS** | 产出 `dist/client.js` (333.3 kB) + `dist/recruiting.css` (87.4 kB) |
| **ESLint 静态检查** | `cd packages/dsh-plugin-recruiting && npm run lint` | **PASS**（0 errors, 0 warnings） | `--max-warnings 0` 严格模式通过 |
| **单元与集成测试** | `cd packages/dsh-plugin-recruiting && npm test` | **PASS**（20 文件 / 115/115 通过） | 原有 109 条零回归 + 新增 C01–C06 校准闭环全绿 |
| **AI Golden Eval** | `cd packages/dsh-plugin-recruiting && npm run eval` | **PASS**（9/9 通过：E01–E09） | Schema 100% / 原文溯源 100% / 越权拦截 100% |
| **网关回归测试** | `cd services/relay-gateway && npm test` | **PASS**（2/2 套件通过） | G01–G05 + O01–O05 零回归 |
| **安全红线审计** | `bash scripts/security-audit.sh` | **PASS**（0 findings） | 无密钥、无个人路径、`.secrets/` 未入库 |

---

## 2. 核心验收用例明细（C01–C06 & E09）

- **C01（统一主画像 + 四平台检索词自动装配）**：`JobPromptStore.upsert(platform='all')` 与 `recruit_job_prompt_get` 针对猎聘 / BOSS / 智联 / 51job 四平台均自动拼接「通用主画像 + 该平台补充检索关键词」，不串平台，并透传 `calibrationStatus` 与 `version`。
- **C02（历史旧数据零破坏兼容）**：读取不含新字段的旧版按平台分条 `job-prompts.json` 零报错、零丢失，正常命中并支持平滑升级为主画像。
- **C03（版本号递增与无损回滚）**：保存修订 `v1 → v2 → v3` 自动归档快照；调用 `rollback(jobKey, 1)` 生成 `v4` 且正文恢复为 `v1`，保留全部历史快照不丢记录。
- **C04（候选人纠偏标注与指标统计）**：`PATCH /api/recruiting/rounds/:id/candidates/:uid` 冻结 `aiDecision`，将 `humanVerdict`（认同/误报/漏报）与 `calibrationNote` 持久化同步至 round / batch / talentPool，`computeCalibrationMetrics` 准确计算一致率、误报数与漏报数。
- **C05（一键纠偏反哺 Diff + HITL 防护 + 负向兜底）**：`POST /api/recruiting/job-prompts/calibrate` 在传参前自动脱敏手机号/邮箱，返回结构化 `revisedPrompt + changeSummary + suggestedPlatformKeywords`，且**绝不自动改写磁盘**；模拟畸形 LLM 输出时返回 `502`，已保存主画像完好无损。
- **C06（逐行 Diff、Bot 移交指令与 UI SSR 渲染）**：`computeLineDiff`、`buildBotHandoffCommand` 及 `CalibrationTopStrip` / `CandidateCalibrationBar` / `CalibrationDiffDrawer` 渲染全部通过。
- **E09（Golden Eval 校准闭环）**：端到端验证 HITL 预览不写盘、人工确认升版定稿、Bot 工具自动装配目标平台关键词以及无损回滚。

---

## 3. 尚未验证项（待 Gate 3 同步安装至本机 DSH 桌面端后真机点击验收）

- **未验证**：在您本机正在运行的 DSH Desktop 中热更新/重装新版 `@ciqtek/dsh-plugin-recruiting` 后，使用真实 DSH LLM 执行一次「纠偏生成 Diff → 确认生效 → 定稿移交 `@zp`」的真机点击走查（待 Gate 3 批准同步到本机运行环境及公开仓后验收）。
