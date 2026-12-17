# Item #369 校准台同平台多账号全链路区分（桌面端全入口 + 移动端 Tab 2 `v1.2.10+17`）— Stage 5 发布与回滚清单（Release Checklist）

> **工作项**：Item #369（校准台同平台多账号全链路区分：桌面端 6 处入口 + 移动端 Tab 2 `v1.2.10+17`）  
> **发布分支**：`zhupeng0812-pixel/feat-calibration-multi-account-369`（严格线性构建于 `main @ 9204e18f135a` Item #372 之上）  
> **前置审批依据**：
> - Gate 1 PRD：`docs/01-calibration-multi-account-prd.md`
> - Stage 1.5 UI/UX 规范与原型：`docs/01.5-calibration-multi-account-ui-spec.md`、`docs/prototype-calibration-multi-account/index.html`
> - Gate 2 技术方案与评测计划：`docs/02-calibration-multi-account-tech-spec.md`
> - Stage 3–4 三层验证报告与刷新后 6 张实拍截图：`docs/03-calibration-multi-account-verification-report.md`、`docs/evidence-item-369/*.png`
> - Stage 4 Gemini Visual QA 首轮报告与全量 P0/P1/P2 闭环：`docs/03.5-calibration-multi-account-visual-qa.md`（待 Gemini 复检 `PASS` + Owner Gate 3 审批后方可执行本清单）

---

## 一、代码与双远端推送（严格 Fast-Forward，禁止 `--force`）

1. 在主仓 `main` 分支确认工作区干净且同步至基线 `9204e18f135a`。
2. 仅在 **Stage 4 复检 `PASS` 且 Owner 明确批准 Gate 3** 后，执行严格快进合并与双远端推送：
   ```bash
   git checkout main
   git merge --ff-only zhupeng0812-pixel/feat-calibration-multi-account-369
   git push origin main
   git push team main
   ```
3. 核验 `git rev-parse main origin/main team/main` 三者 SHA 100% 一致，且无未跟踪临时文件。

### 1.1 受保护路径与红线零改动核验
| 检查项 | 核验状态 | 说明 |
| :--- | :--- | :--- |
| `patches/` | **0-byte diff** | Electron / Desktop 宿主零改动，**无需重打桌面 DMG** |
| `services/relay-gateway/` | **0-byte diff** | 透传层动态转发天然兼容新增 `configuredAccounts` 响应与 `?accountId=` 查询参数 |
| `vendor/recruiting-skills` | **锁定 `2a007cdeacb0` 不动** | 热挂载 6/6 HR Mac 时严禁覆盖或降级目标机 `vendor/recruiting-skills@2a007cdeacb0` |
| `ciqtek-italent-agent`（知遇） | **0-byte diff** | 无任何后端或推送协议变更 |
| Bot 工具清单与 `@xs` | **`@xs 58/58`（+0 新增工具）** | 零新增 Bot 工具、零破坏性 schema 变更 |
| 安全与隐私基线 | **`scripts/security-audit.sh` 0 findings** | 0 密钥、0 个人目录路径、0 原始手机号 PII |

---

## 二、桌面端发布方案（6/6 HR Mac 公司内网直连 · 单机串行纯插件热挂载）

> 本次桌面端改动全部收敛在 `packages/dsh-plugin-recruiting`（Host + Client + Mobile Bridge），**无需重打 Desktop DMG**，采用 Node `v24.14.1` 预编译产物纯插件热挂载。

### 2.1 发布策略二选一（待 Owner Gate 3 拍板）
- **方案 A（灰度试点，推荐稳妥）**：
  1. 优先仅对单台试点 HR Mac 执行插件热挂载 + 同步发布 Mobile `v1.2.10+17`（保留 `v1.2.9+16` 回滚包）。
  2. 实机验证同平台双账号（主号 `●` 实线 vs 副号 `○` 虚线）、0 人/未登录槽位引导、历史标准跨号绑定防误操作与移动端 30px 账号条无误后，再逐台串行推广至其余 5 台 HR Mac。
- **方案 B（全量 6/6 HR Mac 顺次直推）**：
  1. 严格按 **单机串行（1 host at a time）** 通过公司内网直连逐台热挂载全部 6 台 HR Mac（**严禁经跳板机中转**）。
  2. 同步原子发布 Mobile `v1.2.10+17`。

