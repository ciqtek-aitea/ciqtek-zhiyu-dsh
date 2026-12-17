# Item #358 校准台双升级 — Stage 5 发布与回滚清单（Release Checklist）

> **工作项**：Item #358（校准台双升级：仅同步在招岗与过往标准库复用 + 知遇筛选结果双端回流对比）  
> **发布分支**：`zhupeng0812-pixel/feat-calibration-live-zhiyu-358`（线性构建于 `main @ a8802690548b` 之上）  
> **前置审批依据**：
> - Gate 1 PRD：`docs/01-calibration-live-jobs-zhiyu-feedback-prd.md`
> - Stage 1.5 UI/UX 规范与原型：`docs/01.5-calibration-live-jobs-zhiyu-feedback-ui-spec.md`、`docs/prototype-calibration-upgrade/index.html`
> - Gate 2 技术方案与评测计划：`docs/02-calibration-live-jobs-zhiyu-feedback-tech-spec.md`
> - Stage 3–4 三层验证报告与实拍截图：`docs/03-calibration-live-jobs-zhiyu-feedback-verification.md`、`docs/evidence-item-358/desktop-01..06.png`
> - Stage 4 Gemini Visual QA 结论：`docs/03.5-calibration-live-jobs-zhiyu-feedback-visual-qa.md`（`PASS_WITH_MINOR`，0 P0；5 项 P1 + 4 项 P2 已于本提交全部收口）

---

## 一、代码与仓库发布范围

### 1.1 Git 合并与双远端推送（严格 Fast-Forward）
1. 在主仓 `main` 分支确认工作区干净且领先/同步基线 `a8802690548b`。
2. 执行严格快进合并与双远端推送（禁止 `--force`、禁止 merge commit）：
   ```bash
   git checkout main
   git merge --ff-only zhupeng0812-pixel/feat-calibration-live-zhiyu-358
   git push origin main
   git push team main
   ```
3. 核验 `git rev-parse main origin/main team/main` 三者 SHA 100% 一致。

### 1.2 受保护路径与外部仓库零改动基线
| 检查项 | 校验结果 | 说明 |
| --- | --- | --- |
| `patches/` | **0 bytes diff** | 宿主 Electron / Desktop 补丁零改动，**无需重新打包 DMG** |
| `services/`（含 `services/relay-gateway/src/agent.mjs`） | **0 bytes diff** | 透传层动态转发自动兼容 `/__dsh_bots/recruiting/zhiyu/sync-results` |
| `recruiting-skills` 外部仓 | **0 bytes diff** | 四平台仅同步在招岗完全在 DSH 端两层 Fail-Closed 闭环完成 |
| `ciqtek-italent-agent`（知遇） | **0 bytes diff** | 仅只读复用既有 `screening_get_batch` / `screening_batch_feedback` |
| Bot 原生工具清单与 `@xs 58/58` | **+0 新增工具** | 仅在既有 `recruit_channel_jobs` 内补非 `RELEASED`/翻页跳过离线核销守卫 |
| 安全隐私基线 | **`scripts/security-audit.sh` 0 findings** | 无密钥、无个人目录路径、无原始手机号 PII |

---

## 二、桌面端发布方案（零 DMG 重打包 · 纯插件热挂载）

> 因本次改动完全收敛在 `packages/dsh-plugin-recruiting`（Host + Client + Mobile Bridge），**不需要重打 Desktop DMG**，直接采用预编译产物（`dist/` + `package.json`）纯插件热挂载即可。

### 2.1 发布策略二选一（待 Owner Gate 3 拍板）
- **方案 A（灰度试点，推荐稳妥）**：
  1. 优先仅对本机 `hr-zhupeng-mac` 执行插件热挂载 + 同步发布 Mobile `v1.2.9+16`（Android APK + iOS IPA 原子更新 `version.json`）。
  2. Owner 实机验证在招岗同步、过往标准库复用、知遇结果双端对比与业务拒因带入 Diff 闭环无误后，再顺次推广至其余 5 台 HR Mac。
- **方案 B（全量直推 6/6 HR Mac）**：
  1. 严格按 **单机串行（1 host at a time）** 通过公司内网直连逐台热挂载全部 6 台 HR Mac，**严禁经 `zhiyu-jump` 中转**。
  2. 同步发布 Mobile `v1.2.9+16` 原子切换 `version.json`。

