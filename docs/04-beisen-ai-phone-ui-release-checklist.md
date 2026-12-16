# Stage 5 发布检查单（Gate 3）：北森 AI 电话双端工作台与自动回读闭环（Item #347）

> **审批门禁声明**：本检查单用于 **Gate 3 发布审批**。在主人明确批准 Gate 3 之前，**严禁**执行 `git push`（私有仓或团队公开仓）、**严禁**对任何 HR Mac 执行桌面端热挂载部署、**严禁**向公网网关发布移动端 APK/IPA，且全程冒烟核验保持 **0 真实外呼**。

---

## 1. 发布基线与受控范围

| 核对项 | 当前状态 | 说明 |
| :--- | :--- | :--- |
| **功能分支** | `zhupeng0812-pixel/feat-beisen-ai-phone-ui-347` | 严格线性基于 `main @ 3097983b` |
| **本地提交区间** | `3097983b..HEAD`（5 个原子提交：M1 / M2 / M3 / M4 / Pre-Gate-3 Polish & Stage 5） | 全部为本地提交，尚未推送远端 |
| **受保护目录 Diff** | `git diff --stat 3097983b..HEAD -- patches services` = **`0 bytes`** | 零改动 DSH 补丁层与公网中继网关源码 |
| **新增环境变量 / 密钥** | **无（0 项）** | 100% 复用既有北森个人 Web 会话、既有 Owner Peer 鉴权、既有 OneID 与 `RecruitingMobileBridge` |
| **Bot 工具 & `@xs` 隔离** | **0 新增 Bot 工具；`@xs tools.deny` 维持 `58/58`** | 新增 `[BEISEN_PHONE_READBACK_NOTIFY]` 进入 `AUTOMATED_TURN_MARKER_PATTERNS`，并在 `SpecialistBlockerWatcher` 中显式忽略，杜绝误触发与防死循环 |
| **桌面端版本号 / 包** | `@ciqtek/dsh-plugin-recruiting`（纯插件包热挂载） | 双视图切换内嵌于现有北森 Tab 顶栏，0 新增左侧菜单图标 |
| **移动端版本号** | `apps/mobile/pubspec.yaml`: `1.2.7+14` → **`1.2.8+15`** | 必须由同一合并后 `main` 提交同步构建 Android APK + iOS IPA 并原子发布 |

### 前置阶段门禁全量对齐
- [x] **Gate 1 PRD**：`docs/01-beisen-ai-phone-ui-prd.md`（已获批）
- [x] **Stage 1.5 UI/UX 规范**：`docs/01.5-beisen-ai-phone-ui-spec.md` & `docs/prototype-beisen-ai-phone/index.html`（`bot:UI设计师-Gemini` 唯一主笔，已获批）
- [x] **Gate 2 Tech Spec & Eval**：`docs/02-beisen-ai-phone-ui-tech-spec.md`（已获批）
- [x] **Stage 4 三层验证**：`docs/03-beisen-ai-phone-ui-verification-report.md`（Node `v24.14.1` 工程/单测/Golden Eval `98/98` + Flutter `analyze` & 360px 零溢出 + Orca 真实打包组件浏览器 E2E 全绿）
- [x] **Stage 4 Visual QA + 体验打磨**：`docs/03.5-beisen-ai-phone-visual-qa.md`（`bot:UI设计师-Gemini` 判定 **`PASS_WITH_MINOR`**，0 项 P0 阻断；并在 Gate 3 前顺手收口了 P1-1 ~ P1-4 及 P2 抽屉折叠优化，未改动全局 `tokens.css`）

---

## 2. 桌面端发布计划（待 Gate 3 批准后执行）

### 2.1 Git 合入与双仓同步（仅在 Gate 3 批准后）
```bash
# 1. 确认受保护目录仍为 0 字节且安全审计 0 findings
git diff --stat 3097983b..HEAD -- patches services
bash scripts/security-audit.sh

# 2. Fast-Forward 合入 main 并双推（个人仓 origin + 团队仓 team）
git checkout main
git merge --ff-only zhupeng0812-pixel/feat-beisen-ai-phone-ui-347
git push origin main
git push team main
```

