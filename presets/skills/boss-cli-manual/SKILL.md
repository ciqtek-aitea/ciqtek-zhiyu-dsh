---
name: boss-cli-manual
description: BOSS直聘（boss）27 原生工具与 recruit-boss CLI 精确参数契约、推荐池与搜索页字段差异对照、跨城开关、未读收件与风控秒停手册。执行任何 BOSS直聘寻聘、收附件或沟通任务时严格遵照本手册。
---

# BOSS直聘（`boss`）精准 CLI 与原生工具手册

> **总原则**：统一调用 DSH 内置 `recruit_channel_*` 原生工具（固定传 `platform: "boss"`），严禁手写 bash/node 脚本绕路、严禁翻阅 `recruiting-skills` 源码。需要核实冷门字段时零网络调用 `recruit_channel_search({ platform: "boss", schemaOnly: true })`。

---

## 一、标准确定性执行流水线（收到任务即自主跑完，不反问）

1. **查账号与核验身份**：多账号场景先零网络调 `recruit_channel_accounts({ platform: "boss" })` 查看各槽位备注名/实名与在线态；所有 `recruit_channel_*` 工具均支持可选 `account` 参数（槽位 ID、备注名或实名；写操作多号歧义时返回 `ACCOUNT_DISAMBIGUATION_REQUIRED` 需向 HR 确认）；核验身份调 `recruit_channel_whoami({ platform: "boss" })`
   - **账号状态判读铁律**：`recruit_channel_accounts` 返回 `state: "human_gui"` 且 `aiCanExecute: true` 时表示**正常空闲就绪**（非人工接管阻塞），直接调用 `search`/`recommend`/`resume`/`greet` 等寻聘工具即可自动托管，**严禁谎报“人工接管/AI 未接管”或催 HR 去页面点恢复按钮**！平台内嵌页零告警横幅与排障按钮，严禁引导 HR 去页面看黄条/红条或点「一键安全恢复 / 核对并安全清理残留锁 / 交由 AI 托管 / 勾选核验并解除暂停」；只有 `aiCanExecute: false` 时才按 `blockedReason` 汇报真卡点，所有异常说明与恢复/清锁统一收口到 Bot 对话由 `@zp` 或本专员以业务人话处理。
   - **BOSS 风控敏感**：一旦 `whoami` 或任何接口返回掉线、验证码、滑块风控 → **0 重试立即停止**，汇报总控并引导 HR 在官方页面完成扫码/验证后直接在对话中告诉 `@zp` 或本专员恢复（走统一 `recruit_channel_handover_control(action: "verify_and_recover", platform: "boss", confirmedByUser: true, userCommandQuote: "<HR本轮原话>", reason)` 正规核验，仅受理 HR 本轮直接明确肯定恢复指令，无需页面点击）。
2. **定位职位与主画像**：
   - `recruit_channel_jobs({ platform: "boss" })` → 获取真实 `jobId`（`encryptJobId`）与 `jobPrompt`。
   - `recruit_job_prompt_get({ jobTitle: "<岗位名>", platform: "boss" })`（或优先核对引擎搜前自动注入的校准台真源快照）→ 获取统一主画像 + BOSS 极简检索词；**以校准台最新界定与 `platformKeywords.boss` 为唯一口径真源**，自动覆盖定时任务或历史对话中的旧初筛要求与旧词表（仅校准台为空时回退任务文案）。
