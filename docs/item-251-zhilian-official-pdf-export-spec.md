# Item #251 — 智联招聘官方在线简历 PDF 导出、工作台预览与受控手动推知遇（Gate 1/2 PRD & Tech Spec）

> **状态**：Phase 1 实网协议验证 + 双仓代码审计完成（待 Owner 审批进入 Phase 2 实现）  
> **关联任务**：Item #251 (`e3155`)｜承接 Item #230（定稿岗位自动推知遇）、Item #242（猎聘官方在线简历导出隔离与联系信息提取）、Item #244（四平台下载后在线简历补全）  
> **审计基线**：
> - `recruiting-skills`：`origin/main @ 31deebb5fbb3`（重点 `packages/zhilian/`，对齐 `packages/liepin/` 既有 `export-online-resume` 契约）
> - `ciqtek-zhiyu-dsh`：`main @ a7cae33`（重点 `packages/dsh-plugin-recruiting/`、`patches/dsh-desktop-recruiting-bridge.patch`、`apps/mobile/`）  
> **合规声明**：本文档全程零 PII（无真实姓名、手机号、邮箱、Token、Cookie、签名 query 或候选人原始标识）。

---

## 0. Owner 锁定的两条产品边界（Hard Product Contracts）

1. **触发时机（Workbench-Entry-Only + 手动一键补导）**
   - **自动触发**：仅当智联候选人**进入前台校准工作台**时（已打招呼 `greet` / 活跃 IM 会话 `im` / 附件已到 `download`），自动导出智联官方在线简历 PDF **且每人仅 1 次**（按已归档 `onlineResumeExport.verified` 去重）。
   - **严禁批量寻访导出**：`recommend` / `search` 寻访扫描池、非 IM 渠道的 `resume` 预审静默入库、以及 `conversations` 列表巡检阶段**绝对禁止**触发官方 PDF 导出。
   - **手动补导**：校准工作台提供一键按钮「**导出智联官方 PDF**」，支持 HR 对存量历史智联候选人按需补导。

2. **推知遇边界（Controlled Manual Push Only + Auto-Push 严格只认本人原件）**
   - **本人原件永远最高优先级**：若候选人已归档并核验本人上传附件（`profile.attachment.kind === 'original_attachment' && profile.attachment.verified === true`），所有预览、手动推知遇、自动推知遇一律优先使用本人原件（Priority 1）。
   - **智联受控手动直推**：当且仅当 **智联候选人缺少本人上传附件**（`!profile.attachment.verified`）但已具备**经核验的智联官方导出 PDF**（`profile.onlineResumeExport.verified === true && format === 'pdf' && source === 'zhilian_official_save_local'`）时，允许 **HR 手动一键推知遇**（Priority 2），且 UI、确认弹框、推知遇报告与本地交易审计必须显式标明「**智联官方 PDF（非候选人本人上传附件）**」，严禁冒充本人原件。
   - **定稿自动推红线不可破**：`AutoZhiyuPushService`（定稿岗位自动推知遇）对**全部四平台**保持**严格仅本人原件（`original_attachment`）**，任何平台的 `platform_online_export` 均硬阻断自动推。
   - **猎聘零回归**：猎聘 `onlineResumeExport` 在**手动推与自动推两条路径均继续严格阻断**（100% 保持 Item #242 策略 2 物理隔离）。

---

## 1. Task 1A 单人实网协议验证证据（2026-12-12）

### 1.1 前置守卫与会话零变更证明
- 进程检查：`pgrep -af 'recruit-zhilian'` 确认 **0 个**活跃智联 CLI 进程。
- 样本选择：从 `~/.local/share/zhiyu-workbench/.workbench/talent-pool/candidates/zhilian_*` 选取 **1 位**已入校准工作台、活跃 IM 来源（`sourcingChannel: "im"`）、已有评审记录（`hasEval: true`）、平台侧已解锁电话（`unlockedPhone` 非空，零解锁风险）、无候选人上传附件（`hasAttach: false`）且具备 `jobNumber` / `resumeNumber` / `resumeLanguage: "1"` 的智联候选人。
- 宿主机三份会话文件 SHA-256（BEFORE === AFTER，**字节级完全一致**）：

| 会话文件 | BEFORE SHA-256 | AFTER SHA-256 | 一致 |
| :--- | :--- | :--- | :---: |
| `~/.local/state/zhilian-operations/session.json` | `b45e633e5d31747cd6c1ba9e9e5a9add4257841fc48ffbca494dfa890393782c` | `b45e633e5d31747cd6c1ba9e9e5a9add4257841fc48ffbca494dfa890393782c` | ✅ |
| `~/.local/state/boss-operations/session.json` | `6dfc9b8fd51714005533e27144f8b2d9f257ff023af128d232b9a175dda69ef3` | `6dfc9b8fd51714005533e27144f8b2d9f257ff023af128d232b9a175dda69ef3` | ✅ |
| `~/.local/share/recruiting-skills/sessions/liepin.json` | `85e8a2bf207242c3fd84a9869ac0606ef0ca9fdff7582e67a1a0068ffc78f86a` | `85e8a2bf207242c3fd84a9869ac0606ef0ca9fdff7582e67a1a0068ffc78f86a` | ✅ |

### 1.2 实网接口与权益核对结果（1 次完整导出链路）