### 2.2 单机热挂载操作纪律（6/6 HR Mac 通用红线）
1. **分组差异与既有运行态 100% 保留**：
   - **Group A（4 平台全开）** vs **Group B（`disabledPlatforms: ["liepin", "51job"]`）**：严禁覆盖各机 `recruiting-config.json` / `preferences` 中的平台开关配置。
   - **Chuangan 专属状态保护**：严禁覆盖或清空 `schedule.json`、`liepin-ledger.sqlite`、`cordis.patch.yml` 及全部已配对手机连接凭证。
2. **强制权限备份**：每台热挂载前先将原插件目录完整备份至 `<plugin-backups>/pre-item358-20261217` 并执行 `chmod 700`。
3. **原子替换与干净重启**：
   - 同步已编译产物 `packages/dsh-plugin-recruiting/dist/`（核对 `dist/client.js`、`dist/recruiting.css` 与 `dist/host/` 关键文件 SHA-256 与本机一致）。
   - 仅重启 DSH Desktop 宿主进程，使用目标机干净 `DARWIN_USER_TEMP_DIR` 拉起，避免残留临时目录锁与旧缓存干扰。
   - 验证本机 `RecruitingMobileBridge` 自动恢复上线，已配对手机无感重连（**不触发重新扫码配对**）。

---

## 三、移动端发布清单（`apps/mobile` `v1.2.9+16`）

> 严格执行 **Android APK 与 iOS IPA 双端同步构建、验签、上传后再原子切换 `version.json`**，并保留 `v1.2.8+15` 历史包支持秒级回退。

1. **版本核对**：`apps/mobile/pubspec.yaml` 已更新为 `version: 1.2.9+16`。
2. **Android Release APK 构建**：
   ```bash
   cd apps/mobile
   flutter pub get && flutter gen-l10n
   flutter build apk --release --build-name=1.2.9 --build-number=16
   shasum -a 256 build/app/outputs/flutter-apk/app-release.apk
   ```
3. **iOS Release IPA 构建与签名**（Bundle ID：`com.zhupeng.dshbots`，Team：`KC9H2N4239`）：
   ```bash
   cd apps/mobile
   flutter build ipa --release --build-name=1.2.9 --build-number=16
   shasum -a 256 build/ios/ipa/*.ipa
   ```
4. **公网网关上传与原子切换**：
   - 将 `1.2.9+16` 的 Android APK 与 iOS IPA 分别上传至公网分发目录，保留既有 `1.2.8+15` 二进制文件**不删除**。
   - 远端复核 APK / IPA 文件字节数与 SHA-256 与本地一致。
   - 仅在双端文件均验签完毕后，写入临时 `version.json.tmp` 并 `mv` 原子替换公网 `version.json`（更新版本号 `1.2.9+16`、SHA-256 与精简中文更新说明）。

---

## 四、数据兼容性、安全基线与环境变量

| 维度 | 影响评估 | 保障机制 |
| --- | --- | --- |
| 新增生产环境变量 | **无（0 个）** | 无需修改任何 `.env` / launchd plist / 网关配置 |
| 数据库迁移 | **无（0 个）** | 全部采用向后兼容 JSON 扩展字段 |
| `job-prompts.json` 兼容性 | **100% 向后兼容 6/6 HR Mac 存量数据** | `boundFrom` 等新增字段均为可选；存量已下架但配置过标准的岗位自动进入「过往标准库」；旧版本记录无缝读取 |
| `zhiyu-screening-cache.json` | **可选自愈本地缓存** | 原子写入 + `chmod 0600`；文件缺失或损坏时自动降级重建，不阻断主界面 |
| PII 与敏感信息脱敏 | **零 Token / Cookie / 原始手机号落盘或出日志** | 同步缓存与手机桥接输出均走 `sanitizePii()`；桥接审计日志仅记录 `action: 'zhiyu_feedback_sync'` 与脱敏计数 |
| 平台只读与安全阀 | **零平台写操作** | `RECRUITING_DISALLOW_BOT_JOB_WRITE=1` 维持；历史标准复用强制 `calibrationStatus: 'calibrating'` 且 `autoPushConfig: null / enabled: false`；知遇反馈反修 JD 强制人工 Diff 确认后才落盘 |
| 手机端 401 降级隔离 | **不误触手机解绑** | 知遇登录态过期（业务 401/403）经 `RecruitingMobileBridge` 封装于 HTTP `200 { ok: true, data: { degraded: true, degradedError } }` 返回，避免移动端 `RecruitingApi` 误判为设备配对失效 |

---

## 五、发布后冒烟核验清单（Post-Deploy Smoke Verification）