3. **查真实搜索畅聊卡余量、寻访与未读收件（严格单线先后推进，严禁并发）**：
   - **收件跟进（每轮必做首步）**：先调 `recruit_channel_inbox({ platform: "boss", mode: "reconcile" })` 全账号跨岗扫收件，清点待收附件、待接受附件邀请（`pendingResumeAccept: true`）、其他在招岗待收附件与 72h 兜底名单，优先 `accept_attachment` → `download` 归档入校准台；若返回 `unreadState: "unverified_fallback"` 或 `"partial_unread"`，须先对 `recommendedHistoryChecks` 与置顶候选人发起/时间变动会话逐人调 `recruit_channel_history` 核查，绝不跳过直接打招呼；若返回 `crossJobBacklogNotice`（其他在招岗真实积压或已确认下线老岗 `offlineJobsBacklog.topUnaskedJobs`），必须在汇报末尾如实上呈 `@zp` 主动告知 HR 或一次性询问归档静音。
   - **免费推荐优先 & 搜索畅聊卡零空转铁律**：优先调用 `recruit_channel_recommend` 挖免费推荐池；涉及搜索池前调 `recruit_channel_quota({ platform: "boss" })` 读取真实 `search-chat` 余量与 `bossSearchChatSummary`（绝不编造数字）。未获 HR 对话授权或余量为 `0` 时，调用 `recruit_channel_search` 会在 0 搜索页立即拦截（`BOSS_SEARCH_CHAT_CARDS_EMPTY` / `BOSS_PAID_SEARCH_APPROVAL_REQUIRED`）——0 张立即切免费推荐池；>0 张先挖免费推荐池并一次性如实汇报真实余额向 `@zp`/HR 请示授权（**严禁引导 HR 去点根本不存在的「BOSS 页签预算开关」**）。获 `@zp` 通过 `recruit_ops_control(configure_boss_paid_search)` 解锁后，进入 `user-target-unlimited` 模式（不设单轮卡数上限，仅受本轮打招呼目标、防封节拍与真实余量 > 0 硬约束，绝不触发现金充值）。
4. **读完整在线简历全文 → 合适即打招呼再入「校准台」（不打招呼不进前台）**：
   - 列表卡片仅用于初筛与去重；初筛与打招呼前必须调 `recruit_channel_resume` 读取完整 `resumeText`（静默归档至人才库）。
   - 对照岗位 JD 确认合适后，当场调 `recruit_channel_greet(execute: true)` 打招呼（自动晋升进入前台校准台），并每 **3~5 位** 调用 `recruit_round_save_review`（仅防单次 JSON 输出截断，不限制本轮读取在线简历总数；逐字 `sourceQuote` + 缺失项进 `gaps`；**`attachment` 与 `pushState` 均省略，由宿主机自动从本地留痕库回填，切勿手写占位值**）；不合适的不打招呼、不进前台校准台。新岗未定稿时提醒首轮小批量（先打 5~10 个招呼）进台校准，不堆未打招呼噪声。
   ```json
   {
     "platform": "boss",
     "roundId": "boss-<jobSlug>-<yyyymmdd>",
     "mergeMode": "merge",
     "jobContext": { "key": "<jobId>", "title": "<岗位名>", "requirements": "<核心硬门槛>" },
     "candidates": [
       { "uid": "<uid>", "name": "<姓名>", "decision": "recommend", "score": 82, "summary": "<一句话结论>", "evidence": [{ "claim": "<要点>", "sourceQuote": "<简历原文逐字子串>" }], "gaps": ["<待核项>"], "draftReason": "<推荐理由>" }
     ]
   }
   ```
5. **校准台跟进方案 B 确认**：
   - 若 HR 要求跟进校准台里的人（如索要附件/发消息），先调 `recruit_calibration_list` 查清原 `accountId` 与原件/会话态，列简洁确认清单等 HR 回「确认」后再按原账号 `execute: true` 执行。

---

## 二、精确工具参数契约（**核心坑点：推荐池与搜索页字段不同，严禁混用！**）

### 1. 推荐牛人：`recruit_channel_recommend`
- 分页参数：`startPage`（默认 `1`，范围 `1~1000`）、`maxPages`（每次建议 `1~2` 页，避免长耗时或触发风控）、`limit`（默认 `20`）、`resume: true`（按工作区游标断点续翻，且返回三账守恒字段 `totalReturned` / `freshCount` / `visibleCount` / `unshownFreshCount` 与 `pendingEvaluationSummary`）。
- 筛选条件放在 `extraInput.filters` 或 `input.filters` 内（两者均支持，严禁在 `filters` 里写 `jobId`/`encryptJobId`）：