| 步骤 | 接口 / 请求参数（脱敏） | HTTP / 业务码 | 关键结果（零 PII） |
| :--- | :--- | :--- | :--- |
| 1. 身份核验 | `GET https://rd6.zhaopin.com/api/session` (`pageCode: "4206"`) | `200` / `code: 200` | `isLoggedIn: true`，`rotatedSession: false`，`risk: false` |
| 2. 导出前权益 | `POST https://rd6.zhaopin.com/api/commercial/rights/batch/get` (`pageCode: "4024"`，全量 16 场景) | `200` / `code: 200` | `resumeDownload: 5/5`、`talent: 3/3`、`freelyChat: 200/200`、`hotJobResumeViewDayCount: used=1` 等全部记录 |
| 3. 创建导出任务 | `POST https://rd6.zhaopin.com/api/resume/createExportTask` (`pageCode: "4109"`, `{ fileType: "PDF", exportItems: [{ jobNumber, resumeNumber, resumeLanguage: "1" }], enterScene: "RECOMMEND_TAB" }`) | `200` / `code: 200` | `message: "成功"`，`data` 返回 32 字符 `fileId`，`rotatedSession: false`（即便候选人原始详情来自 `IM_SESSION_DETAIL`，`enterScene: "RECOMMEND_TAB"` 一次成功） |
| 4. 轮询文件就绪 | `POST https://rd6.zhaopin.com/api/resume/saveLocal/getFile` (`pageCode: "4109"`, `{ fileId }`) | `200` / `code: 200` | **第 1 次轮询（等待 2s）即就绪**：`data.state: "READY"`，`dataKeys: ["fileUrl", "state"]` |
| 5. 下载 PDF | `GET https://encryptedstorage-storage.zhaopin.com/...`（`redirect: "manual"`） | `200`（**0 次重定向**） | `Content-Type: application/pdf`，`Content-Disposition` 存在，大小 `611,435` 字节（~597 KB），`%PDF-1.4` 魔数通过，共 **4 页** |
| 6. 导出后权益 | `POST https://rd6.zhaopin.com/api/commercial/rights/batch/get`（全量 16 场景） | `200` / `code: 200` | **`changedScenes: {}`** —— 16 项权益全部 0 变动，**实证 0 额度/0 点数消耗** |

### 1.3 下载域名白名单核查与 PDF `/URI` 链接结构证据
- **下载 Host 与白名单覆盖**：
  - 实际 `fileUrl` Host：`encryptedstorage-storage.zhaopin.com`（`https:`，无跳转链，hop 0 即返回 `200`）。
  - `recruiting-skills/packages/zhilian/scripts/api.mjs` 第 144 行 `safeDownloadURL` 白名单为 `['zhaopin.com', 'zhaopin.cn']` → **已原生覆盖**（`matchesZhaopinSafeHost: true`），无需放宽域名策略。
  - `patches/dsh-desktop-recruiting-bridge.patch` 第 83–88 行 `PARTITION_DOWNLOAD_POLICIES.zhilian` 为 `httpsDomains: ['zhaopin.com', 'zhaopin.cn', 'zhaopin.com.cn']` → **已原生覆盖**，无需改 patch 或重编 DMG。
- **PDF 内部可点击链接与联系线索结构证据**（通过 `pypdf` 与原始 PDF 流解析双重核对，随后立即 `rm -rf` 临时目录并验证 `tmpDirCleaned: true`）：
  - 页数：`4` 页（`pypdf` 与原始 `/Type /Page` 一致）。
  - 链接注释：检测到 `2` 个 `/Subtype /Link` 注释、对应 `2` 个 `/URI` 目标。
  - 去重脱敏后的 `/URI` 协议与域名：`["https://rd6.zhaopin.com"]`（严格剥离路径/参数/PII）。
  - 中文联系引导线索存在性（`pypdf` 抽取 3,040 字符，仅布尔检测）：
    - 命中 `true`：`联系`、`获取`、`扫码`、`手机`、`点击`
    - 未命中 `false`：`虚拟`、`电话`、`拨打`、`隐私`、`查看联系方式`（注：本次测试样本为已解锁手机号候选人；智联官方 PDF 头部内嵌点击跳转 `https://rd6.zhaopin.com` 与扫码获取联系入口，未解锁候选人在该链接/二维码落地页可触发智联虚拟号/联系查看流程）。

---

## 2. Part 1 — `recruiting-skills/packages/zhilian` 协议与 CLI 契约

参考同仓 `packages/liepin` 已上线的 `recruit-liepin export-online-resume` 模式，在 `packages/zhilian` 中以最小增量、完全对称的契约落地 `recruit-zhilian export-online-resume`。

### 2.1 新增命令：`recruit-zhilian export-online-resume`

```sh
# 离线预览（默认零网络，meta.preview = true）
recruit-zhilian export-online-resume --workspace DIR \
  --job-number JOB_NO --resume-number RES_NO [--resume-language 1] [--enter-scene RECOMMEND_TAB]

# 执行导出（联网单线受控只读，0 点数）
recruit-zhilian export-online-resume --workspace DIR \
  --job-number JOB_NO --resume-number RES_NO [--resume-language 1] [--enter-scene RECOMMEND_TAB] \
  [--request-id REQ_ID] --execute [--out RESULT_JSON]

# 也支持 --input JSON（与命令行参数二选一或防冲突合并）
recruit-zhilian export-online-resume --workspace DIR --input export.input.json [--execute] [--out RESULT_JSON]
```

**输入契约（CLI Flags / `--input` JSON）**：
- `jobNumber`（`--job-number`，必填，非空智联职位编号 `CC...J...`）
- `resumeNumber`（`--resume-number`，必填，非空智联简历编号）
- `resumeLanguage`（`--resume-language`，可选，默认 `"1"`，仅接受 `"1"` / `"2"` 等数字字符串或正整数并规范为字符串）
- `enterScene`（`--enter-scene`，可选，默认 `"RECOMMEND_TAB"`，白名单仅允许 `"RECOMMEND_TAB"` | `"IM_SESSION"`）
- `format`（`--format`，可选，默认 `"pdf"`；若传入非 `"pdf"` 则直接 `INVALID_ARGUMENT` 失败，避免静默降级）
- `requestId`（`--request-id`，可选，用于调用方链路追踪；只读导出不写 `requests/<id>.json` 写栅栏）
- `execute`（`--execute`，缺省时严格离线预览：`{ status: "preview", kind: "export-online-resume", network: false, requiresExplicitExecute: true, localBudgetKind: null, isCandidateOriginalAttachment: false, ... }`）

