# JD 画像校准台（Calibration Studio）— 发布检查单（Stage 5 / Gate 3）

> 本检查单用于 **Gate 3 发布审批**。未经主人明确批准，不推送团队公开仓 `ciqtek-aitea/ciqtek-zhiyu-dsh`，也不覆盖本机正在运行的 DSH Desktop 插件包。

---

## 1. 发布范围与交付物

1. **核心代码变更（`packages/dsh-plugin-recruiting`）**：
   - 统一主画像数据模型与版本回滚（`src/shared/types.ts`、`src/shared/schemas.ts`、`src/host/services/job-prompt-store.ts`）；
   - AI 纠偏反哺修订引擎（`src/host/services/job-prompt-generator.ts`、`POST /api/recruiting/job-prompts/calibrate`、`POST /api/recruiting/job-prompts/:jobKey/rollback`）；
   - 候选人纠偏标注全链路持久化（`config-store.ts`、`capture-batch-store.ts`、`talent-pool-store.ts`、`http-api.ts`）；
   - Bot 工具自动装配（`src/host/tools.ts` `recruit_job_prompt_get` 保持 100% 向下兼容）；
   - 校准台界面重构组件（`src/client/lib/calibration-utils.ts`、`CalibrationBar.tsx`、`CalibrationDiffDrawer.tsx`、`ReviewWorkbench.tsx`、`RecruitingReviewTab.tsx`）；
   - 新增单测 `tests/calibration-studio.test.ts`（C01–C06）与 Golden Eval `E09`。
2. **仓库与本机同步计划（待 Gate 3 批准后执行）**：
   - 个人私有仓（`origin`：`zhupeng0812-pixel/ciqtek-zhiyu-dsh`）：本次 Gate 3 提交前已推入待审；
   - 团队公开仓（`team`：`ciqtek-aitea/ciqtek-zhiyu-dsh`）：**待 Gate 3 批准后推送**；
   - 本机运行中的 DSH 招聘插件（若需要立即在桌面端试用）：将新版构建产物同步/更新到本机 DSH 插件目录并提示重启 DSH 生效。

---

## 2. 环境变量与安全核查

- **新增环境变量**：无（完全复用 DSH 原生模型服务，零新 API Key、零新外部依赖）。
- **零泄露审计**：`bash scripts/security-audit.sh` 实测 `0 findings`，无个人路径、内部 IP 或凭据残留。

---

## 3. 回滚方案

1. **数据零破坏**：`job-prompts.json` 与 `rounds/*.json` 均为向下兼容可选字段扩展；如需回滚代码，直接 `git revert` 并重新 `npm run build` 即可无损恢复原审阅台，历史已保存的主画像正文与候选人数据不丢失。
2. **单岗位提示词回滚**：校准台「版本历史」标签内置一键无损回滚至任意历史版本 `v1..vN`。