### 2.2 6/6 HR Mac 单机热挂载操作纪律
1. **既有运行态与资产保护红线**：
   - **保留 `vendor/recruiting-skills@2a007cdeacb0` 完整不动**（仅同步 `dist/`、`package.json` 及 `src/client/styles/` 编译依赖，切勿以 `--delete` 误删目标机 `vendor/`、`assets/beisen/assets/data/` 私有注册表或 `node_modules/`）。
   - **保留各机分组差异**：严禁覆盖各机 `recruiting-config.json`（Group A 4 平台全开 vs Group B `disabledPlatforms: ["liepin", "51job"]`）、多账号槽位配置、Cookie 与 `schedule.json`、`liepin-ledger.sqlite`、`cordis.patch.yml` 及手机配对凭证。
2. **强制权限备份**：每台热挂载前将现有插件目录备份至 `<plugin-backups>/pre-item369-<timestamp>` 并执行 `chmod 700`。
3. **产物验签与干净重启**：
   - 本地用 Node `v24.14.1` 执行 `cd packages/dsh-plugin-recruiting && npm run build`，记录 `dist/client.js`、`dist/recruiting.css` 与关键 `dist/host/**/*.js` 的 SHA-256。
   - 原子替换目标机 `dist/` 并比对远端 SHA-256 一致。
   - 使用目标机干净 `DARWIN_USER_TEMP_DIR` 重启 DSH Desktop 宿主进程。
   - 单机冒烟通过（校准台页面加载 0 报错、`GET /api/recruiting/batches` 返回 `configuredAccounts`、`RecruitingMobileBridge` 自动恢复且已配对手机无感重连）后再进入下一台。

---

## 三、移动端原子发布清单（`apps/mobile` `v1.2.10+17`）

> 严格执行 **Android APK + iOS IPA 双端同步构建、验签、上传后再原子切换 `version.json`**，并**永久保留 `v1.2.9+16` 二进制包**支持秒级回滚。

1. **双端版本号核验**：
   - `apps/mobile/pubspec.yaml`：`version: 1.2.10+17`
   - Android `android/app/build.gradle.kts`：`versionCode = flutter.versionCode`（`17`）、`versionName = flutter.versionName`（`1.2.10`）
   - iOS `ios/Runner/Info.plist` & `ios/NotificationService/Info.plist` & `project.pbxproj`：`$(FLUTTER_BUILD_NAME)`（`1.2.10`）& `$(FLUTTER_BUILD_NUMBER)`（`17`）
2. **Android Release APK 构建与验签**：
   ```bash
   cd apps/mobile
   flutter pub get && flutter gen-l10n
   flutter build apk --release --build-name=1.2.10 --build-number=17
   shasum -a 256 build/app/outputs/flutter-apk/app-release.apk
   ```
3. **iOS Release IPA 构建与签名**：
   ```bash
   cd apps/mobile
   flutter build ipa --release --build-name=1.2.10 --build-number=17
   shasum -a 256 build/ios/ipa/*.ipa
   ```
4. **公网分发上传与原子切换**：
   - 将 `1.2.10+17` 的 Android APK 与 iOS IPA 上传至公网分发目录，**严禁删除既有 `1.2.9+16` 安装包**。
   - 校验远端 APK / IPA 字节数与本地 SHA-256 100% 匹配。
   - 双端验签均通过后，写入 `version.json.tmp` 并通过 `mv` 原子替换公网 `version.json`（版本号 `1.2.10+17`、双端 SHA-256 及中文更新说明：「校准台支持同平台多账号区分与按账号筛选」）。

---

## 四、向后兼容性与秒级回滚预案

| 维度 | 兼容性与回滚保障 |
| :--- | :--- |
| **新旧端混跑兼容** | 移动端 `v1.2.10+17` 连接旧版未升级桌面端（无 `configuredAccounts` / 无 `accountId`）时自动静默降级为单账号模式（0px 隐藏账号条，默认 `default`），零报错；旧版移动端 `v1.2.9+16` 连接新版桌面端时忽略未知 `configuredAccounts` 字段正常运行。 |
| **存量数据兼容** | 存量 `capture-batches.json`、`talent-pool` 账本及 `job-prompts.json` 中缺失 `accountId` 的历史记录均无损归入 `default` 槽位，零迁移脚本、零停机。 |
| **桌面端回滚** | 若任一台 HR Mac 热挂载后发现异常，立即停止后续机器推广，将 `<plugin-backups>/pre-item369-<timestamp>` 还原覆盖 `dist/`（保留 `vendor/recruiting-skills@2a007cdeacb0` 与运行态数据）并重启 DSH Desktop 即可在 30 秒内恢复。 |
| **移动端回滚** | 保留公网 `v1.2.9+16` APK 与 IPA；如需回退，原子将 `version.json` 指回 `1.2.9+16` 对应路径与 SHA-256 即可秒级回滚。 |
| **Git 代码回滚** | 主干采用线性快进提交，如需代码层回退可直接 `git revert` Item #369 提交区间，不波及 Item #372 与历史主干提交。 |
