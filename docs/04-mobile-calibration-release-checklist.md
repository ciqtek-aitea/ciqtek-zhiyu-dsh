# 上线发布检查清单（Stage 5 · Gate 3）：知遇 DSH 手机端「校准台 + 知遇」全套闭环

- **发布分支**：`feat/mobile-calibration` → 合并至 `main`（并同步推送 `origin/main` 与团队公开仓 `ciqtek-aitea/ciqtek-zhiyu-dsh`）
- **前置准入**：
  - [x] Gate 1 PRD v1.1 已获批（`docs/01-mobile-calibration-prd.md`）
  - [x] Stage 1.5 双模型 UI 比稿已拍板定稿（Gemini 主笔 `docs/01.5-mobile-calibration-ui-ux-spec.md`）
  - [x] Gate 2 Tech Spec & Eval 已获批（`docs/02-mobile-calibration-tech-spec.md`）
  - [x] Stage 4 三层验证 + `bot:UI设计师-Gemini` Visual QA **PASS（0 P0）** + P1-1/P1-3/P1-5 体验打磨全部通过（`docs/03-mobile-calibration-verification-report.md`、`docs/03.5-mobile-calibration-visual-qa.md`）
  - [x] `scripts/security-audit.sh` 0 findings（全仓无密钥、个人路径、内网 IP 或提成原件）
- **日期**：2026-12-09
- **审批状态**：**待主人 Gate 3 明确批准后方可执行任何生产变更或公仓推送**

---

## 1. 本次发布涉及的 4 个目标面与影响评估

| 目标面 | 变更内容 | 影响与零中断保障 |
| :--- | :--- | :--- |
| **1. Git 仓库（`origin` + `team` 公开仓）** | 将 `feat/mobile-calibration` 合入 `main` 并推送至私有仓 `zhupeng0812-pixel/ciqtek-zhiyu-dsh` 与公开仓 `ciqtek-aitea/ciqtek-zhiyu-dsh` | 仅新增文件与向后兼容接口，0 敏感信息入仓 |
| **2. 知遇服务器公网网关（`/data/dshbots-gateway/`）** | 更新 `services/relay-gateway/src/{oneid,protocol,gateway,agent}.mjs`，重启 `dshbots-relay-gateway` 容器（加载既有 `0600 ./oneid.env`，**不改动 Nginx、不改动 SQLite 表结构、不改 `hosts.sqlite` 已有凭据**） | 开启 `/__dsh_bots/recruiting/*` 国仪 OneID 在职态实时校验与 32MB 响应守卫；容器重启约 2–3 秒，`relay-agent` 自动指数退避秒级重连，既有已配对手机零需重扫 |
| **3. 桌面端（本机 Mac + 传感 Neo）** | 更新 `@ciqtek/dsh-plugin-recruiting`（启用 `127.0.0.1` 白名单 `RecruitingMobileBridge` + 流式 `/attachment`）并重启 DSH；同步更新传感 Neo `relay-agent`（支持 `/__dsh_bots/recruiting/*` `dev-*` 验签 + 背压转发）并平滑重启 LaunchAgent `com.ciqtek.dshbots-relay-agent` | **绝不改动既有 `dshbots-relay.env` 与 `dshbots-mobile-devices.json`**，既有手机配对 Token 100% 保留，平滑重载后自动恢复在线 |
| **4. 新版手机 App（Android Release APK + iOS 编译校验）** | 使用 `--dart-define=AUTH_BASE_URL=https://zhiyu.ciqtek.com/dshbots-gw --dart-define=ZHIYU_WEB_URL=https://zhiyu.ciqtek.com/m/` 构建新版 Android arm64 Release APK（及 iOS 真机包/Xcode 校验） | 升级安装后自动保留既有 OneID 登录态与已配对电脑列表，零需重新扫码 |

---

## 2. 生产环境变量键名核对（仅列键名，绝不打印值）

- **知遇服务器 `/data/dshbots-gateway/oneid.env`（沿用既有，无需新增密钥）**：
  - `ONEID_ISSUER` / `ONEID_CLIENT_ID` / `ONEID_CLIENT_SECRET` / `ONEID_SESSION_SECRET` / `ONEID_REDIRECT_URI`
- **手机端编译期 `--dart-define` 参数（仅注入公司发版包，开源默认留空）**：
  - `AUTH_BASE_URL=https://zhiyu.ciqtek.com/dshbots-gw`
  - `ZHIYU_WEB_URL=https://zhiyu.ciqtek.com/m/`

---

## 3. 上线后冒烟验证清单（获批执行后逐项核验）

1. **公网网关健康检查**：`GET https://zhiyu.ciqtek.com/dshbots-gw/healthz` 返回 `200 {"ok":true,"onlineHosts":>=1,"oneidEnabled":true}`；
2. **双重鉴权负向校验**：不带 `X-OneID-Access` 请求 `GET /dshbots-gw/h/hr-chuangan-neo/__dsh_bots/recruiting/health` 在网关层直接返回 `401 ONEID_SESSION_REQUIRED`；
3. **传感 Neo 本地 Loopback 子服务探活**：确认 `~/.local/share/zhiyu-workbench/.workbench/recruiting-mobile.json`（`0600`）已生成、`/recruiting-mobile/health` 200、`/recruiting-mobile/batches` 返回真实批次且越权路径返回 404；
4. **传感 Neo 手机远控保活确认**：确认 `relay-agent` 重载后已连回网关（`onlineHosts >= 1`），原有聊天端点 `:7878` 零中断；
5. **移动端安装包产出**：交付新版 Android arm64 Release APK 路径与 iOS 校验结果供主人真机实测（验证「校准台」名单/完整在线简历/内置 PDF 原件水印预览/认同不合适写回电脑/原件直推知遇 + 「知遇」24×7 电脑离线直连）。

---

## 4. 一键回滚方案（Rollback Plan）

- **网关回滚**：知遇服务器 `/data/dshbots-gateway/` 发布前先打包备份旧版 `src/` 至 `/data/dshbots-gateway/backup-<ts>.tar.gz`，异常时解压覆盖并 `docker compose -f /data/dshbots-gateway/compose.yaml restart`（< 10 秒恢复，SQLite 数据无变更零兼容风险）；
- **桌面插件与 `relay-agent` 回滚**：切回 `main @ 30a6c48` 重新挂载插件 `dist/` 并还原旧版 `agent.mjs`，重启 DSH 与 `com.ciqtek.dshbots-relay-agent`；新版手机 App 遇到旧版桌面端会自动显示友好 501 提示而不影响聊天与「知遇」24×7 使用。