### 2.2 协议执行、下载安全与原子落盘

1. **目录与 `api-catalog.json` 更新**：
   - 更新 `packages/zhilian/references/api-catalog.json`：
     - `resume-export-create`（`POST resume/createExportTask`, `pageCode: "4109"`）：`validation: "live-read-verified-20261212"`，`notes` 注明「零权益只读导出任务，仅通过 `export-online-resume` 受控命令调用，产物是在线简历 PDF，严禁标成候选人本人附件」；继续保持 `rawExecutionAllowed: false`。
     - `resume-export-file`（`POST resume/saveLocal/getFile`, `pageCode: "4109"`）：`validation: "live-read-verified-20261212"`。
2. **单线串行与防风控节拍**：
   - 复用 `api.mjs` 的 `withAccount()`（获取 `account.lock` 读锁 + `GET session` 校验身份与未旋转会话）与 `guardedRequest()`（内置 `assertReady()` 检查 `platform-stop.json`、`waitRequestSlot()` 1–3s 随机节拍、`request-audit.jsonl` 审计）。
   - 执行序列（严格单线、0 并发、0 失败重试）：
     1. `POST resume/createExportTask`（`pageCode: "4109"`, `referer: buildRecommendPageUrl(DEFAULT_URL, jobNumber)`）；校验返回 `fileId`。
     2. 轮询 `POST resume/saveLocal/getFile`（`{ fileId }`）：最多 `10` 次，每次经 `waitRequestSlot()` + 2.5s 间隔；遇 `data.fileUrl` 立即退出轮询；遇 `TERMINAL_FAILURE`（`ERROR` / `PROCESSED_NO_FILE` / `FAIL` / `EXCLUSIVE_COMPANY_FAIL`）立即终止。
3. **下载白名单与格式校验**：
   - 复用 `api.mjs` 的 `safeDownloadURL()`（仅 `https:`、禁止 `username`/`password`、域名后缀严格限定 `zhaopin.com` / `zhaopin.cn`，含实测主机 `encryptedstorage-storage.zhaopin.com`）；手工处理 `redirect: "manual"`（最多 4 跳，每跳复核 `safeDownloadURL`）。
   - 字节校验：流式限长 **2 KB ≤ size ≤ 20 MB**，魔数严格校验前 5 字节 `=== "%PDF-"`；不通过直接报 `ZHILIAN_ONLINE_EXPORT_INVALID`。
4. **`0600` 原子私有存储与零签名泄露**：
   - 落盘路径：`<workspace>/<dataRoot>/online-exports/<sha256>.pdf`（目录 `0o700` + `lstat` 拒绝符号链接；写入 `.tmp-<uuid>.pdf` `wx`/`0o600` 后 `fs.link` 原子落位，`EEXIST` 时核对既有文件 SHA-256 一致性并清理临时文件）。
   - 伴生元数据 `<sha256>.pdf.source.json`（`0o600`）与 stdout 回执：
     - 仅记录 `sourceHost`（如 `"encryptedstorage-storage.zhaopin.com"`），**严禁落盘或输出含临时签名的完整 `fileUrl` query**。
     - 固定字段：`isCandidateOriginalAttachment: false`、`materialType: "platform-online-resume-export"`、`source: "zhilian-official-save-local"`、`format: "pdf"`、`ext: ".pdf"`、`sha256`、`bytes`、`contentType: "application/pdf"`、`jobNumber`、`resumeNumber`、`resumeLanguage`。
5. **错误分级（严格风控停机 vs 非停机业务不可导出）**：
   - **触发 `platform-stop.json`（Hold）**：`HTTP 401/403/429`、`isLoggedIn === false`、`isChallenge === true`、`isRisk()` 命中风控/限流/掉登录文案 → `guardedRequest` 立即写 `platform-stop.json`、抛出 `ZHILIAN_PLATFORM_PAUSED`（exit code 3 `blocked`），**0 重试**。
   - **不触发 `platform-stop.json`（Non-Hold）**：`saveLocal/getFile` 返回 `ERROR`/`PROCESSED_NO_FILE`/`FAIL`/`EXCLUSIVE_COMPANY_FAIL`、轮询 10 次超时（`ZHILIAN_ONLINE_EXPORT_TIMEOUT`）、下载非 PDF 或空文件（`ZHILIAN_ONLINE_EXPORT_INVALID`）、单人暂不可导出（`ZHILIAN_ONLINE_EXPORT_UNAVAILABLE`）→ 返回结构化错误（在 `cli/errors.mjs` 注册映射），**绝不锁死整号**。

---

## 3. Part 2 — `ciqtek-zhiyu-dsh` 工作台触发、预览与受控手动推知遇

### 3.1 数据模型与物理隔离演进（零破坏兼容）

涉及文件：`packages/dsh-plugin-recruiting/src/shared/types.ts`、`src/host/services/talent-pool-store.ts`、`src/host/services/capture-batch-store.ts`

1. **物理存储严格隔离（铁律不变）**：
   - 候选人本人上传原件：`candidates/<dir>/attachments/` + `profile.attachment`（`kind: 'original_attachment'`）。
   - 平台官方在线导出：`candidates/<dir>/online-export/` + `profile.onlineResumeExport`（`kind: 'platform_online_export'`）。
   - **绝对禁止**把智联官方 PDF 写入 `attachments/` 或改写 `profile.attachment.verified = true`。
