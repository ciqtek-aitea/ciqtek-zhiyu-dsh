# 验证报告（Stage 4）：知遇 DSH 手机端「校准台 + 知遇」全套闭环

- **分支与提交**：`feat/mobile-calibration @ 47d2e55`（已合入主线 `30a6c48`、M1 后端/网关 `3ed5d04`、M2 Flutter 手机端 `82e2fa7` 及跨栈联调修复 `47d2e55`）
- **日期**：2026-12-09
- **关联追踪项**：Item #116

---

## 1. 第一层：工程质量验证（全部实测通过）

| 模块 | 执行命令 | 实测结果 |
| :--- | :--- | :--- |
| **桌面端招聘插件**（`packages/dsh-plugin-recruiting`） | `npm run build` | **通过**（0 TS 错误，`dist/client.js` + `dist/recruiting.css` 产出完整） |
| **桌面端招聘插件** | `npm run lint` | **通过**（0 error，0 warning） |
| **桌面端招聘插件** | `npm test` | **通过**：**36/36 文件 · 213/213 单测全绿**（含新增 `recruiting-mobile-bridge.test.ts` 与既有 35 组全量零回归） |
| **公网网关与本机代理**（`services/relay-gateway`） | `npm test` | **通过**：**3/3 集成测试套件全绿**（`G01-G05`、`O01-O05`、`E-MC-03`） |
| **Flutter 手机端**（`apps/mobile`） | `flutter analyze` | **通过**（0 issues） |
| **Flutter 手机端** | `flutter test` | **通过**：**140 passed, 0 failed**（5 skipped 为既有需真实 SSH 靶机的上游端到端用例；含新增 `recruiting_calibration_test.dart`、`resume_attachment_viewer_test.dart`、`zhiyu_embed_test.dart` 及原 122+ 条全量零回归） |
| **iOS 原生 PDF 通道** | `xcrun swiftc -parse ios/Runner/PdfRendererPlugin.swift ios/Runner/AppDelegate.swift` | **通过**（0 语法/解析错误；真机 IPA 签名打包留待 Gate 3 发版阶段执行） |
| **Android 原生 PDF 通道 & 构建** | `flutter build apk --debug` | **通过**（Kotlin `PdfRendererPlugin.kt` + `MainActivity.kt` + `webview_flutter` 编译打包成功；Release 签名包留待 Gate 3 注入 `--dart-define=AUTH_BASE_URL` & `ZHIYU_WEB_URL` 构建） |
| **全仓安全审计** | `bash scripts/security-audit.sh` | **通过（0 findings）**（无密钥/个人路径/内网 IP/上游遗留/提成政策原件） |

---

## 2. 第二层：8 项专项评测矩阵（E-MC-01 ~ E-MC-08）与 Golden Eval

- **桌面插件既有 Golden Eval（`E01 ~ E09`）**：**9/9 通过**（Schema 合法率 100%、原文溯源命中率 100%、越权拦截率 100%）。
- **手机端校准台专项评测矩阵**：