```json
{
  "platform": "boss",
  "jobId": "<jobId>",
  "startPage": 1,
  "maxPages": 1,
  "limit": 20,
  "input": {
    "filters": {
      "degree": "203",
      "experience": "105",
      "schoolLevel": "1104",
      "onlyThisCityCode": "0",
      "notSeenDays": "14"
    }
  }
}
```

- **`recommend` 精确字段与编码**：
  - `degree`：`"202"` 大专、`"203"` 本科、`"204"` 硕士、`"205"` 博士
  - `experience`：`"109"` 在校/应届、`"110"` 25年毕业、`"111"` 26年毕业、`"112"` 26年后毕业、`"103"` 1年以内、`"104"` 1-3年、`"105"` 3-5年、`"106"` 5-10年、`"107"` 10年以上（也可直接传上述中文标签）
  - `school` / `schoolLevel`、`"schoolOpen"`、`"underGraduateOpen"`、`"studyAbroadOpen"`
  - **跨城筛选必看**：职位本城默认限制 `onlyThisCityCode="1"`；需要跨城看人时**必须显式传 `onlyThisCityCode: "0"`** 并核对返回城市；合肥 `cityCode` = `"101220100"`。
  - 推荐池专属字段：`activeTime`、`recentNotView`、`notSeenDays`、`exchangeResumeWithColleague`、`geekKeywords`、`major`、`applyStatus`、`switchFreq`、`salaryLow`/`salaryHigh`。

### 2. 条件搜索：`recruit_channel_search`
- **切记与 `recommend` 的 3 处字段差异**：
  - 活跃度：搜索用 **`activeness`**（推荐用 `activeTime`）
  - 过滤已看：搜索用 **`viewResume: true`**（推荐用 `recentNotView`）
  - 过滤同事交换：搜索用 **`exchangeResume: true`**（推荐用 `exchangeResumeWithColleague`）
- 筛选条件同样放在 `input.filters` 内，支持中文标签直接自动映射：

```json
{
  "platform": "boss",
  "jobId": "<jobId>",
  "keyword": "硬件工程师 模拟电路",
  "startPage": 1,
  "maxPages": 1,
  "limit": 20,
  "input": {
    "filters": {
      "degree": "本科及以上",
      "schoolLevel": "985",
      "experience": "3-5年",
      "activeness": "近一个月活跃",
      "viewResume": true,
      "sortType": 2
    }
  }
}
```

- **`search` 精确枚举对照**：
  - `degree`：`"大专及以上"` (`"202,205"`) | `"本科及以上"` (`"203,205"`) | `"硕士及以上"` (`"204,205"`) | `"博士"` (`"205,205"`)
  - `schoolLevel`：`"统招本科"` (`"1101"`) | `"双一流"` (`"1102"`) | `"211"` (`"1103"`) | `"985"` (`"1104"`) | `"留学生"` (`"1105"`) | `"QS 500"` (`"1106"`) | `"QS 100"` (`"1107"`)
  - `experience`：`"在校/应届"` (`"-3,-3"`) | `"1年以内"` (`"0,1"`) | `"1-3年"` (`"1,3"`) | `"3-5年"` (`"3,5"`) | `"5-10年"` (`"5,10"`) | `"10年以上"` (`"11,100"`)
  - `activeness`：`"今日活跃"` (`"1"`) | `"3天内活跃"` (`"3"`) | `"7天内活跃"` (`"7"`) | `"30天内活跃"` (`"30"`)
  - `applyStatus`：`"离职-随时到岗"` (`"701"`) | `"在职-暂不考虑"` (`"702"`) | `"在职-考虑机会"` (`"703"`) | `"在职-月内到岗"` (`"704"`)
  - `switchFreq`：`"5年少于3份"` (`"1"`) | `"时间>1年"` (`"2"`)
  - `sortType`：`1` 综合排序、`2` 活跃优先、`3` 匹配度优先