2. **类型扩展**：
   - `TalentPoolOnlineResumeExport.source` 扩展为：`'liepin_sphinx_generate_doc' | 'zhilian_official_save_local'`（`archiveOnlineResumeExport` 增加可选 `source` 入参，按 `platform` 默认映射，不再硬编码 `'liepin_sphinx_generate_doc'`）。
   - `TalentPoolIndexEntry`（保持**严格零 PII**）：保留既有 `hasOnlineResumeExport?: boolean`，新增非 PII 摘要字段：
     - `onlineResumeExportFormat?: 'pdf' | 'word' | null`
     - `onlineResumeExportSha256?: string | null`
     - `onlineResumeExportFilename?: string | null`
     - `onlineResumeExportSource?: 'liepin_sphinx_generate_doc' | 'zhilian_official_save_local' | null`
     - `onlineResumeExportSizeBytes?: number | null`
     - `onlineResumeExportArchivedAt?: string | null`
   - `ReviewCandidate`（供左侧列表、复选框、推知遇确认弹框免二次请求即可判权）：新增可选只读镜像字段：
     - `onlineResumeExport?: { kind: 'platform_online_export'; format: 'pdf' | 'word'; verified: boolean; sha256: string | null; filename: string | null; sizeBytes?: number | null; source?: 'liepin_sphinx_generate_doc' | 'zhilian_official_save_local' | null; archivedAt?: string | null } | null`
   - 推送审计字段：
     - 新增 `export type PushMaterialSourceKind = 'original_attachment' | 'platform_online_export'`。
     - `PushTransaction` 新增 `materialSourceKinds?: Record<string, PushMaterialSourceKind>`。
     - `CandidatePushState` 新增 `fileSourceKind?: PushMaterialSourceKind | null`。

### 3.2 仅入校准台自动导出触发（Workbench-Entry-Only）

新增宿主机复用辅助函数 `maybeAutoExportZhilianOfficialPdf(...)`（位于 `packages/dsh-plugin-recruiting/src/host/tools.ts` 或独立 `zhilian-online-export-helper.ts`，经 `NodeCliRunner.exportZhilianOnlineResume()` 调用 `recruit-zhilian export-online-resume --execute`）。

#### 精确触发钩子（ONLY 3 处进入前台校准工作台的智联路径）
| 触发路径 | 代码位置 | 触发前提 | 说明 |
| :--- | :--- | :--- | :--- |
| **Hook 1：已打招呼入台** | `tools.ts` → `recruit_channel_greet` (`execute === true && result.ok` 且 `platform === 'zhilian'`) | 在 `recordCandidateGreeted` + `captureBatchStore.recordResumeCapture({ greeted: true })` 之后 | 推荐/搜索候选人打招呼成功后首次进入校准工作台，立刻补齐智联官方 PDF |
| **Hook 2：活跃 IM 在线简历入台** | `tools.ts` → `recruit_channel_resume` (`platform === 'zhilian'` 且 `finalChannel === 'im'`) | 仅在 `finalChannel === 'im'` 触发 `captureBatchStore.recordResumeCapture` 分支内 | 活跃 IM 会话（含候选人主动来聊）进入校准工作台时自动导出 1 次；`recommend`/`search` 分支 **100% 跳过** |
| **Hook 3：附件到达入台** | `tools.ts` → `recruit_channel_download` (`platform === 'zhilian'`, Step B) | 在 Step A 在线简历补全之后、与 `autoZhiyuPushService` 解耦的独立 `try/catch` 内 | 补齐含智联虚拟号/联系入口的官方 PDF，供 HR 联系候选人（不影响 Priority 1 本人原件推知遇） |

> **明确禁止自动触发的路径（负向回归必测）**：
> - `recruit_channel_recommend` / `recruit_channel_search`（批量寻访扫描）
> - `recruit_channel_resume` 且 `sourcingChannel !== 'im'`（寻访初筛静默存档）
> - `recruit_channel_conversations` / `recruit_channel_inbox`（批量拉会话列表）
> - `shell-resume-ingestor.ts` 批量扫盘（仅当用户点开某人或显式调用单人按钮时按需导出，不在批量文件监听里发网请求，防止壳脚本批量扫简历引发连环导出风暴）

#### 去重、串行化、频控与容错设计
1. **每人仅 1 次去重**：读取 `TalentPoolStore.getTalentPoolCandidate(uid, 'zhilian')`，若 `profile.onlineResumeExport?.kind === 'platform_online_export' && profile.onlineResumeExport.verified && profile.onlineResumeExport.format === 'pdf'` 已存在，直接返回 `{ attempted: false, skippedReason: 'already_exported' }`（手动点击按钮才允许按需强制重导/刷新）。
2. **路由解析**：按优先级提取 `{ jobNumber, resumeNumber, resumeLanguage }`：`originalResume.resumeDetailVo.request.body` → `originalResume.resumeDetailVo.response.data.{candidate,job,resume}` → `profile.contactMeta.zhilian` → `profile.{resumeId,latestJobKey}`；任一必填项缺失则静默跳过 `{ attempted: false, skippedReason: 'missing_route' }`，不报错阻断主流程。
3. **单线串行 + 同 UID 并发合并**：
   - 同 `(accountId, canonicalUid)` 进程内 `inFlightExports` Map 防并发重复发任务；
   - 同智联账号槽位走 `cliRunner.runWithAccountSlot(slot, ...)` 串行排入账号单线通道（底层的 `account.lock` + 1–3s pacing 自动兜底）。