### 2.2 桌面端推广策略（二选一，供 Gate 3 拍板）
- **方案 A（灰度优先，推荐）**：先对本机 Mac（`hr-zhupeng-mac`）执行纯插件热挂载与实机冒烟，确认北森网页保活、AI 电话台账只读回读与 `@beisen` 自动推送一切正常后，再按顺序向其余 5 台国仪 HR Mac 逐台热挂载。
- **方案 B（6/6 全量串行直连热挂载）**：从 `hr-zhupeng-mac` 开始，经局域网直连逐台串行热挂载全部 6 台国仪 HR Mac；每台完成健康探活确认后再进入下一台，绝不并发覆盖。

### 2.3 单台 HR Mac 纯热挂载标准规程与零破坏红线
1. **构建前环境锁定**：严格使用 Node `v24.14.1` 构建 `packages/dsh-plugin-recruiting`（`npm --prefix packages/dsh-plugin-recruiting run build`）。
2. **热挂载前强制 `chmod 700` 备份**（确保 30 秒极速回滚）：
   ```bash
   TS="$(date +%Y%m%d-%H%M%S)"
   BACKUP_DIR="$HOME/.local/share/zhiyu-workbench/.workbench/backups/plugin-recruiting-${TS}"
   mkdir -p "$BACKUP_DIR"
   chmod 700 "$BACKUP_DIR"
   cp -a "$HOME/.dsh/profiles/desktop/plugins/ciqtek-dsh-plugin-recruiting/dist" "$BACKUP_DIR/dist"
   ```
3. **纯热挂载（严禁重装 DSH 或覆盖配置）**：
   ```bash
   bash scripts/mount-plugin-into-dsh.sh --profile desktop
   ```
   每台 HR Mac 必须原样保留以下运行态资产，**绝对不可覆盖或重置**：
   - Group A / Group B 隐藏招聘平台策略（本机 profile 平台配置）；
   - `cordis.patch.yml` 与 `~/.dsh/.credentials.yaml`；
   - BOSS 直聘运行态（含 `b459` 相关分区与会话状态）；
   - 传感机（`hr-chuangan-neo`）既有 `schedule.json` 与 `liepin-ledger.sqlite`；
   - `dshbots-relay.env` 与 `dshbots-mobile-devices.json`（手机免重扫）；
   - `@xs` `tools.deny` `58/58` 隔离策略与既有 `0600` `phone-ledger.json`（v2 严格向下兼容 v1）。
4. **洁净环境变量重启 DSH（Item #332 防过期 `TMPDIR`）**：
   ```bash
   # 先正常退出 DeepSeek Harness，再使用洁净启动器拉起（自动清除 stale TEMP/TMP 并使用 DARWIN_USER_TEMP_DIR）
   bash scripts/launch-dsh-clean.sh
   ```

### 2.4 桌面端 30 秒极速回滚方案
若任一 HR Mac 热挂载后出现异常：
```bash
# 退出 DeepSeek Harness 后还原最近的 chmod 700 备份 dist/
rm -rf "$HOME/.dsh/profiles/desktop/plugins/ciqtek-dsh-plugin-recruiting/dist"
cp -a "$BACKUP_DIR/dist" "$HOME/.dsh/profiles/desktop/plugins/ciqtek-dsh-plugin-recruiting/dist"
bash scripts/launch-dsh-clean.sh
```
- **数据零损失**：`phone-ledger.json`（`0600`）仅做可选字段追加，`phone-templates-cache.json`（`0600`）为只读缓存，回滚旧版插件无需任何数据迁移。

---

## 3. 移动端同步发版计划（`1.2.7+14` → `1.2.8+15`，待 Gate 3 批准后执行）

