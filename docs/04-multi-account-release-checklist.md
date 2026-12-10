# 四平台原生多账号支持（Item #161）— Gate 3 上线发布与回滚检查清单

- **适用版本**：Item #161（M1 `RECRUITING_STATE_ROOT` 四平台状态根隔离 + M2 Electron 多分区与安全清理补丁 + M3 Host 双键化/单 Bot 路由/方案 A 独立 JD/5 项产品防呆 + M4 极简切号 UI）
- **基线环境**：macOS arm64 / Node `v24.14.1` / `pnpm@11.28.5` / 上游 `deepseek-harness` (`da0d9842537f4ce472691d53ad9467eaa5a0b0a8`)

---

## 1. 变更影响面与零风险声明

- **生产服务器 / DNS / 网关 / 数据库**：**零改动**（纯本地桌面客户端 + 本地插件 Host + 本地 CLI 运行时改动，不涉及知遇后端、北森 OpenAPI、WSS 中继服务器或任何 DNS/防火墙配置）。
- **密钥与凭据安全**：**不涉及任何密钥写入、分发或变更**；OneID / 平台 Cookie 仍严格遵循 Browser → Protocol 单向只读与 `0700`/`0600` 本地私密权限；零反向 `cookies.set`。
- **老用户升级兼容性（零重登）**：
  - 既有单账号用户升级后，`channelAccounts` 为空时自动无损合成为 `default` 主槽位；
  - 精确沿用原 Electron 分区（`persist:dsh-recruit-{liepin,boss,zhilian,51job}`）、原 `hrWorkspace`、原会话文件与原 `localStorage` URL 记忆键；
  - 既有 `TalentPoolStore`（`${platform}:${uid}`）与 `JobPromptStore`（原 key）100% 向前兼容，无需迁移、无需重新扫码登录。
- **提成隔离基线**：`@commission` / `@xs` 的 `tools.deny` 已同步升级至 **40/40**（含 `recruit_channel_accounts`），`persist:dsh-commission` 严禁快照与分区清理。

---

## 2. 合流与发布顺序（严格按序执行）

### 步骤 1：合流 M1（`recruiting-skills` 仓库）
- [ ] 在 `recruiting-skills` 确认分支 `feat-multi-account-state-root`（commit `63de94d5`）全量测试 1298/1298 通过。
- [ ] 将 `feat-multi-account-state-root` 合并至 `cli-dev` / `main` 并推送对应远端分支。
- [ ] 记录合并后的 `recruiting-skills` 目标 commit SHA。

### 步骤 2：合流 M2~M5（`ciqtek-zhiyu-dsh` 仓库）并同步 vendor CLI
- [ ] 将 `zhupeng0812-pixel/feat-multi-account-dsh` 合并至本地 `main`。
- [ ] 更新 `ciqtek-zhiyu-dsh` 中的内置 vendor CLI（指向步骤 1 合流后的 `recruiting-skills` 版本），执行一次完整构建与回归校验：
  ```bash
  export PATH="$HOME/.nvm/versions/node/v24.14.1/bin:$PATH"
  (cd packages/dsh-plugin-recruiting && npm run build && npm run lint && npx vitest run && node eval/run-eval.mjs)
  bash scripts/security-audit.sh
  ```
- [ ] 确认上述 5 项全部绿灯（0 warning、27/27 eval、0 findings）后，按团队发布规范推送 `origin/main` 与 `team/main`。

### 步骤 3：备份本机现役 App 并重编 unsigned macOS arm64 `DeepSeek Harness.app`
- [ ] **先备份本机现役应用**（绝不覆盖无备份）：
  ```bash
  mkdir -p ~/Applications-Backup
  cp -a "/Applications/DeepSeek Harness.app" "~/Applications-Backup/DeepSeek Harness.app.pre-multi-account-$(date +%Y%m%d-%H%M%S)"
  ```