4. **每日自动导出软上限（Anti-Risk Rate Guard）**：
   - 每智联账号槽位每日（按北京时间自然日）自动导出软上限默认 **`40` 次/日**（可通过环境变量 `DSH_ZHILIAN_AUTO_EXPORT_DAILY_CAP` 调整，设为 `0` 可临时关闭自动导出）；超限返回 `{ attempted: false, skippedReason: 'daily_auto_cap_reached' }`，不影响 HR 手动一键按钮。
   - 若账号已处于 `ZHILIAN_PLATFORM_PAUSED` / 停止态，自动导出前立即短路跳过。
5. **独立容错与 45s 软超时**：包裹在独立 `try/catch` + `withSoftTimeout(..., 45_000, 'ZHILIAN_ONLINE_EXPORT')`，任何超时/失败仅记录结构化 `onlineResumeExportHydration` 字段，**绝不阻塞** `greet` / `resume` / `download` 落盘或 `AutoZhiyuPushService`。

### 3.3 手动一键补导、工作台内联 PDF 预览与 Electron 链接点击实测结论

#### HTTP API 扩展（`packages/dsh-plugin-recruiting/src/host/http-api.ts`）
1. **`GET /api/recruiting/talent-pool/:uid/online-export`**（第 1428 行）：
   - 默认行为**完全不变**：仍返回 `Content-Disposition: attachment; ...`（100% 保持 Item #242 测试契约）。
   - 新增可选 query `?disposition=inline`：**当且仅当 `resolvedExport.mimeType === 'application/pdf'` 时**返回 `buildInlineContentDisposition(resolvedExport.filename)`，供工作台 `<iframe className="er-pdf-iframe">` 直接内联渲染 PDF（非 PDF 文件一律强制 `attachment`）。
2. **`POST /api/recruiting/talent-pool/:uid/export-online-resume`**（第 1466 行）：
   - 放开 `detail.profile.platform === 'zhilian'`（连同既有 `'liepin'`；`boss`/`51job` 继续返回 `400 ONLINE_EXPORT_PLATFORM_UNSUPPORTED`）。
   - 智联分支固定 `format = 'pdf'`，解析智联账号槽位（按 `profile.accountId` 精确匹配，回退默认槽位）与 `{ jobNumber, resumeNumber, resumeLanguage }`，调用 `cliRunner.exportZhilianOnlineResume(...)`，归档后 `captureBatchStore.notifyExternalChange('zhilian')` 刷新前端状态。

#### Electron 内联 PDF 链接点击实证审计（关键 UX 决策）
直接审计本机生产版 `/Applications/DeepSeek Harness.app/Contents/Resources/app.asar -> lib/main.js` 中 `createWindow`（主渲染窗口，承载 `ReviewWorkbench.tsx`）的导航与弹窗策略：
- `window.webContents.setWindowOpenHandler`（`lib/main.js @987585`）：对 `http:`/`https:` 调用 `shell.openExternal(url)` 并返回 `{ action: "deny" }`。
- `window.webContents.on("will-navigate")`（`lib/main.js @990147`）：对非同源 `http:`/`https:` 阻止主窗口跳转并调用 `shell.openExternal(url)` —— **但 Electron `will-navigate` 仅拦截主框架，不拦截 `<iframe>` 子框架导航**。
- `ReviewWorkbench.tsx` 第 3469 行 `<iframe className="er-pdf-iframe" src={...}>` 未加 `sandbox` 属性，Chromium 内置 PDFium 可正常渲染同源 `application/pdf`。

由此识别出 HR 在工作台内点击智联官方 PDF 中 `https://rd6.zhaopin.com/...` 虚拟号/联系链接时的**两个真实边界问题**：
1. **子框架拦截风险**：若 PDFium 对某些 `/URI` 触发当前 `<iframe>` 内跳转而非新开窗口，`will-navigate` 不会拦截，而 `rd6.zhaopin.com` 的 `X-Frame-Options` / CSP 会导致 iframe 变成白屏/拒绝连接。
2. **登录态割裂风险**：即便 PDFium 触发 `setWindowOpenHandler` → `shell.openExternal(url)` 用系统默认浏览器（Safari/Chrome）打开 `https://rd6.zhaopin.com/...`，若该落地页依赖智联招聘端登录态，而 HR 仅在 DSH 左侧内嵌「智联」页（`persist:dsh-recruit-zhilian` 分区）登录过，系统浏览器仍可能要求重新登录。

#### 纯插件 UX 方案（零 DMG 重编）
1. **工作台文档视角标签（`ReviewWorkbench.tsx`）**：
   - `WorkbenchDocMode` 扩展为 `'pdf' | 'online_pdf' | 'resume' | 'raw'`。
   - 在 `er-doc-seg` 分段栏中，当 `activeOnlineResumeExport?.verified && activeOnlineResumeExport.format === 'pdf'` 时，在「在线简历」旁显示独立视角按钮：
     - 智联显示「**智联官方 PDF**」（带非原件小标提示）；猎聘若已导 PDF 也可复用「**官方 PDF**」。
   - 默认视角策略：有本人原件 → 优先 `pdf`（原件 PDF/图片）；智联无本人原件但已有智联官方 PDF → 默认切到 `online_pdf`（直接可见官方排版与联系入口）或保留一键切换；其余默认 `resume`。