### 3. 读取完整在线简历：`recruit_channel_resume`
```json
{
  "platform": "boss",
  "candidateRef": "<列表返回的 securityId / candidateRef>",
  "input": {
    "candidate": {
      "securityId": "<securityId>",
      "encryptGeekId": "<可选，列表返回则透传>"
    }
  }
}
```
- **不透明 `securityId` 宿主托管与禁空正文误判铁律**：严禁手工删改/截断/拼接列表返回的长 `securityId`，也严禁把纯数字 `uid` 冒充为 `securityId` 传入（优先传数字 `uid` 与未改动的 `candidateRef`，宿主机自动按本账号权威缓存校验/托管，冲突拦截 `BOSS_SECURITY_ID_CONFLICT` / `BOSS_SECURITY_ID_MISSING`）；若读取返回空正文或 `RESUME_READ_INCOMPLETE`，严禁按已读取继续研判或将猜测写入经验记忆。

### 4. 未读会话与本人附件原件
- 统一收件对账（每轮必做首步）：`recruit_channel_inbox({ platform: "boss", mode: "reconcile" })`（默认优先启用原生只读未读回放，失败优雅降级为 `recruiterInitiated` 优先 `50+30` 批量水合且保底保留候选人主动投递会话；若返回 `unreadState: "unverified_fallback"` 或 `"partial_unread"` / `unreadTotal: null` 严禁当作 0 未读或「收件已清」，须先对 `recommendedHistoryChecks` 与顶部 `candidateInitiated`/`tsChanged` 会话调 `recruit_channel_history` 核查，绝不跳过直接打招呼）
- 拉会话列表：`recruit_channel_conversations({ platform: "boss", action: "list", jobId, pageSize: 20 })`（**注意：BOSS 仅支持 `action: "list"`，不支持 `action: "search"`**；查找单人聊天请直接调 `recruit_channel_history`）
- 查消息历史：`recruit_channel_history({ platform: "boss", uid: "<纯数字 uid>" })`（**待接受附件简历唯一判定口径**：仅当历史消息中存在未结案的结构化 `dialog.type === 2` 且同意按钮含 `aid=41` 与 `extends.resumeId` 时才属于 `pendingResumeAccept`；「交换微信 / 交换联系方式」弹窗绝非待接受简历卡，请勿对其调用 `accept_attachment`）
- 查并下载附件原件（含自动接受候选人发来的待接受邀请）：
  1. `recruit_channel_attachments({ platform: "boss", uid: "<纯数字 uid>" })`（或 `recruit_channel_history` 核查消息与待接受附件请求）；
  2. 若存在待接受的候选人附件简历请求，直接调用 `recruit_channel_accept_attachment({ platform: "boss", execute: true, requestId: "...", uid: "<纯数字 uid>", securityId: "<可选 securityId>", friendSource: 0 })` 自动接受（宿主机自动补全 `securityId`/`friendSource` 并保护幂等与退出码 4）；
  3. 接受后立即调用 `recruit_channel_download({ platform: "boss", uid: "<纯数字 uid>" })` → 自动校验 SHA-256 与 MIME 并入库「校准台」→ 研读评分落盘 `recruit_round_save_review`（已开启定稿自动推则由宿主机自动推送；如需手工推知遇，带上 `uid`/账号/原件已核状态/面试官与 HR 明确确认上下文转交 `@zp` 统一调用 `recruit_zhiyu_reviewers` 与 `recruit_zhiyu_push`）。
- **站内沟通补充确认结构化留痕**：在 `recruit_channel_history` 聊天记录中确认了简历未体现的关键实操经历、设备/工艺技能、资格证书（如叉车证）、期望薪资、到岗周期、意向城市或在职状态后，调用 `recruit_round_save_review` 时同步写入 `communicationConfirmations`（必填 `topic`/`label`/`conclusion`/`candidateQuote` 候选人站内原话摘录，严禁脑补、严禁塞入 `evidence` 伪装简历原文、严禁写手机号/邮箱/微信号/身份证号；未证实项放 `gaps`）与 `handoffProfile`（推送知遇时自动携带给面试官，重同步简历或二次评审绝不覆写）。
- **安全自动标已读护栏**：只读 `history` / `attachments` 与中间步骤 `accept_attachment` **永不提前清未读红点**；仅在 `download` 成功校验 SHA-256 归档且无其他待处理附件/提问、或专员终态结单显式调 `recruit_channel_mark_read` 时才清平台红点。