- [ ] 清理本地 `upstream/deepseek-harness` 工作树至锁定 HEAD (`da0d9842537f4ce472691d53ad9467eaa5a0b0a8`) 并套用更新后的桌面补丁（因新补丁已纳入 `apps/desktop/tests/browser-guests.spec.ts`，若存在旧未跟踪文件需先移除）：
  ```bash
  DSH_UPSTREAM_DIR="${DSH_UPSTREAM_DIR:-./upstream/deepseek-harness}"
  git -C "${DSH_UPSTREAM_DIR}" checkout -- .
  rm -f "${DSH_UPSTREAM_DIR}/apps/desktop/tests/browser-guests.spec.ts"
  bash scripts/apply-dsh-patch.sh "${DSH_UPSTREAM_DIR}"
  ```
- [ ] 在 Node `v24.14.1` + `pnpm@11.28.5` 下重编 unsigned macOS arm64 `DeepSeek Harness.app` 并替换 `/Applications/DeepSeek Harness.app`（同时确认 `~/.dsh` 配置与既有账号分区数据未被清空）。

### 步骤 4：本机重启与真机冒烟验绿
- [ ] 退出旧版 `DeepSeek Harness.app` 并启动新版 App。
- [ ] **老账号零重登核验**：打开左侧猎聘 / BOSS / 智联 / 51job / 北森 / 知遇，确认既有登录态直接在线、左下角仍为 4 个平台格、旧审阅记录与 JD 画像完整可见。
- [ ] **双账号扫码隔离核验**（以 BOSS 或猎聘为例）：
  1. 点击顶部 `+ 添加账号` 新增副号槽位，扫描**不同真实招聘账号**二维码 → 确认默认占位名自动展示为真实姓名、双号同时绿灯在线、切号页面状态保活不刷新。
  2. 尝试用**同一真实招聘账号**在副号槽位重复扫码同步 → 确认弹出 `DUPLICATE_PLATFORM_ACCOUNT` 友好阻断横幅。
  3. 触发主号执行 AI 筛选任务 → 确认主号显示锁屏遮罩期间，切至副号网页可 100% 自由交互，且双号可同时并行跑任务不冲突。
  4. 对话中不指定账号直接要求 `@zp` 向未知候选人打招呼 → 确认 Bot 零外发并反问确认具体账号；对已入池候选人要求查历史 → 确认自动 `candidate_owner` 原号回聊。
  5. 打开 JD 校准台，确认两账号同名岗位独立拆行显示 `平台·账号` 微标与二级账号筛选条，独立编辑互不覆盖。
  6. 在审阅台勾选副号候选人推知遇，确认推送来源为真实 `平台 · 账号`（非 `liepin-account`）。
  7. 确认空闲副号移除时弹出二次确认并安全清理该副号 Cookie 分区，同时历史人才库留痕完整保留。
  8. 确认 `@xs` 提成专员仍保持 40/40 招聘工具全拒绝，无法越权调用 `recruit_channel_accounts`。

---

## 3. 回滚步骤（任一环节异常可在 2 分钟内无损回滚）

1. **应用层回滚（桌面端 App）**：
   - 退出新版 `DeepSeek Harness.app`；
   - 从 `~/Applications-Backup/` 恢复备份的旧版 `DeepSeek Harness.app` 至 `/Applications/DeepSeek Harness.app` 并重启。
   - **数据安全性**：老用户的 `default` 分区（`persist:dsh-recruit-{platform}`）、原 `hrWorkspace`、原 `session.json`、原 `job-prompts.json` 与 `talent-pool` 默认主键均未被破坏；副号目录仅位于新增的 `<hrWorkspace>/accounts/` 与 `~/.local/state/<platform>-operations/slots/`，回滚旧版后自动忽略且不丢数据。
2. **代码与补丁回滚**：
   - 上游 Electron 补丁：`git -C <upstream>/deepseek-harness apply --reverse patches/dsh-desktop-recruiting-bridge.patch`（或恢复至上一稳定提交的补丁版本）。
   - 插件与 CLI：`git revert` 对应合并提交，无需执行任何数据库降级脚本。