| 用例 ID | 评测目标 | 实测覆盖文件与结论 |
| :--- | :--- | :--- |
| **E-MC-01** | 桌面子服务白名单与内部 Token 隔离 | **PASS**（`recruiting-mobile-bridge.test.ts`：错误/缺失 `X-Recruiting-Internal-Token` 返 401；越权访问 `/channels/liepin/sync-snapshot`、`/cli/update`、`/commission/status`、`/mobile-relay/pair` 全返 404；主 `ctx.webServer` 保持 `owner`-only） |
| **E-MC-02** | 流式大附件 + `ETag/304` + `30MB` 守卫 | **PASS**（`recruiting-mobile-bridge.test.ts` + `resume_attachment_viewer_test.dart`：10MB 合成 PDF 流式下载 SHA-256 100% 一致；带 `If-None-Match` 复看返 304 零字节；>30MB 返回 413 阻断） |
| **E-MC-03** | 网关 OneID + 本机 `dev-*` 双重熔断与背压 | **PASS**（`recruiting-bridge.test.mjs`：停用/退登 OneID 会话在网关层直接 401 且 `agent.mjs` 0 请求；伪造 `x-ciqtek-oneid-sub` 被剥离；吊销 `dev-*` 在 `agent.mjs` 返 401；旧版无 bridge 文件返 501；开源无 OneID 模式向后兼容；32MB 响应上限生效） |
| **E-MC-04** | 双轮次校准写回与无 PII 审计日志 | **PASS**（`recruiting-mobile-bridge.test.ts` + `recruiting_calibration_test.dart`：`roundId != null` 与主动沟通 `roundId == null` 双写成功并同步批次态；`0600 mobile-calibration-audit.jsonl` 仅含脱敏元数据，0 姓名/简历正文/联系方式/Token） |
| **E-MC-05** | 策略 2 推知遇硬门禁与业务解耦 | **PASS**（`recruiting-mobile-bridge.test.ts` + `recruiting_calibration_test.dart`：无原件 422 零网络阻断；HTTP 401 `ZHIYU_AUTH_REQUIRED` 精准映射不误判设备吊销且不清缓存；推送成功返回独立 `batchId` 且绝不篡改既有 `humanVerdict`；退出码 4 永久锁死防重发） |
| **E-MC-06** | 「知遇」24×7 电脑离线韧性与白名单拦截 | **PASS**（`zhiyu_embed_test.dart`：`connectionProvider` 断连时「知遇」段仍 24×7 渲染；「校准台」离线主 CTA 一键切「知遇」；非白名单外链被拦截；退登同步清 WebView Cookie 与缓存） |
| **E-MC-07** | 无外泄 PDF/图片预览、水印与缓存清零 | **PASS**（`resume_attachment_viewer_test.dart`：Widget 树 0 Share/Export 按钮；存在 45° 员工+日期轻水印与页码/缩放控件；Word 原件一键返在线简历；退后台 >5min / 401 / 退登清零沙盒目录；`inactive/paused` 立即覆盖隐私遮罩） |
| **E-MC-08** | 360px 窄屏适配 + 全量回归 + 安全审计 + Visual QA | **PASS**（工程、安全与 **`bot:UI设计师-Gemini` Stage 4 Visual QA 全部通过，0 项 P0 缺陷**，详见证据 `docs/03.5-mobile-calibration-visual-qa.md`；并已顺手合入 P1-1 待校准队列连续切人快照、P1-3 双指捏合缩放百分比实时同步、P1-5 未知态直达知遇核实按钮） |

---

## 3. 跨栈联调审查中主动发现并修复的 3 处真实接缝缺陷（`47d2e55`）
1. **P0 修复 · HTTP 401 `ZHIYU_AUTH_REQUIRED` 误判修复**：桌面子服务在电脑未完成知遇设备码授权时返回 HTTP `401`（`code: ZHIYU_AUTH_REQUIRED`），原先手机端 `RecruitingApi._handleApiException` 在 401 分支仅识别 `ONEID_SESSION_REQUIRED` 而把 `ZHIYU_AUTH_REQUIRED` 误判为 `DEVICE_UNAUTHORIZED`（并误清 PDF 缓存）。已优先识别 `ZHIYU_AUTH_REQUIRED` / `ZHIYU_UNAUTHORIZED` 映射为 `RecruitingErrorKind.zhiyuAuthRequired` 且不清缓存，并补齐单测。
2. **P0 修复 · 猎聘 `user:*` 无轮次直推 `roundId` 合法化**：原先 `ZhiyuPushSheet` 兜底生成 `'mobile-direct-${cand.uid}'`，遇到猎聘规范 `user:*` 含冒号会被桌面 Zod `/^[A-Za-z0-9._-]+$/` 400 拒绝；现已规范清洗非法字符。
3. **P1 增强 · 附件下载透传 `?platform=` 提示**：`RecruitingApi.downloadAttachment` 与预览页透传候选人渠道参数，消除跨平台同数字 UID 碰撞隐患。

---

## 4. 未验证项（如实声明）
- **真实 iOS / Android 真机联调与传感 Neo 线上实测**：遵循 Gate 3 门禁，尚未改动线上知遇服务器 `dshbots-relay-gateway`、尚未向传感 Neo 部署本分支代码、尚未构建带 `--dart-define` 的正式签名 IPA/APK；待 Gate 3 获批后执行真机上线冒烟。