2. **官方 PDF 顶部醒目声明条 + 实用工具栏**：
   - 顶部轻量声明条：`智联官方导出 PDF（含智联联系/扫码入口 · 非候选人本人上传附件）`。
   - 右上角工具栏按钮：
     - 「**下载智联官方 PDF**」（走 `handleDownloadAttachment`，保存 `.pdf` 到本机，HR 可直接在 macOS 预览/发给面试官）；
     - 「**系统预览打开**」（复用既有 `onOpenExternalAttachment` 回调调用宿主机打开归档只读路径，若宿主未提供则隐藏）；
     - 「**复制智联联系链接**」（可选增强：仅当宿主机从本地 PDF `/URI` 注释中提取到符合 `https://*.zhaopin.com` / `https://*.zhaopin.cn` 白名单的链接时，经本地已鉴权详情接口返回，HR 一键复制或在左侧已登录的智联内嵌页打开；**严禁写入 `index.json`、日志或暴露给外部 HM / `@xs` / Bot 工具**）；
     - 轻提示文案：「如 PDF 内链接无法直接跳转或提示登录，请点击「下载智联官方 PDF」在系统预览打开，或前往左侧「智联」页查看联系」。
3. **存量补导一键按钮**：
   - 当 `activePlatform === 'zhilian'` 且 `!activeOnlineResumeExport?.verified` 时，在「在线简历」与工具条提供「**导出智联官方 PDF**」按钮（复用 `trigger-online-export-btn` 交互），导出成功后自动刷新详情并切换至 `online_pdf` 预览。

### 3.4 受控手动推知遇资格与三重防线（`ZhiyuPushService` + `ZhiyuClient` + `AutoZhiyuPushService`）

#### 推送资格总矩阵
| 平台 | 已核本人上传原件 (`attachment.verified`) | 已核官方在线导出 (`onlineResumeExport.verified`) | 手动推知遇（工作台 / HTTP / Mobile） | Bot 工具 `recruit_zhiyu_push`（需人工确认） | 定稿自动推（`AutoZhiyuPushService`） |
| :--- | :---: | :---: | :--- | :--- | :--- |
| 四平台任意 | ✅ | 任意 | **允许**（Priority 1：`original_attachment`） | **允许**（Priority 1：`original_attachment`） | **允许**（过 G0–G6 全部 7 关） |
| **智联 (`zhilian`)** | ❌ | ✅ (`format: 'pdf'`, `zhilian_official_save_local`) | **允许**（Priority 2：`platform_online_export`，强标「智联官方 PDF」） | **允许（受控预览强披露）**：`readyCandidates` 必须携带 `fileSourceKind: 'platform_online_export'`，预览文案显式声明「智联官方导出 PDF，非本人上传附件」，经 HR 确认后方可 `execute: true` | **硬阻断**（`MISSING_VERIFIED_ATTACHMENT`） |
| **猎聘 (`liepin`)** | ❌ | ✅ (`liepin_sphinx_generate_doc`) | **硬阻断**（`ORIGINAL_ATTACHMENT_REQUIRED`） | **硬阻断** | **硬阻断** |
| BOSS / 51job | ❌ | ❌ | **硬阻断** | **硬阻断** | **硬阻断** |

#### 代码级防线与审计真实性设计
1. **独立校验函数（不动原有严格原件校验）**：
   - `zhiyu-client.ts` 保留 `validateAndReadOriginalAttachment(candidate)` 语义 100% 不变（仍硬校验 `attachment.kind === 'original_attachment' && verified === true`）。
   - 新增 `validateAndReadPushMaterial(candidate, { allowZhilianOfficialExport: boolean })`：
     - **Priority 1**：若 `candidate.attachment.kind === 'original_attachment' && verified === true` → 走 `validateAndReadOriginalAttachment`，返回 `fileSourceKind: 'original_attachment'`。
     - **Priority 2**：仅当 `allowZhilianOfficialExport === true && candidate.platform === 'zhilian'` 且 `candidate.onlineResumeExport` 满足：`kind === 'platform_online_export'`、`verified === true`、`format === 'pdf'`、`source === 'zhilian_official_save_local'`、路径非符号链接、大小 `1B..30MB`、前 5 字节 `%PDF-`、且真实 SHA-256 === 记录 `sha256` → 返回 `fileSourceKind: 'platform_online_export'`。
     - 其余情况一律抛出 `ORIGINAL_ATTACHMENT_REQUIRED`（含猎聘官方导出与所有自动推调用）。
2. **`AutoZhiyuPushService` 三重纵深防线**：
   - **防线 1（Gate G2）**：`auto-zhiyu-push-service.ts` 第 175 行保持硬校验 `profile.attachment?.kind === 'original_attachment' && profile.attachment.verified === true`，不读 `onlineResumeExport`。
   - **防线 2（`ZhiyuPushService.executeAutoPush`）**：显式传 `allowZhilianOfficialExport: false` 给 `inspectCandidates(...)` 与 `zhiyuClient.pushBatch(...)`。
   - **防线 3（`ZhiyuClient.pushBatch`）**：当 `params.pushMode === 'auto'` 时，即使调用方传错参数也强制 `allowZhilianOfficialExport = false`，并断言所有候选人 `fileSourceKind === 'original_attachment'`，否则抛 `ORIGINAL_ATTACHMENT_REQUIRED`。