> **双端同步原则**：Android APK 与 iOS IPA 必须从合入后的**同一个 `main` Commit** 签发构建，并通过 `scripts/publish-mobile-release.sh` **单次原子发布**，确保公网网关 `version.json` 双平台同步升级至 `1.2.8+15`，避免跨平台版本分裂。

### 3.1 同 Commit 构建签名包（`apps/mobile`）
```bash
cd apps/mobile
# 核对 pubspec.yaml 版本号为 1.2.8+15 且静态检查与测试全绿
grep '^version:' pubspec.yaml
flutter analyze
flutter test test/beisen_ai_phone_test.dart test/recruiting_calibration_test.dart test/zhiyu_webview_test.dart test/app_update_test.dart

# 1) 构建签名 Android Release APK（沿用既有公司发布 --dart-define 参数）
flutter build apk --release \
  --dart-define=AUTH_BASE_URL=https://zhiyu.ciqtek.com/dshbots-gw \
  --dart-define=ZHIYU_WEB_URL=https://zhiyu.ciqtek.com/m/

# 2) 构建签名 iOS Release IPA（使用既有 Xcode 导出配置 ExportOptions.plist）
flutter build ipa --release \
  --dart-define=AUTH_BASE_URL=https://zhiyu.ciqtek.com/dshbots-gw \
  --dart-define=ZHIYU_WEB_URL=https://zhiyu.ciqtek.com/m/
```

### 3.2 原子发布至公网网关（先 `--dry-run` 再实发）
```bash
# Step 1: 演练校验 SHA-256、版本号与合并后的 version.json（零上传）
bash scripts/publish-mobile-release.sh \
  --version 1.2.8 \
  --build 15 \
  --android-apk apps/mobile/build/app/outputs/flutter-apk/app-release.apk \
  --ios-ipa apps/mobile/build/ios/ipa/zhiyu_mobile.ipa \
  --ios-mode ota \
  --changelog "新增北森 AI 电话只读回读工作台、通话详情结构化摘要与时段一致性提醒、以及一键带脱敏上下文跳转 @beisen 跟进；保持「知遇」电脑离线 24x7 直连。" \
  --dry-run

# Step 2: 核对演练输出无误后执行原子发布（依赖本机 gitignored .secrets/mobile-release.env）
bash scripts/publish-mobile-release.sh \
  --version 1.2.8 \
  --build 15 \
  --android-apk apps/mobile/build/app/outputs/flutter-apk/app-release.apk \
  --ios-ipa apps/mobile/build/ios/ipa/zhiyu_mobile.ipa \
  --ios-mode ota \
  --changelog "新增北森 AI 电话只读回读工作台、通话详情结构化摘要与时段一致性提醒、以及一键带脱敏上下文跳转 @beisen 跟进；保持「知遇」电脑离线 24x7 直连。"
```

### 3.3 发版后双平台版本接口核验
```bash
curl -fsSL "https://zhiyu.ciqtek.com/dshbots-gw/app/version?platform=android"
# 期望: version="1.2.8", build=15, downloadUrl 与 sha256 非空

curl -fsSL "https://zhiyu.ciqtek.com/dshbots-gw/app/version?platform=ios"
# 期望: version="1.2.8", build=15, installMode="ota", manifestUrl 与 sha256 非空
```

### 3.4 移动端回滚至 `1.2.7+14`
1. 使用归档的 `1.2.7+14` 签名 APK 与 IPA 重新执行 `scripts/publish-mobile-release.sh --version 1.2.7 --build 14 ...`（或从网关 `RELEASE_REMOTE_DIR` 备份目录恢复 `version.json` 与 `manifest.plist`）；
2. 再次核验 `/app/version?platform=android` 与 `/app/version?platform=ios` 均回退为 `version=1.2.7, build=14`；
3. **跨版本兼容兜底**：若新版 App（`1.2.8+15`）连向尚未热挂载的旧版桌面端，AI 电话页会识别 `501` 桥接不支持并给出升级提示，**绝不影响**「校准台」、「知遇」24×7 与对话页正常使用。