### 5.1 单机与全量健康检查
- [ ] **产物一致性**：抽检每台已升级 HR Mac 的 `dist/client.js`、`dist/recruiting.css`、`dist/host/services/zhiyu-feedback-sync-service.js`、`dist/host/services/recruiting-mobile-bridge.js` SHA-256 与构建机一致。
- [ ] **Relay & Mobile Bridge 健康**：
  - `GET /__dsh_bots/recruiting/health`（未鉴权探针）返回 `HTTP 401`（鉴权墙完好）。
  - 鉴权态 `features` 包含 `'zhiyu_feedback'`，且保持 `bridgeVersion: 1`。
  - 网关在线主机统计恢复 `onlineHosts=6`（全量模式下）。
- [ ] **Group A / Group B 平台开关守卫**：确认 Group B 机器的在招岗同步、过往标准库与推荐条均不展示猎聘/51job。

### 5.2 桌面端校准台实机冒烟
- [ ] 点击「同步在招岗位」，核验仅出现当前在线在招岗（BOSS/猎聘/智联 `RELEASED` 多页/51job），无下架/草稿/暂停/未发布壳岗混入。
- [ ] 左侧主列表仅展示在招岗候选人，已下架岗位候选人默认折叠于底部「已下架岗位历史」；搜索框输入已下架候选人姓名可穿透命中并在顶部显示 `已下架岗位` 徽章（岗位名可读不截断）。
- [ ] 打开校准抽屉：切换「在招岗位」与「过往标准库」，核验平台筛选计数与当前分区卡片 1:1 一致；选中待配置在招岗展示 Top 3 推荐（无知遇样本时显示「知遇暂无数据」）；执行一次绑定或覆盖二次确认，核验自动推知遇保持关闭且版本历史快照立即刷新。
- [ ] 知遇结果回流：观察顶部转化率条与候选人 4 态徽章、展开多面试官明细；点击「将业务不合适反馈带入优化画像」，确认样本计数含「知遇不合适 N」且底部固定页脚切换为 `放弃本次草稿` + `确认应用新版画像`（不自动落盘）。
- [ ] 若知遇登录态过期，核验顶部出现琥珀降级横幅且上次同步缓存徽章保留。

### 5.3 移动端 `v1.2.9+16` 实机冒烟
- [ ] 公网 `version.json` 返回 `1.2.9+16` 且 Android APK / iOS IPA 下载链路及 SHA-256 校验通过。
- [ ] App 升级至 `1.2.9+16` 后进入「招聘」Tab：列表展示 4 态语义徽章 + `知遇·约面` / `知遇·不合适` 横向快筛芯片；详情页展示紧凑知遇业务筛选结果卡与手动刷新按钮（无 JD 编辑器）。
- [ ] 断开目标电脑后验证：主入口仍保留 24×7 可用的「去知遇看已推简历」，且展开同电脑同 OneID 缓存快照可读；切换电脑或退出/切换 OneID 账号后缓存快照立即清空。

---

## 六、一键回滚预案（Rollback Runbook）

### 6.1 桌面端单机秒级回滚（热挂载插件）
若任一 HR Mac 升级后出现异常，立即恢复备份目录并重启 DSH Desktop：
```bash
# 在目标 HR Mac 执行（将 <PLUGIN_DIR> 与 <BACKUP_DIR> 替换为该机实际路径）
rm -rf "<PLUGIN_DIR>/dist"
cp -a "<BACKUP_DIR>/pre-item358-20261217/dist" "<PLUGIN_DIR>/dist"
# 清理可选缓存文件（如触发异常）
rm -f "<WORKBENCH_DIR>/zhiyu-screening-cache.json"
# 以干净 DARWIN_USER_TEMP_DIR 重启 DSH Desktop
```
> 因 `job-prompts.json` 新增字段（`boundFrom` 等）对旧版插件为向后兼容的可选字段，回滚至 `pre-item358-20261217` 后原有岗位画像、排程与已配对手机均无损恢复。

### 6.2 移动端 `version.json` 秒级回滚
因公网分发目录保留了 `v1.2.8+15` 的完整 Android APK 与 iOS IPA：
```bash
# 在公网分发主机执行原子指针回切
cp -f version.json.v1.2.8+15.bak version.json.tmp
mv -f version.json.tmp version.json
```
> 即使部分手机已升级至 `v1.2.9+16` 而桌面端回滚至旧版，Flutter 端对缺失 `zhiyuScreening` 字段及 `POST /zhiyu/sync-results` 404 已内置防御性降级（自动回退为「已推知遇」徽章，不报错不崩溃）。
