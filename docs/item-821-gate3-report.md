# Item #821 — 方案 A+（在招 JD 自动带入校准台起草初版）Gate 3 验收报告

> 状态：已完成本地开发、单测、关联回归、预发布硬门禁与本地提交（**未 push，未触碰任何本机或远端运行态 DSH / HR 设备 / 外部租户设备**）  
> 依据方案：`docs/auto-draft-from-live-jd-plan.md`（方案 A+）

---

## 1. 交付摘要

1. **新增独立服务 `packages/dsh-plugin-recruiting/src/host/services/live-job-description-service.ts`**：
   - 四平台单岗只读 JD 解析与字典码翻译：
     - **BOSS 直聘**（`recruit-boss job description`）：`degree` / `experience` 字典码转可读中文、月薪/薪数格式化、PII 与外链脱敏、`2,600` 字上限裁剪；
     - **智联招聘**（`recruit-zhilian job detail`）：HTML 去标签净化、`compoundJob` 学历/经验字典码与月薪/城市提取；
     - **猎聘**（`recruit-liepin job template`）：`sourceForm` 正文、`choices.educationLevels` + 统招标识翻译；共享岗（`JOB_OWNERSHIP_UNVERIFIED`）与非普通岗（`LIEPIN_JOB_TYPE_UNSUPPORTED`）单岗隔离并 10 分钟负缓存，**绝不锁整号**；
     - **前程无忧（51job）**：零网络直接返回结构化 `{ descriptionAvailable: false, unavailableCode: 'PLATFORM_JD_TEXT_NOT_YET_SUPPORTED' }`；
     - **内部租户北森只读补源**：严格门禁 `configStore.getEnableBeisenSync() === true`，按精确岗位名查询在招职位（`GetJobList` / `GetJobAdList`）且**仅在唯一精确命中时生效**；外部租户 0 调用跳过。
   - **本地持久化缓存与防风控保护**：
     - 0600 原子写入 `<workbenchDir>/cache/live-job-descriptions.json`（Vitest 自动隔离在 `os.tmpdir()`）；
     - BOSS/智联 12 小时 TTL、猎聘 24 小时 TTL、确定性不可用 10 分钟负缓存、`refresh` 5 分钟单岗冷却、同键并发 Single-Flight 合并；
     - 健康前置门禁（`logged_out` / `intervention_required` / `manual_human_takeover` / 禁用平台 0 网络跳过）；复用 `ChannelSessionCoordinator.runWithPlatformMutex` 单账号串行与交互场景有界软排队（超 8s 直接降级且取消未启动任务，绝不抢占在跑寻源）。
2. **薄接线扩展既有 `recruit_channel_jobs`（工具总数严格保持 59/59）**：
   - `node-cli-runner.ts`：新增白名单只读方法 `channelJobDescription`（仅允许 `boss: job description`、`zhilian: job detail`、`liepin: job template` 3 条只读子命令，始终强制注入 `RECRUITING_DISALLOW_BOT_JOB_WRITE=1`）；
   - `tools.ts` & `dsh-plugin.ts`：新增可选参数 `jobId`、`includeDescription`、`refreshDescription`；传 `includeDescription: true` 缺 `jobId` 硬拒绝 `JOB_ID_REQUIRED_FOR_DESCRIPTION`（防批量扫全岗）；单岗模式返回 `<= 4KB` 且附带该岗既有校准台提示词状态，默认列表模式保持 Item #817 `<= 3.8KB` 紧凑返回不变；外部钉钉 `[DINGTALK_HM_SESSION]` 仅 `jd_clarify` 场景放行 `includeDescription: true`。
3. **升级 `POST /api/recruiting/job-prompts/generate` 自动带入在招 JD 起草**：
   - 扩展 `generateJobPromptInputSchema` 与 `JobPromptGenerateRequest` / `JobPromptGenerateResponse`（可选 `accountId`、`refreshLiveJd` 与向后兼容 `jdSource`）；
   - 未传 `jobId` 或 `platform === 'all'` 时按「本地新鲜缓存优先 → 支持正文且健康在线 → `boss > zhilian > liepin > 51job`」**仅选 1 个主源**只读拉取（不并发扫全平台），缺失时内部租户再尝试北森唯一精确匹配；
   - 注入真实 JD 作为权威事实源并叠加 Item #803 完整度兜底（确保 `assessJobPromptQuality` 通过：`>= 200` 字 + 核心硬门槛 + 排除项引导）；拉取不可用时平滑降级绝不阻塞生成。
4. **方案 A+ 桌面校准台静默透传（零新增按钮、零布局变化）**：
   - `CalibrationDiffDrawer.tsx`（+6 行）与 `JobPromptsModal.tsx`（+5 行）调用 `generateJobPrompt` 时静默透传当前选中岗的 `jobId` / `accountId`，并在现有 `infoMsg` / `statusMessage` 状态条展示 `jdSource.summaryZh`。
5. **提示词与手册极简同步**：
   - 精简更新 `calibration-truth-gate.ts` 的 `actionCueZh` 及 `presets/skills/zp-dispatch-playbook/SKILL.md`（+0 净行），引导 `@zp` 在缺校准台标准或 HR 要求建初版时直接调 `recruit_channel_jobs({ platform, jobId, includeDescription: true })` 一步起草并经 `recruit_job_prompt_save(..., calibrationStatus: "draft")` 落草稿请确认。