---

## 4. 上线后只读冒烟与健康检查清单（0 真实外呼）

每台桌面端热挂载及移动端原子发版完成后，逐项执行以下**纯只读**健康校验：

| # | 检查目标 | 校验方式 | 预期结果 |
| :--- | :--- | :--- | :--- |
| 1 | **DSH 本地网关鉴权存活** | `curl -sS -o /dev/null -w "%{http_code}\n" http://127.0.0.1:7878/` | 返回 `401`（进程存活且鉴权未裸奔） |
| 2 | **招聘插件健康探活** | Owner Peer 请求 `GET /api/recruiting/health` | `200 OK`，`ok: true` |
| 3 | **北森 AI 电话状态与台账只读探活** | Owner Peer 请求 `GET /api/recruiting/beisen/phone/status` 与 `GET /api/recruiting/beisen/phone/calls` | `200 OK`，返回 `withinCallingWindow`、`counts` 及全脱敏列表（0 裸手机号 / 0 Cookie） |
| 4 | **`relay-agent` 远控通道保活** | `launchctl list \| grep dshbots-relay-agent` + 网关 `GET /dshbots-gw/healthz` | 进程 PID 存活，`onlineHosts` 保持原台数 |
| 5 | **手机桥接只读白名单与写隔离校验** | 持有效 OneID + 设备 Token 请求 `GET /__dsh_bots/recruiting/beisen/phone/calls`；负向请求 `POST /__dsh_bots/recruiting/beisen/phone/execute` | `GET` 返回 `200 OK`（脱敏数据）；`POST /execute` 返回 `404 ROUTE_NOT_FOUND` |
| 6 | **桌面端保活与双视图切换人工目检** | 在「北森」Tab 切换 `北森网页` ↔ `AI 电话`，点击 `去北森看档案` 与横幅 `返回 AI 电话` | 网页会话与滚动位置无刷新保留，顶栏单行不折行 |
| 7 | **移动端 360px / 离线兜底目检** | Android & iOS 更新至 `1.2.8+15` 后切至「招聘 → AI 电话」，验证电脑离线时一键切「知遇」及详情页 `去 @beisen 跟进` | 0 溢出、无直接拨号入口、跳转 `@beisen` 仅脱敏预填不自动发送 |

---

## 5. Pre-Gate-3 最终验证门禁快照（Node `v24.14.1` + Flutter）

> 以下为合入 P1-1 ~ P1-4 及 P2 体验打磨后复跑的最终实测结果（详情与截图路径见 `docs/03-beisen-ai-phone-ui-verification-report.md` 与 `docs/03.5-beisen-ai-phone-visual-qa.md`）：

- **受保护目录 Diff**：`patches/` & `services/` 严格 `0 bytes`
- **安全红线审计**：`bash scripts/security-audit.sh` → `0 findings`
- **桌面端 TypeScript / ESLint / Build**：`tsconfig.build.json` `0 errors`、`lint --max-warnings 0` `0 warnings`、`build` 成功
- **桌面端 Vitest（含 `返回 AI 电话` 与 Step 2 原文折叠新断言）**：`beisen-ai-phone-ui.test.tsx`、`item-347-beisen-ai-phone-ui.test.ts`、`item-342-beisen-ai-phone.test.ts`、`browser-tabs-keepalive.test.ts`、`recruiting-mobile-bridge.test.ts` 全绿
- **Golden Eval**：`98/98` 全绿（覆盖 `E-342-*`、`E-347-01..08` 与 `@xs 58/58`）
- **移动端 Flutter**：`flutter analyze` `0 issues`；`beisen_ai_phone_test.dart` 等 41/41 测试全绿（360×800 `1.0x`/`1.15x` 中英双语 0 溢出 + 离线 `知遇` 24×7）
- **Visual QA**：`bot:UI设计师-Gemini` 签发 `PASS_WITH_MINOR`（0 P0，4 项 P1 与 P2 体验打磨已全部收口）