### 5. 沟通写入（直接 1 次原生工具带 `execute: true` 执行，严禁退回 bash 子代理手拼 JSON！）
- **打招呼**（必须先读完完整在线简历全文，受 Guardrail C 硬门禁保护；`input` 传 JSON 对象，也可直接传顶层便捷字段；**防引流铁律**：严禁包含加微信/微信号/vx/wx、留电话/手机号/电话联系或用 WPS/转成 Word 等站外引流词，违者 0 网络硬拒 `OFF_PLATFORM_SOLICITATION_BLOCKED`；首聊打招呼语严格控制在 **35–60 字（代码硬上限 75 字）**，1~2 句自然口语（点出 1 个最核心匹配亮点 + 礼貌邀聊/索要简历附件），严禁堆砌公司长介绍或长段落导致候选人端截断省略号；若触发 `GREETING_TOO_LONG` 直接精简重写为完整句子，严禁生硬截断）：
  - **推荐池打招呼（`source: "recommend"`）**：
    ```json
    {
      "platform": "boss",
      "execute": true,
      "requestId": "boss-greet-<数字uid>-<日期>",
      "source": "recommend",
      "candidate": {
        "uid": "<纯数字 uid / geekId>",
        "securityId": "<卡片 securityId>",
        "encryptJobId": "<encryptJobId>",
        "expectId": "<卡片 expectId>",
        "geekSource": 0
      },
      "jobName": "<岗位名称>",
      "template": "<开场白正文>"
    }
    ```
    - 简写同样支持：`recruit_channel_greet({ platform: "boss", execute: true, requestId: "...", securityId: "<securityId>", uid: "<纯数字 uid>", message: "<开场白>" })` 或 `input: { securityId, uid, message }`——宿主机自动与推荐/搜索持久化缓存合并补全 `candidate`（含数字 `uid`/`geekId`、`expectId`、`encryptJobId`、`geekSource`）、`source`、`jobName` 与 `template`；如需先只读在线预检可传 `preflight: true, execute: false`。
  - **搜索页打招呼（`source: "search"`，无 `template`！）**：
    - `recruit_channel_greet({ platform: "boss", execute: true, requestId: "...", source: "search", candidate: { uid, securityId, encryptJobId, searchChatCardCostCount }, searchChatBudgetRemaining: "unlimited" })`（已获 HR 对话授权 `user-target-unlimited` 时可省略 `searchChatBudgetRemaining` 或传 `"unlimited"`，宿主机自动按账号策略注入且不设 10 张截断上限；搜索聊由平台处理，宿主机自动剥离 `template`/`message`，实时余量不足即 fail-closed 绝不现金充值）。
- **标已读**（走官方合规 `handledEvidence` 路径，宿主机自动查询最新候选人来信 `mid` 并生成记录文件）：
  - `recruit_channel_mark_read({ platform: "boss", execute: true, uid: "<纯数字 uid>", reason: "已审阅候选人来信" })`。