---

## 2. 预发布硬门禁与关联回归验证结果

### 2.1 预发布硬门禁（`node scripts/pre-release-gate.mjs --mode hotfix-dist --fast --strict-bloat`）

| 序号 | 门禁项 | 结果 | 精确数据 |
| :---: | :--- | :---: | :--- |
| 1 | Build（`tsc -p tsconfig.build.json` + Vite client）+ ESLint + Security Audit | **PASS** | `dist/client.js` (1147.5 kB) + `dist/recruiting.css` (150.3 kB)；ESLint **0 errors / 0 warnings**；`security-audit.sh` **0 findings** |
| 2 | `bin/` 不可变禁区与 `mount-plugin-into-dsh.sh` 守卫 | **PASS** | `bin/desktop-startup.mjs` & `bin/schedule-rebind.mjs` **0 字节 diff** |
| 3 | `vendor/recruiting-skills` 检查 | **PASS** | 干净 worktree 跳过（`vendor/` 未触碰、未变动） |
| 4 | `@xs` 工具隔离与 Schema 对齐 | **PASS** | **59/59** 招聘工具一致，`@xs tools.deny = 59/59`，`registeredSpecsVerified=true` |
| 5 | Vitest Fast Gate（10 核心套件 + 6MB 性能 + 语料回放 + 外部租户隔离 + 宿主机哨兵） | **PASS** | **10/10** 测试文件、**84/84** 用例全通过，宿主机真实 `session.json` 与 `talent-pool/index.json` 0 字节变动 |
| 6 | 上帝文件净增红线（`--strict-bloat`，阈值 `< +150` 行） | **PASS** | 全部满足（见下表） |

**总门禁结论**：**6/6 ALL CHECKS PASSED**（23.97s，Node `v24.14.1`）。

### 2.2 四大上帝文件净增核验（vs `origin/main`）

| 文件 | 新增 / 删除 | 净增行数 | 红线状态（`< +150`） |
| :--- | :---: | :---: | :---: |
| `packages/dsh-plugin-recruiting/src/host/dsh-plugin.ts` | `+48 / -1` | **`+47`** | PASS |
| `packages/dsh-plugin-recruiting/src/host/services/node-cli-runner.ts` | `+55 / -0` | **`+55`** | PASS |
| `packages/dsh-plugin-recruiting/src/host/tools.ts` | `+101 / -2` | **`+99`** | PASS |
| `packages/dsh-plugin-recruiting/src/host/services/channel-coordinator.ts` | `+0 / -0` | **`+0`** | PASS |

### 2.3 新增单测与关联回归（Vitest 精确通过数）

共运行 **11 个测试文件，101/101 用例全部 PASS**（0 失败、0 跳过）：

- 新增 `tests/live-job-description-service.test.ts`：**6/6 PASS**
- 新增 `tests/channel-jobs-description.test.ts`：**3/3 PASS**
- 新增 `tests/job-prompt-generator-live-jd.test.ts`：**3/3 PASS**
- 关联回归：
  - `tests/mobile-job-prompts-bridge.test.ts`：**5/5 PASS**
  - `tests/item-817-bot-destupidify.test.ts`：**8/8 PASS**
  - `tests/item-816-boss-recovery-lock.test.ts`：**6/6 PASS**
  - `tests/item-803-standard-5step-pipeline.test.ts`：**11/11 PASS**
  - `tests/item-671-external-tenant-isolation.test.ts`：**7/7 PASS**
  - `tests/item-573-calibration-diff-job-isolation.test.ts`：**28/28 PASS**
  - `tests/calibration-studio.test.ts`：**12/12 PASS**
  - `tests/item-238-ux-and-zp-soul.test.tsx`：**12/12 PASS**

---

## 3. 严格零触碰白名单核验

以下路径均经 `git diff` / `git status` 实测确认 **0 字节改动**：

- `packages/dsh-plugin-recruiting/bin/desktop-startup.mjs` — **0 字节 diff**
- `packages/dsh-plugin-recruiting/bin/schedule-rebind.mjs` — **0 字节 diff**
- `packages/dsh-plugin-recruiting/vendor/recruiting-skills/` 与上游 `recruiting-skills` 仓库 — **0 字节 diff**
- `apps/mobile/` — **0 字节 diff**
- `services/relay-gateway/` — **0 字节 diff**

---

## 4. 未验证边界（如实声明）

1. 本次全部测试基于离线合成载荷与隔离临时目录完成，**尚未在真实登录的 BOSS / 智联 / 猎聘 / 北森线上账号及运行态 DSH 桌面端进行实时 E2E 联调**（按 Gate 3 要求严禁触碰运行态环境）。
2. **前程无忧（51job）** 在 Phase 1 明确降级返回 `PLATFORM_JD_TEXT_NOT_YET_SUPPORTED`（不发无效网络请求）；如需支持 51job 正文，须在 Phase 2 使用真实账号只读回放 `mall-portal/job/opr/get_info` 后走双仓联动补齐。
3. **猎聘共享岗位与非普通社招岗位**受上游 `recruit-liepin job template` 所有权/类型校验限制，Phase 1 单岗隔离优雅降级（不锁整号）；如需支持共享岗读取或降低 3 步请求开销，归入 Phase 2 上游轻量化只读命令优化。
4. 尚未执行 `git push` 及远端热更挂载，待审核放行后再推进上线与实机核验。