3. **非冒充（Non-Misrepresentation）UI 与审计标签**：
   - `ZhiyuPushService.materializeRoundForPush()` 写入轮次文件时，**绝不**把智联官方 PDF 塞进 `candidate.attachment`；`candidate.attachment` 保持 `{ kind: 'none', verified: false, ... }`，而将 `onlineResumeExport` 独立落入 `ReviewCandidate.onlineResumeExport` 字段。
   - `ZhiyuClient.pushBatch()` 构建知遇 `reportMarkdown` 与候选人 `reason` 时，对 `fileSourceKind === 'platform_online_export'` 的候选人自动附加显式来源声明：
     - 推荐理由尾部附加：`【简历文件来源：智联官方导出 PDF（非候选人本人上传附件）】`
     - 批次报告 Markdown 对应候选人行标注：`文件来源：智联官方 PDF（非本人上传附件）`
   - `review-utils.ts`：`canSelectCandidateForPush(candidate)` 扩展为：
     - `hasVerifiedOriginal`（四平台均放行），**或**
     - `isZhilianOfficialExportPushable(candidate)`（仅 `platform === 'zhilian'` 且 `onlineResumeExport?.kind === 'platform_online_export' && verified && format === 'pdf'`），且 `pushState.status` 为 `not_pushed` 或 `failed`。
     - 新增辅助函数 `resolveManualPushFileSourceKind(candidate): 'original_attachment' | 'platform_online_export' | null`，统一驱动 `ReviewWorkbench.tsx` 按钮态、工具提示与 `PushPreviewModal` 表格标签。
   - `Modals.tsx`（`PushPreviewModal`）：
     - 表格「文件核验」列按来源区分展示：
       - `original_attachment`：绿色徽章 `✓ 本人原件 · <sha8>`
       - `platform_online_export`：琥珀/蓝色徽章 `智联官方 PDF · <sha8>` + 副标 `非本人上传附件`
     - 若待推清单包含任一 `platform_online_export` 候选人，顶部提示条明确告知：「本次推送包含智联官方导出 PDF（非候选人本人上传附件），系统将在知遇推荐理由与批次报告中自动标明来源。」

### 3.5 安全、Bot 隔离与移动端兼容边界

1. **`@xs` 销售提成隔离（42/42）与 `[DINGTALK_HM_SESSION]` 外部用人部门隔离**：
   - 不新增任何跳过 `dsh-plugin.ts` 工具隔离层的路由或工具；`@xs` 继续硬禁止所有 `recruit_*` 工具，`[DINGTALK_HM_SESSION]` 继续硬禁止 `recruit_zhiyu_push`、`recruit_zhiyu_reviewers`、`recruit_calibration_*` 与 `AutoZhiyuPushService`。
   - `BotPushReadyCandidate` 新增 `fileSourceKind: 'original_attachment' | 'platform_online_export'`，Bot 侧提示词与工具返回文案明确区分「本人原件」与「智联官方 PDF（非本人上传附件）」。
2. **`services/relay-gateway`**：**0 diff**（完全不触碰中继网关）。
3. **`apps/mobile` 移动端兼容性**：
   - 本阶段新增字段（`ReviewCandidate.onlineResumeExport`、`TalentPoolIndexEntry.onlineResumeExport*`、`CandidatePushState.fileSourceKind`）均为**向后兼容的可选字段**，现有 Flutter 客户端（`apps/mobile/lib/core/recruiting_models.dart`）可零改动正常解析，不破坏既有页面与推知遇流程。
   - 旧版移动端仍以 `attachment.hasVerifiedOriginal` 控制推知遇入口（安全保守）；如需在移动端同步开放智联官方 PDF 预览与手动直推，可作为独立 Follow-up 子项补充 `GET /recruiting-mobile/talent-pool/:uid/online-export` 与 Flutter UI 徽章（`RecruitingMobileBridge` 的 `POST /recruiting-mobile/zhiyu/push` 已复用 `ZhiyuPushService.executePushForHttp`，后端天然就绪）。

---

## 4. DMG 重编评估与分阶段里程碑

### 4.1 是否需要重编桌面端 DMG？
**结论：不需要（100% 纯插件 + `recruiting-skills` CLI 可独立交付）。**
- 实测 `data.fileUrl` 域名为 `encryptedstorage-storage.zhaopin.com`，已被 `patches/dsh-desktop-recruiting-bridge.patch` 中 `PARTITION_DOWNLOAD_POLICIES.zhilian.httpsDomains`（`zhaopin.com`）与 `packages/zhilian/scripts/api.mjs` `safeDownloadURL` 双重覆盖。
- 实测生产版 `DeepSeek Harness.app` `mainWindow` 已启用 `setWindowOpenHandler -> shell.openExternal`，且通过纯插件侧的 `?disposition=inline` 内联 PDF 预览 + 「下载智联官方 PDF」+ 「系统预览打开 / 复制联系链接」兜底，完全规避 Electron iframe 子框架导航与跨浏览器登录态问题，**`patches/` 零改动**。

### 4.2 实现里程碑（Phase 2 建议拆分）

| 里程碑 | 目标仓库 | 核心交付内容 |
| :--- | :--- | :--- |
| **M1：智联 CLI 导出能力** | `recruiting-skills` (`packages/zhilian`) | 新增 `scripts/online-export.mjs`、接入 `cli/commands.mjs` + `cli/dispatch.mjs` + `cli/errors.mjs`、更新 `references/api-catalog.json`、`safeDownloadURL` 针对 `encryptedstorage-storage.zhaopin.com` 增补单测、补齐 `export-online-resume` 离线预览/执行/非停机失败/风控停机单测 |
| **M2：宿主机存储、触发与受控推知遇** | `ciqtek-zhiyu-dsh` (`packages/dsh-plugin-recruiting/src/host` + `src/shared`) | 泛化 `TalentPoolOnlineResumeExport` & `archiveOnlineResumeExport`、`NodeCliRunner.exportZhilianOnlineResume()`、Workbench-Entry-Only 3 处触发钩子 + 去重/日上限、`http-api.ts` 放开智联导出与 `?disposition=inline`、`ZhiyuClient`/`ZhiyuPushService` Priority 1/2 校验与审计标注、`AutoZhiyuPushService` 三重防线 |
| **M3：工作台内联预览与手动推 UI** | `ciqtek-zhiyu-dsh` (`packages/dsh-plugin-recruiting/src/client`) | `review-utils.ts` 智联手动推资格、`ReviewWorkbench.tsx` 新增 `online_pdf` 视角 + 「导出智联官方 PDF」+ 下载/外链兜底工具条、`Modals.tsx` `PushPreviewModal` 显式区分「本人原件」与「智联官方 PDF（非本人上传附件）」 |
| **M4：回归验证与捆绑验证** | 双仓 | 运行双仓全量测试 + `item-251` 专项测试矩阵 + `bundle-recruiting-cli.mjs` 产物验证 |