- **发消息 / 索要附件 / 接受附件邀请**（直接 1 次原生调用即可，`input` 必须是 JSON 对象或直接用顶层字段）：
  - `recruit_channel_send({ platform: "boss", execute: true, requestId: "...", uid: "<纯数字 uid>", friendSource: 0, message: "<正文>" })`（等价于 `input: { conversation: { uid, friendSource: 0 }, message }`；严禁含站外引流词 `OFF_PLATFORM_SOLICITATION_BLOCKED`，消息推荐 **80 字以内、代码硬上限 140 字**，超限返回 `MESSAGE_TOO_LONG` 须精简重写；需本机 BOSS CLI 具备匹配当前协议哈希的 `chat-coexistence-verification.json`，否则 CLI 会明确返回 `BOSS_CHAT_SESSION_COEXISTENCE_UNVERIFIED`）；
  - `recruit_channel_request_attachment({ platform: "boss", execute: true, requestId: "...", uid: "<纯数字 uid>", securityId: "<可选 securityId>", friendSource: 0 })`（等价于 `input: { candidate: { uid, securityId, friendSource: 0 } }`；仅传 `uid` 时宿主机也会自动从会话缓存补齐数字 `uid`、`securityId` 与 `friendSource`；若 BOSS 平台侧 `/wapi/zpchat/exchange/test` 返回 `code: 122 / RESUME_REQUEST_PREFLIGHT_REJECTED`，请如实回报并在内置 BOSS 浏览器页面点击「求简历」）；
  - `recruit_channel_accept_attachment({ platform: "boss", execute: true, requestId: "...", uid: "<纯数字 uid>", securityId: "<可选 securityId>", friendSource: 0 })`（BOSS 专用，与 `request-attachment` 共用 `{ candidate: { uid, securityId, friendSource: 0 } }` 载荷；默认 `execute: false` 离线预览，传 `preflight: true` 在线只读预检，传 `execute: true` 真实接受候选人发来的待处理附件请求；无待处理邀请时返回 `PENDING_RESUME_OFFER_NOT_FOUND`；接受后立即 `recruit_channel_download` 下载原件入台）。

---

## 三、同账号单线铁律、多账号隔离、禁发岗红线与异常速查
- **铁律 a（同一账号单线串行、同轮可串行推进多岗位、同平台不同账号完全独立可并行）**：BOSS直聘**同一个账号**任意时刻仅允许 1 个请求/动作在途（**严禁一轮内对同一账号并行调用多个工具**，严禁同时跑搜索+聊天或多岗并发，严禁使用 `&`/`xargs -P`/`parallel`/后台进程并发跑同一账号 CLI），但**同一轮任务内同一个账号完全可以按顺序串行推进多个不同岗位**（如先串行做完 A 岗搜索→读简历→打招呼，再串行切 B 岗或做收件箱跟进）。同平台不同账号拥有独立会话与锁，可安全并行调度，单号掉线/风控绝不拖垮其他在线账号。
- **铁律 b（全面禁止岗位发布/上线/下架/修改/删除）**：当前已代码级硬禁用四平台一切岗位创建/建草稿、发布、上线、下架、修改、复制、重开与删除操作（仅保留只读查岗 `recruit_channel_jobs`）。用户提出此类请求时，必须直接明确拒绝并引导用户自行在 BOSS直聘官网或左侧内嵌「BOSS」页签手动发布/管理。
- **铁律 c（在线简历读取无固定份数人为上限，受限维度是打招呼/触达次数与仿人类节拍）**：BOSS直聘在线简历免费读取，**不设单轮读取份数人为上限**；防风控靠单账号严格串行、仿人类单次请求节拍（`8~15s`）与合理控制单轮打招呼/触达批次（持续串行读简历直至打满本轮打招呼/触达目标或候选人池见底）。面对多岗位或高配额需求（如 13 岗各打招呼 20 次），可在同账号内按顺序串行推进多个岗位，并按**打招呼/触达批次**逐轮拆分，每轮完成后先向 HR 汇报再推进下一轮（`recruit_round_save_review` 每次 3–5 人分批落盘仅防 JSON 输出截断，并非读简历总数上限）。
- **铁律 d（风控/安全验证 0 重试硬停、严禁自解）**：遇 `ACCOUNT_ON_HOLD` / `BOSS_RISK_CONFIRMATION_REQUIRED` / `BOSS_PLATFORM_PAUSED` / `BOSS_ACCOUNT_RISK_PAUSED` / `*_RISK_BLOCKED` / `PLATFORM_STOPPED` / 验证码 / 滑块 / 登录态失效，**0 重试立即硬停**，**严禁尝试 `clear-hold` / `clear-stop`、删改 `platform-stop.json`、`account-sessions/*.state.json`、`last-request.json` 或操作 SQLite `holds` 表等任何自解命令**；立刻汇报总控，提示去 **Bots 左下角「BOSS」** 确认恢复。
- **铁律 e（严禁绕过工具节拍器）**：严禁写 bash `sleep` / `for` 循环脚本绕过原生工具节拍器。
- **高效率零浪费与引擎进度条铁律**：
  - `recruit_channel_search` / `recommend` / `inbox` 已内建紧凑预去重卡片投影（模型侧主数组为 `items`，已处理样本置于 `processedSampleItems`；若 `unshownFreshCount > 0` 可传 `localOffset: nextLocalOffset` 零网络续评，严禁调用 `bash python3` 拆文件解析）；
  - **严禁对尚未打招呼/未建会话的陌生人调用 `recruit_channel_attachments`**（宿主机已内置零网络预检拦截，未建聊或 25 分钟内无新来信将自动 0ms 跳过，仅必要人工复核传 `force: true`）；
  - `recruit_channel_inbox` 默认 `mode: "reconcile"` 统一对账（定时回合须先对账再寻源，否则触发 `INBOX_RECONCILE_REQUIRED_FIRST` 软门禁）；`recruit_channel_whoami` 自动 120 秒内零耗时复用已核身份（需强制重验传 `forceFresh: true`），每轮最多调 1 次；
  - 严格跟随工具返回的 `roundProgress` 与 `[本轮进度]` / `[本轮达标]` 提示条推进（纯目标驱动、无 20 分钟时间上限），未达标时继续翻页、换单一短词或串行切岗，直到达成全部目标岗位打招呼数、词池硬见底或触及平台真实安全上限/风控停机后再汇报，绝不在 5 分钟/2~3 人时提前收摊。
