# ciqtek-zhiyu-dsh 工程硬红线（Worker 启动必读）

本仓是「知遇 AI 招聘 DSH 全栈主仓」（桌面招聘插件 `packages/dsh-plugin-recruiting`、DSH 极薄补丁 `patches/`、多 HR 公网网关 `services/relay-gateway`、钉钉桥接 `services/dingtalk-bridge`、Flutter 双端 `apps/mobile`）。所有 Worker 改代码前必须严守以下 9 条硬红线：

## 1. 热更 `bin/` 不可变禁区（防静默回滚）
- 现网签名 `.app`（`d737ce5`）启动时由 `scripts/bootstrap-hr-desktop.mjs` 逐字节校验 `bin/desktop-startup.mjs` 与 `bin/schedule-rebind.mjs`；**纯插件热更严禁改动或向远端同步 `bin/`**（否则下次启动触发 `copyPackageClean` 静默回滚整插件至 `d737ce5`）。
- 仅在重打签名 `.app`/DMG 时允许改动 `bin/`，并同步放宽 `bootstrap-hr-desktop.mjs` 逐字节校验。
- 本地挂载 `scripts/mount-plugin-into-dsh.sh` 默认保留已有 `bin/`，切勿无故传 `--include-bin`。

## 2. DSH 干净重启与 `TMPDIR` 铁律
- 重启本机或远端 DSH **必须统一经 `bash scripts/launch-dsh-clean.sh`**，严禁在 Orca Worker/沙盒内仅设 `DARWIN_USER_TEMP_DIR` 裸跑 `open -a`（否则继承短命 `/tmp/oacp-*` 失效后触发 `WORKSPACE_PROBE_FAILED`）。
- `src/host/**` 严禁把裸 `os.tmpdir()` 直接作为子进程 `cwd`（ESLint 已静态封禁），统一走 `src/host/services/safe-temp-dir.ts` 的 `resolveSafeProbeCwd()` / `resolveSafeTempDir()`。

## 3. 测试与评测零污染红线
- Vitest 与 `eval/run-eval.mjs` 必须在 `os.tmpdir()` 隔离 `HOME`/`XDG_*` 下运行；`ConfigStore` 在 `VITEST=true` 时拒绝非临时目录。
- `tests/vitest-global-setup.ts` 已内置宿主机零变动哨兵：测试前后真实 `~/.local/state/{boss,zhilian,liepin,51job}-operations/session.json` 与 `~/.local/share/zhiyu-workbench/.workbench/talent-pool/index.json` 必须 100% 字节不变。

## 4. 引擎三铁律（严禁退回过严防御）
- **单笔不明只跳单人、永不锁整号**：网络超时或结果不明的外发只隔离该候选人本人（永不重发），严禁将整个平台账号置 `write_blocked` 或阻断后续任务；账号级硬拦严格仅保留活 PID 并发锁与官方风控/验证码/未登录。
- **寻聘轮次纯目标驱动**：严禁给寻聘轮次加人为总时长上限（如 20 分钟），不得以耗时到点假报「本轮达标」早退；收件耗时不挤压新寻源，同轮内收件已清不过期。
- **平台内嵌页零问题展示**：BOSS/智联/猎聘/51job 内嵌页禁止展示锁告警、排障条或一键恢复按钮，异常统一收口至 Bot 对话；严禁反向将协议 Cookie 写入浏览器分区（`cookies.set` / `setCookies` 已由 ESLint 静态封禁）。

## 5. 工具隔离、Schema 与多租户零泄漏
- 增删任意 `recruit_*` 工具，必须同步更新 `src/host/services/commission-isolation.ts`（`ALL_RECRUITING_TOOL_NAMES`）、`scripts/setup-recruiting-bots.mjs`（`FALLBACK_ALL_RECRUITING_TOOL_NAMES`）、`@xs tools.deny` 及严格 `outputSchema`（保持 100% 对齐，当前 **59/59**）。
- 非国仪域名 `zhiyuOrigin` 默认隐藏并 403 封禁北森与销售提成，严禁泄漏国仪禁词、CAS Key 或销售提成政策原件（`scripts/security-audit.sh` 必须 0 发现）。

## 6. 上帝文件瘦身红线
- 4 个超巨型宿主文件（`dsh-plugin.ts`、`node-cli-runner.ts`、`tools.ts`、`channel-coordinator.ts`）进入“只减不增”治理：单次改动禁止向任一巨型文件净增 `>150` 行新功能块，新能力或复杂修复必须拆分独立 service 模块并配单测。

## 7. 双仓联动与 `cli-runtime` 对齐
- 涉及上游 `recruiting-skills` 协议改动，必须同轮运行 `node scripts/bundle-recruiting-cli.mjs` 对齐内嵌 `vendor/recruiting-skills/` 并跑通契约测试，禁止遗留“Phase 2C 事后对齐”。
- 宿主 `resolveActiveRecruitingSkillsPathSync` 优先读取 `~/.local/share/zhiyu-workbench/.workbench/cli-runtime/recruiting-skills` 且重启不自动同步 `vendor/`；向 HR 机发 CLI 变更时必须同时刷新 `cli-runtime` 并校验 commit 一致。

## 8. 上下文守卫禁止盲扫（防误杀正常会话）
- `guard-policy.ts` / `dsh-plugin.ts` 判定外部 `[DINGTALK_HM_SESSION]` 或自动回合时，**严禁对整份 `session.log`/`AGENTS.md`/`tool/result` 做裸 `.includes('[DINGTALK_HM_SESSION]')` 盲扫**（ESLint 已静态封禁），必须锚定当前未结束回合的结构化入站信封，并通过 `tests/guard-corpus-replay.test.ts` 全量脱敏语料回放。

## 9. 提交与发布前必跑门禁
```bash
# 常规热更提交前（默认 --mode hotfix-dist --fast，耗时 <= 60s）
node scripts/pre-release-gate.mjs --mode hotfix-dist --fast

# 重大改动 / 发版前全量门禁
node scripts/pre-release-gate.mjs --mode hotfix-dist --full
npm --prefix packages/dsh-plugin-recruiting run eval

# 仅重打签名 DMG（有意改 bin/ 时）
node scripts/pre-release-gate.mjs --mode full-dmg --full
```
- 优先使用 Node `v24.14.1`（或 DSH 内置 Node 24）；严禁未过门禁直接提交或 `git push`；严禁跨租户操作远端机或对活跃 CLI `kill -9`。