---

## 5. 验证矩阵（Verification Matrix）

| 编号 | 仓库 | 测试场景 | 预期结果 |
| :--- | :--- | :--- | :--- |
| **V1** | `recruiting-skills` | `recruit-zhilian export-online-resume` 缺省预览（无 `--execute`） | 0 网络请求，`meta.preview: true`，`isCandidateOriginalAttachment: false`，`localBudgetKind: null` |
| **V2** | `recruiting-skills` | Mock `createExportTask` → `saveLocal/getFile`（先 `PROCESSING` 后 `READY`）→ `encryptedstorage-storage.zhaopin.com` 下载 `%PDF-1.4` | 校验 `safeDownloadURL` 通过、`0600` 原子写入 `online-exports/<sha256>.pdf`、sidecar 不含签名 query、`isCandidateOriginalAttachment: false` |
| **V3** | `recruiting-skills` | Mock 下载跳转至非 `zhaopin.com`/`zhaopin.cn` 域名或返回非 `%PDF-` / <2KB / >20MB | 硬拒 `DOWNLOAD_HOST_NOT_VERIFIED` / `ZHILIAN_ONLINE_EXPORT_INVALID`，不落盘 |
| **V4** | `recruiting-skills` | Mock `saveLocal/getFile` 返回 `EXCLUSIVE_COMPANY_FAIL` / `PROCESSED_NO_FILE` / 10 次超时 | 返回 `ZHILIAN_ONLINE_EXPORT_UNAVAILABLE` / `TIMEOUT`，**不写 `platform-stop.json`** |
| **V5** | `recruiting-skills` | Mock `createExportTask` 返回 HTTP `401`/`403`/`429` 或风控文案 | 0 重试、立即写 `platform-stop.json` 并返回 `ZHILIAN_PLATFORM_PAUSED` |
| **V6** | `ciqtek-zhiyu-dsh` | 智联 `recruit_channel_recommend` / `recruit_channel_search` / 非 IM `recruit_channel_resume` / `recruit_channel_conversations` | **0 次调用** `exportZhilianOnlineResume`（严禁批量寻访导出） |
| **V7** | `ciqtek-zhiyu-dsh` | 智联 `recruit_channel_greet` (`execute: true`) / IM `recruit_channel_resume` / `recruit_channel_download` | 首次自动导出 1 次并归档到 `online-export/`（绝不污染 `attachments/`）；二次进入因 `onlineResumeExport.verified` 自动跳过；导出失败绝不阻塞 greet/download/autoPush；超过每日软上限跳过 |
| **V8** | `ciqtek-zhiyu-dsh` | `POST /api/recruiting/talent-pool/:uid/export-online-resume` + `GET .../online-export` | 智联与猎聘均支持按需导出，BOSS/51job 返回 400；`GET .../online-export` 默认 `attachment`，`?disposition=inline` 对 PDF 返回 `inline`、对 Word 仍强制 `attachment` |
| **V9** | `ciqtek-zhiyu-dsh` | `ZhiyuPushService` 手动推：智联仅有 `onlineResumeExport` PDF | **允许推送**，真实 SHA-256 校验通过，报告与 `reason` 含「智联官方导出 PDF（非候选人本人上传附件）」，`PushTransaction.materialSourceKinds[uid] === 'platform_online_export'`，`profile.attachment.verified` 仍为 `false` |
| **V10** | `ciqtek-zhiyu-dsh` | `ZhiyuPushService` 手动推：智联同时拥有本人附件与官方 PDF | **严格优先 Priority 1 本人原件**（上传本人附件 SHA-256，`fileSourceKind === 'original_attachment'`） |
| **V11** | `ciqtek-zhiyu-dsh` | **负向回归**：`AutoZhiyuPushService` + `ZhiyuPushService.executeAutoPush` + `ZhiyuClient.pushBatch({ pushMode: 'auto' })` 面对仅有 `onlineResumeExport` 的智联/猎聘候选人 | **全部三层硬阻断**（`MISSING_VERIFIED_ATTACHMENT` / `ORIGINAL_ATTACHMENT_REQUIRED`），0 网络写入 |
| **V12** | `ciqtek-zhiyu-dsh` | **负向回归（Item #242）**：猎聘仅有 `onlineResumeExport`（PDF 或 Word）执行手动推与自动推 | **全部硬阻断**（`ORIGINAL_ATTACHMENT_REQUIRED`），与 Item #242 行为 100% 一致 |
| **V13** | `ciqtek-zhiyu-dsh` | UI 渲染测试（`ReviewWorkbench.tsx` + `Modals.tsx`） | 智联无原件有官方 PDF 时展示「智联官方 PDF」内联预览标签、下载/提示工具条、勾选与「推知遇」可用、弹框显式展示「智联官方 PDF（非本人上传附件）」徽章；存量智联无官方 PDF 时展示「导出智联官方 PDF」按钮 |
| **V14** | `ciqtek-zhiyu-dsh` | 安全与隔离回归（`@xs` 42/42、`[DINGTALK_HM_SESSION]`、`services/relay-gateway` 0 diff） | 全部既有隔离测试绿灯，零回归 |