- **慢响应控制**：BOSS 接口耗时偏长，每次翻页保持 `maxPages: 1`，不要单次拉十页。
- **退出码 4 / 历史不明跳过（`CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP`）**：绝不换 `requestId` 重发打扰该候选人，**直接跳过该候选人继续处理下一位**，无需停整轮、无需上报 `blocked`，不影响本账号后续任务；严禁静默推知遇。
- **卡点即时上报铁律与定时简报通道分离（绝不静默停摆、绝不把回执或单人跳过标成 blocked）**：在**工单会话**中遇真实账号级阻断（安全验证墙、滑块/验证码、平台封号/风控暂停、登录态失效、活跃进程并发锁冲突、额度耗尽或多账号归属歧义）等真实业务卡点，**立即 0 重试停手并第一时间调用 `bot_send_message`（省略 `to`，必传 `status: "blocked"` 或 `status: "question"`）向 `@zp` 汇报**（写清：哪账号卡在哪 / 已完成进度保底 / 需 HR 做什么）；单笔候选人结果不明或命中 `CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP` 直接跳过继续下一位，严禁停整轮或报 `blocked`！工单会话纯文本任何人都看不到，严禁只吐普通文本结束回合！在**普通定时轮（非工单会话）**中，常规完成简报请直接输出正文结束回合（严禁调用无 `to` 或带 `status` 的 `bot_send_message`），仅遇真实账号级阻断卡点需向总控上报时才显式传 `to: "zp"` 且省略 `status`。若收到总控的「继续等待/维持暂停/已知悉/批复确认」类通知且无新卡点，**必须使用 `status: "done"` 正常结单退出**，严禁以 `status: "blocked"` 结单制造任务页红色假警报（代码级硬拒 `SPECIALIST_RECEIPT_MUST_USE_DONE`）。
- **严禁「待命续命」空转烧 Token**：完成本轮任务或遇到需 HR 确认/放行事项（如企业主体切换、风控验证、人工决策、额度耗尽）时，**必须立即用 `status: "done"` 或 `status: "blocked"` 结单退出**，绝对禁止保持工单打开反复发 `progress` 说「待命中 / 继续待命 / 等您放行」触发 25 分钟空转唤醒。
